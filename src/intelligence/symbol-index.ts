import ts from "typescript";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { relative } from "node:path";

export type SymbolKind = "function" | "class" | "interface" | "type" | "enum" | "variable" | "method";

export interface SymbolRecord {
  name: string;
  kind: SymbolKind;
  file: string;
  line: number;
  endLine: number;
  exported: boolean;
  /** sha256 of the symbol's source text — stable identity across reindexes. */
  hash: string;
  signature?: string;
}

export interface FileSymbols {
  file: string;
  symbols: SymbolRecord[];
  imports: string[];
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function kindOf(node: ts.Node): SymbolKind | null {
  if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) return "function";
  if (ts.isMethodDeclaration(node) || ts.isMethodSignature(node)) return "method";
  if (ts.isClassDeclaration(node)) return "class";
  if (ts.isInterfaceDeclaration(node)) return "interface";
  if (ts.isTypeAliasDeclaration(node)) return "type";
  if (ts.isEnumDeclaration(node)) return "enum";
  if (ts.isVariableStatement(node)) return "variable";
  return null;
}

const hasExportModifier = (node: ts.Node): boolean =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

/** Extract symbols and import specifiers from one TypeScript source file. */
export function extractSymbols(file: string, source: string, repoRoot = process.cwd()): FileSymbols {
  const rel = relative(repoRoot, file).replaceAll("\\", "/");
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const symbols: SymbolRecord[] = [];
  const imports: string[] = [];

  const push = (name: string, kind: SymbolKind, node: ts.Node, exported: boolean) => {
    const sf = node.getSourceFile();
    const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    const text = node.getText(sf);
    const sig = text.split("\n")[0].slice(0, 200);
    symbols.push({ name, kind, file: rel, line: start, endLine: end, exported, hash: hash(text), signature: sig });
  };

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.push(node.moduleSpecifier.text);
    }
    const kind = kindOf(node);
    if (kind) {
      if (ts.isVariableStatement(node)) {
        for (const decl of node.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) push(decl.name.text, "variable", node, hasExportModifier(node));
        }
      } else {
        const named = node as ts.NamedDeclaration;
        if (named.name && ts.isIdentifier(named.name)) push(named.name.text, kind, node, hasExportModifier(node));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return { file: rel, symbols, imports };
}

export async function extractSymbolsFromFile(file: string, repoRoot = process.cwd()): Promise<FileSymbols> {
  return extractSymbols(file, await readFile(file, "utf8"), repoRoot);
}

export class SymbolIndex {
  private byName = new Map<string, SymbolRecord[]>();
  readonly files: FileSymbols[] = [];

  add(fileSymbols: FileSymbols): void {
    this.files.push(fileSymbols);
    for (const symbol of fileSymbols.symbols) {
      const list = this.byName.get(symbol.name) ?? [];
      list.push(symbol);
      this.byName.set(symbol.name, list);
    }
  }

  find(name: string): SymbolRecord[] {
    return this.byName.get(name) ?? [];
  }

  all(): SymbolRecord[] {
    return this.files.flatMap((f) => f.symbols);
  }

  importsOf(file: string): string[] {
    return this.files.find((f) => f.file === file)?.imports ?? [];
  }
}
