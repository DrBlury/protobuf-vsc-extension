import { TextDocument } from 'vscode-languageserver-textdocument';
import { ProtoFormatter, type FormatterSettings } from '../formatter';
import { sourceTokens } from '../sourceTokens';

const code = (source: string) =>
  sourceTokens(source)
    .filter(t => t.kind !== 'comment')
    .map(t => t.text);

async function format(text: string, settings: Partial<FormatterSettings> = {}, startLine?: number) {
  const formatter = new ProtoFormatter();
  formatter.updateSettings(settings);
  const doc = TextDocument.create('file:///test.proto', 'proto', 1, text);
  const edits =
    startLine === undefined
      ? await formatter.formatDocument(text)
      : await formatter.formatRange(text, {
          start: { line: startLine, character: 0 },
          end: doc.positionAt(text.length),
        });
  return TextDocument.applyEdits(doc, edits);
}

describe('built-in formatter preserves schema content', () => {
  it.each([true, false])(
    'keeps wrapped strings and semicolons in field options intact (align=%s)',
    async alignFields => {
      const original = [
        'syntax = "proto2";',
        'option java_package =',
        '  "looks   like=1";',
        'message T {',
        '  optional string name =',
        '    0x10 [default = "a  ; b"]; // keep',
        '  optional string other =',
        "    18 [default = 'ok  ; still string'];",
        '}',
      ].join('\n');
      for (const start of [undefined, 1]) {
        const result = await format(original, { alignFields }, start);
        expect(code(result)).toEqual(code(original));
        expect(result).toContain('= 0x10 [default = "a  ; b"]; // keep');
        expect(await format(result, { alignFields }, start)).toBe(result);
      }
    }
  );

  it('does not treat semicolons in comments or literals as the end of an unfinished declaration', async () => {
    const original = 'message T {\n string a =\n 1 // ;\n string b =\n 2 [json_name = ";"]\n}';
    const result = await format(original);
    expect(result).toMatch(/a\s*=\n\s*1 \/\/ ;/);
    expect(result).toMatch(/b\s*=\n\s*2 \[json_name = ";"\]/);
    expect(code(result)).toEqual(code(original));
  });

  it('leaves wrapped examples in block comments separate in the whole file and a partial selection', async () => {
    const original = 'message T {\n  /*\n   string   example =\n   1;\n   */\n  string live =\n    2;\n}';
    for (const start of [undefined, 2]) {
      const result = await format(original, {}, start);
      expect(result).toContain('string   example =\n   1;');
      expect(result).toContain('string live = 2;');
    }
  });

  it.each([true, false])('preserves incomplete map types and inline comments (align=%s)', async alignFields => {
    const original = 'message T {\n map <string> pending=1;\n map <string /* a,b */, int32> counts=2;\n}';
    const result = await format(original, { alignFields });
    expect(code(result)).toEqual(code(original));
    expect(result).toContain('/* a,b */');
    expect(await format(result, { alignFields })).toBe(result);
  });

  it('normalizes compact and spaced maps to the same aligned type, ignoring text in later options', async () => {
    const text = 'message T {\nmap<string,.pkg.V>a=1;\nmap <string, .pkg.V> bb=2 [json_name = "> name = 3"];\n}';
    const result = await format(text);
    expect(result).toContain('  map<string, .pkg.V> a  = 1;\n  map<string, .pkg.V> bb = 2');
    expect(code(result)).toEqual(code(text));
    expect(await format(result)).toBe(result);
  });

  it('inserts a separator above the entire documentation comment, including examples and blank lines', async () => {
    const text = 'message A {}\n/* docs\nmessage Example {}\n\n\ntext\n*/\nmessage B {}';
    const result = await format(text);
    expect(result).toBe('message A {}\n\n/* docs\n message Example {}\n\n\n text\n */\nmessage B {}');
    expect(await format(result)).toBe(result);
  });

  it('does not split a trailing block comment when inserting definition spacing', async () => {
    const text = 'message A {} /* why\nmore\n*/\nmessage B {}';
    expect(await format(text)).toBe('message A {} /* why\nmore\n*/\n\nmessage B {}');
  });

  it('aligns after removing blank lines and keeps the terminating newline', async () => {
    const text = 'message T {\n string a=1;\n\n int32 longer=2;\n}\n';
    const result = await format(text, { maxEmptyLines: 0 });
    expect(result).toBe('message T {\n  string a      = 1;\n  int32  longer = 2;\n}\n');
    expect(await format(result, { maxEmptyLines: 0 })).toBe(result);
  });

  it('keeps wrapped fields separate while a message-valued option is unfinished', async () => {
    const text = 'message T {\n string active =\n 1 [(opt) = { value: 1;\n}';
    expect(await format(text)).toMatch(/active =\n\s*1 \[\(opt\)/);
  });

  it('falls back to the default indentation for invalid workspace settings', async () => {
    const text = 'message T {\nstring active=1;\n}';
    expect(await format(text, { indentSize: -1 })).toBe('message T {\n  string active = 1;\n}');
  });

  it('does not introduce duplicate tags when the last field is incomplete', async () => {
    const text = 'message T {\nstring a=19;\nstring b=1\n}';
    const result = await format(text, { renumberOnFormat: true });
    expect(code(result)).toEqual(code(text));
    expect(result).toContain('  string a = 19;');
  });

  it('still formats whitespace and skips renumbering atomically if the number range is exhausted', async () => {
    const text = 'message T {\nstring a=19;\nstring b=20;\n}';
    const result = await format(text, { renumberOnFormat: true, renumberStartNumber: 536870911 });
    expect(code(result)).toEqual(code(text));
    expect(result).toContain('  string b = 20;');
  });
});
