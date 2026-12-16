import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { needsShellExecution, probeToolVersion } from '../toolVersion';

const mockSpawn = jest.fn();
let mockPlatform = process.platform;
jest.mock('os', () => ({ ...jest.requireActual('os'), platform: () => mockPlatform }));
jest.mock('child_process', () => ({ spawn: (...args: unknown[]) => mockSpawn(...args) }));

function child() {
  return Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: jest.fn(),
  });
}

describe('tool version probe', () => {
  beforeEach(() => {
    mockSpawn.mockReset();
    mockPlatform = process.platform;
  });
  afterEach(() => jest.useRealTimers());

  it('probes a real wrapper in a path containing punctuation and spaces', async () => {
    mockSpawn.mockImplementation(jest.requireActual('child_process').spawn);
    const dir = fs.mkdtempSync(path.join(tmpdir(), "protoc's tools & helpers "));
    const win = process.platform === 'win32';
    const file = path.join(dir, win ? 'protoc.cmd' : 'protoc');
    try {
      const script = win
        ? '@echo off\r\nif not "%~1"=="--version" exit /b 2\r\necho libprotoc 3.0\r\n'
        : '#!/bin/sh\n[ "$#" = 1 ] && [ "$1" = "--version" ] || exit 2\nprintf "libprotoc 3.0\\n"\n';
      fs.writeFileSync(file, script, { mode: 0o755 });
      expect(needsShellExecution(file)).toBe(true);
      await expect(probeToolVersion(file)).resolves.toBe('libprotoc 3.0');
      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(mockSpawn.mock.calls[0][2].shell).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('waits for the PATH fallback after a failed launch emits both error and close', async () => {
    mockPlatform = 'darwin';
    const direct = child(),
      retry = child();
    mockSpawn.mockReturnValueOnce(direct).mockReturnValueOnce(retry);
    const result = probeToolVersion('protoc');
    direct.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' }));
    direct.emit('close', -2);
    await Promise.resolve();
    expect(mockSpawn).toHaveBeenCalledTimes(2);
    expect(mockSpawn).toHaveBeenLastCalledWith(
      '/bin/sh',
      ['-c', 'exec "$@"', 'protobuf-version', 'protoc', '--version'],
      expect.objectContaining({ shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
    );
    retry.stdout.write(' \n');
    retry.stderr.write('libprotoc 32.0\r\nextra details');
    retry.emit('close', 0);
    await expect(result).resolves.toBe('libprotoc 32.0');
  });

  it.each(['/workspace/tools here/protoc', 'protoc wrapper', 'protoc;other', 'C:\\tools\\protoc.exe'])(
    'never retries a path or compound command through a shell: %s',
    async command => {
      mockPlatform = 'linux';
      const proc = child();
      mockSpawn.mockReturnValue(proc);
      const result = probeToolVersion(command);
      proc.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' }));
      await expect(result).resolves.toBeUndefined();
      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(mockSpawn).toHaveBeenCalledWith(command, ['--version'], expect.objectContaining({ shell: false }));
    }
  );

  it('never retries a normal nonzero exit, an empty reply or a permissions error', async () => {
    for (const reason of ['failure', 'empty', 'access']) {
      const proc = child();
      mockSpawn.mockReturnValueOnce(proc);
      const result = probeToolVersion('buf');
      if (reason === 'access') {
        proc.emit('error', Object.assign(new Error('denied'), { code: 'EACCES' }));
      }
      if (reason === 'failure') {
        proc.stderr.write('bad option');
      }
      proc.emit('close', reason === 'failure' ? 1 : 0);
      await expect(result).resolves.toBeUndefined();
    }
    expect(mockSpawn).toHaveBeenCalledTimes(3);
  });

  it('bounds time and output even when a wrapper never closes its streams', async () => {
    jest.useFakeTimers();
    const stalled = child();
    mockSpawn.mockReturnValueOnce(stalled);
    const result = probeToolVersion('protolint');
    jest.advanceTimersByTime(5000);
    await expect(result).resolves.toBeUndefined();
    expect(stalled.kill).toHaveBeenCalledWith('SIGKILL');
    expect(stalled.stdout.destroyed).toBe(true);
    expect(stalled.stderr.destroyed).toBe(true);
    const noisy = child();
    mockSpawn.mockReturnValueOnce(noisy);
    const version = probeToolVersion('buf');
    noisy.stdout.write('x'.repeat(100000));
    noisy.emit('close', 0);
    await expect(version).resolves.toHaveLength(8192);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('passes Windows batch wrappers separately from the fixed cmd instruction', async () => {
    mockPlatform = 'win32';
    const file = 'C:\\Tools & More\\protoc.cmd';
    const proc = child();
    mockSpawn.mockReturnValue(proc);
    const result = probeToolVersion(file);
    const [executable, args, options] = mockSpawn.mock.calls[0];
    expect(executable).toBe(process.env.ComSpec || 'cmd.exe');
    expect(args.join(' ')).not.toContain(file);
    expect(options.shell).toBe(false);
    expect(options.windowsVerbatimArguments).toBe(true);
    expect(options.env.PROTOBUF_VERSION_TOOL).toBe(file);
    proc.stdout.write('1.0');
    proc.emit('close', 0);
    await expect(result).resolves.toBe('1.0');
  });
});
