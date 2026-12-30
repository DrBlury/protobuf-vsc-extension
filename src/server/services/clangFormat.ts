/**
 * clang-format Integration for Protocol Buffers
 * Uses clang-format for code formatting when available
 */

import type { SpawnOptions } from 'child_process';
import { spawn } from 'child_process';
import type { TextEdit, Range } from 'vscode-languageserver/node';
import * as path from 'path';
import { URI } from 'vscode-uri';
import { logger } from '../utils/logger';

/**
 * Split text into lines, handling both CRLF (\r\n) and LF (\n) line endings.
 */
function splitLines(text: string): string[] {
  return text.split('\n').map(line => (line.endsWith('\r') ? line.slice(0, -1) : line));
}

/**
 * Convert an LSP position (UTF-16 code units) to a UTF-8 byte offset for clang-format.
 */
function toUtf8Offset(lines: string[], line: number, character: number, newlineLength: number): number {
  if (lines.length === 0) {
    return 0;
  }

  const clampedLine = Math.max(0, Math.min(line, lines.length - 1));
  let offset = 0;

  for (let i = 0; i < clampedLine; i++) {
    offset += Buffer.byteLength(lines[i] || '', 'utf8') + newlineLength;
  }

  const lineText = lines[clampedLine] || '';
  const clampedCharacter = Math.max(0, Math.min(character, lineText.length));
  offset += Buffer.byteLength(lineText.slice(0, clampedCharacter), 'utf8');

  return offset;
}

export interface ClangFormatSettings {
  enabled: boolean;
  path: string;
  style: string;
  fallbackStyle: string;
  configPath?: string;
}

const DEFAULT_SETTINGS: ClangFormatSettings = {
  enabled: false,
  path: 'clang-format',
  style: 'file',
  fallbackStyle: 'Google',
  configPath: '',
};

export class ClangFormatProvider {
  private settings: ClangFormatSettings = DEFAULT_SETTINGS;

  updateSettings(settings: Partial<ClangFormatSettings>): void {
    this.settings = { ...this.settings, ...settings };
  }

  /**
   * Check if clang-format is available
   */
  async isAvailable(): Promise<boolean> {
    if (!this.settings.enabled) {
      return false;
    }

    return new Promise(resolve => {
      logger.verbose(`Checking clang-format availability via "${this.settings.path}" --version`);
      const proc = spawn(this.settings.path, ['--version'], { timeout: 5000, stdio: 'ignore' });

      proc.on('close', (code: number | null) => resolve(code === 0));
      proc.on('error', err => {
        logger.warn(
          `clang-format availability check failed for path "${this.settings.path}": ${err instanceof Error ? err.message : String(err)}`
        );
        resolve(false);
      });
    });
  }

  /**
   * Get clang-format version
   */
  async getVersion(): Promise<string | null> {
    return new Promise(resolve => {
      logger.verbose(`Requesting clang-format version via "${this.settings.path}" --version`);
      const proc = spawn(this.settings.path, ['--version'], { timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });

      let output = '';
      proc.stdout?.on('data', (data: Buffer) => {
        output += data.toString('utf8');
      });

      proc.on('close', code => {
        if (code === 0) {
          // Parse version from output like "clang-format version 14.0.0"
          const match = output.match(/version\s+([\d.]+)/);
          resolve(match ? match[1]! : output.trim());
        } else {
          resolve(null);
        }
      });

      proc.on('error', err => {
        logger.warn(
          `Unable to read clang-format version from "${this.settings.path}": ${err instanceof Error ? err.message : String(err)}`
        );
        resolve(null);
      });
    });
  }

  /**
   * Format a document using clang-format
   */
  async formatDocument(text: string, filePath?: string): Promise<TextEdit[]> {
    if (!this.settings.enabled) {
      return [];
    }

    const formatted = await this.runClangFormat(text, filePath);

    if (formatted === null || formatted === text) {
      return [];
    }

    const lines = splitLines(text);
    return [
      {
        range: {
          start: { line: 0, character: 0 },
          end: { line: lines.length - 1, character: lines[lines.length - 1]!.length },
        },
        newText: formatted,
      },
    ];
  }

  /**
   * Format a range using clang-format
   * Returns null if disabled or failed, empty array if no changes needed, or edits if changes needed
   */
  async formatRange(text: string, range: Range, filePath?: string): Promise<TextEdit[] | null> {
    if (!this.settings.enabled) {
      return null;
    }

    // Keep each line's original CR so mixed LF/CRLF documents retain exact byte offsets.
    const offsetLines = text.split('\n');

    const lines = splitLines(text);

    // clang-format expects UTF-8 byte offsets. LSP positions are UTF-16 code units.
    const offset = toUtf8Offset(offsetLines, range.start.line, range.start.character, 1);
    const endOffset = toUtf8Offset(offsetLines, range.end.line, range.end.character, 1);
    const length = Math.max(0, endOffset - offset);

    const formatted = await this.runClangFormat(text, filePath, offset, length);

    if (formatted === null) {
      return null; // clang-format failed
    }

    if (formatted === text) {
      return []; // No changes needed - this is success, not failure
    }

    return [
      {
        range: {
          start: { line: 0, character: 0 },
          end: { line: lines.length - 1, character: lines[lines.length - 1]!.length },
        },
        newText: formatted,
      },
    ];
  }

  private async runClangFormat(
    text: string,
    filePath?: string,
    offset?: number,
    length?: number
  ): Promise<string | null> {
    return new Promise(resolve => {
      const args: string[] = [];
      const actualPath = filePath?.startsWith('file:') ? URI.parse(filePath).fsPath : filePath;

      // Add style option
      if (this.settings.style) {
        if (this.settings.style === 'file') {
          // If a custom config path is provided, use file:<path> syntax
          if (this.settings.configPath) {
            args.push(`--style=file:${this.settings.configPath}`);
          } else {
            args.push(`--style=file`);
          }
          args.push(`--fallback-style=${this.settings.fallbackStyle}`);
        } else {
          args.push(`--style=${this.settings.style}`);
        }
      }

      // Add assume filename for language detection
      if (filePath) {
        args.push(`--assume-filename=${actualPath}`);
      } else {
        args.push('--assume-filename=file.proto');
      }

      // Add range options if specified
      if (offset !== undefined && length !== undefined) {
        args.push(`--offset=${offset}`);
        args.push(`--length=${length}`);
      }

      // Set working directory to the file's directory so clang-format can find .clang-format config
      // clang-format searches for config files starting from the working directory when reading from stdin
      const cwd = actualPath ? path.dirname(actualPath) : undefined;

      const spawnOptions: SpawnOptions = { timeout: 30_000 };
      if (cwd) {
        spawnOptions.cwd = cwd;
      }

      logger.verboseWithContext('Invoking clang-format', {
        operation: 'clang-format',
        path: this.settings.path,
        args,
        cwd: spawnOptions.cwd || process.cwd(),
        filePath,
        offset,
        length,
        inputLength: text.length,
      });

      const start = Date.now();
      const proc = spawn(this.settings.path, args, spawnOptions);

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      proc.stdout?.on('data', (data: Buffer) => {
        stdoutChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
      });

      proc.stderr?.on('data', (data: Buffer) => {
        stderrChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
      });

      proc.on('close', code => {
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderrOutput = Buffer.concat(stderrChunks).toString('utf8');

        if (code === 0 && text.trim() && !stdout.trim()) {
          logger.warn('clang-format returned no source for a nonempty document. Ignoring its output.');
          resolve(null);
        } else if (code === 0) {
          logger.verboseWithContext('clang-format completed successfully', {
            operation: 'clang-format',
            filePath,
            duration: Date.now() - start,
            outputLength: stdout.length,
          });
          resolve(stdout);
        } else {
          logger.verboseWithContext('clang-format failed', {
            operation: 'clang-format',
            filePath,
            duration: Date.now() - start,
            exitCode: code ?? -1,
            stderr: stderrOutput.slice(0, 2000),
            args,
          });
          logger.warn(
            `clang-format exited with code ${code} when formatting via "${this.settings.path}". Args: ${args.join(' ')}`
          );
          resolve(null);
        }
      });

      proc.on('error', (err: Error) => {
        logger.verboseWithContext('clang-format process error', {
          operation: 'clang-format',
          filePath,
          duration: Date.now() - start,
          error: err.message,
          args,
        });
        logger.warn(`Failed to run clang-format at "${this.settings.path}": ${err.message}`);
        resolve(null);
      });

      // A formatter may exit before consuming stdin (for example after a config error).
      proc.stdin?.on('error', () => resolve(null));

      // Write input to stdin with explicit UTF-8 encoding
      proc.stdin?.write(text, 'utf8');
      proc.stdin?.end();
    });
  }

  /**
   * Get style presets
   */
  getStylePresets(): string[] {
    return ['LLVM', 'Google', 'Chromium', 'Mozilla', 'WebKit', 'Microsoft', 'GNU', 'file'];
  }

  /**
   * Get sample .clang-format config for protobuf
   */
  getSampleConfig(): string {
    return `# .clang-format for Protocol Buffers
---
Language: Proto
BasedOnStyle: Google
IndentWidth: 2
ColumnLimit: 100
AlignConsecutiveDeclarations: true
AlignConsecutiveAssignments: true
SortIncludes: false
`;
  }
}

export const clangFormat = new ClangFormatProvider();
