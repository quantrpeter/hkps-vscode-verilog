import * as path from "path";
import * as vscode from "vscode";
import { connectionsFor, type ConnectionReport, type SignalLink } from "./analysis/connections";
import { buildStructure, structureJump, type StructureDiagram } from "./analysis/structure";
import { analyzeFile } from "./analysis/diagnostics";
import { definitionOf, factsAt, hoverMarkdown } from "./analysis/facts";
import { buildHierarchy, type HierarchyNode } from "./analysis/hierarchy";
import { createIndex, indexInFolder, moduleAt, upsertFile } from "./index/workspaceIndex";
import type { FileModel, Span, WorkspaceIndex } from "./model";
import { identifierAt, pointToOffset } from "./model";
import { setExtensionRoot } from "./parse/treeSitter";

const index: WorkspaceIndex = createIndex();
let analogyEnabled = true;
let clockDecorations = true;
let portDirections = true;
let macros: Record<string, string | number | boolean> = {};
const clockDecoration = vscode.window.createTextEditorDecorationType({
  textDecoration: "underline",
  overviewRulerColor: "#c4a35a",
  overviewRulerLane: vscode.OverviewRulerLane.Right,
});
const inactiveDecoration = vscode.window.createTextEditorDecorationType({
  opacity: "0.38",
});
const connectedDecoration = vscode.window.createTextEditorDecorationType({
  backgroundColor: "rgba(86, 156, 214, 0.28)",
  overviewRulerColor: "#569cd6",
  overviewRulerLane: vscode.OverviewRulerLane.Center,
});
const maybeConnectedDecoration = vscode.window.createTextEditorDecorationType({
  backgroundColor: "rgba(196, 163, 90, 0.22)",
  border: "1px dashed rgba(196, 163, 90, 0.8)",
});
const portDirectionDecoration = vscode.window.createTextEditorDecorationType({});
const diagnosticCollection = vscode.languages.createDiagnosticCollection("hkps-verilog");
const output = vscode.window.createOutputChannel("HKPS Verilog");
let indexError: string | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  setExtensionRoot(context.extensionPath);
  readConfig();
  output.appendLine(`HKPS Verilog activated from ${context.extensionPath}`);
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("hkps")) {
        readConfig();
        void reindexAll();
      }
    })
  );

  const hierarchyProvider = new HierarchyProvider();
  const connectionView = vscode.window.registerWebviewViewProvider("hkps.connections", connectionViewProvider, {
    webviewOptions: { retainContextWhenHidden: true },
  });
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider("hkps.hierarchy", hierarchyProvider),
    connectionView
  );

  const selector: vscode.DocumentSelector = [
    { language: "verilog" },
    { language: "systemverilog" },
  ];
  context.subscriptions.push(
    vscode.languages.registerHoverProvider(selector, new ReaderHover()),
    vscode.languages.registerDefinitionProvider(selector, new ReaderDefinition()),
    vscode.languages.registerDocumentSymbolProvider(selector, new ReaderSymbols()),
    vscode.languages.registerCodeLensProvider(selector, new ReaderCodeLens()),
    vscode.languages.registerFoldingRangeProvider(selector, new ReaderFolding()),
    diagnosticCollection,
    clockDecoration,
    inactiveDecoration,
    connectedDecoration,
    maybeConnectedDecoration,
    portDirectionDecoration
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("hkps.showHierarchy", () => vscode.commands.executeCommand("hkps.hierarchy.focus")),
    vscode.commands.registerCommand("hkps.traceDrivers", async () => showSites("drivers")),
    vscode.commands.registerCommand("hkps.traceLoads", async () => showSites("loads")),
    vscode.commands.registerCommand("hkps.showConnections", showConnections),
    vscode.commands.registerCommand("hkps.explainAlways", explainAlways),
    vscode.commands.registerCommand("hkps.showFsm", showFsm),
    vscode.commands.registerCommand("hkps.showStructure", showStructure),
    vscode.commands.registerCommand("hkps.refreshIndex", async () => {
      await reindexAll();
      hierarchyProvider.refresh();
    }),
    vscode.commands.registerCommand("hkps.revealSpan", async (file: string, start: number, end: number) => {
      await reveal(file, { start: offsetPoint(start), end: offsetPoint(end), range: { start, end } }, start, end);
    }),
    vscode.workspace.onDidOpenTextDocument((document) => {
      void indexDocument(document).then(() => hierarchyProvider.refresh());
    }),
    vscode.workspace.onDidSaveTextDocument(() => { hierarchyProvider.refresh(); }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (!isVerilog(event.document)) return;
      void indexDocument(event.document).then(() => hierarchyProvider.refresh());
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) decorate(editor);
    }),
    vscode.window.onDidChangeTextEditorSelection((event) => {
      if (event.kind === vscode.TextEditorSelectionChangeKind.Mouse) {
        void showConnections(event.textEditor);
      }
    })
  );

  await reindexAll();
  hierarchyProvider.refresh();
  if (vscode.window.activeTextEditor) decorate(vscode.window.activeTextEditor);
}

export function deactivate(): void {
  diagnosticCollection.dispose();
}

function readConfig(): void {
  const config = vscode.workspace.getConfiguration("hkps");
  analogyEnabled = config.get<boolean>("analogy.enabled", true);
  clockDecorations = config.get<boolean>("clockDecorations", true);
  portDirections = config.get<boolean>("portDirections", true);
  macros = config.get<Record<string, string | number | boolean>>("macros", {});
}

async function reindexAll(only?: string, progress?: vscode.Progress<{ message?: string; increment?: number }>): Promise<void> {
  const folders = only
    ? (vscode.workspace.workspaceFolders ?? []).filter((folder) => folder.uri.fsPath === only)
    : (vscode.workspace.workspaceFolders ?? []);
  const files = new Map<string, string>();
  for (const folder of folders) {
    const found = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, "**/*.{v,vh,sv,svh}"), "**/{node_modules,.git,dist,dist-test,obj_dir,target}/**");
    for (const file of found) {
      try {
        files.set(file.fsPath, new TextDecoder().decode(await vscode.workspace.fs.readFile(file)));
      } catch (error) {
        output.appendLine(`skip ${file.fsPath}: ${errorText(error)}`);
      }
    }
  }
  for (const document of vscode.workspace.textDocuments) {
    if (!isVerilog(document) || document.uri.scheme !== "file") continue;
    if (only && folderOf(document.uri.fsPath) !== only) continue;
    files.set(document.uri.fsPath, document.getText());
  }
  output.appendLine(`indexing ${files.size} Verilog file(s)${only ? ` in ${only}` : ""}`);
  const step = files.size ? 100 / files.size : 100;
  let done = 0;
  for (const [file, text] of files) {
    progress?.report({ message: path.basename(file), increment: done === 0 ? 0 : step });
    await indexPath(file, text);
    done += 1;
  }
  progress?.report({ message: "Drawing diagram", increment: step });
  if (vscode.window.activeTextEditor) decorate(vscode.window.activeTextEditor);
}

async function indexPath(file: string, text: string): Promise<void> {
  try {
    const model = await upsertFile(index, file, text, { macros });
    indexError = undefined;
    const document = vscode.workspace.textDocuments.find((item) => item.uri.fsPath === file);
    if (document) publishDiagnostics(document, model);
    output.appendLine(`${path.basename(file)}: ${model.modules.length} module(s)`);
  } catch (error) {
    indexError = errorText(error);
    output.appendLine(`${file}: ${indexError}`);
    if (error instanceof Error && error.stack) output.appendLine(error.stack);
    output.show(true);
  }
}

async function indexDocument(document: vscode.TextDocument): Promise<void> {
  if (!isVerilog(document) || document.uri.scheme !== "file") return;
  await indexPath(document.uri.fsPath, document.getText());
  if (vscode.window.activeTextEditor?.document.uri.toString() === document.uri.toString()) {
    decorate(vscode.window.activeTextEditor);
  }
}

function publishDiagnostics(document: vscode.TextDocument, model: FileModel): void {
  const diagnostics = analyzeFile(model).map((item) => {
    const diagnostic = new vscode.Diagnostic(toRange(item.span), item.message, toSeverity(item.severity));
    diagnostic.source = "hkps";
    diagnostic.code = item.code;
    return diagnostic;
  });
  diagnosticCollection.set(document.uri, diagnostics);
}

function decorate(editor: vscode.TextEditor): void {
  const model = index.files.get(editor.document.uri.fsPath);
  if (!model) return;
  const clocks: vscode.DecorationOptions[] = [];
  if (clockDecorations) {
    for (const module of model.modules) {
      for (const block of module.alwaysBlocks) {
        if (block.kind !== "ff" || block.clocks.length === 0) continue;
        for (const write of block.writes) {
          clocks.push({
            range: toRange(write.nameSpan),
            hoverMessage: `${write.name} updates on posedge ${block.clocks[0]}`,
          });
        }
      }
    }
  }
  const inactive = model.ifdefs
    .filter((region) => !region.active)
    .map((region) => ({
      range: toRange(region.bodySpan),
      hoverMessage: `\`ifdef ${region.macro} is inactive under hkps.macros`,
    }));
  editor.setDecorations(clockDecoration, clocks);
  editor.setDecorations(inactiveDecoration, inactive);
  editor.setDecorations(portDirectionDecoration, portDirections ? portDirectionMarks(editor.document, model) : []);
}

function portDirectionMarks(document: vscode.TextDocument, model: FileModel): vscode.DecorationOptions[] {
  const marks: vscode.DecorationOptions[] = [];
  for (const module of model.modules) {
    for (const instance of module.instances) {
      const child = index.modulesByName.get(instance.moduleName)?.[0];
      if (!child) continue;
      instance.connections.forEach((connection, position) => {
        const port = connection.port
          ? child.ports.find((item) => item.name === connection.port)
          : child.ports[position];
        if (!port?.direction) return;
        const tone = directionTones[port.direction];
        if (!tone) return;
        const line = connection.span.end.line;
        if (line >= document.lineCount) return;
        marks.push({
          range: new vscode.Range(document.lineAt(line).range.end, document.lineAt(line).range.end),
          renderOptions: {
            after: {
              contentText: port.direction,
              margin: "0 0 0 1.5em",
              color: tone.text,
              backgroundColor: tone.fill,
              border: `1px solid ${tone.line}`,
              fontWeight: "bold",
              textDecoration: "none; border-radius: 999px; padding: 0 0.7em; font-size: 0.85em;",
            },
          },
        });
      });
    }
  }
  return marks;
}

const directionTones: Record<string, { text: string; fill: string; line: string }> = {
  input: { text: "#448e73", fill: "rgba(80, 180, 150, 0.22)", line: "rgba(80, 200, 170, 0.85)" },
  output: { text: "#da9554", fill: "rgba(230, 140, 70, 0.22)", line: "rgba(240, 150, 80, 0.85)" },
  inout: { text: "#4d7fd5", fill: "rgba(90, 140, 230, 0.22)", line: "rgba(100, 160, 240, 0.85)" },
};


class ReaderHover implements vscode.HoverProvider {
  provideHover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined {
    const model = index.files.get(document.uri.fsPath);
    if (!model) return undefined;
    const offset = document.offsetAt(position);
    const facts = factsAt(model, index, offset, analogyEnabled);
    if (!facts) return undefined;
    const ident = identifierAt(model.text, offset);
    if (!ident) return undefined;
    return new vscode.Hover(new vscode.MarkdownString(hoverMarkdown(facts, analogyEnabled)), new vscode.Range(document.positionAt(ident.start), document.positionAt(ident.end)));
  }
}

class ReaderDefinition implements vscode.DefinitionProvider {
  provideDefinition(document: vscode.TextDocument, position: vscode.Position): vscode.Location | undefined {
    const model = index.files.get(document.uri.fsPath);
    if (!model) return undefined;
    const found = definitionOf(index, model, document.offsetAt(position));
    if (!found) return undefined;
    return new vscode.Location(vscode.Uri.file(found.file), toRange(found.span));
  }
}

class ReaderSymbols implements vscode.DocumentSymbolProvider {
  provideDocumentSymbols(document: vscode.TextDocument): vscode.DocumentSymbol[] {
    const model = index.files.get(document.uri.fsPath);
    if (!model) return [];
    return model.modules.map((module) => {
      const symbol = new vscode.DocumentSymbol(module.name, "module", vscode.SymbolKind.Module, toRange(module.span), toRange(module.nameSpan));
      for (const port of module.ports) {
        symbol.children.push(new vscode.DocumentSymbol(port.name, `${port.direction ?? ""} ${port.kind} ${port.widthText ?? ""}`.trim(), vscode.SymbolKind.Property, toRange(port.span), toRange(port.nameSpan)));
      }
      for (const param of module.parameters) {
        symbol.children.push(new vscode.DocumentSymbol(param.name, param.kind, vscode.SymbolKind.Constant, toRange(param.span), toRange(param.nameSpan)));
      }
      for (const net of module.nets) {
        symbol.children.push(new vscode.DocumentSymbol(net.name, `${net.kind} ${net.widthText ?? ""}`.trim(), vscode.SymbolKind.Variable, toRange(net.span), toRange(net.nameSpan)));
      }
      for (const instance of module.instances) {
        symbol.children.push(new vscode.DocumentSymbol(instance.instName, instance.moduleName, vscode.SymbolKind.Object, toRange(instance.span), toRange(instance.nameSpan)));
      }
      for (const block of module.alwaysBlocks) {
        symbol.children.push(new vscode.DocumentSymbol(block.kind, block.clocks.join(", ") || "always", vscode.SymbolKind.Event, toRange(block.span), toRange(block.keywordSpan)));
      }
      return symbol;
    });
  }
}

class ReaderCodeLens implements vscode.CodeLensProvider {
  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const model = index.files.get(document.uri.fsPath);
    if (!model) return [];
    const lenses: vscode.CodeLens[] = [];
    for (const module of model.modules) {
      for (const block of module.alwaysBlocks) {
        lenses.push(new vscode.CodeLens(toRange(block.keywordSpan), {
          title: `${block.kind}${block.clocks[0] ? " @" + block.clocks[0] : ""}: ${block.summary}`,
          command: "hkps.explainAlways",
          arguments: [document.uri, block.span.range.start],
        }));
      }
      if (module.fsm) {
        lenses.push(new vscode.CodeLens(toRange(module.nameSpan), {
          title: module.fsm.confidence === "high" ? `FSM ${module.fsm.stateReg}: show graph` : `Possible FSM ${module.fsm.stateReg}: not confident`,
          command: "hkps.showFsm",
          arguments: [document.uri, module.span.range.start],
        }));
      }
    }
    return lenses;
  }
}

class ReaderFolding implements vscode.FoldingRangeProvider {
  provideFoldingRanges(document: vscode.TextDocument): vscode.FoldingRange[] {
    const model = index.files.get(document.uri.fsPath);
    if (!model) return [];
    const ranges: vscode.FoldingRange[] = [];
    for (const module of model.modules) {
      ranges.push(new vscode.FoldingRange(module.span.start.line, module.span.end.line, vscode.FoldingRangeKind.Region));
      for (const block of module.alwaysBlocks) {
        ranges.push(new vscode.FoldingRange(block.span.start.line, block.span.end.line, vscode.FoldingRangeKind.Region));
      }
    }
    return ranges;
  }
}

class HierarchyProvider implements vscode.TreeDataProvider<HierarchyNode> {
  private emitter = new vscode.EventEmitter<HierarchyNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  refresh(): void { this.emitter.fire(undefined); }
  getTreeItem(element: HierarchyNode): vscode.TreeItem {
    const item = new vscode.TreeItem(element.label, element.children.length ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
    item.description = element.description;
    item.tooltip = element.truncated ? "truncated or unresolved; not elaborated" : element.description;
    item.command = {
      command: "hkps.revealSpan",
      title: "Open",
      arguments: [element.jumpFile, element.jumpSpan.range.start, element.jumpSpan.range.end],
    };
    return item;
  }
  getChildren(element?: HierarchyNode): HierarchyNode[] {
    if (indexError && !element) return [];
    if (!element) return buildHierarchy(index);
    return element.children;
  }
}

async function showConnections(editor?: vscode.TextEditor): Promise<void> {
  const active = editor?.document ? editor : vscode.window.activeTextEditor;
  if (!active?.document || !isVerilog(active.document)) return;
  const model = index.files.get(active.document.uri.fsPath);
  if (!model) return;
  const offset = active.document.offsetAt(active.selection.active);
  const module = moduleAt(model, offset);
  const ident = identifierAt(model.text, offset);
  if (!module || !ident) {
    clearConnectionMarks(active);
    return;
  }
  const known = module.ports.concat(module.nets, module.parameters).some((item) => item.name === ident.name)
    || module.assigns.some((assign) => assign.lhs.includes(ident.name) || assign.rhsNames.includes(ident.name))
    || module.alwaysBlocks.some((block) => block.writes.some((write) => write.name === ident.name) || block.reads.some((read) => read.name === ident.name))
    || module.instances.some((instance) => instance.connections.some((connection) => connection.signal === ident.name));
  if (!known) {
    clearConnectionMarks(active);
    return;
  }
  const report = connectionsFor(indexInFolder(index, path.dirname(active.document.uri.fsPath)), module, ident.name);
  paintConnections(active, model.text, ident.name, report.links);
  showConnectionPanel(report);
}

let connectionLinks: SignalLink[] = [];

class ConnectionViewProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private report: ConnectionReport | undefined;

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.onDidReceiveMessage(async (message: { index?: number }) => {
      const link = connectionLinks[message.index ?? -1];
      if (!link) return;
      await reveal(link.file, link.span, link.span.range.start, link.span.range.end);
    });
    view.webview.html = this.report ? connectionHtml(this.report) : connectionEmptyHtml();
  }

  show(report: ConnectionReport): void {
    this.report = report;
    if (this.view) {
      this.view.webview.html = connectionHtml(report);
      this.view.title = report.name;
    }
  }
}

const connectionViewProvider = new ConnectionViewProvider();

function showConnectionPanel(report: ConnectionReport): void {
  connectionLinks = report.links;
  connectionViewProvider.show(report);
}

function paintConnections(editor: vscode.TextEditor, text: string, name: string, links: SignalLink[]): void {
  const sure: vscode.DecorationOptions[] = [];
  const maybe: vscode.DecorationOptions[] = [];
  const wanted = new Map<string, SignalLink["kind"]>();
  for (const link of links) {
    const other = link.other.split(" ")[0].split("←")[0].trim();
    const local = other.includes(".") ? other.slice(other.lastIndexOf(".") + 1) : other;
    if (!wanted.has(local) || link.kind !== "maybe") wanted.set(local, link.kind);
  }
  wanted.set(name, "drives");
  const pattern = new RegExp(`\\b(${[...wanted.keys()].map(escapeRegExp).join("|")})\\b`, "g");
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    const kind = wanted.get(match[1]);
    const start = editor.document.positionAt(match.index);
    const end = editor.document.positionAt(match.index + match[1].length);
    const option = {
      range: new vscode.Range(start, end),
      hoverMessage: match[1] === name ? `${name}: selected` : `${name} ${kind === "maybe" ? "may connect to" : "connects to"} ${match[1]}`,
    };
    if (kind === "maybe" && match[1] !== name) maybe.push(option);
    else sure.push(option);
  }
  editor.setDecorations(connectedDecoration, sure);
  editor.setDecorations(maybeConnectedDecoration, maybe);
}

function clearConnectionMarks(editor: vscode.TextEditor): void {
  editor.setDecorations(connectedDecoration, []);
  editor.setDecorations(maybeConnectedDecoration, []);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function showSites(which: "drivers" | "loads"): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return;
  const model = index.files.get(editor.document.uri.fsPath);
  if (!model) return;
  const facts = factsAt(model, index, editor.document.offsetAt(editor.selection.active), analogyEnabled);
  if (!facts) {
    vscode.window.showInformationMessage("Cursor is not on a signal.");
    return;
  }
  const sites = which === "drivers" ? facts.drivers : facts.loads;
  if (sites.length === 0) {
    vscode.window.showInformationMessage(which === "drivers"
      ? `${facts.name}: no assignment in this module. It may be an input, or the driver is inside an unresolved generate.`
      : `${facts.name}: no reads in this module.`);
    return;
  }
  const picked = await vscode.window.showQuickPick(sites.map((site) => ({
    label: site.detail,
    description: `${site.file}:${site.span.start.line + 1}`,
    site,
  })), { placeHolder: `${facts.name} ${which}` });
  if (!picked) return;
  await reveal(picked.site.file, picked.site.span, picked.site.span.range.start, picked.site.span.range.end);
}

async function explainAlways(uri?: vscode.Uri, offset?: number): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  const document = uri ? await vscode.workspace.openTextDocument(uri) : editor?.document;
  if (!document) return;
  const model = index.files.get(document.uri.fsPath);
  if (!model) return;
  const at = offset ?? (editor ? document.offsetAt(editor.selection.active) : 0);
  const module = moduleAt(model, at);
  const block = module?.alwaysBlocks.find((item) => at >= item.span.range.start && at <= item.span.range.end)
    ?? module?.alwaysBlocks.slice().sort((a, b) => Math.abs(a.span.range.start - at) - Math.abs(b.span.range.start - at))[0];
  if (!block) {
    vscode.window.showInformationMessage("No always block at this position.");
    return;
  }
  const lines = [block.summary];
  if (analogyEnabled && block.analogy) lines.push(block.analogy);
  if (block.confidence === "low") lines.push("Low confidence. Do not treat this classification as a synthesis result.");
  vscode.window.showInformationMessage(lines.join(" "));
}

function folderOf(file: string | undefined): string | undefined {
  if (!file) return undefined;
  return vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file))?.uri.fsPath
    ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

async function showStructure(): Promise<void> {
  const active = vscode.window.activeTextEditor?.document.uri.fsPath;
  const folder = folderOf(active);
  const diagram = await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification,
    title: "HKPS component structure",
    cancellable: false,
  }, async (progress) => {
    progress.report({ message: "Scanning Verilog files" });
    await reindexAll(folder, progress);
    const preferred = active ? index.files.get(active)?.modules.find((module) => module.instances.length > 0)?.name : undefined;
    return buildStructure(index, preferred, folder);
  });
  if (!diagram) {
    vscode.window.showInformationMessage(folder
      ? `No instantiating module in ${folder}. Open a folder of Verilog files first.`
      : "Open a folder of Verilog files first.");
    return;
  }
  const panel = vscode.window.createWebviewPanel("hkps.structure", diagram.title, vscode.ViewColumn.Beside, { enableScripts: true });
  panel.webview.html = structureHtml(diagram);
  const disposable = panel.webview.onDidReceiveMessage(async (message: { id?: string; svg?: string; command?: string }) => {
    if (message.svg) {
      await saveStructureSvg(diagram, message.svg);
      return;
    }
    if (message.command === "fill") {
      await fillEditor();
      return;
    }
    if (!message.id) return;
    const jump = structureJump(diagram, message.id);
    if (!jump) return;
    await reveal(jump.file, jump.span, jump.span.range.start, jump.span.range.end);
  });
  panel.onDidDispose(() => disposable.dispose());
}

async function fillEditor(): Promise<void> {
  await vscode.commands.executeCommand("workbench.action.closeSidebar");
  await vscode.commands.executeCommand("workbench.action.closePanel");
  await vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar");
  await vscode.commands.executeCommand("workbench.action.maximizeEditorHideSidebar");
}

async function saveStructureSvg(diagram: StructureDiagram, svg: string): Promise<void> {
  if (!svg.startsWith("<svg") || svg.length > 8_000_000) {
    vscode.window.showErrorMessage("Could not read the diagram.");
    return;
  }
  const target = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(path.join(path.dirname(diagram.file), `${diagram.top}.svg`)),
    filters: { SVG: ["svg"] },
    saveLabel: "Save SVG",
  });
  if (!target) return;
  await vscode.workspace.fs.writeFile(target, Buffer.from(svg, "utf8"));
  vscode.window.showInformationMessage(`Saved ${path.basename(target.fsPath)}`);
}

function structureHtml(diagram: StructureDiagram): string {
  const payload = JSON.stringify({
    parts: diagram.parts.map((part) => ({
      id: part.id,
      instName: part.instName,
      moduleName: part.moduleName,
      fileLabel: part.fileLabel,
      parentId: part.parentId,
    })),
    wires: diagram.wires.map((wire) => ({
      id: wire.id,
      signal: wire.signal,
      fromId: wire.fromId,
      toId: wire.toId,
    })),
  }).replace(/</g, "\\u003c");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    body { margin: 0; color: var(--vscode-foreground); background: var(--vscode-editor-background); font: 13px/1.4 var(--vscode-font-family); }
    header, footer { padding: 12px 16px; }
    h1 { margin: 0; font-size: 18px; }
    header p, footer { color: var(--vscode-descriptionForeground); margin: 4px 0 0; }
    .bar { display: flex; gap: 6px; align-items: center; padding: 0 16px 8px; }
    .bar button { padding: 3px 10px; border: 1px solid var(--vscode-panel-border, #888); background: transparent; color: inherit; cursor: pointer; font: inherit; }
    .bar button:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
    #pct { min-width: 48px; color: var(--vscode-descriptionForeground); font-variant-numeric: tabular-nums; }
    .stage { position: relative; height: calc(100vh - 132px); min-height: 360px; overflow: auto; }
    svg { display: block; transform-origin: 0 0; }
    .box { fill: var(--vscode-editor-background); stroke: var(--vscode-foreground); cursor: pointer; }
    .box:hover, .box.on { stroke: var(--vscode-focusBorder, #3794ff); stroke-width: 2; }
    .inst { font: 13px var(--vscode-editor-font-family); fill: var(--vscode-foreground); }
    .mod { font: 11px var(--vscode-font-family); fill: var(--vscode-descriptionForeground); }
    .net { fill: none; stroke: #3c78b4; stroke-width: 1.5; cursor: pointer; }
    .net.clock { stroke: #b8883a; }
    .net:hover, .net.on { stroke-width: 3; }
    .tag { font: 11px var(--vscode-editor-font-family); fill: var(--vscode-foreground); }
  </style></head><body>
    <header><h1>${escapeHtml(diagram.title)}</h1><p>${escapeHtml(diagram.subtitle)}</p></header>
    <div class="bar">
      <button type="button" id="zoom-out" aria-label="Zoom out">−</button>
      <button type="button" id="zoom-reset">100%</button>
      <button type="button" id="zoom-in" aria-label="Zoom in">+</button>
      <span id="pct">100%</span>
      <button type="button" id="save-svg">Save SVG</button>
      <button type="button" id="fill">Fill window</button>
    </div>
    <div class="stage"><svg id="graph" role="img" aria-label="Module connection graph"></svg></div>
    <footer>${escapeHtml(diagram.note)}</footer>
    <script>
      const vscode = acquireVsCodeApi();
      const data = ${payload};
      const svg = document.getElementById("graph");
      const ns = "http://www.w3.org/2000/svg";
      const boxW = 168;
      const lane = 20;
      const head = 44;
      const pad = 28;
      const byParent = new Map();
      for (const part of data.parts) {
        const list = byParent.get(part.parentId) || [];
        list.push(part);
        byParent.set(part.parentId, list);
      }
      const parentOf = new Map(data.parts.map((part) => [part.id, part.parentId]));
      function isClock(signal) {
        return /^(clk|rst|clock|reset)/i.test(signal);
      }
      const links = [];
      const seen = new Set();
      for (const wire of data.wires) {
        if (parentOf.get(wire.fromId) !== parentOf.get(wire.toId)) continue;
        const key = [wire.fromId, wire.toId].sort().join(">") + ":" + wire.signal;
        if (seen.has(key)) continue;
        seen.add(key);
        links.push(wire);
      }
      function span(wire) {
        const kids = byParent.get(parentOf.get(wire.fromId)) || [];
        const left = kids.findIndex((part) => part.id === wire.fromId);
        const right = kids.findIndex((part) => part.id === wire.toId);
        if (left < 0 || right < 0) return 0;
        return Math.abs(left - right);
      }
      function neighbors(wire) {
        return span(wire) === 1;
      }
      const degree = new Map();
      const skipCount = new Map();
      const countedSkips = new Set();
      for (const wire of links) {
        if (isClock(wire.signal)) continue;
        if (!neighbors(wire)) {
          if (span(wire) < 2) continue;
          const kids = byParent.get(parentOf.get(wire.fromId)) || [];
          const left = kids.findIndex((part) => part.id === wire.fromId);
          const right = kids.findIndex((part) => part.id === wire.toId);
          const key = parentOf.get(wire.fromId) + ":" + wire.signal + ":" + Math.min(left, right) + ">" + Math.max(left, right);
          if (!countedSkips.has(key)) {
            countedSkips.add(key);
            const parent = parentOf.get(wire.fromId);
            skipCount.set(parent, (skipCount.get(parent) || 0) + 1);
          }
          continue;
        }
        degree.set(wire.fromId, (degree.get(wire.fromId) || 0) + 1);
        degree.set(wire.toId, (degree.get(wire.toId) || 0) + 1);
      }
      function boxHeight(part) {
        return head + Math.max(2, degree.get(part.id) || 2) * lane + 14;
      }
      const pos = new Map();
      let width = 80;
      let height = 48;
      function place(parentId, originX, originY) {
        const kids = byParent.get(parentId) || [];
        if (!kids.length) return { w: 0, h: 0 };
        const heights = kids.map(boxHeight);
        const rowH = Math.max(...heights);
        const clocks = new Set(links.filter((wire) => isClock(wire.signal)
          && parentOf.get(wire.fromId) === parentId).map((wire) => wire.signal));
        let x = originX;
        kids.forEach((part, index) => {
          pos.set(part.id, { x, y: originY, h: heights[index], rowH });
          const names = new Set();
          if (index < kids.length - 1) {
            for (const wire of links) {
              if (isClock(wire.signal)) continue;
              const hits = (wire.fromId === kids[index].id && wire.toId === kids[index + 1].id)
                || (wire.fromId === kids[index + 1].id && wire.toId === kids[index].id);
              if (hits) names.add(wire.signal);
            }
          }
          const longest = [...names].reduce((best, signal) => Math.max(best, signal.length), 1);
          const gap = index < kids.length - 1 ? Math.max(136, longest * 7.2 + 36) : 0;
          x += boxW + gap;
        });
        const rowW = x - originX;
        const skirt = clocks.size * lane + (skipCount.get(parentId) || 0) * lane + 40;
        let below = originY + rowH + skirt;
        let childW = 0;
        for (const part of kids) {
          const nested = place(part.id, originX, below);
          if (!nested.h) continue;
          below += nested.h + 28;
          childW = Math.max(childW, nested.w);
        }
        const w = Math.max(rowW, childW);
        const h = below - originY;
        width = Math.max(width, originX + w + pad);
        height = Math.max(height, originY + h + pad);
        return { w, h };
      }
      place("top", pad, 24);
      svg.setAttribute("viewBox", "0 0 " + width + " " + height);
      svg.style.width = width + "px";
      svg.style.height = height + "px";
      let scale = 1;
      const pct = document.getElementById("pct");
      let applyZoom = (next) => {
        scale = Math.min(4, Math.max(0.25, next));
        svg.style.transform = "scale(" + scale + ")";
        pct.textContent = Math.round(scale * 100) + "%";
      };
      document.getElementById("zoom-in").addEventListener("click", () => applyZoom(scale * 1.25));
      document.getElementById("zoom-out").addEventListener("click", () => applyZoom(scale / 1.25));
      document.getElementById("zoom-reset").addEventListener("click", () => applyZoom(1));
      document.getElementById("save-svg").addEventListener("click", () => saveSvg());
      document.getElementById("fill").addEventListener("click", () => vscode.postMessage({ command: "fill" }));
      function saveSvg() {
        const clone = svg.cloneNode(true);
        clone.style.transform = "";
        clone.removeAttribute("style");
        clone.setAttribute("xmlns", ns);
        const styles = getComputedStyle(document.body);
        const ink = styles.color || "#cccccc";
        const paper = styles.backgroundColor || "#1e1e1e";
        const sheet = document.createElementNS(ns, "style");
        sheet.textContent = "text{font-family:ui-monospace,monospace}.inst{font-size:13px;fill:" + ink + "}.mod{font-size:11px;fill:" + ink + "}.tag{font-size:11px;fill:" + ink + "}.box{fill:" + paper + ";stroke:" + ink + "}.net{fill:none;stroke:#3c78b4;stroke-width:1.5}.net.clock{stroke:#b8883a}";
        clone.insertBefore(sheet, clone.firstChild);
        clone.insertBefore(el("rect", { width: width, height: height, fill: paper }), clone.firstChild);
        vscode.postMessage({ svg: new XMLSerializer().serializeToString(clone) });
      }
      document.querySelector(".stage").addEventListener("wheel", (event) => {
        if (!event.ctrlKey && !event.metaKey) return;
        event.preventDefault();
        applyZoom(scale * (event.deltaY < 0 ? 1.1 : 0.9));
      }, { passive: false });
      function el(name, attrs) {
        const node = document.createElementNS(ns, name);
        for (const key of Object.keys(attrs)) node.setAttribute(key, attrs[key]);
        return node;
      }
      function addWire(wire, d, labelX, labelY, anchor) {
        const path = el("path", {
          d: d,
          class: isClock(wire.signal) ? "net clock" : "net",
        });
        path.dataset.id = wire.id;
        const title = el("title", {});
        title.textContent = wire.signal;
        path.appendChild(title);
        svg.appendChild(path);
        const label = el("text", {
          x: labelX,
          y: labelY,
          class: "tag",
          "text-anchor": anchor || "middle",
        });
        label.textContent = wire.signal;
        svg.appendChild(label);
      }
      const drawnParents = new Set();
      for (const part of data.parts) drawnParents.add(part.parentId);
      if (byParent.has("top")) drawnParents.add("top");
      for (const parentId of drawnParents) {
        const kids = byParent.get(parentId) || [];
        for (let index = 0; index < kids.length - 1; index += 1) {
          const left = pos.get(kids[index].id);
          const right = pos.get(kids[index + 1].id);
          if (!left || !right) continue;
          const names = [];
          const byName = new Map();
          for (const wire of links) {
            if (isClock(wire.signal)) continue;
            const hits = (wire.fromId === kids[index].id && wire.toId === kids[index + 1].id)
              || (wire.fromId === kids[index + 1].id && wire.toId === kids[index].id);
            if (!hits || byName.has(wire.signal)) continue;
            byName.set(wire.signal, wire);
            names.push(wire.signal);
          }
          names.sort((a, b) => a.localeCompare(b));
          names.forEach((signal, slot) => {
            const y = left.y + head + slot * lane + lane / 2;
            const x1 = left.x + boxW;
            const x2 = right.x;
            addWire(byName.get(signal), "M " + x1 + " " + y + " H " + x2, (x1 + x2) / 2, y - 4);
          });
        }
        const clockNames = [];
        const clockWire = new Map();
        const clockUsers = new Map();
        for (const wire of links) {
          if (!isClock(wire.signal) || parentOf.get(wire.fromId) !== parentId) continue;
          if (!clockWire.has(wire.signal)) {
            clockWire.set(wire.signal, wire);
            clockNames.push(wire.signal);
            clockUsers.set(wire.signal, new Set());
          }
          clockUsers.get(wire.signal).add(wire.fromId);
          clockUsers.get(wire.signal).add(wire.toId);
        }
        clockNames.sort();
        const row = pos.get(kids[0]?.id);
        if (!row) continue;
        clockNames.forEach((signal, slot) => {
          const users = kids.filter((part) => clockUsers.get(signal).has(part.id));
          if (users.length < 2) return;
          const y = row.y + row.rowH + 18 + slot * lane;
          const first = pos.get(users[0].id);
          const last = pos.get(users[users.length - 1].id);
          const x1 = first.x + 12;
          const x2 = last.x + boxW - 12;
          const ticks = users.map((part) => {
            const at = pos.get(part.id);
            const x = at.x + boxW / 2;
            return "M " + x + " " + y + " V " + (at.y + at.h);
          }).join(" ");
          addWire(clockWire.get(signal), "M " + x1 + " " + y + " H " + x2 + " " + ticks, x1 - 8, y + 4, "end");
        });
        const jumps = [];
        const seenJump = new Set();
        for (const wire of links) {
          if (isClock(wire.signal) || parentOf.get(wire.fromId) !== parentId || span(wire) < 2) continue;
          const leftIndex = kids.findIndex((part) => part.id === wire.fromId);
          const rightIndex = kids.findIndex((part) => part.id === wire.toId);
          const lo = Math.min(leftIndex, rightIndex);
          const hi = Math.max(leftIndex, rightIndex);
          const key = lo + ">" + hi + ":" + wire.signal;
          if (seenJump.has(key)) continue;
          seenJump.add(key);
          jumps.push({ wire, lo, hi });
        }
        jumps.sort((a, b) => a.lo - b.lo || a.hi - b.hi || a.wire.signal.localeCompare(b.wire.signal));
        const busBottom = row.y + row.rowH + 18 + Math.max(0, clockNames.length - 1) * lane;
        jumps.forEach((item, index) => {
          const left = pos.get(kids[item.lo].id);
          const right = pos.get(kids[item.hi].id);
          const y = busBottom + 22 + index * lane;
          const x1 = left.x + boxW + 14;
          const x2 = right.x - 14;
          const gapLeft = left.x + boxW + 28;
          addWire(
            item.wire,
            "M " + (left.x + boxW) + " " + (left.y + left.h - 12) + " H " + x1
              + " V " + y + " H " + x2
              + " V " + (right.y + right.h - 12) + " H " + right.x,
            gapLeft,
            y + 4,
            "start",
          );
        });
      }
      for (const part of data.parts) {
        const at = pos.get(part.id);
        if (!at) continue;
        const group = el("g", {});
        group.dataset.id = part.id;
        group.appendChild(el("rect", { x: at.x, y: at.y, width: boxW, height: at.h, rx: 2, class: "box" }));
        const name = el("text", { x: at.x + 10, y: at.y + 20, class: "inst" });
        name.textContent = part.instName;
        const kind = el("text", { x: at.x + 10, y: at.y + 36, class: "mod" });
        kind.textContent = part.moduleName;
        group.append(name, kind);
        svg.appendChild(group);
      }
      svg.addEventListener("click", (event) => {
        const node = event.target.closest("[data-id]");
        if (!node) return;
        vscode.postMessage({ id: node.dataset.id });
      });
    </script>
  </body></html>`;
}

async function showFsm(uri?: vscode.Uri, offset?: number): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  const document = uri ? await vscode.workspace.openTextDocument(uri) : editor?.document;
  if (!document) return;
  const model = index.files.get(document.uri.fsPath);
  if (!model) return;
  const at = offset ?? (editor ? document.offsetAt(editor.selection.active) : 0);
  const module = moduleAt(model, at) ?? model.modules.find((item) => item.fsm);
  if (!module?.fsm) {
    vscode.window.showInformationMessage("Not enough evidence for an FSM.");
    return;
  }
  const panel = vscode.window.createWebviewPanel("hkps.fsm", `FSM ${module.name}`, vscode.ViewColumn.Beside, { enableScripts: true });
  panel.webview.html = fsmHtml(module.name, module.fsm);
  const fsm = module.fsm;
  panel.webview.onDidReceiveMessage(async (message: { from?: string }) => {
    const state = fsm.states.find((item) => item.name === message.from);
    if (!state) return;
    await reveal(module.file, state.span, state.span.range.start, state.span.range.end);
  });
}

function connectionEmptyHtml(): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    body { margin: 0; padding: 12px 14px; color: var(--vscode-descriptionForeground); background: var(--vscode-sideBar-background, var(--vscode-editor-background)); font: 13px/1.45 var(--vscode-font-family); }
  </style></head><body>Click a signal in the source to see what drives it and what it drives.</body></html>`;
}

function connectionHtml(report: ConnectionReport): string {
  const indexed = report.links.map((link, index) => ({ link, index }));
  const drivenBy = indexed.filter((item) => item.link.kind === "driven-by");
  const drives = indexed.filter((item) => item.link.kind === "drives");
  const maybe = indexed.filter((item) => item.link.kind === "maybe");
  // highlight each element in item.link.via separated by dot with different colors
  const highlightVia = (via: string) => via.split(".").map((part, index) => `<span class="via-part via-part-${index}">${escapeHtml(part)}</span>`).join(".");
  const card = (item: { link: SignalLink; index: number }, tone: string, action: string) => {
    const where = `${path.basename(item.link.file)}:${item.link.span.start.line + 1}`;
    return `<article class="card ${tone}">
      <button class="jump" data-index="${item.index}">
        <span class="name">${escapeHtml(item.link.other)}</span>
        <span class="via">${highlightVia(item.link.via)}</span>
        <span class="where">${escapeHtml(where)}</span>
      </button>
      <button class="go" data-index="${item.index}">${action}</button>
    </article>`;
  };
  const column = (title: string, items: { link: SignalLink; index: number }[], tone: string, action: string) => `
    <section>
      <h2>${title}</h2>
      ${items.length ? items.map((item) => card(item, tone, action)).join("") : `<p class="empty">None</p>`}
    </section>`;
  const tableRows = report.links.length
    ? [...new Set(report.links.map((link) => link.other))].sort().map((other) => {
        const related = report.links.filter((link) => link.other === other);
        const drivers = related.filter((link) => link.kind === "driven-by").length;
        const loads = related.filter((link) => link.kind === "drives").length;
        const first = indexed.find((item) => item.link.other === other);
        return `<tr data-index="${first?.index ?? -1}"><td>${escapeHtml(other)}</td><td>${drivers}</td><td>${loads}</td></tr>`;
      }).join("")
    : `<tr><td colspan="3">No connections</td></tr>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    :root {
      --ink: var(--vscode-foreground);
      --muted: var(--vscode-descriptionForeground);
      --line: var(--vscode-panel-border, rgba(127,127,127,.28));
      --card: var(--vscode-editor-background);
      --chip: var(--vscode-badge-background, rgba(127,127,127,.16));
      --driven: #3fa36a;
      --drives: #4c8dff;
      --maybe: #c4923a;
    }
    * { box-sizing: border-box; }
    body { margin: 0; color: var(--ink); background: var(--vscode-sideBar-background, var(--vscode-editor-background)); font: 13px/1.4 var(--vscode-font-family); }
    .top { display: flex; align-items: center; gap: 8px; padding: 14px 16px 0; }
    .glyph { width: 22px; height: 22px; border: 1px solid var(--line); border-radius: 6px; display: grid; place-items: center; color: var(--muted); font-size: 12px; }
    .kind { font-weight: 650; }
    .chip { margin-left: 2px; padding: 1px 8px; border-radius: 999px; background: #d9f5e4; color: #1d7a45; font-size: 12px; font-weight: 600; }
    h1 { margin: 6px 16px 0; font-size: 28px; font-weight: 650; letter-spacing: -0.03em; }
    .module { margin-left: 8px; color: var(--muted); font-size: 14px; font-weight: 500; }
    .meta { display: flex; align-items: center; gap: 8px; margin: 10px 16px 0; color: var(--muted); }
    .pill { padding: 3px 8px; border-radius: 999px; background: #d9e6f5; color: #1d4d7a;  }
    .pair { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; padding: 16px; }
    h2 { margin: 0 0 8px; font-size: 14px; font-weight: 650; }
    .card { border: 1px solid var(--line); border-radius: 8px; background: var(--card); padding: 12px; margin: 0 0 8px; }
    .card.driven { border-color: var(--driven); }
    .card.loads { border-color: var(--drives); }
    button { font: inherit; color: inherit; cursor: pointer; }
    button.jump { display: block; width: 100%; padding: 0; border: 0; background: transparent; text-align: left; }
    .name { display: block; font-family: var(--vscode-editor-font-family); font-size: 15px; font-weight: 650; }
    .via, .where, .empty { display: block; margin-top: 3px; color: var(--muted); }
    .via-part-0 { color: #3fa36a; }
    .via-part-1 { color: #4c8dff; }
    .via-part-2 { color: #c4923a; }
    .via-part-3 { color: #d9534f; }
    .via-part-4 { color: #8e44ad; }
    button.go { margin-top: 12px; padding: 5px 10px; border: 1px solid var(--line); border-radius: 6px; background: transparent; }
    button.go:hover, button.jump:hover .name, tr:hover td { color: var(--vscode-textLink-foreground, var(--drives)); }
    .maybe-block { padding: 0 16px 8px; }
    .maybe-block h2 { color: var(--maybe); }
    table { width: calc(100% - 32px); margin: 8px 16px 20px; border: 1px solid var(--line); border-radius: 8px; border-collapse: separate; border-spacing: 0; overflow: hidden; }
    caption { caption-side: top; text-align: left; font-weight: 650; padding: 10px 12px; }
    th, td { padding: 8px 12px; border-top: 1px solid var(--line); text-align: left; }
    th { color: var(--muted); font-weight: 600; }
    td:nth-child(n+2), th:nth-child(n+2) { text-align: right; font-variant-numeric: tabular-nums; }
    tr[data-index] { cursor: pointer; }
    @media (max-width: 560px) { .pair { grid-template-columns: 1fr; } h1 { font-size: 22px; } }
  </style></head><body>
    <div class="top"><span class="glyph"></></span><span class="kind">${escapeHtml(report.name)}</span><span class="chip">Signal</span></div>
    <h1>${escapeHtml(report.name)} <span class="module">${escapeHtml(report.module)}</span></h1>
    <div class="meta"><span class="glyph">▤</span><span>${escapeHtml(report.module)} → ${escapeHtml(report.name)}</span><span class="pill">${report.links.length} link${report.links.length === 1 ? "" : "s"}</span></div>
    <div class="pair">
      ${column("Driven by", drivenBy, "driven", "Go to Driver")}
      ${column("Drives", drives, "loads", "Go to Load")}
    </div>
    <div class="maybe-block"><h2>May connect</h2>${maybe.length ? maybe.map((item) => card(item, "maybe", "Inspect")).join("") : `<p class="empty">None</p>`}</div>
    <table>
      <caption>Signal Drivers / Loads</caption>
      <thead><tr><th>Signal</th><th>Drivers</th><th>Loads</th></tr></thead>
      <tbody>${tableRows}</tbody>
    </table>
    <script>
      const vscode = acquireVsCodeApi();
      for (const node of document.querySelectorAll("[data-index]")) {
        node.addEventListener("click", () => vscode.postMessage({ index: Number(node.dataset.index) }));
      }
    </script>
  </body></html>`;
}

function fsmHtml(moduleName: string, fsm: NonNullable<FileModel["modules"][number]["fsm"]>): string {
  const nodes = fsm.states.map((state) => `<button data-state="${escapeHtml(state.name)}">${escapeHtml(state.name)}</button>`).join("");
  const edges = fsm.confidence === "high"
    ? fsm.transitions.map((transition) => `<li>${escapeHtml(transition.from)} → ${escapeHtml(transition.to)}</li>`).join("")
    : `<li>${escapeHtml(fsm.reason)}</li>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    body { font: 13px/1.45 var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 16px; }
    button { margin: 4px; padding: 6px 10px; border: 1px solid var(--vscode-contrastBorder, #888); background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); cursor: pointer; }
    .warn { opacity: 0.8; }
  </style></head><body>
    <h2>${escapeHtml(moduleName)} · ${escapeHtml(fsm.stateReg)}</h2>
    <p class="${fsm.confidence === "high" ? "" : "warn"}">${escapeHtml(fsm.reason)}</p>
    <p>Confidence: ${fsm.confidence}. Click a state to jump to source.</p>
    <div>${nodes || "<em>No matching state constants.</em>"}</div>
    <ul>${edges}</ul>
    <script>
      const vscode = acquireVsCodeApi();
      for (const button of document.querySelectorAll("button")) {
        button.addEventListener("click", () => vscode.postMessage({ from: button.dataset.state }));
      }
    </script>
  </body></html>`;
}

async function reveal(file: string, span: Span, start: number, end: number): Promise<void> {
  void span;
  const target = path.resolve(file);
  const open = vscode.window.visibleTextEditors.find((editor) => path.resolve(editor.document.uri.fsPath) === target);
  const sourceColumn = open?.viewColumn
    ?? vscode.window.visibleTextEditors.find((editor) => editor.viewColumn)?.viewColumn
    ?? vscode.ViewColumn.One;
  const document = open?.document ?? await vscode.workspace.openTextDocument(target);
  const editor = await vscode.window.showTextDocument(document, {
    viewColumn: sourceColumn,
    preview: false,
    preserveFocus: false,
  });
  const range = new vscode.Range(document.positionAt(start), document.positionAt(end));
  editor.selection = new vscode.Selection(range.start, range.end);
  editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
}

function toRange(span: Span): vscode.Range {
  return new vscode.Range(span.start.line, span.start.character, span.end.line, span.end.character);
}

function toSeverity(severity: "error" | "warning" | "info"): vscode.DiagnosticSeverity {
  if (severity === "error") return vscode.DiagnosticSeverity.Error;
  if (severity === "warning") return vscode.DiagnosticSeverity.Warning;
  return vscode.DiagnosticSeverity.Information;
}

function isVerilog(document: vscode.TextDocument | undefined): boolean {
  if (!document) return false;
  return document.languageId === "verilog" || document.languageId === "systemverilog" || /\.(v|vh|sv|svh)$/.test(document.uri?.fsPath ?? "");
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function offsetPoint(offset: number): { line: number; character: number } {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return { line: 0, character: 0 };
  const position = editor.document.positionAt(offset);
  return { line: position.line, character: position.character };
}

void pointToOffset;
