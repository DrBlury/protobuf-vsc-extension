import { spawn } from 'child_process';
import * as path from 'path';

/** The client must never treat an unavailable baseline as a passing review. */
export type BreakingReview =
  | { status: 'unavailable'; reason: string }
  | {
      status: 'checked';
      baseline: string;
      changes: {
        code: string;
        message: string;
        level: 'warning' | 'error';
        location: { line: number; character: number };
      }[];
    };

// A revision belongs before the path in Git's revision:path expression.
export function validGitRevision(value: string): boolean {
  return value.length > 0 && !value.startsWith('-') && !/[:\s\p{Cc}]/u.test(value);
}

/** Read the same historical file for the text diff and structural comparison. */
export async function readGitSchema(filePath: string, ref: string): Promise<string> {
  if (!validGitRevision(ref)) {
    throw new Error('Choose a Git revision such as HEAD, main or a commit ID.');
  }
  // Let Git resolve the path relative to the file's directory. Its reported
  // repository root can differ from the editor's path through a symlink.
  return new Promise((resolve, reject) => {
    const proc = spawn('git', ['cat-file', 'blob', `${ref}:./${path.basename(filePath)}`], {
      cwd: path.dirname(filePath),
      timeout: 15_000,
      shell: false,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    proc.stdout?.on('data', (data: Buffer) => stdout.push(data));
    proc.stderr?.on('data', (data: Buffer) => stderr.push(data));
    proc.on('error', reject);
    proc.on('close', (code, signal) => {
      if (code === 0) {
        resolve(Buffer.concat(stdout).toString('utf8'));
      } else {
        const status = signal ? `signal ${signal}` : `code ${code}`;
        reject(new Error(`Git exited with ${status}: ${Buffer.concat(stderr).toString('utf8').trim()}`));
      }
    });
  });
}
