import type { ModuleModel, Span, WorkspaceIndex } from "../model";
import { findModules } from "./facts";

export type LinkKind = "driven-by" | "drives" | "maybe";

export interface SignalLink {
  other: string;
  kind: LinkKind;
  via: string;
  span: Span;
  file: string;
}

export interface ConnectionReport {
  name: string;
  module: string;
  links: SignalLink[];
}

const KEYWORDS = new Set([
  "if", "else", "begin", "end", "case", "endcase", "for", "while", "assign",
  "always", "posedge", "negedge", "or", "and", "default", "input", "output",
  "inout", "wire", "reg", "logic", "module", "endmodule",
]);

export function connectionsFor(index: WorkspaceIndex, module: ModuleModel, name: string): ConnectionReport {
  const links: SignalLink[] = [];
  const seen = new Set<string>();
  const add = (link: SignalLink) => {
    if (!link.other || link.other === name || KEYWORDS.has(link.other)) return;
    const key = `${link.kind}:${link.other}:${link.via}:${link.span.range.start}`;
    if (seen.has(key)) return;
    seen.add(key);
    links.push(link);
  };

  for (const assign of module.assigns) {
    const onLhs = assign.lhs.includes(name);
    const onRhs = assign.rhsNames.includes(name);
    if (onLhs) {
      for (const other of assign.rhsNames) {
        add({ other, kind: "driven-by", via: "assign", span: assign.span, file: module.file });
      }
    }
    if (onRhs) {
      for (const other of assign.lhs) {
        add({ other, kind: "drives", via: "assign", span: assign.span, file: module.file });
      }
    }
  }

  for (const block of module.alwaysBlocks) {
    for (const write of block.writes) {
      if (write.name === name) {
        for (const other of write.rhsNames) {
          add({ other, kind: "driven-by", via: `${block.kind} always`, span: write.span, file: module.file });
        }
      } else if (write.rhsNames.includes(name)) {
        add({ other: write.name, kind: "drives", via: `${block.kind} always`, span: write.span, file: module.file });
      }
    }
  }

  for (const instance of module.instances) {
    const hit = instance.connections.find((connection) => connection.signal === name);
    if (!hit) continue;
    const child = findModules(index, instance.moduleName)[0];
    const portIndex = instance.connections.indexOf(hit);
    const childPort = hit.port
      ? child?.ports.find((port) => port.name === hit.port)
      : child?.ports[portIndex];
    const direction = childPort?.direction;

    const portName = childPort?.name ?? hit.port ?? `#${portIndex + 1}`;
    const portLabel = `${instance.instName}.${portName}`;
    if (direction === "input") {
      add({ other: portLabel, kind: "drives", via: `input port of ${instance.instName}`, span: hit.span, file: module.file });
    } else if (direction === "output" || direction === "inout") {
      add({ other: portLabel, kind: "driven-by", via: `${direction} port of ${instance.instName}`, span: hit.span, file: module.file });
    } else {
      add({ other: portLabel, kind: "maybe", via: `port direction of ${instance.moduleName}.${portName} is unknown`, span: hit.span, file: module.file });
    }
    if (child && childPort) {
      for (const peer of relatedPorts(child, childPort.name)) {
        const peerConnection = instance.connections.find((item, indexOf) => (item.port ?? child.ports[indexOf]?.name) === peer.name);
        if (!peerConnection?.signal || peerConnection.signal === name) continue;
        add({
          other: peerConnection.signal,
          kind: "maybe",
          via: `${name} reaches ${childPort.name}, which ${peer.how} ${peer.name} inside ${instance.moduleName}; that port is connected to ${peerConnection.signal}`,
          span: peerConnection.span,
          file: module.file,
        });
      }
    }
  }

  for (const parent of parentsOf(index, module.name)) {
    for (const instance of parent.instances) {
      if (instance.moduleName !== module.name) continue;
      const connection = instance.connections.find((item, indexOf) => {
        const port = item.port ?? parentPortName(module, indexOf);
        return port === name;
      });
      if (!connection?.signal) continue;
      const decl = module.ports.find((port) => port.name === name);
      const kind: LinkKind = decl?.direction === "output" ? "drives" : decl?.direction === "input" ? "driven-by" : "maybe";
      const arrow = kind === "driven-by" ? "←" : "→";
      add({
        other: connection.signal,
        kind,
        via: kind === "driven-by"
          ? `parent wire, connected at ${parent.name}.${instance.instName} ${arrow} ${name}`
          : kind === "drives"
            ? `parent wire, driven through ${parent.name}.${instance.instName}.${name}`
            : `parent wire, connected at ${parent.name}.${instance.instName}.${name}; port direction unknown`,
        span: connection.span,
        file: parent.file,
      });
    }
  }

  const order: Record<LinkKind, number> = { "driven-by": 0, drives: 1, maybe: 2 };
  links.sort((a, b) => order[a.kind] - order[b.kind] || a.other.localeCompare(b.other));
  return { name, module: module.name, links };
}

function parentsOf(index: WorkspaceIndex, moduleName: string): ModuleModel[] {
  const parents: ModuleModel[] = [];
  for (const file of index.files.values()) {
    for (const module of file.modules) {
      if (module.instances.some((instance) => instance.moduleName === moduleName)) parents.push(module);
    }
  }
  return parents;
}

function parentPortName(module: ModuleModel, index: number): string | undefined {
  return module.ports[index]?.name;
}

function relatedPorts(module: ModuleModel, port: string): { name: string; how: string }[] {
  const found = new Map<string, string>();
  const note = (name: string, how: string) => {
    if (name !== port && module.ports.some((item) => item.name === name)) found.set(name, how);
  };
  for (const assign of module.assigns) {
    if (assign.rhsNames.includes(port)) for (const lhs of assign.lhs) note(lhs, "drives");
    if (assign.lhs.includes(port)) for (const rhs of assign.rhsNames) note(rhs, "is driven by");
  }
  for (const block of module.alwaysBlocks) {
    for (const write of block.writes) {
      if (write.rhsNames.includes(port)) note(write.name, "drives");
      if (write.name === port) for (const rhs of write.rhsNames) note(rhs, "is driven by");
    }
  }
  return [...found.entries()].map(([name, how]) => ({ name, how }));
}

export function connectionMarkdown(report: ConnectionReport): string {
  if (report.links.length === 0) {
    return `**${report.name}** in \`${report.module}\`\n\nNo other signal is connected in this syntax index. It may be unused, or the link is inside an unresolved generate.`;
  }
  const groups: { kind: LinkKind; title: string }[] = [
    { kind: "driven-by", title: "Driven by" },
    { kind: "drives", title: "Drives" },
    { kind: "maybe", title: "May connect to" },
  ];
  const lines = [`**${report.name}** in \`${report.module}\``, ""];
  for (const group of groups) {
    const items = report.links.filter((link) => link.kind === group.kind);
    if (items.length === 0) continue;
    lines.push(`**${group.title}**`);
    for (const item of items) lines.push(`- \`${item.other}\` — ${item.via}`);
    lines.push("");
  }
  lines.push("_Click a row to jump. \"May connect\" is a syntax guess, not elaboration._");
  return lines.join("\n");
}
