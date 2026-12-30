/**
 * Definition Provider for Protocol Buffers
 * Provides go-to-definition functionality
 * Supports both standard protobuf and buf-style imports
 */

import type { Location, Position } from 'vscode-languageserver/node';
import type { SemanticAnalyzer } from '../core/analyzer';
import { isPositionInRange } from '../utils/utils';

export class DefinitionProvider {
  private analyzer: SemanticAnalyzer;

  constructor(analyzer: SemanticAnalyzer) {
    this.analyzer = analyzer;
  }

  getDefinition(
    uri: string,
    position: Position,
    lineText: string,
    _documentText?: string
  ): Location | Location[] | null {
    const file = this.analyzer.getFile(uri);
    // Use the parsed statement so modifiers, path separators, multiline imports
    // and multiple imports on the same line all select the correct target.
    const statement = file?.imports.find(imp => isPositionInRange(position, imp.range));
    if (statement) {
      return this.resolveImportLocation(uri, statement.path);
    }

    if (position.character > lineText.length) {
      return null;
    }
    // A name in a string, comment or unrelated option must not navigate
    // to a type or field that happens to have the same spelling.
    const target = this.analyzer.getSymbolAt(uri, position);
    return target?.location ?? null;
  }

  /**
   * Resolve an import path to a file location
   * Supports multiple import styles:
   * - Relative: "./file.proto", "../dir/file.proto"
   * - Absolute from proto root: "domain/v1/file.proto" (buf style)
   * - Google well-known types: "google/protobuf/timestamp.proto"
   */
  private resolveImportLocation(currentUri: string, importPath: string): Location | null {
    // First, try using the analyzer's import resolution
    const resolvedUri = this.analyzer.resolveImportToUri(currentUri, importPath);
    if (resolvedUri) {
      return {
        uri: resolvedUri,
        range: {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 0 },
        },
      };
    }

    // The analyzer has already considered relative paths and suffix matches
    // using the importing project's configured dependency scope.
    return null;
  }
}
