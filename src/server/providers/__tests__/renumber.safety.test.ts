import * as fs from 'fs';
import * as path from 'path';
import { Language } from 'web-tree-sitter';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { ProtoParser } from '../../core/parser';
import { CodeActionKind } from 'vscode-languageserver/node';
import { SemanticAnalyzer } from '../../core/analyzer';
import { CodeActionsProvider } from '../codeActions';
import { RenumberProvider } from '../renumber';

import type { IProtoParser } from '../../core/parserFactory';
import { TreeSitterProtoParser, initTreeSitterParser } from '../../core/treeSitterParser';

jest.unmock('web-tree-sitter');

const wasmPath = path.resolve(__dirname, '../../../../tree-sitter-proto/tree-sitter-proto.wasm');
let parser: IProtoParser = new ProtoParser();
const parserModes = fs.existsSync(wasmPath) ? ['legacy', 'tree-sitter'] : ['legacy'];

const uri = 'file:///renumber.proto';

function setup(text: string) {
  const provider = new RenumberProvider(parser);
  const document = TextDocument.create(uri, 'proto', 1, text);
  const renumber = () => TextDocument.applyEdits(document, provider.renumberDocument(text, uri));
  return { provider, document, renumber };
}

describe.each(parserModes)('renumber source preservation and reserved tags (%s)', mode => {
  beforeAll(async () => {
    if (mode === 'tree-sitter') {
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
    } else {
      parser = new ProtoParser();
    }
  });
  it('targets the nested type under the cursor, never another scope with the same leaf name', () => {
    const text = [
      'syntax = "proto3";',
      'message Checkout {',
      '  message Item { string sku = 13; }',
      '  enum State { NONE = 0; READY = 7; }',
      '}',
      'message Delivery {',
      '  message Item {',
      '    reserved 1, 3;',
      '    // enum State { }',
      '    string label = 23;',
      '    int32 count = 42;',
      '  }',
      '  enum State { NONE = 0; READY = 9; }',
      '  string destination = 7;',
      '}',
      '// message Delivery { }',
    ].join('\r\n');
    const { document, provider } = setup(text);
    expect(TextDocument.applyEdits(document, provider.renumberMessage(text, uri, 'Delivery.Item'))).toBe(
      text.replace('label = 23', 'label = 2').replace('count = 42', 'count = 4')
    );
    expect(TextDocument.applyEdits(document, provider.renumberEnum(text, uri, 'Delivery.State'))).toBe(
      text.replace('READY = 9', 'READY = 1')
    );
    expect(provider.renumberMessage(text, uri, 'Item')).toEqual([]);
    expect(provider.renumberEnum(text, uri, 'State')).toEqual([]);
    expect(provider.getNextFieldNumber(text, uri, 'Delivery.Item')).toBe(43);
    expect(provider.getNextEnumNumber(text, uri, 'Delivery.State')).toBe(10);
    expect(provider.renumberFromField(text, uri, document.positionAt(text.indexOf('READY = 9')))).toEqual([]);

    const actions = new CodeActionsProvider(new SemanticAnalyzer(), provider);
    function at(needle: string, only?: string[]) {
      const cursor = document.positionAt(text.indexOf(needle));
      return actions
        .getCodeActions(uri, { start: cursor, end: cursor }, { diagnostics: [], only }, text)
        .filter(action => action.title.includes('Renumber'));
    }
    for (const [needle, name, cmd] of [
      ['label = 23', 'Delivery.Item', 'protobuf.renumberMessage'],
      ['READY = 9', 'Delivery.State', 'protobuf.renumberEnum'],
      ['destination = 7', 'Delivery', 'protobuf.renumberMessage'],
    ] as const) {
      const fixes = at(needle);
      expect(fixes).toHaveLength(1);
      expect(fixes[0]?.title).toContain(name);
      expect(fixes[0]?.command).toMatchObject({ command: cmd, arguments: [uri, name] });
      expect(fixes[0]?.edit).toBeUndefined();
    }
    expect(at('// message Delivery')).toEqual([]);
    expect(at('label = 23', [CodeActionKind.SourceFixAll])).toEqual([]);
    const refactors = at('label = 23', [CodeActionKind.RefactorRewrite]);
    expect(refactors.map(action => action.command?.command)).toEqual([
      'protobuf.renumberFromCursor',
      'protobuf.renumberDocument',
    ]);
  });

  it('resolves deep targets, exact top-level names and unique legacy short names', () => {
    const text =
      'syntax="proto3"; message A { message B { message Item { string x = 9; } enum Mode { NONE=0; ON=7; } } } message Item { string y = 8; }';
    const { document, provider } = setup(text);
    expect(TextDocument.applyEdits(document, provider.renumberMessage(text, uri, 'A.B.Item'))).toBe(
      text.replace('x = 9', 'x = 1')
    );
    expect(TextDocument.applyEdits(document, provider.renumberMessage(text, uri, 'Item'))).toBe(
      text.replace('y = 8', 'y = 1')
    );
    expect(provider.renumberEnum(text, uri, 'Mode')).toEqual(provider.renumberEnum(text, uri, 'A.B.Mode'));
    expect(provider.renumberMessage(text, uri, 'A.Item')).toEqual([]);
  });

  it('keeps explicit enum aliases together across reservations, gaps and custom increments', () => {
    const text =
      'syntax="proto3"; enum Status { option allow_alias = true; reserved 2 to 4; ZERO = 0; STARTED = 11; PENDING = 13; RUNNING = 11; NONE = 0; }';
    const { provider, document, renumber } = setup(text);
    provider.updateSettings({ increment: 2 });
    const want = text.replaceAll('= 11', '= 6').replace('= 13', '= 8');
    expect(renumber()).toBe(want);
    expect(TextDocument.applyEdits(document, provider.renumberEnum(text, uri, 'Status'))).toBe(want);
    expect(provider.renumberEnum(want, uri, 'Status')).toEqual([]);
    const invalid = text.replace('allow_alias = true', 'allow_alias = false');
    const repaired = TextDocument.applyEdits(
      TextDocument.create(uri, 'proto', 1, invalid),
      provider.renumberEnum(invalid, uri, 'Status')
    );
    expect(repaired).toContain('RUNNING = 10; NONE = 12;');
  });

  it('never assigns numbers to nested declarations or comments in an automatic source action', () => {
    const text = [
      'syntax="proto3";',
      'message Shipment {',
      '  message Item {',
      '    string id = 1;',
      '  }',
      '  oneof status {',
      '    string label = 1;',
      '  }',
      '  enum Priority { NORMAL = 0; HIGH = 12; }',
      '  /*',
      '    string fake;',
      '  */',
      '}',
    ].join('\r\n');
    const { document, provider } = setup(text);
    const actions = new CodeActionsProvider(new SemanticAnalyzer(), provider);
    actions.updateSettings({ renumberOnFormat: true });
    const cursor = document.positionAt(text.indexOf('Shipment'));
    const fixes = actions.getCodeActions(
      uri,
      { start: cursor, end: cursor },
      { diagnostics: [], only: [CodeActionKind.SourceFixAll] },
      text
    );
    expect(fixes.filter(action => action.title.includes('Assign'))).toEqual([]);
  });

  it('inserts just the missing tag before comments and semicolons, honoring future tags and reservations', () => {
    const text = [
      'syntax="proto3";',
      'message Shipment {',
      '  message Item {',
      '    reserved 1, 4;',
      '    string sku /* assigned later */; // preserve',
      '    string label = 2;',
      '    map<string,string> metadata;',
      '  }',
      '  string untouched = 9;',
      '}',
    ].join('\r\n');
    const { document, provider } = setup(text);
    const actions = new CodeActionsProvider(new SemanticAnalyzer(), provider);
    actions.updateSettings({ renumberOnFormat: true });
    const cursor = document.positionAt(text.indexOf('sku'));
    const source = (kind: string) =>
      actions
        .getCodeActions(uri, { start: cursor, end: cursor }, { diagnostics: [], only: [kind] }, text)
        .filter(action => action.title.includes('Assign'));
    const fixes = source(CodeActionKind.SourceFixAll);
    expect(fixes.map(action => action.title)).toEqual(['Assign field numbers in message Shipment.Item']);
    const edits = fixes[0]!.edit!.changes![uri]!;
    expect(edits.every(edit => edit.range.start.character === edit.range.end.character)).toBe(true);
    expect(TextDocument.applyEdits(document, edits)).toBe(
      text.replace('sku /*', 'sku = 3 /*').replace('metadata;', 'metadata = 5;')
    );
    expect(source(CodeActionKind.SourceOrganizeImports)).toEqual([]);
  });

  it('repairs only the reported inline tag and skips explicit, oneof and map numbers', () => {
    const text =
      'syntax="proto3"; message M { reserved 1 to 3; string first = 4; oneof data { bytes value = 5; } map<string,string> item = 6; string broken = 1; }';
    const { document, provider } = setup(text);
    const cursor = document.positionAt(text.indexOf('string broken'));
    const range = { start: cursor, end: cursor };
    const actions = new CodeActionsProvider(new SemanticAnalyzer(), provider);
    const context = { diagnostics: [{ range, message: 'Field number 1 is reserved' }] };
    const fix = actions
      .getCodeActions(uri, range, context, text)
      .find(action => action.title === 'Change field number to 7');
    expect(TextDocument.applyEdits(document, fix!.edit!.changes![uri]!)).toBe(text.replace('broken = 1', 'broken = 7'));
    const exhausted = text.replace('1 to 3', '1 to max');
    const fixes = actions.getCodeActions(uri, range, context, exhausted);
    expect(fixes.some(action => action.title.startsWith('Change field number'))).toBe(false);
  });

  it('respects nondecimal reservations, group tags, and extension ranges with comments', () => {
    const text = `syntax = "proto2";
message Test {
  reserved 0x1 to 02;
  extensions 3 /* 66 */ to 5;
  optional group Foo = 0x6 { optional string label = 1; }
  optional string first = 8;
}`;
    expect(setup(text).renumber()).toBe(text.replace('first = 8', 'first = 7'));
  });

  it('renumbers group contents in their own scope while preserving the group and extension tags', () => {
    const text = `syntax = "proto2";
      message M {
        optional group Entry = 1 {
          reserved 1;
          optional int32 id = 9;
          enum State { NONE = 0; READY = 7; }
        }
        optional string name = 8;
        extensions 100 to max;
      }
      extend M { optional group Custom = 100 { optional int32 count = 42; } }`;
    const { document, provider, renumber } = setup(text);
    const changed = text.replace('id = 9', 'id = 2');
    const cursor = document.positionAt(text.indexOf('id = 9'));
    expect(TextDocument.applyEdits(document, provider.renumberFromField(text, uri, cursor))).toBe(changed);
    expect(TextDocument.applyEdits(document, provider.renumberMessage(text, uri, 'M.Entry'))).toBe(changed);
    expect(provider.getNextFieldNumber(text, uri, 'M.Entry')).toBe(10);
    expect(renumber()).toBe(
      changed.replace('READY = 7', 'READY = 1').replace('name = 8', 'name = 2').replace('count = 42', 'count = 1')
    );
    const action = provider.getCodeActions(text, uri, { start: cursor, end: cursor })[0];
    expect(action?.command?.arguments).toEqual([uri, 'M.Entry']);
  });

  it('respects field option boundaries for cursor numbering, including quoted semicolons', () => {
    const text = `syntax="proto2"; message M { optional int32 a = 5; optional string b = 9 [
      default = "x;y", /* ; */ deprecated = true
    ]; optional string c = 22; }`;
    const { document, provider } = setup(text);
    const cursor = document.positionAt(text.indexOf('deprecated'));
    const result = TextDocument.applyEdits(document, provider.renumberFromField(text, uri, cursor));
    expect(result).toBe(text.replace('b = 9', 'b = 6').replace('c = 22', 'c = 7'));
  });

  it('treats the end of one declaration as the start of an adjacent inline field', () => {
    const text = 'syntax="proto3"; message M { string a=8;string b=42; }';
    const { document, provider } = setup(text);
    const cursor = document.positionAt(text.indexOf('string b'));
    const result = TextDocument.applyEdits(document, provider.renumberFromField(text, uri, cursor));
    expect(result).toBe(text.replace('b=42', 'b=9'));
  });

  it('keeps negative aliases together through comments and line breaks between the sign and magnitude', () => {
    const text =
      'syntax="proto2"; enum E { option allow_alias=true; FIRST = - /* x */ 0xA; SECOND = -10; THIRD = - // y\r\n 12; }';
    const { renumber } = setup(text);
    expect(parser.parse(text, uri).syntaxErrors).toEqual([]);
    const output = renumber();
    expect(output).toContain('/* x */');
    expect(output).toContain('// y\r\n');
    const result = parser.parse(output, uri);
    expect(result.syntaxErrors).toEqual([]);
    expect(result.enums[0]!.values.map(value => value.number)).toEqual([0, 0, 1]);
    expect(setup(output).renumber()).toBe(output);
  });

  it('does not process a partial parse as a complete field list', () => {
    const text = 'syntax="proto3"; message A { string first = 9; } message B { int32 unfinished = 1;';
    const { provider, document } = setup(text);
    const position = document.positionAt(text.indexOf('first'));
    expect(provider.renumberDocument(text, uri)).toEqual([]);
    expect(provider.renumberMessage(text, uri, 'A')).toEqual([]);
    expect(provider.renumberFromField(text, uri, position)).toEqual([]);
  });

  it('adds options to the field under the cursor and never to an unrelated option or commented declaration', () => {
    const text = `syntax="proto2";
      message M {
        optional string first = 5; optional string second = 6 [default = "] ;", /* keep */ deprecated = true];
        optional group G = 7 { optional string display__name = 8; }
        /*
          string pretend = 5;
        */
      }
      option (count) = 9;`;
    const { document, provider } = setup(text);
    const analyzer = new SemanticAnalyzer();
    analyzer.updateFile(uri, parser.parse(text, uri));
    const actions = new CodeActionsProvider(analyzer, provider);
    const at = (name: string) => {
      const position = document.positionAt(text.indexOf(name));
      return actions
        .getCodeActions(
          uri,
          { start: position, end: position },
          { diagnostics: [], only: [CodeActionKind.RefactorRewrite] },
          text
        )
        .filter(action => ['Add deprecated option', 'Add json_name option'].includes(action.title));
    };
    expect(at('pretend')).toHaveLength(0);
    expect(at('(count)')).toHaveLength(0);
    const second = at('second');
    expect(second.map(action => action.title)).toEqual(['Add json_name option']);
    expect(TextDocument.applyEdits(document, second[0]!.edit!.changes![uri]!)).toBe(
      text.replace('deprecated = true]', 'deprecated = true, json_name = "second"]')
    );
    const grouped = at('display__name').find(action => action.title.includes('json_name'))!;
    expect(TextDocument.applyEdits(document, grouped.edit!.changes![uri]!)).toBe(
      text.replace('= 8;', '= 8 [json_name = "displayName"];')
    );
  });

  it('targets the correct inline field even when a different one starts the line', () => {
    const text = 'syntax="proto3"; message M {\n string first = 7; string second = 8;\n}';
    const { document, provider } = setup(text);
    const analyzer = new SemanticAnalyzer();
    analyzer.updateFile(uri, parser.parse(text, uri));
    const actions = new CodeActionsProvider(analyzer, provider);
    const position = document.positionAt(text.indexOf('second'));
    const fix = actions
      .getCodeActions(uri, { start: position, end: position }, { diagnostics: [] }, text)
      .find(action => action.title === 'Add deprecated option')!;
    expect(TextDocument.applyEdits(document, fix.edit!.changes![uri]!)).toBe(
      text.replace('second = 8;', 'second = 8 [deprecated = true];')
    );
  });

  it('ignores assignments in comments and preserves signed enum literals until renumbered', () => {
    const text = 'syntax = "proto2"; enum State { FIRST /* fake = 0 */ = /* tag */ -0x10 [deprecated = true]; }';
    const { provider, renumber } = setup(text);
    expect(provider.getNextEnumNumber(text, uri, 'State')).toBe(-15);
    expect(renumber()).toBe(text.replace('-0x10', '0'));
  });

  it('renumbers each inline field and enum value without overlapping edits', () => {
    const text = `syntax = "proto3";
message Test { string first = 7; int32 second = 9; }
enum State { UNKNOWN = 0; FIRST = 5; SECOND = -8; }`;
    const { renumber } = setup(text);
    expect(renumber()).toBe(`syntax = "proto3";
message Test { string first = 1; int32 second = 2; }
enum State { UNKNOWN = 0; FIRST = 1; SECOND = 2; }`);
  });

  it('renumbers multiline declarations and integer literals while preserving comments and options', () => {
    const text = `syntax = "proto2";
message Test {
  optional string first /* = 99 */ =
    0x10 [default = "= 16"];
  optional int32 second
    = /* tag 77 */ 010;
}
enum State { UNKNOWN = 0; FIRST =
  -0x10; }`;
    const { renumber } = setup(text);
    expect(renumber()).toBe(
      text.replace('0x10 [', '1 [').replace('/* tag 77 */ 010', '/* tag 77 */ 2').replace('-0x10;', '1;')
    );
  });

  it('renumbers from the selected inline field without changing earlier fields', () => {
    const text = 'message Test { string first = 7; int32 second = 20; bool third = 30; }';
    const { provider, document } = setup(text);
    const position = document.positionAt(text.indexOf('second'));
    expect(TextDocument.applyEdits(document, provider.renumberFromField(text, uri, position))).toBe(
      text.replace('second = 20', 'second = 8').replace('third = 30', 'third = 9')
    );
  });

  it('skips the full reserved interval rather than truncating it to 10,000 tags', () => {
    const text = 'message Test { reserved 1 to 50000; string first = 60000; string second = 60001; }';
    const { renumber } = setup(text);
    expect(renumber()).toBe(text.replace('first = 60000', 'first = 50001').replace('second = 60001', 'second = 50002'));
  });

  it('respects overlapping explicit and internal reserved intervals', () => {
    const text = 'message Test { reserved 20000 to 20005; string first = 30000; }';
    const { provider, renumber } = setup(text);
    provider.updateSettings({ startNumber: 19000 });
    expect(renumber()).toBe(text.replace('first = 30000', 'first = 20006'));
  });

  it('preserves explicit reserved tags independently of the internal range setting', () => {
    const text = 'message Test { reserved 1 to 3; string first = 10; }';
    const { provider, renumber } = setup(text);
    provider.updateSettings({ skipReservedRange: false, preserveReserved: true });
    expect(renumber()).toBe(text.replace('first = 10', 'first = 4'));
  });

  it('checks reserved tags when suggesting the first tag in an empty message', () => {
    const text = 'message Test { reserved 1 to 4; }';
    const { provider } = setup(text);
    expect(provider.getNextFieldNumber(text, uri, 'Test')).toBe(5);
  });

  it('does not produce an invalid edit when reservations exhaust the tag space', () => {
    const text = 'message Test { reserved 1 to max; string first = 5; }';
    const { renumber, provider } = setup(text);
    expect(renumber).toThrow('No available field number');
    expect(() => provider.getNextFieldNumber(text, uri, 'Test')).toThrow('No available field number');
  });
});
