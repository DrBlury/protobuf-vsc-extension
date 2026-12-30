import * as vscode from 'vscode';
import { discoverWorkspaceFiles } from '../../../shared/workspaceFileDiscovery';
import { BinaryDecoderProvider } from '../binaryDecoder';

jest.mock('../../../shared/workspaceFileDiscovery', () => ({
  ...jest.requireActual('../../../shared/workspaceFileDiscovery'),
  discoverWorkspaceFiles: jest.fn(),
}));

const mockedVscode = vscode as jest.Mocked<typeof vscode>;
const mockedDiscoverWorkspaceFiles = discoverWorkspaceFiles as jest.MockedFunction<typeof discoverWorkspaceFiles>;
const normalizeTestPath = (filePath: string): string => filePath.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '');

describe('BinaryDecoderProvider schema discovery', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (mockedVscode.workspace as unknown as { workspaceFolders: vscode.WorkspaceFolder[] }).workspaceFolders = [
      {
        uri: vscode.Uri.file('/workspace'),
        name: 'workspace',
        index: 0,
      },
    ];
    (mockedVscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
      get: jest.fn((key: string, defaultValue: unknown) => {
        if (key === 'protoSrcsDir') {
          return 'protos';
        }
        if (key === 'workspace.ignorePatterns') {
          return ['generated'];
        }
        return defaultValue;
      }),
    });
    mockedDiscoverWorkspaceFiles.mockResolvedValue(['/workspace/protos/example.proto']);
    (mockedVscode.workspace.fs.readFile as jest.Mock).mockResolvedValue(
      Buffer.from('package example; message Request {}')
    );
  });

  it('uses scoped, ignore-aware discovery instead of VS Code findFiles', async () => {
    const provider = new BinaryDecoderProvider(
      {} as vscode.ExtensionContext,
      {
        appendLine: jest.fn(),
      } as unknown as vscode.OutputChannel
    );

    const types = await (
      provider as unknown as { getMessageTypes(): Promise<Array<{ name: string }>> }
    ).getMessageTypes();

    const [scanRoot, discoveryOptions] = mockedDiscoverWorkspaceFiles.mock.calls[0]!;
    expect(normalizeTestPath(scanRoot)).toBe('/workspace/protos');
    expect(discoveryOptions).toEqual({
      rootDir: '/workspace',
      ignorePatterns: ['generated'],
      fileExtensions: ['.proto'],
    });
    expect(mockedVscode.workspace.findFiles).not.toHaveBeenCalled();
    expect(types.map(type => type.name)).toEqual(['example.Request']);
  });

  it('indexes nested message names and ignores commented declarations', async () => {
    (mockedVscode.workspace.fs.readFile as jest.Mock).mockResolvedValue(
      Buffer.from(`
      syntax = "proto3";
      // package wrong; message Ghost {}
      package actual;
      message Outer { message Inner { message Leaf {} } }
      /* message Ignored {} */
    `)
    );
    const provider = new BinaryDecoderProvider(
      {} as vscode.ExtensionContext,
      { appendLine: jest.fn() } as unknown as vscode.OutputChannel
    );
    const types = await (
      provider as unknown as { getMessageTypes(): Promise<Array<{ name: string }>> }
    ).getMessageTypes();
    expect(types.map(type => type.name)).toEqual(['actual.Outer', 'actual.Outer.Inner', 'actual.Outer.Inner.Leaf']);
  });

  it('uses the workspace root and basename substitutions for discovery and ignored paths', async () => {
    (mockedVscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
      get: (name: string) =>
        name === 'protoSrcsDir' ? '${workspaceRoot}/api' : ['${workspaceFolderBasename}/generated'],
    });
    const provider = new BinaryDecoderProvider(
      {} as vscode.ExtensionContext,
      { appendLine: jest.fn() } as unknown as vscode.OutputChannel
    );
    await provider['getMessageTypes']();
    const [directory, options] = mockedDiscoverWorkspaceFiles.mock.calls[0]!;
    expect(normalizeTestPath(directory)).toBe('/workspace/api');
    expect(options?.ignorePatterns).toEqual(['workspace/generated']);
  });

  it('avoids guessing a schema when more than one type matches the binary filename', () => {
    const provider = new BinaryDecoderProvider(
      {} as vscode.ExtensionContext,
      { appendLine: jest.fn() } as unknown as vscode.OutputChannel
    );
    const binary = vscode.Uri.file('/files/order_request.pb');
    expect(provider['autoDetectMessageType'](binary, ['pkg.Order', 'pkg.Order_Request'])).toBe('pkg.Order_Request');
    expect(provider['autoDetectMessageType'](binary, ['v1.OrderRequest', 'v2.OrderRequest'])).toBeUndefined();
    expect(provider['autoDetectMessageType'](binary, ['v1.Order', 'v2.Request'])).toBeUndefined();
  });

  it('uses the raw fallback already returned by a failed named decode', async () => {
    const provider = new BinaryDecoderProvider(
      {} as vscode.ExtensionContext,
      { appendLine: jest.fn() } as unknown as vscode.OutputChannel
    );
    const fallback = { rawDecode: '1: 7', hexDump: '', isNamed: false, error: 'schema mismatch' };
    const decode = jest.fn().mockResolvedValue(fallback);
    provider['decodeBinary'] = decode;
    const result = await provider['decodeBinaryWithAutoDetect'](vscode.Uri.file('/data/request.pb'), [
      'example.Request',
    ]);
    expect(decode).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ...fallback, suggestedTypes: ['example.Request'] });
  });

  it('keeps the latest user decode when earlier requests or initial detection finish late', async () => {
    (mockedVscode.workspace.getConfiguration as jest.Mock).mockReturnValue({ get: () => true });
    const provider = new BinaryDecoderProvider(
      { extensionUri: vscode.Uri.file('/extension') } as vscode.ExtensionContext,
      { appendLine: jest.fn() } as unknown as vscode.OutputChannel
    );
    const panel = vscode.window.createWebviewPanel('inspector', 'Inspector', vscode.ViewColumn.One);
    const document = { uri: vscode.Uri.file('/workspace/request.pb'), dispose: jest.fn() };
    const result = { rawDecode: 'id: 42', hexDump: '', isNamed: true, decodedAs: 'example.Chosen' };
    let finishInitial!: (result: unknown) => void;
    let finishEarlier!: (result: unknown) => void;
    provider['decodeBinary'] = jest
      .fn()
      .mockReturnValueOnce(new Promise(resolve => (finishInitial = resolve)))
      .mockReturnValueOnce(new Promise(resolve => (finishEarlier = resolve)))
      .mockResolvedValueOnce(result);
    const opening = provider.resolveCustomEditor(document, panel, {} as vscode.CancellationToken);
    await new Promise(resolve => setImmediate(resolve));
    const handler = (panel.webview.onDidReceiveMessage as jest.Mock).mock.calls[0][0];
    const earlier = handler({ command: 'decode', messageType: 'example.Earlier' });
    await handler({ command: 'decode', messageType: 'example.Chosen' });
    const initialHtml = panel.webview.html;
    finishEarlier({ ...result, decodedAs: 'example.Earlier' });
    finishInitial({ ...result, decodedAs: 'example.Request' });
    await Promise.all([earlier, opening]);
    expect(panel.webview.postMessage).toHaveBeenCalledTimes(1);
    expect(panel.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'updateContent', data: result })
    );
    expect(panel.webview.html).toBe(initialHtml);
  });
});
