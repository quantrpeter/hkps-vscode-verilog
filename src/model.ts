export type Confidence = "high" | "low";

export interface Range {
  start: number;
  end: number;
}

export interface Point {
  line: number;
  character: number;
}

export interface Span {
  start: Point;
  end: Point;
  range: Range;
}

export interface Location extends Span {
  file: string;
}

export type PortDirection = "input" | "output" | "inout" | "unknown";
export type NetKind = "wire" | "reg" | "logic" | "parameter" | "localparam" | "unknown";
export type AlwaysKind = "comb" | "ff" | "latch" | "mixed" | "unknown";

export interface SymbolDecl {
  name: string;
  kind: NetKind;
  direction?: PortDirection;
  widthText?: string;
  signed?: boolean;
  span: Span;
  nameSpan: Span;
  defaultText?: string;
}

export interface WriteSite {
  name: string;
  blocking: boolean;
  span: Span;
  nameSpan: Span;
  rhsText?: string;
  rhsNames: string[];
  caseLabel?: string;
}

export interface ReadSite {
  name: string;
  span: Span;
}

export interface ResetFact {
  name: string;
  async: boolean;
  activeLow: boolean;
  confidence: Confidence;
}

export interface AlwaysBlock {
  span: Span;
  keywordSpan: Span;
  kind: AlwaysKind;
  clocks: string[];
  resets: ResetFact[];
  sensitivity: string[];
  implicitSensitivity: boolean;
  writes: WriteSite[];
  reads: ReadSite[];
  incompleteAssigns: string[];
  blockingInSequential: string[];
  nonblockingInComb: string[];
  missingSensitivity: string[];
  confidence: Confidence;
  summary: string;
  analogy?: string;
}

export interface Assign {
  lhs: string[];
  rhsNames: string[];
  span: Span;
  lhsSpan: Span;
}

export interface PortConnection {
  port?: string;
  signal?: string;
  positional: boolean;
  span: Span;
}

export interface ParamOverride {
  name?: string;
  valueText: string;
  positional: boolean;
}

export interface Instance {
  moduleName: string;
  instName: string;
  span: Span;
  nameSpan: Span;
  moduleSpan: Span;
  inGenerate: boolean;
  connections: PortConnection[];
  paramOverrides: ParamOverride[];
}

export interface IfdefRegion {
  macro: string;
  kind: "ifdef" | "ifndef" | "elsif" | "else";
  active: boolean;
  span: Span;
  bodySpan: Span;
}

export interface FsmTransition {
  from: string;
  to: string;
  condition?: string;
  span: Span;
}

export interface FsmModel {
  stateReg: string;
  nextReg?: string;
  states: { name: string; span: Span }[];
  transitions: FsmTransition[];
  confidence: Confidence;
  reason: string;
}

export interface Diagnostic {
  message: string;
  span: Span;
  severity: "error" | "warning" | "info";
  code: string;
}

export interface ModuleModel {
  name: string;
  file: string;
  span: Span;
  nameSpan: Span;
  ports: SymbolDecl[];
  parameters: SymbolDecl[];
  nets: SymbolDecl[];
  instances: Instance[];
  assigns: Assign[];
  alwaysBlocks: AlwaysBlock[];
  fsm?: FsmModel;
  diagnostics: Diagnostic[];
}

export interface FileModel {
  file: string;
  text: string;
  modules: ModuleModel[];
  ifdefs: IfdefRegion[];
  parseError: boolean;
}

export interface WorkspaceIndex {
  files: Map<string, FileModel>;
  modulesByName: Map<string, ModuleModel[]>;
}

export function emptyIndex(): WorkspaceIndex {
  return { files: new Map(), modulesByName: new Map() };
}

export function spanFromOffsets(
  text: string,
  start: number,
  end: number
): Span {
  return {
    start: offsetToPoint(text, start),
    end: offsetToPoint(text, end),
    range: { start, end },
  };
}

export function offsetToPoint(text: string, offset: number): Point {
  let line = 0;
  let character = 0;
  const limit = Math.min(offset, text.length);
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      character = 0;
    } else {
      character++;
    }
  }
  return { line, character };
}

export function pointToOffset(text: string, line: number, character: number): number {
  let currentLine = 0;
  let i = 0;
  while (i < text.length && currentLine < line) {
    if (text.charCodeAt(i) === 10) currentLine++;
    i++;
  }
  return Math.min(i + character, text.length);
}

export function textAt(text: string, span: Span): string {
  return text.slice(span.range.start, span.range.end);
}

export function identifierAt(text: string, offset: number): { name: string; start: number; end: number } | undefined {
  if (offset < 0 || offset > text.length) return undefined;
  const isId = (c: number) =>
    (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
  let start = Math.min(offset, text.length - 1);
  if (start < 0) return undefined;
  if (!isId(text.charCodeAt(start)) && start > 0 && isId(text.charCodeAt(start - 1))) {
    start--;
  }
  if (!isId(text.charCodeAt(start))) return undefined;
  let end = start + 1;
  while (start > 0 && isId(text.charCodeAt(start - 1))) start--;
  while (end < text.length && isId(text.charCodeAt(end))) end++;
  const name = text.slice(start, end);
  if (!name || /^[0-9]/.test(name)) return undefined;
  return { name, start, end };
}
