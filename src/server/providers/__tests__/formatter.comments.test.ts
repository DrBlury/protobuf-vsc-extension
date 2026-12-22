import { ProtoFormatter } from '../formatter';

const range = (start: number, end: number) => ({
  start: { line: start, character: 0 },
  end: { line: end, character: 0 },
});

describe('formatter comment and continuation handling', () => {
  const formatter = new ProtoFormatter();

  it('keeps tokens apart on wrapped number lines', async () => {
    const text = 'message A {\n  reserved 1,\n  10 to 20;\n  string a = // note\n  3 [deprecated = true];\n}\n';
    const [edit] = await formatter.formatDocument(text);
    expect(edit!.newText).toContain('10 to 20;');
    expect(edit!.newText).toContain('3 [deprecated = true];');
  });

  it('aligns block comments the same way for a range and a document', async () => {
    const text = 'message A {\n/*\n* doc\n*/\nstring a = 1;\n}\n';
    const [whole] = await formatter.formatDocument(text);
    const [part] = await formatter.formatRange(text, range(0, 6));
    expect(whole!.newText).toContain('   * doc\n   */\n  string a = 1;\n}');
    expect(part!.newText).toBe(whole!.newText.trimEnd());
  });

  it('formats a range that starts inside a block comment', async () => {
    const text = 'message A {\n  /*\n* } doc\n*/\nstring a = 1;\n}\n';
    const [edit] = await formatter.formatRange(text, range(2, 5));
    expect(edit!.newText).toBe('   * } doc\n   */\n  string a = 1;');
  });

  it('leaves the text of a comment that trails code untouched', async () => {
    const text = 'message A {\n  string a = 1; /* old:\n     string   q=9;\n  */\n}\n';
    const [edit] = await formatter.formatDocument(text);
    expect(edit?.newText ?? text).toBe(text);
  });
});
