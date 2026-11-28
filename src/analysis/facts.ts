import type { FileModel, ModuleModel, Span, SymbolDecl } from "../model";
import { identifierAt } from "../model";
import type { WorkspaceIndex } from "../model";

export interface SignalFacts {
  name: string;
  decl?: SymbolDecl;
  module: ModuleModel;
  drivers: FactSite[];
  loads: FactSite[];
  clock?: string;
  analogy?: string;
}

export interface FactSite {
  file: string;
  span: Span;
  detail: string;
  blocking?: boolean;
}

export function factsAt(file: FileModel, index: WorkspaceIndex, offset: number, analogy: boolean): SignalFacts | undefined {
  const ident = identifierAt(file.text, offset);
  if (!ident) return undefined;
  const module = file.modules.find((item) => offset >= item.span.range.start && offset <= item.span.range.end);
  if (!module) {
    const moduleHit = findModules(index, ident.name)[0];
    if (!moduleHit) return undefined;
    return {
      name: ident.name,
      module: moduleHit,
      drivers: [],
      loads: [],
      analogy: analogy ? "Analogy: a module is like a class, but there is no method call. The interface is ports, and the wiring is at the instantiation." : undefined,
    };
  }
  return factsFor(module, ident.name, analogy);
}

export function factsFor(module: ModuleModel, name: string, analogy: boolean): SignalFacts {
  const decl = module.ports.find((port) => port.name === name)
    ?? module.nets.find((net) => net.name === name)
    ?? module.parameters.find((param) => param.name === name);
  const drivers: FactSite[] = [];
  const loads: FactSite[] = [];

  for (const assign of module.assigns) {
    if (assign.lhs.includes(name)) {
      drivers.push({ file: module.file, span: assign.span, detail: "continuous assign", blocking: false });
    }
    if (assign.rhsNames.includes(name)) {
      loads.push({ file: module.file, span: assign.span, detail: "read by assign" });
    }
  }
  for (const block of module.alwaysBlocks) {
    for (const write of block.writes) {
      if (write.name === name) {
        drivers.push({
          file: module.file,
          span: write.span,
          detail: `${block.kind} always, ${write.blocking ? "blocking =" : "non-blocking <="}`,
          blocking: write.blocking,
        });
      }
    }
    for (const read of block.reads) {
      if (read.name === name) loads.push({ file: module.file, span: read.span, detail: `read in ${block.kind} always` });
    }
  }
  for (const instance of module.instances) {
    instance.connections.forEach((connection, index) => {
      if (connection.signal !== name) return;
      const port = connection.port ?? `#${index + 1} positional`;
      loads.push({
        file: module.file,
        span: connection.span,
        detail: connection.positional
          ? `positional port ${port} of ${instance.instName} (${instance.moduleName})`
          : `connected to ${instance.instName}.${port}`,
      });
      if (connection.port) {
        drivers.push({
          file: module.file,
          span: connection.span,
          detail: `may be driven by output ${instance.instName}.${connection.port} if that port is an output`,
        });
      }
    });
  }

  const clock = module.alwaysBlocks.find((block) => block.kind === "ff" && block.writes.some((write) => write.name === name))?.clocks[0];
  let analogyText: string | undefined;
  if (analogy) {
    if (decl?.kind === "parameter" || decl?.kind === "localparam") {
      analogyText = "Analogy: a constructor const. Fixed at elaboration, not a runtime variable.";
    } else if (clock) {
      analogyText = `Analogy: a register, not a local variable. <= updates on the ${clock} edge.`;
    } else if (decl?.kind === "wire" || drivers.some((driver) => driver.detail.startsWith("continuous"))) {
      analogyText = "Analogy: a continuously driven wire, not stored state. Change the driver and the value changes. There is no call.";
    }
  }

  return { name, decl, module, drivers: uniqueSites(drivers), loads: uniqueSites(loads), clock, analogy: analogyText };
}

export function findModules(index: WorkspaceIndex, name: string): ModuleModel[] {
  return index.modulesByName.get(name) ?? [];
}

export function definitionOf(index: WorkspaceIndex, file: FileModel, offset: number): { file: string; span: Span } | undefined {
  const ident = identifierAt(file.text, offset);
  if (!ident) return undefined;
  const module = file.modules.find((item) => offset >= item.span.range.start && offset <= item.span.range.end);
  if (module) {
    const local = module.ports.concat(module.nets, module.parameters).find((item) => item.name === ident.name);
    if (local) return { file: module.file, span: local.nameSpan };
    const instance = module.instances.find((item) => item.instName === ident.name);
    if (instance) return { file: module.file, span: instance.nameSpan };
    const modules = findModules(index, ident.name);
    if (modules[0]) return { file: modules[0].file, span: modules[0].nameSpan };
  }
  const modules = findModules(index, ident.name);
  if (modules[0]) return { file: modules[0].file, span: modules[0].nameSpan };
  return undefined;
}

function uniqueSites(sites: FactSite[]): FactSite[] {
  const seen = new Set<string>();
  return sites.filter((site) => {
    const key = `${site.span.range.start}:${site.detail}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function hoverMarkdown(facts: SignalFacts, analogyEnabled: boolean): string {
  const decl = facts.decl;
  const lines = [
    `**${facts.name}** \`${decl?.kind ?? "name"}\`${decl?.widthText ? ` ${decl.widthText}` : ""}${decl?.direction ? ` ${decl.direction}` : ""}`,
    `module \`${facts.module.name}\``,
  ];
  if (facts.clock) lines.push(`clock: \`${facts.clock}\` (posedge flip-flop)`);
  else if (decl && decl.kind !== "parameter" && decl.kind !== "localparam") lines.push("clock: combinational, or not a flip-flop write");
  lines.push(`drivers: ${facts.drivers.length}`);
  for (const driver of facts.drivers.slice(0, 6)) lines.push(`- ${driver.detail}`);
  if (facts.drivers.length === 0) {
    lines.push("- No assignment in this module. It may be an input port, or the driver is inside an unresolved generate.");
  }
  lines.push(`loads: ${facts.loads.length}`);
  for (const load of facts.loads.slice(0, 6)) lines.push(`- ${load.detail}`);
  if (analogyEnabled && facts.analogy) lines.push("", facts.analogy);
  lines.push("", "_Syntax index, not an elaborated result. generate / interface are not expanded._");
  return lines.join("\n");
}
