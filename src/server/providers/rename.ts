/**
 * Rename declarations and resolved references using their exact identifier ranges.
 */
import type { Range, Position, TextEdit } from 'vscode-languageserver/node';
import type { SymbolInfo } from '../core/ast';
import { BUILTIN_TYPES, PROTOBUF_KEYWORDS, SymbolKind } from '../core/ast';
import type { SemanticAnalyzer } from '../core/analyzer';

export interface RenameResult {
  changes: Map<string, TextEdit[]>;
  reason?: string;
}

export class RenameProvider {
  constructor(private readonly analyzer: SemanticAnalyzer) {}

  prepareRename(uri: string, position: Position, lineText: string): { range: Range; placeholder: string } | null {
    const target = this.targetAt(uri, position, lineText);
    return target ? { range: target.range, placeholder: target.symbol.name } : null;
  }

  rename(uri: string, position: Position, lineText: string, newName: string): RenameResult {
    const changes = new Map<string, TextEdit[]>();
    const symbol = this.targetAt(uri, position, lineText)?.symbol;
    if (!symbol || symbol.name === newName) {
      return { changes };
    }

    const type = symbol.kind === SymbolKind.Message || symbol.kind === SymbolKind.Enum;
    if (
      !/^[a-zA-Z_]\w*$/.test(newName) ||
      (type && (BUILTIN_TYPES.includes(newName) || PROTOBUF_KEYWORDS.includes(newName)))
    ) {
      return { changes, reason: 'Choose a valid protobuf identifier for this declaration.' };
    }
    const reason = this.analyzer.renameConflict(symbol, newName);
    if (reason) {
      return { changes, reason };
    }
    const references = this.analyzer.findReferences(symbol.name, symbol.fullName, symbol.location.uri);
    for (const location of [symbol.location, ...references]) {
      const edits = changes.get(location.uri) ?? [];
      edits.push({ range: location.range, newText: newName });
      changes.set(location.uri, edits);
    }
    return { changes };
  }

  private targetAt(uri: string, position: Position, line: string): { symbol: SymbolInfo; range: Range } | undefined {
    if (position.character < 0 || position.character > line.length) {
      return undefined;
    }
    let start = position.character;
    let end = start;
    while (start > 0 && /\w/.test(line[start - 1]!)) {
      start--;
    }
    while (end < line.length && /\w/.test(line[end]!)) {
      end++;
    }
    const name = line.slice(start, end);
    if (!name) {
      return undefined;
    }
    // A field named "string" or "message" is legal. The parser distinguishes
    // the field name from a scalar type or declaration keyword on the same line.
    const symbol = this.analyzer.getSymbolAt(uri, position, false);
    if (!symbol || symbol.name !== name) {
      return undefined;
    }
    return {
      symbol,
      range: { start: { line: position.line, character: start }, end: { line: position.line, character: end } },
    };
  }
}
