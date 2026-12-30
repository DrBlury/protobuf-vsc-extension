/**
 * Protoc Integration for Protocol Buffers
 * Provides compilation and code generation capabilities
 */

import type { SpawnOptions } from 'child_process';
import { spawn } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as crypto from 'crypto';
import { parsePathMapping, splitProtoPathOptions } from '../utils/protoPaths';
import { expandWorkspaceVariables } from '../../shared/workspaceFileDiscovery';

/**
 * Maximum command line length to stay safely below OS limits.
 * Windows cmd.exe: 8191 chars limit
 * We use a conservative limit to be safe.
 * When shell: false is used, this limit doesn't apply, but we still
 * use response files for very large argument lists for reliability.
 */
const MAX_COMMAND_LINE_LENGTH = 7000;

/**
 * Default timeout for protoc execution in milliseconds.
 * Protoc should complete quickly; long runs usually indicate problems.
 */
const DEFAULT_TIMEOUT_MS = 60000; // 60 seconds

/**
 * Maximum buffer size for stdout/stderr in bytes.
 * Prevents memory issues with very large outputs.
 */
const MAX_OUTPUT_BUFFER = 10 * 1024 * 1024; // 10 MB

/**
 * Check if we're running on Windows
 */
const IS_WINDOWS = process.platform === 'win32';

/**
 * Known script file extensions that require shell execution
 */
const SCRIPT_EXTENSIONS = new Set(['.sh', '.bash', '.zsh', '.bat', '.cmd', '.ps1', '.py']);

/**
 * Check if a command path looks like a script file based on extension.
 * Scripts need shell: true to execute properly.
 */
function isScriptByExtension(commandPath: string): boolean {
  const ext = path.extname(commandPath).toLowerCase();
  return SCRIPT_EXTENSIONS.has(ext);
}

/**
 * Check if a file is a script by reading its shebang line.
 * Returns true if the file starts with #! (indicating a script interpreter).
 * This handles extensionless scripts like nanopb's protoc wrapper.
 */
function hasShebang(filePath: string): boolean {
  try {
    if (!fs.existsSync(filePath)) {
      return false;
    }

    const fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(256);
    const bytesRead = fs.readSync(fd, buffer, 0, 256, 0);
    fs.closeSync(fd);

    if (bytesRead < 2) {
      return false;
    }

    const header = buffer.toString('utf-8', 0, bytesRead);
    return header.startsWith('#!');
  } catch {
    return false;
  }
}

/**
 * Determine if a command should be run with shell: true.
 * This handles script files (by extension or shebang) that need shell execution.
 */
function needsShellExecution(commandPath: string): boolean {
  // Quick check by extension first (avoids file I/O)
  if (isScriptByExtension(commandPath)) {
    return true;
  }

  // For extensionless files or unknown extensions, check for shebang
  const ext = path.extname(commandPath).toLowerCase();
  if (ext === '' || !SCRIPT_EXTENSIONS.has(ext)) {
    // Only check shebang for absolute paths or paths with separators
    if (path.isAbsolute(commandPath) || commandPath.includes(path.sep) || commandPath.includes('/')) {
      return hasShebang(commandPath);
    }
  }

  return false;
}

function validateShellArgument(arg: string): boolean {
  const invalidPatterns = [/\0/, /\r?\n/];

  return !invalidPatterns.some(pattern => pattern.test(arg));
}

/** Validate paths without adding shell quotes: spawn already preserves argv boundaries. */
function quotePathIfNeeded(pathValue: string): string {
  if (!validateShellArgument(pathValue)) {
    throw new Error(`Invalid path argument detected: ${pathValue}`);
  }
  return pathValue;
}

function formatProtoPathArg(protoPath: string): string {
  return `--proto_path=${quotePathIfNeeded(protoPath)}`;
}

function quoteOptionIfNeeded(option: string): string {
  return quotePathIfNeeded(option);
}

/** A wrapper may have exited while descendants still hold its output pipes open. */
function terminateProcess(proc: ReturnType<typeof spawn>): void {
  try {
    proc.kill('SIGKILL');
  } catch {
    // The executable may already be gone.
  }
  proc.stdout?.destroy?.();
  proc.stderr?.destroy?.();
}

/** Quote the executable and response-file argument only when using a shell. */
function quoteShellArgument(value: string): string {
  if (IS_WINDOWS) {
    if (/["%\r\n\0]/.test(value)) {
      throw new Error('Unsupported character in Windows shell path');
    }
    return `"${value}"`;
  }
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

export interface ProtocSettings {
  path: string;
  compileOnSave: boolean;
  compileAllPath: string;
  useAbsolutePath: boolean;
  options: string[];
  /** Glob patterns or folder names to exclude from compile all (e.g., 'test', 'nanopb', 'third_party') */
  excludePatterns: string[];
  /** Timeout for protoc execution in milliseconds. Default: 60000 (60 seconds) */
  timeout?: number;
}

export interface CompilationResult {
  success: boolean;
  stdout: string;
  stderr: string;
  errors: ProtocError[];
  /** True if the process was terminated due to timeout */
  timedOut?: boolean;
  /** Execution time in milliseconds */
  executionTime?: number;
  /** Number of files compiled (only for compileAll) */
  fileCount?: number;
}

export interface ProtocError {
  file: string;
  line: number;
  column: number;
  message: string;
  severity: 'error' | 'warning';
}

const DEFAULT_SETTINGS: ProtocSettings = {
  path: 'protoc',
  compileOnSave: false,
  compileAllPath: '',
  useAbsolutePath: false,
  options: [],
  excludePatterns: [],
};

export class ProtocCompiler {
  private settings: ProtocSettings = DEFAULT_SETTINGS;
  private workspaceRoot: string = '';
  private versionCache: { version: string | null; timestamp: number; path: string } | null = null;
  private static readonly VERSION_CACHE_TTL = 300000; // 5 minutes
  private activeProcesses: Set<ReturnType<typeof spawn>> = new Set();

  updateSettings(settings: Partial<ProtocSettings>): void {
    const pathChanged = settings.path && settings.path !== this.settings.path;
    this.settings = { ...this.settings, ...settings };
    // Clear version cache if path changed
    if (pathChanged) {
      this.versionCache = null;
    }
  }

  /**
   * Cancel all running protoc processes.
   * Useful when the user cancels an operation or the extension is deactivating.
   */
  cancelAll(): void {
    for (const proc of this.activeProcesses) {
      try {
        proc.kill('SIGTERM');
      } catch {
        // Process may have already exited
      }
    }
    this.activeProcesses.clear();
  }

  /**
   * Clear the version cache, forcing a fresh check on next getVersion() call.
   */
  clearVersionCache(): void {
    this.versionCache = null;
  }

  setWorkspaceRoot(root: string): void {
    this.workspaceRoot = root;
  }

  async isAvailable(): Promise<boolean> {
    return (await this.fetchVersion(this.resolveCommand(this.settings.path))) !== null;
  }

  /**
   * Get protoc version with caching.
   * Results are cached for 5 minutes to avoid repeated subprocess calls.
   * @param forceRefresh - If true, bypasses the cache and fetches fresh version
   */
  async getVersion(forceRefresh = false): Promise<string | null> {
    const command = this.resolveCommand(this.settings.path);
    // Check cache first (unless force refresh)
    if (!forceRefresh && this.versionCache) {
      const cacheAge = Date.now() - this.versionCache.timestamp;
      if (cacheAge < ProtocCompiler.VERSION_CACHE_TTL && this.versionCache.path === command) {
        return this.versionCache.version;
      }
    }

    const version = await this.fetchVersion(command);

    // Update cache
    this.versionCache = {
      version,
      timestamp: Date.now(),
      path: command,
    };

    return version;
  }

  /**
   * Fetch protoc version from the executable (no caching).
   * Auto-detects script-based protoc and uses shell execution for them.
   */
  private async fetchVersion(
    command: string,
    useShell = IS_WINDOWS && needsShellExecution(command)
  ): Promise<string | null> {
    return new Promise(resolve => {
      const proc = spawn(command, ['--version'], { shell: useShell });
      let output = '';
      let finished = false;
      const timer = setTimeout(
        () => {
          finished = true;
          resolve(null);
          terminateProcess(proc);
        },
        Math.min(this.settings.timeout ?? DEFAULT_TIMEOUT_MS, 5000)
      );

      proc.stdout?.on('data', (data: Buffer) => {
        if (output.length < 8192) {
          output += data.toString('utf8', 0, 8192 - output.length);
        }
      });
      proc.stderr?.resume?.();
      proc.on('close', (code: number | null) => {
        clearTimeout(timer);
        if (!finished) {
          finished = true;
          const match = output.match(/libprotoc\s+([\d.]+)/);
          resolve(code === 0 ? (match?.[1] ?? output.trim()) : null);
        }
      });

      proc.on('error', () => {
        clearTimeout(timer);
        if (finished) {
          return;
        }
        finished = true;
        // An unsuccessful first launch may still emit close after the retry starts.
        if (!useShell && /^[\w.+-]+$/.test(command)) {
          resolve(this.fetchVersion(command, true));
        } else {
          resolve(null);
        }
      });
    });
  }

  /**
   * Compile a single proto file.
   * @param filePath - Absolute or relative path to the .proto file
   */
  async compileFile(filePath: string): Promise<CompilationResult> {
    // Input validation
    if (!filePath || filePath.trim() === '') {
      return {
        success: false,
        stdout: '',
        stderr: 'File path is required',
        errors: [
          {
            file: '',
            line: 0,
            column: 0,
            message: 'File path is required',
            severity: 'error',
          },
        ],
      };
    }

    if (!filePath.endsWith('.proto')) {
      return {
        success: false,
        stdout: '',
        stderr: `File must have .proto extension: ${filePath}`,
        errors: [
          {
            file: filePath,
            line: 0,
            column: 0,
            message: 'File must have .proto extension',
            severity: 'error',
          },
        ],
      };
    }

    const resolved = path.resolve(this.workspaceRoot, filePath);
    return this.compile(this.buildArgs(resolved), path.dirname(resolved));
  }

  /** Compile all files in the configured directory, relative to the workspace. */
  async compileAll(): Promise<CompilationResult> {
    const requestedRoot = this.settings.compileAllPath?.trim() || '';
    const configuredRoot = this.expandVariables(requestedRoot).trim();
    if (!configuredRoot && (!this.workspaceRoot || requestedRoot)) {
      return {
        success: false,
        stdout: '',
        stderr: requestedRoot
          ? 'Unable to resolve the configured compile directory.'
          : 'No workspace or compile directory configured',
        errors: [],
        fileCount: 0,
      };
    }
    const searchPath = path.resolve(this.workspaceRoot, configuredRoot);
    const scanErrors: string[] = [];
    const protoFiles = this.findProtoFiles(searchPath, searchPath, scanErrors);
    if (scanErrors.length) {
      return {
        success: false,
        stdout: '',
        stderr: scanErrors.join('\n'),
        errors: [],
        fileCount: 0,
      };
    }
    if (protoFiles.length === 0) {
      return {
        success: true,
        stdout: 'No .proto files found',
        stderr: '',
        errors: [],
        fileCount: 0,
      };
    }

    const args = this.buildCompilerArgs(protoFiles, searchPath);
    const result = await this.compile(args, searchPath);
    result.fileCount = protoFiles.length;
    return result;
  }

  private compile(args: string[], cwd: string): Promise<CompilationResult> {
    // protoc accepts both joined and split flags, including -o as shorthand
    // for --descriptor_set_out. Supplying a second descriptor target is an error.
    if (!args.some(arg => /^(?:--[\w-]+_out(?:=|$)|-o)/.test(arg))) {
      args.push(IS_WINDOWS ? '--descriptor_set_out=NUL' : '--descriptor_set_out=/dev/null');
    }
    return this.estimateCommandLength(args) > MAX_COMMAND_LINE_LENGTH
      ? this.runProtocWithResponseFile(args, cwd)
      : this.runProtoc(args, cwd);
  }

  private buildArgs(...files: string[]): string[] {
    return this.buildCompilerArgs(files);
  }

  /** Preserve protoc's search order and name each input as it appears in imports. */
  private buildCompilerArgs(files: string[], basePath?: string, validationOnly = false): string[] {
    const { protoPaths, otherOptions } = this.parseProtoPaths(this.settings.options);
    const includes = Array.from(protoPaths, value => parsePathMapping(value) ?? { virtual: '', actual: value });
    const coveringPath = (file: string) => includes.find(({ actual }) => this.isPathUnder(file, actual));

    const addDirectory = (dir: string) => {
      if (!protoPaths.has(dir)) {
        protoPaths.add(dir);
        includes.push({ virtual: '', actual: dir });
      }
    };
    if (basePath && !includes.some(({ actual }) => actual === basePath) && !coveringPath(basePath)) {
      addDirectory(basePath);
    }

    const inputs = files.map(file => {
      const resolved = this.normalizePath(path.resolve(this.workspaceRoot, file));
      const include = coveringPath(resolved);
      if (!include) {
        addDirectory(path.dirname(resolved));
      }
      if (this.settings.useAbsolutePath) {
        return quotePathIfNeeded(resolved);
      }
      const relative = include ? path.relative(include.actual, resolved) : path.basename(resolved);
      const virtual = path.posix.join(include?.virtual ?? '', relative.split(path.sep).join('/'));
      // A leading dash or @ is interpreted as a flag or response file by protoc.
      return quotePathIfNeeded(/^[-@]/.test(virtual) ? resolved : virtual);
    });
    const args = Array.from(protoPaths, formatProtoPathArg);
    if (!validationOnly) {
      args.push(...otherOptions.map(quoteOptionIfNeeded));
    }
    return args.concat(inputs);
  }

  /**
   * Parse proto paths from options array.
   * Returns separated proto paths and other options.
   */
  private parseProtoPaths(options: string[]): { protoPaths: Set<string>; otherOptions: string[] } {
    const { paths, other } = splitProtoPathOptions(options);
    const protoPaths = new Set<string>();
    for (const raw of paths) {
      const expanded = this.expandVariables(raw).trim();
      if (!expanded) {
        continue;
      }
      const mapping = parsePathMapping(expanded);
      const actual = this.normalizePath(path.resolve(this.workspaceRoot, mapping?.actual ?? expanded));
      protoPaths.add(mapping ? `${mapping.virtual}=${actual}` : actual);
    }
    const otherOptions = other.map(option => this.expandVariables(option));
    return { protoPaths, otherOptions };
  }

  /**
   * Estimate the total command line length for the given arguments.
   * Accounts for the protoc path, spaces between arguments, and quotes around arguments with spaces.
   */
  private estimateCommandLength(args: string[]): number {
    let length = this.settings.path.length; // protoc path
    for (const arg of args) {
      length += 1; // space separator
      // Add 2 for quotes if arg contains spaces
      length += arg.includes(' ') ? arg.length + 2 : arg.length;
    }
    return length;
  }

  /**
   * Run protoc using a response file (@argfile) to avoid command line length limits.
   * The response file contains all arguments, one per line.
   */
  private async runProtocWithResponseFile(args: string[], cwd: string, useShell = false): Promise<CompilationResult> {
    // Create a temporary response file with cryptographically secure random name
    const tempDir = os.tmpdir();
    const randomName = crypto.randomBytes(16).toString('hex');
    const responseFilePath = path.join(tempDir, `protoc-${randomName}.txt`);

    try {
      // protoc response files contain one literal argument per line, without shell quoting.
      const responseContent = args.map(quotePathIfNeeded).join('\n');
      fs.writeFileSync(responseFilePath, responseContent, { encoding: 'utf-8', mode: 0o600 });
      const result = await this.runProtoc([`@${responseFilePath}`], cwd, useShell);

      return result;
    } finally {
      // Secure cleanup of response file
      try {
        if (fs.existsSync(responseFilePath)) {
          fs.unlinkSync(responseFilePath);
        }
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  /**
   * Validate a proto file without generating output
   */
  async validate(filePath: string): Promise<CompilationResult> {
    const resolved = path.resolve(this.workspaceRoot, filePath);
    return this.compile(this.buildCompilerArgs([resolved], undefined, true), path.dirname(resolved));
  }

  /**
   * Check if a file path is under a directory path.
   * Returns true if filePath is inside dirPath.
   */
  private isPathUnder(filePath: string, dirPath: string): boolean {
    const normalizedFile = this.normalizePath(filePath);
    const normalizedDir = this.normalizePath(dirPath);

    if (!normalizedFile || !normalizedDir) {
      return false;
    }

    // File must start with dir path followed by a separator
    // Or be exactly equal (for the case where file is in the proto_path root)
    const relative = path.relative(normalizedDir, normalizedFile);

    // If relative path starts with '..', the file is not under the directory
    return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  }

  /**
   * Normalize a path for consistent comparison across platforms.
   * - Resolves to absolute path
   * - Removes trailing slashes
   * - On Windows, normalizes drive letter case
   */
  private normalizePath(inputPath: string): string {
    if (!inputPath || inputPath.trim() === '') {
      return '';
    }

    let normalized = path.resolve(inputPath);

    // Remove trailing slashes (but keep root slash on Unix or drive root on Windows)
    while (
      normalized.length > path.parse(normalized).root.length &&
      (normalized.endsWith('/') || normalized.endsWith('\\'))
    ) {
      normalized = normalized.slice(0, -1);
    }

    // On Windows, normalize drive letter to uppercase for consistent comparison
    if (IS_WINDOWS && /^[a-z]:/.test(normalized)) {
      normalized = normalized[0]!.toUpperCase() + normalized.slice(1);
    }

    return normalized;
  }

  private expandVariables(value: string): string {
    return expandWorkspaceVariables(value, this.workspaceRoot).replace(/\$\{config\.(\w+)\}/g, '');
  }

  private async runProtoc(args: string[], cwd: string, useShell = false): Promise<CompilationResult> {
    const startTime = Date.now();
    const timeout = this.settings.timeout ?? DEFAULT_TIMEOUT_MS;

    // Executable shebang scripts run directly on POSIX. Windows batch files require cmd.exe.
    if (!useShell && IS_WINDOWS && /\.(cmd|bat)$/i.test(this.settings.path)) {
      return this.runProtocWithShell(args, cwd);
    }

    return new Promise(resolve => {
      // Resolve the command path - avoid shell: true to bypass command line length limits
      // shell: true on Windows uses cmd.exe which has an 8191 char limit
      const executable = this.resolveCommand(this.settings.path);
      const command = useShell ? quoteShellArgument(executable) : executable;

      const options: SpawnOptions = {
        cwd,
        // Avoid shell: true to bypass Windows command line length limits
        // This requires the command to be a direct path to an executable
        shell: useShell,
      };

      const proc = spawn(command, useShell ? args.map(quoteShellArgument) : args, options);
      this.activeProcesses.add(proc);

      let stdout = '';
      let stderr = '';
      let stdoutTruncated = false;
      let stderrTruncated = false;
      let timedOut = false;
      let settled = false;

      // Set up timeout
      let forceKillTimeout: NodeJS.Timeout | undefined;
      const timeoutId = setTimeout(() => {
        timedOut = true;
        // Bound the caller's wait even if Node never receives a close event.
        forceKillTimeout = setTimeout(() => {
          terminateProcess(proc);
          finish(null);
        }, 1000);
        try {
          proc.kill('SIGTERM');
        } catch {
          finish(null);
        }
      }, timeout);

      proc.stdout?.on('data', (data: Buffer) => {
        if (stdout.length < MAX_OUTPUT_BUFFER) {
          stdout += data.toString('utf8');
          if (stdout.length >= MAX_OUTPUT_BUFFER) {
            stdoutTruncated = true;
            stdout = stdout.slice(0, MAX_OUTPUT_BUFFER);
          }
        }
      });

      proc.stderr?.on('data', (data: Buffer) => {
        if (stderr.length < MAX_OUTPUT_BUFFER) {
          stderr += data.toString('utf8');
          if (stderr.length >= MAX_OUTPUT_BUFFER) {
            stderrTruncated = true;
            stderr = stderr.slice(0, MAX_OUTPUT_BUFFER);
          }
        }
      });

      const cleanup = () => {
        clearTimeout(timeoutId);
        if (forceKillTimeout) {
          clearTimeout(forceKillTimeout);
        }
        this.activeProcesses.delete(proc);
      };

      const finish = (code: number | null) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        const executionTime = Date.now() - startTime;

        if (timedOut) {
          resolve({
            success: false,
            stdout,
            stderr: stderr + `\nProcess timed out after ${timeout}ms`,
            errors: [
              {
                file: '',
                line: 0,
                column: 0,
                message: `Protoc timed out after ${timeout}ms. Consider increasing timeout or checking for issues.`,
                severity: 'error',
              },
            ],
            timedOut: true,
            executionTime,
          });
          return;
        }

        const errors = this.parseErrors(stderr);

        // Add truncation warnings if needed
        if (stdoutTruncated || stderrTruncated) {
          errors.push({
            file: '',
            line: 0,
            column: 0,
            message: `Output was truncated (exceeded ${MAX_OUTPUT_BUFFER / 1024 / 1024}MB limit)`,
            severity: 'warning',
          });
        }

        resolve({
          success: code === 0,
          stdout,
          stderr,
          errors,
          executionTime,
        });
      };
      proc.on('close', finish);

      proc.on('error', (err: Error) => {
        if (settled || timedOut) {
          return;
        }
        settled = true;
        cleanup();

        // If spawn fails without shell, try with shell as fallback
        // This handles cases where the command is a shell alias or script
        if (!options.shell) {
          resolve(this.runProtocWithShell(args, cwd));
          return;
        }

        resolve({
          success: false,
          stdout: '',
          stderr: err.message,
          errors: [
            {
              file: '',
              line: 0,
              column: 0,
              message: `Failed to run protoc: ${err.message}`,
              severity: 'error',
            },
          ],
          executionTime: Date.now() - startTime,
        });
      });
    });
  }

  /** Resolve paths from the workspace for both probes and compilation, leaving bare commands for PATH lookup. */
  private resolveCommand(command: string): string {
    if (this.workspaceRoot && !path.isAbsolute(command) && (command.includes(path.sep) || command.includes('/'))) {
      return path.resolve(this.workspaceRoot, command);
    }
    return command;
  }

  /**
   * Fallback: run protoc with shell: true for cases where shell-less execution fails.
   * Uses response file to avoid command line length limits.
   */
  private async runProtocWithShell(args: string[], cwd: string): Promise<CompilationResult> {
    // Always use response file when falling back to shell to avoid length limits
    if (args.length === 1 && args[0]?.startsWith('@')) {
      // protoc only expands response files at the outermost argv level.
      return this.runProtoc(args, cwd, true);
    }
    return this.runProtocWithResponseFile(args, cwd, true);
  }

  /**
   * Analyze stderr to provide helpful suggestions for common errors
   */
  private analyzeErrorsForSuggestions(stderr: string): string | undefined {
    // Check for missing import errors (Google well-known types)
    if (stderr.includes('google/protobuf/') && stderr.includes('not found')) {
      return 'Missing Google well-known types. Add --proto_path pointing to your protoc include directory (e.g., /usr/local/include or /opt/homebrew/include) in protobuf.protoc.options';
    }

    if (stderr.includes('google/type/') && stderr.includes('not found')) {
      return 'Missing Google common types (google/type/*). These require googleapis. Either use buf with BSR dependencies, or download googleapis and add --proto_path to its location';
    }

    if (stderr.includes('google/api/') && stderr.includes('not found')) {
      return 'Missing Google API types (google/api/*). These require googleapis. Either use buf with BSR dependencies (buf.build/googleapis/googleapis), or download from https://github.com/googleapis/googleapis';
    }

    // Check for generic import not found
    if (stderr.includes('not found') || stderr.includes('File not found')) {
      return 'Import file not found. Check that --proto_path in protobuf.protoc.options covers all your proto source directories';
    }

    // Check for type not defined errors
    if (stderr.includes('is not defined') || stderr.includes('not defined in')) {
      return 'Type not found. Ensure all required .proto files are imported and --proto_path settings are correct';
    }

    return undefined;
  }

  private parseErrors(stderr: string): ProtocError[] {
    const errors: ProtocError[] = [];
    const lines = stderr.split(/\r?\n/);

    // Protoc error format: file:line:column: message
    // Or sometimes: file:line: message
    const errorRegex = /^(.+?):(\d+)(?::(\d+))?:\s*(.+)$/;

    const msvsRegex = /^(.+?)\((\d+)\)\s*:\s*(error|warning) in column=(\d+):\s*(.+)$/i;
    for (const line of lines) {
      const msvs = line.match(msvsRegex);
      if (msvs) {
        errors.push({
          file: msvs[1]!.trim(),
          line: Number(msvs[2]),
          column: Number(msvs[4]),
          message: msvs[5]!.trim(),
          severity: msvs[3]!.toLowerCase() === 'warning' ? 'warning' : 'error',
        });
        continue;
      }
      const match = line.match(errorRegex);
      if (match) {
        const [, file, lineStr, colStr, message] = match;
        errors.push({
          file: file!.trim(),
          line: parseInt(lineStr!, 10),
          column: colStr ? parseInt(colStr, 10) : 1,
          message: message!.trim(),
          severity: /^warning\s*:/i.test(message!) ? 'warning' : 'error',
        });
      }
    }

    // If we found errors, check if we can add a helpful suggestion
    if (errors.length > 0) {
      const suggestion = this.analyzeErrorsForSuggestions(stderr);
      if (suggestion) {
        errors.push({
          file: '',
          line: 0,
          column: 0,
          message: `💡 Tip: ${suggestion}`,
          severity: 'warning',
        });
      }
    }

    return errors;
  }

  private findProtoFiles(dir: string, basePath?: string, scanErrors?: string[]): string[] {
    const files: string[] = [];
    const rootPath = basePath || dir;

    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
          // Skip hidden dirs and node_modules
          if (entry.name.startsWith('.') || entry.name === 'node_modules') {
            continue;
          }
          // Check if directory matches any exclude pattern
          if (this.isExcluded(fullPath, entry.name, rootPath)) {
            continue;
          }
          files.push(...this.findProtoFiles(fullPath, rootPath, scanErrors));
        } else if (entry.isFile() && entry.name.endsWith('.proto')) {
          // Check if file matches any exclude pattern
          if (!this.isExcluded(fullPath, entry.name, rootPath)) {
            files.push(fullPath);
          }
        }
      }
    } catch (error) {
      scanErrors?.push('Could not read proto directory ' + dir + ': ' + String(error));
    }

    return files;
  }

  /**
   * Check if a path should be excluded based on exclude patterns.
   * Supports:
   * - Simple folder names: 'nanopb', 'test'
   * - Glob-like patterns with wildcards
   * - Path segments: 'nanopb/tests' (matches paths starting with or containing this segment)
   */
  private isExcluded(fullPath: string, name: string, rootPath: string): boolean {
    if (this.settings.excludePatterns.length === 0) {
      return false;
    }

    const relativePath = path.relative(rootPath, fullPath).split(path.sep).join('/');

    for (const pattern of this.settings.excludePatterns) {
      // Simple name match (e.g., 'nanopb' matches any folder named 'nanopb')
      if (pattern === name) {
        return true;
      }

      // Check if pattern appears as a path segment
      const segments = relativePath.split('/');
      if (segments.includes(pattern)) {
        return true;
      }

      // Check if pattern is a multi-segment path (e.g., 'nanopb/tests')
      // This should match if the relativePath starts with or contains this path prefix
      if (/[\\/]/.test(pattern) && !/[*?]/.test(pattern)) {
        // Normalize pattern separators
        const normalizedPattern = pattern.split(/[/\\]/).join('/');
        // Check if path starts with or contains the pattern as a path prefix
        if (
          relativePath.startsWith(normalizedPattern + '/') ||
          relativePath === normalizedPattern ||
          relativePath.includes('/' + normalizedPattern + '/') ||
          relativePath.endsWith('/' + normalizedPattern)
        ) {
          return true;
        }
      }

      // Glob-like pattern matching
      if (this.matchGlobPattern(relativePath, pattern)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Simple glob pattern matching.
   * Supports: * (any chars except /), ** (any chars including /), ? (single char)
   */
  private matchGlobPattern(path: string, pattern: string): boolean {
    // A **/ segment can consume zero directories, including at the root.
    const regexPattern = pattern
      .replace(/\\/g, '/')
      .replace(/[.+^{}$()|[\]\\]/g, '\\$&')
      .replace(/\*\*\/|\*\*|\*|\?/g, token => {
        if (token === '**/') {
          return '(?:.*/)?';
        }
        if (token === '**') {
          return '.*';
        }
        return token === '*' ? '[^/]*' : '[^/]';
      });

    try {
      const regex = new RegExp(`^${regexPattern}$`, 'i');
      return regex.test(path);
    } catch {
      return false;
    }
  }
}

export const protocCompiler = new ProtocCompiler();
