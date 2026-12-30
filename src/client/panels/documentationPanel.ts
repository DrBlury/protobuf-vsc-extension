/**
 * Webview panel for live documentation preview of proto files
 * Renders markdown-style HTML documentation in real-time
 */

import * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import type {
  DocumentationData,
  DocumentationElement,
  DocumentationField,
  DocumentationExtension,
  DocumentationEnumValue,
  DocumentationRpc,
} from '../../shared/documentation';

/**
 * Documentation panel that provides live HTML preview of proto file documentation
 */
export class DocumentationPanel {
  private static currentPanel: DocumentationPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly client: LanguageClient;
  private currentUri?: string;
  private disposables: vscode.Disposable[] = [];
  private isDisposed = false;
  private lastDocumentationData?: DocumentationData;
  private loadVersion = 0;

  static createOrShow(extensionUri: vscode.Uri, client: LanguageClient, uri?: string): void {
    if (DocumentationPanel.currentPanel) {
      DocumentationPanel.currentPanel.reveal(uri);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'protobufDocumentation',
      'Proto Documentation',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
      }
    );

    DocumentationPanel.currentPanel = new DocumentationPanel(panel, extensionUri, client, uri);
  }

  private constructor(
    panel: vscode.WebviewPanel,
    _extensionUri: vscode.Uri,
    client: LanguageClient,
    uri: string | undefined
  ) {
    this.panel = panel;
    this.client = client;
    this.currentUri = uri;

    this.panel.onDidDispose(() => {
      this.isDisposed = true;
      DocumentationPanel.currentPanel = undefined;
      this.dispose();
    });

    // Handle messages from webview
    this.disposables.push(
      this.panel.webview.onDidReceiveMessage(async message => {
        if (this.isDisposed || message?.version !== this.loadVersion) {
          return;
        }
        if (message?.type === 'refresh') {
          await this.loadDocumentation();
        } else if (message?.type === 'navigate') {
          await this.handleNavigate(message.symbol, message.line, message.character);
        } else if (message?.type === 'exportPdf') {
          await this.exportToHtml();
        }
      })
    );

    // Listen for editor changes
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor(editor => {
        if (this.isDisposed) {
          return;
        }
        if (
          editor?.document.languageId === 'proto' &&
          (editor.document.uri.toString() !== this.currentUri || !this.lastDocumentationData)
        ) {
          this.currentUri = editor.document.uri.toString();
          void this.loadDocumentation();
        }
      })
    );

    // Listen for document changes (live update)
    this.disposables.push(
      vscode.workspace.onDidChangeTextDocument(event => {
        if (this.isDisposed) {
          return;
        }
        if (
          event.contentChanges.length &&
          event.document.languageId === 'proto' &&
          event.document.uri.toString() === this.currentUri
        ) {
          void this.loadDocumentation();
        }
      })
    );

    this.disposables.push(
      vscode.workspace.onDidCloseTextDocument(document => {
        if (!this.isDisposed && document.uri.toString() === this.currentUri) {
          ++this.loadVersion;
          this.currentUri = undefined;
          this.showStatus('No Proto File Open', 'Open a .proto file to see its documentation.');
        }
      })
    );

    // Initial load
    void this.loadDocumentation();
  }

  private reveal(uri: string | undefined): void {
    this.panel.reveal();
    if (uri) {
      this.currentUri = uri;
      void this.loadDocumentation();
    }
  }

  private async loadDocumentation(): Promise<void> {
    const loadVersion = ++this.loadVersion;
    if (this.isDisposed) {
      return;
    }

    if (!this.currentUri) {
      // Try to get from active editor
      const editor = vscode.window.activeTextEditor;
      if (editor && editor.document.languageId === 'proto') {
        this.currentUri = editor.document.uri.toString();
      } else {
        this.showStatus('No Proto File Open', 'Open a .proto file to see its documentation.');
        return;
      }
    }

    if (this.lastDocumentationData?.uri !== this.currentUri) {
      this.showStatus('Loading documentation…');
    }

    try {
      const data = await this.client.sendRequest<DocumentationData | null>('protobuf/getDocumentation', {
        uri: this.currentUri,
      });

      // Check again after async operation
      if (this.isDisposed || this.loadVersion !== loadVersion) {
        return;
      }

      if (data) {
        this.lastDocumentationData = data;
        this.panel.title = `Docs: ${data.fileName}`;
        this.panel.webview.html = this.renderHtml(data);
      } else {
        this.showStatus('Documentation unavailable', 'Open a .proto file to see its documentation.');
      }
    } catch (error) {
      // Don't show error if panel was disposed during the request
      if (this.isDisposed || this.loadVersion !== loadVersion) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.showStatus('Failed to load documentation', message);
      void vscode.window.showErrorMessage(`Failed to load documentation: ${message}`);
    }
  }

  private async handleNavigate(symbol: string, line: number, character: number): Promise<void> {
    const version = this.loadVersion;
    if (
      !this.currentUri ||
      !this.lastDocumentationData ||
      typeof symbol !== 'string' ||
      !Number.isInteger(line) ||
      !Number.isInteger(character)
    ) {
      return;
    }

    try {
      const uri = vscode.Uri.parse(this.currentUri);
      const doc = await vscode.workspace.openTextDocument(uri);
      const range = new vscode.Range(line, character, line, character + symbol.length);
      if (this.isDisposed || version !== this.loadVersion || doc.getText(range) !== symbol) {
        return;
      }
      const editor = await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One });
      if (this.isDisposed || version !== this.loadVersion) {
        return;
      }
      editor.selection = new vscode.Selection(range.start, range.start);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`Failed to navigate: ${msg}`);
    }
  }

  private async exportToHtml(): Promise<void> {
    if (!this.lastDocumentationData) {
      void vscode.window.showWarningMessage('No documentation to export. Please open a proto file first.');
      return;
    }

    try {
      const data = this.lastDocumentationData;
      const version = this.loadVersion;
      const defaultFileName = data.fileName.replace(/\.proto$/i, '') + '-documentation.html';
      const source = vscode.Uri.parse(data.uri);
      const folder =
        source.scheme === 'file' || source.scheme === 'vscode-remote'
          ? vscode.Uri.joinPath(source.with({ query: '', fragment: '' }), '..')
          : (vscode.workspace.getWorkspaceFolder(source)?.uri ?? vscode.workspace.workspaceFolders?.[0]?.uri);

      const saveUri = await vscode.window.showSaveDialog({
        defaultUri: folder ? vscode.Uri.joinPath(folder, defaultFileName) : undefined,
        filters: {
          'HTML Files': ['html', 'htm'],
        },
        saveLabel: 'Export Documentation',
      });

      if (!saveUri || this.isDisposed) {
        return;
      }
      if (version !== this.loadVersion) {
        void vscode.window.showWarningMessage('Documentation changed. Export again to save the current preview.');
        return;
      }
      if (
        !/\.html?$/i.test(saveUri.path) ||
        (saveUri.scheme === source.scheme && saveUri.authority === source.authority && saveUri.path === source.path)
      ) {
        void vscode.window.showWarningMessage('Choose a separate .html or .htm file for the documentation.');
        return;
      }

      const htmlContent = this.renderExportHtml(data);
      await vscode.workspace.fs.writeFile(saveUri, Buffer.from(htmlContent, 'utf-8'));

      const openFile = await vscode.window.showInformationMessage(
        `Documentation exported to ${saveUri.fsPath}`,
        'Open File',
        'Open in Browser'
      );

      if (openFile === 'Open File') {
        const doc = await vscode.workspace.openTextDocument(saveUri);
        await vscode.window.showTextDocument(doc);
      } else if (openFile === 'Open in Browser') {
        await vscode.env.openExternal(saveUri);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`Failed to export documentation: ${msg}`);
    }
  }

  private dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables = [];
  }

  private showStatus(title: string, description = ''): void {
    this.lastDocumentationData = undefined;
    this.panel.title = 'Proto Documentation';
    this.panel.webview.html = /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Proto Documentation</title>
  <style>${this.getStyles()}</style>
</head>
<body>
  <div class="empty-state">
    <h2>${this.escapeHtml(title)}</h2>
    <p>${this.escapeHtml(description)}</p>
  </div>
</body>
</html>`;
  }

  private renderHtml(data: DocumentationData): string {
    const nonce = getNonce();
    const csp = ["default-src 'none'", `style-src 'unsafe-inline'`, `script-src 'nonce-${nonce}'`].join('; ');

    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Proto Documentation - ${this.escapeHtml(data.fileName)}</title>
  <style>${this.getStyles()}</style>
</head>
<body>
  <header>
    <div class="header-content">
      <h1>${this.escapeHtml(data.fileName)}</h1>
      <button class="export-btn" id="exportBtn" title="Export as HTML">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
          <path d="M8.5 1v10.793l3.146-3.147.708.708-4.354 4.353-4.354-4.353.708-.708L7.5 11.793V1h1z"/>
          <path d="M1 13h14v1H1v-1z"/>
        </svg>
        Export
      </button>
    </div>
    <div class="meta">
      ${this.renderMetadataBadge('syntax', data.syntax, 'syntax')}
      ${this.renderMetadataBadge('edition', data.edition, 'edition')}
      ${this.renderMetadataBadge('package', data.package, 'package')}
    </div>
  </header>

  ${this.renderContents(data, true)}

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const version = ${this.loadVersion};

    document.querySelectorAll('.symbol-link').forEach(el => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        const { symbol, line, character } = el.dataset;
        vscode.postMessage({ type: 'navigate', version, symbol, line: Number(line), character: Number(character) });
      });
    });

    document.querySelectorAll('nav a[href^="#"]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        const id = el.getAttribute('href').slice(1);
        const target = document.getElementById(id);
        if (target) {
          target.scrollIntoView({ behavior: 'smooth' });
        }
      });
    });

    document.getElementById('exportBtn')?.addEventListener('click', () => {
      vscode.postMessage({ type: 'exportPdf', version });
    });
  </script>
</body>
</html>`;
  }

  private renderContents(data: DocumentationData, interactive: boolean): string {
    return /* html */ `
  <nav class="toc">
    <h2>${interactive ? 'Contents' : 'Table of Contents'}</h2>
    <ul>
      ${data.messages.length > 0 ? `<li><a href="#messages">Messages (${data.messages.length})</a></li>` : ''}
      ${data.enums.length > 0 ? `<li><a href="#enums">Enums (${data.enums.length})</a></li>` : ''}
      ${data.services.length > 0 ? `<li><a href="#services">Services (${data.services.length})</a></li>` : ''}
      ${data.extensions?.length ? `<li><a href="#extensions">Extensions (${data.extensions.length})</a></li>` : ''}
      ${data.imports.length > 0 ? `<li><a href="#imports">Imports (${data.imports.length})</a></li>` : ''}
    </ul>
  </nav>

  <main>
    ${data.fileComments ? `<section class="file-comments"><p>${this.formatComment(data.fileComments)}</p></section>` : ''}

    ${this.renderOptions(data.options)}
    ${data.messages.length > 0 ? this.renderMessagesSection(data.messages, interactive) : ''}
    ${data.enums.length > 0 ? this.renderEnumsSection(data.enums, interactive) : ''}
    ${data.services.length > 0 ? (interactive ? this.renderServicesSection(data.services) : this.renderExportServicesSection(data.services)) : ''}
    ${data.extensions?.length ? `<section id="extensions"><h2>Extensions</h2>${this.renderExtensions(data.extensions, interactive)}</section>` : ''}
    ${data.imports.length > 0 ? this.renderImportsSection(data.imports) : ''}
  </main>`;
  }

  private renderOptions(options?: string[]): string {
    if (!options?.length) {
      return '';
    }
    return `<span class="field-options">[${options.map(option => this.escapeHtml(option)).join(', ')}]</span>`;
  }

  private renderSymbolLink(
    symbol: Pick<DocumentationField, 'name' | 'namePosition' | 'sourceName'>,
    content: string
  ): string {
    if (!symbol.namePosition) {
      return content;
    }
    const { line, character } = symbol.namePosition;
    return /* html */ `<a href="#" class="symbol-link" data-symbol="${this.escapeHtml(symbol.sourceName ?? symbol.name)}" data-line="${line}" data-character="${character}">${content}</a>`;
  }

  private renderHeading(definition: DocumentationElement, interactive: boolean): string {
    const content = /* html */ `
      ${definition.deprecated ? '<span class="deprecated-badge">DEPRECATED</span>' : ''}
      <span class="keyword">${this.escapeHtml(definition.kind)}</span> ${this.escapeHtml(definition.name)}`;
    return /* html */ `
      <h3>${interactive ? this.renderSymbolLink(definition, content) : content}</h3>
      ${definition.comments ? `<div class="doc-comment">${this.formatComment(definition.comments)}</div>` : ''}
      ${this.renderOptions(definition.options)}
      ${this.renderValues('Reserved names', definition.reservedNames)}
      ${this.renderValues('Reserved numbers', definition.reservedNumbers)}
      ${this.renderValues('Extension ranges', definition.extensionRanges)}`;
  }

  private renderValues(label: string, values?: string[]): string {
    if (!values?.length) {
      return '';
    }
    return `<p><strong>${label}</strong> ${values.map(value => `<code>${this.escapeHtml(value)}</code>`).join(', ')}</p>`;
  }

  private renderMessagesSection(messages: DocumentationElement[], interactive: boolean): string {
    return /* html */ `
    <section id="messages">
      <h2>Messages</h2>
      ${messages.map(msg => this.renderMessage(msg, interactive)).join('')}
    </section>`;
  }

  private renderMessage(msg: DocumentationElement, interactive: boolean, depth: number = 0): string {
    const deprecatedClass = msg.deprecated ? 'deprecated' : '';
    const indent = depth > 0 ? 'nested' : '';

    return /* html */ `
    <article class="definition message ${deprecatedClass} ${indent}" id="msg-${this.escapeHtml(msg.fullName)}">
      ${this.renderHeading(msg, interactive)}

      ${msg.fields?.length ? `<h4>Fields</h4>${this.renderFields(msg.fields, interactive)}` : '<p class="no-fields">No fields</p>'}
      ${msg.extensions?.length ? `<div class="nested-section"><h4>Extensions</h4>${this.renderExtensions(msg.extensions, interactive)}</div>` : ''}

      ${
        msg.nestedEnums && msg.nestedEnums.length > 0
          ? `
        <div class="nested-section">
          <h4>Nested Enums</h4>
          ${msg.nestedEnums.map(e => this.renderEnum(e, interactive, depth + 1)).join('')}
        </div>
      `
          : ''
      }

      ${
        msg.nestedMessages && msg.nestedMessages.length > 0
          ? `
        <div class="nested-section">
          <h4>Nested Messages</h4>
          ${msg.nestedMessages.map(m => this.renderMessage(m, interactive, depth + 1)).join('')}
        </div>
      `
          : ''
      }
    </article>`;
  }

  private renderExtensions(extensions: DocumentationExtension[], interactive: boolean): string {
    return extensions
      .map(
        extension => /* html */ `
      <article class="definition extension">
        <h3><span class="keyword">extend</span> ${this.escapeHtml(extension.type)}</h3>
        ${extension.comments ? `<div class="doc-comment">${this.formatComment(extension.comments)}</div>` : ''}
        ${this.renderFields(extension.fields, interactive)}
      </article>`
      )
      .join('');
  }

  private renderFields(fields: DocumentationField[], interactive: boolean): string {
    return /* html */ `
      <table class="fields-table">
        <thead>
          <tr><th>#</th><th>Name</th><th>Type</th><th>Description</th></tr>
        </thead>
        <tbody>${fields.map(f => this.renderFieldRow(f, interactive)).join('')}</tbody>
      </table>`;
  }

  private renderMemberName(member: DocumentationField | DocumentationEnumValue, interactive: boolean): string {
    const name = this.escapeHtml(member.name);
    return interactive ? this.renderSymbolLink(member, name) : name;
  }

  private renderFieldRow(field: DocumentationField, interactive: boolean): string {
    const deprecatedClass = field.deprecated ? 'deprecated' : '';
    const modifier = field.modifier ? `<span class="modifier">${this.escapeHtml(field.modifier)}</span> ` : '';
    return /* html */ `
    <tr class="${deprecatedClass}">
      <td class="field-number">${field.number}</td>
      <td class="field-name">
        ${field.deprecated ? '<span class="deprecated-badge small">DEP</span>' : ''}
        ${modifier}${this.renderMemberName(field, interactive)}
        ${this.renderOptions(field.options)}
      </td>
      <td class="field-type"><code>${this.escapeHtml(field.type)}</code></td>
      <td class="field-desc">${field.comments ? this.formatComment(field.comments) : '<span class="no-doc">-</span>'}</td>
    </tr>`;
  }

  private renderEnumsSection(enums: DocumentationElement[], interactive: boolean): string {
    return /* html */ `
    <section id="enums">
      <h2>Enums</h2>
      ${enums.map(e => this.renderEnum(e, interactive)).join('')}
    </section>`;
  }

  private renderEnum(enumDef: DocumentationElement, interactive: boolean, depth: number = 0): string {
    const deprecatedClass = enumDef.deprecated ? 'deprecated' : '';
    const indent = depth > 0 ? 'nested' : '';

    return /* html */ `
    <article class="definition enum ${deprecatedClass} ${indent}" id="enum-${this.escapeHtml(enumDef.fullName)}">
      ${this.renderHeading(enumDef, interactive)}

      ${
        enumDef.values && enumDef.values.length > 0
          ? `
        <table class="enum-values-table">
          <thead>
            <tr>
              <th>Value</th>
              <th>Number</th>
              <th>Description</th>
            </tr>
          </thead>
          <tbody>
            ${enumDef.values.map(v => this.renderEnumValueRow(v, interactive)).join('')}
          </tbody>
        </table>
      `
          : '<p class="no-values">No values</p>'
      }
    </article>`;
  }

  private renderEnumValueRow(value: DocumentationEnumValue, interactive: boolean): string {
    const deprecatedClass = value.deprecated ? 'deprecated' : '';

    return /* html */ `
    <tr class="${deprecatedClass}">
      <td class="enum-value-name">
        ${value.deprecated ? '<span class="deprecated-badge small">DEP</span>' : ''}
        ${this.renderMemberName(value, interactive)} ${this.renderOptions(value.options)}
      </td>
      <td class="enum-value-number">${value.number}</td>
      <td class="enum-value-desc">${value.comments ? this.formatComment(value.comments) : '<span class="no-doc">-</span>'}</td>
    </tr>`;
  }

  private renderServicesSection(services: DocumentationElement[]): string {
    return /* html */ `
    <section id="services">
      <h2>Services</h2>
      ${services.map(s => this.renderService(s)).join('')}
    </section>`;
  }

  private renderService(service: DocumentationElement): string {
    const deprecatedClass = service.deprecated ? 'deprecated' : '';

    return /* html */ `
    <article class="definition service ${deprecatedClass}" id="svc-${this.escapeHtml(service.fullName)}">
      ${this.renderHeading(service, true)}

      ${
        service.rpcs && service.rpcs.length > 0
          ? `
        <h4>Methods</h4>
        <div class="rpc-list">
          ${service.rpcs.map(r => this.renderRpc(r)).join('')}
        </div>
      `
          : '<p class="no-rpcs">No methods</p>'
      }
    </article>`;
  }

  private renderRpc(rpc: DocumentationRpc): string {
    const deprecatedClass = rpc.deprecated ? 'deprecated' : '';
    const requestStream = rpc.requestStreaming ? '<span class="stream-badge">stream</span> ' : '';
    const responseStream = rpc.responseStreaming ? '<span class="stream-badge">stream</span> ' : '';

    return /* html */ `
    <div class="rpc ${deprecatedClass}">
      <div class="rpc-signature">
        ${rpc.deprecated ? '<span class="deprecated-badge small">DEP</span>' : ''}
        <span class="keyword">rpc</span>
        <span class="rpc-name">${this.renderSymbolLink(rpc, this.escapeHtml(rpc.name))}</span>
        (${requestStream}<code>${this.escapeHtml(rpc.requestType)}</code>)
        <span class="returns">returns</span>
        (${responseStream}<code>${this.escapeHtml(rpc.responseType)}</code>)
      </div>
      ${this.renderOptions(rpc.options)}
      ${rpc.comments ? `<div class="doc-comment">${this.formatComment(rpc.comments)}</div>` : ''}
    </div>`;
  }

  private renderImportsSection(imports: string[]): string {
    return /* html */ `
    <section id="imports">
      <h2>Imports</h2>
      <ul class="imports-list">
        ${imports.map(imp => `<li><code>${this.escapeHtml(imp)}</code></li>`).join('')}
      </ul>
    </section>`;
  }

  private formatComment(comment: string): string {
    // Basic markdown-like formatting
    let formatted = this.escapeHtml(comment);

    // Convert `code` to <code>
    formatted = formatted.replace(/`([^`]+)`/g, '<code>$1</code>');

    // Convert **bold** to <strong>
    formatted = formatted.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

    // Convert *italic* to <em>
    formatted = formatted.replace(/\*([^*]+)\*/g, '<em>$1</em>');

    // Convert newlines to <br>
    formatted = formatted.replace(/\n/g, '<br>');

    return formatted;
  }

  private escapeHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  private renderMetadataBadge(label: string, value?: string, className?: string): string {
    if (!value) {
      return '';
    }
    const classes = className ? `badge ${className}` : 'badge';
    return `<span class="${classes}">${this.escapeHtml(label)}: ${this.escapeHtml(value)}</span>`;
  }

  private getStyles(): string {
    return /* css */ `
      :root {
        --bg-primary: #1e1e1e;
        --bg-secondary: #252526;
        --bg-tertiary: #2d2d30;
        --text-primary: #d4d4d4;
        --text-secondary: #858585;
        --text-muted: #6a6a6a;
        --accent: #569cd6;
        --accent-secondary: #4ec9b0;
        --keyword: #c586c0;
        --type: #4ec9b0;
        --string: #ce9178;
        --number: #b5cea8;
        --deprecated: #6a6a6a;
        --border: #3c3c3c;
        --link: #569cd6;
        --link-hover: #9cdcfe;
        --warning: #cca700;
        --badge-bg: #3c3c3c;
      }

      * {
        box-sizing: border-box;
        margin: 0;
        padding: 0;
      }

      body {
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, sans-serif;
        font-size: 14px;
        line-height: 1.6;
        color: var(--text-primary);
        background: var(--bg-primary);
        padding: 20px;
      }

      header {
        margin-bottom: 24px;
        padding-bottom: 16px;
        border-bottom: 1px solid var(--border);
      }

      .header-content {
        display: flex;
        justify-content: space-between;
        align-items: flex-start;
        gap: 16px;
        margin-bottom: 8px;
      }

      header h1 {
        font-size: 1.8em;
        font-weight: 600;
        color: var(--text-primary);
        flex: 1;
        min-width: 0;
        overflow-wrap: break-word;
      }

      .export-btn {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 6px 12px;
        background: var(--accent);
        color: var(--bg-primary);
        border: none;
        border-radius: 4px;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        white-space: nowrap;
        transition: background 0.2s;
      }

      .export-btn:hover {
        background: var(--link-hover);
      }

      .export-btn svg {
        flex-shrink: 0;
      }

      .meta {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
      }

      .badge {
        display: inline-block;
        padding: 2px 8px;
        border-radius: 4px;
        font-size: 12px;
        background: var(--badge-bg);
        color: var(--text-secondary);
      }

      .badge.syntax { color: var(--accent); }
      .badge.edition { color: var(--accent-secondary); }
      .badge.package { color: var(--string); }

      nav.toc {
        background: var(--bg-secondary);
        border-radius: 6px;
        padding: 16px;
        margin-bottom: 24px;
      }

      nav.toc h2 {
        font-size: 1em;
        margin-bottom: 8px;
        color: var(--text-secondary);
      }

      nav.toc ul {
        list-style: none;
      }

      nav.toc li {
        margin: 4px 0;
      }

      nav.toc a {
        color: var(--link);
        text-decoration: none;
      }

      nav.toc a:hover {
        color: var(--link-hover);
        text-decoration: underline;
      }

      main section {
        margin-bottom: 32px;
      }

      section > h2 {
        font-size: 1.4em;
        font-weight: 600;
        margin-bottom: 16px;
        padding-bottom: 8px;
        border-bottom: 1px solid var(--border);
        color: var(--accent);
      }

      article.definition {
        background: var(--bg-secondary);
        border-radius: 6px;
        padding: 16px;
        margin-bottom: 16px;
      }

      article.definition.nested {
        background: var(--bg-tertiary);
        margin-left: 16px;
        border-left: 3px solid var(--border);
      }

      article.definition.deprecated {
        opacity: 0.7;
        border-left: 3px solid var(--warning);
      }

      article h3 {
        font-size: 1.2em;
        margin-bottom: 8px;
      }

      .symbol-link {
        color: var(--link-hover);
        text-underline-offset: 3px;
      }

      article h3 a.symbol-link {
        color: var(--text-primary);
        text-decoration: none;
      }

      article .symbol-link:hover {
        color: var(--link-hover);
        text-decoration: underline;
      }

      article h4 {
        font-size: 1em;
        margin: 16px 0 8px;
        color: var(--text-secondary);
      }

      .keyword {
        color: var(--keyword);
        font-weight: 500;
      }

      .doc-comment {
        margin: 8px 0;
        padding: 8px 12px;
        background: var(--bg-tertiary);
        border-radius: 4px;
        border-left: 3px solid var(--accent);
        color: var(--text-secondary);
      }

      .deprecated-badge {
        display: inline-block;
        padding: 2px 6px;
        border-radius: 3px;
        font-size: 10px;
        font-weight: 600;
        background: var(--warning);
        color: var(--bg-primary);
        margin-right: 6px;
        vertical-align: middle;
      }

      .deprecated-badge.small {
        font-size: 9px;
        padding: 1px 4px;
      }

      .stream-badge {
        display: inline-block;
        padding: 1px 4px;
        border-radius: 3px;
        font-size: 10px;
        background: var(--accent);
        color: var(--bg-primary);
      }

      table {
        width: 100%;
        border-collapse: collapse;
        margin: 8px 0;
        font-size: 13px;
        table-layout: fixed;
      }

      .fields-table th:nth-child(1),
      .fields-table td:nth-child(1) { width: 40px; }
      .fields-table th:nth-child(2),
      .fields-table td:nth-child(2) { width: 25%; }
      .fields-table th:nth-child(3),
      .fields-table td:nth-child(3) { width: 25%; }
      .fields-table th:nth-child(4),
      .fields-table td:nth-child(4) { width: auto; }

      .enum-values-table th:nth-child(1),
      .enum-values-table td:nth-child(1) { width: 35%; }
      .enum-values-table th:nth-child(2),
      .enum-values-table td:nth-child(2) { width: 60px; }
      .enum-values-table th:nth-child(3),
      .enum-values-table td:nth-child(3) { width: auto; }

      th, td {
        padding: 8px 12px;
        text-align: left;
        border-bottom: 1px solid var(--border);
        overflow-wrap: break-word;
        word-wrap: break-word;
        word-break: break-word;
        hyphens: auto;
      }

      th {
        background: var(--bg-tertiary);
        font-weight: 600;
        color: var(--text-secondary);
      }

      tr:hover {
        background: var(--bg-tertiary);
      }

      tr.deprecated {
        opacity: 0.6;
      }

      tr.deprecated td {
        text-decoration: line-through;
        text-decoration-color: var(--text-muted);
      }

      tr.deprecated .field-desc,
      tr.deprecated .enum-value-desc {
        text-decoration: none;
      }

      .field-number, .enum-value-number {
        color: var(--number);
        font-family: 'SFMono-Regular', Consolas, monospace;
      }

      .field-name, .enum-value-name {
        font-weight: 500;
        overflow-wrap: break-word;
        word-break: break-all;
      }

      .field-type {
        overflow-wrap: break-word;
        word-break: break-all;
      }

      .field-type code, .rpc-signature code {
        color: var(--type);
        background: var(--bg-tertiary);
        padding: 2px 6px;
        border-radius: 3px;
        font-size: 12px;
        display: inline-block;
        max-width: 100%;
        overflow-wrap: break-word;
        word-break: break-all;
      }

      .modifier {
        color: var(--keyword);
        font-size: 11px;
      }

      .field-options {
        overflow-wrap: anywhere;
        max-width: 100%;
        display: inline-block;
        font-size: 11px;
        color: var(--text-muted);
        margin-left: 8px;
      }

      .no-doc {
        color: var(--text-muted);
        font-style: italic;
      }

      .no-fields, .no-values, .no-rpcs {
        color: var(--text-muted);
        font-style: italic;
        padding: 8px 0;
      }

      .rpc-list {
        display: flex;
        flex-direction: column;
        gap: 12px;
      }

      .rpc {
        padding: 12px;
        background: var(--bg-tertiary);
        border-radius: 4px;
      }

      .rpc.deprecated {
        opacity: 0.6;
      }

      .rpc-signature {
        font-family: 'SFMono-Regular', Consolas, monospace;
        font-size: 13px;
        overflow-wrap: break-word;
        word-break: break-word;
      }

      .rpc-name {
        color: var(--accent-secondary);
        font-weight: 600;
      }

      .returns {
        color: var(--keyword);
      }

      .imports-list {
        list-style: none;
      }

      .imports-list li {
        padding: 4px 0;
      }

      .imports-list code {
        color: var(--string);
        background: var(--bg-secondary);
        padding: 4px 8px;
        border-radius: 4px;
      }

      .nested-section {
        margin-top: 16px;
        padding-top: 16px;
        border-top: 1px dashed var(--border);
      }

      .file-comments {
        margin-bottom: 24px;
        padding: 16px;
        background: var(--bg-secondary);
        border-radius: 6px;
        border-left: 4px solid var(--accent);
      }

      .empty-state {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        height: 60vh;
        text-align: center;
        color: var(--text-secondary);
      }

      .empty-state h2 {
        margin-bottom: 12px;
        color: var(--text-muted);
      }

      .empty-state code {
        color: var(--accent);
        background: var(--bg-secondary);
        padding: 2px 6px;
        border-radius: 3px;
      }

      code {
        font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
      }
    `;
  }

  private renderExportHtml(data: DocumentationData): string {
    // Generate a standalone HTML file with print-friendly styles
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Proto Documentation - ${this.escapeHtml(data.fileName)}</title>
  <style>
    ${this.getExportStyles()}
  </style>
</head>
<body>
  <header>
    <h1>${this.escapeHtml(data.fileName)}</h1>
    <div class="meta">
      ${this.renderMetadataBadge('syntax', data.syntax)}
      ${this.renderMetadataBadge('edition', data.edition)}
      ${this.renderMetadataBadge('package', data.package)}
    </div>
    <p class="generated">Generated on ${new Date().toLocaleDateString()} at ${new Date().toLocaleTimeString()}</p>
  </header>

  ${this.renderContents(data, false)}

  <footer>
    <p>Protocol Buffer Documentation - ${this.escapeHtml(data.fileName)}</p>
  </footer>
</body>
</html>`;
  }

  private renderExportServicesSection(services: DocumentationElement[]): string {
    return /* html */ `
    <section id="services">
      <h2>Services</h2>
      ${services.map(s => this.renderExportService(s)).join('')}
    </section>`;
  }

  private renderExportService(service: DocumentationElement): string {
    const deprecatedClass = service.deprecated ? 'deprecated' : '';

    return /* html */ `
    <article class="definition ${deprecatedClass}">
      ${this.renderHeading(service, false)}

      ${
        service.rpcs && service.rpcs.length > 0
          ? `
        <h4>Methods</h4>
        <table>
          <thead>
            <tr>
              <th>Method</th>
              <th>Request</th>
              <th>Response</th>
              <th>Description</th>
            </tr>
          </thead>
          <tbody>
            ${service.rpcs
              .map(
                r => `
              <tr class="${r.deprecated ? 'deprecated' : ''}">
                <td>${r.deprecated ? '<span class="deprecated-badge">DEP</span>' : ''}${this.escapeHtml(r.name)} ${this.renderOptions(r.options)}</td>
                <td>${r.requestStreaming ? 'stream ' : ''}<code>${this.escapeHtml(r.requestType)}</code></td>
                <td>${r.responseStreaming ? 'stream ' : ''}<code>${this.escapeHtml(r.responseType)}</code></td>
                <td>${r.comments ? this.formatComment(r.comments) : '-'}</td>
              </tr>
            `
              )
              .join('')}
          </tbody>
        </table>
      `
          : '<p class="no-content">No methods</p>'
      }
    </article>`;
  }

  private getExportStyles(): string {
    return /* css */ `
      * {
        box-sizing: border-box;
        margin: 0;
        padding: 0;
      }

      body {
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
        font-size: 14px;
        line-height: 1.6;
        color: #333;
        background: #fff;
        padding: 40px;
        max-width: 1000px;
        margin: 0 auto;
      }

      header {
        margin-bottom: 32px;
        padding-bottom: 16px;
        border-bottom: 2px solid #333;
      }

      header h1 {
        font-size: 2em;
        font-weight: 700;
        margin-bottom: 8px;
        color: #1a1a1a;
      }

      .meta {
        display: flex;
        gap: 12px;
        flex-wrap: wrap;
        margin-bottom: 8px;
      }

      .badge {
        display: inline-block;
        padding: 4px 10px;
        border-radius: 4px;
        font-size: 12px;
        background: #f0f0f0;
        color: #555;
        border: 1px solid #ddd;
      }

      .generated {
        font-size: 12px;
        color: #888;
        margin-top: 8px;
      }

      nav.toc {
        background: #f8f8f8;
        border: 1px solid #e0e0e0;
        border-radius: 6px;
        padding: 20px;
        margin-bottom: 32px;
      }

      nav.toc h2 {
        font-size: 1.1em;
        margin-bottom: 12px;
        color: #555;
      }

      nav.toc ul {
        list-style: none;
        padding-left: 0;
      }

      nav.toc li {
        margin: 6px 0;
      }

      nav.toc a {
        color: #0066cc;
        text-decoration: none;
      }

      nav.toc a:hover {
        text-decoration: underline;
      }

      main section {
        margin-bottom: 40px;
        page-break-inside: avoid;
      }

      section > h2 {
        font-size: 1.5em;
        font-weight: 600;
        margin-bottom: 20px;
        padding-bottom: 8px;
        border-bottom: 2px solid #0066cc;
        color: #0066cc;
      }

      article.definition {
        background: #fafafa;
        border: 1px solid #e0e0e0;
        border-radius: 6px;
        padding: 20px;
        margin-bottom: 20px;
        page-break-inside: avoid;
      }

      article.definition.nested {
        background: #f5f5f5;
        margin-left: 20px;
        border-left: 3px solid #ccc;
      }

      article.definition.deprecated {
        opacity: 0.7;
        border-left: 3px solid #cc9900;
      }

      article h3 {
        font-size: 1.2em;
        margin-bottom: 12px;
        color: #1a1a1a;
      }

      article h4 {
        font-size: 1em;
        margin: 16px 0 8px;
        color: #555;
      }

      .keyword {
        color: #9c27b0;
        font-weight: 600;
      }

      .modifier {
        color: #9c27b0;
        font-size: 11px;
      }

      .doc-comment {
        margin: 12px 0;
        padding: 12px 16px;
        background: #fff;
        border-radius: 4px;
        border-left: 3px solid #0066cc;
        color: #555;
        font-style: italic;
      }

      .deprecated-badge {
        display: inline-block;
        padding: 2px 8px;
        border-radius: 3px;
        font-size: 10px;
        font-weight: 600;
        background: #cc9900;
        color: #fff;
        margin-right: 8px;
      }

      table {
        width: 100%;
        border-collapse: collapse;
        margin: 12px 0;
        font-size: 13px;
      }

      th, td {
        padding: 10px 12px;
        text-align: left;
        border: 1px solid #ddd;
        overflow-wrap: break-word;
        word-break: break-word;
      }

      th {
        background: #f0f0f0;
        font-weight: 600;
        color: #333;
      }

      tr:nth-child(even) {
        background: #fafafa;
      }

      tr.deprecated td {
        text-decoration: line-through;
        color: #888;
      }

      code {
        font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
        background: #f0f0f0;
        padding: 2px 6px;
        border-radius: 3px;
        font-size: 12px;
        color: #0066cc;
      }

      .imports-list {
        list-style: none;
        padding: 0;
      }

      .imports-list li {
        padding: 8px 0;
        border-bottom: 1px solid #eee;
      }

      .imports-list li:last-child {
        border-bottom: none;
      }

      .field-options {
        color: #555;
        font-size: 11px;
        overflow-wrap: anywhere;
      }

      .no-fields, .no-values, .no-content {
        color: #888;
        font-style: italic;
        padding: 8px 0;
      }

      .nested-section {
        margin-top: 20px;
        padding-top: 16px;
        border-top: 1px dashed #ddd;
      }

      .file-comments {
        margin-bottom: 32px;
        padding: 20px;
        background: #f8f8f8;
        border-radius: 6px;
        border-left: 4px solid #0066cc;
      }

      footer {
        margin-top: 40px;
        padding-top: 20px;
        border-top: 1px solid #ddd;
        text-align: center;
        color: #888;
        font-size: 12px;
      }

      @media print {
        body {
          padding: 20px;
          font-size: 12px;
        }

        header, nav.toc, article.definition {
          page-break-inside: avoid;
        }

        section {
          page-break-before: auto;
        }

        a {
          color: #333;
          text-decoration: none;
        }

        .badge {
          border: 1px solid #999;
        }
      }
    `;
  }
}

function getNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let nonce = '';
  for (let i = 0; i < 32; i++) {
    nonce += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return nonce;
}
