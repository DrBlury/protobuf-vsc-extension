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
});
