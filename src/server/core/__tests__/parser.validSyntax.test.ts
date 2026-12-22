/** Syntax accepted by protoc that one or both parsers used to reject or misread. */
import * as fs from 'fs';
import * as path from 'path';
import { Language } from 'web-tree-sitter';
import { ProtoParser } from '../parser';
import { TreeSitterProtoParser, initTreeSitterParser } from '../treeSitterParser';
import { SemanticAnalyzer } from '../analyzer';
import { RenameProvider } from '../../providers/rename';
import type { ProtoFile } from '../ast';

jest.unmock('web-tree-sitter');

const grammarDir = path.resolve(__dirname, '../../../../tree-sitter-proto');
const wasmPath = path.join(grammarDir, 'tree-sitter-proto.wasm');
const required = Boolean(process.env.REQUIRE_TREE_SITTER);
const hasWasm = fs.existsSync(wasmPath);
if (!hasWasm && required) {
  throw new Error(`Tree-sitter WASM not found at ${wasmPath}. Build it with: npm run build:tree-sitter`);
}
const usable =
  hasWasm && (required || fs.statSync(wasmPath).mtimeMs >= fs.statSync(path.join(grammarDir, 'src/parser.c')).mtimeMs);
const uri = 'file:///valid.proto';

function suite(create: () => { parse(text: string, uri: string): ProtoFile }) {
  const parse = (text: string): ProtoFile => {
    const file = create().parse(text, uri);
    expect(file.syntaxErrors ?? []).toEqual([]);
    return file;
  };
  const optionsOf = (options: string) =>
    parse(`message A { string a = 1 [${options}]; }`).messages[0]!.fields[0]!.options!.map(o => [o.name, o.value]);

  it('ends a string at an escaped backslash', () => {
    expect(optionsOf('(x) = "c:\\\\", deprecated = true').map(([name]) => name)).toEqual(['(x)', 'deprecated']);
  });

  it('reads extension names anywhere in an option path', () => {
    expect(optionsOf('(.p.x) = 1, (x).(y).z = 2, features.(pb.cpp).string_type = CORD')).toEqual([
      ['(.p.x)', 1],
      ['(x).(y).z', 2],
      ['features.(pb.cpp).string_type', 'CORD'],
    ]);
    expect(parse('option features.(pb.cpp).string_type = VIEW;').options[0]!.name).toBe(
      'features.(pb.cpp).string_type'
    );
  });

  it('reads every numeric literal form', () => {
    const values = optionsOf('a = 1e10, b = 1., c = 0x1F, d = -0x10, e = 017, f = -inf').map(([, value]) => value);
    expect(values).toEqual([1e10, 1, 31, -16, 15, -Infinity]);
    expect(parse('option (x) = -1.5;').options[0]!.value).toBe(-1.5);
  });

  it('reads negative enum reservations and identifier names', () => {
    const [ranges, names] = parse('enum E { A = 0; reserved -5 to -2, -9; reserved foo, bar; }').enums[0]!.reserved;
    expect(ranges!.ranges).toEqual([
      { start: -5, end: -2 },
      { start: -9, end: -9 },
    ]);
    expect(names!.names).toEqual(['foo', 'bar']);
  });

  it('reads groups with options, in oneofs and in extensions', () => {
    const file = parse(
      'message A { repeated group B = 1 [deprecated = true] { optional int32 x = 1; } ' +
        'oneof o { group C = 2 { optional int32 y = 1; } string s = 3; } }\n' +
        'extend A { optional int32 n = 100; repeated group D = 101 { optional int32 z = 1; } }'
    );
    const message = file.messages[0]!;
    expect(message.groups.map(group => [group.name, group.number])).toEqual([
      ['B', 1],
      ['C', 2],
    ]);
    expect(message.groups[0]!.fieldOptions?.[0]?.name).toBe('deprecated');
    expect(message.oneofs[0]!.fields.map(field => field.name)).toEqual(['s']);
    expect(file.extends[0]!.groups[0]).toMatchObject({ name: 'D', modifier: 'repeated' });
  });

  it('ignores whitespace around the dots of a type name', () => {
    expect(parse('message A { . p . B b = 1; }').messages[0]!.fields[0]!.fieldType).toBe('.p.B');
  });

  it('renames references inside groups and nested extensions', () => {
    const text = [
      'message Old {}',
      'message A {',
      '  extensions 100 to 200;',
      '  optional group G = 1 { optional Old a = 1; }',
      '  oneof o { group H = 2 { optional Old b = 1; } }',
      '  extend A { optional Old c = 100; }',
      '}',
      'extend A { optional group I = 101 { optional Old d = 1; } }',
    ];
    const analyzer = new SemanticAnalyzer();
    analyzer.updateFile(uri, parse(text.join('\n')));
    const result = new RenameProvider(analyzer).rename(uri, { line: 0, character: 9 }, text[0]!, 'New');
    const lines = result.changes.get(uri)!.map(edit => edit.range.start.line);
    expect(lines.sort()).toEqual([0, 3, 4, 5, 7]);
    expect(analyzer.resolveType('I', uri)?.fullName).toBe('I');
    expect(analyzer.resolveType('A.H', uri)?.fullName).toBe('A.H');
  });
}

describe('valid syntax: built-in parser', () => suite(() => new ProtoParser()));

(usable ? describe : describe.skip)('valid syntax: Tree-sitter parser', () => {
  beforeAll(async () => {
    // Pass bytes: loading by path needs a dynamic import that Jest doesn't support.
    const loadLanguage = Language.load.bind(Language);
    const load = jest
      .spyOn(Language, 'load')
      .mockImplementationOnce(input => loadLanguage(typeof input === 'string' ? fs.readFileSync(input) : input));
    try {
      await initTreeSitterParser(wasmPath);
    } finally {
      load.mockRestore();
    }
  });

  suite(() => new TreeSitterProtoParser());
});
