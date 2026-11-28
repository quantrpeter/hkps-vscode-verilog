import type { Node as TsNode } from "web-tree-sitter";
import type {
  AlwaysBlock,
  Assign,
  FileModel,
  IfdefRegion,
  Instance,
  ModuleModel,
  ParamOverride,
  PortConnection,
  PortDirection,
  ReadSite,
  Span,
  SymbolDecl,
  WriteSite,
} from "../model";
import { spanFromOffsets } from "../model";
import {
  childrenOfType,
  descendantsOfType,
  firstNamed,
  hasError,
  namedChildren,
} from "./treeSitter";

const SKIP_SUBTREES = new Set([
  "function_declaration",
  "task_declaration",
  "specify_block",
  "generate_region",
  "loop_generate_construct",
  "conditional_generate_construct",
]);

export function extractFile(file: string, text: string, root: TsNode, definedMacros: Set<string>): FileModel {
  const ifdefs = extractIfdefs(text, root, definedMacros);
  const modules = namedChildren(root)
    .filter((node) => node.type === "module_declaration")
    .map((node) => extractModule(file, text, node));
  return {
    file,
    text,
    modules,
    ifdefs,
    parseError: hasError(root),
  };
}

function extractModule(file: string, text: string, node: TsNode): ModuleModel {
  const header = firstNamed(node, "module_ansi_header") ?? firstNamed(node, "module_nonansi_header");
  const nameNode = header ? firstSimpleId(header) : undefined;
  const name = nameNode?.text ?? "<unnamed>";
  const ports = header ? extractPorts(text, header) : [];
  const parameters = header ? extractParameters(text, header) : [];
  const nets: SymbolDecl[] = [];
  const instances: Instance[] = [];
  const assigns: Assign[] = [];
  const alwaysNodes: TsNode[] = [];

  for (const item of moduleItems(node)) {
    if (item.type === "net_declaration" || item.type === "data_declaration") {
      nets.push(...extractNets(text, item));
    } else if (item.type === "local_parameter_declaration" || item.type === "parameter_declaration") {
      parameters.push(...extractParamList(text, item, item.type === "local_parameter_declaration" ? "localparam" : "parameter"));
    } else if (item.type === "module_instantiation") {
      instances.push(...extractInstances(text, item, false));
    } else if (item.type === "continuous_assign") {
      assigns.push(...extractAssigns(text, item));
    } else if (item.type === "always_construct") {
      alwaysNodes.push(item);
    } else if (item.type === "generate_region" || item.type === "loop_generate_construct" || item.type === "conditional_generate_construct") {
      for (const inst of descendantsOfType(item, "module_instantiation")) {
        instances.push(...extractInstances(text, inst, true));
      }
    }
  }

  const module: ModuleModel = {
    name,
    file,
    span: toSpan(text, node),
    nameSpan: nameNode ? toSpan(text, nameNode) : toSpan(text, node),
    ports,
    parameters,
    nets,
    instances,
    assigns,
    alwaysBlocks: [],
    diagnostics: [],
    fsm: undefined,
  };
  module.alwaysBlocks = alwaysNodes.map((item) => extractAlways(text, item, module));
  return module;
}

function moduleItems(node: TsNode): TsNode[] {
  return namedChildren(node).filter((child) => child.type !== "module_ansi_header" && child.type !== "module_nonansi_header");
}

function extractPorts(text: string, header: TsNode): SymbolDecl[] {
  const list = firstNamed(header, "list_of_port_declarations");
  if (!list) return [];
  const ports: SymbolDecl[] = [];
  for (const port of childrenOfType(list, "ansi_port_declaration")) {
    const id = lastSimpleId(port);
    if (!id) continue;
    const direction = portDirection(port);
    const kind = port.text.includes("reg") || port.text.includes("logic") ? (port.text.includes("logic") ? "logic" : "reg") : "wire";
    ports.push({
      name: id.text,
      kind: direction === "output" && /\b(reg|logic)\b/.test(headerTextBefore(port, id)) ? kind : kind,
      direction,
      widthText: widthText(port),
      signed: /\bsigned\b/.test(port.text),
      span: toSpan(text, port),
      nameSpan: toSpan(text, id),
    });
  }
  return ports;
}

function headerTextBefore(port: TsNode, id: TsNode): string {
  return port.text.slice(0, id.startIndex - port.startIndex);
}

function portDirection(port: TsNode): PortDirection {
  const dir = firstNamed(port, "net_port_header") ?? firstNamed(port, "variable_port_header");
  const text = dir?.text ?? port.text;
  if (/\binput\b/.test(text)) return "input";
  if (/\boutput\b/.test(text)) return "output";
  if (/\binout\b/.test(text)) return "inout";
  return "unknown";
}

function extractParameters(text: string, header: TsNode): SymbolDecl[] {
  const list = firstNamed(header, "parameter_port_list");
  if (!list) return [];
  const params: SymbolDecl[] = [];
  for (const decl of descendantsOfType(list, "parameter_declaration").concat(descendantsOfType(list, "local_parameter_declaration"))) {
    params.push(...extractParamList(text, decl, decl.type === "local_parameter_declaration" ? "localparam" : "parameter"));
  }
  return params;
}

function extractParamList(text: string, node: TsNode, kind: "parameter" | "localparam"): SymbolDecl[] {
  const out: SymbolDecl[] = [];
  for (const assignment of descendantsOfType(node, "param_assignment")) {
    const id = firstSimpleId(assignment);
    if (!id) continue;
    const value = namedChildren(assignment).find((child) => child.type !== "simple_identifier");
    out.push({
      name: id.text,
      kind,
      widthText: widthText(node),
      span: toSpan(text, assignment),
      nameSpan: toSpan(text, id),
      defaultText: value?.text,
    });
  }
  return out;
}

function extractNets(text: string, node: TsNode): SymbolDecl[] {
  const kind = node.type === "net_declaration"
    ? (/\blogic\b/.test(node.text) ? "logic" : "wire")
    : (/\blogic\b/.test(node.text) ? "logic" : "reg");
  const listType = node.type === "net_declaration" ? "net_decl_assignment" : "variable_decl_assignment";
  const width = widthText(node);
  const signed = /\bsigned\b/.test(node.text.split(";")[0] ?? node.text);
  return descendantsOfType(node, listType).flatMap((assignment) => {
    const id = firstSimpleId(assignment);
    if (!id) return [];
    return [{
      name: id.text,
      kind,
      widthText: width,
      signed,
      span: toSpan(text, assignment),
      nameSpan: toSpan(text, id),
    } satisfies SymbolDecl];
  });
}

function extractInstances(text: string, node: TsNode, inGenerate: boolean): Instance[] {
  const moduleId = firstSimpleId(node);
  if (!moduleId) return [];
  const overrides = extractParamOverrides(node);
  return childrenOfType(node, "hierarchical_instance").flatMap((hier) => {
    const nameNode = firstNamed(hier, "name_of_instance");
    const instId = nameNode ? firstSimpleId(nameNode) : undefined;
    if (!instId) return [];
    return [{
      moduleName: moduleId.text,
      instName: instId.text,
      span: toSpan(text, node),
      nameSpan: toSpan(text, instId),
      moduleSpan: toSpan(text, moduleId),
      inGenerate,
      connections: extractConnections(text, hier),
      paramOverrides: overrides,
    }];
  });
}

function extractParamOverrides(node: TsNode): ParamOverride[] {
  const list = firstNamed(node, "parameter_value_assignment");
  if (!list) return [];
  const out: ParamOverride[] = [];
  for (const child of namedChildren(list)) {
    collectOverrides(child, out);
  }
  return out;
}

function collectOverrides(node: TsNode, out: ParamOverride[]): void {
  if (node.type === "named_parameter_assignment") {
    const id = firstSimpleId(node);
    const value = namedChildren(node).find((child) => child !== id);
    out.push({ name: id?.text, valueText: value?.text ?? "", positional: false });
    return;
  }
  if (node.type === "ordered_parameter_assignment") {
    out.push({ valueText: node.text, positional: true });
    return;
  }
  for (const child of namedChildren(node)) collectOverrides(child, out);
}

function extractConnections(text: string, hier: TsNode): PortConnection[] {
  const list = firstNamed(hier, "list_of_port_connections");
  if (!list) return [];
  const out: PortConnection[] = [];
  for (const child of namedChildren(list)) {
    if (child.type === "named_port_connection") {
      const id = firstSimpleId(child);
      const expr = namedChildren(child).find((item) => item.type === "expression");
      const signal = expr ? firstIdentifier(expr) : undefined;
      out.push({
        port: id?.text,
        signal,
        positional: false,
        span: toSpan(text, child),
      });
    } else if (child.type === "ordered_port_connection") {
      const expr = firstNamed(child, "expression") ?? child;
      out.push({
        signal: firstIdentifier(expr),
        positional: true,
        span: toSpan(text, child),
      });
    }
  }
  return out;
}

function extractAssigns(text: string, node: TsNode): Assign[] {
  return descendantsOfType(node, "net_assignment").map((assignment) => {
    const lhs = firstNamed(assignment, "net_lvalue");
    const rhs = namedChildren(assignment).find((child) => child.type === "expression");
    return {
      lhs: lhs ? identifiersInLvalue(lhs) : [],
      rhsNames: rhs ? identifiersIn(rhs) : [],
      span: toSpan(text, assignment),
      lhsSpan: lhs ? toSpan(text, lhs) : toSpan(text, assignment),
    };
  });
}

function extractAlways(text: string, node: TsNode, module: ModuleModel): AlwaysBlock {
  const keyword = firstNamed(node, "always_keyword");
  const keywordText = keyword?.text ?? "always";
  const event = descendantOfTypeSafe(node, "event_control");
  const sensitivity = event ? sensitivityNames(event) : [];
  const implicit = !event || event.text === "@(*)" || event.text === "@*" || event.text.includes("*");
  const clocks = event ? edgeNames(event, "posedge") : [];
  const negedges = event ? edgeNames(event, "negedge") : [];
  const body = node;
  const writes = collectWrites(text, body);
  const reads = collectReads(text, body, new Set(writes.map((write) => write.span.range.start)));
  const resetNames = new Set([...clocks, ...negedges]);
  const levelSensitive = sensitivity.filter((name) => !resetNames.has(name) && !clocks.includes(name));

  const resets = inferResets(text, body, clocks, negedges, sensitivity);
  const hasClock = clocks.length > 0 || (keywordText === "always_ff" && clocks.length === 0 && sensitivity.length > 0);
  const clockList = clocks.length > 0 ? clocks : keywordText === "always_ff" ? sensitivity.slice(0, 1) : [];

  const assigned = new Set(writes.map((write) => write.name));
  const incomplete = incompleteCombinational(body, assigned);
  const blockingSeq = writes.filter((write) => write.blocking && clockList.length > 0).map((write) => write.name);
  const nbaComb = writes.filter((write) => !write.blocking ? false : false);
  const nonblockingComb = !hasClock && keywordText !== "always_ff"
    ? writes.filter((write) => !write.blocking).map((write) => write.name)
    : [];

  let kind: AlwaysBlock["kind"] = "unknown";
  let confidence: AlwaysBlock["confidence"] = "high";
  if (keywordText === "always_ff" || hasClock) {
    kind = nonblockingComb.length && false ? "mixed" : blockingSeq.length > 0 && writes.some((write) => !write.blocking) ? "mixed" : "ff";
    if (blockingSeq.length > 0 && writes.every((write) => write.blocking)) kind = "ff";
    if (blockingSeq.length > 0 && writes.some((write) => !write.blocking)) kind = "mixed";
  } else if (keywordText === "always_comb" || keywordText === "always_latch" || implicit || levelSensitive.length > 0) {
    if (keywordText === "always_latch" || incomplete.length > 0) kind = "latch";
    else kind = "comb";
    if (keywordText === "always_latch") kind = "latch";
  } else {
    confidence = "low";
  }
  if (hasError(node)) confidence = "low";

  const missingSensitivity = !implicit && !hasClock
    ? [...new Set(reads.map((read) => read.name))].filter((name) => !sensitivity.includes(name) && !isConstantLike(name, module))
    : [];

  const summary = summarizeAlways(kind, clockList, resets, writes, incomplete);
  const analogy = analogyFor(kind, clockList, writes);

  void nbaComb;
  return {
    span: toSpan(text, node),
    keywordSpan: keyword ? toSpan(text, keyword) : toSpan(text, node),
    kind,
    clocks: clockList,
    resets,
    sensitivity,
    implicitSensitivity: implicit,
    writes,
    reads,
    incompleteAssigns: incomplete,
    blockingInSequential: [...new Set(blockingSeq)],
    nonblockingInComb: [...new Set(nonblockingComb)],
    missingSensitivity,
    confidence,
    summary,
    analogy,
  };
}

function inferResets(text: string, body: TsNode, clocks: string[], negedges: string[], sensitivity: string[]): AlwaysBlock["resets"] {
  const resets: AlwaysBlock["resets"] = [];
  const asyncEdges = [...clocks.map((name) => ({ name, low: false })), ...negedges.map((name) => ({ name, low: true }))].filter((edge) => !/^clk/i.test(edge.name));
  for (const edge of asyncEdges) {
    if (clocks.includes(edge.name) && /^clk/i.test(edge.name)) continue;
    const looksReset = /rst|reset/i.test(edge.name) || asyncEdges.length === 1 && clocks.length > 0;
    if (!looksReset && clocks.includes(edge.name)) continue;
    if (clocks[0] === edge.name) continue;
    resets.push({
      name: edge.name,
      async: true,
      activeLow: edge.low || new RegExp(`!\\s*${edge.name}\\b`).test(text.slice(body.startIndex, body.endIndex)),
      confidence: /rst|reset/i.test(edge.name) ? "high" : "low",
    });
  }
  const syncIf = descendantsOfType(body, "conditional_statement")[0];
  if (syncIf && clocks.length > 0) {
    const cond = firstNamed(syncIf, "cond_predicate");
    const condText = cond?.text ?? "";
    const name = firstIdentifierNode(cond)?.text;
    if (name && /rst|reset/i.test(name) && !resets.some((reset) => reset.name === name)) {
      resets.push({
        name,
        async: sensitivity.includes(name) && !clocks.includes(name),
        activeLow: condText.includes("!") || condText.includes("~") || condText.includes("== 0") || condText.includes("==0"),
        confidence: "high",
      });
    }
  }
  return resets;
}

function incompleteCombinational(body: TsNode, assigned: Set<string>): string[] {
  const incomplete = new Set<string>();
  for (const statement of descendantsOfType(body, "conditional_statement")) {
    const hasElse = statement.children.some((child) => child?.type === "else");
    if (hasElse) continue;
    const writes = writesIn(statement);
    for (const name of writes) {
      if (assigned.has(name)) incomplete.add(name);
    }
  }
  for (const statement of descendantsOfType(body, "case_statement")) {
    const items = childrenOfType(statement, "case_item");
    const hasDefault = items.some((item) => item.text.trimStart().startsWith("default"));
    if (hasDefault) continue;
    for (const name of writesIn(statement)) incomplete.add(name);
  }
  return [...incomplete];
}

function enclosingCaseLabel(node: TsNode): string | undefined {
  let current: TsNode | null = node.parent;
  while (current) {
    if (current.type === "case_item") {
      const label = firstNamed(current, "case_item_expression");
      if (!label) return /^\s*default\b/.test(current.text) ? "default" : undefined;
      return firstIdentifier(label) ?? label.text.trim();
    }
    current = current.parent;
  }
  return undefined;
}

function writesIn(node: TsNode): string[] {
  const names: string[] = [];
  for (const assignment of descendantsOfType(node, "operator_assignment")) {
    const lhs = firstNamed(assignment, "variable_lvalue") ?? firstSimpleId(assignment);
    if (lhs) names.push(...identifiersInLvalue(lhs));
  }
  for (const assignment of descendantsOfType(node, "nonblocking_assignment")) {
    const lhs = firstNamed(assignment, "variable_lvalue");
    if (lhs) names.push(...identifiersInLvalue(lhs));
  }
  return names;
}

function collectWrites(text: string, node: TsNode): WriteSite[] {
  const writes: WriteSite[] = [];
  walkSkipping(node, (current) => {
    if (current.type === "nonblocking_assignment") {
      const lhs = firstNamed(current, "variable_lvalue");
      if (!lhs) return;
      const rhs = namedChildren(current).find((child) => child.type === "expression");
      for (const id of identifierNodesInLvalue(lhs)) {
        writes.push({
          name: id.text,
          blocking: false,
          span: toSpan(text, current),
          nameSpan: toSpan(text, id),
          rhsText: rhs?.text,
          rhsNames: rhs ? identifiersIn(rhs) : [],
          caseLabel: enclosingCaseLabel(current),
        });
      }
    } else if (current.type === "operator_assignment" && current.parent?.type === "blocking_assignment") {
      const lhs = firstNamed(current, "variable_lvalue") ?? firstSimpleId(current);
      if (!lhs) return;
      const rhs = namedChildren(current).find((child) => child.type === "expression");
      for (const id of identifierNodesInLvalue(lhs)) {
        writes.push({
          name: id.text,
          blocking: true,
          span: toSpan(text, current),
          nameSpan: toSpan(text, id),
          rhsText: rhs?.text,
          rhsNames: rhs ? identifiersIn(rhs) : [],
          caseLabel: enclosingCaseLabel(current),
        });
      }
    }
  });
  return writes;
}

function collectReads(text: string, node: TsNode, writeStarts: Set<number>): ReadSite[] {
  const reads: ReadSite[] = [];
  const writeNamesSpans = new Set<number>();
  walkSkipping(node, (current) => {
    if (current.type === "variable_lvalue" || current.type === "net_lvalue") {
      const id = firstSimpleId(current);
      if (id) writeNamesSpans.add(id.startIndex);
    }
  });
  walkSkipping(node, (current) => {
    if (current.type !== "simple_identifier") return;
    if (writeNamesSpans.has(current.startIndex)) return;
    if (current.parent?.type === "variable_lvalue" || current.parent?.type === "net_lvalue") return;
    reads.push({ name: current.text, span: toSpan(text, current) });
  });
  void writeStarts;
  return reads;
}

function walkSkipping(node: TsNode, visit: (node: TsNode) => void): void {
  visit(node);
  if (SKIP_SUBTREES.has(node.type) && node.type !== "always_construct") return;
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child) walkSkipping(child, visit);
  }
}

function sensitivityNames(event: TsNode): string[] {
  return [...new Set(descendantsOfType(event, "simple_identifier").map((id) => id.text))];
}

function edgeNames(event: TsNode, edge: "posedge" | "negedge"): string[] {
  const names: string[] = [];
  for (const expr of descendantsOfType(event, "event_expression")) {
    const edgeNode = namedChildren(expr).find((child) => child.type === "edge_identifier");
    if (edgeNode?.text !== edge) continue;
    const id = firstIdentifierNode(expr);
    if (id) names.push(id.text);
  }
  return [...new Set(names)];
}

function descendantOfTypeSafe(node: TsNode, type: string): TsNode | undefined {
  if (node.type === type) return node;
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (!child) continue;
    const found = descendantOfTypeSafe(child, type);
    if (found) return found;
  }
  return undefined;
}

function summarizeAlways(
  kind: AlwaysBlock["kind"],
  clocks: string[],
  resets: AlwaysBlock["resets"],
  writes: WriteSite[],
  incomplete: string[]
): string {
  const targets = [...new Set(writes.map((write) => write.name))].join(", ") || "(no writes)";
  if (kind === "ff") {
    const reset = resets[0];
    const resetText = reset
      ? `, reset ${reset.name} ${reset.async ? "async" : "sync"} ${reset.activeLow ? "active-low" : "active-high"}`
      : "";
    return `Sequential: ${targets} updates on every posedge ${clocks[0] ?? "clock"}${resetText}. This is not the next statement in program order.`;
  }
  if (kind === "latch") {
    return `Possible latch: combinational paths do not assign ${incomplete.join(", ") || targets} in every branch. An if without else remembers the old value; it is not an ordinary branch.`;
  }
  if (kind === "comb") {
    return `Combinational: ${targets} is continuously driven by its inputs. No clock, and it does not store the previous value.`;
  }
  if (kind === "mixed") {
    return `This always mixes blocking = and non-blocking <= while writing ${targets}. The order this block sees is not what another always sees.`;
  }
  return `Could not tell whether this always is combinational or sequential. Writes ${targets}.`;
}

function analogyFor(kind: AlwaysBlock["kind"], clocks: string[], writes: WriteSite[]): string | undefined {
  if (kind === "ff") {
    const nba = writes.some((write) => !write.blocking);
    return `Analogy: a loop body that runs on every ${clocks[0] ?? "clock"} edge, in parallel with every other always. Not a function call.${nba ? " <= commits at the edge; reads in this timestep still see the old value." : ""}`;
  }
  if (kind === "comb") {
    return "Analogy: a spreadsheet cell. Change the driver and the value changes. Not a statement that runs once.";
  }
  if (kind === "latch") {
    return "Analogy: an if without else. Hardware stores the old value. A software if does not.";
  }
  if (kind === "mixed") {
    return "Analogy breaks here: = updates immediately inside this block, <= waits for the clock. Do not read another always with C assignment order.";
  }
  return undefined;
}

function isConstantLike(name: string, module: ModuleModel): boolean {
  return module.parameters.some((param) => param.name === name);
}

function extractIfdefs(text: string, root: TsNode, definedMacros: Set<string>): IfdefRegion[] {
  const directives = descendantsOfType(root, "conditional_compilation_directive");
  if (directives.length === 0) return [];
  const regions: IfdefRegion[] = [];
  type Frame = { macro: string; kind: IfdefRegion["kind"]; taken: boolean; anyTaken: boolean; start: number; directiveEnd: number };
  const stack: Frame[] = [];

  const flush = (frame: Frame, end: number) => {
    if (end <= frame.directiveEnd) return;
    regions.push({
      macro: frame.macro,
      kind: frame.kind,
      active: frame.taken,
      span: spanFromOffsets(text, frame.start, end),
      bodySpan: spanFromOffsets(text, frame.directiveEnd, end),
    });
  };

  for (const directive of directives) {
    const raw = directive.text.trim();
    const cond = firstNamed(directive, "ifdef_condition");
    const macro = cond ? (firstSimpleId(cond)?.text ?? cond.text) : "";
    if (raw.startsWith("`ifdef") || raw.startsWith("`ifndef")) {
      const kind = raw.startsWith("`ifndef") ? "ifndef" : "ifdef";
      const defined = definedMacros.has(macro);
      const taken = kind === "ifndef" ? !defined : defined;
      stack.push({ macro, kind, taken, anyTaken: taken, start: directive.startIndex, directiveEnd: directive.endIndex });
    } else if (raw.startsWith("`elsif")) {
      const frame = stack.pop();
      if (!frame) continue;
      flush(frame, directive.startIndex);
      const defined = definedMacros.has(macro);
      const taken = !frame.anyTaken && defined;
      stack.push({
        macro,
        kind: "elsif",
        taken,
        anyTaken: frame.anyTaken || taken,
        start: directive.startIndex,
        directiveEnd: directive.endIndex,
      });
    } else if (raw.startsWith("`else")) {
      const frame = stack.pop();
      if (!frame) continue;
      flush(frame, directive.startIndex);
      stack.push({
        macro: frame.macro,
        kind: "else",
        taken: !frame.anyTaken,
        anyTaken: true,
        start: directive.startIndex,
        directiveEnd: directive.endIndex,
      });
    } else if (raw.startsWith("`endif")) {
      const frame = stack.pop();
      if (!frame) continue;
      flush(frame, directive.startIndex);
    }
  }
  return regions;
}

function widthText(node: TsNode): string | undefined {
  const packed = descendantsOfType(node, "packed_dimension");
  if (packed.length === 0) return undefined;
  return packed.map((item) => item.text).join("");
}

function identifiersIn(node: TsNode): string[] {
  return [...new Set(descendantsOfType(node, "simple_identifier").map((id) => id.text))];
}

function identifiersInLvalue(node: TsNode): string[] {
  if (node.type === "simple_identifier") return [node.text];
  const direct = namedChildren(node).filter((child) => child.type === "simple_identifier" || child.type === "net_lvalue" || child.type === "variable_lvalue");
  if (node.type === "simple_identifier") return [node.text];
  const ids = direct.flatMap((child) => child.type === "simple_identifier" ? [child.text] : identifiersInLvalue(child));
  if (ids.length > 0) return [...new Set(ids)];
  const first = firstSimpleId(node);
  return first ? [first.text] : [];
}

function identifierNodesInLvalue(node: TsNode): TsNode[] {
  if (node.type === "simple_identifier") return [node];
  const direct = namedChildren(node);
  const ids = direct.flatMap((child) => {
    if (child.type === "simple_identifier") return [child];
    if (child.type === "net_lvalue" || child.type === "variable_lvalue" || child.type === "concatenation" || child.type === "hierarchical_identifier") {
      return identifierNodesInLvalue(child);
    }
    return [];
  });
  if (ids.length > 0) return ids;
  const first = firstSimpleId(node);
  return first ? [first] : [];
}

function firstIdentifier(node: TsNode): string | undefined {
  return firstIdentifierNode(node)?.text;
}

function firstIdentifierNode(node: TsNode | undefined): TsNode | undefined {
  if (!node) return undefined;
  if (node.type === "simple_identifier") return node;
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (!child) continue;
    const found = firstIdentifierNode(child);
    if (found) return found;
  }
  return undefined;
}

function firstSimpleId(node: TsNode): TsNode | undefined {
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (!child) continue;
    if (child.type === "simple_identifier") return child;
    if (child.type === "module_keyword" || child.type === "parameter_port_list" || child.type === "list_of_port_declarations") continue;
    const nested = firstSimpleId(child);
    if (nested && child.type === "hierarchical_identifier") return nested;
  }
  return namedChildren(node).find((child) => child.type === "simple_identifier");
}

function lastSimpleId(node: TsNode): TsNode | undefined {
  const ids = descendantsOfType(node, "simple_identifier");
  return ids[ids.length - 1];
}

function toSpan(text: string, node: TsNode): Span {
  return spanFromOffsets(text, node.startIndex, node.endIndex);
}
