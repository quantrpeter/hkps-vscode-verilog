import * as path from "path";
import * as vscode from "vscode";
import { connectionsFor, type ConnectionReport, type SignalLink } from "./analysis/connections";
import { buildStructure, structureJump, type StructureDiagram } from "./analysis/structure";
import { analyzeFile } from "./analysis/diagnostics";
import { definitionOf, factsAt, hoverMarkdown } from "./analysis/facts";
import { buildHierarchy, type HierarchyNode } from "./analysis/hierarchy";
import { createIndex, moduleAt, upsertFile } from "./index/workspaceIndex";
import type { FileModel, Span, WorkspaceIndex } from "./model";
import { identifierAt, pointToOffset } from "./model";
import { setExtensionRoot } from "./parse/treeSitter";

const index: WorkspaceIndex = createIndex();
let analogyEnabled = true;
let clockDecorations = true;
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
  const signalProvider = new SignalProvider();
  const connectionView = vscode.window.registerWebviewViewProvider("hkps.connections", connectionViewProvider, {
    webviewOptions: { retainContextWhenHidden: true },
  });
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider("hkps.hierarchy", hierarchyProvider),
    vscode.window.registerTreeDataProvider("hkps.signals", signalProvider),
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
    maybeConnectedDecoration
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
      signalProvider.refresh();
    }),
    vscode.commands.registerCommand("hkps.revealSpan", async (file: string, start: number, end: number) => {
      await reveal(file, { start: offsetPoint(start), end: offsetPoint(end), range: { start, end } }, start, end);
    }),
    vscode.workspace.onDidOpenTextDocument((document) => {
      void indexDocument(document).then(() => refreshViews(hierarchyProvider, signalProvider, document));
    }),
    vscode.workspace.onDidSaveTextDocument((document) => { void indexDocument(document).then(() => refreshViews(hierarchyProvider, signalProvider, document)); }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (!isVerilog(event.document)) return;
      void indexDocument(event.document).then(() => refreshViews(hierarchyProvider, signalProvider, event.document));
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) {
        signalProvider.setDocument(editor.document);
        decorate(editor);
      }
    }),
    vscode.window.onDidChangeTextEditorSelection((event) => {
      if (event.kind === vscode.TextEditorSelectionChangeKind.Mouse) {
        void showConnections(event.textEditor);
      }
    })
  );

  await reindexAll();
  hierarchyProvider.refresh();
  if (vscode.window.activeTextEditor) {
    signalProvider.setDocument(vscode.window.activeTextEditor.document);
    decorate(vscode.window.activeTextEditor);
  }
}

export function deactivate(): void {
  diagnosticCollection.dispose();
}

function readConfig(): void {
  const config = vscode.workspace.getConfiguration("hkps");
  analogyEnabled = config.get<boolean>("analogy.enabled", true);
  clockDecorations = config.get<boolean>("clockDecorations", true);
  macros = config.get<Record<string, string | number | boolean>>("macros", {});
}

async function reindexAll(): Promise<void> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const files = new Map<string, vscode.TextDocument>();
  for (const folder of folders) {
    const found = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, "**/*.{v,vh,sv,svh}"), "**/{node_modules,.git,dist,dist-test}/**");
    for (const file of found) {
      try {
        files.set(file.fsPath, await vscode.workspace.openTextDocument(file));
      } catch (error) {
        output.appendLine(`skip ${file.fsPath}: ${errorText(error)}`);
      }
    }
  }
  for (const document of vscode.workspace.textDocuments) {
    if (isVerilog(document)) files.set(document.uri.fsPath, document);
  }
  output.appendLine(`indexing ${files.size} Verilog file(s)`);
  for (const document of files.values()) await indexDocument(document);
  if (vscode.window.activeTextEditor) decorate(vscode.window.activeTextEditor);
}

async function indexDocument(document: vscode.TextDocument): Promise<void> {
  if (!isVerilog(document) || document.uri.scheme !== "file") return;
  try {
    const model = await upsertFile(index, document.uri.fsPath, document.getText(), { macros });
    indexError = undefined;
    publishDiagnostics(document, model);
    output.appendLine(`${path.basename(document.uri.fsPath)}: ${model.modules.length} module(s)`);
    if (vscode.window.activeTextEditor?.document.uri.toString() === document.uri.toString()) {
      decorate(vscode.window.activeTextEditor);
    }
  } catch (error) {
    indexError = errorText(error);
    output.appendLine(`${document.uri.fsPath}: ${indexError}`);
    if (error instanceof Error && error.stack) output.appendLine(error.stack);
    output.show(true);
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
}

function refreshViews(hierarchy: HierarchyProvider, signals: SignalProvider, document: vscode.TextDocument): void {
  hierarchy.refresh();
  signals.setDocument(document);
}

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

class SignalItem extends vscode.TreeItem {
  constructor(
    label: string,
    description: string,
    readonly file: string,
    readonly start: number,
    readonly end: number
  ) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = description;
    this.contextValue = "signal";
    this.command = { command: "hkps.revealSpan", title: "Open", arguments: [file, start, end] };
  }
}

class SignalProvider implements vscode.TreeDataProvider<SignalItem> {
  private emitter = new vscode.EventEmitter<SignalItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private document: vscode.TextDocument | undefined;
  refresh(): void { this.emitter.fire(undefined); }
  setDocument(document: vscode.TextDocument): void {
    this.document = document;
    this.refresh();
  }
  getTreeItem(element: SignalItem): vscode.TreeItem { return element; }
  getChildren(): SignalItem[] {
    const document = this.document ?? vscode.window.activeTextEditor?.document;
    if (indexError) return [new SignalItem("Index failed", indexError, document?.uri.fsPath ?? "", 0, 0)];
    if (!document) return [];
    const model = index.files.get(document.uri.fsPath);
    if (!model) return [new SignalItem("Not indexed", "Run HKPS: Refresh Workspace Index", document.uri.fsPath, 0, 0)];
    const editor = vscode.window.activeTextEditor;
    const offset = editor ? document.offsetAt(editor.selection.active) : 0;
    const module = moduleAt(model, offset) ?? model.modules[0];
    if (!module) return [];
    const items: SignalItem[] = [];
    const names = [...module.ports, ...module.nets];
    for (const net of names) {
      const facts = factsAt(model, index, net.nameSpan.range.start + 1, false);
      if (!facts) continue;
      items.push(new SignalItem(
        net.name,
        `${facts.drivers.length} drivers, ${facts.loads.length} loads${facts.clock ? " @" + facts.clock : ""}`,
        document.uri.fsPath,
        net.nameSpan.range.start,
        net.nameSpan.range.end
      ));
    }
    return items;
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
  const report = connectionsFor(index, module, ident.name);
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
      this.view.show?.(true);
      this.view.webview.html = connectionHtml(report);
      this.view.title = report.name;
    }
  }
}

const connectionViewProvider = new ConnectionViewProvider();

function showConnectionPanel(report: ConnectionReport): void {
  connectionLinks = report.links;
  connectionViewProvider.show(report);
  void vscode.commands.executeCommand("hkps.connections.focus");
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

async function showStructure(): Promise<void> {
  await reindexAll();
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const active = vscode.window.activeTextEditor?.document.uri.fsPath;
  const preferred = active ? index.files.get(active)?.modules.find((module) => module.instances.length > 0)?.name : undefined;
  const diagram = buildStructure(index, preferred);
  if (!diagram) {
    vscode.window.showInformationMessage(folder
      ? `No instantiating module in ${folder}. Open a folder of Verilog files first.`
      : "Open a folder of Verilog files first.");
    return;
  }
  const panel = vscode.window.createWebviewPanel("hkps.structure", diagram.title, vscode.ViewColumn.Beside, { enableScripts: true });
  panel.webview.html = structureHtml(diagram);
  panel.webview.onDidReceiveMessage(async (message: { id?: string }) => {
    if (!message.id) return;
    const jump = structureJump(diagram, message.id);
    if (!jump) return;
    await reveal(jump.file, jump.span, jump.span.range.start, jump.span.range.end);
  });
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
    svg { display: block; width: 100%; height: calc(100vh - 92px); min-height: 420px; }
    .box { fill: var(--vscode-editor-background); stroke: var(--vscode-foreground); cursor: pointer; }
    .box:hover, .box.on { stroke: var(--vscode-focusBorder, #3794ff); stroke-width: 2; }
    .inst { font: 13px var(--vscode-editor-font-family); fill: var(--vscode-foreground); }
    .mod { font: 11px var(--vscode-font-family); fill: var(--vscode-descriptionForeground); }
    .net { fill: none; stroke: #3c78b4; stroke-width: 1.5; cursor: pointer; }
    .net.clock { stroke: #b8883a; }
    .net:hover, .net.on { stroke-width: 3; }
    .tag { font: 11px var(--vscode-editor-font-family); fill: var(--vscode-descriptionForeground); }
  </style></head><body>
    <header><h1>${escapeHtml(diagram.title)}</h1><p>${escapeHtml(diagram.subtitle)}</p></header>
    <svg id="graph" role="img" aria-label="Module connection graph"></svg>
    <footer>${escapeHtml(diagram.note)}</footer>
    <script>
      const vscode = acquireVsCodeApi();
      const data = ${payload};
      const svg = document.getElementById("graph");
      const ns = "http://www.w3.org/2000/svg";
      const boxW = 168;
      const boxH = 54;
      const gapX = 84;
      const gapY = 36;
      const byParent = new Map();
      for (const part of data.parts) {
        const list = byParent.get(part.parentId) || [];
        list.push(part);
        byParent.set(part.parentId, list);
      }
      const rows = [];
      const queued = new Set();
      function addRow(parentId) {
        if (queued.has(parentId)) return;
        const kids = byParent.get(parentId);
        if (!kids || !kids.length) return;
        queued.add(parentId);
        rows.push(kids);
      }
      addRow("top");
      for (const part of data.parts) addRow(part.id);
      const pos = new Map();
      let maxCols = 1;
      rows.forEach((row, rowIndex) => {
        maxCols = Math.max(maxCols, row.length);
        row.forEach((part, index) => {
          pos.set(part.id, {
            x: 36 + index * (boxW + gapX),
            y: 24 + rowIndex * (boxH + gapY + 18),
          });
        });
      });
      const width = 72 + maxCols * (boxW + gapX);
      const height = 48 + rows.length * (boxH + gapY + 18);
      svg.setAttribute("viewBox", "0 0 " + width + " " + height);
      function el(name, attrs) {
        const node = document.createElementNS(ns, name);
        for (const key of Object.keys(attrs)) node.setAttribute(key, attrs[key]);
        return node;
      }
      const seen = new Set();
      const pairOffset = new Map();
      for (const wire of data.wires) {
        const a = pos.get(wire.fromId);
        const b = pos.get(wire.toId);
        if (!a || !b) continue;
        const pair = [wire.fromId, wire.toId].sort().join("|");
        if (seen.has(pair + wire.signal)) continue;
        seen.add(pair + wire.signal);
        const slot = pairOffset.get(pair) || 0;
        pairOffset.set(pair, slot + 1);
        const sameRow = a.y === b.y;
        const left = a.x <= b.x ? a : b;
        const right = a.x <= b.x ? b : a;
        const shift = (slot - 1) * 8;
        let x1, y1, x2, y2, d;
        if (sameRow) {
          x1 = left.x + boxW;
          y1 = left.y + boxH / 2 + shift;
          x2 = right.x;
          y2 = right.y + boxH / 2 + shift;
          const bend = Math.max(28, (x2 - x1) / 2);
          d = "M " + x1 + " " + y1 + " C " + (x1 + bend) + " " + (y1 - 18 - shift) + ", " + (x2 - bend) + " " + (y2 - 18 - shift) + ", " + x2 + " " + y2;
        } else {
          const upper = a.y < b.y ? a : b;
          const lower = a.y < b.y ? b : a;
          x1 = upper.x + boxW / 2 + shift;
          y1 = upper.y + boxH;
          x2 = lower.x + boxW / 2 + shift;
          y2 = lower.y;
          const bend = Math.max(24, Math.abs(y2 - y1) / 3);
          d = "M " + x1 + " " + y1 + " C " + x1 + " " + (y1 + bend) + ", " + x2 + " " + (y2 - bend) + ", " + x2 + " " + y2;
        }
        const path = el("path", {
          d: d,
          class: /^(clk|rst|clock|reset)/i.test(wire.signal) ? "net clock" : "net",
        });
        path.dataset.id = wire.id;
        const title = el("title", {});
        title.textContent = wire.signal + ": " + wire.fromId.split("/").pop() + " to " + wire.toId.split("/").pop();
        path.appendChild(title);
        svg.appendChild(path);
        if (!/^(clk|rst|clock|reset)/i.test(wire.signal)) {
          const label = el("text", { x: (x1 + x2) / 2 + 6, y: (y1 + y2) / 2, class: "tag" });
          label.textContent = wire.signal;
          svg.appendChild(label);
        }
      }
      for (const part of data.parts) {
        const at = pos.get(part.id);
        const group = el("g", {});
        group.dataset.id = part.id;
        group.appendChild(el("rect", { x: at.x, y: at.y, width: boxW, height: boxH, rx: 2, class: "box" }));
        const name = el("text", { x: at.x + 10, y: at.y + 22, class: "inst" });
        name.textContent = part.instName;
        const kind = el("text", { x: at.x + 10, y: at.y + 40, class: "mod" });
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
  const groups: { kind: SignalLink["kind"]; title: string; note: string }[] = [
    { kind: "driven-by", title: "Driven by", note: "writes this signal" },
    { kind: "drives", title: "Drives", note: "this signal writes them" },
    { kind: "maybe", title: "May connect", note: "through a port, not elaborated" },
  ];
  const columns = groups.map((group) => {
    const items = report.links
      .map((link, index) => ({ link, index }))
      .filter((item) => item.link.kind === group.kind);
    const rows = items.length
      ? items.map((item) => `<button class="wire ${group.kind}" data-index="${item.index}">
          <span class="name">${escapeHtml(item.link.other)}</span>
          <span class="via">${escapeHtml(item.link.via)}</span>
          <span class="where">${escapeHtml(path.basename(item.link.file))}:${item.link.span.start.line + 1}</span>
        </button>`).join("")
      : `<p class="empty">None in this module.</p>`;
    return `<section class="${group.kind}"><h2>${group.title}</h2><p class="note">${group.note}</p>${rows}</section>`;
  }).join(`<div class="spine" aria-hidden="true"></div>`);
  const empty = report.links.length === 0
    ? `<p class="empty wide">No other signal is connected in this syntax index. It may be unused, or the link is inside an unresolved generate.</p>`
    : "";
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    :root {
      --paper: var(--vscode-editor-background);
      --ink: var(--vscode-foreground);
      --muted: var(--vscode-descriptionForeground);
      --line: var(--vscode-panel-border, rgba(127,127,127,.35));
      --driven: #3d8f78;
      --drives: #3c78b4;
      --maybe: #b8883a;
    }
    body { margin: 0; color: var(--ink); background: var(--vscode-sideBar-background, var(--paper)); font: 12px/1.4 var(--vscode-font-family); }
    header { display: flex; align-items: baseline; gap: 8px; padding: 10px 12px 4px; }
    h1 { margin: 0; font-size: 16px; font-weight: 650; letter-spacing: -0.03em; }
    .module { color: var(--muted); font-family: var(--vscode-editor-font-family); }
    .counts { margin-left: auto; color: var(--muted); font-variant-numeric: tabular-nums; }
    .board { display: block; padding: 4px 10px 12px; }
    section { min-width: 0; }
    h2 { margin: 8px 4px; font-size: 13px; font-weight: 650; }
    .note, .empty, .where, .via { color: var(--muted); }
    .note { margin: 0 4px 8px; }
    .spine { display: none; }
    button.wire { display: block; width: 100%; text-align: left; margin: 0 0 6px; padding: 8px 10px; border: 1px solid var(--line); border-left-width: 3px; background: transparent; color: inherit; cursor: pointer; font: inherit; }
    button.wire:hover, button.wire:focus-visible { background: var(--vscode-list-hoverBackground); outline: 1px solid var(--vscode-focusBorder); }
    .driven-by button { border-left-color: var(--driven); }
    .drives button { border-left-color: var(--drives); }
    .maybe button { border-left-color: var(--maybe); border-left-style: dashed; }
    .name { display: block; font-family: var(--vscode-editor-font-family); font-size: 13px; }
    .via, .where { display: block; margin-top: 2px; }
    .empty { margin: 8px 4px; }
    .wide { grid-column: 1 / -1; }
    @media (max-width: 720px) { .board { grid-template-columns: 1fr; } .spine { display: none; } }
  </style></head><body>
    <header>
      <h1>${escapeHtml(report.name)}</h1>
      <span class="module">${escapeHtml(report.module)}</span>
      <span class="counts">${report.links.length} link${report.links.length === 1 ? "" : "s"}</span>
    </header>
    <div class="board">${empty || columns}</div>
    <script>
      const vscode = acquireVsCodeApi();
      for (const button of document.querySelectorAll("button.wire")) {
        button.addEventListener("click", () => vscode.postMessage({ index: Number(button.dataset.index) }));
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
