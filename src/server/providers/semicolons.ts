import type { TextEdit } from 'vscode-languageserver/node';
import { splitLines } from '../../shared/textUtils';
import { maskNonCode } from './sourceTokens';

// Only complete tag assignments are safe to fix. Headers, partial declarations,
// multiline options and comments can all resemble fields while editing.
const assignment =
  /^(?:(?:(?:optional|required|repeated)\s+)?(?:\.?[\w.]+|map\s*<[^>]+>)\s+)?[A-Za-z_]\w*\s*=\s*[+-]?(?:0[xX][\da-fA-F]+|\d+)(?:\s*\[.*\])?$/;

export function missingSemicolonEdits(text: string): Map<number, TextEdit> {
  const lines = splitLines(text);
  // Mask the whole document so block comments spanning lines stay invisible.
  const code = splitLines(maskNonCode(text));
  const edits = new Map<number, TextEdit>();
  let bracketDepth = 0;
  for (let i = 0; i < code.length; i++) {
    const line = code[i]!;
    const trimmed = line.trim();
    const inOptions = bracketDepth > 0;
    for (const match of trimmed.matchAll(/[[\]]/g)) {
      bracketDepth = Math.max(0, bracketDepth + (match[0] === '[' ? 1 : -1));
    }
    if (
      inOptions ||
      bracketDepth ||
      !trimmed ||
      trimmed.endsWith(';') ||
      /^(?:option|syntax|edition|package|import|reserved|extensions)\b/.test(trimmed) ||
      !assignment.test(trimmed)
    ) {
      continue;
    }

    // The next significant token may still belong to this field.
    let next = i + 1;
    while (next < code.length && !code[next]!.trim()) {
      next++;
    }
    if (/^[[;{]/.test(code[next]?.trimStart() ?? '')) {
      continue;
    }

    const end = line.trimEnd().length;
    const original = lines[i]!;
    edits.set(i, {
      range: { start: { line: i, character: 0 }, end: { line: i, character: original.length } },
      newText: original.slice(0, end) + ';' + original.slice(end).trimEnd(),
    });
  }
  return edits;
}
