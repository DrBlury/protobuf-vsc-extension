import { createMockVscode, createMockLanguageClient } from '../../__tests__/testUtils';
import type { SchemaGraph, SchemaGraphScope } from '../../../shared/schemaGraph';
import { runInNewContext } from 'vm';

const mockVscode = createMockVscode();

jest.mock('vscode', () => mockVscode, { virtual: true });

jest.mock(
  'vscode-languageclient/node',
  () => ({
    LanguageClient: jest.fn(),
    TransportKind: { ipc: 1, stdio: 2 },
  }),
  { virtual: true }
);

import { SchemaGraphPanel } from '../schemaGraphPanel';

describe('SchemaGraphPanel', () => {
  let mockClient: ReturnType<typeof createMockLanguageClient>;
  let mockExtensionUri: { fsPath: string };
  let mockWebviewPanel: ReturnType<typeof mockVscode.window.createWebviewPanel>;

  beforeEach(() => {
    jest.clearAllMocks();
    (SchemaGraphPanel as unknown as { currentPanel: undefined }).currentPanel = undefined;

    mockClient = createMockLanguageClient();
    mockExtensionUri = { fsPath: '/test/extension' };
    mockWebviewPanel = mockVscode.window.createWebviewPanel();
  });

  describe('createOrShow', () => {
    it('should create new panel when none exists', () => {
      const mockGraphData: SchemaGraph = {
        nodes: [],
        edges: [],
        scope: 'workspace',
        sourceUri: 'file://test.proto',
      };
      mockClient.sendRequest.mockResolvedValue(mockGraphData);

      const options = {
        uri: 'file://test.proto',
        scope: 'workspace' as SchemaGraphScope,
      };

      SchemaGraphPanel.createOrShow(mockExtensionUri as never, mockClient, options);

      expect(mockVscode.window.createWebviewPanel).toHaveBeenCalledWith(
        'protobufSchemaGraph',
        'Protobuf Schema Graph',
        expect.objectContaining({ viewColumn: mockVscode.ViewColumn.Beside }),
        expect.objectContaining({
          enableScripts: true,
          localResourceRoots: [expect.objectContaining({ fsPath: '/test/extension/dist/webview' })],
        })
      );
    });

    it('should reuse existing panel and call reveal', async () => {
      const mockGraphData: SchemaGraph = {
        nodes: [],
        edges: [],
        scope: 'workspace',
        sourceUri: 'file://test.proto',
      };
      mockClient.sendRequest.mockResolvedValue(mockGraphData);

      const options = {
        uri: 'file://test.proto',
        scope: 'file' as SchemaGraphScope,
      };

      SchemaGraphPanel.createOrShow(mockExtensionUri as never, mockClient, options);

      await new Promise(resolve => setTimeout(resolve, 10));
      jest.clearAllMocks();

      SchemaGraphPanel.createOrShow(mockExtensionUri as never, mockClient, {
        uri: 'file://other.proto',
        scope: 'file',
      });

      expect(mockVscode.window.createWebviewPanel).not.toHaveBeenCalled();
      expect(mockWebviewPanel.reveal).toHaveBeenCalled();
    });
  });

  describe('graph loading', () => {
    it('ignores an old graph response after a new source is selected', async () => {
      let first!: (graph: SchemaGraph) => void;
      const latest: SchemaGraph = { nodes: [], edges: [], scope: 'file', sourceUri: 'file:///second.proto' };
      mockClient.sendRequest
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              first = resolve;
            })
        )
        .mockResolvedValueOnce(latest);
      SchemaGraphPanel.createOrShow(mockExtensionUri as never, mockClient, {
        uri: 'file:///first.proto',
        scope: 'file',
      });
      SchemaGraphPanel.createOrShow(mockExtensionUri as never, mockClient, { uri: latest.sourceUri, scope: 'file' });
      await Promise.resolve();
      first({ ...latest, sourceUri: 'file:///first.proto' });
      await Promise.resolve();

      expect(mockWebviewPanel.webview.html).toContain('file:///second.proto');
      expect(mockWebviewPanel.webview.html).not.toContain('file:///first.proto');
      expect(mockWebviewPanel.webview.postMessage).not.toHaveBeenCalled();
    });

    it('does not update a disposed graph panel when its request finishes', async () => {
      let finish!: (graph: SchemaGraph) => void;
      mockClient.sendRequest.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finish = resolve;
          })
      );
      SchemaGraphPanel.createOrShow(mockExtensionUri as never, mockClient, {
        uri: 'file:///first.proto',
        scope: 'file',
      });
      (mockWebviewPanel.onDidDispose as jest.Mock).mock.calls[0][0]();
      const html = mockWebviewPanel.webview.html;
      finish({ nodes: [], edges: [], scope: 'file' });
      await Promise.resolve();
      expect(mockWebviewPanel.webview.html).toBe(html);
      expect(mockWebviewPanel.webview.postMessage).not.toHaveBeenCalled();
    });
    it('preserves HTML-like schema text without terminating the webview script or injecting filter markup', async () => {
      const specialFile = 'schema"<img onerror=alert(1)>.proto';
      const sourceUri = 'file:///test/</script>/schema.proto';
      const graph: SchemaGraph = {
        nodes: [{ id: 'Request', label: 'Request', kind: 'message', fields: [], file: specialFile }],
        edges: [],
        scope: 'workspace',
        sourceUri,
      };
      mockClient.sendRequest.mockResolvedValue(graph);
      SchemaGraphPanel.createOrShow(mockExtensionUri as never, mockClient, { uri: sourceUri, scope: 'workspace' });
      await new Promise(resolve => setTimeout(resolve, 20));

      const html = mockWebviewPanel.webview.html;
      expect(html).not.toContain(sourceUri);
      expect(html).not.toContain(specialFile);
      const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1];
      expect(() => new Function(script)).not.toThrow();
      const graphJson = script.match(/let graphData = (.*);/)![1];
      expect(JSON.parse(graphJson)).toEqual(graph);

      const populateFilters = script.slice(
        script.indexOf('function populateFilters('),
        script.indexOf('function getOrphanIds(')
      );
      const filterFile = { value: '', replaceChildren: jest.fn() };
      const filterPackage = { value: '', replaceChildren: jest.fn() };
      class Option {
        constructor(
          public text: string,
          public value: string
        ) {}
      }
      runInNewContext(`${populateFilters}; populateFilters(data);`, {
        data: graph,
        filterFile,
        filterPackage,
        Option,
        selectedPackage: '',
        selectedFile: '',
      });
      expect(filterFile.replaceChildren).toHaveBeenCalledWith(
        new Option('All Files', ''),
        new Option(specialFile, specialFile)
      );
    });

    it('should load graph data from client', async () => {
      const mockGraphData: SchemaGraph = {
        nodes: [
          {
            id: 'test.TestMessage',
            label: 'TestMessage',
            kind: 'message',
            fields: [],
            file: 'test.proto',
          },
        ],
        edges: [],
        scope: 'workspace' as SchemaGraphScope,
        sourceUri: 'file://test.proto',
      };

      mockClient.sendRequest.mockResolvedValue(mockGraphData);

      const options = {
        uri: 'file://test.proto',
        scope: 'workspace' as SchemaGraphScope,
      };

      SchemaGraphPanel.createOrShow(mockExtensionUri as never, mockClient, options);

      await new Promise(resolve => setTimeout(resolve, 20));

      expect(mockClient.sendRequest).toHaveBeenCalledWith('protobuf/getSchemaGraph', {
        uri: 'file://test.proto',
        scope: 'workspace',
      });
    });

    it('should set HTML on webview with graph data', async () => {
      const mockGraphData: SchemaGraph = {
        nodes: [],
        edges: [],
        scope: 'workspace',
        sourceUri: 'file://test.proto',
      };
      mockClient.sendRequest.mockResolvedValue(mockGraphData);

      const options = {
        uri: 'file://test.proto',
        scope: 'workspace' as SchemaGraphScope,
      };

      SchemaGraphPanel.createOrShow(mockExtensionUri as never, mockClient, options);

      await new Promise(resolve => setTimeout(resolve, 20));

      expect(mockWebviewPanel.webview.html).toContain('<!DOCTYPE html>');
      expect(mockWebviewPanel.webview.html).toContain('Protobuf Schema Graph');
    });

    it('should handle graph loading errors', async () => {
      const errorMessage = 'Failed to load schema';
      mockClient.sendRequest.mockRejectedValue(new Error(errorMessage));

      const options = {
        uri: 'file://test.proto',
        scope: 'workspace' as SchemaGraphScope,
      };

      SchemaGraphPanel.createOrShow(mockExtensionUri as never, mockClient, options);

      await new Promise(resolve => setTimeout(resolve, 20));

      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(
        `Failed to load protobuf schema graph: ${errorMessage}`
      );
    });
  });

  describe('panel disposal', () => {
    it('should register dispose handler', async () => {
      const mockGraphData: SchemaGraph = {
        nodes: [],
        edges: [],
        scope: 'workspace',
        sourceUri: 'file://test.proto',
      };
      mockClient.sendRequest.mockResolvedValue(mockGraphData);

      const options = {
        uri: 'file://test.proto',
        scope: 'workspace' as SchemaGraphScope,
      };

      SchemaGraphPanel.createOrShow(mockExtensionUri as never, mockClient, options);

      await new Promise(resolve => setTimeout(resolve, 10));

      expect(mockWebviewPanel.onDidDispose).toHaveBeenCalled();
    });

    it('should clear current panel on dispose', async () => {
      const mockGraphData: SchemaGraph = {
        nodes: [],
        edges: [],
        scope: 'workspace',
        sourceUri: 'file://test.proto',
      };
      mockClient.sendRequest.mockResolvedValue(mockGraphData);

      const options = {
        uri: 'file://test.proto',
        scope: 'workspace' as SchemaGraphScope,
      };

      jest.clearAllMocks();
      mockClient.sendRequest.mockResolvedValue(mockGraphData);

      SchemaGraphPanel.createOrShow(mockExtensionUri as never, mockClient, options);
      expect(mockVscode.window.createWebviewPanel).toHaveBeenCalledTimes(1);

      await new Promise(resolve => setTimeout(resolve, 10));

      const disposeHandler = (mockWebviewPanel.onDidDispose as jest.Mock).mock.calls[0]?.[0];
      disposeHandler?.();

      SchemaGraphPanel.createOrShow(mockExtensionUri as never, mockClient, options);

      expect(mockVscode.window.createWebviewPanel).toHaveBeenCalledTimes(2);
    });
  });

  describe('HTML generation', () => {
    it('should generate valid HTML structure', async () => {
      const mockGraphData: SchemaGraph = {
        nodes: [],
        edges: [],
        scope: 'workspace',
        sourceUri: 'file://test.proto',
      };
      mockClient.sendRequest.mockResolvedValue(mockGraphData);

      const options = {
        uri: 'file://test.proto',
        scope: 'workspace' as SchemaGraphScope,
      };

      SchemaGraphPanel.createOrShow(mockExtensionUri as never, mockClient, options);

      await new Promise(resolve => setTimeout(resolve, 20));

      expect(mockWebviewPanel.webview.html).toContain('<!DOCTYPE html>');
      expect(mockWebviewPanel.webview.html).toContain('<html lang="en">');
      expect(mockWebviewPanel.webview.html).toContain('Protobuf Schema Graph');
    });

    it('loads graph libraries only from packaged webview assets', async () => {
      const mockGraphData: SchemaGraph = {
        nodes: [],
        edges: [],
        scope: 'workspace',
        sourceUri: 'file://test.proto',
      };
      mockClient.sendRequest.mockResolvedValue(mockGraphData);

      const options = {
        uri: 'file://test.proto',
        scope: 'workspace' as SchemaGraphScope,
      };

      SchemaGraphPanel.createOrShow(mockExtensionUri as never, mockClient, options);

      await new Promise(resolve => setTimeout(resolve, 20));

      expect(mockWebviewPanel.webview.html).toContain('/dist/webview/d3.min.js');
      expect(mockWebviewPanel.webview.html).toContain('/dist/webview/elk.bundled.js');
      expect(mockWebviewPanel.webview.html).toContain('/dist/webview/jspdf.umd.min.js');
      expect(mockWebviewPanel.webview.html).not.toMatch(/<script[^>]+src="https:/);
      expect(mockWebviewPanel.webview.html).not.toContain('cdn.jsdelivr.net');
      expect(mockWebviewPanel.webview.html).not.toContain('cdnjs.cloudflare.com');
    });
  });

  describe('editor bridge', () => {
    const uri = 'file:///workspace/definitions.proto';
    const nodeRange = { start: { line: 17, character: 10 }, end: { line: 17, character: 15 } };
    const fieldRange = { start: { line: 19, character: 15 }, end: { line: 19, character: 20 } };
    const id = 'orders.Order.Entry';
    const graph: SchemaGraph = {
      sourceUri: uri,
      scope: 'file',
      edges: [],
      nodes: [
        {
          kind: 'message',
          id,
          label: 'Entry',
          fullName: id,
          uri,
          file: 'definitions.proto',
          nameRange: nodeRange,
          fields: [{ kind: 'oneof', name: 'contact.phone', type: 'string', number: 1, nameRange: fieldRange }],
        },
      ],
    };
    const showSaveDialog = jest.fn();

    async function open() {
      mockClient.sendRequest.mockResolvedValue(graph);
      SchemaGraphPanel.createOrShow(mockExtensionUri as never, mockClient, { uri, scope: 'file' });
      await Promise.resolve();
      return (mockWebviewPanel.webview.onDidReceiveMessage as jest.Mock).mock.calls[0][0] as (
        message: unknown
      ) => Promise<void>;
    }

    beforeEach(() => {
      showSaveDialog.mockReset();
      Object.assign(mockVscode.window, { showSaveDialog });
    });

    it('opens the exact nested declaration and oneof member, ignoring unknown identifiers and paths', async () => {
      const receive = await open();
      const doc = { getText: jest.fn().mockReturnValueOnce('Entry').mockReturnValueOnce('phone') };
      mockVscode.workspace.openTextDocument.mockResolvedValue(doc);
      await receive({ type: 'navigate', id: 'unlisted', uri: 'file:///outside.proto' });
      await receive({ type: 'navigate', id, field: 10 });
      await receive({ type: 'navigate', id, field: '0' });
      expect(mockVscode.workspace.openTextDocument).not.toHaveBeenCalled();
      await receive({ type: 'navigate', id, uri: 'file:///other.proto' });
      await receive({ type: 'navigate', id, field: 0 });
      expect(mockVscode.workspace.openTextDocument).toHaveBeenCalledWith(
        expect.objectContaining({ fsPath: '/workspace/definitions.proto' })
      );
      expect(doc.getText.mock.calls).toEqual([[nodeRange], [fieldRange]]);
      expect(mockVscode.window.showTextDocument).toHaveBeenCalledTimes(2);
      expect(mockVscode.window.showTextDocument).toHaveBeenLastCalledWith(
        doc,
        expect.objectContaining({ selection: fieldRange })
      );
    });

    it('opens extension groups at their original spelling and file, ignoring paths in the click message', async () => {
      const receive = await open();
      const extension = {
        kind: 'extend',
        type: 'group ItemData',
        name: 'more.itemdata',
        sourceName: 'ItemData',
        uri: 'file:///workspace/extra.proto',
        nameRange: fieldRange,
      };
      mockClient.sendRequest.mockResolvedValueOnce({ ...graph, nodes: [{ ...graph.nodes[0], fields: [extension] }] });
      await receive({ type: 'refresh' });
      const doc = { getText: jest.fn().mockReturnValue('ItemData') };
      mockVscode.workspace.openTextDocument.mockResolvedValue(doc);
      await receive({ type: 'navigate', id, field: 0, uri: 'file:///other.proto' });
      expect(mockVscode.workspace.openTextDocument).toHaveBeenCalledWith(
        expect.objectContaining({ fsPath: '/workspace/extra.proto' })
      );
      expect(mockVscode.window.showTextDocument).toHaveBeenCalledWith(
        doc,
        expect.objectContaining({ selection: fieldRange })
      );
    });

    it('clears stale declarations and exports when a different source fails to load', async () => {
      const receive = await open();
      const sourceUri = 'file:///workspace/other.proto';
      mockClient.sendRequest.mockRejectedValueOnce(new Error('Unavailable'));
      SchemaGraphPanel.createOrShow(mockExtensionUri as never, mockClient, { uri: sourceUri, scope: 'file' });
      await Promise.resolve();
      await receive({ type: 'copy', id });
      await receive({ type: 'export', format: 'svg', data: '<svg/>' });
      expect(mockVscode.env.clipboard.writeText).not.toHaveBeenCalled();
      expect(showSaveDialog).not.toHaveBeenCalled();
      expect(mockWebviewPanel.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ payload: { sourceUri, scope: 'file', nodes: [], edges: [] } })
      );
    });

    it('skips saving an outdated diagram after a refresh while the save dialog was open', async () => {
      const receive = await open();
      showSaveDialog.mockImplementationOnce(async () => {
        await receive({ type: 'refresh' });
        return { fsPath: '/tmp/graph.svg' };
      });
      await receive({ type: 'export', format: 'svg', data: '<svg/>' });
      expect(showSaveDialog).toHaveBeenCalled();
      expect(mockVscode.workspace.fs.writeFile).not.toHaveBeenCalled();
    });

    it('refreshes moved symbols instead of opening a stale range', async () => {
      const receive = await open();
      mockVscode.workspace.openTextDocument.mockResolvedValue({ getText: () => 'Other' });
      await receive({ type: 'navigate', id });
      expect(mockVscode.window.showTextDocument).not.toHaveBeenCalled();
      expect(mockClient.sendRequest).toHaveBeenCalledTimes(2);
      expect(mockWebviewPanel.webview.postMessage).toHaveBeenLastCalledWith({ type: 'graph-data', payload: graph });
    });

    it('limits clipboard actions to current declaration names', async () => {
      const receive = await open();
      await receive({ type: 'copy', id, full: true, value: 'ignore' });
      await receive({ type: 'copy', id, full: false });
      await receive({ type: 'copy', id: 'Missing' });
      expect(mockVscode.env.clipboard.writeText.mock.calls).toEqual([[id], ['Entry']]);
    });

    it('coalesces edits and watcher events, and cancels pending work on disposal', async () => {
      jest.useFakeTimers();
      try {
        await open();
        const change = (mockVscode.workspace.onDidChangeTextDocument as jest.Mock).mock.calls[0][0];
        const watcher = mockVscode.workspace.createFileSystemWatcher.mock.results[0]!.value;
        const created = watcher.onDidCreate.mock.calls[0][0];
        change({ document: { languageId: 'textproto' }, contentChanges: [{}] });
        change({ document: { languageId: 'proto' }, contentChanges: [] });
        jest.advanceTimersByTime(600);
        expect(mockClient.sendRequest).toHaveBeenCalledTimes(1);
        created();
        jest.advanceTimersByTime(250);
        change({ document: { languageId: 'proto' }, contentChanges: [{}] });
        jest.advanceTimersByTime(250);
        expect(mockClient.sendRequest).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(120);
        expect(mockClient.sendRequest).toHaveBeenCalledTimes(2);
        created();
        (mockWebviewPanel.onDidDispose as jest.Mock).mock.calls[0][0]();
        jest.advanceTimersByTime(500);
        expect(mockClient.sendRequest).toHaveBeenCalledTimes(2);
        expect(watcher.dispose).toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('discards an in-flight result as soon as the source closes or the workspace changes', async () => {
      jest.useFakeTimers();
      try {
        const receive = await open();
        const close = (mockVscode.workspace.onDidCloseTextDocument as jest.Mock).mock.calls[0][0];
        const folders = (mockVscode.workspace.onDidChangeWorkspaceFolders as jest.Mock).mock.calls[0][0];
        const pending = receive({ type: 'refresh' });
        close({ languageId: 'proto' });
        folders();
        await pending;
        expect(mockWebviewPanel.webview.postMessage).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(400);
        expect(mockClient.sendRequest).toHaveBeenCalledTimes(3);
        expect(mockWebviewPanel.webview.postMessage).toHaveBeenCalledWith({ type: 'graph-data', payload: graph });
      } finally {
        jest.useRealTimers();
      }
    });

    it.each([
      ['svg', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
      ['pdf', '%PDF-1.3\n%%EOF'],
      ['png', '\x89PNG\r\n\x1a\n'],
    ])('writes %s bytes only to a matching user-selected file', async (format, prefix) => {
      const receive = await open();
      const bytes = Buffer.from(prefix, 'latin1');
      const data = format === 'svg' ? prefix : bytes.toString('base64');
      const destination = { fsPath: '/tmp/schema.' + format };
      showSaveDialog
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ fsPath: '/tmp/wrong.proto' })
        .mockResolvedValueOnce(destination);
      await receive({ type: 'export', format, data: 'broken' });
      expect(showSaveDialog).not.toHaveBeenCalled();
      await receive({ type: 'export', format, data });
      await receive({ type: 'export', format, data });
      expect(mockVscode.workspace.fs.writeFile).not.toHaveBeenCalled();
      await receive({ type: 'export', format, data });
      expect(mockVscode.workspace.fs.writeFile).toHaveBeenCalledWith(destination, bytes);
      expect(showSaveDialog).toHaveBeenCalledTimes(3);
    });
  });

  describe('message handling', () => {
    it('should register message handler', async () => {
      const mockGraphData: SchemaGraph = {
        nodes: [],
        edges: [],
        scope: 'workspace',
        sourceUri: 'file://test.proto',
      };
      mockClient.sendRequest.mockResolvedValue(mockGraphData);

      const options = {
        uri: 'file://test.proto',
        scope: 'workspace' as SchemaGraphScope,
      };

      SchemaGraphPanel.createOrShow(mockExtensionUri as never, mockClient, options);

      await new Promise(resolve => setTimeout(resolve, 10));

      expect(mockWebviewPanel.webview.onDidReceiveMessage).toHaveBeenCalled();
    });

    it('changes scope without accepting an untrusted replacement source', async () => {
      const mockGraphData: SchemaGraph = {
        nodes: [],
        edges: [],
        scope: 'workspace',
        sourceUri: 'file://test.proto',
      };
      mockClient.sendRequest.mockResolvedValue(mockGraphData);

      const options = {
        uri: 'file://test.proto',
        scope: 'workspace' as SchemaGraphScope,
      };

      SchemaGraphPanel.createOrShow(mockExtensionUri as never, mockClient, options);
      await new Promise(resolve => setTimeout(resolve, 10));

      const messageHandler = (mockWebviewPanel.webview.onDidReceiveMessage as jest.Mock).mock.calls[0]?.[0];

      jest.clearAllMocks();
      mockClient.sendRequest.mockResolvedValue(mockGraphData);

      await messageHandler?.({ type: 'refresh', scope: 'file', uri: 'file://other.proto' });
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(mockClient.sendRequest).toHaveBeenCalledWith(
        'protobuf/getSchemaGraph',
        expect.objectContaining({ scope: 'file', uri: 'file://test.proto' })
      );
    });
  });
});
