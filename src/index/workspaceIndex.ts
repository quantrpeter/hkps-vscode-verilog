import * as path from "path";
import type { FileModel, ModuleModel, WorkspaceIndex } from "../model";
import { emptyIndex } from "../model";
import { detectFsm } from "../analysis/fsm";
import { attachDiagnostics } from "../analysis/diagnostics";
import { extractFile } from "../parse/extract";
import { getParser } from "../parse/treeSitter";

export interface ReaderOptions {
  macros?: Record<string, string | number | boolean>;
  wasmPath?: string;
}

export async function indexText(file: string, text: string, options: ReaderOptions = {}): Promise<FileModel> {
  const parser = await getParser(options.wasmPath);
  const tree = parser.parse(text);
  if (!tree) throw new Error(`Parser returned no tree for ${file}`);
  const defined = new Set(Object.keys(options.macros ?? {}));
  const model = extractFile(file, text, tree.rootNode, defined);
  for (const module of model.modules) {
    const fsm = detectFsm(module);
    if (fsm) module.fsm = fsm;
  }
  return attachDiagnostics(model);
}

export function rebuildModuleMap(index: WorkspaceIndex): void {
  index.modulesByName.clear();
  for (const file of index.files.values()) {
    for (const module of file.modules) {
      const list = index.modulesByName.get(module.name) ?? [];
      list.push(module);
      index.modulesByName.set(module.name, list);
    }
  }
}

export async function upsertFile(index: WorkspaceIndex, file: string, text: string, options: ReaderOptions = {}): Promise<FileModel> {
  const model = await indexText(file, text, options);
  index.files.set(file, model);
  rebuildModuleMap(index);
  return model;
}

export function createIndex(): WorkspaceIndex {
  return emptyIndex();
}

export function moduleAt(file: FileModel, offset: number): ModuleModel | undefined {
  return file.modules.find((module) => offset >= module.span.range.start && offset <= module.span.range.end);
}

export function findModules(index: WorkspaceIndex, name: string): ModuleModel[] {
  return index.modulesByName.get(name) ?? [];
}

export function filesInFolder(index: WorkspaceIndex, folder: string): FileModel[] {
  const root = folder.endsWith(path.sep) ? folder : folder + path.sep;
  return [...index.files.values()].filter((file) => file.file === folder || file.file.startsWith(root));
}

export function indexInFolder(index: WorkspaceIndex, folder: string): WorkspaceIndex {
  const scoped = emptyIndex();
  for (const file of filesInFolder(index, folder)) scoped.files.set(file.file, file);
  rebuildModuleMap(scoped);
  return scoped;
}

export function tops(index: WorkspaceIndex, folder?: string): ModuleModel[] {
  const files = folder ? filesInFolder(index, folder) : [...index.files.values()];
  const instantiated = new Set<string>();
  for (const file of files) {
    for (const module of file.modules) {
      for (const instance of module.instances) instantiated.add(instance.moduleName);
    }
  }
  const topsFound: ModuleModel[] = [];
  for (const file of files) {
    for (const module of file.modules) {
      if (!instantiated.has(module.name)) topsFound.push(module);
    }
  }
  return topsFound;
}
