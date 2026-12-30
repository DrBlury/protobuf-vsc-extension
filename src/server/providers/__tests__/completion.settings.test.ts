import { TextDocument, type TextEdit } from 'vscode-languageserver-textdocument';
import { ProviderRegistry } from '../../utils/providerRegistry';
import { defaultSettings } from '../../utils/types';

describe('completion edits and number suggestions', () => {
  const uri = 'file:///project/main.proto';
  let providers: ProviderRegistry;

  beforeEach(() => {
    providers = new ProviderRegistry();
    providers.setWorkspaceRoots(['/project']);
  });

  function complete(source: string) {
    const cursor = source.indexOf('|');
    const text = source.replace('|', '');
    const document = TextDocument.create(uri, 'proto', 1, text);
    const position = document.positionAt(cursor);
    providers.analyzer.updateFile(uri, providers.parser.parse(text, uri));
    const items = providers.completion.getCompletions(
      uri,
      position,
      text.split(/\r?\n/)[position.line]!,
      undefined,
      text
    );
    return { document, items };
  }

  const other = 'file:///project/shared.proto';
  function addSharedType() {
    providers.analyzer.updateFile(
      other,
      providers.parser.parse('syntax = "proto3"; package shared; message Request {}', other)
    );
  }

  function accept(source: string, label: string) {
    const { items, document } = complete(source);
    const item = items.find(entry => entry.label === label);
    expect(item?.textEdit).toBeDefined();
    return TextDocument.applyEdits(document, [item!.textEdit as TextEdit, ...(item!.additionalTextEdits ?? [])]);
  }

  it.each([
    ['message M { str|ing name = 1; }', 'string'],
    ['message M { optional str|ing name = 1; }', 'string'],
    ['message M { map < str|ing, int32> counts = 1; }', 'string'],
    ['message M { map<string, int|32> counts = 1; }', 'int32'],
    ['message M { string a = 1; rep|eated string b = 2; }', 'repeated'],
    ['message Outer { message Entry {} } message M { Outer.En|try item = 1; }', 'Entry'],
    ['message Host { message Outer { message Entry {} } Outer.En|try item = 1; }', 'Entry'],
    ['message Host { message Outer { message Entry {} } message M { Outer.En|try item = 1; } }', 'Entry'],
    ['message Outer { message Entry {} } message M { .pkg.Outer.En|try item = 1; }', 'Entry'],
    ['message Outer { message Entry {} } message M { map<string, Outer.En|try> values = 1; }', 'Entry'],
    ['message Request {} service S { rpc Get(stream Req|uest) returns (Request); }', 'Request'],
    ['message Request {} service S { rpc Get(.pkg.Re|quest) returns (Request); }', 'Request'],
    ['message Request {} service S { rpc Get(Request) returns (stream .pkg.Re|quest); }', 'Request'],
  ])('replaces only the existing token in %s', (body, label) => {
    const text = 'syntax="proto3";\npackage pkg;\n' + body;
    expect(accept(text, label)).toBe(text.replace('|', ''));
  });

  it('auto-imports a map value without overwriting the map key or remaining declaration', () => {
    addSharedType();
    const body = 'message M { map<string, Req|uest> requests = 1; }';
    expect(accept('syntax="proto3";\n' + body, 'Request')).toBe(
      'syntax="proto3";\nimport "shared.proto";\nmessage M { map<string, shared.Request> requests = 1; }'
    );
  });

  it.each(['edition = "20|24";', "edition = '20|24';", 'edition = "|";', 'edition = "|', 'edition = |"2024";'])(
    'keeps a single pair of edition quotes for %s',
    source => {
      const quote = source.includes("'") ? "'" : '"';
      expect(accept(source, '2023')).toBe('edition = ' + quote + '2023' + quote + (source.endsWith(';') ? ';' : ''));
    }
  );

  it('checks window boundaries before suggesting assignment text or field names', () => {
    const { items } = complete('message User { string |existing = 3; }');
    expect(items.some(item => item.detail?.startsWith('Suggested field name'))).toBe(false);
    expect(accept('message User { string |= 3; }', 'name')).toBe('message User { string name = 3; }');
    expect(complete('message User {\n optional |\n}').items.some(item => item.label === 'java_package')).toBe(false);
  });

  it('avoids field names taken by siblings, oneofs, maps and reservations in this message', () => {
    const source =
      'message M { reserved "title"; string id = 1; oneof data { string name = 2; } map<int32,string> description = 3;\n string |\n}';
    const names = complete(source)
      .items.filter(item => item.detail === 'Suggested field name for string')
      .map(item => item.label);
    expect(names).toContain('value');
    for (const used of ['id', 'name', 'title', 'description']) {
      expect(names).not.toContain(used);
    }
  });

  it.each([
    'message M { string id|\n  = 2; }',
    'message M { string id = | // number below\n  2; }',
    'message M { string id = | /* placeholder */ 0x02; }',
  ])('does not duplicate an existing assignment in %s', source => {
    const items = complete(source).items;
    expect(
      items.some(
        item => item.detail === 'Next available field number' || item.detail === 'Insert next field tag and semicolon'
      )
    ).toBe(false);
  });

  it('offers fields in multiline option lists without adding duplicate option names or assignments', () => {
    const source = 'message M {\n  string id = 1 [\n    json_name = "id[0]",\n    dep|recated = false\n  ];\n}';
    expect(complete(source).items.some(item => item.label === 'json_name')).toBe(false);
    expect(accept(source, 'deprecated')).toBe(source.replace('|', ''));
    expect(accept('message M { string id = 1 [|]; }', 'deprecated')).toBe(
      'message M { string id = 1 [deprecated = true]; }'
    );
    expect(accept('message M { string id = 1 [deprecated = f|alse]; }', 'false')).toBe(
      'message M { string id = 1 [deprecated = false]; }'
    );
    expect(accept('option java_pack|age = "actual";', 'java_package')).toBe('option java_package = "actual";');
  });

  it('only offers field-scoped options and allows explicit packing for repeated numbers', () => {
    const source = 'syntax="proto3"; message M { repeated int32 id = 1 [|]; }';
    const labels = complete(source).items.map(item => item.label);
    expect(labels).toContain('(buf.validate.field)');
    expect(labels).not.toContain('(buf.validate.message)');
    expect(labels).not.toContain('(google.api.http)');
    expect(labels).not.toContain('features');
    expect(accept(source, 'packed')).toBe(source.replace('|', 'packed = true'));
    expect(complete(source.replace('int32', 'string')).items.some(item => item.label === 'packed')).toBe(false);
  });

  it('suggests the unqualified type name as a field name', () => {
    expect(accept('message M { billing.BillingAddress |= 1; }', 'billing_address')).toBe(
      'message M { billing.BillingAddress billing_address = 1; }'
    );
  });

  it.each([
    ['message Foo { int32 id = 4; string title = |; }', '5'],
    ['message Foo { int32 id = 4; string title = |; int32 age = 7; }', '8'],
    ['message Foo { int32 id = 4; string title = | // comment\n}', '5;'],
    ['message Foo { int32 id = 4; string title|; }', ' = 5'],
    ['message Foo { oneof pick { int32 id = 3; string title = | } }', '4;'],
    ['message M { int32 id = 4; string title = |\n  ; }', '5'],
    ['message M { int32 id = 4; string title = | [deprecated = true]; int32 other = 7; }', '8'],
    ['message M { int32 id = 4; string title =\n  |; }', '5'],
    ['enum E { NONE = 0; reserved 1 to 7; ACTIVE = |; }', '8'],
  ])('uses the entire numbering scope and keeps existing punctuation in %s', (source, expected) => {
    const { items, document } = complete(source);
    const item = items.find(
      entry =>
        entry.detail === 'Next available field number' ||
        entry.detail === 'Insert next field tag and semicolon' ||
        entry.detail === 'Insert next enum value number'
    );
    expect(item?.textEdit).toBeDefined();
    expect(TextDocument.applyEdits(document, [item!.textEdit as TextEdit])).toBe(source.replace('|', expected));
  });

  it.each([
    '/*\n  str|\n*/',
    '// option |',
    '/* import "google/prot|" */',
    'message M { string value = 1; // features.|\n}',
    'option java_package = "x.features.|";',
  ])('does not propose code while typing in comments or ordinary strings in %s', source => {
    expect(complete(source).items).toEqual([]);
  });

  it('escapes the chosen import path using the existing quote delimiter', () => {
    const target = 'file:///project/it%27s.proto';
    providers.analyzer.updateFile(target, providers.parser.parse('message Ref {}', target));
    expect(accept("import 'it|';", "it's.proto")).toBe("import 'it\\'s.proto';");
    expect(complete('import "|";').items.map(item => item.label)).not.toContain('it%27s.proto');
  });

  it('keeps existing edition feature values and avoids invalid modifiers', () => {
    const source = 'edition = "2023"; message M { int32 id = 1 [features.field_presence = EX|PLICIT]; }';
    expect(accept(source, 'EXPLICIT')).toBe(source.replace('|', ''));
    const labels = (header: string) => complete(header + ' message Foo { | }').items.map(item => item.label);
    expect(labels('syntax="proto2";')).toContain('required');
    expect(labels('syntax="proto3";')).not.toContain('required');
    expect(labels('edition="2024";')).not.toContain('optional');
  });

  it('treats type names shared with Object properties as normal identifiers', () => {
    for (const name of ['constructor', 'toString', '__proto__']) {
      expect(providers.completion.getFieldNameSuggestions(name)).toEqual([]);
    }
  });

  it('inserts a missing import once, after header comments, preserving CRLF and the typed field', () => {
    addSharedType();
    const { items, document } = complete(
      'syntax = "proto3";\r\npackage test; // header\r\nmessage Foo {\r\n  Req| data = 1;\r\n}'
    );
    const request = items.find(item => item.label === 'Request')!;
    expect(request.additionalTextEdits).toHaveLength(1);
    expect(TextDocument.applyEdits(document, [request.textEdit as TextEdit, ...request.additionalTextEdits!])).toBe(
      'syntax = "proto3";\r\npackage test; // header\r\nimport "shared.proto";\r\nmessage Foo {\r\n  shared.Request data = 1;\r\n}'
    );
  });

  it('qualifies an auto-import when a nested type shadows the short name', () => {
    addSharedType();
    const { items } = complete('package shared;\nmessage Foo {\n  message Request {}\n  Req| data = 1;\n}');
    const request = items.find(item => item.detail === 'shared.Request')!;
    expect(request.additionalTextEdits).toHaveLength(1);
    expect((request.textEdit as TextEdit).newText).toBe('.shared.Request');
  });

  it('keeps auto-imports local when separate projects declare the same qualified type', () => {
    providers.setWorkspaceRoots(['/project', '/other']);
    providers.analyzer.setImportPaths(['/project/api', '/other/api']);
    for (const root of ['/project', '/other']) {
      const file = 'file://' + root + '/api/model.proto';
      providers.analyzer.updateFile(file, providers.parser.parse('package shared; message Request {}', file));
    }
    const { items } = complete('package local;\nmessage Foo {\n  Req| data = 1;\n}');
    const matches = items.filter(item => item.detail === 'shared.Request');
    expect(matches).toHaveLength(1);
    expect(matches[0]?.additionalTextEdits?.[0]?.newText).toContain('import "model.proto";');
  });

  it('honors a nested name that shadows an import inside a proto2 group', () => {
    addSharedType();
    const { items } = complete(
      'syntax = "proto2";\npackage shared;\nmessage Foo {\n  optional group Part = 1 {\n    message Request {}\n    optional Req| data = 2;\n  }\n}'
    );
    const request = items.find(item => item.detail === 'shared.Request')!;
    expect((request.textEdit as TextEdit).newText).toBe('.shared.Request');
  });

  it.each(['"', "'"])('offers fields of the exact enclosing message for a CEL string quoted with %s', quote => {
    const { items } = complete(
      [
        'syntax = "proto3";',
        'message One { message Entry { string wrong = 1; } }',
        'message Two {',
        '  message Entry {',
        '    option (buf.validate.message).cel = {',
        '      message: "include literal } braces"',
        '      expression: ' + quote + 'this.|' + quote,
        '    };',
        '    string right = 1;',
        '  }',
        '  string parent = 2;',
        '}',
      ].join('\n')
    );
    expect(items.map(item => item.label)).toEqual(['right']);
  });

  it('provides CEL option fields while the block and message are incomplete', () => {
    const { items } = complete('message Entry {\n  option (buf.validate.message).cel = {\n    |');
    expect(items.map(item => item.label)).toContain('expression');
  });

  it('waits for the field name before offering a tag after a label and type', () => {
    const { items } = complete('message Foo {\n  optional string|\n}');
    expect(items.some(item => item.detail === 'Insert next field tag and semicolon')).toBe(false);
  });

  it('does not re-import publicly visible types or add imports when disabled', () => {
    addSharedType();
    const facade = 'file:///project/facade.proto';
    providers.analyzer.updateFile(facade, providers.parser.parse('import public "shared.proto";', facade));
    const rpc = 'service Api {\n  rpc Call(Req|) returns (Response);\n}';
    const request = (header: string) =>
      complete('syntax = "proto3";\n' + header + rpc).items.find(item => item.label === 'Request')!;
    expect(request('import "facade.proto";\n').additionalTextEdits).toBeUndefined();
    expect(request('').additionalTextEdits).toHaveLength(1);
    providers.completion.updateSettings({ ...defaultSettings.protobuf.completion, autoImport: false }, true);
    expect(request('').additionalTextEdits).toBeUndefined();
  });

  it('replaces the typed path inside quotes instead of duplicating directory prefixes', () => {
    const { items, document } = complete('import public "google/prot|";');
    const timestamp = items.find(item => item.label === 'google/protobuf/timestamp.proto')!;
    expect(timestamp.textEdit).toBeDefined();
    expect(TextDocument.applyEdits(document, [timestamp.textEdit as TextEdit])).toBe(
      'import public "google/protobuf/timestamp.proto";'
    );
  });

  it.each([
    ['message Foo {\n  reserved 1 to 500000;\n  string id = |\n}', '500001;'],
    ['message Foo {\n  reserved 20 to max;\n  string id = |\n}', '1;'],
    ['message Foo {\n  string id = 1; string name = 8; // }\n  oneof choice {\n    bytes data = |\n  }\n}', '9;'],
    ['message Foo {\n  message Inner { string nested = 70; }\n  string id = |\n}', '1;'],
    ['message Foo {\n  int32 count = 18999;\n  string id = |', '20000;'],
    ['enum Status {\n  NONE = 0 [deprecated=true];\n  reserved 1 to 20;\n  NEXT = |\n}', '21;'],
  ])('suggests a valid next tag for %s', (body, expected) => {
    const { items } = complete('syntax = "proto3";\n' + body);
    expect(items.filter(item => item.insertText?.match(/^\d+;$/)).map(item => item.insertText)).toEqual([expected]);
  });

  it('does not suggest an illegal tag when the range is exhausted', () => {
    const { items } = complete('message Foo {\n  reserved 1 to max;\n  string id = |\n}');
    expect(items.some(item => item.insertText?.match(/^\d+;$/))).toBe(false);
  });

  it('inserts after a field name and respects configured start and increment', () => {
    providers.renumber.updateSettings({ startNumber: 5, increment: 3 });
    const { items, document } = complete('message Foo {\n  reserved 5;\n  string id|\n}');
    const assignment = items.find(item => item.detail === 'Insert next field tag and semicolon')!;
    expect(assignment.textEdit).toBeDefined();
    expect(TextDocument.applyEdits(document, [assignment.textEdit as TextEdit])).toContain('string id = 8;');
  });
});
