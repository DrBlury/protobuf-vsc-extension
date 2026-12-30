import * as vscode from 'vscode';
import { discoverWorkspaceFiles } from '../../../shared/workspaceFileDiscovery';
import { ProtobufSidebarProvider } from '../protobufSidebarProvider';

jest.mock('../../../shared/workspaceFileDiscovery', () => ({
  ...jest.requireActual('../../../shared/workspaceFileDiscovery'),
  discoverWorkspaceFiles: jest.fn(),
}));

const mockedDiscoverWorkspaceFiles = discoverWorkspaceFiles as jest.MockedFunction<typeof discoverWorkspaceFiles>;
const mockedVscode = vscode as jest.Mocked<typeof vscode>;

describe('ProtobufSidebarProvider workspace scans', () => {
  let extensionContext: { subscriptions: vscode.Disposable[] };
  let createHandlers: Array<(uri: vscode.Uri) => void>;
  let changeHandlers: Array<(uri: vscode.Uri) => void>;
  let deleteHandlers: Array<(uri: vscode.Uri) => void>;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    extensionContext = { subscriptions: [] };
    createHandlers = [];
    changeHandlers = [];
    deleteHandlers = [];

    (mockedVscode.workspace as unknown as { workspaceFolders: vscode.WorkspaceFolder[] }).workspaceFolders = [
      {
        uri: vscode.Uri.file('/workspace'),
        name: 'workspace',
        index: 0,
      },
    ];
    (mockedVscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
      get: jest.fn((_key: string, defaultValue: unknown) => defaultValue),
    });
    (mockedVscode.workspace.createFileSystemWatcher as jest.Mock).mockImplementation(() => ({
      onDidCreate: jest.fn((handler: (uri: vscode.Uri) => void) => {
        createHandlers.push(handler);
        return { dispose: jest.fn() };
      }),
      onDidChange: jest.fn((handler: (uri: vscode.Uri) => void) => {
        changeHandlers.push(handler);
        return { dispose: jest.fn() };
      }),
      onDidDelete: jest.fn((handler: (uri: vscode.Uri) => void) => {
        deleteHandlers.push(handler);
        return { dispose: jest.fn() };
      }),
      dispose: jest.fn(),
    }));
    (mockedVscode.workspace.openTextDocument as jest.Mock).mockResolvedValue({
      getText: () => 'service Example {}',
    });
    mockedDiscoverWorkspaceFiles.mockImplementation(async (_root, options) => {
      return options?.fileExtensions?.length === 0 ? [] : ['/workspace/example.proto'];
    });
  });

  afterEach(() => {
    for (const disposable of extensionContext.subscriptions) {
      disposable.dispose();
    }
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('uses ignore-aware discovery instead of VS Code findFiles', async () => {
    const provider = new ProtobufSidebarProvider(extensionContext as vscode.ExtensionContext, false);

    await jest.advanceTimersByTimeAsync(0);

    expect(mockedDiscoverWorkspaceFiles).toHaveBeenCalledTimes(1);
    expect(mockedVscode.workspace.findFiles).not.toHaveBeenCalled();
    const workspaceSection = provider.getChildren().find(item => 'sectionId' in item && item.sectionId === 'workspace');
    expect(workspaceSection?.description).toBe('1 file');
  });

  it('does not open user documents for workspace counts, including projects with over 50 files', async () => {
    const paths = Array.from({ length: 80 }, (_, i) => '/workspace/p' + i + '.proto');
    mockedDiscoverWorkspaceFiles.mockResolvedValue([...paths, paths[0]!, '/workspace/buf.yml']);
    const provider = new ProtobufSidebarProvider(extensionContext as vscode.ExtensionContext, false);
    await jest.advanceTimersByTimeAsync(0);
    expect(mockedVscode.workspace.openTextDocument).not.toHaveBeenCalled();
    provider.setServiceCounts([
      [vscode.Uri.file(paths[79]!).toString(), 3],
      ['file:///other/vendor.proto', 12],
    ]);
    const section = provider.getChildren().find(item => 'sectionId' in item && item.sectionId === 'workspace');
    expect(section?.description).toBe('80 files');
    expect(provider.getChildren(section).map(item => item.label)).toEqual([
      '80 Proto Files',
      '3 gRPC Services',
      'Buf Project',
    ]);
    provider.setServiceCounts([]);
    expect(provider.getChildren(section).map(item => item.label)).not.toContain('3 gRPC Services');
  });

  it('uses the same workspace variables as the language server when filtering sidebar files', async () => {
    const settings: Record<string, string | string[]> = {
      protoSrcsDir: '${workspaceRoot}/proto',
      'workspace.ignorePatterns': ['${workspaceRoot}/generated'],
    };
    (mockedVscode.workspace.getConfiguration as jest.Mock).mockReturnValue({ get: (key: string) => settings[key] });
    new ProtobufSidebarProvider(extensionContext as vscode.ExtensionContext, false);
    await jest.advanceTimersByTimeAsync(0);
    const [root, options] = mockedDiscoverWorkspaceFiles.mock.calls[0]!;
    expect(root.replace(/\\/g, '/')).toMatch(/\/workspace\/proto$/);
    expect(options?.ignorePatterns).toEqual(['/workspace/generated']);
    expect(mockedDiscoverWorkspaceFiles.mock.calls[1]?.[1]?.fileNames).toContain('buf.yml');
  });

  it('debounces watcher bursts into one scan', async () => {
    new ProtobufSidebarProvider(extensionContext as vscode.ExtensionContext, false);
    await jest.advanceTimersByTimeAsync(0);
    mockedDiscoverWorkspaceFiles.mockClear();

    for (const handler of [...createHandlers, ...changeHandlers, ...deleteHandlers]) {
      handler(vscode.Uri.file('/workspace/example.proto'));
    }

    await jest.advanceTimersByTimeAsync(299);
    expect(mockedDiscoverWorkspaceFiles).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    expect(mockedDiscoverWorkspaceFiles).toHaveBeenCalledTimes(1);
  });

  it('does not schedule scans for ignored watcher events', async () => {
    const folder = mockedVscode.workspace.workspaceFolders?.[0];
    (mockedVscode.workspace.getWorkspaceFolder as jest.Mock).mockReturnValue(folder);
    (mockedVscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
      get: jest.fn((key: string, defaultValue: unknown) => {
        if (key === 'workspace.ignorePatterns') {
          return ['generated'];
        }
        return defaultValue;
      }),
    });
    new ProtobufSidebarProvider(extensionContext as vscode.ExtensionContext, false);
    await jest.advanceTimersByTimeAsync(0);
    mockedDiscoverWorkspaceFiles.mockClear();

    createHandlers[0]?.(vscode.Uri.file('/workspace/generated/example.proto'));
    await jest.advanceTimersByTimeAsync(300);

    expect(mockedDiscoverWorkspaceFiles).not.toHaveBeenCalled();
  });
});
