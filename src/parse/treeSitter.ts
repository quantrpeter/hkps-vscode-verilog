import * as fs from "fs";
import * as path from "path";
import { Language, Parser, type Node as TsNode } from "web-tree-sitter";

let parserReady: Promise<Parser> | undefined;
let language: Language | undefined;
let extensionRoot: string | undefined;

export function setExtensionRoot(root: string): void {
  extensionRoot = root;
  parserReady = undefined;
  language = undefined;
}

export async function getParser(wasmPath?: string): Promise<Parser> {
  if (!parserReady) {
    const pending = (async () => {
      const runtimeWasm = findRuntimeWasm();
      const runtimeBytes = new Uint8Array(fs.readFileSync(runtimeWasm));
      await Parser.init({
        locateFile: (file: string) => (file.endsWith(".wasm") ? runtimeWasm : file),
        wasmBinary: runtimeBytes,
      });
      const grammarPath = wasmPath ?? findGrammarWasm();
      const grammarBytes = new Uint8Array(fs.readFileSync(grammarPath));
      language = await Language.load(grammarBytes);
      const parser = new Parser();
      parser.setLanguage(language);
      return parser;
    })();
    parserReady = pending.catch((error: unknown) => {
      parserReady = undefined;
      throw error;
    });
  }
  return parserReady;
}

function rooted(...parts: string[]): string[] {
  return extensionRoot ? [path.join(extensionRoot, ...parts)] : [];
}

function findRuntimeWasm(): string {
  const candidates = [
    ...rooted("dist", "web-tree-sitter.wasm"),
    ...rooted("node_modules", "web-tree-sitter", "web-tree-sitter.wasm"),
    path.join(__dirname, "web-tree-sitter.wasm"),
    path.join(__dirname, "..", "dist", "web-tree-sitter.wasm"),
    path.join(__dirname, "..", "node_modules", "web-tree-sitter", "web-tree-sitter.wasm"),
    path.join(process.cwd(), "node_modules", "web-tree-sitter", "web-tree-sitter.wasm"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error("web-tree-sitter.wasm not found. Run npm install.");
}

export function findGrammarWasm(): string {
  const candidates = [
    ...rooted("media", "tree-sitter-systemverilog.wasm"),
    path.join(__dirname, "..", "media", "tree-sitter-systemverilog.wasm"),
    path.join(__dirname, "tree-sitter-systemverilog.wasm"),
    path.join(process.cwd(), "media", "tree-sitter-systemverilog.wasm"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error("tree-sitter-systemverilog.wasm not found in media/.");
}

export type { TsNode };

export function namedChildren(node: TsNode): TsNode[] {
  const out: TsNode[] = [];
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child) out.push(child);
  }
  return out;
}

export function childrenOfType(node: TsNode, type: string): TsNode[] {
  const out: TsNode[] = [];
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child?.type === type) out.push(child);
  }
  return out;
}

export function firstNamed(node: TsNode, type: string): TsNode | undefined {
  return childrenOfType(node, type)[0];
}

export function descendantOfType(node: TsNode, type: string): TsNode | undefined {
  if (node.type === type) return node;
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (!child) continue;
    const found = descendantOfType(child, type);
    if (found) return found;
  }
  return undefined;
}

export function descendantsOfType(node: TsNode, type: string, out: TsNode[] = []): TsNode[] {
  if (node.type === type) out.push(node);
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child) descendantsOfType(child, type, out);
  }
  return out;
}

export function hasError(node: TsNode): boolean {
  if (node.type === "ERROR" || node.isMissing) return true;
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child && hasError(child)) return true;
  }
  return false;
}
