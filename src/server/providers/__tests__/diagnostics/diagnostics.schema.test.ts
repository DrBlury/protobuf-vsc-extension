import { DEFAULT_DIAGNOSTICS_SEVERITY_SETTINGS } from '../../diagnostics/types';
import { ProviderRegistry } from '../../../utils/providerRegistry';
import { ERROR_CODES } from '../../../utils/constants';
import { DiagnosticSeverity } from 'vscode-languageserver/node';

describe('schema diagnostics', () => {
  const uri = 'file:///workspace/schema.proto';
  let providers: ProviderRegistry;
  beforeEach(() => {
    providers = new ProviderRegistry();
    providers.setWorkspaceRoots(['/workspace']);
  });
  const add = (text: string, target = uri) => {
    const file = providers.parser.parse(text, target);
    expect(file.syntaxErrors ?? []).toEqual([]);
    providers.analyzer.updateFile(target, file);
    return file;
  };
  const validate = (text: string) => providers.diagnostics.validate(uri, add(text), providers, text);
  it('checks reserved enum names and negative, max, and out-of-range enum numbers', async () => {
    const result = await validate(
      'syntax="proto2"; enum Kind { reserved -3 to -1, 15 to max; reserved "OLD"; OLD = -2; LATE = 2147483647; HUGE = 2147483648; }'
    );
    const messages = result.map(d => d.message);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/OLD.*reserved/),
        expect.stringMatching(/-2.*reserved/),
        expect.stringMatching(/2147483647.*reserved/),
      ])
    );
    expect(result).toContainEqual(expect.objectContaining({ code: ERROR_CODES.ENUM_VALUE_OUT_OF_RANGE }));
  });
  it('distinguishes duplicate names from aliases and accepts signed integer bounds', async () => {
    const alias =
      'syntax="proto2"; enum Code { option allow_alias = true; LOW = -2147483648; OK = 0; ALIAS = 0; HIGH = 2147483647;';
    expect(await validate(alias + ' }')).toEqual([]);
    const result = await validate(alias + ' OK = 2; }');
    expect(result.map(d => d.message)).toContain("Duplicate enum value name 'OK'");
  });
  it('checks maps, groups and nested group bodies using the same field rules', async () => {
    const result = await validate(
      'syntax="proto2"; message Log { map<string,string> tags = 19000; optional group Item = 19999 { optional string x = 1; optional int64 y = 1; } optional int32 item = 2; }'
    );
    expect(result.filter(d => d.code === ERROR_CODES.FIELD_NUMBER_IN_RESERVED_RANGE)).toHaveLength(2);
    expect(result.filter(d => d.code === ERROR_CODES.DUPLICATE_FIELD_NUMBER)).toHaveLength(2);
    expect(result.filter(d => d.code === ERROR_CODES.DUPLICATE_FIELD_NAME)).toHaveLength(2);
  });
  it('validates nested reserved and extension ranges at their declarations', async () => {
    const result = await validate(
      [
        'syntax="proto2";',
        'message Outer { message Log {',
        '  extensions 100 to 200;',
        '  extensions 200 to 300;',
        '  reserved 5 to 2;',
        '  reserved 10, 10;',
        '} }',
      ].join('\n')
    );
    expect(result).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.stringMatching(/Extension ranges overlap/),
          range: expect.objectContaining({ start: { line: 3, character: 2 } }),
        }),
        expect.objectContaining({
          message: expect.stringMatching(/Reserved range.*greater/),
          range: expect.objectContaining({ start: { line: 4, character: 2 } }),
        }),
        expect.objectContaining({
          message: expect.stringMatching(/Reserved ranges overlap/),
          range: expect.objectContaining({ start: { line: 5, character: 2 } }),
        }),
      ])
    );
  });
  it('avoids a quadratic number of markers for overlapping reservations', async () => {
    const ds = await validate(
      'syntax="proto2"; message M { reserved ' +
        Array.from({ length: 80 }, (_, i) => i + 1 + ' to max').join(',') +
        '; }'
    );
    expect(ds.filter(d => d.message.includes('ranges overlap'))).toHaveLength(79);
  });
  it('does not count declarations as their own references or confuse identical names in another file', async () => {
    providers.diagnostics.updateSettings({ unusedSymbols: true });
    const text =
      'syntax="proto3";package p;message Orphan {} message Parent { message Nested {} } enum Status { READY=0; }';
    add(text, 'file:///workspace/other.proto');
    const consumer = 'file:///workspace/client.proto';
    add('syntax="proto3";import "other.proto";message User { p.Orphan x=1; p.Status s=2; }', consumer);
    const usage = async () => (await validate(text)).filter(d => d.code === 'unused-symbol').map(d => d.message);
    expect(await usage()).toEqual([
      "Message 'Orphan' is defined but never used",
      "Message 'Parent' is defined but never used",
      "Enum 'Status' is defined but never used",
    ]);
    add('syntax="proto3";import "schema.proto";message User { p.Parent.Nested x=1; p.Status s=2; }', consumer);
    expect(await usage()).toEqual(["Message 'Orphan' is defined but never used"]);
    providers.analyzer.removeFile(consumer);
    expect(await usage()).toHaveLength(3);
  });
  it('does not miss a group or extension type use and respects the unused-symbol switch', async () => {
    const text =
      'syntax="proto2";package p;message Bag { extensions 20 to max; } message Meta {} message Log { optional group Entry = 1 { optional Meta meta = 1; } } extend Bag {optional Log log = 22;} message Empty {}';
    expect(await validate(text)).toEqual([]);
    providers.diagnostics.updateSettings({ unusedSymbols: true });
    const hints = (await validate(text)).filter(d => d.severity === DiagnosticSeverity.Hint);
    expect(hints.map(d => d.message)).toEqual(["Message 'Empty' is defined but never used"]);
  });

  it('only requests an import for same-package types, including map values and RPC types', async () => {
    add('syntax="proto3"; package p; message Record {}', 'file:///workspace/model.proto');
    const text =
      'syntax="proto3"; package p; message Page { Record item=1; map<string,Record> items=2; } service Api { rpc Get(Record) returns(Record); }';
    const result = await validate(text);
    expect(result).toHaveLength(4);
    for (const diag of result) {
      expect(diag.message).toBe("Type 'Record' is not imported");
      expect(diag.data).toMatchObject({ importPath: 'model.proto' });
    }
    const actions = providers.codeActions.getCodeActions(uri, result[0]!.range, { diagnostics: result }, text);
    expect(actions.some(a => a.isPreferred && a.title === 'Add import "model.proto"')).toBe(true);
    expect(await validate(text.replace('message Page', 'import "model.proto"; message Page'))).toEqual([]);
  });

  it('suggests qualification without reimporting a public dependency and escapes a shadowed package', async () => {
    add('syntax="proto3";package shared;message Record {}', 'file:///workspace/model.proto');
    add('syntax="proto3";import public "model.proto";', 'file:///workspace/facade.proto');
    const result = await validate(
      'syntax="proto3";package app;import "facade.proto";message Page {message shared {} Record item=1;}'
    );
    expect(result).toHaveLength(1);
    expect(result[0]?.message).toContain("must be fully qualified as '.shared.Record'");
    expect(result[0]?.message).not.toContain('requires import');
  });

  it('does not silently accept scalar and enum RPC types or duplicate method names', async () => {
    const result = await validate(
      'syntax="proto3"; enum Status { READY=0; } message Request {} service Api { rpc Get(Status) returns(string); rpc Get(Request) returns(Request); }'
    );
    expect(result.filter(d => d.code === ERROR_CODES.INVALID_RPC_TYPE)).toHaveLength(2);
    expect(result.filter(d => d.code === ERROR_CODES.DUPLICATE_RPC_NAME)).toHaveLength(1);
  });

  it('honors the reference error severity for missing imports', async () => {
    add('syntax="proto3"; package p; message Record {}', 'file:///workspace/model.proto');
    providers.diagnostics.updateSettings({
      severity: { ...DEFAULT_DIAGNOSTICS_SEVERITY_SETTINGS, referenceErrors: 'warning' },
    });
    expect(await validate('syntax="proto3";message X { p.Record item=1; }')).toMatchObject([
      { severity: DiagnosticSeverity.Warning },
    ]);
  });

  it('uses one workspace lookup for a batch of unknown types, and none when they all resolve', async () => {
    const all = jest.spyOn(providers.analyzer, 'getAllSymbols');
    const types = jest.spyOn(providers.analyzer, 'getTypeCompletions');
    const text =
      'syntax="proto3"; message Example { ' +
      Array.from({ length: 60 }, (_, i) => 'Absent' + i + ' f_' + i + '=' + (i + 1) + ';').join(' ') +
      ' }';
    expect(await validate(text.replace(/Absent\d+/g, 'string'))).toEqual([]);
    expect(all.mock.calls.length + types.mock.calls.length).toBe(0);
    expect(await validate(text)).toHaveLength(60);
    expect(all.mock.calls.length + types.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('checks nested extensions against the target ranges, resolving their fields in the declaring scope', async () => {
    const target = 'file:///workspace/target.proto';
    add('syntax="proto2"; package other; message Log { extensions 10 to 20; }', target);
    const text =
      'syntax="proto2";package p; import "target.proto"; message Owner { message Value {} extend other.Log { optional Value item = 20; } }';
    expect(await validate(text)).toEqual([]);
    const ds = await validate(text.replace('item = 20', 'item = 21'));
    expect(ds.map(d => d.message)).toEqual(["'other.Log' does not declare 21 as an extension number"]);
  });
  it('checks extension field types, modifiers, target type and duplicate numbers across declarations', async () => {
    const result = await validate(
      [
        'syntax="proto2";package p;',
        'message Log { extensions 10 to max; }',
        'enum Kind { TEST=1; }',
        'extend Kind {optional string id=12;}',
        'extend Log { required string value=11; optional Missing data=19000; }',
        'message Owner {extend .p.Log { optional group Meta=11 {optional int32 id=1; optional int64 count=1;} }}',
      ].join('\n')
    );
    expect(result.map(d => d.message)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/Kind.*not a message/),
        expect.stringMatching(/extension.*value.*required/i),
        expect.stringMatching(/Unknown type 'Missing'/),
        expect.stringMatching(/19000.*reserved/),
        expect.stringMatching(/Duplicate extension number 11/),
        expect.stringMatching(/Duplicate field number 1/),
      ])
    );
  });
  it('does not share extension numbers across distinct targets or validate disabled tag checks', async () => {
    const text =
      'syntax="proto2";message A {extensions 1 to 5;} message B {extensions 1 to 5;} extend A {optional int32 first=1;} extend B {optional int32 second=1;}';
    expect(await validate(text)).toEqual([]);
    providers.diagnostics.updateSettings({ fieldTagChecks: false });
    expect(await validate(text.replace('second=1', 'second=6'))).toEqual([]);
  });
  it('honors disabled tag checks and reports duplicate oneof members once per declaration', async () => {
    const source = 'syntax="proto3";message X {oneof id { string label=1; int32 number=1; }}';
    expect(await validate(source)).toHaveLength(2);
    providers.diagnostics.updateSettings({ fieldTagChecks: false });
    expect(await validate(source)).toEqual([]);
  });
});
