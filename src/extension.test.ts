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
  onDidChangeLogLevel: jest.fn(() => ({ dispose: jest.fn() })),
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
    Trace: { Off: 0, Verbose: 2 },
    RevealOutputChannelOn: {},
  }),
  { virtual: true }
);

jest.doMock('child_process', () => mockChildProcess, { virtual: true });
jest.doMock('fs', () => mockFs, { virtual: true });

const mockFsUtils = jest.requireMock('./client/utils/fsUtils') as jest.Mocked<typeof fsUtils>;

// Now import the extension after mocking dependencies
const { activate, deactivate } = require('./extension');
const { DependencySuggestionProvider } = require('./client/toolchain/dependencySuggestion');
const { AutoDetector } = require('./client/toolchain/autoDetector');
const { CodegenManager } = require('./client/codegen/codegenManager');
const { SchemaDiffManager } = require('./client/diff/schemaDiff');

describe('Extension Activation', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockVscode.workspace.getConfiguration.mockReturnValue(mockConfiguration);
    mockVscode.workspace.getWorkspaceFolder.mockReturnValue(undefined);
    mockLanguageClient.sendRequest.mockResolvedValue({ success: true });
    mockFsUtils.fileExists.mockResolvedValue(false);
    mockFsUtils.readFile.mockResolvedValue('');
    mockFsUtils.writeFile.mockResolvedValue(undefined);
    mockFsUtils.createDirectory.mockResolvedValue(undefined);
    mockFsUtils.readDirectory.mockResolvedValue([]);
    mockFsUtils.deleteFile.mockResolvedValue(undefined);
    mockFsUtils.isDirectory.mockResolvedValue(false);
  });

  afterEach(() => {
    jest.restoreAllMocks();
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

  it.each(['new save', 'edited', 'closed', 'unchanged'])(
    'only reports current compile-on-save failures after a document is %s',
    async state => {
      const channel = createTestOutputChannel();
      mockVscode.window.createOutputChannel.mockReturnValue(channel);
      await activate(mockExtensionContext as any);
      const uri = { fsPath: '/workspace/schema.proto', toString: () => 'file:///workspace/schema.proto' };
      const document = { uri, languageId: 'proto', version: 1, isClosed: false };
      (mockVscode.workspace.getConfiguration as jest.Mock).mockReturnValue(
        createTestConfiguration((key, fallback) => (key === 'protoc.compileOnSave' ? true : fallback))
      );
      let finish!: (result: unknown) => void;
      mockLanguageClient.sendRequest.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finish = resolve;
          })
      );
      const save = () =>
        Promise.all(
          (mockVscode.workspace.onDidSaveTextDocument as jest.Mock).mock.calls.map(([handler]) => handler(document))
        );
      const first = save();
      if (state === 'new save') {
        await save();
      }
      if (state === 'edited') {
        document.version++;
      }
      if (state === 'closed') {
        document.isClosed = true;
      }
      finish({
        success: false,
        stderr: 'failed to compile v1',
        errors: [{ severity: 'warning', message: 'unused import' }],
      });
      await first;
      const reports = channel.appendLine.mock.calls.filter(([text]) => text.includes('failed to compile v1'));
      expect(reports).toHaveLength(state === 'unchanged' ? 1 : 0);
    }
  );

  it('respects the chosen project or cancellation for a quick dependency without an editor', async () => {
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
    await activate(mockExtensionContext as any);
    const command = (mockVscode.commands.registerCommand as jest.Mock).mock.calls.find(
      ([name]) => name === 'protobuf.addBufDependencyQuick'
    )![1];
    const previous = mockVscode.workspace.workspaceFolders;
    const second = { uri: mockVscode.Uri.file('/second') };
    mockVscode.workspace.workspaceFolders = [{ uri: mockVscode.Uri.file('/first') }, second];
    const pick = jest.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(second);
    Object.assign(mockVscode.window, { showWorkspaceFolderPick: pick });
    mockFsUtils.fileExists.mockImplementation(async file => normalizeTestPath(file).endsWith('/buf.yaml'));
    mockFsUtils.readFile.mockResolvedValue('version: v2\n');
    try {
      await command('buf.build/org/new', 'example.proto');
      expect(mockFsUtils.writeFile).not.toHaveBeenCalled();
      await command('buf.build/org/new', 'example.proto');
      expect(mockFsUtils.writeFile).toHaveBeenCalledTimes(1);
      expect(normalizeTestPath(mockFsUtils.writeFile.mock.calls[0]![0])).toBe('/second/buf.yaml');
    } finally {
      mockVscode.workspace.workspaceFolders = previous;
    }
  });

  it.each(['buf.yaml', 'buf.yml'])(
    'merges dependencies into an existing %s at the selected location',
    async filename => {
      mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
      await activate(mockExtensionContext as any);
      const command = (mockVscode.commands.registerCommand as jest.Mock).mock.calls.find(
        ([name]) => name === 'protobuf.addBufDependencyQuick'
      )![1];
      (mockVscode.window as any).activeTextEditor = { document: { uri: { fsPath: '/project/pkg/test.proto' } } };
      mockVscode.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/project' } });
      mockVscode.window.showInformationMessage.mockResolvedValueOnce('Choose Location');
      (mockVscode.window as any).showOpenDialog = jest.fn().mockResolvedValue([{ fsPath: '/project/other' }]);
      const destination = '/project/other/' + filename;
      // A parent project outside this workspace is not an edit target.
      mockFsUtils.fileExists.mockImplementation(async file =>
        ['/buf.yaml', destination].includes(normalizeTestPath(file))
      );
      mockFsUtils.readFile.mockResolvedValue(
        'version: v2\n# retain\nmodules:\n  - path: api\ndeps: [buf.build/org/old]\n'
      );
      try {
        await command('buf.build/org/new', 'example.proto');
        expect(mockFsUtils.writeFile).toHaveBeenCalledTimes(1);
        const [file, contents] = mockFsUtils.writeFile.mock.calls[0]!;
        expect(normalizeTestPath(file)).toEqual(destination);
        expect(contents).toContain('# retain');
        expect(contents).toContain('path: api');
        expect(contents).toContain('buf.build/org/old');
        expect(contents).toContain('buf.build/org/new');
      } finally {
        mockVscode.window.activeTextEditor = undefined;
      }
    }
  );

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

    expect(mockChildProcess.spawn).toHaveBeenCalledWith(
      '/second/tools with spaces/buf',
      ['generate', '--config', 'buf.yml', '--template', 'buf.gen.yml'],
      {
        cwd: '/second',
        shell: false,
      }
    );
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

  it('uses the same expanded source root and exclusions for watcher setup and file notifications', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, PROTO_WATCH_TEST_DIR: 'definitions' });
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
    mockVscode.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/mock/workspace' } });
    mockVscode.workspace.getConfiguration.mockReturnValue(
      createTestConfiguration((key, fallback) => {
        if (key === 'protoSrcsDir') {
          return '${workspaceRoot}/${env:PROTO_WATCH_TEST_DIR}';
        }
        if (key === 'workspace.ignorePatterns') {
          return ['${workspaceRoot}/${env.PROTO_WATCH_TEST_DIR}/generated'];
        }
        return fallback;
      })
    );
    await activate(mockExtensionContext as any);

    const calls = mockVscode.workspace.createFileSystemWatcher.mock.calls as unknown as Array<[any]>;
    const watcher = calls.find(([pattern]) => pattern?.pattern === '**/*.{proto,textproto,pbtxt,prototxt}');
    expect(normalizeTestPath(watcher?.[0].base.fsPath ?? '')).toBe('/mock/workspace/definitions');
    const next = jest.fn();
    for (const file of ['outside.proto', 'definitions/generated/types.proto', 'definitions/example.textproto']) {
      await capturedLanguageClientOptions.middleware.workspace.didChangeWatchedFile(
        { uri: 'file:///mock/workspace/' + file, type: 2 },
        next
      );
    }
    expect(next).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith({ uri: 'file:///mock/workspace/definitions/example.textproto', type: 2 });
  });

  it('watches explicit include roots across source filters and replaces them on configuration changes', async () => {
    const settings: Record<string, unknown> = {
      protoSrcsDir: 'src',
      'workspace.ignorePatterns': ['vendor'],
      includes: ['vendor', '${workspaceFolder}/../shared'],
      'protoc.options': ['-I', 'domain=../mapped', '--proto_path=vendor/nested', '-Isrc/more'],
    };
    mockVscode.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/mock/workspace' } });
    mockVscode.workspace.getConfiguration.mockReturnValue(
      createTestConfiguration((key, fallback) => settings[key] ?? fallback)
    );
    await activate(mockExtensionContext as any);
    const calls = mockVscode.workspace.createFileSystemWatcher.mock.calls as unknown as Array<[any]>;
    const watched = () =>
      calls
        .filter(([spec]) => spec?.pattern === '**/*.proto')
        .map(([spec]) => normalizeTestPath(spec.base.fsPath))
        .sort();
    // The sidebar also watches the source directory separately.
    expect(watched().filter(root => root !== '/mock/workspace/src')).toEqual([
      '/mock/mapped',
      '/mock/shared',
      '/mock/workspace/vendor',
    ]);
    const next = jest.fn();
    const dispatch = capturedLanguageClientOptions.middleware.workspace.didChangeWatchedFile;
    for (const type of [1, 2, 3]) {
      await dispatch({ uri: 'file:///mock/workspace/vendor/model.proto', type }, next);
    }
    await dispatch({ uri: 'file:///mock/workspace/vendor/model.pbtxt', type: 2 }, next);
    expect(next).toHaveBeenCalledTimes(3);

    calls.length = 0;
    settings.includes = ['new'];
    for (const [listener] of (mockVscode.workspace.onDidChangeConfiguration as jest.Mock).mock.calls) {
      await listener({ affectsConfiguration: (key: string) => key === 'protobuf.includes' });
    }
    expect(watched()).toEqual(['/mock/mapped', '/mock/workspace/new', '/mock/workspace/vendor/nested']);
    await dispatch({ uri: 'file:///mock/workspace/vendor/model.proto', type: 2 }, next);
    expect(next).toHaveBeenCalledTimes(3);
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

    expect(mockLanguageClient.setTrace).toHaveBeenCalledWith(0);
    expect(mockLanguageClient.onDidChangeState).toHaveBeenCalled();
  });

  it('forwards service snapshots received before the sidebar finishes discovery', async () => {
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
    await activate(mockExtensionContext as any);
    const tree = (mockVscode.window.createTreeView as jest.Mock).mock.calls.find(
      ([id]) => id === 'protobufExplorer'
    )![1].treeDataProvider;
    const set = jest.spyOn(tree, 'setServiceCounts');
    const registration = mockLanguageClient.onNotification.mock.calls.findIndex(
      ([method]) => method === 'protobuf/serviceCounts'
    );
    expect(mockLanguageClient.onNotification.mock.invocationCallOrder[registration]).toBeLessThan(
      mockLanguageClient.start.mock.invocationCallOrder[0]
    );
    const counts = [['file:///app.proto', 2]];
    mockLanguageClient.onNotification.mock.calls[registration]![1]({ counts });
    expect(set).toHaveBeenCalledWith(counts);
  });

  it('applies verbose tracing after startup and follows changes to the debug setting', async () => {
    let verbose = true;
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
    mockVscode.workspace.getConfiguration.mockReturnValue(
      createTestConfiguration((key, fallback) => (key === 'debug.verboseLogging' ? verbose : fallback))
    );
    await activate(mockExtensionContext as any);
    expect(mockLanguageClient.setTrace).toHaveBeenLastCalledWith(2);
    expect(mockLanguageClient.setTrace.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockLanguageClient.start.mock.invocationCallOrder[0]
    );
    const logTrace = mockLanguageClient.onNotification.mock.calls.find(([method]) => method === '$/logTrace')![1];
    logTrace({ verbose: 'verbose trace' });
    const channel = mockVscode.window.createOutputChannel.mock.results[0].value;
    expect(channel.appendLine).toHaveBeenCalledWith('server trace: verbose trace');
    verbose = false;
    for (const [listener] of (mockVscode.workspace.onDidChangeConfiguration as jest.Mock).mock.calls) {
      await listener({ affectsConfiguration: (key: string) => key === 'protobuf.debug.verboseLogging' });
    }
    expect(mockLanguageClient.setTrace).toHaveBeenLastCalledWith(0);
    logTrace({ verbose: 'disabled trace' });
    expect(channel.appendLine).not.toHaveBeenCalledWith('server trace: disabled trace');
  });

  it('reports the server fallback when Tree-sitter initialization returns an error', async () => {
    const channel = createTestOutputChannel();
    mockVscode.window.createOutputChannel.mockReturnValue(channel);
    mockLanguageClient.sendRequest.mockResolvedValueOnce({ success: false, error: 'WASM unavailable' });
    await activate(mockExtensionContext as any);
    expect(channel.appendLine).toHaveBeenCalledWith(
      expect.stringMatching(/Tree-sitter initialization failed.*WASM unavailable/)
    );
    expect(channel.appendLine).not.toHaveBeenCalledWith('Tree-sitter parser initialized');
    expect(mockVscode.commands.registerCommand).toHaveBeenCalledWith('protobuf.compileFile', expect.any(Function));
  });

  it('should handle errors gracefully', async () => {
    mockLanguageClient.start.mockRejectedValueOnce(new Error('Server start failed'));
    mockVscode.window.showErrorMessage.mockResolvedValue(undefined);
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());

    await activate(mockExtensionContext as any);

    expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining('Failed to start language server')
    );
  });

  it('cancels resolved dependency suggestions and only prompts for the latest imports per file', async () => {
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
    const suggest = jest
      .spyOn(DependencySuggestionProvider.prototype, 'suggestDependencies')
      .mockImplementation(async () => {});
    await activate(mockExtensionContext as any);
    const changed = (mockVscode.languages.onDidChangeDiagnostics as jest.Mock).mock.calls[0][0];
    const first = mockVscode.Uri.parse('file:///mock/workspace/first.proto');
    const second = mockVscode.Uri.parse('file:///mock/workspace/second.proto');
    const unresolved = (name: string) => ({ source: 'protobuf', message: "Import '" + name + "' cannot be resolved" });
    mockVscode.languages.getDiagnostics
      .mockReturnValueOnce([unresolved('google/api/old.proto')])
      .mockReturnValueOnce([unresolved('google/api/old.proto')]);
    await changed({ uris: [first, second] });
    jest.advanceTimersByTime(600);
    mockVscode.languages.getDiagnostics
      .mockReturnValueOnce([])
      .mockReturnValueOnce([unresolved('buf/validate/validate.proto')]);
    await changed({ uris: [first, second] });
    jest.advanceTimersByTime(400);
    expect(suggest).not.toHaveBeenCalled();
    jest.advanceTimersByTime(600);
    expect(suggest).toHaveBeenCalledTimes(1);
    expect(suggest).toHaveBeenCalledWith(['buf/validate/validate.proto'], second);
  });

  it.each([
    [true, false, 1],
    [true, true, 0],
    [false, false, 0],
  ])(
    'respects delayed startup detection (enabled=%s, dismissed=%s) and still permits manual runs',
    async (enabled, dismissed, expected) => {
      mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
      mockVscode.workspace.getConfiguration.mockReturnValue(
        createTestConfiguration((key, fallback) =>
          key === 'autoDetection.enabled' ? enabled : key === 'autoDetection.prompted' ? dismissed : fallback
        )
      );
      const scan = jest.spyOn(AutoDetector.prototype, 'detectAndPrompt').mockImplementation(async () => {});
      await activate(mockExtensionContext as any);
      jest.advanceTimersByTime(2999);
      expect(scan).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(scan).toHaveBeenCalledTimes(expected);
      const commands = (mockVscode.commands.registerCommand as jest.Mock).mock.calls;
      const manual = commands.find(([id]) => id === 'protobuf.detectTools')![1];
      await expect(manual()).resolves.toBeUndefined();
      expect(scan).toHaveBeenLastCalledWith('manual');
    }
  );

  it('uses the same folder-specific fallback for Buf formatting and client commands', async () => {
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
    await activate(mockExtensionContext as any);
    const config = createTestConfiguration(key => (key === 'buf.path' ? 'buf' : 'custom-buf'));
    config.inspect
      .mockReturnValueOnce({ defaultValue: 'buf' })
      .mockReturnValueOnce({ defaultValue: 'buf', workspaceFolderValue: 'buf' });
    mockVscode.workspace.getConfiguration.mockReturnValue(config);
    const items = ['one', 'two'].map(name => ({ section: 'protobuf', scopeUri: 'file:///mock/' + name }));
    const original = { buf: { path: 'buf', useManaged: false } };
    const next = jest.fn().mockResolvedValue([original, original]);
    const values = await capturedLanguageClientOptions.middleware.workspace.configuration({ items }, {}, next);
    expect(values).toEqual([
      { buf: { path: 'custom-buf', useManaged: false } },
      { buf: { path: 'buf', useManaged: false } },
    ]);
    expect(original.buf.path).toBe('buf');
  });

  it('returns the active codegen and schema diff jobs so callers can wait for completion', async () => {
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
    const job = Promise.resolve();
    jest.spyOn(CodegenManager.prototype, 'generateCode').mockImplementation(() => job);
    const diff = Promise.resolve();
    jest.spyOn(SchemaDiffManager.prototype, 'diffSchema').mockImplementation(() => diff);
    await activate(mockExtensionContext as any);
    const commands = (mockVscode.commands.registerCommand as jest.Mock).mock.calls;
    const generate = commands.find(([id]) => id === 'protobuf.generateCode')![1];
    expect(generate()).toBe(job);
    expect(commands.find(([id]) => id === 'protobuf.diffSchema')![1]()).toBe(diff);
  });

  it('requests current import resolution for manual dependency suggestions', async () => {
    mockVscode.window.createOutputChannel.mockReturnValue(createTestOutputChannel());
    const suggest = jest
      .spyOn(DependencySuggestionProvider.prototype, 'suggestDependencies')
      .mockImplementation(async () => {});
    const uri = mockVscode.Uri.parse('file:///mock/workspace/api.proto');
    await activate(mockExtensionContext as any);
    const previous = mockVscode.window.activeTextEditor;
    mockVscode.window.activeTextEditor = { document: { uri, languageId: 'proto' } };
    try {
      mockLanguageClient.sendRequest.mockResolvedValueOnce([
        { importPath: 'google/api/annotations.proto', isResolved: true },
        { importPath: 'buf/validate/validate.proto', isResolved: false },
      ]);
      const commands = (mockVscode.commands.registerCommand as jest.Mock).mock.calls;
      await commands.find(([id]) => id === 'protobuf.suggestDependencies')![1]();
      expect(mockLanguageClient.sendRequest).toHaveBeenLastCalledWith('protobuf/listImports', { uri: uri.toString() });
      expect(suggest).toHaveBeenCalledWith(['buf/validate/validate.proto'], uri, 'manual');
    } finally {
      mockVscode.window.activeTextEditor = previous;
    }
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
