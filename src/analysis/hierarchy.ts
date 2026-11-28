import type { Instance, ModuleModel } from "../model";
import type { WorkspaceIndex } from "../model";
import { tops } from "../index/workspaceIndex";

export interface HierarchyNode {
  label: string;
  description: string;
  module: ModuleModel;
  jumpFile: string;
  jumpSpan: ModuleModel["nameSpan"];
  instance?: Instance;
  children: HierarchyNode[];
  truncated: boolean;
}

export function buildHierarchy(index: WorkspaceIndex, maxDepth = 8): HierarchyNode[] {
  const roots = tops(index);
  return roots.map((module) => expand(index, module, 0, maxDepth, new Set()));
}

function expand(index: WorkspaceIndex, module: ModuleModel, depth: number, maxDepth: number, stack: Set<string>): HierarchyNode {
  const node: HierarchyNode = {
    label: module.name,
    description: module.file,
    module,
    jumpFile: module.file,
    jumpSpan: module.nameSpan,
    children: [],
    truncated: false,
  };
  if (depth >= maxDepth || stack.has(module.name)) {
    node.truncated = stack.has(module.name);
    return node;
  }
  const next = new Set(stack);
  next.add(module.name);
  for (const instance of module.instances) {
    const defs = index.modulesByName.get(instance.moduleName) ?? [];
    const override = instance.paramOverrides.map((item) => item.name ? `.${item.name}(${item.valueText})` : item.valueText).join(", ");
    const childModule = defs[0];
    const child = childModule
      ? expand(index, childModule, depth + 1, maxDepth, next)
      : {
          label: instance.moduleName,
          description: "definition not in workspace",
          module,
          jumpFile: module.file,
          jumpSpan: instance.nameSpan,
          children: [],
          truncated: true,
        };
    child.jumpFile = module.file;
    child.jumpSpan = instance.nameSpan;
    child.instance = instance;
    child.label = `${instance.instName}: ${instance.moduleName}`;
    child.description = [
      instance.inGenerate ? "generate, not elaborated" : "",
      override ? `#(${override})` : "",
      defs.length > 1 ? `${defs.length} definitions` : "",
      childModule ? childModule.file : "unresolved",
    ].filter(Boolean).join(" · ");
    node.children.push(child);
  }
  return node;
}
