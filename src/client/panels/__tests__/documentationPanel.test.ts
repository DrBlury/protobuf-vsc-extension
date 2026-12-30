import { createMockVscode, createMockLanguageClient } from '../../__tests__/testUtils';
import type { DocumentationData } from '../../../shared/documentation';
import { URI, Utils } from 'vscode-uri';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { ProtoParser } from '../../../server/core/parser';
import { SemanticAnalyzer } from '../../../server/core/analyzer';
import { DocumentationProvider } from '../../../server/providers/documentation';
const mockBase = createMockVscode();
const mockVscode = {
  ...mockBase,
  Uri: { ...mockBase.Uri, parse: URI.parse, joinPath: Utils.joinPath },
  window: { ...mockBase.window, showSaveDialog: jest.fn() },
};
jest.mock('vscode', () => mockVscode, { virtual: true });
import { DocumentationPanel } from '../documentationPanel';

describe('DocumentationPanel asynchronous loads', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (DocumentationPanel as unknown as { currentPanel: undefined }).currentPanel = undefined;
  });

  const data = (fileName: string): DocumentationData => ({
    uri: `file:///test/${fileName}`,
    fileName,
    imports: [],
    messages: [],
    enums: [],
    services: [],
  });

  function getReceiver() {
    const panel = mockVscode.window.createWebviewPanel();
    return (
      panel.webview.onDidReceiveMessage.mock.calls[0] as unknown as [
        (message: Record<string, unknown>) => Promise<void>,
      ]
    )[0];
  }

  it('exports file and nested extensions and opens table entries at the original spelling', async () => {
    const client = createMockLanguageClient();
    const panel = mockVscode.window.createWebviewPanel();
    const uri = 'file:///test/options.proto';
    const text = [
      'syntax = "proto2";',
      'extend shared.Record {',
      '  optional group ItemData = 101 { optional int32 id = 1; }',
      '  optional string locale = 102;',
      '}',
      'message Owner {',
      '  extend shared.Record { optional string tag = 103; }',
      '  enum State { NONE = 0; }',
      '  reserved "old_name";',
      '  reserved 1 to 5;',
      '  extensions 100 to max;',
      '}',
    ].join('\n');
    const analyzer = new SemanticAnalyzer();
    analyzer.updateFile(uri, new ProtoParser().parse(text, uri));
    client.sendRequest.mockResolvedValue(new DocumentationProvider(analyzer).getDocumentation(uri));
    DocumentationPanel.createOrShow({} as never, client, uri);
    await Promise.resolve();
    const html = panel.webview.html;
    expect(html).toContain('data-symbol="ItemData" data-line="2" data-character="17">itemdata</a>');
    expect(html).toContain('data-symbol="NONE" data-line="7" data-character="15"');
    expect(html).toContain('data-symbol="tag" data-line="6"');
    const editor = { selection: undefined, revealRange: jest.fn() };
    mockVscode.workspace.openTextDocument.mockResolvedValueOnce(TextDocument.create(uri, 'proto', 1, text));
    mockVscode.window.showTextDocument.mockResolvedValueOnce(editor);
    const receive = getReceiver();
    await receive({ type: 'navigate', version: 1, symbol: 'ItemData', line: 2, character: 17 });
    expect(editor.selection).toMatchObject({ active: { line: 2, character: 17 } });
    mockVscode.window.showSaveDialog.mockResolvedValueOnce(URI.file('/test/output.html'));
    await receive({ type: 'exportPdf', version: 1 });
    const exported = mockVscode.workspace.fs.writeFile.mock.calls[0]![1].toString('utf-8');
    for (const page of [html, exported]) {
      expect(page).toContain('href="#extensions"');
      expect(page.match(/shared\.Record/g)).toHaveLength(2);
      expect(page).toContain('locale');
      expect(page).toContain('itemdata');
      expect(page).toContain('tag');
      expect(page).toContain('Reserved names</strong> <code>old_name</code>');
      expect(page).toContain('Reserved numbers</strong> <code>1 to 5</code>');
      expect(page).toContain('Extension ranges</strong> <code>100 to max</code>');
    }
    expect(exported).not.toContain('symbol-link');
    expect(exported).not.toContain('data-symbol');
  });

  it.each(['source.proto', 'another.proto', 'notes.txt'])('never writes HTML into %s', async file => {
    const client = createMockLanguageClient();
    const doc = data('source.proto');
    client.sendRequest.mockResolvedValue(doc);
    DocumentationPanel.createOrShow({} as never, client, doc.uri);
    await Promise.resolve();
    mockVscode.window.showSaveDialog.mockResolvedValueOnce(URI.file('/test/' + file));
    await getReceiver()({ type: 'exportPdf', version: 1 });
    expect(mockVscode.workspace.fs.writeFile).not.toHaveBeenCalled();
    expect(mockVscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('.html'));
  });

  it('navigates to the selected nested declaration even with an identical name in a comment', async () => {
    const client = createMockLanguageClient();
    const panel = mockVscode.window.createWebviewPanel();
    const doc = data('nested.proto');
    const text = '// message Entry {}\nmessage First { message Entry {} }\nmessage Second { message Entry {} }';
    const position = { line: 2, character: 25 };
    doc.messages = [
      {
        kind: 'message',
        name: 'Second',
        fullName: 'Second',
        nestedMessages: [{ kind: 'message', name: 'Entry', fullName: 'Second.Entry', namePosition: position }],
      },
    ];
    client.sendRequest.mockResolvedValue(doc);
    mockVscode.workspace.openTextDocument.mockResolvedValueOnce(TextDocument.create(doc.uri, 'proto', 1, text));
    const editor = { selection: undefined, revealRange: jest.fn() };
    mockVscode.window.showTextDocument.mockResolvedValueOnce(editor);
    DocumentationPanel.createOrShow({} as never, client, doc.uri);
    await Promise.resolve();
    expect(panel.webview.html).toContain('data-line="2" data-character="25"');
    await getReceiver()({ type: 'navigate', version: 1, symbol: 'Entry', ...position });
    expect(editor.selection).toMatchObject({ active: position });
  });

  it('invalidates in-flight navigation and export when the source changes, ignoring empty events', async () => {
    const client = createMockLanguageClient();
    const doc = data('active.proto');
    const source = TextDocument.create(doc.uri, 'proto', 1, 'message Old {}');
    const event = { document: source, contentChanges: [] as object[] };
    client.sendRequest.mockResolvedValueOnce(doc).mockResolvedValueOnce({ ...doc, package: 'changed' });
    DocumentationPanel.createOrShow({} as never, client, doc.uri);
    await Promise.resolve();
    const onChange = (
      mockVscode.workspace.onDidChangeTextDocument.mock.calls[0] as unknown as [(change: typeof event) => void]
    )[0];
    onChange(event);
    expect(client.sendRequest).toHaveBeenCalledTimes(1);

    mockVscode.workspace.openTextDocument.mockResolvedValueOnce(source);
    mockVscode.window.showSaveDialog.mockResolvedValueOnce(URI.file('/test/active-documentation.html'));
    const receive = getReceiver();
    const navigating = receive({ type: 'navigate', version: 1, line: 0, character: 8, symbol: 'Old' });
    const exporting = receive({ type: 'exportPdf', version: 1 });
    onChange({ ...event, contentChanges: [{ text: 'package changed;' }] });
    await Promise.all([navigating, exporting]);
    expect(mockVscode.window.showSaveDialog).toHaveBeenCalledTimes(1);
    expect(mockVscode.workspace.openTextDocument).toHaveBeenCalledTimes(1);
    expect(mockVscode.window.showTextDocument).not.toHaveBeenCalled();
    expect(mockVscode.workspace.fs.writeFile).not.toHaveBeenCalled();
    expect(mockVscode.window.createWebviewPanel().webview.html).toContain('package: changed');
    await receive({ type: 'exportPdf', version: 1 });
    expect(mockVscode.window.showSaveDialog).toHaveBeenCalledTimes(1);
  });

  it('ignores a response for a document closed during a request', async () => {
    const client = createMockLanguageClient();
    const panel = mockVscode.window.createWebviewPanel();
    const doc = data('closed.proto');
    client.sendRequest.mockResolvedValue(doc);
    DocumentationPanel.createOrShow({} as never, client, doc.uri);
    const onClose = (
      mockVscode.workspace.onDidCloseTextDocument.mock.calls[0] as unknown as [(source: TextDocument) => void]
    )[0];
    onClose(TextDocument.create(doc.uri, 'proto', 1, ''));
    await Promise.resolve();
    expect(panel.webview.html).toContain('No Proto File Open');
    expect(panel.webview.html).not.toContain('closed.proto');
  });

  it('reports a failed save dialog and leaves the source untouched', async () => {
    const client = createMockLanguageClient();
    const doc = data('source.proto');
    client.sendRequest.mockResolvedValue(doc);
    DocumentationPanel.createOrShow({} as never, client, doc.uri);
    await Promise.resolve();
    mockVscode.window.showSaveDialog.mockRejectedValueOnce(new Error('workspace unavailable'));
    await getReceiver()({ type: 'exportPdf', version: 1 });
    expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(
      'Failed to export documentation: workspace unavailable'
    );
    expect(mockVscode.workspace.fs.writeFile).not.toHaveBeenCalled();
  });

  it('clears stale preview and export state on a pending, failed or empty file switch', async () => {
    const client = createMockLanguageClient();
    const panel = mockVscode.window.createWebviewPanel();
    let reject!: (error: Error) => void;
    client.sendRequest
      .mockResolvedValueOnce(data('first.proto'))
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, fail) => {
            reject = fail;
          })
      )
      .mockResolvedValueOnce(null);
    DocumentationPanel.createOrShow({} as never, client, data('first.proto').uri);
    await Promise.resolve();
    const receive = getReceiver();
    DocumentationPanel.createOrShow({} as never, client, data('second.proto').uri);
    expect(panel.webview.html).not.toContain('first.proto');
    expect(panel.title).not.toContain('first.proto');
    await receive({ type: 'exportPdf', version: 1 });
    reject(new Error('offline'));
    await Promise.resolve();
    expect(panel.webview.html).toContain('Failed to load documentation');
    await receive({ type: 'exportPdf', version: 2 });
    expect(mockVscode.window.showSaveDialog).not.toHaveBeenCalled();
    DocumentationPanel.createOrShow({} as never, client, data('third.proto').uri);
    await Promise.resolve();
    expect(panel.title).toBe('Proto Documentation');
    expect(panel.webview.html).not.toContain('first.proto');
  });

  it('exports the same options and oneof data beside the source, without live navigation', async () => {
    const client = createMockLanguageClient();
    const panel = mockVscode.window.createWebviewPanel();
    const doc = data('demo #1.proto');
    doc.uri = 'vscode-remote://host/work/demo%20%231.proto?version=1#fragment';
    doc.options = ['java_package = "com.example"'];
    doc.messages = [
      {
        kind: 'message',
        name: 'Request',
        fullName: 'Request',
        namePosition: { line: 2, character: 8 },
        options: ['(label) = "<input>"'],
        fields: [{ name: 'query', type: 'string', number: 1, options: ['oneof: selection', 'deprecated = true'] }],
        nestedEnums: [
          {
            kind: 'enum',
            name: 'State',
            fullName: 'Request.State',
            options: ['allow_alias = true'],
            values: [{ name: 'NONE', number: 0, options: ['(hint) = <empty>'] }],
          },
        ],
      },
    ];
    doc.services = [
      {
        kind: 'service',
        name: 'Api',
        fullName: 'Api',
        options: ['(scope) = "admin"'],
        rpcs: [
          {
            name: 'Get',
            requestType: 'Request',
            responseType: 'Request',
            requestStreaming: false,
            responseStreaming: true,
            options: ['(google.api.http) = { get: "/get" }'],
          },
        ],
      },
    ];
    client.sendRequest.mockResolvedValue(doc);
    DocumentationPanel.createOrShow({} as never, client, doc.uri);
    await Promise.resolve();
    const output = URI.parse('vscode-remote://host/work/demo%20%231-documentation.html');
    mockVscode.window.showSaveDialog.mockResolvedValueOnce(output);
    await getReceiver()({ type: 'exportPdf', version: 1 });
    expect(mockVscode.window.showSaveDialog.mock.calls[0]![0].defaultUri.toString()).toBe(output.toString());
    expect(mockVscode.workspace.fs.writeFile).toHaveBeenCalledWith(output, expect.any(Buffer));
    const exported = mockVscode.workspace.fs.writeFile.mock.calls[0]![1].toString('utf-8');
    for (const html of [panel.webview.html, exported]) {
      expect(html).toContain('java_package = &quot;com.example&quot;');
      expect(html).toContain('(label) = &quot;&lt;input&gt;&quot;');
      expect(html).toContain('oneof: selection');
      expect(html).toContain('deprecated = true');
      expect(html).toContain('allow_alias = true');
      expect(html).toContain('(hint) = &lt;empty&gt;');
      expect(html).toContain('(scope) = &quot;admin&quot;');
      expect(html).toContain('(google.api.http) = { get: &quot;/get&quot; }');
    }
    expect(exported).not.toContain('symbol-link');
    expect(exported).not.toContain('<script');
  });

  it('keeps the newest document when an older request finishes last', async () => {
    const client = createMockLanguageClient();
    const panel = mockVscode.window.createWebviewPanel();
    let first!: (value: DocumentationData) => void;
    client.sendRequest
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            first = resolve;
          })
      )
      .mockResolvedValueOnce(data('second.proto'));
    DocumentationPanel.createOrShow({} as never, client, 'file:///test/first.proto');
    DocumentationPanel.createOrShow({} as never, client, 'file:///test/second.proto');
    await Promise.resolve();
    first(data('first.proto'));
    await Promise.resolve();

    expect(panel.title).toBe('Docs: second.proto');
    expect(panel.webview.html).toContain('second.proto');
    expect(panel.webview.html).not.toContain('first.proto');
  });

  it('ignores an obsolete failure after a later request succeeds', async () => {
    const client = createMockLanguageClient();
    let fail!: (reason: Error) => void;
    client.sendRequest
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            fail = reject;
          })
      )
      .mockResolvedValueOnce(data('second.proto'));
    DocumentationPanel.createOrShow({} as never, client, 'file:///test/first.proto');
    DocumentationPanel.createOrShow({} as never, client, 'file:///test/second.proto');
    await Promise.resolve();
    fail(new Error('old request failed'));
    await Promise.resolve();

    expect(mockVscode.window.showErrorMessage).not.toHaveBeenCalled();
  });

  it('escapes file names and field options in generated HTML', async () => {
    const client = createMockLanguageClient();
    const panel = mockVscode.window.createWebviewPanel();
    client.sendRequest.mockResolvedValue({
      ...data('</title><script>alert(1)</script>.proto'),
      messages: [
        {
          kind: 'message',
          name: 'Request',
          fullName: 'Request',
          fields: [
            {
              name: 'value',
              type: 'string',
              number: 1,
              options: ['deprecated = true', '</span><img src=x onerror=alert(1)>'],
            },
          ],
          nestedMessages: [],
          nestedEnums: [],
        },
      ],
    } as DocumentationData);

    DocumentationPanel.createOrShow({} as never, client, 'file:///test/unsafe.proto');
    await Promise.resolve();

    expect(panel.webview.html).not.toContain('</title><script>');
    expect(panel.webview.html).not.toContain('</span><img');
    expect(panel.webview.html).toContain('&lt;/title&gt;&lt;script&gt;');
    expect(panel.webview.html).toContain('&lt;/span&gt;&lt;img');
  });

  it('keeps edition markup inert in live and exported documentation', async () => {
    const client = createMockLanguageClient();
    const panel = mockVscode.window.createWebviewPanel();
    const payload = `</span><script>globalThis.PWNED = true</script><span data-test="edition">`;
    const documentation = { ...data('unsafe-edition.proto'), edition: payload };
    client.sendRequest.mockResolvedValue(documentation);

    DocumentationPanel.createOrShow({} as never, client, 'file:///test/unsafe-edition.proto');
    await Promise.resolve();

    const currentPanel = (
      DocumentationPanel as unknown as {
        currentPanel: { renderExportHtml(value: DocumentationData): string };
      }
    ).currentPanel;
    const exported = currentPanel.renderExportHtml(documentation);

    for (const html of [panel.webview.html, exported]) {
      expect(html).not.toContain(payload);
      expect(html).toContain('&lt;/span&gt;&lt;script&gt;globalThis.PWNED = true&lt;/script&gt;');
    }
    expect(exported).toContain(
      `Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none';"`
    );
    expect(exported.indexOf('Content-Security-Policy')).toBeLessThan(exported.indexOf('<style>'));
  });
});
