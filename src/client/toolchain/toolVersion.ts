import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const timeoutMs = 5000;
const maxOutput = 8192;
const missing = Symbol('command not found');
const scripts = new Set(['.sh', '.bash', '.zsh', '.bat', '.cmd', '.ps1', '.py']);

// Identify extensionless wrappers such as nanopb's protoc. Use only a fixed
// set of interpreter names, never the shebang itself as a command string.
function scriptKind(command: string): string | undefined {
  const ext = path.extname(command).toLowerCase();
  if (scripts.has(ext)) {
    return ext;
  }
  if (!/[\\/]/.test(command)) {
    return undefined;
  }
  try {
    if (!fs.statSync(command).isFile()) {
      return undefined;
    }
    const fd = fs.openSync(command, 'r');
    try {
      const header = Buffer.alloc(256);
      const length = fs.readSync(fd, header, 0, header.length, 0);
      const line = header.toString('utf8', 0, length).split(/\r?\n/, 1)[0]!;
      if (!line.startsWith('#!')) {
        return undefined;
      }
      const program = line.match(/(?:^#!\s*|[\\/\s])(python(?:[23](?:\.\d+)?)?|sh|bash|zsh|node)(?:\s|$)/)?.[1];
      return program?.startsWith('python') ? '.py' : program ? '.' + program : 'script';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

// Retain the public script-detection helper. Executable wrappers on Unix are
// launched directly so the kernel selects the interpreter in the shebang.
export function needsShellExecution(command: string): boolean {
  return scriptKind(command) !== undefined;
}

interface Probe {
  file: string;
  args: string[];
  batch?: string;
}

function batchProbe(command: string): Probe {
  // /d disables AutoRun and /v:off disables delayed expansion. Keep the path
  // out of the command text, even for an installation folder with spaces.
  return {
    file: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/v:off', '/s', '/c', '""%PROTOBUF_VERSION_TOOL%" --version"'],
    batch: command,
  };
}

function windowsProbe(command: string): Probe {
  const kind = scriptKind(command);
  switch (kind) {
    case '.cmd':
    case '.bat':
      return batchProbe(command);
    case '.ps1':
      return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-File', command, '--version'] };
    case '.py':
      return { file: 'py.exe', args: [command, '--version'] };
    case '.node':
      return { file: 'node.exe', args: [command, '--version'] };
    case '.sh':
    case '.bash':
    case '.zsh':
      return { file: kind.slice(1), args: [command, '--version'] };
    default:
      return { file: command, args: ['--version'] };
  }
}

function run({ file, args, batch }: Probe): Promise<string | typeof missing | undefined> {
  return new Promise(resolve => {
    const child = spawn(file, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(batch && { windowsVerbatimArguments: true, env: { ...process.env, PROTOBUF_VERSION_TOOL: batch } }),
    });
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => {
      // A wrapper can exit with its output handles still open in a child.
      // Bound the caller's wait even if no close event arrives.
      resolve(undefined);
      child.kill('SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
    }, timeoutMs);
    child.stdout.on('data', (data: Buffer) => {
      if (stdout.length < maxOutput) {
        stdout += data.toString('utf8', 0, maxOutput - stdout.length);
      }
    });
    child.stderr.on('data', (data: Buffer) => {
      if (stderr.length < maxOutput) {
        stderr += data.toString('utf8', 0, maxOutput - stderr.length);
      }
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timeout);
      resolve(err.code === 'ENOENT' ? missing : undefined);
    });
    child.on('close', code => {
      clearTimeout(timeout);
      const output = stdout.trim() || stderr.trim();
      resolve(code === 0 && output ? output.split(/\r?\n/, 1)[0] : undefined);
    });
  });
}

export async function probeToolVersion(command: string): Promise<string | undefined> {
  const windows = os.platform() === 'win32';
  if (!command || /[\r\n]/.test(command) || command.includes('\0') || (windows && command.includes('"'))) {
    return undefined;
  }
  try {
    const direct = windows ? windowsProbe(command) : { file: command, args: ['--version'] };
    const value = await run(direct);
    if (value !== missing) {
      return value;
    }
    // Only retry a missing bare executable. The first child's subsequent
    // close event cannot settle the independent fallback probe.
    if (direct.file !== command || !/^[a-zA-Z0-9][a-zA-Z0-9_.+-]*$/.test(command)) {
      return undefined;
    }
    const fallback = windows
      ? batchProbe(command)
      : { file: '/bin/sh', args: ['-c', 'exec "$@"', 'protobuf-version', command, '--version'] };
    const result = await run(fallback);
    return result === missing ? undefined : result;
  } catch {
    // Invalid paths and synchronous launch errors make this candidate unavailable.
    return undefined;
  }
}
