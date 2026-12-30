import { EventEmitter } from 'events';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { ProtocCompiler } from '../protoc';

jest.mock('child_process');

const mockSpawn = spawn as jest.MockedFunction<typeof spawn>;

describe('protoc process execution', () => {
  beforeEach(() => jest.clearAllMocks());

  it('settles after one failed fallback instead of recursively creating response files', async () => {
    const responseFiles: string[] = [];
    mockSpawn.mockImplementation((_command, args) => {
      const response = args?.find(arg => arg.startsWith('@') || arg.startsWith("'@") || arg.startsWith('"@'));
      if (response) {
        responseFiles.push(response.replace(/^['"]?@/, '').replace(/['"]$/, ''));
      }
      const proc = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: jest.fn(),
      });
      setImmediate(() => {
        proc.emit('error', new Error('missing executable'));
        proc.emit('close', -2);
      });
      return proc as unknown as ReturnType<typeof spawn>;
    });
    const compiler = new ProtocCompiler();
    compiler.updateSettings({ path: 'missing-protoc-executable' });
    const result = await compiler.compileFile('/workspace/test.proto');
    expect(result.success).toBe(false);
    expect(result.stderr).toContain('missing executable');
    expect(mockSpawn).toHaveBeenCalledTimes(2);
    for (const file of responseFiles) {
      expect(fs.existsSync(file)).toBe(false);
    }
  });

  it('does not let the original failed process close discard successful fallback output', async () => {
    let calls = 0;
    mockSpawn.mockImplementation(() => {
      const first = calls++ === 0;
      const proc = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: jest.fn(),
      });
      setImmediate(() => {
        if (first) {
          proc.emit('error', new Error('ENOENT'));
          proc.emit('close', -2);
        } else {
          proc.stdout.emit('data', Buffer.from('compiled'));
          proc.emit('close', 0);
        }
      });
      return proc as unknown as ReturnType<typeof spawn>;
    });
    const result = await new ProtocCompiler().compileFile('/workspace/test.proto');
    expect(result.success).toBe(true);
    expect(result.stdout).toBe('compiled');
    expect(mockSpawn).toHaveBeenCalledTimes(2);
  });
});

describe('compiler paths and diagnostics', () => {
  let compiler: ProtocCompiler;
  let root: string;
  let child: EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'protoc workspace '));
    compiler = new ProtocCompiler();
    compiler.setWorkspaceRoot(root);
    mockSpawn.mockImplementation(() => {
      child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: jest.fn(),
      });
      return child as unknown as ReturnType<typeof spawn>;
    });
  });

  afterEach(() => {
    compiler.cancelAll();
    fs.rmSync(root, { recursive: true, force: true });
    jest.useRealTimers();
  });

  it('resolves both the configured executable and relative inputs in the workspace', async () => {
    compiler.updateSettings({ path: './bin/protoc', useAbsolutePath: true });
    const check = compiler.isAvailable();
    child.emit('close', 0);
    expect(await check).toBe(true);
    const compile = compiler.compileFile('src/schema.proto');
    child.emit('close', 0);
    await compile;
    const command = path.join(root, 'bin/protoc');
    expect(mockSpawn.mock.calls[0][0]).toBe(command);
    expect(mockSpawn.mock.calls[1][0]).toBe(command);
    expect(mockSpawn.mock.calls[1][1]).toContain(path.join(root, 'src/schema.proto'));
    expect(mockSpawn.mock.calls[1][2]).toMatchObject({ cwd: path.join(root, 'src') });
  });

  it.each([['-o', 'api.pb'], ['--descriptor_set_out', 'api.pb'], ['-oapi.pb'], ['--python_out', 'gen']])(
    'does not add a competing validation output for %s',
    async (...options: string[]) => {
      compiler.updateSettings({ options });
      const result = compiler.compileFile(path.join(root, 'api.proto'));
      child.emit('close', 0);
      await result;
      const args = mockSpawn.mock.calls[0][1]!;
      expect(args).toEqual(expect.arrayContaining(options));
      expect(args.some(arg => arg.startsWith('--descriptor_set_out='))).toBe(false);
    }
  );

  it('maps physical files to virtual imports during compilation and validation', async () => {
    compiler.updateSettings({ options: ['-Iexample=src/libs', '--python_out=gen'] });
    for (const action of ['compileFile', 'validate'] as const) {
      const result = compiler[action](path.join(root, 'src/libs/types.proto'));
      child.emit('close', 0);
      await result;
      const args = mockSpawn.mock.calls.at(-1)![1]!;
      expect(args).toContain('example/types.proto');
      expect(args.includes('--python_out=gen')).toBe(action === 'compileFile');
      expect(args).not.toContain('types.proto');
    }
  });

  it('compiles a workspace-relative source directory and excludes globs at root and nested levels', async () => {
    for (const relative of [
      'request.proto',
      'libs/types.proto',
      'test/bad.proto',
      'nested/test/bad.proto',
      'nested/api/tester/good.proto',
      'nested/api/test/bad.proto',
    ]) {
      const file = path.join(root, 'src', relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'syntax = "proto3";');
    }
    compiler.updateSettings({
      compileAllPath: 'src',
      options: ['-Iexample=src/libs'],
      excludePatterns: ['**/test/**', 'api/test'],
    });
    const pending = compiler.compileAll();
    if (mockSpawn.mock.calls.length) {
      child.emit('close', 0);
    }
    const result = await pending;
    expect(result).toMatchObject({ success: true, fileCount: 3 });
    const args = mockSpawn.mock.calls[0][1]!;
    expect(args).toEqual(
      expect.arrayContaining(['request.proto', 'example/types.proto', 'nested/api/tester/good.proto'])
    );
    expect(args.join(' ')).not.toContain('bad.proto');
  });

  it('does not compile the whole workspace when the selected subdirectory cannot be expanded', async () => {
    compiler.updateSettings({ compileAllPath: '${env:PROTOBUF_UNSET_TEST_PATH}/schemas' });
    const result = await compiler.compileAll();
    expect(result.success).toBe(false);
    expect(result.stderr).toContain('resolve');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('reports an unreadable compile-all root instead of announcing zero compiled files', async () => {
    compiler.updateSettings({ compileAllPath: 'missing' });
    const result = await compiler.compileAll();
    expect(result.success).toBe(false);
    expect(result.stderr).toContain('missing');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('reuses one response file across shell fallback and removes it after completion', async () => {
    compiler.updateSettings({ options: ['--java_out=' + 'long path '.repeat(750)] });
    const pending = compiler.compileFile('schema.proto');
    const token = mockSpawn.mock.calls[0][1]![0];
    expect(token.startsWith('@')).toBe(true);
    const file = token.slice(1);
    const args = fs.readFileSync(file, 'utf8').split('\n');
    expect(args).toContain('schema.proto');
    expect(args).toContain('--java_out=' + 'long path '.repeat(750));
    const first = child;
    first.emit('error', new Error('protoc unavailable'));
    first.emit('close', -2);
    expect(mockSpawn.mock.calls[1][1]![0].slice(1, -1)).toBe(token);
    child.emit('close', 0);
    expect((await pending).success).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('recognizes GCC and MSVS diagnostics with CRLF, drive letters and symbols named warning', async () => {
    const pending = compiler.compileFile(path.join(root, 'schema.proto'));
    child.stderr.emit(
      'data',
      Buffer.from(
        [
          'C:\\my project\\file.proto:2:5: "warning" is not defined.',
          'C:\\my project\\other.proto(8) : warning in column=10: warning: Import is unused.',
          'C:\\my project\\other.proto(9) : error in column=11: Field has no type.',
        ].join('\r\n')
      )
    );
    child.emit('close', 1);
    const result = await pending;
    expect(result.errors.slice(0, 3)).toEqual([
      expect.objectContaining({ file: 'C:\\my project\\file.proto', line: 2, column: 5, severity: 'error' }),
      expect.objectContaining({ file: 'C:\\my project\\other.proto', line: 8, column: 10, severity: 'warning' }),
      expect.objectContaining({ file: 'C:\\my project\\other.proto', line: 9, column: 11, severity: 'error' }),
    ]);
  });

  it('bounds version checks even when the process never emits close', async () => {
    jest.useFakeTimers();
    compiler.updateSettings({ timeout: 100 });
    const pending = compiler.isAvailable();
    jest.advanceTimersByTime(6000);
    expect(child.kill).toHaveBeenCalled();
    await expect(pending).resolves.toBe(false);
  });

  it('settles a timeout even when descendants keep the output streams open', async () => {
    jest.useFakeTimers();
    compiler.updateSettings({ timeout: 100 });
    const pending = compiler.compileFile('test.proto');
    jest.advanceTimersByTime(1200);
    await jest.advanceTimersByTimeAsync(0);
    const result = await Promise.race([pending, Promise.resolve(undefined)]);
    expect(result).toMatchObject({ success: false, timedOut: true });
  });
});
