import { TextDocument, type Position, type TextEdit } from 'vscode-languageserver-textdocument';
import { sourceTokens, type SourceToken } from '../sourceTokens';

interface ImportStatement {
  path: string;
  literal: SourceToken;
  remove: TextEdit;
}

/** One source snapshot per request. Diagnostics and the analyzer may refer to an older version. */
export class ImportEdits {
  // Sorting may only move a contiguous group of imports. Other declarations
  // separate blocks even when they share the same source line.
  readonly firstBlock: { text: string; path: string; modifier?: string; start: number; end: number }[] = [];
  private readonly document: TextDocument;
  private readonly statements: ImportStatement[] = [];
  private readonly eol: string;
  private readonly insertAt: Position;
  private readonly insertPrefix: string;

  constructor(text: string) {
    this.document = TextDocument.create('', 'proto', 0, text);
    const allTokens = sourceTokens(text);
    this.eol = text.includes('\r\n') ? '\r\n' : '\n';
    const tokens = allTokens.filter(token => token.kind !== 'comment');
    let headerEnd = 0;
    let previousImport = -1;
    let cursor = 0;
    const trailingEnd = (semicolon: SourceToken) => {
      cursor = allTokens.indexOf(semicolon, cursor) + 1;
      let end = semicolon.end;
      while (allTokens[cursor]?.kind === 'comment' && !/[\r\n]/.test(text.slice(end, allTokens[cursor]!.start))) {
        const comment = allTokens[cursor++]!;
        if (comment.text.startsWith('/*') && !comment.text.endsWith('*/')) {
          return undefined;
        }
        end = comment.end;
      }
      return end;
    };
    let depth = 0;
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.text === '{') {
        depth++;
      } else if (token.text === '}') {
        depth--;
      }
      if (depth !== 0 || (i && ![';', '}'].includes(tokens[i - 1]!.text))) {
        continue;
      }

      if (['edition', 'syntax', 'package'].includes(token.text)) {
        let next = i + 1;
        while (next < tokens.length && ![';', '{', '}'].includes(tokens[next]!.text)) {
          next++;
        }
        if (tokens[next]?.text === ';') {
          headerEnd = trailingEnd(tokens[next]!) ?? tokens[next]!.end;
          i = next;
        }
      } else if (token.text === 'import') {
        let next = i + 1;
        const modifier = ['option', 'weak', 'public'].includes(tokens[next]?.text ?? '')
          ? tokens[next++]!.text
          : undefined;
        const literal = tokens[next++];
        const end = tokens[next];
        if (literal?.kind !== 'string' || end?.text !== ';') {
          continue;
        }
        const path = literal.text.slice(1, -1).replace(/\\(["'\\])/g, '$1');
        const comments = allTokens
          .slice(allTokens.indexOf(token, cursor), allTokens.indexOf(end, cursor))
          .filter(t => t.kind === 'comment');
        this.statements.push({
          path,
          literal,
          remove: {
            range: { start: this.document.positionAt(token.start), end: this.document.positionAt(end.end) },
            newText: comments.map(t => t.text + (t.text.startsWith('//') ? this.eol : ' ')).join(''),
          },
        });
        const trailing = trailingEnd(end);
        headerEnd = trailing ?? end.end;
        if (!path || trailing === undefined) {
          this.firstBlock.length = 0;
          previousImport = -2;
        } else if (previousImport === -1 || previousImport + 1 === i) {
          const start = this.firstBlock.at(-1)?.end ?? token.start;
          this.firstBlock.push({ text: text.slice(start, trailing).trim(), modifier, path, start, end: trailing });
          previousImport = next;
        }
        i = next;
      }
    }

    // Follow header comments through the end of their block. Never insert into a
    // comment, or after an inline definition sharing the header's final line.
    let offset = headerEnd || (text.startsWith('\uFEFF') ? 1 : 0);
    if (headerEnd) {
      offset += /^[ \t]*\r?\n/.exec(text.slice(offset))?.[0].length ?? 0;
    }
    this.insertAt = this.document.positionAt(offset);
    this.insertPrefix = headerEnd && this.insertAt.character ? this.eol : '';
  }

  has(path: string): boolean {
    return this.statements.some(statement => statement.path === path);
  }

  add(paths: string[]): TextEdit {
    const start = this.insertAt;
    return {
      range: { start, end: start },
      newText: this.insertPrefix + paths.map(path => `import ${JSON.stringify(path)};${this.eol}`).join(''),
    };
  }

  remove(message: string, position: Position): TextEdit | undefined {
    const path = /(?:unused )?import ['"]([^'"]+)['"]/i.exec(message)?.[1];
    if (!path) {
      return undefined;
    }
    return this.statements.find(statement => {
      const { start, end } = statement.remove.range;
      return (
        statement.path === path &&
        position.line >= start.line &&
        position.line <= end.line &&
        (position.line > start.line || position.character >= start.character) &&
        (position.line < end.line || position.character < end.character)
      );
    })?.remove;
  }

  replace(path: string, expected: string): TextEdit[] {
    return this.statements
      .filter(statement => statement.path === path)
      .map(({ literal }) => ({
        range: { start: this.document.positionAt(literal.start + 1), end: this.document.positionAt(literal.end - 1) },
        newText: literal.text.startsWith("'")
          ? JSON.stringify(expected).slice(1, -1).replace(/'/g, "\\'")
          : JSON.stringify(expected).slice(1, -1),
      }));
  }
}
