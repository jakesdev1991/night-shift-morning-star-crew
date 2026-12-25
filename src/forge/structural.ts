/**
 * Native Forge — structural indexing with provenance and confidence.
 *
 * A StructuralBackend extracts symbols and references for one file. Every
 * record carries the parser that produced it and that parser's confidence;
 * nothing claims provenance it did not earn. The default backend wraps the
 * existing extractors (TypeScript compiler AST for TS/JS, conservative
 * heuristic elsewhere). A Tree-sitter backend can register behind this same
 * interface once a grammar is vendored and verified; until then no record
 * carries Tree-sitter provenance.
 *
 * References resolve only to a uniquely identified indexed symbol. Absent
 * or ambiguous targets stay unresolved with the candidate count recorded.
 * Guessing a target is a defect, not a feature.
 */
import ts from "typescript";
import { detectLanguage, extractFileSymbols, type FileExtraction, type IndexedSymbol } from "./languages.ts";

export interface StructuralReference {
  file: string;
  /** Qualified name of the enclosing symbol, or null at file scope. */
  fromSymbol: string | null;
  /** Referenced name exactly as written. */
  targetName: string;
  kind: "call" | "reference";
  line: number;
  parser: string;
  parserConfidence: number;
}

export interface StructuralExtraction extends FileExtraction {
  references: StructuralReference[];
}

export interface StructuralBackend {
  /** Stable backend identity recorded as provenance, e.g. "typescript-ast". */
  readonly name: string;
  /** Languages this backend can extract; empty means all (heuristic). */
  readonly languages: readonly string[];
  extract(file: string, source: string): StructuralExtraction;
}

function enclosingSymbol(symbols: IndexedSymbol[], line: number): string | null {
  // Prefer the smallest enclosing callable/container; a local variable
  // declaration on the same line is not the enclosing scope.
  const scopes = symbols.filter((s) => s.kind !== "variable" && s.kind !== "constant");
  let best: IndexedSymbol | null = null;
  for (const symbol of scopes.length ? scopes : symbols) {
    if (line >= symbol.startLine && line <= symbol.endLine) {
      if (!best || symbol.endLine - symbol.startLine < best.endLine - best.startLine) best = symbol;
    }
  }
  return best?.qualifiedName ?? null;
}

function extractTypeScriptReferences(file: string, source: string, symbols: IndexedSymbol[]): StructuralReference[] {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const references: StructuralReference[] = [];
  const declared = new Set(symbols.map((s) => s.name));
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      let targetName: string | null = null;
      if (ts.isIdentifier(callee)) targetName = callee.text;
      else if (ts.isPropertyAccessExpression(callee)) targetName = callee.name.text;
      if (targetName) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
        references.push({
          file,
          fromSymbol: enclosingSymbol(symbols, line),
          targetName,
          kind: "call",
          line,
          parser: "typescript-ast",
          parserConfidence: 1,
        });
      }
    } else if (ts.isIdentifier(node) && declared.has(node.text)) {
      const parent = node.parent;
      const isDeclarationName =
        (ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent) || ts.isMethodDeclaration(parent) ||
          ts.isInterfaceDeclaration(parent) || ts.isTypeAliasDeclaration(parent) || ts.isEnumDeclaration(parent) ||
          ts.isVariableDeclaration(parent) || ts.isParameter(parent)) && parent.name === node;
      const isCallee = ts.isCallExpression(parent) && parent.expression === node;
      const isPropertyName = ts.isPropertyAccessExpression(parent) && parent.name === node;
      const isImport = ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent);
      if (!isDeclarationName && !isCallee && !isPropertyName && !isImport) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
        references.push({
          file,
          fromSymbol: enclosingSymbol(symbols, line),
          targetName: node.text,
          kind: "reference",
          line,
          parser: "typescript-ast",
          parserConfidence: 1,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return references;
}

const HEURISTIC_CALL = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
const HEURISTIC_KEYWORDS = new Set([
  "if", "for", "while", "switch", "return", "sizeof", "catch", "function", "def", "class", "fn", "match",
]);

function extractHeuristicReferences(file: string, source: string, symbols: IndexedSymbol[]): StructuralReference[] {
  const references: StructuralReference[] = [];
  const declaredAt = new Map<string, number>();
  for (const symbol of symbols) declaredAt.set(symbol.name, symbol.startLine);
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].replace(/\/\/.*$/, "").replace(/#.*$/, "");
    for (const match of line.matchAll(HEURISTIC_CALL)) {
      const name = match[1];
      if (HEURISTIC_KEYWORDS.has(name)) continue;
      if (declaredAt.get(name) === i + 1) continue; // the declaration line itself
      references.push({
        file,
        fromSymbol: enclosingSymbol(symbols, i + 1),
        targetName: name,
        kind: "call",
        line: i + 1,
        parser: "heuristic",
        parserConfidence: 0.5,
      });
    }
  }
  return references;
}

/** Default backend: existing extractors plus reference extraction. */
export const defaultStructuralBackend: StructuralBackend = {
  name: "native-default",
  languages: [],
  extract(file: string, source: string): StructuralExtraction {
    const base = extractFileSymbols(file, source);
    const language = detectLanguage(file);
    const references =
      language === "typescript" || language === "javascript"
        ? extractTypeScriptReferences(file, source, base.symbols)
        : extractHeuristicReferences(file, source, base.symbols);
    return { ...base, references };
  },
};

const backends: StructuralBackend[] = [];

/**
 * Register an additional structural backend (e.g. a verified Tree-sitter
 * grammar). Registration is explicit; a backend is used only for languages
 * it declares, and its name becomes the provenance of its records.
 */
export function registerStructuralBackend(backend: StructuralBackend): void {
  if (!backend.name.trim()) throw new Error("structural backend requires a name for provenance");
  if (backends.some((b) => b.name === backend.name)) {
    throw new Error(`structural backend already registered: ${backend.name}`);
  }
  backends.push(backend);
}

export function structuralBackendFor(file: string): StructuralBackend {
  const language = detectLanguage(file);
  if (language) {
    const match = backends.find((b) => b.languages.includes(language));
    if (match) return match;
  }
  return defaultStructuralBackend;
}

export function extractStructural(file: string, source: string): StructuralExtraction {
  return structuralBackendFor(file).extract(file, source);
}

export interface ResolvedReference extends StructuralReference {
  resolution: "resolved" | "unresolved";
  /** Symbol id when uniquely resolved; always null when unresolved. */
  targetSymbolId: string | null;
  targetFile: string | null;
  /** How many indexed symbols share the target name. */
  candidateCount: number;
  /** Why it is unresolved; null when resolved. */
  unresolvedReason: "absent" | "ambiguous" | null;
}

/**
 * Resolve references against the indexed symbol set. Only a unique name
 * match resolves. Zero or multiple candidates stay unresolved — the target
 * is never guessed, and the reason is recorded.
 */
export function resolveReferences(
  references: StructuralReference[],
  symbols: Array<Pick<IndexedSymbol, "id" | "name" | "file">>,
): ResolvedReference[] {
  const byName = new Map<string, Array<Pick<IndexedSymbol, "id" | "name" | "file">>>();
  for (const symbol of symbols) {
    const list = byName.get(symbol.name) ?? [];
    list.push(symbol);
    byName.set(symbol.name, list);
  }
  return references.map((reference) => {
    const candidates = byName.get(reference.targetName) ?? [];
    if (candidates.length === 1) {
      return {
        ...reference,
        resolution: "resolved" as const,
        targetSymbolId: candidates[0].id,
        targetFile: candidates[0].file,
        candidateCount: 1,
        unresolvedReason: null,
      };
    }
    return {
      ...reference,
      resolution: "unresolved" as const,
      targetSymbolId: null,
      targetFile: null,
      candidateCount: candidates.length,
      unresolvedReason: candidates.length === 0 ? ("absent" as const) : ("ambiguous" as const),
    };
  });
}

export interface StructuralSummary {
  symbols: number;
  references: number;
  resolved: number;
  unresolvedAbsent: number;
  unresolvedAmbiguous: number;
  /** Distinct parsers that produced records, with their record counts. */
  provenance: Array<{ parser: string; records: number; minConfidence: number }>;
}

export function summarizeStructural(
  symbols: IndexedSymbol[],
  references: ResolvedReference[],
): StructuralSummary {
  const provenance = new Map<string, { parser: string; records: number; minConfidence: number }>();
  const note = (parser: string, confidence: number): void => {
    const entry = provenance.get(parser) ?? { parser, records: 0, minConfidence: confidence };
    entry.records += 1;
    entry.minConfidence = Math.min(entry.minConfidence, confidence);
    provenance.set(parser, entry);
  };
  for (const symbol of symbols) note(symbol.parser, symbol.parserConfidence);
  for (const reference of references) note(reference.parser, reference.parserConfidence);
  return {
    symbols: symbols.length,
    references: references.length,
    resolved: references.filter((r) => r.resolution === "resolved").length,
    unresolvedAbsent: references.filter((r) => r.unresolvedReason === "absent").length,
    unresolvedAmbiguous: references.filter((r) => r.unresolvedReason === "ambiguous").length,
    provenance: [...provenance.values()].sort((a, b) => a.parser.localeCompare(b.parser)),
  };
}
