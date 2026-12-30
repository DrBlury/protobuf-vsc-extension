import { URI } from 'vscode-uri';
import { EventEmitter } from 'events';
import { createMockVscode, createMockTextEditor, createMockChildProcess } from '../../__tests__/testUtils';

const mockVscode = createMockVscode();
const mockRegister = jest.fn(
  (_scheme: string, _provider: { provideTextDocumentContent: (uri: URI) => string | undefined }) => ({
    dispose: jest.fn(),
  })
);
Object.assign(mockVscode.workspace, { registerTextDocumentContentProvider: mockRegister });
Object.assign(mockVscode.Uri, { from: URI.from });

jest.mock('vscode', () => mockVscode, { virtual: true });

const mockSpawn = jest.fn();
jest.mock('child_process', () => ({
  spawn: mockSpawn,
}));

import { SchemaDiffManager } from '../schemaDiff';

function setupGitMock({ showStdout = 'content', showStderr = '', showExitCode = 0 } = {}): void {
  mockSpawn.mockImplementation(() => createMockChildProcess(showStdout, showStderr, showExitCode));
}

function snapshot(index = 0) {
  const uri = mockVscode.commands.executeCommand.mock.calls[index]![1] as URI;
  const [scheme, provider] = mockRegister.mock.calls[0]!;
  expect(uri.scheme).toBe(scheme);
  expect(uri.scheme).not.toBe('file');
  return { uri, read: () => provider.provideTextDocumentContent(uri) };
}

function expectGitRead(cwd: string, revisionPath: string): void {
  expect(mockSpawn).toHaveBeenCalledTimes(1);
  expect(mockSpawn).toHaveBeenCalledWith('git', ['cat-file', 'blob', revisionPath], {
    cwd,
    timeout: 15_000,
    shell: false,
  });
}

describe('SchemaDiffManager', () => {
  let manager: SchemaDiffManager;
  let mockOutputChannel: ReturnType<typeof mockVscode.window.createOutputChannel>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockSpawn.mockReset();
    mockOutputChannel = mockVscode.window.createOutputChannel();
    mockVscode.window.activeTextEditor = undefined;
    mockVscode.workspace.getWorkspaceFolder = jest.fn();
    mockVscode.commands.executeCommand.mockClear();
    mockVscode.window.showErrorMessage.mockClear();
    mockVscode.window.showInputBox.mockClear();
    manager = new SchemaDiffManager(mockOutputChannel);
  });

  describe('constructor', () => {
    it('should create an instance', () => {
      expect(manager).toBeInstanceOf(SchemaDiffManager);
    });
  });

  describe('diffSchema', () => {
    it('preserves UTF-8 characters split across Git output chunks', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('HEAD');
      const text = '// 🍁\nmessage Parcel {}';
      const bytes = Buffer.from(text);
      mockSpawn.mockImplementation(() => {
        const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
        setImmediate(() => {
          proc.stdout.emit('data', bytes.subarray(0, 4));
          proc.stdout.emit('data', bytes.subarray(4));
          proc.emit('close', 0);
        });
        return proc;
      });

      await manager.diffSchema(mockVscode.Uri.file('/linked/repo/schema with spaces.proto') as never);

      expectGitRead('/linked/repo', 'HEAD:./schema with spaces.proto');
      expect(snapshot().read()).toBe(text);
    });

    it.each(['HEAD:other.proto', '--help', 'not a revision'])('rejects invalid Git revision %s', async ref => {
      mockVscode.window.showInputBox.mockResolvedValue(ref);
      await manager.diffSchema(mockVscode.Uri.file('/test/project/schema.proto') as never);
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('Git revision'));
    });

    it('does not use a virtual document path as a local Git file', async () => {
      await manager.diffSchema(mockVscode.Uri.parse('untitled:temporary.proto') as never);
      expect(mockVscode.window.showInputBox).not.toHaveBeenCalled();
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('reports a git launch error instead of leaving the diff request pending', async () => {
      const uri = mockVscode.Uri.file('/test/project/schema.proto') as never;
      mockVscode.window.showInputBox.mockResolvedValue('HEAD');
      mockSpawn.mockImplementation(() => {
        const proc = Object.assign(new EventEmitter(), {
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
        });
        setImmediate(() => proc.emit('error', new Error('spawn git ENOENT')));
        return proc;
      });

      await manager.diffSchema(uri);

      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith('Failed to diff schema: spawn git ENOENT');
      expect(mockRegister).not.toHaveBeenCalled();
    });

    it('keeps same-name snapshots independent and releases only the closed document', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('HEAD');
      setupGitMock({ showStdout: 'message A {}' });
      await manager.diffSchema(mockVscode.Uri.file('/test/project/a/schema.proto') as never);
      setupGitMock({ showStdout: 'message B {}' });
      await manager.diffSchema(mockVscode.Uri.file('/test/project/b/schema.proto') as never);

      const first = snapshot();
      const second = snapshot(1);
      expect(first.uri.toString()).not.toBe(second.uri.toString());
      expect(first.read()).toBe('message A {}');
      expect(mockRegister).toHaveBeenCalledTimes(1);
      const closed = (mockVscode.workspace.onDidCloseTextDocument as jest.Mock).mock.calls[0][0];
      closed({ uri: URI.file('/test/project/a/schema.proto') });
      expect(first.read()).toBe('message A {}');
      closed({ uri: first.uri });
      expect(first.read()).toBeUndefined();
      expect(second.read()).toBe('message B {}');
      expect(mockRegister.mock.results[0]!.value.dispose).not.toHaveBeenCalled();
      closed({ uri: second.uri });
      expect(second.read()).toBeUndefined();
      expect(mockRegister.mock.results[0]!.value.dispose).toHaveBeenCalledTimes(1);
      expect(mockVscode.workspace.onDidCloseTextDocument.mock.results[0]!.value.dispose).toHaveBeenCalledTimes(1);
    });

    it('releases the snapshot even if VS Code cannot open the diff', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('HEAD');
      mockVscode.commands.executeCommand.mockRejectedValueOnce(new Error('Cannot open editor'));
      setupGitMock();
      await manager.diffSchema(mockVscode.Uri.file('/test/project/schema.proto') as never);
      expect(snapshot().read()).toBeUndefined();
      expect(mockRegister.mock.results[0]!.value.dispose).toHaveBeenCalledTimes(1);
      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith('Failed to diff schema: Cannot open editor');
    });

    it('uses the repository containing the file when it is nested inside the workspace repository', async () => {
      mockVscode.window.showInputBox.mockResolvedValue('HEAD');
      mockVscode.workspace.getWorkspaceFolder.mockReturnValue({ uri: { fsPath: '/test/project' } });
      setupGitMock();

      await manager.diffSchema(mockVscode.Uri.file('/test/project/nested/schema.proto') as never);

      expectGitRead('/test/project/nested', 'HEAD:./schema.proto');
    });

    it('should show error when no proto file is open and no URI provided', async () => {
      mockVscode.window.activeTextEditor = undefined;

      await manager.diffSchema();

      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith('Please open a .proto file to diff.');
    });

    it('should show error when URI is not a proto file', async () => {
      const uri = mockVscode.Uri.file('/test/file.ts') as never;

      await manager.diffSchema(uri);

      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith('Please open a .proto file to diff.');
    });

    it('should show error when active editor file is not proto', async () => {
      mockVscode.window.activeTextEditor = createMockTextEditor({
        languageId: 'typescript',
        uri: 'file:///test/file.ts',
      });

      await manager.diffSchema();

      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith('Please open a .proto file to diff.');
    });

    it('should prompt for git reference', async () => {
      const uri = mockVscode.Uri.file('/test/schema.proto') as never;
      mockVscode.window.showInputBox.mockResolvedValue(undefined);

      await manager.diffSchema(uri);

      expect(mockVscode.window.showInputBox).toHaveBeenCalledWith({
        prompt: 'Enter Git reference to compare against (e.g., HEAD~1, main, origin/main)',
        placeHolder: 'HEAD~1',
        value: 'HEAD~1',
      });
    });

    it('should return early when user cancels git reference input', async () => {
      const uri = mockVscode.Uri.file('/test/schema.proto') as never;
      mockVscode.window.showInputBox.mockResolvedValue(undefined);

      await manager.diffSchema(uri);

      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('should get file content from git at specified reference', async () => {
      const uri = mockVscode.Uri.file('/test/project/schema.proto') as never;
      mockVscode.window.showInputBox.mockResolvedValue('HEAD~1');
      mockVscode.workspace.getWorkspaceFolder.mockReturnValue({
        uri: { fsPath: '/test/project' },
      });

      setupGitMock({ showStdout: 'syntax = "proto3";' });

      await manager.diffSchema(uri);

      expectGitRead('/test/project', 'HEAD~1:./schema.proto');
    });

    it('opens the read-only historical document alongside the live file on success', async () => {
      const uri = mockVscode.Uri.file('/test/project/schema.proto') as never;
      mockVscode.window.showInputBox.mockResolvedValue('main');
      mockVscode.workspace.getWorkspaceFolder.mockReturnValue({
        uri: { fsPath: '/test/project' },
      });

      const oldContent = 'syntax = "proto2";';
      setupGitMock({ showStdout: oldContent });

      await manager.diffSchema(uri);

      const original = snapshot();
      expect(original.read()).toBe(oldContent);
      expect(original.uri.path).toMatch(/\/schema\.proto$/);
      expect(mockVscode.workspace.fs.writeFile).not.toHaveBeenCalled();

      expect(mockVscode.commands.executeCommand).toHaveBeenCalledWith(
        'vscode.diff',
        original.uri,
        uri,
        'schema.proto (main) ↔ Current'
      );
    });

    it('should keep git refs out of the snapshot path', async () => {
      const uri = mockVscode.Uri.file('/test/project/schema.proto') as never;
      mockVscode.window.showInputBox.mockResolvedValue('origin/main');
      mockVscode.workspace.getWorkspaceFolder.mockReturnValue({
        uri: { fsPath: '/test/project' },
      });

      setupGitMock({ showStdout: 'content' });

      await manager.diffSchema(uri);

      expect(snapshot().uri.path).not.toContain('origin/main');
    });

    it('should open a diff for an empty historical file', async () => {
      const uri = mockVscode.Uri.file('/test/project/schema.proto') as never;
      mockVscode.window.showInputBox.mockResolvedValue('HEAD~1');
      mockVscode.workspace.getWorkspaceFolder.mockReturnValue({
        uri: { fsPath: '/test/project' },
      });

      setupGitMock({ showStdout: '' });

      await manager.diffSchema(uri);

      expect(snapshot().read()).toBe('');
      expect(mockVscode.commands.executeCommand).toHaveBeenCalledWith(
        'vscode.diff',
        expect.anything(),
        uri,
        expect.any(String)
      );
      expect(mockVscode.window.showErrorMessage).not.toHaveBeenCalled();
    });

    it('should show error when git command fails', async () => {
      const uri = mockVscode.Uri.file('/test/project/schema.proto') as never;
      mockVscode.window.showInputBox.mockResolvedValue('nonexistent-ref');
      mockVscode.workspace.getWorkspaceFolder.mockReturnValue({
        uri: { fsPath: '/test/project' },
      });

      setupGitMock({ showStdout: '', showStderr: 'fatal: bad revision', showExitCode: 128 });

      await manager.diffSchema(uri);

      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining('Failed to diff schema:')
      );
    });

    it('should use active editor URI when no URI provided', async () => {
      const mockEditor = createMockTextEditor({
        languageId: 'proto',
        uri: 'file:///test/project/active.proto',
      });
      mockVscode.window.activeTextEditor = mockEditor;
      mockVscode.window.showInputBox.mockResolvedValue('HEAD');
      mockVscode.workspace.getWorkspaceFolder.mockReturnValue({
        uri: { fsPath: '/test/project' },
      });

      setupGitMock({ showStdout: 'content' });

      await manager.diffSchema();

      expectGitRead('/test/project', 'HEAD:./active.proto');
    });

    it('should use file directory when no workspace folder', async () => {
      const uri = mockVscode.Uri.file('/standalone/dir/schema.proto') as never;
      mockVscode.window.showInputBox.mockResolvedValue('HEAD~1');
      mockVscode.workspace.getWorkspaceFolder.mockReturnValue(undefined);

      setupGitMock();

      await manager.diffSchema(uri);

      expectGitRead('/standalone/dir', 'HEAD~1:./schema.proto');
    });

    it('should handle nested file paths relative to workspace', async () => {
      const uri = mockVscode.Uri.file('/test/project/protos/api/v1/schema.proto') as never;
      mockVscode.window.showInputBox.mockResolvedValue('HEAD~1');
      mockVscode.workspace.getWorkspaceFolder.mockReturnValue({
        uri: { fsPath: '/test/project' },
      });

      setupGitMock({ showStdout: 'content' });

      await manager.diffSchema(uri);

      expectGitRead('/test/project/protos/api/v1', 'HEAD~1:./schema.proto');
    });

    it('uses the schema directory when the workspace is a subdirectory of a monorepo', async () => {
      const uri = mockVscode.Uri.file('/test/monorepo/packages/service/schema.proto') as never;
      mockVscode.window.showInputBox.mockResolvedValue('HEAD');
      mockVscode.workspace.getWorkspaceFolder.mockReturnValue({
        uri: { fsPath: '/test/monorepo/packages/service' },
      });

      setupGitMock();

      await manager.diffSchema(uri);

      expectGitRead('/test/monorepo/packages/service', 'HEAD:./schema.proto');
    });

    it('should handle git command failure with non-zero exit code', async () => {
      const uri = mockVscode.Uri.file('/test/project/schema.proto') as never;
      mockVscode.window.showInputBox.mockResolvedValue('HEAD');
      mockVscode.workspace.getWorkspaceFolder.mockReturnValue({
        uri: { fsPath: '/test/project' },
      });

      setupGitMock({ showStdout: '', showStderr: 'fatal: not a git repository', showExitCode: 128 });

      await manager.diffSchema(uri);

      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining('Git exited with code 128')
      );
    });
  });
});
