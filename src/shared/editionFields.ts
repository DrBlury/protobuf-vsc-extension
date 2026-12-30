import { TextDocument, type TextEdit } from 'vscode-languageserver-textdocument';
import { sourceTokens } from './sourceTokens';

export interface EditionField {
  label: 'optional' | 'required';
  name: string;
  presence: 'EXPLICIT' | 'LEGACY_REQUIRED';
  remove: TextEdit;
  convert?: TextEdit;
}

/** Build edits against the current text, including for on-save requests that bypass the analyzer. */
export function editionFields(text: string): EditionField[] {
  if (!text.includes('edition') || !/\b(?:optional|required)\b/.test(text)) {
    return [];
  }
  const tokens = sourceTokens(text).filter(token => token.kind !== 'comment');
  if (
    tokens[0]?.text !== 'edition' ||
    tokens[1]?.text !== '=' ||
    tokens[2]?.kind !== 'string' ||
    tokens[3]?.text !== ';'
  ) {
    return [];
  }

  const document = TextDocument.create('', 'proto', 0, text);
  const fields: EditionField[] = [];
  const word = (i: number) => /^[A-Za-z_]\w*$/.test(tokens[i]?.text ?? '');
  for (let i = 4; i < tokens.length; i++) {
    const start = tokens[i]!;
    const label = start.text;
    if ((label !== 'optional' && label !== 'required') || ![';', '{', '}'].includes(tokens[i - 1]!.text)) {
      continue;
    }

    // Qualified type, field name, and tag. Skip incomplete declarations.
    let next = i + 1;
    if (tokens[next]?.text === '.') {
      next++;
    }
    while (word(next) && tokens[next + 1]?.text === '.') {
      next += 2;
    }
    if (!word(next) || !word(next + 1) || tokens[next + 2]?.text !== '=') {
      continue;
    }
    const name = tokens[next + 1]!.text;
    next += 3;
    if (!/^(?:0[xX][\da-fA-F]+|\d+)$/.test(tokens[next]?.text ?? '')) {
      continue;
    }
    const presence = label === 'optional' ? 'EXPLICIT' : 'LEGACY_REQUIRED';
    const feature = 'features.field_presence = ' + presence;
    let at = tokens[next++]!.end;
    let addition = ' [' + feature + ']';
    let hasPresence = false;

    if (tokens[next]?.text === '[') {
      // Only code tokens can delimit the list. Nested option values may have
      // their own brackets, and strings or comments may contain "];".
      const open = next;
      let depth = 1;
      for (next++; next < tokens.length; next++) {
        const value = tokens[next]!.text;
        if (value === '[') {
          depth++;
        } else if (value === ']' && --depth === 0) {
          break;
        } else if (value === ';' && depth === 1) {
          break;
        } else if (
          depth === 1 &&
          value === 'features' &&
          tokens[next + 1]?.text === '.' &&
          tokens[next + 2]?.text === 'field_presence' &&
          tokens[next + 3]?.text === '='
        ) {
          hasPresence = true;
        }
      }
      if (tokens[next]?.text !== ']') {
        continue;
      }
      const last = tokens[next - 1]!;
      at = last.end;
      addition = (next - 1 === open ? '' : last.text === ',' ? ' ' : ', ') + feature;
      next++;
    }
    const end = tokens[next];
    if (end?.text !== ';') {
      continue;
    }
    const range = { start: document.positionAt(start.start), end: document.positionAt(end.end) };
    const prefix = text.slice(start.end, at).trimStart();
    const suffix = text.slice(at, end.end);
    fields.push({
      label,
      name,
      presence,
      remove: { range, newText: prefix + suffix },
      convert: hasPresence ? undefined : { range, newText: prefix + addition + suffix },
    });
    i = next;
  }
  return fields;
}
