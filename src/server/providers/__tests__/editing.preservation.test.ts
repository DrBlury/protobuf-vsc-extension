import { TextDocument } from 'vscode-languageserver-textdocument';
import { CodeActionKind, type TextEdit } from 'vscode-languageserver/node';
import { ProtoParser } from '../../core/parser';
import { ImportEdits } from '../codeActions/imports';
import { ProviderRegistry } from '../../utils';
import { SemanticAnalyzer } from '../../core/analyzer';
import { ProtoFormatter } from '../formatter';
import { MigrationProvider } from '../migration';
import { CodeActionsProvider } from '../codeActions';
import { RenumberProvider } from '../renumber';
import { sourceTokens } from '../sourceTokens';

const uri = 'file:///api/preservation.proto';
const apply = (text: string, edits: TextEdit[]) =>
  TextDocument.applyEdits(TextDocument.create(uri, 'proto', 1, text), edits);
const code = (text: string) =>
  sourceTokens(text)
    .filter(token => token.kind !== 'comment')
    .map(token => token.text);

async function format(text: string, settings = {}) {
  const formatter = new ProtoFormatter();
  formatter.updateSettings(settings);
  return apply(text, await formatter.formatDocument(text, uri));
}

function organize(text: string): { text: string; edits: TextEdit[] } {
  const provider = new CodeActionsProvider(new SemanticAnalyzer(), new RenumberProvider(new ProtoParser()));
  provider.updateSettings({ organizeImports: { groupByCategory: false } });
  const action = provider.getCodeActions(
    uri,
    { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
    { diagnostics: [], only: [CodeActionKind.SourceOrganizeImports] },
    text
  )[0];
  const edits = action?.edit?.changes?.[uri] || [];
  return { text: apply(text, edits), edits };
}

describe('formatter preserves source meaning', () => {
  it.each([false, true])('preserves enum options and comments with alignment=%s', async alignFields => {
    const text = 'syntax = "proto3";\nenum E {\n  ZERO = 0 [(my.option) = 123]; // = 999\n}';
    const result = await format(text, { alignFields });
    expect(code(result)).toEqual(code(text));
    expect(result).toContain('// = 999');
    expect(await format(result, { alignFields })).toBe(result);
  });

  it('does not join a multiline tag behind a line comment', async () => {
    const text = 'syntax = "proto2";\nmessage T {\n optional string a = // tag below\n 1;\n}';
    const result = await format(text);
    expect(code(result)).toEqual(code(text));
    expect(result).toContain('// tag below\n');
    expect(await format(result)).toBe(result);
  });

  it('ignores comment and string braces when indenting', async () => {
    const text =
      'syntax = "proto2";\nmessage T { // }\noptional string value = 1 [default = "{"];\noptional int32 next = 2;\n}';
    const result = await format(text, { alignFields: false });
    expect(result).toContain('\n  optional int32 next = 2;');
    expect(code(result)).toEqual(code(text));
  });

  it('renumbers tags and inline declarations while preserving numeric options and comments', async () => {
    const text =
      'syntax = "proto2";\nmessage T {\n optional int32 a = 7 [default = 123]; // = 456\n optional int32 b = 9; optional int32 c = 10;\n}';
    const result = await format(text, { renumberOnFormat: true });
    const file = new ProtoParser().parse(result, uri);
    expect(file.messages[0]!.fields.map(field => field.number)).toEqual([1, 2, 3]);
    expect(result).toContain('default = 123');
    expect(result).toContain('// = 456');
    expect(await format(result, { renumberOnFormat: true })).toBe(result);
  });

  it('preserves enum reserved ranges during explicit renumbering', async () => {
    const text = 'syntax = "proto3";\nenum E { reserved 1 to 100000; ZERO = 0; NEXT = 100005; }';
    const result = apply(text, new RenumberProvider(new ProtoParser()).renumberDocument(text, uri));
    expect(new ProtoParser().parse(result, uri).enums[0]!.values.map(value => value.number)).toEqual([0, 100001]);
  });

  it('leaves the exclusive last line of a range untouched and ignores braces in earlier strings', async () => {
    const text =
      'syntax = "proto2";\noption java_package = "}";\nmessage T {\noptional string a = 1;\n optional int32 untouched=2;\n}';
    const formatter = new ProtoFormatter();
    const result = apply(
      text,
      await formatter.formatRange(text, { start: { line: 3, character: 0 }, end: { line: 4, character: 0 } }, uri)
    );
    expect(result).toContain('\n  optional string a = 1;\n optional int32 untouched=2;');
    expect(code(result)).toEqual(code(text));
  });
});

describe('migration applies non-overlapping source edits', () => {
  it('preserves comments, unrelated options and neighboring inline fields', () => {
    const text =
      'syntax = "proto2"; message T { required string a = 1 [default = "x,]", /* keep */ deprecated = true]; required int32 b = 2 [deprecated=true, default = 7]; }';
    const parser = new ProtoParser();
    const edits = new MigrationProvider().convertToProto3(parser.parse(text, uri), text, uri);
    const result = apply(text, edits);
    const file = parser.parse(result, uri);
    expect(file.syntaxErrors).toEqual([]);
    expect(file.syntax?.version).toBe('proto3');
    expect(file.messages[0]!.fields.map(field => field.modifier)).toEqual(['optional', 'optional']);
    expect(file.messages[0]!.fields.map(field => field.options?.map(option => option.name))).toEqual([
      ['deprecated'],
      ['deprecated'],
    ]);
    expect(result).toContain('/* keep */');
    expect(new MigrationProvider().convertToProto3(file, result, uri)).toEqual([]);
  });

  it('removes multiline standalone defaults and leaves default text in comments untouched', () => {
    const text =
      'syntax = "proto2";\nmessage T {\n // required default = 7\n required string a = 1 [\n default = "a\\"b,]"\n ];\n}';
    const parser = new ProtoParser();
    const result = apply(text, new MigrationProvider().convertToProto3(parser.parse(text, uri), text, uri));
    expect(parser.parse(result, uri).syntaxErrors).toEqual([]);
    expect(result).toContain('// required default = 7');
    expect(result).not.toContain('[');
  });

  it('preserves syntax comments and exactly one semicolon for both parser range conventions', () => {
    const text = 'syntax /* keep */ = "proto2" /* keep */; message T {}';
    for (const includeSemicolon of [false, true]) {
      const file = new ProtoParser().parse(text, uri);
      if (includeSemicolon) {
        file.syntax!.range.end.character = text.indexOf(';') + 1;
      }
      const result = apply(text, new MigrationProvider().convertToProto3(file, text, uri));
      expect(result).toBe(text.replace('proto2', 'proto3'));
    }
  });

  it('does not add a syntax declaration to an edition file', () => {
    const text = 'edition = "2023"; message T { string a = 1; }';
    expect(new MigrationProvider().convertToProto3(new ProtoParser().parse(text, uri), text, uri)).toEqual([]);
  });
});

describe('organize imports preserves source context', () => {
  it('only offers a compatible header and skips stale missing-declaration diagnostics', () => {
    const analyzer = new SemanticAnalyzer();
    const parser = new ProtoParser();
    const provider = new CodeActionsProvider(analyzer, new RenumberProvider(parser));
    const position = { line: 0, character: 0 };
    const range = { start: position, end: position };
    const headers = (text: string, message = 'Missing syntax or edition declaration') => {
      analyzer.updateFile(uri, parser.parse(text, uri));
      return provider
        .getCodeActions(uri, range, { diagnostics: [{ range, message }] }, text)
        .filter(action => action.title.startsWith('Insert '))
        .map(action => action.title);
    };
    const proto2 = 'message M { required string name=1 [default="unknown"]; }';
    expect(headers(proto2)).toEqual(['Insert syntax = "proto2";']);
    expect(headers('// license\nsyntax = "proto2"; ' + proto2)).toEqual([]);
    expect(headers('edition = "2024"; message M {}')).toEqual([]);
    expect(
      headers(
        'option features.field_presence = EXPLICIT;',
        "Edition feature 'features.field_presence' requires an edition declaration"
      )
    ).toEqual(['Insert edition = "2023";']);
  });

  it('inserts imports and missing declarations after a BOM, preserving CRLF', () => {
    const text = '\uFEFFmessage M {\r\n}\r\n';
    const imports = new ImportEdits(text);
    expect(apply(text, [imports.add(['dep.proto'])])).toBe('\uFEFFimport "dep.proto";\r\nmessage M {\r\n}\r\n');
    const provider = new CodeActionsProvider(new SemanticAnalyzer(), new RenumberProvider(new ProtoParser()));
    const position = { line: 0, character: 1 };
    const range = { start: position, end: position };
    const actions = provider.getCodeActions(
      uri,
      range,
      { diagnostics: [{ range, message: 'Missing syntax or edition declaration' }] },
      text
    );
    const declarations = actions.filter(action => action.title.startsWith('Insert '));
    expect(declarations).toHaveLength(2);
    for (const action of declarations) {
      expect(apply(text, action.edit!.changes![uri]!)).toBe(
        '\uFEFF' + action.title.slice('Insert '.length) + '\r\n' + text.slice(1)
      );
    }
  });
  it('preserves comments, single quotes, duplicate comments, and EOF boundaries', () => {
    const text =
      'syntax = "proto3";\n/* import "fake.proto"; */\nimport "z.proto"; // z comment\n// a documentation\nimport \'a.proto\';\nimport "z.proto"; // duplicate note';
    const result = organize(text);
    expect(result.edits).toHaveLength(1);
    expect(result.text).toContain('/* import "fake.proto"; */');
    expect(result.text).toContain('// a documentation');
    expect(result.text).toContain('// z comment');
    expect(result.text).toContain('// duplicate note');
    expect(new ProtoParser().parse(result.text, uri).imports.map(item => item.path)).toEqual(['a.proto', 'z.proto']);
    expect(organize(result.text).edits).toEqual([]);
  });

  it('preserves declarations adjacent to inline imports', () => {
    const text = 'syntax = "proto3"; import "z.proto"; import "a.proto"; message T {}';
    const result = organize(text).text;
    const file = new ProtoParser().parse(result, uri);
    expect(file.syntax?.version).toBe('proto3');
    expect(file.imports.map(item => item.path)).toEqual(['a.proto', 'z.proto']);
    expect(file.messages[0]?.name).toBe('T');
    expect(file.syntaxErrors).toEqual([]);
  });
});

describe('code actions preserve surrounding source', () => {
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };

  function fix(text: string, title: string, message = '', line = 0, character = 0) {
    const parser = new ProtoParser();
    const analyzer = new SemanticAnalyzer();
    analyzer.updateFile(uri, parser.parse(text, uri));
    const provider = new CodeActionsProvider(analyzer, new RenumberProvider(parser));
    const start = { line, character };
    const diagnostics = message ? [{ message, range: { start, end: start } }] : [];
    const actions = provider.getCodeActions(uri, range, { diagnostics }, text);
    const action = actions.find(item => item.title.startsWith(title));
    return action ? apply(text, action.edit!.changes![uri]!) : undefined;
  }

  it('updates just the package name and option value in a shared line', () => {
    const text = 'syntax = "proto3"; package old.name; option deprecated = /* why */ "f;alse"; message T {}';
    const packageMsg = "Package 'old.name' does not appear to match directory 'api'";
    const optionMsg = "Option 'deprecated' expects a boolean value";
    expect(fix(text, 'Set package', packageMsg, 0, text.indexOf('package'))).toBe(text.replace('old.name', 'api'));
    expect(fix(text, 'Set option', optionMsg, 0, text.indexOf('option'))).toBe(text.replace('"f;alse"', 'true'));
  });

  it('targets diagnosed field labels using the actual diagnostic messages and type positions', () => {
    const text =
      'syntax = "proto2"; message T { required string old = 1; required int32 b = 2; oneof x { optional bool c = 3; } }';
    const required = "'required' fields are deprecated";
    const oneof = "Field 'c' in oneof 'x' cannot use modifier 'optional'";
    expect(fix(text, "Replace 'required'", required, 0, text.indexOf('int32'))).toBe(
      text.replace('required int32', 'optional int32')
    );
    expect(fix(text, 'Remove modifier from oneof field', oneof, 0, text.indexOf('bool'))).toBe(
      text.replace('optional bool', 'bool')
    );
  });

  it('fixes editions labels without deleting adjacent declarations, comments, or existing field presence', () => {
    const text = [
      'edition = "2023";',
      '/* example:',
      'optional string fake = 1;',
      '*/',
      'message T {',
      '  optional string a = 1; required int32 b = 2; // keep both',
      '  optional string c = 3 [features.field_presence = IMPLICIT];',
      '  optional /* keep */ string d = 4 [',
      '    json_name = "end];" // keep',
      '  ];',
      '}',
    ].join('\r\n');
    const result = fix(text, 'Fix editions modifiers')!;
    expect(result).toContain('optional string fake = 1;');
    expect(result).toContain(
      'string a = 1 [features.field_presence = EXPLICIT]; int32 b = 2 [features.field_presence = LEGACY_REQUIRED]; // keep both'
    );
    expect(result).toContain('string c = 3 [features.field_presence = IMPLICIT];');
    expect(result).toContain('/* keep */ string d = 4 [\r\n');
    expect(result).toContain('json_name = "end];"');
    expect(result).toContain('// keep\r\n');
    const doc = new ProtoParser().parse(result, uri);
    expect(doc.syntaxErrors).toEqual([]);
    expect(doc.messages[0]!.fields.map(field => field.modifier)).toEqual([undefined, undefined, undefined, undefined]);
    expect(fix(result, 'Fix editions modifiers')).toBeUndefined();
  });

  it('only fixes the diagnosed field even with two matching labels on the same line', () => {
    const line = '  optional int32 a = 1; optional string b = 2; // units';
    const text = 'edition = "2023";\nmessage T {\n' + line + '\n}';
    const message = "'optional' label is not allowed in editions";
    const column = line.indexOf('string');
    expect(fix(text, "Convert 'optional'", message, 2, column)).toBe(
      text.replace('optional string b = 2;', 'string b = 2 [features.field_presence = EXPLICIT];')
    );
    expect(fix(text, "Remove 'optional'", message, 2, column)).toBe(text.replace('optional string', 'string'));
  });

  it('ignores a commented edition declaration in a proto2 file', () => {
    const text = '/*\nedition = "2023";\n*/\nsyntax = "proto2";\nmessage T {\n  required string name = 1;\n}';
    expect(fix(text, 'Fix editions modifiers')).toBeUndefined();
  });

  it('removes only the diagnosed import, including from the combined action', () => {
    const text = 'syntax = "proto3"; import "keep.proto"; import "gone.proto"; message T {} // keep';
    const column = text.indexOf('import "gone');
    for (const title of ['Remove unused import', 'Fix imports']) {
      expect(fix(text, title, "Unused import 'gone.proto'", 0, column)).toBe(text.replace('import "gone.proto";', ''));
    }
    expect(fix(text, 'Remove unresolved import', "Import 'gone.proto' cannot be resolved", 0, column)).toBe(
      text.replace('import "gone.proto";', '')
    );
    expect(fix(text, 'Remove unused import', "Unused import 'stale.proto'", 0, column)).toBeUndefined();
  });

  it('replaces only the import path and preserves modifiers, comments and quoted values', () => {
    const text = 'syntax = "proto3"; import public "old.proto"; // "old.proto"\noption java_package = "old.proto";';
    const message = 'Type should be imported via "new.proto" instead of "old.proto"';
    expect(fix(text, 'Replace import', message)).toBe(text.replace('public "old.proto"', 'public "new.proto"'));
  });

  it('preserves type casing and places imports after real edition headers, outside multiline comments', () => {
    const text =
      'edition = "2023"; /*\nimport "google/protobuf/timestamp.proto";\n*/\nmessage T { google.protobuf.Timestamp t = 1; }';
    const result = fix(text, 'Add import', "Unknown type '.google.protobuf.Timestamp'", 3, 12)!;
    expect(result).toBeDefined();
    expect(result).toMatch(/^edition = "2023";/);
    const parsed = new ProtoParser().parse(result, uri);
    expect(parsed.imports.map(imp => imp.path)).toEqual(['google/protobuf/timestamp.proto']);
    expect(parsed.syntaxErrors).toEqual([]);
    expect(fix(result, 'Add import', "Unknown type 'Timestamp'")).toBeUndefined();
  });

  it('distinguishes a real single-quoted import from an option or comment containing the path', () => {
    const text = 'edition = "2023";\noption java_package = "other.proto";\nmessage T {}';
    const message = 'Type "Other" is not imported. Add import "other.proto"';
    expect(fix(text, 'Add missing imports', message)).toBe(text.replace('\noption', '\nimport "other.proto";\noption'));
    expect(fix("import 'other.proto';\nmessage T {}", 'Add missing imports', message)).toBeUndefined();
  });

  it('escapes quoted filenames and uses the existing EOL when inserting into an inline file', () => {
    const text = 'edition = "2024"; message Keep {}\r\n';
    const path = 'folder/"a".proto';
    const result = apply(text, [new ImportEdits(text).add([path])]);
    expect(result).toBe('edition = "2024";\r\nimport "folder/\\"a\\".proto";\r\n message Keep {}\r\n');
    expect(new ImportEdits(result).has(path)).toBe(true);
  });

  it('keeps inline neighbors out of moved trailing line comments when sorting imports', () => {
    const text = 'syntax = "proto3";\nimport "z.proto"; // z\nimport "a.proto"; message Keep {}';
    const result = organize(text).text;
    expect(new ProtoParser().parse(result, uri).messages[0]?.name).toBe('Keep');
    expect(organize(result).edits).toEqual([]);
  });
});

describe('first enum value validation and quick fixes', () => {
  it('avoids adding symbols already used by another enum in the parent scope', async () => {
    const providers = new ProviderRegistry();
    const text = 'syntax="proto3"; message M { enum State { READY=1; } enum Other { STATE_UNKNOWN=0; } }';
    const file = providers.parser.parse(text, uri);
    providers.analyzer.updateFile(uri, file);
    const diagnostics = await providers.diagnostics.validate(uri, file, providers, text);
    const diagnostic = diagnostics.find(item => item.message.includes('First enum value'))!;
    const actions = providers.codeActions.getCodeActions(uri, diagnostic.range, { diagnostics: [diagnostic] }, text);
    expect(actions.some(action => action.title.includes('UNKNOWN = 0'))).toBe(false);
  });

  it.each([
    ['ACTIVE = 1;', true],
    ['ACTIVE = 1; NONE = 0;', false],
    ['ACTIVE = 1; reserved 0;', false],
    ['STATUS_UNKNOWN = 1;', false],
  ] as const)('checks the first declared value and avoids conflicts for %s', async (values, canInsert) => {
    const providers = new ProviderRegistry();
    const text = `syntax = "proto3"; message Outer { enum Status /* { */ { ${values} } }`;
    const file = providers.parser.parse(text, uri);
    providers.analyzer.updateFile(uri, file);
    const diagnostics = await providers.diagnostics.validate(uri, file, providers, text);
    const diagnostic = diagnostics.find(item => item.message.includes('First enum value'));
    expect(diagnostic).toBeDefined();
    const actions = providers.codeActions.getCodeActions(uri, diagnostic!.range, { diagnostics: [diagnostic!] }, text);
    const add = actions.find(item => item.title.includes('UNKNOWN = 0'));
    expect(Boolean(add)).toBe(canInsert);
    if (canInsert) {
      const fixed = apply(text, add!.edit!.changes![uri]!);
      const result = providers.parser.parse(fixed, uri);
      expect(result.syntaxErrors).toEqual([]);
      expect(result.messages[0]!.nestedEnums[0]!.values.map(value => value.number)).toEqual([0, 1]);
    }
  });
});
