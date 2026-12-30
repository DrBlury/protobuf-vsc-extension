import { TextEdit, type Position, type Range, type CompletionItem } from 'vscode-languageserver/node';
import { maskComments, sourceTokens } from '../sourceTokens';

/** Unfinished declarations are common here. Follow delimiters outside strings
 * and comments without depending on an AST for the current statement. */
export function completionContext(documentText: string | undefined, position: Position, before: string) {
  const previous =
    documentText && position.line > 0 ? documentText.split(/\r\n?|\n/, position.line).join('\n') + '\n' : '';
  const prefix = previous + before;
  let start = 0;
  let bracket = -1;
  let depth = 0;
  let quote: { delimiter: string; character: number } | undefined;
  for (const token of sourceTokens(prefix)) {
    if (token.kind === 'comment') {
      if (token.end === prefix.length && (token.text.startsWith('//') || !token.text.endsWith('*/'))) {
        return undefined;
      }
    } else if (token.kind === 'string') {
      if (token.text.length === 1 && token.start >= previous.length) {
        quote = { delimiter: token.text, character: token.start - previous.length };
        break;
      }
    } else if (token.text === '[') {
      if (depth++ === 0) {
        bracket = token.start;
      }
    } else if (token.text === ']' && depth > 0) {
      depth--;
    } else if (!depth && [';', '{', '}'].includes(token.text)) {
      start = token.end;
    }
  }
  const end = quote ? previous.length + quote.character : prefix.length;
  const statement = maskComments(prefix.slice(start, end));
  return {
    prior: prefix.slice(0, start),
    statement,
    line: statement.slice(statement.lastIndexOf('\n') + 1),
    options: depth ? maskComments(prefix.slice(bracket + 1, end)) : undefined,
    quote,
  };
}

export function identifierRange(position: Position, prefixLength: number, after: string, qualified = false): Range {
  const remaining = (qualified ? /^[\w.]*/ : /^\w*/).exec(after)![0];
  return {
    start: { line: position.line, character: Math.max(0, position.character - prefixLength) },
    end: { line: position.line, character: position.character + remaining.length },
  };
}

/** Replace a partial name, leaving an existing assignment and its value intact. */
export function optionNames(
  items: CompletionItem[],
  position: Position,
  partial: string,
  after: string
): CompletionItem[] {
  const range = identifierRange(position, partial.length, after);
  const assigned = /^\w*\s*=/.test(after);
  return items
    .filter(item => item.label.startsWith(partial))
    .map(item => ({
      ...item,
      textEdit: TextEdit.replace(range, assigned ? item.label : (item.insertText ?? item.label)),
    }));
}

export function quotedRange(position: Position, start: number, delimiter: string, after: string): Range {
  let end = 0;
  for (; end < after.length; end++) {
    if (after[end] === delimiter || after[end] === '\r') {
      break;
    }
    if (after[end] === '\\') {
      end++;
    }
  }
  // An unmatched quote should never cause the remainder of the line to disappear.
  const remaining = after[end] === delimiter ? end : 0;
  return {
    start: { line: position.line, character: start },
    end: { line: position.line, character: position.character + remaining },
  };
}
