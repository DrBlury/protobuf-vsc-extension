import { SemanticAnalyzer } from '../analyzer';
import { ProtoParser } from '../parser';

describe('semantic cache invalidation', () => {
  let analyzer: SemanticAnalyzer;
  let parser: ProtoParser;
  const add = (uri: string, text: string) => analyzer.updateFile(uri, parser.parse(text, uri));

  beforeEach(() => {
    analyzer = new SemanticAnalyzer();
    parser = new ProtoParser();
  });

  it('builds roots once per indexing batch and keeps import caches for content-only edits', () => {
    const uri = 'file:///workspace/main.proto';
    const roots = jest.spyOn(analyzer, 'detectProtoRoots');
    const clear = jest.spyOn(analyzer, 'clearImportResolutionCache');
    add(uri, 'import "shared/types.proto";');
    for (let i = 0; i < 80; i++) {
      add('file:///workspace/group' + i + '/types.proto', 'message Item' + i + ' {}');
    }
    const model = 'file:///workspace/shared/types.proto';
    add(model, 'message Record {}');
    expect(analyzer.getProtoRoots()).toContain('/workspace/shared');
    expect(analyzer.resolveType('Record', uri)?.location.uri).toBe(model);
    expect(roots.mock.calls.length).toBeLessThanOrEqual(1);
    roots.mockClear();
    clear.mockClear();

    add(model, 'message Updated {}');
    expect(analyzer.resolveType('Record', uri)).toBeUndefined();
    expect(analyzer.resolveType('Updated', uri)?.location.uri).toBe(model);
    expect(clear).not.toHaveBeenCalled();
    expect(roots).not.toHaveBeenCalled();
    for (let i = 0; i < 80; i++) {
      analyzer.removeFile('file:///workspace/group' + i + '/types.proto');
    }
    expect(analyzer.getProtoRoots()).not.toContain('/workspace/group20');
    expect(roots.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('does not duplicate message suggestions via aliases and restores shadowed names after edits', () => {
    const older = 'file:///workspace/a.proto';
    const newer = 'file:///workspace/b.proto';
    const newest = 'file:///workspace/c.proto';
    for (const uri of [older, newer, newest]) {
      add(uri, 'package app; message Record { string key = 1; }');
    }
    expect(analyzer.getMessageCompletions().map(item => item.fullName)).toEqual(['app.Record']);
    expect(analyzer.getSymbol('app.Record')?.location.uri).toBe(newest);
    add(newest, 'package app; message Newer {}');
    expect(analyzer.getSymbol('app.Record')?.location.uri).toBe(newer);
    expect(analyzer.getSymbol('app.Record.key')?.location.uri).toBe(newer);
    analyzer.removeFile(newer);
    expect(analyzer.getSymbol('Record')?.location.uri).toBe(older);
    expect(analyzer.getSymbol('app.Record')?.location.uri).toBe(older);
    analyzer.removeFile(older);
    expect(analyzer.getSymbol('Record')).toBeUndefined();
    expect(analyzer.getSymbol('app.Record.key')).toBeUndefined();
  });

  it('does not leave an invalid duplicate declaration in the workspace when the file is corrected', () => {
    const uri = 'file:///workspace/bad.proto';
    add(uri, 'package app; message Item {} message Item {}');
    add(uri, 'package app; message Corrected {}');
    expect(analyzer.getSymbol('app.Item')).toBeUndefined();
    expect(analyzer.getSymbol('Item')).toBeUndefined();
    expect(analyzer.getAllSymbols().map(symbol => symbol.name)).toEqual(['Corrected']);
  });

  it('updates reference locations when consumers change, without rescanning all symbols for each field', () => {
    const source = 'file:///workspace/types.proto';
    const consumer = 'file:///workspace/main.proto';
    add(source, 'syntax = "proto3"; package p; message Value {}');
    const header = 'syntax = "proto3"; import "types.proto"; message Holder {';
    const fields = Array.from({ length: 60 }, (_, i) => `p.Value field${i} = ${i + 1};`);
    add(consumer, `${header}\n${fields.join('\n')}\n}`);
    const scan = jest.spyOn(analyzer, 'getSymbolsInFile');
    const references = () => analyzer.findReferences('Value', 'p.Value', source);
    expect(references()).toHaveLength(60);
    expect(scan).not.toHaveBeenCalled();
    add(consumer, `${header}\n\np.Value last = 1;\n}`);
    expect(references()).toMatchObject([{ uri: consumer, range: { start: { line: 2 } } }]);
    analyzer.removeFile(consumer);
    expect(references()).toEqual([]);
  });

  it('uses exact normalized paths across many roots, including escaped paths and a removed alias', () => {
    for (let i = 0; i < 80; i++) {
      add(`file:///workspace/p${i}/types.proto`, 'syntax = "proto3";');
    }
    const target = 'file:///workspace/my%20root/shared/types.proto';
    const alias = target.replace('%20', ' ');
    add(target, 'syntax = "proto3";');
    add(alias, 'syntax = "proto3";');
    const uri = 'file:///workspace/main.proto';
    analyzer.setImportPaths([...analyzer.getProtoRoots(), '/workspace/my root']);
    const normalize = jest.spyOn(analyzer as unknown as { normalizeUri(uri: string): string }, 'normalizeUri');
    expect(analyzer.resolveImportToUri(uri, 'shared/types.proto')).toBe(target);
    expect(normalize.mock.calls.length).toBeLessThan(10);
    analyzer.removeFile(target);
    expect(analyzer.resolveImportToUri(uri, 'shared/types.proto')).toBe(alias);
  });

  it('does not rescan workspace URIs for every field when an import is missing', () => {
    for (let i = 0; i < 60; i++) {
      add(`file:///workspace/p${i}/types.proto`, `syntax = "proto3"; message Value${i} {}`);
    }
    const uri = 'file:///workspace/main.proto';
    add(uri, 'syntax = "proto3"; import "missing/types.proto"; message Value {}');
    expect(analyzer.resolveType('Value', uri)?.name).toBe('Value');
    const normalize = jest.spyOn(analyzer as unknown as { normalizeUri(uri: string): string }, 'normalizeUri');

    for (let i = 0; i < 100; i++) {
      expect(analyzer.resolveType('Value', uri)?.name).toBe('Value');
      expect(analyzer.resolveImportToUri(uri, 'missing/types.proto')).toBeUndefined();
    }
    // Assert bounded work rather than a machine-dependent time threshold.
    expect(normalize).not.toHaveBeenCalled();
  });

  it('refreshes cached misses and visible closures when files arrive, change, or disappear', () => {
    const main = 'file:///workspace/main.proto';
    const dependency = 'file:///workspace/types.proto';
    add(main, 'syntax = "proto3"; import "types.proto";');
    expect(analyzer.resolveType('Value', main)).toBeUndefined();
    expect(analyzer.getVisibleFileUris(main)).toEqual([main]);

    add(dependency, 'syntax = "proto3"; message Value {}');
    expect(analyzer.resolveType('Value', main)?.location.uri).toBe(dependency);
    expect(analyzer.getVisibleFileUris(main)).toContain(dependency);

    add(dependency, 'syntax = "proto3"; message Changed {}');
    expect(analyzer.resolveType('Value', main)).toBeUndefined();
    expect(analyzer.resolveType('Changed', main)?.location.uri).toBe(dependency);

    analyzer.removeFile(dependency);
    expect(analyzer.resolveType('Changed', main)).toBeUndefined();
    expect(analyzer.getVisibleFileUris(main)).toEqual([main]);
  });

  it('refreshes public import closures after a bridge changes and protects cached arrays from callers', () => {
    const main = 'file:///workspace/main.proto';
    const bridge = 'file:///workspace/bridge.proto';
    const leaf = 'file:///workspace/leaf.proto';
    add(leaf, 'syntax = "proto3"; message Value {}');
    add(bridge, 'syntax = "proto3"; import "leaf.proto";');
    add(main, 'syntax = "proto3"; import "bridge.proto";');
    expect(analyzer.resolveType('Value', main)).toBeUndefined();

    add(bridge, 'syntax = "proto3"; import public "leaf.proto";');
    expect(analyzer.resolveType('Value', main)?.location.uri).toBe(leaf);
    analyzer.getVisibleFileUris(main).splice(0);
    expect(analyzer.getVisibleFileUris(main)).toContain(leaf);

    add(bridge, 'syntax = "proto3";');
    expect(analyzer.resolveType('Value', main)).toBeUndefined();
  });

  it.each(['includes', 'workspace', 'mappings'] as const)('refreshes import precedence when %s change', setting => {
    const first = 'file:///root-a/types.proto';
    const second = 'file:///root-b/types.proto';
    const main = 'file:///consumer/main.proto';
    add(first, 'syntax = "proto3"; message First {}');
    add(second, 'syntax = "proto3"; message Second {}');
    const importPath = setting === 'mappings' ? 'virtual/types.proto' : 'types.proto';
    const configure = (root: string) => {
      if (setting === 'includes') {
        analyzer.setImportPaths([root]);
      }
      if (setting === 'workspace') {
        analyzer.setWorkspaceRoots([root]);
      }
      if (setting === 'mappings') {
        analyzer.setImportPathMappings([{ virtual: 'virtual', actual: root }]);
      }
    };
    configure('/root-a');
    add(main, `syntax = "proto3"; import "${importPath}";`);
    expect(analyzer.getVisibleFileUris(main)).toContain(first);
    configure('/root-b');
    expect(analyzer.getVisibleFileUris(main)).toContain(second);
    expect(analyzer.getVisibleFileUris(main)).not.toContain(first);
  });
});
