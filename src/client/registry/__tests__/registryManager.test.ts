import type * as vscode from 'vscode';
import type * as fsUtils from '../../utils/fsUtils';
import { createMockVscode } from '../../__tests__/testUtils';

const mockOutputChannel = {
  appendLine: jest.fn(),
  append: jest.fn(),
  show: jest.fn(),
  clear: jest.fn(),
  hide: jest.fn(),
  dispose: jest.fn(),
  name: 'Buf Registry',
  replace: jest.fn(),
};

const mockVscode = createMockVscode();
mockVscode.window.showInputBox = jest.fn();
mockVscode.window.showInformationMessage = jest.fn();
mockVscode.window.showErrorMessage = jest.fn();
mockVscode.window.createOutputChannel = jest.fn(() => mockOutputChannel);
mockVscode.workspace.workspaceFolders = undefined as { uri: { fsPath: string } }[] | undefined;
mockVscode.workspace.getConfiguration = jest.fn(() => ({
  get: jest.fn((key: string) => {
    if (key === 'buf.path') {
      return 'buf';
    }
    if (key === 'externalLinter.bufPath') {
      return undefined;
    }
    return undefined;
  }),
  update: jest.fn().mockResolvedValue(undefined),
  has: jest.fn().mockReturnValue(false),
  inspect: jest.fn().mockReturnValue(undefined),
}));

jest.mock('vscode', () => mockVscode, { virtual: true });

// Mock fsUtils (shared global mock)
let mockFileExists: jest.Mock;
let mockReadFile: jest.Mock;
let mockWriteFile: jest.Mock;

jest.mock('path', () => ({
  ...jest.requireActual('path').posix,
}));

const mockStdout = {
  on: jest.fn(),
};
const mockStderr = {
  on: jest.fn(),
};
const mockProc = {
  stdout: mockStdout,
  stderr: mockStderr,
  on: jest.fn(),
  kill: jest.fn(),
};

const mockSpawn = jest.fn(() => mockProc);
jest.mock('child_process', () => ({
  spawn: mockSpawn,
}));

type RegistryManagerInstance = import('../registryManager').RegistryManager;
let RegistryManager: typeof import('../registryManager').RegistryManager;

/**
 * Helper to flush promises and setImmediate callbacks.
 * Since mock child process uses setImmediate (not faked), we just need to flush the queue.
 * Uses 20 iterations to handle triple-nested setImmediate in mock child process.
 */
async function flushPromisesAndTimers(): Promise<void> {
  // Flush multiple times to handle nested setImmediate calls
  // The mock child process uses triple-nested setImmediate for close event
  for (let i = 0; i < 20; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

describe('RegistryManager', () => {
  let registryManager: RegistryManagerInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    mockSpawn.mockClear();
    jest.resetModules();

    const fsUtilsMock = jest.requireMock('../../utils/fsUtils') as jest.Mocked<typeof fsUtils>;
    mockFileExists = fsUtilsMock.fileExists as jest.Mock;
    mockReadFile = fsUtilsMock.readFile as jest.Mock;
    mockWriteFile = fsUtilsMock.writeFile as jest.Mock;
    mockFileExists.mockReset();
    mockReadFile.mockReset();
    mockWriteFile.mockReset();

    mockVscode.workspace.workspaceFolders = [{ uri: { fsPath: '/test/workspace' } }];
    mockFileExists.mockResolvedValue(true);
    mockReadFile.mockResolvedValue('version: v1\nname: test\n\ndeps:\n  - existing-module');
    mockWriteFile.mockResolvedValue(undefined);
    mockVscode.window.showInputBox.mockResolvedValue(undefined);
    mockVscode.window.showInformationMessage.mockResolvedValue(undefined);
    (mockVscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
      get: jest.fn((key: string) => {
        if (key === 'buf.path') {
          return 'buf';
        }
        if (key === 'externalLinter.bufPath') {
          return undefined;
        }
        return undefined;
      }),
      update: jest.fn().mockResolvedValue(undefined),
      has: jest.fn().mockReturnValue(false),
      inspect: jest.fn().mockReturnValue(undefined),
    });

    mockProc.on.mockImplementation((event: string, callback: (code?: number | Error) => void) => {
      if (event === 'close') {
        // Use triple-nested setImmediate for deterministic behavior in CI
        setImmediate(() => setImmediate(() => setImmediate(() => callback(0))));
      }
      return mockProc;
    });
    mockStdout.on.mockImplementation(() => mockStdout);
    mockStderr.on.mockImplementation(() => mockStderr);

    mockSpawn.mockReturnValue(mockProc);

    ({ RegistryManager } = require('../registryManager'));
    registryManager = new RegistryManager(mockOutputChannel as unknown as vscode.OutputChannel);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('constructor', () => {
    it('should store the output channel', () => {
      expect(registryManager['outputChannel']).toBe(mockOutputChannel);
    });
  });

  describe('addDependency', () => {
    it('should return early when user cancels input box', async () => {
      mockVscode.window.showInputBox.mockResolvedValue(undefined);

      await registryManager.addDependency();

      expect(mockVscode.window.showInputBox).toHaveBeenCalledWith({
        prompt: 'Enter Buf module name (e.g., buf.build/acme/weather)',
        placeHolder: 'buf.build/owner/repository',
      });
      expect(mockFileExists).not.toHaveBeenCalled();
    });

    it('should show error when no workspace is open', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/test/module');
      mockVscode.workspace.workspaceFolders = undefined;

      await registryManager.addDependency();

      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith('No workspace open');
    });

    it('should prompt to create buf.yaml when it does not exist', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/test/module');
      mockFileExists.mockResolvedValue(false);
      mockVscode.window.showInformationMessage.mockResolvedValue('No');

      await registryManager.addDependency();

      expect(mockVscode.window.showInformationMessage).toHaveBeenCalledWith(
        'buf.yaml not found. Create one?',
        'Yes',
        'No'
      );
    });

    it('should run buf mod init when user chooses to create buf.yaml', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/test/module');
      mockFileExists.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      mockVscode.window.showInformationMessage.mockResolvedValue('Yes');
      mockReadFile.mockResolvedValue('version: v1\nname: test\n');

      const addPromise = registryManager.addDependency();
      await flushPromisesAndTimers();
      await addPromise;

      expect(mockSpawn).toHaveBeenCalledWith('buf', ['mod', 'init'], { cwd: '/test/workspace', shell: false });
    });

    it('should return early when user declines to create buf.yaml', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/test/module');
      mockVscode.workspace.workspaceFolders = [{ uri: { fsPath: '/test/workspace' } }];
      mockFileExists.mockReset();
      mockFileExists.mockResolvedValue(false);
      mockVscode.window.showInformationMessage.mockReset();
      mockVscode.window.showInformationMessage.mockResolvedValue('No');
      mockWriteFile.mockReset();
      mockSpawn.mockClear();

      await registryManager.addDependency();

      expect(mockVscode.window.showInformationMessage).toHaveBeenCalledWith(
        'buf.yaml not found. Create one?',
        'Yes',
        'No'
      );
      expect(mockWriteFile).not.toHaveBeenCalled();
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('asks which project to update without an active document and leaves files untouched on cancellation', async () => {
      const second = { uri: mockVscode.Uri.file('/second') };
      mockVscode.workspace.workspaceFolders = [{ uri: mockVscode.Uri.file('/first') }, second];
      const pick = jest.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(second);
      Object.assign(mockVscode.window, { showWorkspaceFolderPick: pick });
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/new/module');
      await registryManager.addDependency();
      expect(mockWriteFile).not.toHaveBeenCalled();
      expect(mockSpawn).not.toHaveBeenCalled();
      await registryManager.addDependency();
      expect(mockWriteFile).toHaveBeenCalledWith('/second/buf.yaml', expect.stringContaining('buf.build/new/module'));
      expect(mockSpawn).toHaveBeenCalledWith('buf', ['dep', 'update'], { cwd: '/second', shell: false });
    });

    it('updates the module containing the active editor using that workspace tool path', async () => {
      mockVscode.workspace.workspaceFolders = [{ uri: { fsPath: '/first' } }, { uri: { fsPath: '/second' } }];
      mockVscode.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/second' } });
      mockVscode.window.activeTextEditor = { document: { uri: { fsPath: '/second/api/v1/item.proto' } } };
      mockFileExists.mockImplementation(async file => file === '/second/api/buf.yaml' || file === '/first/buf.yaml');
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/new/module');
      (mockVscode.workspace.getConfiguration as jest.Mock).mockImplementation((_section, resource) => ({
        get: (key: string) =>
          key === 'buf.path' && resource?.fsPath.startsWith('/second/') ? '${workspaceFolder}/tools/buf' : undefined,
      }));
      try {
        await registryManager.addDependency();
        expect(mockWriteFile).toHaveBeenCalledWith(
          '/second/api/buf.yaml',
          expect.stringContaining('buf.build/new/module')
        );
        expect(mockSpawn).toHaveBeenCalledWith('/second/tools/buf', ['dep', 'update'], {
          cwd: '/second/api',
          shell: false,
        });
      } finally {
        mockVscode.window.activeTextEditor = undefined;
        mockVscode.workspace.getWorkspaceFolder.mockReset();
      }
    });

    it('does not replace a configuration with unsaved edits', async () => {
      const workspace = mockVscode.workspace as any;
      workspace.textDocuments = [{ uri: { fsPath: '/test/workspace/buf.yaml' }, isDirty: true }];
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/new/module');
      try {
        await registryManager.addDependency();
        expect(mockWriteFile).not.toHaveBeenCalled();
        expect(mockSpawn).not.toHaveBeenCalled();
        expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('unsaved'));
      } finally {
        workspace.textDocuments = [];
      }
    });

    it('should add dependency to existing deps section', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/new/module');
      mockFileExists.mockResolvedValue(true);
      mockReadFile.mockResolvedValue('version: v1\nname: test\n\ndeps:\n  - buf.build/existing/module');

      const addPromise = registryManager.addDependency();
      await flushPromisesAndTimers();
      await addPromise;

      expect(mockWriteFile).toHaveBeenCalledWith(
        '/test/workspace/buf.yaml',
        expect.stringContaining('buf.build/new/module')
      );
    });

    it('should add deps section when it does not exist', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/new/module');
      mockFileExists.mockResolvedValue(true);
      mockReadFile.mockResolvedValue('version: v1\nname: test\n');

      const addPromise = registryManager.addDependency();
      await flushPromisesAndTimers();
      await addPromise;

      expect(mockWriteFile).toHaveBeenCalledWith(
        '/test/workspace/buf.yaml',
        expect.stringContaining('deps:\n  - buf.build/new/module')
      );
    });

    it('should not duplicate existing dependency', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/existing/module');
      mockFileExists.mockResolvedValue(true);
      mockReadFile.mockResolvedValue('version: v1\nname: test\n\ndeps:\n  - buf.build/existing/module');

      const addPromise = registryManager.addDependency();
      await flushPromisesAndTimers();
      await addPromise;

      const writeCall = mockWriteFile.mock.calls[0];
      if (writeCall) {
        const content = writeCall[1] as string;
        const matches = content.match(/buf\.build\/existing\/module/g);
        expect(matches?.length).toBe(1);
      }
    });

    it('should run buf dep update after adding dependency', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/new/module');
      mockFileExists.mockResolvedValue(true);
      mockReadFile.mockResolvedValue('version: v1\nname: test\n');

      const addPromise = registryManager.addDependency();
      await flushPromisesAndTimers();
      await addPromise;

      expect(mockSpawn).toHaveBeenCalledWith('buf', ['dep', 'update'], { cwd: '/test/workspace', shell: false });
    });

    it('should show success message after adding dependency', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/new/module');
      mockFileExists.mockResolvedValue(true);
      mockReadFile.mockResolvedValue('version: v1\nname: test\n');

      const addPromise = registryManager.addDependency();
      await flushPromisesAndTimers();
      await addPromise;

      expect(mockVscode.window.showInformationMessage).toHaveBeenCalledWith('Added dependency buf.build/new/module');
    });

    it('should log to output channel', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/new/module');
      mockFileExists.mockResolvedValue(true);
      mockReadFile.mockResolvedValue('version: v1\nname: test\n');

      const addPromise = registryManager.addDependency();
      await flushPromisesAndTimers();
      await addPromise;

      expect(mockOutputChannel.appendLine).toHaveBeenCalledWith('Added buf.build/new/module to buf.yaml');
    });

    it('should show error message when file operation fails', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/new/module');
      mockFileExists.mockResolvedValue(true);
      mockReadFile.mockRejectedValue(new Error('File read error'));

      await registryManager.addDependency();

      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining('Failed to add dependency')
      );
    });

    it('does not claim the lock was updated when Buf ignored a .yml config', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/new/module');
      mockFileExists.mockImplementation(async file => file.endsWith('/buf.yml'));
      mockStderr.on.mockImplementation((event: string, callback: (data: Buffer) => void) => {
        if (event === 'data') {
          callback(Buffer.from('WARN No configured dependencies were found to update in ".".'));
        }
        return mockStderr;
      });
      await registryManager.addDependency();
      expect(mockWriteFile).toHaveBeenCalledWith(
        '/test/workspace/buf.yml',
        expect.stringContaining('buf.build/new/module')
      );
      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining('use the filename buf.yaml')
      );
      expect(mockVscode.window.showInformationMessage).not.toHaveBeenCalled();
    });

    it('should handle buf command failure', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/new/module');
      mockFileExists.mockResolvedValue(true);
      mockReadFile.mockResolvedValue('version: v1\nname: test\n');

      mockProc.on.mockImplementation((event: string, callback: (code?: number | Error) => void) => {
        if (event === 'close') {
          setImmediate(() => setImmediate(() => setImmediate(() => callback(1))));
        }
        return mockProc;
      });

      const addPromise = registryManager.addDependency();
      await flushPromisesAndTimers();
      await addPromise;

      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining('Failed to add dependency')
      );
    });

    it('should handle spawn error event', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/new/module');
      mockFileExists.mockResolvedValue(true);
      mockReadFile.mockResolvedValue('version: v1\nname: test\n');

      mockProc.on.mockImplementation((event: string, callback: (code?: number | Error) => void) => {
        if (event === 'error') {
          setImmediate(() => callback(new Error('Spawn error')));
        }
        return mockProc;
      });

      const addPromise = registryManager.addDependency();
      await flushPromisesAndTimers();
      await addPromise;

      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining('Failed to add dependency')
      );
    });

    it('should use custom buf path from configuration', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/new/module');
      mockFileExists.mockResolvedValue(true);
      mockReadFile.mockResolvedValue('version: v1\nname: test\n');
      (mockVscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
        get: jest.fn((key: string) => {
          if (key === 'buf.path') {
            return '/custom/path/buf';
          }
          return undefined;
        }),
        update: jest.fn().mockResolvedValue(undefined),
        has: jest.fn().mockReturnValue(false),
        inspect: jest.fn().mockReturnValue(undefined),
      });

      const addPromise = registryManager.addDependency();
      await flushPromisesAndTimers();
      await addPromise;

      expect(mockSpawn).toHaveBeenCalledWith('/custom/path/buf', expect.any(Array), expect.any(Object));
    });

    it.each([
      { source: { defaultValue: 'buf' }, executable: '/fallback/buf' },
      { source: { defaultValue: 'buf', workspaceFolderValue: 'buf' }, executable: 'buf' },
    ])('distinguishes an explicit executable from the contributed default $source', async ({ source, executable }) => {
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/new/module');
      (mockVscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
        get: (key: string) => (key === 'buf.path' ? 'buf' : '/fallback/buf'),
        inspect: (key: string) => (key === 'buf.path' ? source : undefined),
      });
      await registryManager.addDependency();
      expect(mockSpawn).toHaveBeenCalledWith(executable, ['dep', 'update'], expect.any(Object));
    });

    it('should fallback to externalLinter.bufPath if buf.path is not set', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/new/module');
      mockFileExists.mockResolvedValue(true);
      mockReadFile.mockResolvedValue('version: v1\nname: test\n');
      (mockVscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
        get: jest.fn((key: string) => {
          if (key === 'buf.path') {
            return undefined;
          }
          if (key === 'externalLinter.bufPath') {
            return '/fallback/buf';
          }
          return undefined;
        }),
        update: jest.fn().mockResolvedValue(undefined),
        has: jest.fn().mockReturnValue(false),
        inspect: jest.fn().mockReturnValue(undefined),
      });

      const addPromise = registryManager.addDependency();
      await flushPromisesAndTimers();
      await addPromise;

      expect(mockSpawn).toHaveBeenCalledWith('/fallback/buf', expect.any(Array), expect.any(Object));
    });
  });

  describe('Buf command output', () => {
    it('should capture stdout output', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/new/module');
      mockFileExists.mockResolvedValue(true);
      mockReadFile.mockResolvedValue('version: v1\nname: test\n');

      mockStdout.on.mockImplementation((event: string, callback: (data: Buffer) => void) => {
        if (event === 'data') {
          setImmediate(() => callback(Buffer.from('stdout output')));
        }
        return mockStdout;
      });

      const addPromise = registryManager.addDependency();
      await flushPromisesAndTimers();
      await addPromise;

      expect(mockOutputChannel.append).toHaveBeenCalledWith('stdout output');
    });

    it('should capture stderr output', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('buf.build/new/module');
      mockFileExists.mockResolvedValue(true);
      mockReadFile.mockResolvedValue('version: v1\nname: test\n');

      mockStderr.on.mockImplementation((event: string, callback: (data: Buffer) => void) => {
        if (event === 'data') {
          setImmediate(() => callback(Buffer.from('stderr output')));
        }
        return mockStderr;
      });

      const addPromise = registryManager.addDependency();
      await flushPromisesAndTimers();
      await addPromise;

      expect(mockOutputChannel.append).toHaveBeenCalledWith('stderr output');
    });
  });
});
