import * as fs from 'node:fs';
import * as path from 'node:path';
import { Language } from 'web-tree-sitter';
import { DiagnosticSeverity } from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { ProtoParser } from '../../core/parser';
import type { IProtoParser } from '../../core/parserFactory';
import { initTreeSitterParser, TreeSitterProtoParser } from '../../core/treeSitterParser';
import { BreakingChangeDetector } from '../breaking';

jest.unmock('web-tree-sitter');

const wasm = path.resolve(__dirname, '../../../../tree-sitter-proto/tree-sitter-proto.wasm');
const modes = fs.existsSync(wasm) || process.env.REQUIRE_TREE_SITTER ? ['legacy', 'tree-sitter'] : ['legacy'];
const uri = 'file:///shipping.proto';
const error = DiagnosticSeverity.Error;
const warning = DiagnosticSeverity.Warning;

describe.each(modes)('schema contract comparison (%s)', mode => {
  let parser: IProtoParser;
  let detector: BreakingChangeDetector;

  beforeAll(async () => {
    if (mode === 'legacy') {
      parser = new ProtoParser();
      return;
    }
    // Real grammar bytes avoid an unsupported dynamic fs import from Jest.
    const load = Language.load.bind(Language);
    const spy = jest
      .spyOn(Language, 'load')
      .mockImplementationOnce(input => load(typeof input === 'string' ? fs.readFileSync(input) : input));
    try {
      await initTreeSitterParser(wasm);
    } finally {
      spy.mockRestore();
    }
    parser = new TreeSitterProtoParser();
  });

  beforeEach(() => {
    detector = new BreakingChangeDetector();
  });

  function compare(before: string, after: string, syntax: 'proto2' | 'proto3' = 'proto3') {
    const header = 'syntax = "' + syntax + '";\n';
    const baseline = parser.parse(header + before, uri);
    const current = parser.parse(header + after, uri);
    expect(baseline.syntaxErrors ?? []).toEqual([]);
    expect(current.syntaxErrors ?? []).toEqual([]);
    const document = TextDocument.create(uri, 'proto', 1, header + after);
    return detector.detectBreakingChanges(current, baseline).map(d => ({
      code: d.code,
      severity: d.severity,
      selection: document.getText(d.range),
      message: d.message,
    }));
  }

  function fields(before: string, after: string, syntax: 'proto2' | 'proto3' = 'proto3') {
    return compare('message Order { ' + before + ' }', 'message Order { ' + after + ' }', syntax);
  }

  it('checks both directions of streaming even without a custom rule list', () => {
    const request = 'message Query {} message Event {} service Feed { ';
    const unary = request + 'rpc Poll(Query) returns (Event); }';
    const bidi = request + 'rpc Poll(stream Query) returns (stream Event); }';
    for (const changes of [compare(unary, bidi), compare(bidi, unary)]) {
      expect(changes).toEqual([
        expect.objectContaining({ code: 'RPC_SAME_CLIENT_STREAMING', severity: error, selection: 'Poll' }),
        expect.objectContaining({ code: 'RPC_SAME_SERVER_STREAMING', severity: error, selection: 'Poll' }),
      ]);
    }
  });

  it('distinguishes package addition, rename and removal without flagging a brand new API', () => {
    const declarations = 'message Item {}';
    const v1 = 'package api.v1; ' + declarations;
    const v2 = 'package api.v2; ' + declarations;
    expect(compare(declarations, v1)).toMatchObject([{ code: 'PACKAGE_SAME_NAME', severity: error }]);
    expect(compare(v1, v2)).toMatchObject([
      { code: 'PACKAGE_SAME_NAME', severity: error, message: expect.stringMatching(/api\.v1.*api\.v2/) },
    ]);
    expect(compare(v1, declarations)).toMatchObject([{ code: 'PACKAGE_NO_DELETE', severity: error }]);
    expect(compare('', v1)).toEqual([]);
  });

  it.each([
    ['map<string, int64> sizes = 1;', 'map<int32, int64> sizes = 1;'],
    ['map<string, int64> sizes = 1;', 'map<string, bool> sizes = 1;'],
    ['map<string, int64> sizes = 1;', 'int64 sizes = 1;'],
    ['oneof address { string street = 1; }', 'oneof address { bytes street = 1; }'],
  ])('compares shape and declared type from %s to %s', (before, after) => {
    expect(fields(before, after)).toMatchObject([{ code: 'FIELD_SAME_TYPE', severity: error }]);
  });

  it.each([
    ['oneof payment { string card = 5; }', 'string card = 5;'],
    ['string card = 5;', 'oneof payment { string card = 5; }'],
    ['oneof old { string card = 5; }', 'oneof payment { string card = 5; }'],
  ])('compares ownership without a spurious deletion for %s → %s', (before, after) => {
    expect(fields(before, after)).toMatchObject([{ code: 'FIELD_SAME_ONEOF', severity: warning, selection: 'card' }]);
  });

  it.each([
    ['string id = 5;', 'string id = 12;'],
    ['map<string, int32> id = 5;', 'map<string, int32> id = 12;'],
    ['oneof choice { string id = 5; }', 'oneof choice { string id = 12; }'],
  ])('checks removals and tag moves for %s even with an explicit reservation', (oldField, newField) => {
    expect(fields(oldField, '')).toMatchObject([{ code: 'FIELD_NO_DELETE', severity: error }]);
    expect(fields(oldField, 'reserved 1 to 5;')).toEqual([]);
    expect(fields(oldField, 'reserved 5; ' + newField)).toMatchObject([
      {
        code: 'FIELD_SAME_NUMBER',
        severity: error,
        selection: 'id',
        message: expect.stringMatching(/Order\.id.*5.*12/),
      },
    ]);
  });

  it('reports both sides of a swap once and ignores declaration reorder', () => {
    const old = 'string name = 1; int64 count = 2;';
    expect(fields(old, 'int64 count = 2; string name = 1;')).toEqual([]);
    expect(fields(old, 'int64 count = 1; string name = 2;')).toMatchObject([
      { code: 'FIELD_SAME_NUMBER', selection: 'name' },
      { code: 'FIELD_SAME_NUMBER', selection: 'count' },
    ]);
  });

  it('distinguishes a new required field on a vacated tag from a displaced declaration', () => {
    expect(fields('optional string id=1;', 'optional string id=2; required int32 count=1;', 'proto2')).toMatchObject([
      { code: 'FIELD_SAME_NUMBER', selection: 'id' },
      { code: 'FIELD_NO_REQUIRED_ADD', selection: 'count' },
    ]);
    expect(fields('string id=1; int32 count=2;', 'string id=2;')).toMatchObject([
      { code: 'FIELD_SAME_NUMBER', selection: 'id' },
      { code: 'FIELD_NO_DELETE', message: expect.stringContaining('Order.count') },
    ]);
  });

  it('distinguishes scalar presence from cardinality and required status changes', () => {
    expect(fields('string id = 1;', 'optional string id = 1;')).toMatchObject([
      { code: 'FIELD_SAME_LABEL', severity: warning },
    ]);
    expect(fields('string id = 1;', 'repeated string id = 1;')).toMatchObject([
      { code: 'FIELD_SAME_LABEL', severity: error },
    ]);
    expect(fields('optional string id = 1;', 'required string id = 1;', 'proto2')).toMatchObject([
      { code: 'FIELD_SAME_LABEL', severity: error },
    ]);
    expect(fields('', 'required string id = 1;', 'proto2')).toMatchObject([
      { code: 'FIELD_NO_REQUIRED_ADD', severity: error },
    ]);
    expect(fields('required string id = 1;', 'reserved 1;', 'proto2')).toMatchObject([
      { code: 'FIELD_NO_DELETE', severity: error },
    ]);
    expect(compare('', 'message New { required string id = 1; }', 'proto2')).toEqual([]);
  });

  it('checks nested group fields and includes their enclosing path', () => {
    const group = (type: string) => 'optional group Contact = 2 { optional ' + type + ' code = 1; }';
    expect(fields(group('string'), group('int32'), 'proto2')).toMatchObject([
      { code: 'FIELD_SAME_TYPE', selection: 'int32', message: expect.stringContaining('Order.Contact.code') },
    ]);
  });

  it('uses the effective JSON key and avoids duplicate warnings on a normal rename', () => {
    const plain = 'string address_line = 1;';
    expect(fields(plain, 'string address_line = 1 [json_name = "addressLine"];')).toEqual([]);
    expect(fields(plain, 'string address_line = 1 [json_name = "street"];')).toMatchObject([
      { code: 'FIELD_SAME_JSON_NAME', severity: warning, message: expect.stringMatching(/addressLine.*street/) },
    ]);
    expect(fields(plain, 'string street = 1;')).toMatchObject([{ code: 'FIELD_SAME_NAME', severity: warning }]);
  });

  it('distinguishes an alias from a rename, a value removal and a number change', () => {
    const status = (values: string) => 'enum Status { UNKNOWN=0; ' + values + ' }';
    const aliases = (values: string) => 'enum Status { option allow_alias = true; UNKNOWN=0; ' + values + ' }';
    const before = aliases('READY = 1; OK = 1;');
    expect(compare(before, before)).toEqual([]);
    expect(compare(before, aliases('READY = 1; OK = 1; ACTIVE = 1;'))).toEqual([]);
    for (const survivor of ['OK', 'READY']) {
      const changes = compare(before, status(survivor + ' = 1;'));
      expect(changes).toMatchObject([{ code: 'ENUM_VALUE_NO_DELETE', severity: warning }]);
      expect(changes[0]?.message).toContain(survivor === 'OK' ? 'Status.READY' : 'Status.OK');
    }
    expect(compare(status('READY = 1;'), status('OPEN = 1;'))).toMatchObject([
      { code: 'ENUM_VALUE_SAME_NAME', severity: warning },
    ]);
    expect(compare(status('READY = 1;'), status(''))).toMatchObject([
      { code: 'ENUM_VALUE_NO_DELETE', severity: error },
    ]);
    expect(compare(before, status('READY = 1; OK = -2;'))).toMatchObject([
      { code: 'ENUM_VALUE_SAME_NUMBER', severity: error, selection: 'OK' },
    ]);
    expect(compare(status('READY = 1;'), status('reserved 1; READY = 2;'))).toMatchObject([
      { code: 'ENUM_VALUE_SAME_NUMBER', severity: error },
    ]);
  });

  it.each([
    ['message Item { ', 'RESERVED_MESSAGE_NO_DELETE', '536870911'],
    ['enum Item { UNKNOWN = 0; ', 'RESERVED_ENUM_NO_DELETE', '2147483647'],
  ])('compares reserved sets without expanding ranges for %s', (open, rule, maximum) => {
    const original = open + 'reserved "retired", "old"; reserved 2 to max; }';
    const same = open + 'reserved "old"; reserved 9 to ' + maximum + ', 2 to 8; reserved "retired"; }';
    expect(compare(original, same)).toEqual([]);
    const reduced = open + 'reserved "old"; reserved 2 to 7, 9 to max; }';
    expect(compare(original, reduced)).toMatchObject([
      { code: rule, severity: warning, message: expect.stringContaining('retired') },
      { code: rule, severity: warning, message: expect.stringContaining('number 8') },
    ]);
  });

  it('reports disjoint reservation gaps once each, including a range spanning several original sets', () => {
    expect(fields('reserved 2 to 10, 12 to 18, 30 to 44;', 'reserved 1, 3 to 5, 7 to 17, 24 to 40;')).toMatchObject([
      { message: expect.stringContaining('number 2') },
      { message: expect.stringContaining('number 6') },
      { message: expect.stringContaining('number 18') },
      { message: expect.stringContaining('numbers 41 to 44') },
    ]);
  });

  it('preserves explicit rule filtering on combined changes', () => {
    detector.updateSettings({ rules: ['FIELD_SAME_ONEOF'] });
    expect(fields('oneof delivery { string id=1; }', 'bytes id=2;')).toMatchObject([{ code: 'FIELD_SAME_ONEOF' }]);
    detector.updateSettings({ rules: [] });
    expect(fields('oneof delivery { string id=1; }', 'bytes id=2;')).toEqual([]);
  });
});
