/**
 * Morningstar CIE — language detection and symbol extraction.
 *
 * TypeScript/JavaScript uses the TypeScript compiler AST (parser
 * "typescript-ast", confidence 1). Every other language uses a conservative
 * line-structure extractor (parser "heuristic") whose confidence is recorded
 * with every symbol: the engine never presents heuristic findings as
 * authoritative parser results.
 */
import ts from "typescript";
import { createHash } from "node:crypto";

export type SymbolKind =
  | "function" | "method" | "class" | "interface" | "type" | "enum"
  | "variable" | "constant" | "struct" | "trait" | "impl" | "module"
  | "heading" | "key" | "table";

export interface IndexedSymbol {
  id: string;
  name: string;
  qualifiedName: string;
  kind: SymbolKind;
  language: string;
  file: string;
  startLine: number;
  endLine: number;
  signature: string;
  exported: boolean;
  contentHash: string;
  parser: string;
  parserConfidence: number;
  indexedCommit?: string;
}

export interface ImportRef {
  specifier: string;
  line: number;
}

export interface FileExtraction {
  file: string;
  language: string | null;
  symbols: IndexedSymbol[];
  imports: ImportRef[];
}

const LANGUAGE_BY_EXT: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python", pyi: "python",
  rs: "rust",
  go: "go",
  c: "c", h: "c",
  cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp",
  java: "java",
  cs: "csharp",
  json: "json",
  yml: "yaml", yaml: "yaml",
  toml: "toml",
  md: "markdown", mdx: "markdown",
};

export function detectLanguage(path: string): string | null {
  const base = path.toLowerCase().split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return null;
  return LANGUAGE_BY_EXT[base.slice(dot + 1)] ?? null;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function symbolId(file: string, kind: string, qualifiedName: string, contentHash: string): string {
  return sha256(`${file}\0${kind}\0${qualifiedName}\0${contentHash}`);
}

function makeSymbol(
  file: string,
  language: string,
  name: string,
  qualifiedName: string,
  kind: SymbolKind,
  startLine: number,
  endLine: number,
  text: string,
  exported: boolean,
  parser: string,
  confidence: number,
): IndexedSymbol {
  const contentHash = sha256(text);
  return {
    id: symbolId(file, kind, qualifiedName, contentHash),
    name,
    qualifiedName,
    kind,
    language,
    file,
    startLine,
    endLine,
    signature: text.split("\n")[0]?.trim().slice(0, 200) ?? name,
    exported,
    contentHash,
    parser,
    parserConfidence: confidence,
  };
}

function lineOf(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function tsKind(node: ts.Node): SymbolKind | null {
  if (ts.isFunctionDeclaration(node)) return "function";
  if (ts.isMethodDeclaration(node)) return "method";
  if (ts.isClassDeclaration(node)) return "class";
  if (ts.isInterfaceDeclaration(node)) return "interface";
  if (ts.isTypeAliasDeclaration(node)) return "type";
  if (ts.isEnumDeclaration(node)) return "enum";
  if (ts.isVariableStatement(node)) return "variable";
  return null;
}

function hasExport(node: ts.Node): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

function extractTypeScript(file: string, source: string): FileExtraction {
  const language = detectLanguage(file) ?? "typescript";
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const symbols: IndexedSymbol[] = [];
  const imports: ImportRef[] = [];

  const push = (name: string, kind: SymbolKind, node: ts.Node, exported: boolean, qualify = "") => {
    const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    const text = node.getText(sourceFile);
    const qualified = qualify ? `${qualify}.${name}` : name;
    symbols.push(makeSymbol(file, language, name, qualified, kind, start, end, text, exported, "typescript-ast", 1));
  };

  const visit = (node: ts.Node, owner?: string) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.push({ specifier: node.moduleSpecifier.text, line: lineOf(source, node.getStart(sourceFile)) });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.push({ specifier: node.moduleSpecifier.text, line: lineOf(source, node.getStart(sourceFile)) });
    }
    if (ts.isClassDeclaration(node) && node.name) {
      push(node.name.text, "class", node, hasExport(node));
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
          push(member.name.text, "method", member, false, node.name.text);
        }
      }
    } else {
      const kind = tsKind(node);
      if (kind === "variable" && ts.isVariableStatement(node)) {
        for (const decl of node.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) push(decl.name.text, "variable", node, hasExport(node));
        }
      } else if (kind && kind !== "variable") {
        const named = node as ts.NamedDeclaration;
        if (named.name && ts.isIdentifier(named.name)) push(named.name.text, kind, node, hasExport(node));
      }
    }
    ts.forEachChild(node, (child) => visit(child, owner));
  };
  visit(sourceFile);
  return { file, language, symbols, imports };
}

/** End line of a brace-delimited block that starts at or after `startIndex`. */
function braceEndLine(lines: string[], startIndex: number): number {
  let depth = 0;
  let opened = false;
  for (let i = startIndex; i < lines.length; i += 1) {
    const line = lines[i];
    // Strip line comments and simple string contents so braces in them do not count.
    const cleaned = line.replace(/\/\/.*$/, "").replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/'(?:[^'\\]|\\.)*'/g, "''");
    for (const ch of cleaned) {
      if (ch === "{") { depth += 1; opened = true; }
      else if (ch === "}") depth -= 1;
    }
    if (opened && depth <= 0) return i + 1;
    if (!opened && (cleaned.includes(";") || i - startIndex > 2)) {
      // Declaration without a body (prototype/forward declaration).
      return i + 1;
    }
  }
  return lines.length;
}

/** End line of an indentation-delimited block (Python). */
function indentEndLine(lines: string[], startIndex: number, indent: number): number {
  let last = startIndex + 1;
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const current = line.length - line.trimStart().length;
    if (current <= indent) break;
    last = i + 1;
  }
  return last;
}

type Rule = { re: RegExp; kind: SymbolKind; nameGroup: number; qualifyGroup?: number; block: "brace" | "indent"; confidence: number };

const RULES: Record<string, Rule[]> = {
  python: [
    { re: /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/, kind: "function", nameGroup: 2, block: "indent", confidence: 0.65 },
    { re: /^()class\s+([A-Za-z_]\w*)/, kind: "class", nameGroup: 2, block: "indent", confidence: 0.65 },
  ],
  rust: [
    { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/, kind: "function", nameGroup: 1, block: "brace", confidence: 0.65 },
    { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|union)\s+([A-Za-z_]\w*)/, kind: "struct", nameGroup: 2, block: "brace", confidence: 0.6 },
    { re: /^\s*impl(?:<[^>]*>)?\s+(?:[\w:<>]+\s+for\s+)?([A-Za-z_]\w*)/, kind: "impl", nameGroup: 1, block: "brace", confidence: 0.5 },
    { re: /^\s*(?:pub\s+)?mod\s+([A-Za-z_]\w*)\s*[{;]/, kind: "module", nameGroup: 1, block: "brace", confidence: 0.7 },
    { re: /^\s*(?:pub\s+)?type\s+([A-Za-z_]\w*)/, kind: "type", nameGroup: 1, block: "brace", confidence: 0.6 },
  ],
  go: [
    { re: /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/, kind: "function", nameGroup: 1, block: "brace", confidence: 0.7 },
    { re: /^type\s+([A-Za-z_]\w*)\s+(struct|interface)/, kind: "struct", nameGroup: 1, block: "brace", confidence: 0.65 },
    { re: /^(?:const|var)\s+([A-Za-z_]\w*)/, kind: "variable", nameGroup: 1, block: "brace", confidence: 0.5 },
  ],
  c: [
    { re: /^\s*(?:typedef\s+)?(struct|enum|union)\s+([A-Za-z_]\w*)/, kind: "struct", nameGroup: 2, block: "brace", confidence: 0.6 },
    { re: /^[A-Za-z_][\w\s*]*\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*\{/, kind: "function", nameGroup: 1, block: "brace", confidence: 0.45 },
  ],
  cpp: [
    { re: /^\s*(?:class|struct|enum(?:\s+class)?|union)\s+([A-Za-z_]\w*)/, kind: "class", nameGroup: 1, block: "brace", confidence: 0.6 },
    { re: /^[A-Za-z_][\w:<>,\s*&]*\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:const\s*)?\{/, kind: "function", nameGroup: 1, block: "brace", confidence: 0.45 },
    { re: /^\s*namespace\s+([A-Za-z_]\w*)/, kind: "module", nameGroup: 1, block: "brace", confidence: 0.6 },
  ],
  java: [
    { re: /^\s*(?:public|private|protected|abstract|final|static|\s)*(class|interface|enum|record)\s+([A-Za-z_]\w*)/, kind: "class", nameGroup: 2, block: "brace", confidence: 0.65 },
    { re: /^\s*(?:public|private|protected|static|final|synchronized|abstract|native|default|\s)+[\w<>\[\],.?]+\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:throws [\w., ]+)?\{/, kind: "method", nameGroup: 1, block: "brace", confidence: 0.5 },
  ],
  csharp: [
    { re: /^\s*(?:public|private|protected|internal|abstract|sealed|static|partial|\s)*(class|interface|enum|record|struct)\s+([A-Za-z_]\w*)/, kind: "class", nameGroup: 2, block: "brace", confidence: 0.65 },
    { re: /^\s*(?:public|private|protected|internal|static|virtual|override|async|sealed|abstract|\s)+[\w<>\[\],.?]+\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*\{/, kind: "method", nameGroup: 1, block: "brace", confidence: 0.5 },
  ],
  shell: [],
};

function extractHeuristic(file: string, source: string, language: string): FileExtraction {
  const lines = source.split("\n");
  const symbols: IndexedSymbol[] = [];
  const imports: ImportRef[] = [];
  const rules = RULES[language] ?? [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length > 400) continue;
    for (const rule of rules) {
      const match = rule.re.exec(line);
      if (!match) continue;
      const name = match[rule.nameGroup];
      if (!name) continue;
      const indent = language === "python" ? (match[1]?.length ?? line.length - line.trimStart().length) : 0;
      const end = rule.block === "indent" ? indentEndLine(lines, i, indent) : braceEndLine(lines, i);
      const text = lines.slice(i, Math.max(i + 1, end)).join("\n");
      const kind: SymbolKind = language === "python" && indent > 0 && rule.kind === "function" ? "method" : rule.kind;
      const exported = language === "go" ? /^[A-Z]/.test(name) : /^\s*(pub|public)\b/.test(line);
      symbols.push(makeSymbol(file, language, name, name, kind, i + 1, Math.max(i + 1, end), text, exported, "heuristic", rule.confidence));
      break;
    }
    // Imports (conservative, line-level).
    let spec: string | undefined;
    if (language === "python") {
      spec = /^\s*import\s+([\w.]+)/.exec(line)?.[1] ?? /^\s*from\s+([\w.]+)\s+import/.exec(line)?.[1];
    } else if (language === "rust") {
      spec = /^\s*use\s+([\w:{}, *]+);/.exec(line)?.[1]?.trim();
    } else if (language === "java" || language === "csharp") {
      spec = /^\s*(?:import|using)\s+(?:static\s+)?([\w.*]+)/.exec(line)?.[1];
    } else if (language === "go") {
      if (/^\s*import\b/.test(line) || /^\s*(?:[\w.]+\s+)?"[^"]+"\s*$/.test(line)) {
        spec = /"([^"]+)"/.exec(line)?.[1];
      }
    } else if (language === "c" || language === "cpp") {
      spec = /^\s*#include\s*[<"]([^>"]+)[>"]/.exec(line)?.[1];
    }
    if (spec) imports.push({ specifier: spec, line: i + 1 });
  }
  return { file, language, symbols, imports };
}

function extractMarkup(file: string, source: string, language: string): FileExtraction {
  const lines = source.split("\n");
  const symbols: IndexedSymbol[] = [];
  const push = (name: string, qualified: string, kind: SymbolKind, line: number, endLine: number, text: string, confidence: number) => {
    symbols.push(makeSymbol(file, language, name, qualified, kind, line, endLine, text, true, "line-structure", confidence));
  };
  if (language === "markdown") {
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[i]);
      if (m) push(m[2].slice(0, 120), `${m[1]} ${m[2]}`.slice(0, 160), "heading", i + 1, i + 1, lines[i], 0.9);
    }
  } else if (language === "yaml") {
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^([A-Za-z0-9_.-]+)\s*:/.exec(lines[i]);
      if (m) push(m[1], m[1], "key", i + 1, i + 1, lines[i], 0.7);
    }
  } else if (language === "toml") {
    for (let i = 0; i < lines.length; i += 1) {
      const table = /^\[([^\]]+)\]/.exec(lines[i]);
      if (table) { push(table[1], table[1], "table", i + 1, i + 1, lines[i], 0.85); continue; }
      const key = /^([A-Za-z0-9_.-]+)\s*=/.exec(lines[i]);
      if (key) push(key[1], key[1], "key", i + 1, i + 1, lines[i], 0.7);
    }
  } else if (language === "json") {
    try {
      const parsed = JSON.parse(source) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const key of Object.keys(parsed as Record<string, unknown>).slice(0, 200)) {
          const line = lines.findIndex((l) => l.includes(`"${key}"`)) + 1;
          push(key, key, "key", line > 0 ? line : 1, line > 0 ? line : 1, `"${key}"`, 0.8);
        }
      }
    } catch {
      // Invalid JSON is not indexed as facts; the file is still stored and searchable.
    }
  }
  return { file, language, symbols, imports: [] };
}

/** Extract symbols and imports from one file. Heuristic results carry low confidence. */
export function extractFileSymbols(file: string, source: string): FileExtraction {
  const language = detectLanguage(file);
  if (!language) return { file, language: null, symbols: [], imports: [] };
  if (language === "typescript" || language === "javascript") return extractTypeScript(file, source);
  if (language === "json" || language === "yaml" || language === "toml" || language === "markdown") {
    return extractMarkup(file, source, language);
  }
  return extractHeuristic(file, source, language);
}
