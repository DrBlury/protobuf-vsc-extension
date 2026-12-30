import { getFoldingRanges } from '../folding';

describe('getFoldingRanges', () => {
  it('folds nested blocks and block comments', () => {
    const text = '/*\n * doc\n */\nmessage A {\n  message B {\n  }\n}\n';
    expect(getFoldingRanges(text)).toEqual([
      { startLine: 0, endLine: 2, kind: 'comment' },
      { startLine: 4, endLine: 5, kind: 'region' },
      { startLine: 3, endLine: 6, kind: 'region' },
    ]);
  });

  it('ignores braces in strings and comments, and single-line blocks', () => {
    const text = 'message A { // {\n  string a = 1 [(x) = "}"];\n  /* } */ message B {}\n}\n';
    expect(getFoldingRanges(text)).toEqual([{ startLine: 0, endLine: 3, kind: 'region' }]);
  });

  it('keeps the outer fold when two blocks start on the same line', () => {
    const text = 'message Outer { message Inner {\n string id = 1;\n }\n}';
    expect(getFoldingRanges(text)).toEqual([{ startLine: 0, endLine: 3, kind: 'region' }]);
  });

  it.each(['\r', '\r\n'])('counts each line ending once for %j', newline => {
    const text = ['/* doc', '*/', 'message Test {', '  string text = 1;', '}'].join(newline);
    expect(getFoldingRanges(text)).toEqual([
      { startLine: 0, endLine: 1, kind: 'comment' },
      { startLine: 2, endLine: 4, kind: 'region' },
    ]);
  });
});
