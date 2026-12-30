import { spawn } from 'child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { URI } from 'vscode-uri';
import { ProtoParser } from '../../core/parser';
import { BreakingChangeDetector } from '../breaking';

jest.mock('child_process', () => ({ spawn: jest.fn() }));

describe('Manual schema comparisons', () => {
  const valid = 'syntax = "proto3";\nmessage Parcel {\n  string id = 1;\n}';
  const updated = valid.replace('string id', 'int64 id');
  let root: string, file: string, uri: string, detector: BreakingChangeDetector;
  let parser: ProtoParser;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'protobuf-review-'));
    const dir = path.join(root, 'schemas with spaces');
    await mkdir(dir);
    file = path.join(dir, 'parcel.proto');
    uri = URI.file(file).toString();
    detector = new BreakingChangeDetector();
    detector.setWorkspaceRoot(root);
    detector.updateSettings({ enabled: false, againstStrategy: 'file', againstFilePath: 'baseline.proto' });
    parser = new ProtoParser();
  });
  afterEach(async () => rm(root, { force: true, recursive: true }));

  it('distinguishes a checked empty list from a skipped comparison, without enabling automatic checks', async () => {
    await expect(detector.review(uri, valid, parser)).resolves.toMatchObject({ status: 'unavailable' });
    await writeFile(path.join(root, 'baseline.proto'), valid);
    await expect(detector.review(uri, valid, parser)).resolves.toEqual({
      status: 'checked',
      baseline: 'baseline.proto',
      changes: [],
    });
    await expect(detector.review(uri, updated, parser)).resolves.toMatchObject({
      status: 'checked',
      changes: [{ code: 'FIELD_SAME_TYPE', level: 'error', location: { line: 2, character: 2 } }],
    });
    expect(detector.detectBreakingChanges(parser.parse(updated, uri), parser.parse(valid, uri))).toEqual([]);
  });

  it('compares the open editor with its own Git repository, including uncommitted changes', async () => {
    // This suite also runs from commit hooks, where Git passes the parent repository and index to subprocesses.
    const git = jest.mocked(spawn);
    git.mockReset();
    git.mockImplementation((_file, args) => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      const found = Array.isArray(args) && args[2] === 'HEAD:./parcel.proto';
      process.nextTick(() => {
        if (found) {
          child.stdout.write(Buffer.from(valid));
        }
        child.emit('close', found ? 0 : 128);
      });
      return child as unknown as ReturnType<typeof spawn>;
    });
    detector.updateSettings({ againstStrategy: 'git', againstGitRef: 'HEAD' });
    await expect(detector.review(uri, updated, parser)).resolves.toMatchObject({
      status: 'checked',
      baseline: 'HEAD',
      changes: [{ code: 'FIELD_SAME_TYPE' }],
    });
    expect(git).toHaveBeenCalledWith(
      'git',
      ['cat-file', 'blob', 'HEAD:./parcel.proto'],
      expect.objectContaining({ shell: false, timeout: 15_000 })
    );
    const cwd = jest.mocked(git).mock.calls[0]?.[2]?.cwd;
    expect(path.relative(path.dirname(URI.parse(uri).fsPath), String(cwd))).toBe('');
    for (const ref of ['HEAD~1', '--help', 'HEAD:other.proto', 'not a revision']) {
      detector.updateSettings({ againstGitRef: ref });
      await expect(detector.review(uri, updated, parser)).resolves.toMatchObject({ status: 'unavailable' });
    }
    expect(git).toHaveBeenCalledTimes(2);
  });

  it('does not compare an editor with itself through a different path to the same file', async () => {
    await writeFile(file, valid);
    detector.updateSettings({ againstFilePath: file });
    await expect(detector.review(uri, updated, parser)).resolves.toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('different'),
    });

    const alias = path.join(root, 'alias.proto');
    await link(file, alias);
    detector.updateSettings({ againstFilePath: alias });
    await expect(detector.review(uri, valid, parser)).resolves.toMatchObject({ status: 'unavailable' });
    await expect(detector.getBaseline(file)).resolves.toBeNull();

    // An independent copy with the same bytes is a legitimate baseline.
    const copy = path.join(root, 'copy.proto');
    await writeFile(copy, valid);
    detector.updateSettings({ againstFilePath: copy });
    await expect(detector.review(uri, updated, parser)).resolves.toMatchObject({
      status: 'checked',
      changes: [{ code: 'FIELD_SAME_TYPE' }],
    });
  });

  it('does not imply success on disabled baselines, invalid input or stale files', async () => {
    await writeFile(path.join(root, 'baseline.proto'), '   ');
    await expect(detector.review(uri, valid, parser)).resolves.toMatchObject({ status: 'unavailable' });
    await writeFile(path.join(root, 'baseline.proto'), valid);
    const invalid = {
      parse: () => ({
        ...parser.parse(valid, uri),
        syntaxErrors: [
          { message: 'invalid field', range: { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } } },
        ],
      }),
    };
    await expect(detector.review(uri, updated, invalid)).resolves.toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('parse'),
    });
    await expect(detector.review(uri, '', parser)).resolves.toMatchObject({ status: 'unavailable' });
    await expect(detector.review('untitled:temporary', valid, parser)).resolves.toMatchObject({
      status: 'unavailable',
    });
    detector.updateSettings({ againstFilePath: file });
    await expect(detector.review(uri, valid, parser)).resolves.toMatchObject({ status: 'unavailable' });
    detector.updateSettings({ againstStrategy: 'none' });
    await expect(detector.review(uri, valid, parser)).resolves.toMatchObject({ status: 'unavailable' });
  });
});
