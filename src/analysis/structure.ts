import type { Instance, ModuleModel, PortDirection, Span, WorkspaceIndex } from "../model";
import { indexInFolder, tops } from "../index/workspaceIndex";

export interface StructurePort {
  name: string;
  signal?: string;
  direction: PortDirection;
  span: Span;
  file: string;
}

export interface StructurePart {
  id: string;
  instName: string;
  moduleName: string;
  file: string;
  fileLabel: string;
  parentId: string;
  ports: StructurePort[];
  span: Span;
  nameSpan: Span;
  parts: string[];
}

export interface StructureWire {
  id: string;
  signal: string;
  fromId: string;
  fromPort: string;
  toId: string;
  toPort: string;
  span: Span;
  file: string;
}

export interface StructureDiagram {
  title: string;
  subtitle: string;
  top: string;
  file: string;
  parts: StructurePart[];
  wires: StructureWire[];
  note: string;
}

export function buildStructure(index: WorkspaceIndex, preferredTop?: string, folder?: string): StructureDiagram | undefined {
  const scoped = folder ? indexInFolder(index, folder) : index;
  const candidates = tops(scoped).filter((module) => module.instances.length > 0);
  const top = (preferredTop ? candidates.find((module) => module.name === preferredTop) : undefined)
    ?? candidates.sort((a, b) => b.instances.length - a.instances.length)[0];
  if (!top) return undefined;

  const parts: StructurePart[] = [];
  const wires: StructureWire[] = [];
  walk(scoped, top, "top", parts, wires, new Set());
  if (parts.length === 0) return undefined;
  return {
    title: `${top.name} component graph`,
    subtitle: "Boxes are module instances. A line means they share a wire.",
    top: top.name,
    file: top.file,
    parts,
    wires,
    note: "Click a box to open that module. Click a line to jump to the port connection. Clock and reset wires are included.",
  };
}

function walk(
  index: WorkspaceIndex,
  module: ModuleModel,
  parentId: string,
  parts: StructurePart[],
  wires: StructureWire[],
  stack: Set<string>
): void {
  const here: StructurePart[] = [];
  for (const instance of module.instances) {
    const child = index.modulesByName.get(instance.moduleName)?.[0];
    const part: StructurePart = {
      id: `${parentId}/${instance.instName}`,
      instName: instance.instName,
      moduleName: instance.moduleName,
      file: child?.file ?? module.file,
      fileLabel: fileLabel(child?.file ?? `${instance.moduleName}.v`),
      parentId,
      ports: portsOf(instance, child, module.file),
      span: instance.span,
      nameSpan: child?.nameSpan ?? instance.nameSpan,
      parts: [],
    };
    here.push(part);
    parts.push(part);
  }
  wires.push(...wiresBetween(here, module.file));
  if (stack.has(module.name)) return;
  const next = new Set(stack);
  next.add(module.name);
  for (const part of here) {
    const child = index.modulesByName.get(part.moduleName)?.[0];
    if (!child || child.instances.length === 0) continue;
    const before = parts.length;
    walk(index, child, part.id, parts, wires, next);
    part.parts = parts.slice(before).filter((item) => item.parentId === part.id).map((item) => item.id);
  }
}

function portsOf(instance: Instance, child: ModuleModel | undefined, parentFile: string): StructurePort[] {
  const ports: StructurePort[] = [];
  instance.connections.forEach((connection, index) => {
    const portName = connection.port ?? child?.ports[index]?.name ?? `#${index + 1}`;
    const decl = portName.startsWith("#") ? undefined : child?.ports.find((port) => port.name === portName);
    ports.push({
      name: portName,
      signal: connection.signal,
      direction: decl?.direction ?? "unknown",
      span: connection.span,
      file: parentFile,
    });
  });
  return ports;
}

function wiresBetween(parts: StructurePart[], file: string): StructureWire[] {
  const bySignal = new Map<string, { part: StructurePart; port: StructurePort }[]>();
  for (const part of parts) {
    for (const port of part.ports) {
      if (!port.signal) continue;
      const list = bySignal.get(port.signal) ?? [];
      list.push({ part, port });
      bySignal.set(port.signal, list);
    }
  }
  const wires: StructureWire[] = [];
  for (const [signal, ends] of bySignal) {
    const drivers = ends.filter((end) => end.port.direction === "output");
    const loads = ends.filter((end) => end.port.direction !== "output");
    const sources = drivers.length ? drivers : ends;
    const sinks = drivers.length ? loads : ends;
    for (const source of sources) {
      for (const sink of sinks) {
        if (source.part.id === sink.part.id && source.port.name === sink.port.name) continue;
        if (!drivers.length && source.part.id >= sink.part.id) continue;
        wires.push({
          id: `${signal}:${source.part.id}.${source.port.name}->${sink.part.id}.${sink.port.name}`,
          signal,
          fromId: source.part.id,
          fromPort: source.port.name,
          toId: sink.part.id,
          toPort: sink.port.name,
          span: sink.port.span,
          file,
        });
      }
    }
  }
  return wires;
}

function fileLabel(file: string): string {
  const slash = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"));
  return slash >= 0 ? file.slice(slash + 1) : file;
}

export function structureJump(diagram: StructureDiagram, id: string): { file: string; span: Span } | undefined {
  const part = diagram.parts.find((item) => item.id === id);
  if (part) return { file: part.file, span: part.nameSpan };
  const wire = diagram.wires.find((item) => item.id === id || item.signal === id);
  if (wire) return { file: wire.file, span: wire.span };
  return undefined;
}
