/**
 * Runs the real Tree-sitter grammar over string literals that contain comment
 * markers (issue #208).
 *
 * Needs the WASM from `npm run build:tree-sitter`. Without an up-to-date build
 * the suite is skipped, unless REQUIRE_TREE_SITTER is set (as in CI), where a
 * missing build fails instead of silently leaving the default parser untested.
 */

import * as fs from 'fs';
import * as path from 'path';
import { Language } from 'web-tree-sitter';
import { TreeSitterProtoParser, initTreeSitterParser } from '../treeSitterParser';

jest.unmock('web-tree-sitter');

const grammarDir = path.resolve(__dirname, '../../../../tree-sitter-proto');
const wasmPath = path.join(grammarDir, 'tree-sitter-proto.wasm');
const required = Boolean(process.env.REQUIRE_TREE_SITTER);
const hasWasm = fs.existsSync(wasmPath);

if (!hasWasm && required) {
  throw new Error(`Tree-sitter WASM not found at ${wasmPath}. Build it with: npm run build:tree-sitter`);
}

// A WASM older than the generated parser was built from another grammar, so
// its failures would say nothing about the current sources.
const isStale =
  hasWasm && !required && fs.statSync(wasmPath).mtimeMs < fs.statSync(path.join(grammarDir, 'src/parser.c')).mtimeMs;

if (isStale) {
  console.warn(`Skipping: ${wasmPath} is older than the grammar. Rebuild it with: npm run build:tree-sitter`);
}

const describeWithWasm = hasWasm && !isStale ? describe : describe.skip;

describeWithWasm('Tree-sitter grammar integration', () => {
  let parser: TreeSitterProtoParser;

  beforeAll(async () => {
    // Supplying actual WASM bytes avoids the module's dynamic fs import,
    // which otherwise requires experimental VM modules inside Jest.
    const loadLanguage = Language.load.bind(Language);
    const load = jest
      .spyOn(Language, 'load')
      .mockImplementationOnce(input => loadLanguage(typeof input === 'string' ? fs.readFileSync(input) : input));
    try {
      await initTreeSitterParser(wasmPath);
    } finally {
      load.mockRestore();
    }
    parser = new TreeSitterProtoParser();
  });

  it('keeps symbols and name ranges for visibility modifiers (#246) without promoting unnamed types (#68)', () => {
    const text = `edition = "2024";
export message Foo {
  local enum Kind { KIND_UNSPECIFIED = 0; }
}
local message { string id = 1; }`;
    const file = parser.parse(text, 'file:///visibility.proto');
    expect(file.syntaxErrors?.map(error => error.message)).toEqual(['Syntax error: missing message name']);
    expect(file.messages.map(message => message.name)).toEqual(['Foo']);
    expect(file.messages[0]?.nameRange.start).toEqual({ line: 1, character: 15 });
    expect(file.messages[0]?.nestedEnums[0]?.name).toBe('Kind');
  });

  it('reads the import path and modifier from the grammar, ignoring comments and directory names', () => {
    const text = `edition = "2024";
import option "public/options.proto";
import /* "public" */ 'weak/data.proto';
import public "weak.proto";`;
    const file = parser.parse(text, 'file:///imports.proto');
    expect(file.syntaxErrors).toEqual([]);
    expect(file.imports.map(imp => [imp.path, imp.modifier])).toEqual([
      ['public/options.proto', undefined],
      ['weak/data.proto', undefined],
      ['weak.proto', 'public'],
    ]);
  });

  it('reads compact options, map options, and oneof options for import diagnostics (#55)', () => {
    const text = `syntax = "proto3";
option(opts.file) = "a;b";
message M {
  map<string, int32> counts = 1 [(opts.map_tag) = true];
  oneof choice { option(opts.choice) = true; string name = 2; }
}`;
    const file = parser.parse(text, 'file:///options.proto');
    expect(file.syntaxErrors).toEqual([]);
    expect(file.options[0]).toMatchObject({ name: '(opts.file)', value: 'a;b' });
    expect(file.messages[0]?.maps[0]?.options?.[0]?.name).toBe('(opts.map_tag)');
    expect(file.messages[0]?.oneofs[0]?.options?.[0]?.name).toBe('(opts.choice)');
  });

  it('keeps service and RPC options and locates types after RPC comments (#55, #137)', () => {
    const text = `syntax = "proto3";
message Request {}
service Example {
  option (opts.service) = true;
  rpc Call(stream /* request */ Request) returns (Request) {
    option (opts.method) = true;
  }
}`;
    const file = parser.parse(text, 'file:///service.proto');
    expect(file.syntaxErrors).toEqual([]);
    const service = file.services[0]!;
    expect(service.options[0]?.name).toBe('(opts.service)');
    const rpc = service.rpcs[0]!;
    expect(rpc.options[0]?.name).toBe('(opts.method)');
    expect(rpc.requestStreaming).toBe(true);
    expect(rpc.responseStreaming).toBe(false);
    const line = text.split('\n')[4]!;
    expect(rpc.requestTypeRange.start.character).toBe(line.indexOf('Request'));
    expect(rpc.responseTypeRange.start.character).toBe(line.lastIndexOf('Request'));
  });

  it.each([
    ['a double slash', '"some//description"', 'some//description'],
    ['a URL', '"https://example.com/path"', 'https://example.com/path'],
    ['a block comment marker', '"a /* not a comment */ b"', 'a /* not a comment */ b'],
    ['a double slash in single quotes', "'it//is'", 'it//is'],
  ])('keeps %s inside an option string', (_label, literal, value) => {
    const text = `syntax = "proto3";
message Foo {
  string foo = 1 [(annotation) = ${literal}];
  string bar = 2;
}`;

    const file = parser.parse(text, 'file:///issue208.proto');
    const fields = file.messages[0]?.fields ?? [];

    expect(file.syntaxErrors ?? []).toEqual([]);
    expect(fields.map(field => `${field.name}=${field.number}`)).toEqual(['foo=1', 'bar=2']);
    expect(fields[0]?.options?.map(option => [option.name, option.value])).toEqual([['(annotation)', value]]);
  });

  it('still treats a marker after the string as a comment', () => {
    const text = `syntax = "proto3";
option go_package = "example.com/a//b";
message Foo {
  string url = 1 [(annotation) = "https://example.com"]; // string bar = 2;
  string baz = 3; /* string qux = 4; */
}`;

    const file = parser.parse(text, 'file:///issue208.proto');

    expect(file.syntaxErrors ?? []).toEqual([]);
    expect(file.messages[0]?.fields.map(field => `${field.name}=${field.number}`)).toEqual(['url=1', 'baz=3']);
  });

  it('keeps a comment marker after an escaped quote inside the string', () => {
    const text = `syntax = "proto3";
message Foo {
  string quote = 1 [(annotation) = "say \\"hi\\" // still a string"];
  string bar = 2;
}`;

    const file = parser.parse(text, 'file:///issue208.proto');

    expect(file.syntaxErrors ?? []).toEqual([]);
    expect(file.messages[0]?.fields.map(field => `${field.name}=${field.number}`)).toEqual(['quote=1', 'bar=2']);
  });
});
