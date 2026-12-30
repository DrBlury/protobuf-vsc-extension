/**
 * References Provider for Protocol Buffers
 * Finds all references to a symbol
 */

import type { Location, Position } from 'vscode-languageserver/node';
import { SymbolKind } from '../core/ast';
import type { SemanticAnalyzer } from '../core/analyzer';

export class ReferencesProvider {
  private analyzer: SemanticAnalyzer;

  constructor(analyzer: SemanticAnalyzer) {
    this.analyzer = analyzer;
  }

  findReferences(uri: string, position: Position, lineText: string, includeDeclaration: boolean): Location[] {
    if (position.character > lineText.length) {
      return [];
    }
    const symbol = this.analyzer.getSymbolAt(uri, position);
    if (!symbol) {
      return [];
    }

    // Get all references
    const references = this.analyzer.findReferences(symbol.name, symbol.fullName, symbol.location.uri);

    if (references.length === 0 && symbol.kind !== SymbolKind.Message && symbol.kind !== SymbolKind.Enum) {
      return [];
    }

    // Optionally include the declaration
    if (includeDeclaration) {
      references.unshift(symbol.location);
    }

    return references;
  }
}
