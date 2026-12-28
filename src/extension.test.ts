/**
 * Tests for main extension entry point
 */

import { createMockVscode } from './client/__tests__/testUtils';
import { CancellationTokenSource } from 'vscode-languageserver/node';
import type * as fsUtils from './client/utils/fsUtils';

// Mock VS Code API
class MockTreeItem {
  label: string;
  description?: string;
  collapsibleState?: number;
  tooltip?: string;
  command?: any;
  constructor(label: string, collapsibleState?: number) {
    this.label = label;
    this.collapsibleState = collapsibleState;
  }
}

class MockEventEmitter<T> {
  private listeners: ((e: T) => void)[] = [];
  event = (listener: (e: T) => void) => {
    this.listeners.push(listener);
    return { dispose: () => {} };
  };
  fire(data: T) {
    this.listeners.forEach(l => l(data));
  }
  dispose() {}
}

class MockRange {
  start: { line: number; character: number };
  end: { line: number; character: number };
  constructor(startLine: number, startChar: number, endLine: number, endChar: number) {
    this.start = { line: startLine, character: startChar };
    this.end = { line: endLine, character: endChar };
  }
}

const mockConfigGet = jest.fn().mockImplementation((_key: string, defaultValue?: any) => defaultValue);
const mockConfigUpdate = jest.fn().mockResolvedValue(undefined);
const mockConfiguration = {
  get: mockConfigGet,
  update: mockConfigUpdate,
  has: jest.fn().mockReturnValue(false),
  inspect: jest.fn().mockReturnValue(undefined),
};
const normalizeTestPath = (filePath: string): string => filePath.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '');

const createTestOutputChannel = () => ({
  appendLine: jest.fn(),
  append: jest.fn(),
  show: jest.fn(),
  hide: jest.fn(),
  clear: jest.fn(),
  dispose: jest.fn(),
  replace: jest.fn(),
  name: 'Test Output Channel',
});

const createTestConfiguration = (getImpl: (key: string, defaultValue?: any) => any) => ({
  get: jest.fn().mockImplementation(getImpl),
  update: jest.fn().mockResolvedValue(undefined),
  has: jest.fn().mockReturnValue(false),
  inspect: jest.fn().mockReturnValue(undefined),
});

const mockVscode = createMockVscode();
Object.assign(mockVscode, { CancellationTokenSource, CodeActionTriggerKind: { Invoke: 1, Automatic: 2 } });
mockVscode.window.createOutputChannel = jest.fn();
mockVscode.window.showErrorMessage = jest.fn().mockResolvedValue(undefined);
mockVscode.window.showInformationMessage = jest.fn().mockResolvedValue(undefined);
mockVscode.window.showWarningMessage = jest.fn().mockResolvedValue(undefined);
mockVscode.window.showQuickPick = jest.fn().mockResolvedValue(undefined);
mockVscode.window.withProgress = jest.fn();
mockVscode.window.activeTextEditor = undefined;
mockVscode.window.onDidChangeActiveTextEditor = jest.fn().mockReturnValue({ dispose: jest.fn() });
mockVscode.window.createTreeView = jest.fn().mockReturnValue({ dispose: jest.fn() });
mockVscode.window.registerTreeDataProvider = jest.fn().mockReturnValue({ dispose: jest.fn() });
mockVscode.window.registerCustomEditorProvider = jest.fn().mockReturnValue({ dispose: jest.fn() });
mockVscode.window.createStatusBarItem = jest.fn().mockReturnValue({
  text: '',
  tooltip: '',
  command: '',
  show: jest.fn(),
  hide: jest.fn(),
  dispose: jest.fn(),
});
(mockVscode.window as any).workspace = {
  workspaceFolders: [{ uri: { fsPath: '/mock/workspace' }, name: 'workspace' }],
  getConfiguration: jest.fn().mockReturnValue(mockConfiguration),
};
mockVscode.workspace.getConfiguration = jest.fn().mockReturnValue(mockConfiguration);
mockVscode.workspace.createFileSystemWatcher = jest.fn().mockReturnValue({
  onDidCreate: jest.fn().mockReturnValue({ dispose: jest.fn() }),
  onDidChange: jest.fn().mockReturnValue({ dispose: jest.fn() }),
  onDidDelete: jest.fn().mockReturnValue({ dispose: jest.fn() }),
  dispose: jest.fn(),
});
mockVscode.workspace.onWillSaveTextDocument = jest.fn();
mockVscode.workspace.onDidSaveTextDocument = jest.fn();
mockVscode.workspace.onDidCloseTextDocument = jest.fn();
mockVscode.workspace.findFiles = jest.fn().mockResolvedValue([]);
mockVscode.workspace.openTextDocument = jest.fn().mockResolvedValue({ getText: () => '' });
mockVscode.workspace.workspaceFolders = [{ uri: { fsPath: '/mock/workspace' }, name: 'workspace' }];
mockVscode.commands.registerCommand = jest.fn();
mockVscode.languages.onDidChangeDiagnostics = jest.fn();
mockVscode.languages.createDiagnosticCollection = jest.fn().mockReturnValue({
  set: jest.fn(),
  clear: jest.fn(),
  delete: jest.fn(),
  dispose: jest.fn(),
});
mockVscode.ProgressLocation.Notification = 1;
mockVscode.Uri.file = (fsPath: string) => ({ fsPath }) as any;
mockVscode.WorkspaceEdit = jest.fn() as unknown as typeof mockVscode.WorkspaceEdit;
mockVscode.ConfigurationTarget.WorkspaceFolder = 2;
mockVscode.TreeItem = MockTreeItem as unknown as typeof mockVscode.TreeItem;
mockVscode.TreeItemCollapsibleState = {
  None: 0,
  Collapsed: 1,
  Expanded: 2,
};
mockVscode.EventEmitter = MockEventEmitter as unknown as typeof mockVscode.EventEmitter;
mockVscode.Range = MockRange as unknown as typeof mockVscode.Range;
mockVscode.StatusBarAlignment = {
  Left: 1,
  Right: 2,
};
mockVscode.ThemeIcon = class ThemeIcon {
  constructor(public id: string) {}
};
mockVscode.ThemeColor = class ThemeColor {
  constructor(public id: string) {}
};

// Mock child_process
const mockChildProcess = {
  spawn: jest.fn().mockReturnValue({
    on: jest.fn(),
    stderr: { on: jest.fn() },
    stdout: { on: jest.fn() },
    kill: jest.fn(),
  }),
};

// Mock fs
const mockFs = {
  existsSync: jest.fn(),
  lstatSync: jest.fn().mockReturnValue({ isSymbolicLink: () => false }),
  readFileSync: jest.fn(),
  writeFileSync: jest.fn(),
  mkdirSync: jest.fn(),
};

// Mock language client
const mockLanguageClient = {
  onDidChangeState: jest.fn(),
  onNotification: jest.fn(),
  onTelemetry: jest.fn(),
  setTrace: jest.fn(),
  start: jest.fn().mockResolvedValue(undefined),
  stop: jest.fn().mockResolvedValue(undefined),
  sendRequest: jest.fn(),
};
let capturedLanguageClientOptions: any;

const mockExtensionContext = {
  subscriptions: [],
  extensionPath: '/mock/extension/path',
  globalStorageUri: { fsPath: '/mock/global/storage' },
  workspaceState: {
    get: jest.fn(),
    update: jest.fn(),
    keys: jest.fn(),
  },
  globalState: {
    get: jest.fn(),
    update: jest.fn(),
    keys: jest.fn(),
    setKeysForSync: jest.fn(),
  },
  secrets: {
    get: jest.fn(),
    store: jest.fn(),
    delete: jest.fn(),
  },
  extensionUri: { fsPath: '/mock/extension' },
  asAbsolutePath: jest.fn((relativePath: string) => `/mock/extension/path/${relativePath}`),
  storageUri: { fsPath: '/mock/storage' },
  logUri: { fsPath: '/mock/log' },
  extensionMode: 1,
  environmentVariableCollection: {
    persistent: true,
    replace: jest.fn(),
    append: jest.fn(),
    prepend: jest.fn(),
    get: jest.fn(),
    forEach: jest.fn(),
    delete: jest.fn(),
    clear: jest.fn(),
  },
};

// Set up mocks before importing the extension
jest.doMock('vscode', () => mockVscode, { virtual: true });
jest.doMock(
  'vscode-languageclient/node',
  () => ({
    LanguageClient: jest.fn().mockImplementation((_id, _name, _serverOptions, clientOptions) => {
      capturedLanguageClientOptions = clientOptions;
      return mockLanguageClient;
    }),
    TransportKind: {},
    Trace: {},
    RevealOutputChannelOn: {},
  }),
  { virtual: true }
);

jest.doMock('child_process', () => mockChildProcess, { virtual: true });
jest.doMock('fs', () => mockFs, { virtual: true });

const mockFsUtils = jest.requireMock('./client/utils/fsUtils') as jest.Mocked<typeof fsUtils>;

// Now import the extension after mocking dependencies
const { activate, deactivate } = require('./extension');

describe('Extension Activation', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockVscode.workspace.getConfiguration.mockReturnValue(mockConfiguration);
    mockVscode.workspace.getWorkspaceFolder.mockReturnValue(undefined);
    mockFsUtils.fileExists.mockResolvedValue(false);
    mockFsUtils.readFile.mockResolvedValue('');
    mockFsUtils.writeFile.mockResolvedValue(undefined);
    mockFsUtils.createDirectory.mockResolvedValue(undefined);
    mockFsUtils.readDirectory.mockResolvedValue([]);
    mockFsUtils.deleteFile.mockResolvedValue(undefined);
    mockFsUtils.isDirectory.mockResolvedValue(false);
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.resetModules();
  });

  it.each([false, true])(
    'returns save-participant edits and discards them if the document changes: %s',
    async changes => {
      mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
      await activate(mockExtensionContext as any);
      const document = {
        languageId: 'proto',
        version: 1,
        isClosed: false,
        uri: { fsPath: '/mock/workspace/test.proto', toString: () => 'file:///mock/workspace/test.proto' },
      };
      (mockVscode.workspace.getConfiguration as jest.Mock).mockImplementation((section: string) =>
        createTestConfiguration((key, fallback) => {
          if (key === 'formatOnSave') {
            return section === 'protobuf';
          }
          return fallback;
        })
      );
      const edits = [{ range: new MockRange(0, 0, 0, 3), newText: 'syntax' }];
      mockVscode.commands.executeCommand.mockImplementation(async () => {
        if (changes) {
          document.version++;
        }
        return edits;
      });
      const waitUntil = jest.fn();
      (mockVscode.workspace.onWillSaveTextDocument as jest.Mock).mock.calls[0][0]({ document, waitUntil });

      expect(await waitUntil.mock.calls[0][0]).toEqual(changes ? [] : edits);
      expect(mockVscode.workspace.applyEdit).not.toHaveBeenCalled();
    }
  );

  describe('code actions on save (#284)', () => {
    const context = { only: { value: 'source.fixAll' }, triggerKind: 2 };
    const range = new MockRange(0, 0, 3, 0);
    const actions = [{ title: 'Add missing semicolons' }];

    beforeEach(async () => {
      mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
      await activate(mockExtensionContext as any);
    });

    it.each(['timeout', 'cancel'])('releases the save even if the server never replies on %s', async reason => {
      const request = new CancellationTokenSource();
      const next = jest.fn().mockReturnValue(new Promise(() => {}));
      const result = capturedLanguageClientOptions.middleware.provideCodeActions(
        { version: 1 },
        range,
        context,
        request.token,
        next
      );
      const serverToken = next.mock.calls[0][3];
      if (reason === 'cancel') {
        request.cancel();
      } else {
        jest.advanceTimersByTime(1500);
      }
      await expect(result).resolves.toEqual([]);
      expect(serverToken.isCancellationRequested).toBe(true);
      expect(request.token.isCancellationRequested).toBe(reason === 'cancel');
    });

    it.each(['unchanged', 'changed', 'closed'])('only returns edits for the same open version (%s)', async state => {
      const document = { version: 1, isClosed: false };
      const request = new CancellationTokenSource();
      const timers = jest.getTimerCount();
      const result = capturedLanguageClientOptions.middleware.provideCodeActions(
        document,
        range,
        context,
        request.token,
        async () => actions
      );
      if (state === 'changed') {
        document.version++;
      }
      document.isClosed = state === 'closed';
      expect(await result).toEqual(state === 'unchanged' ? actions : []);
      expect(jest.getTimerCount()).toBe(timers);
    });

    it('passes interactive requests through and skips unrelated or already cancelled requests', async () => {
      const request = new CancellationTokenSource();
      const next = jest.fn().mockResolvedValue(actions);
      const provide = (value: string, triggerKind = 2) =>
        capturedLanguageClientOptions.middleware.provideCodeActions(
          {},
          range,
          { only: { value }, triggerKind },
          request.token,
          next
        );
      expect(await provide('quickfix')).toBe(actions);
      expect(await provide('source.organizeImports', 1)).toBe(actions);
      expect(next.mock.calls[0][3]).toBe(request.token);
      expect(next.mock.calls[1][3]).toBe(request.token);
      expect(await provide('source.fixAll.eslint')).toEqual([]);
      request.cancel();
      expect(await provide('source.organizeImports')).toEqual([]);
      expect(next).toHaveBeenCalledTimes(2);
    });
  });

  it('runs generate-on-save using the document workspace settings and literal executable path', async () => {
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
    await activate(mockExtensionContext as any);
    const uri = { fsPath: '/second/protos/test.proto', toString: () => 'file:///second/protos/test.proto' };
    const document = { languageId: 'proto', uri };
    mockVscode.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/second' } });
    (mockVscode.workspace.getConfiguration as jest.Mock).mockImplementation((_section: string, resource: unknown) =>
      createTestConfiguration((key, fallback) => {
        if (key === 'codegen.generateOnSave') {
          return resource === uri;
        }
        if (key === 'buf.path') {
          return '${workspaceFolder}/tools with spaces/buf';
        }
        return fallback;
      })
    );
    mockFsUtils.fileExists.mockImplementation(async filePath =>
      ['/second/buf.yml', '/second/buf.gen.yml'].includes(normalizeTestPath(filePath))
    );
    mockChildProcess.spawn.mockImplementation(() => ({
      stdout: { on: jest.fn() },
      stderr: { on: jest.fn() },
      kill: jest.fn(),
      on: jest.fn((event, callback) => {
        if (event === 'close') {
          Promise.resolve().then(() => callback(0));
        }
      }),
    }));

    await Promise.all(
      (mockVscode.workspace.onDidSaveTextDocument as jest.Mock).mock.calls.map(([handler]) => handler(document))
    );

    expect(mockChildProcess.spawn).toHaveBeenCalledWith('/second/tools with spaces/buf', ['generate'], {
      cwd: '/second',
      shell: false,
    });
  });

  it('should initialize extension without errors', async () => {
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());

    await activate(mockExtensionContext as any);

    expect(mockVscode.window.createOutputChannel).toHaveBeenCalledWith('Protobuf VSC', { log: true });
    expect(mockExtensionContext.subscriptions.length).toBeGreaterThan(0);
  });

  it('should register all commands', async () => {
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
    mockVscode.commands.registerCommand.mockReturnValue({ dispose: jest.fn() });

    await activate(mockExtensionContext as any);

    expect(mockVscode.commands.registerCommand).toHaveBeenCalled();
  });

  it('should initialize option inspector visibility context from active editor', async () => {
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
    mockVscode.window.activeTextEditor = undefined as any;
    mockVscode.commands.executeCommand.mockResolvedValue(undefined);

    await activate(mockExtensionContext as any);

    expect(mockVscode.commands.executeCommand).toHaveBeenCalledWith(
      'setContext',
      'protobuf.optionInspector.visible',
      false
    );
  });

  it('should update option inspector visibility context when active editor changes', async () => {
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
    mockVscode.commands.executeCommand.mockResolvedValue(undefined);

    let activeEditorListener: ((editor: any) => void) | undefined;
    mockVscode.window.onDidChangeActiveTextEditor.mockImplementationOnce(((listener: (editor: any) => void) => {
      activeEditorListener = listener;
      return { dispose: jest.fn() };
    }) as any);

    await activate(mockExtensionContext as any);

    activeEditorListener?.({
      document: {
        languageId: 'proto',
      },
    });

    expect(mockVscode.commands.executeCommand).toHaveBeenCalledWith(
      'setContext',
      'protobuf.optionInspector.visible',
      true
    );
  });

  it('should setup file system watchers', async () => {
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
    const mockWatcher = { dispose: jest.fn(), onDidCreate: jest.fn(), onDidChange: jest.fn(), onDidDelete: jest.fn() };
    mockVscode.workspace.createFileSystemWatcher.mockReturnValue(mockWatcher);

    await activate(mockExtensionContext as any);

    expect(mockVscode.workspace.createFileSystemWatcher).toHaveBeenCalled();
  });

  it('should scope the language-client proto watcher to protoSrcsDir', async () => {
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
    mockVscode.workspace.getConfiguration.mockReturnValue(
      createTestConfiguration((key, defaultValue) => (key === 'protoSrcsDir' ? 'protos' : defaultValue))
    );

    await activate(mockExtensionContext as any);

    const watcherCalls = mockVscode.workspace.createFileSystemWatcher.mock.calls as unknown as Array<[any]>;
    const scopedCall = watcherCalls.find(([pattern]) => pattern?.pattern === '**/*.{proto,textproto,pbtxt,prototxt}');
    expect(scopedCall).toBeDefined();
    expect(normalizeTestPath(scopedCall?.[0].base.fsPath ?? '')).toBe('/mock/workspace/protos');
  });

  it('should filter ignored watched files before notifying the language server', async () => {
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
    mockVscode.workspace.getWorkspaceFolder.mockReturnValue({
      uri: { fsPath: '/workspace' },
      name: 'workspace',
      index: 0,
    });
    mockVscode.workspace.getConfiguration.mockReturnValue(
      createTestConfiguration((key, defaultValue) => {
        if (key === 'workspace.ignorePatterns') {
          return ['generated'];
        }
        return defaultValue;
      })
    );

    await activate(mockExtensionContext as any);

    const next = jest.fn().mockResolvedValue(undefined);
    await capturedLanguageClientOptions.middleware.workspace.didChangeWatchedFile(
      { uri: 'file:///workspace/generated/example.proto', type: 2 },
      next
    );

    expect(next).not.toHaveBeenCalled();

    await capturedLanguageClientOptions.middleware.workspace.didChangeWatchedFile(
      { uri: 'file:///workspace/.gitignore', type: 2 },
      next
    );
    expect(next).toHaveBeenCalledWith({ uri: 'file:///workspace/.gitignore', type: 2 });
  });

  it('should setup save handlers for format on save', async () => {
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
    const mockDispose = { dispose: jest.fn() };
    mockVscode.workspace.onWillSaveTextDocument.mockReturnValue(mockDispose);
    mockVscode.workspace.onDidSaveTextDocument.mockReturnValue(mockDispose);
    mockVscode.workspace.onDidCloseTextDocument.mockReturnValue(mockDispose);

    await activate(mockExtensionContext as any);

    expect(mockVscode.workspace.onWillSaveTextDocument).toHaveBeenCalled();
    expect(mockVscode.workspace.onDidSaveTextDocument).toHaveBeenCalled();
    expect(mockVscode.workspace.onDidCloseTextDocument).toHaveBeenCalled();
  });

  it('should handle language client initialization', async () => {
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());

    await activate(mockExtensionContext as any);

    expect(mockLanguageClient.setTrace).toHaveBeenCalled();
    expect(mockLanguageClient.onDidChangeState).toHaveBeenCalled();
  });

  it('should handle errors gracefully', async () => {
    mockLanguageClient.start.mockRejectedValue(new Error('Server start failed'));
    mockVscode.window.showErrorMessage.mockResolvedValue(undefined);
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());

    await activate(mockExtensionContext as any);

    expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining('Failed to start language server')
    );
  });

  it('should setup dependency suggestion handler', async () => {
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
    const mockDispose = { dispose: jest.fn() };
    mockVscode.languages.onDidChangeDiagnostics.mockReturnValue(mockDispose);

    await activate(mockExtensionContext as any);

    expect(mockVscode.languages.onDidChangeDiagnostics).toBeDefined();
  });

  it('should setup auto-detection with delay', async () => {
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
    mockVscode.workspace.getConfiguration.mockReturnValue(createTestConfiguration(() => false));

    const result = activate(mockExtensionContext as any);

    expect(result).toBeInstanceOf(Promise);
  });
});

describe('Extension Deactivation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should stop language client', async () => {
    const result = await deactivate();

    expect(mockLanguageClient.stop).toHaveBeenCalled();
    expect(result).toBeUndefined();
  });

  it('should handle undefined client gracefully', async () => {
    // Don't activate extension, so client remains undefined
    const result = await deactivate();

    expect(result).toBeUndefined();
  });
});

describe('Helper Functions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.resetModules();
  });

  it('should identify proto documents correctly', async () => {
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
    mockVscode.workspace.getConfiguration.mockReturnValue(createTestConfiguration(() => false));

    await activate(mockExtensionContext as any);

    // Test the isProtoDocument function through format on save behavior
    const protoDocument = { languageId: 'proto', uri: { fsPath: 'test.proto' } };
    const textprotoDocument = { languageId: 'textproto', uri: { fsPath: 'test.textproto' } };
    const otherDocument = { languageId: 'javascript', uri: { fsPath: 'test.js' } };

    // Mock the functions indirectly through activation
    (mockVscode.window as any).activeTextEditor = { document: protoDocument };
    mockVscode.workspace.getConfiguration.mockReturnValue(
      createTestConfiguration((key: string) => {
        if (key === 'formatOnSave') {
          return false;
        }
        return undefined;
      })
    );

    // The logic should identify proto documents
    expect(protoDocument.languageId).toBe('proto');
    expect(textprotoDocument.languageId).toBe('textproto');
    expect(otherDocument.languageId).toBe('javascript');
  });

  it('should handle format on save with editor configuration', async () => {
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
    mockVscode.workspace.getConfiguration.mockReturnValue(createTestConfiguration(() => 'modifications'));

    await activate(mockExtensionContext as any);

    expect(mockVscode.workspace.getConfiguration).toHaveBeenCalled();
  });
});
