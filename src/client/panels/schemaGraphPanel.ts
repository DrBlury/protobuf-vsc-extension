import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import type { SchemaGraph, SchemaGraphNode, SchemaGraphRequest, SchemaGraphScope } from '../../shared/schemaGraph';
import { renderSchemaGraph } from './schemaGraphView';

const maxExportBytes = 32 * 1024 * 1024;

export class SchemaGraphPanel {
  private loadVersion = 0;
  private isDisposed = false;
  private static currentPanel: SchemaGraphPanel | undefined;
  private initialized = false;
  private declarations = new Map<string, SchemaGraphNode>();
  private timer?: ReturnType<typeof setTimeout>;
  private saving = false;

  static createOrShow(extensionUri: vscode.Uri, client: LanguageClient, options: SchemaGraphRequest): void {
    const scope = options.scope || 'workspace';
    if (SchemaGraphPanel.currentPanel) {
      SchemaGraphPanel.currentPanel.reveal(options.uri, scope);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'protobufSchemaGraph',
      'Protobuf Schema Graph',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist', 'webview')],
      }
    );
    SchemaGraphPanel.currentPanel = new SchemaGraphPanel(panel, extensionUri, client, options.uri, scope);
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
    private readonly client: LanguageClient,
    private sourceUri: string | undefined,
    private currentScope: SchemaGraphScope
  ) {
    const watcher = vscode.workspace.createFileSystemWatcher('**/*.proto');
    const changed = () => this.scheduleRefresh();
    const subscriptions = [
      watcher.onDidCreate(changed),
      watcher.onDidDelete(changed),
      watcher.onDidChange(changed),
      watcher,
      vscode.workspace.onDidChangeTextDocument(event => {
        if (event.document.languageId === 'proto' && event.contentChanges.length) {
          this.scheduleRefresh();
        }
      }),
      vscode.workspace.onDidCloseTextDocument(document => {
        if (document.languageId === 'proto') {
          this.scheduleRefresh();
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(changed),
      panel.webview.onDidReceiveMessage(async message => {
        if (this.isDisposed) {
          return;
        }
        if (message?.type === 'refresh') {
          if (message.scope === 'workspace' || (message.scope === 'file' && this.sourceUri)) {
            this.currentScope = message.scope;
          }
          await this.loadGraph();
        } else if (message?.type === 'export') {
          await this.handleExport(message.format, message.data);
        } else if (message?.type === 'navigate' || message?.type === 'copy') {
          // A webview may choose a symbol in the latest graph, never a path,
          // source range or clipboard value supplied by the page.
          const declaration = this.declarations.get(message.id);
          if (!declaration) {
            return;
          }
          if (message.type === 'navigate') {
            await this.handleNavigate(declaration, message.field);
          } else {
            const value = message.full ? (declaration.fullName ?? declaration.id) : declaration.label;
            try {
              await vscode.env.clipboard.writeText(value);
              this.notify('Copied ' + value);
            } catch {
              this.notify('Could not access the clipboard.', true);
            }
          }
        }
      }),
    ];
    panel.onDidDispose(() => {
      this.isDisposed = true;
      clearTimeout(this.timer);
      for (const subscription of subscriptions) {
        subscription.dispose();
      }
      SchemaGraphPanel.currentPanel = undefined;
    });
    void this.loadGraph();
  }

  private scheduleRefresh(): void {
    // Supersede an in-flight response as soon as the edit arrives.
    this.loadVersion++;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.loadGraph(), 350);
  }

  private reveal(uri: string | undefined, scope: SchemaGraphScope): void {
    this.panel.reveal();
    this.sourceUri = uri || this.sourceUri;
    this.currentScope = scope;
    void this.loadGraph();
  }

  private notify(message: string, error = false): void {
    if (!this.isDisposed) {
      void this.panel.webview.postMessage({ type: error ? 'graph-error' : 'graph-notice', message });
    }
  }

  private async loadGraph(): Promise<void> {
    if (this.isDisposed) {
      return;
    }
    clearTimeout(this.timer);
    this.timer = undefined;
    this.declarations.clear();
    const loadVersion = ++this.loadVersion;
    try {
      const graph = await this.client.sendRequest<SchemaGraph>('protobuf/getSchemaGraph', {
        uri: this.sourceUri,
        scope: this.currentScope,
      });
      if (this.isDisposed || this.loadVersion !== loadVersion) {
        return;
      }
      this.displayGraph(graph);
    } catch (error) {
      if (this.isDisposed || this.loadVersion !== loadVersion) {
        return;
      }
      this.displayGraph({ nodes: [], edges: [], scope: this.currentScope, sourceUri: this.sourceUri });
      this.notify('Unable to load the graph. Refresh to try again.', true);
      const message = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage('Failed to load protobuf schema graph: ' + message);
    }
  }

  private displayGraph(graph: SchemaGraph): void {
    this.declarations = new Map(graph.nodes.map(node => [node.id, node]));
    if (!this.initialized) {
      this.panel.webview.html = this.renderHtml(graph);
      this.initialized = true;
    } else {
      void this.panel.webview.postMessage({ type: 'graph-data', payload: graph });
    }
  }

  private async handleNavigate(node: SchemaGraphNode, index?: number): Promise<void> {
    const field = index === undefined ? undefined : node.fields?.[index];
    const uri = field?.uri ?? node.uri;
    if (!uri || (index !== undefined && (!Number.isInteger(index) || !field))) {
      return;
    }
    const bounds = field?.nameRange ?? node.nameRange;
    if (!bounds) {
      return;
    }
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(uri));
      const range = new vscode.Range(bounds.start.line, bounds.start.character, bounds.end.line, bounds.end.character);
      if (this.isDisposed || this.declarations.get(node.id) !== node) {
        return;
      }
      const name = field ? (field.sourceName ?? field.name.split('.').pop()) : node.label;
      if (doc.getText(range) !== name) {
        this.notify('This declaration moved. Refreshing its location…');
        await this.loadGraph();
        return;
      }
      await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, selection: range });
    } catch {
      this.notify('Unable to open the definition. Refresh the graph and try again.', true);
    }
  }

  private async handleExport(format: unknown, data: unknown): Promise<void> {
    if (this.saving || (format !== 'svg' && format !== 'png' && format !== 'pdf') || typeof data !== 'string') {
      return;
    }
    if (this.timer || !this.declarations.size) {
      this.notify('Wait for the graph to refresh before exporting.', true);
      return;
    }
    const version = this.loadVersion;
    if (!data || data.length > maxExportBytes * 1.34) {
      this.notify('Export exceeds 32 MiB. Narrow the graph and retry.', true);
      return;
    }
    const buffer = Buffer.from(data, format === 'svg' ? 'utf8' : 'base64');
    const signature = format === 'svg' ? '<svg' : format === 'pdf' ? '%PDF-' : '\x89PNG\r\n\x1a\n';
    if (buffer.length > maxExportBytes || !buffer.toString('latin1', 0, 8).startsWith(signature)) {
      this.notify('Invalid or oversized export. Narrow the graph and retry.', true);
      return;
    }
    this.saving = true;
    try {
      const filename = 'schema-graph.' + format;
      const folder = this.sourceUri
        ? vscode.Uri.joinPath(vscode.Uri.parse(this.sourceUri), '..')
        : vscode.workspace.workspaceFolders?.[0]?.uri;
      const uri = await vscode.window.showSaveDialog({
        filters: { [format.toUpperCase() + ' Files']: [format] },
        defaultUri: folder ? vscode.Uri.joinPath(folder, filename) : undefined,
      });
      if (!uri || this.isDisposed) {
        this.notify('Export canceled.');
        return;
      }
      if (version !== this.loadVersion) {
        this.notify('The schema changed. Export again to save the current graph.', true);
        return;
      }
      if (!uri.fsPath.toLowerCase().endsWith('.' + format)) {
        this.notify('Choose a file ending in .' + format + '.', true);
        return;
      }
      await vscode.workspace.fs.writeFile(uri, buffer);
      this.notify('Exported ' + format.toUpperCase() + '.');
      void vscode.window.showInformationMessage('Schema graph exported to ' + uri.fsPath);
    } catch {
      this.notify('Unable to save the graph. Check the destination and try again.', true);
    } finally {
      this.saving = false;
    }
  }

  private renderHtml(graph: SchemaGraph): string {
    const webview = this.panel.webview;
    const asset = (name: string) =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', name)).toString();
    return renderSchemaGraph(graph, webview.cspSource, randomBytes(18).toString('base64'), asset);
  }
}
