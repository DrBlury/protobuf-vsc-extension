import { FoldingRangeKind, type FoldingRange } from 'vscode-languageserver/node';
import { sourceTokens } from './sourceTokens';

/** Folding ranges for blocks and block comments, ignoring braces in strings and comments. */
export function getFoldingRanges(text: string): FoldingRange[] {
  const ranges: FoldingRange[] = [];
  const blocks: number[] = [];
  let line = 0;
  let offset = 0;

  const add = (startLine: number, endLine: number, kind: FoldingRangeKind) => {
    if (endLine > startLine) {
      ranges.push({ startLine, endLine, kind });
    }
  };
  const countLines = (value: string) => value.split('\n').length - 1;

  for (const token of sourceTokens(text)) {
    line += countLines(text.slice(offset, token.start));
    const startLine = line;
    line += countLines(token.text);
    offset = token.end;

    if (token.kind === 'comment') {
      add(startLine, line, FoldingRangeKind.Comment);
    } else if (token.text === '{') {
      blocks.push(line);
    } else if (token.text === '}' && blocks.length) {
      add(blocks.pop()!, line, FoldingRangeKind.Region);
    }
  }

  return ranges;
}
