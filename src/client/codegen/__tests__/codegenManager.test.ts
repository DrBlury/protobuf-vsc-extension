import * as path from 'path';
import { createMockVscode, createMockTextEditor, createMockChildProcess } from '../../__tests__/testUtils';

const mockVscode = createMockVscode();

jest.mock('vscode', () => mockVscode, { virtual: true });

const mockSpawn = jest.fn();
jest.mock('child_process', () => ({
  spawn: mockSpawn,
}));

import { CodegenManager } from '../codegenManager';

/**
 * Helper to flush promises and advance fake timers
 */
async function flushPromisesAndTimers(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    jest.advanceTimersByTime(20);
    await new Promise(resolve => setImmediate(resolve));
  }
}

describe('CodegenManager', () => {
  let manager: CodegenManager;
  let mockOutputChannel: ReturnType<typeof mockVscode.window.createOutputChannel>;

  function setupConfig(profiles: Record<string, unknown>, protocPath: unknown = 'protoc') {
    const configGet = jest.fn((key: string, defaultValue?: unknown) => {
      if (key === 'codegen.profiles') {
        return profiles;
      }
      if (key === 'protoc.path') {
        return protocPath;
      }
      return defaultValue;
    });
    mockVscode.workspace.getConfiguration = jest.fn(() => ({
      get: configGet,
      update: jest.fn().mockResolvedValue(undefined),
      has: jest.fn(() => false),
      inspect: jest.fn(),
    }));
    return configGet;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    mockOutputChannel = mockVscode.window.createOutputChannel();
    mockVscode.window.activeTextEditor = undefined;
    const workspace = { uri: mockVscode.Uri.file('/test/workspace') };
    mockVscode.workspace.workspaceFolders = [workspace];
    mockVscode.workspace.getWorkspaceFolder.mockImplementation(({ fsPath }) =>
      fsPath.startsWith('/test/workspace/') ? workspace : undefined
    );
    manager = new CodegenManager(mockOutputChannel);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('constructor', () => {
    it('should create an instance', () => {
      expect(manager).toBeInstanceOf(CodegenManager);
    });
  });

  describe('generateCode', () => {
    describe('when no profiles are configured', () => {
      beforeEach(() => {
        setupConfig({});
      });

      it('should show warning message', async () => {
        mockVscode.window.showWarningMessage.mockResolvedValue(undefined);

        await manager.generateCode();

        expect(mockVscode.window.showWarningMessage).toHaveBeenCalledWith(
          'No codegen profiles defined. Please configure "protobuf.codegen.profiles" in settings.',
          'Open Settings'
        );
      });

      it('should open settings when user clicks Open Settings', async () => {
        mockVscode.window.showWarningMessage.mockResolvedValue('Open Settings');

        await manager.generateCode();

        expect(mockVscode.commands.executeCommand).toHaveBeenCalledWith(
          'workbench.action.openSettings',
          'protobuf.codegen.profiles'
        );
      });

      it('should not open settings when user dismisses warning', async () => {
        mockVscode.window.showWarningMessage.mockResolvedValue(undefined);

        await manager.generateCode();

        expect(mockVscode.commands.executeCommand).not.toHaveBeenCalled();
      });
    });

    describe('when profiles are configured', () => {
      beforeEach(() => {
        setupConfig({
          go: ['--go_out=${workspaceFolder}/gen/go', '${file}'],
          typescript: ['--ts_out=${workspaceFolder}/gen/ts', '${file}'],
        });
      });

      it('should show quick pick with profile names', async () => {
        mockVscode.window.showQuickPick.mockResolvedValue(undefined);

        await manager.generateCode();

        expect(mockVscode.window.showQuickPick).toHaveBeenCalledWith(['go', 'typescript'], {
          placeHolder: 'Select a codegen profile to run',
        });
      });

      it('should return early when user cancels quick pick', async () => {
        mockVscode.window.showQuickPick.mockResolvedValue(undefined);

        await manager.generateCode();

        expect(mockSpawn).not.toHaveBeenCalled();
      });

      it('should show error for invalid profile (not an array)', async () => {
        setupConfig({ invalid: 'not-an-array' });
        mockVscode.window.showQuickPick.mockResolvedValue('invalid');

        await manager.generateCode();

        expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(
          'Profile "invalid" is invalid. It must be an array of string arguments.'
        );
        expect(mockSpawn).not.toHaveBeenCalled();
      });

      it('rejects arrays containing non-string arguments before execution', async () => {
        setupConfig({ invalid: ['--go_out=gen', 42] });
        mockVscode.window.showQuickPick.mockResolvedValue('invalid');
        await manager.generateCode();
        expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(
          expect.stringContaining('array of string arguments')
        );
        expect(mockSpawn).not.toHaveBeenCalled();
      });

      it('uses the selected file workspace for variables, settings, and cwd', async () => {
        const uri = mockVscode.Uri.file('/second workspace/protos/file;literal.proto');
        const secondFolder = { uri: mockVscode.Uri.file('/second workspace') };
        mockVscode.workspace.getWorkspaceFolder.mockReturnValueOnce(secondFolder);
        mockVscode.window.showQuickPick.mockResolvedValue('go');
        mockSpawn.mockReturnValue(createMockChildProcess('', '', 0));
        const promise = manager.generateCode(uri as never);
        await flushPromisesAndTimers();
        await promise;
        expect(mockVscode.workspace.getConfiguration).toHaveBeenCalledWith('protobuf', uri);
        expect(mockSpawn).toHaveBeenCalledWith(
          'protoc',
          ['--proto_path=/second workspace', '--go_out=/second workspace/gen/go', uri.fsPath],
          {
            cwd: '/second workspace',
            shell: false,
          }
        );
      });

      it('should run protoc with substituted variables', async () => {
        mockVscode.window.showQuickPick.mockResolvedValue('go');
        const mockEditor = createMockTextEditor({
          uri: 'file:///test/workspace/protos/user.proto',
        });
        mockVscode.window.activeTextEditor = mockEditor;

        const mockProc = createMockChildProcess('', '', 0);
        mockSpawn.mockReturnValue(mockProc);

        const codegenPromise = manager.generateCode();
        await flushPromisesAndTimers();
        await codegenPromise;

        expect(mockSpawn).toHaveBeenCalledWith(
          'protoc',
          ['--proto_path=/test/workspace', '--go_out=/test/workspace/gen/go', '/test/workspace/protos/user.proto'],
          expect.objectContaining({ shell: false })
        );
      });

      it('should use provided URI over active editor', async () => {
        mockVscode.window.showQuickPick.mockResolvedValue('go');
        const providedUri = mockVscode.Uri.file('/test/workspace/other/service.proto');

        const mockProc = createMockChildProcess('', '', 0);
        mockSpawn.mockReturnValue(mockProc);

        const codegenPromise = manager.generateCode(providedUri as never);
        await flushPromisesAndTimers();
        await codegenPromise;

        expect(mockSpawn).toHaveBeenCalledWith(
          'protoc',
          ['--proto_path=/test/workspace', '--go_out=/test/workspace/gen/go', '/test/workspace/other/service.proto'],
          expect.any(Object)
        );
      });

      it('should show output channel when running', async () => {
        mockVscode.window.showQuickPick.mockResolvedValue('go');
        const mockEditor = createMockTextEditor({ uri: 'file:///test/workspace/file.proto' });
        mockVscode.window.activeTextEditor = mockEditor;

        const mockProc = createMockChildProcess('', '', 0);
        mockSpawn.mockReturnValue(mockProc);

        const codegenPromise = manager.generateCode();
        await flushPromisesAndTimers();
        await codegenPromise;

        expect(mockOutputChannel.show).toHaveBeenCalledWith(true);
      });

      it('should log command to output channel', async () => {
        mockVscode.window.showQuickPick.mockResolvedValue('go');
        const mockEditor = createMockTextEditor({ uri: 'file:///test/workspace/file.proto' });
        mockVscode.window.activeTextEditor = mockEditor;

        const mockProc = createMockChildProcess('', '', 0);
        mockSpawn.mockReturnValue(mockProc);

        const codegenPromise = manager.generateCode();
        await flushPromisesAndTimers();
        await codegenPromise;

        expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(expect.stringContaining('Running: protoc'));
      });

      it('should show success message when codegen completes successfully', async () => {
        mockVscode.window.showQuickPick.mockResolvedValue('go');
        const mockEditor = createMockTextEditor({ uri: 'file:///test/workspace/file.proto' });
        mockVscode.window.activeTextEditor = mockEditor;

        const mockProc = createMockChildProcess('Generated successfully', '', 0);
        mockSpawn.mockReturnValue(mockProc);

        const codegenPromise = manager.generateCode();
        await flushPromisesAndTimers();
        await codegenPromise;

        expect(mockOutputChannel.appendLine).toHaveBeenCalledWith('Codegen completed successfully.');
        expect(mockVscode.window.showInformationMessage).toHaveBeenCalledWith('Codegen completed successfully.');
      });

      it('should show error message when codegen fails', async () => {
        mockVscode.window.showQuickPick.mockResolvedValue('go');
        const mockEditor = createMockTextEditor({ uri: 'file:///test/workspace/file.proto' });
        mockVscode.window.activeTextEditor = mockEditor;

        const mockProc = createMockChildProcess('', 'Error: missing import', 1);
        mockSpawn.mockReturnValue(mockProc);

        const codegenPromise = manager.generateCode();
        await flushPromisesAndTimers();
        await codegenPromise;

        expect(mockOutputChannel.appendLine).toHaveBeenCalledWith('Codegen failed with exit code 1.');
        expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(
          'Codegen failed with exit code 1. Check output for details.'
        );
      });

      it('should handle process spawn error', async () => {
        mockVscode.window.showQuickPick.mockResolvedValue('go');
        const mockEditor = createMockTextEditor({ uri: 'file:///test/workspace/file.proto' });
        mockVscode.window.activeTextEditor = mockEditor;

        const mockProc = createMockChildProcess('', '', 0, new Error('spawn ENOENT'));
        mockSpawn.mockReturnValue(mockProc);

        const codegenPromise = manager.generateCode();
        await flushPromisesAndTimers();
        await codegenPromise;

        expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(expect.stringContaining('Failed to start process'));
        expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(
          expect.stringContaining('Failed to start protoc')
        );
      });

      it('should capture stdout to output channel', async () => {
        mockVscode.window.showQuickPick.mockResolvedValue('go');
        const mockEditor = createMockTextEditor({ uri: 'file:///test/workspace/file.proto' });
        mockVscode.window.activeTextEditor = mockEditor;

        const mockProc = createMockChildProcess('stdout output', '', 0);
        mockSpawn.mockReturnValue(mockProc);

        const codegenPromise = manager.generateCode();
        await flushPromisesAndTimers();
        await codegenPromise;

        expect(mockOutputChannel.append).toHaveBeenCalledWith('stdout output');
      });

      it('should capture stderr to output channel', async () => {
        mockVscode.window.showQuickPick.mockResolvedValue('go');
        const mockEditor = createMockTextEditor({ uri: 'file:///test/workspace/file.proto' });
        mockVscode.window.activeTextEditor = mockEditor;

        const mockProc = createMockChildProcess('', 'stderr output', 0);
        mockSpawn.mockReturnValue(mockProc);

        const codegenPromise = manager.generateCode();
        await flushPromisesAndTimers();
        await codegenPromise;

        expect(mockOutputChannel.append).toHaveBeenCalledWith('stderr output');
      });

      it('should use custom protoc path from config', async () => {
        setupConfig({ go: ['--go_out=gen', '${file}'] }, '/custom/path/to/protoc');
        mockVscode.window.showQuickPick.mockResolvedValue('go');
        const mockEditor = createMockTextEditor({ uri: 'file:///test/workspace/file.proto' });
        mockVscode.window.activeTextEditor = mockEditor;

        const mockProc = createMockChildProcess('', '', 0);
        mockSpawn.mockReturnValue(mockProc);

        const codegenPromise = manager.generateCode();
        await flushPromisesAndTimers();
        await codegenPromise;

        expect(mockSpawn).toHaveBeenCalledWith('/custom/path/to/protoc', expect.any(Array), expect.any(Object));
      });

      it('should use workspace folder as cwd', async () => {
        mockVscode.window.showQuickPick.mockResolvedValue('go');
        const mockEditor = createMockTextEditor({ uri: 'file:///test/workspace/file.proto' });
        mockVscode.window.activeTextEditor = mockEditor;

        const mockProc = createMockChildProcess('', '', 0);
        mockSpawn.mockReturnValue(mockProc);

        const codegenPromise = manager.generateCode();
        await flushPromisesAndTimers();
        await codegenPromise;

        expect(mockSpawn).toHaveBeenCalledWith(
          expect.any(String),
          expect.any(Array),
          expect.objectContaining({ cwd: '/test/workspace' })
        );
      });
    });

    describe('variable substitution', () => {
      beforeEach(() => {
        setupConfig({
          'all-vars': [
            '${workspaceFolder}',
            '${file}',
            '${fileDirname}',
            '${fileBasename}',
            '${fileBasenameNoExtension}',
          ],
        });
      });

      it('should substitute all variables correctly', async () => {
        mockVscode.window.showQuickPick.mockResolvedValue('all-vars');
        const mockEditor = createMockTextEditor({
          uri: 'file:///test/workspace/protos/api/user.proto',
        });
        mockVscode.window.activeTextEditor = mockEditor;

        const mockProc = createMockChildProcess('', '', 0);
        mockSpawn.mockReturnValue(mockProc);

        const codegenPromise = manager.generateCode();
        await flushPromisesAndTimers();
        await codegenPromise;

        expect(mockSpawn).toHaveBeenCalledWith(
          'protoc',
          [
            '--proto_path=/test/workspace',
            '/test/workspace',
            '/test/workspace/protos/api/user.proto',
            '/test/workspace/protos/api',
            'user.proto',
            'user',
          ],
          expect.any(Object)
        );
      });

      it('rejects file variables when no saved file is available', async () => {
        mockVscode.window.showQuickPick.mockResolvedValue('all-vars');
        mockSpawn.mockReturnValue(createMockChildProcess());
        await manager.generateCode();
        await manager.generateCode({ scheme: 'untitled', fsPath: 'Untitled-1' } as never);
        expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('saved'));
        expect(mockSpawn).not.toHaveBeenCalled();
      });

      it('does not borrow a workspace for a standalone file opened alongside a project', async () => {
        mockVscode.window.showQuickPick.mockResolvedValue('all-vars');
        mockSpawn.mockReturnValue(createMockChildProcess());
        await manager.generateCode(mockVscode.Uri.file('/standalone/file.proto') as never);
        expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('workspace folder'));
        expect(mockSpawn).not.toHaveBeenCalled();
      });

      it('chooses a workspace before loading profiles when there is no editor, and respects cancellation', async () => {
        const second = { uri: mockVscode.Uri.file('/other') };
        mockVscode.workspace.workspaceFolders = [{ uri: mockVscode.Uri.file('/first') }, second];
        const pick = jest.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(second);
        Object.assign(mockVscode.window, { showWorkspaceFolderPick: pick });
        setupConfig({ all: ['--java_out=${workspaceFolder}/gen', 'api.proto'] });
        mockVscode.window.showQuickPick.mockResolvedValue('all');
        mockSpawn.mockReturnValue(createMockChildProcess());
        await manager.generateCode();
        expect(mockVscode.workspace.getConfiguration).not.toHaveBeenCalled();
        expect(mockSpawn).not.toHaveBeenCalled();
        await manager.generateCode();
        expect(mockVscode.workspace.getConfiguration).toHaveBeenCalledWith('protobuf', second.uri);
        expect(mockSpawn).toHaveBeenCalledWith('protoc', ['--java_out=/other/gen', 'api.proto'], {
          cwd: '/other',
          shell: false,
        });
      });

      it('only generates from a modified document after the user saves successfully', async () => {
        const uri = mockVscode.Uri.file('/test/workspace/data.proto');
        const document = { uri, isDirty: true, save: jest.fn() };
        mockVscode.window.activeTextEditor = { document };
        mockVscode.window.showQuickPick.mockResolvedValue('all-vars');
        mockVscode.window.showWarningMessage.mockResolvedValueOnce(undefined).mockResolvedValue('Save and Generate');
        mockSpawn.mockReturnValue(createMockChildProcess());
        await manager.generateCode();
        expect(document.save).not.toHaveBeenCalled();
        expect(mockSpawn).not.toHaveBeenCalled();
        document.save.mockResolvedValueOnce(false);
        await manager.generateCode();
        expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('save'));
        expect(mockSpawn).not.toHaveBeenCalled();
        document.save.mockImplementationOnce(async () => {
          document.isDirty = false;
          return true;
        });
        await manager.generateCode();
        expect(mockSpawn).toHaveBeenCalledTimes(1);
      });

      it.each([
        { include: ['-I.'], expected: ['-I' + path.resolve('/test/workspace')] },
        { include: ['-I', 'schemas'], expected: ['-I', path.resolve('/test/workspace/schemas')] },
        { include: ['--proto_path=schemas'], expected: ['--proto_path=' + path.resolve('/test/workspace/schemas')] },
        { include: ['--proto_path', '.'], expected: ['--proto_path', path.resolve('/test/workspace')] },
        { include: [], expected: ['--proto_path=/test/workspace'] },
      ])('matches an absolute source to a relative include $include', async ({ include, expected }) => {
        setupConfig({ one: [...include, '--go_out=gen', '${fileDirname}/${fileBasename}'] });
        mockVscode.window.showQuickPick.mockResolvedValue('one');
        mockSpawn.mockReturnValue(createMockChildProcess());
        const uri = mockVscode.Uri.file('/test/workspace/schemas/data.proto');
        await manager.generateCode(uri as never);
        expect(mockSpawn).toHaveBeenCalledWith('protoc', [...expected, '--go_out=gen', uri.fsPath], {
          cwd: '/test/workspace',
          shell: false,
        });
      });

      it('does not silently turn a workspace-relative output into an absolute root path', async () => {
        mockVscode.workspace.workspaceFolders = undefined;
        mockVscode.window.showQuickPick.mockResolvedValue('all-vars');
        mockSpawn.mockReturnValue(createMockChildProcess());
        await manager.generateCode(mockVscode.Uri.file('/standalone/file.proto') as never);
        expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('workspace folder'));
        expect(mockSpawn).not.toHaveBeenCalled();
      });

      it('supports standalone files when no workspace variables are needed', async () => {
        setupConfig({ one: ['--python_out=gen', '${file}'] });
        mockVscode.workspace.workspaceFolders = undefined;
        mockVscode.window.showQuickPick.mockResolvedValue('one');
        mockSpawn.mockReturnValue(createMockChildProcess());
        await manager.generateCode(mockVscode.Uri.file('/standalone/file.proto') as never);
        expect(mockSpawn).toHaveBeenCalledWith(
          'protoc',
          ['--proto_path=/standalone', '--python_out=gen', '/standalone/file.proto'],
          { cwd: '/standalone', shell: false }
        );
      });

      it('expands protoc.path and each argument once without interpreting replacement syntax in paths', async () => {
        const root = '/project $& $$';
        const basename = 'price$&$$${fileBasename}';
        const file = root + '/src/' + basename + '.proto';
        setupConfig(
          {
            one: [
              '--go_out=${workspaceFolder}/${fileBasenameNoExtension}',
              '${file}',
              '${fileDirname}/${fileBasename}',
            ],
          },
          '${workspaceRoot}/bin/${workspaceFolderBasename}/protoc'
        );
        mockVscode.workspace.getWorkspaceFolder.mockReturnValueOnce({ uri: mockVscode.Uri.file(root) });
        mockVscode.window.showQuickPick.mockResolvedValue('one');
        mockSpawn.mockReturnValue(createMockChildProcess());
        await manager.generateCode(mockVscode.Uri.file(file) as never);
        expect(mockSpawn).toHaveBeenCalledWith(
          root + '/bin/project $& $$/protoc',
          ['--proto_path=' + root, '--go_out=' + root + '/' + basename, file, file],
          { cwd: root, shell: false }
        );
      });

      it.each(['-Ivendor', '--proto_path=vendor'])('respects explicit import path %s', async include => {
        setupConfig({ one: [include, '--go_out=gen', '${file}'] });
        mockVscode.window.showQuickPick.mockResolvedValue('one');
        mockSpawn.mockReturnValue(createMockChildProcess());
        await manager.generateCode(mockVscode.Uri.file('/test/workspace/file.proto') as never);
        expect(mockSpawn).toHaveBeenCalledWith(
          'protoc',
          [include, '--go_out=gen', '/test/workspace/file.proto'],
          expect.any(Object)
        );
      });

      it('allows a workspace profile with explicit files and environment-based compiler path without an editor', async () => {
        setupConfig(
          { all: ['--java_out=gen', 'api.proto', 'common.proto'] },
          '${env:PROTOBUF_CODEGEN_TEST_BIN}/protoc'
        );
        mockVscode.window.showQuickPick.mockResolvedValue('all');
        mockSpawn.mockReturnValue(createMockChildProcess());
        const env = jest.replaceProperty(process, 'env', { ...process.env, PROTOBUF_CODEGEN_TEST_BIN: '/tools $&' });
        try {
          await manager.generateCode();
        } finally {
          env.restore();
        }
        expect(mockSpawn).toHaveBeenCalledWith(
          '/tools $&/protoc',
          ['--java_out=gen', 'api.proto', 'common.proto'],
          expect.any(Object)
        );
      });

      it('does not spawn for malformed compiler paths or empty profiles', async () => {
        mockVscode.window.showQuickPick.mockResolvedValue('profile');
        setupConfig({ profile: ['foo.proto'] }, 123);
        await manager.generateCode();
        expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(
          expect.stringContaining('protobuf.protoc.path')
        );
        setupConfig({ profile: [] });
        await manager.generateCode();
        expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('empty'));
        expect(mockSpawn).not.toHaveBeenCalled();
      });

      it('does not launch a different binary when the configured environment variable is absent', async () => {
        setupConfig({ all: ['--java_out=gen', 'api.proto'] }, '${env.PROTOBUF_CODEGEN_TEST_BIN}/protoc');
        mockVscode.window.showQuickPick.mockResolvedValue('all');
        const env = jest.replaceProperty(process, 'env', { ...process.env, PROTOBUF_CODEGEN_TEST_BIN: '' });
        try {
          await manager.generateCode();
        } finally {
          env.restore();
        }
        expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(
          expect.stringContaining('PROTOBUF_CODEGEN_TEST_BIN')
        );
        expect(mockSpawn).not.toHaveBeenCalled();
      });

      it('reports synchronous startup errors as a single failed invocation', async () => {
        setupConfig({ all: ['--java_out=gen', 'api.proto'] });
        mockVscode.window.showQuickPick.mockResolvedValue('all');
        mockSpawn.mockImplementationOnce(() => {
          throw new Error('Invalid argument');
        });
        await manager.generateCode();
        expect(mockVscode.window.showErrorMessage).toHaveBeenCalledTimes(1);
        expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith('Failed to start protoc: Invalid argument');
      });
    });
  });
});
