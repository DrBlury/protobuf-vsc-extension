import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createMockVscode } from '../../__tests__/testUtils';

const mockVscode = createMockVscode();
jest.mock('vscode', () => mockVscode, { virtual: true });
jest.mock('../toolVersion', () => ({ probeToolVersion: jest.fn() }));
jest.unmock('../../utils/fsUtils');

import { AutoDetector } from '../autoDetector';
import { DependencySuggestionProvider } from '../dependencySuggestion';
import { probeToolVersion } from '../toolVersion';

describe('workspace tool detection', () => {
  let root: string;
  let project: string;
  let detector: AutoDetector;
  const output = mockVscode.window.createOutputChannel();
  const settings = new Map<string, unknown>();
  const file = (name: string) => mockVscode.Uri.file(name);

  beforeEach(async () => {
    jest.clearAllMocks();
    settings.clear();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'protobuf tools '));
    project = path.join(root, 'second', 'module');
    await fs.mkdir(path.join(root, 'first'));
    await fs.mkdir(path.join(project, 'src'), { recursive: true });
    const active = { uri: file(path.join(root, 'second')) };
    mockVscode.workspace.workspaceFolders = [{ uri: file(path.join(root, 'first')) }, active];
    mockVscode.workspace.getWorkspaceFolder.mockReturnValue(active);
    mockVscode.window.activeTextEditor = {
      document: { uri: file(path.join(project, 'src', 'main.proto')), languageId: 'proto' },
    };
    mockVscode.workspace.fs.stat.mockImplementation(async ({ fsPath }) => {
      if (!fsPath.startsWith(root + path.sep)) {
        throw new Error('Outside fixture');
      }
      return fs.stat(fsPath);
    });
    mockVscode.workspace.fs.readFile.mockImplementation(async ({ fsPath }) => {
      if (!fsPath.startsWith(root + path.sep)) {
        throw new Error('Outside fixture');
      }
      return fs.readFile(fsPath);
    });
    (mockVscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
      get: (name: string, fallback: unknown) => settings.get(name) ?? fallback,
    });
    jest.mocked(probeToolVersion).mockResolvedValue(undefined);
    detector = new AutoDetector({ globalStorageUri: file(path.join(root, 'tools')) } as never, output);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('uses the nearest active project configuration without taking preferences from another workspace', async () => {
    await fs.writeFile(path.join(root, 'first', 'buf.yaml'), 'version: v2\n');
    await fs.writeFile(path.join(project, '.protolint.yml'), 'lint: {}\n');
    await fs.writeFile(path.join(project, '_clang-format'), 'BasedOnStyle: Google\n');
    await fs.writeFile(path.join(root, 'second', 'api-linter.yaml'), '[]\n');
    await fs.writeFile(path.join(root, 'buf.work.yaml'), 'version: v1\n');
    expect(await detector.detectTools()).toMatchObject({
      bufYamlFound: false,
      bufWorkYamlFound: false,
      protolintConfigFound: true,
      clangFormatConfigFound: true,
      apiLinterConfigFound: true,
    });
  });

  it('honors startup opt-out even if the preference changed while the timer was pending', async () => {
    settings.set('autoDetection.enabled', false);
    await detector.detectAndPrompt();
    expect(probeToolVersion).not.toHaveBeenCalled();
    await detector.detectAndPrompt('manual');
    expect(mockVscode.window.showInformationMessage).toHaveBeenCalledWith('No protobuf tools detected.');
  });

  it('respects opt-out during a running scan and still allows manual results', async () => {
    jest.mocked(probeToolVersion).mockImplementation(async command => (command === 'buf' ? '1.0' : undefined));
    const scan = detector.detectAndPrompt();
    settings.set('autoDetection.enabled', false);
    await scan;
    expect(mockVscode.window.showInformationMessage).not.toHaveBeenCalled();
    await detector.detectAndPrompt('manual');
    expect(mockVscode.window.showInformationMessage).toHaveBeenCalledTimes(1);
  });

  it('avoids concurrent prompts, includes protoc in the summary, and allows a later manual retry', async () => {
    const binary = path.join(root, 'tools', 'bin', process.platform === 'win32' ? 'protoc.exe' : 'protoc');
    await fs.mkdir(path.dirname(binary), { recursive: true });
    await fs.writeFile(binary, 'fixture');
    jest
      .mocked(probeToolVersion)
      .mockImplementation(async command => (command === binary ? 'libprotoc 28.1' : undefined));
    const manual = () => detector.detectAndPrompt('manual');
    await Promise.all([detector.detectAndPrompt(), manual()]);
    expect(mockVscode.window.showInformationMessage).toHaveBeenCalledTimes(1);
    expect(mockVscode.window.showInformationMessage.mock.calls[0]?.[0]).toContain('protoc (libprotoc 28.1)');
    await manual();
    expect(mockVscode.window.showInformationMessage).toHaveBeenCalledTimes(2);
  });

  it('does not prompt for disabled automatic suggestions, unrelated filenames or already configured dependencies', async () => {
    const suggestions = new DependencySuggestionProvider(output);
    const uri = file(path.join(project, 'src', 'main.proto'));
    settings.set('dependencySuggestion.enabled', false);
    await suggestions.suggestDependencies(['google/api/annotations.proto'], uri as never);
    settings.set('dependencySuggestion.enabled', true);
    await suggestions.suggestDependencies(['validate/validate.proto.local'], uri as never);
    await fs.writeFile(path.join(project, 'buf.yaml'), 'version: v2\ndeps: [buf.build/googleapis/googleapis:v1]\n');
    await suggestions.suggestDependencies(['google/api/annotations.proto'], uri as never);
    expect(mockVscode.window.showInformationMessage).not.toHaveBeenCalled();
  });

  it('keeps manual suggestions interactive and clears pending choices after dismissal', async () => {
    const suggestions = new DependencySuggestionProvider(output);
    const uri = file(path.join(project, 'src', 'main.proto'));
    settings.set('dependencySuggestion.enabled', false);
    await fs.writeFile(path.join(project, 'buf.yaml'), 'version: v2\n');
    mockVscode.window.showInformationMessage.mockImplementationOnce(async () => {
      expect(suggestions.getPendingSuggestions(uri.toString())).toMatchObject([
        { module: 'buf.build/grpc/grpc', description: 'gRPC health checking' },
      ]);
      return 'Ignore';
    });
    await suggestions.suggestDependencies(['grpc/health/v1/health.proto'], uri as never, 'manual');
    expect(mockVscode.window.showInformationMessage).toHaveBeenCalledTimes(1);
    expect(suggestions.getPendingSuggestions(uri.toString())).toEqual([]);
    expect(mockVscode.workspace.fs.writeFile).not.toHaveBeenCalled();
  });
});
