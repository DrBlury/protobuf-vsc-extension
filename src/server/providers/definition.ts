/**
 * Definition Provider for Protocol Buffers
 * Provides go-to-definition functionality
 * Supports both standard protobuf and buf-style imports
 */

import type { Location, Position, Range } from 'vscode-languageserver/node';
import type { ProtoFile, MessageDefinition, SymbolInfo } from '../core/ast';
import { BUILTIN_TYPES, PROTOBUF_KEYWORDS, SymbolKind } from '../core/ast';
import type { SemanticAnalyzer } from '../core/analyzer';
import * as path from 'path';
import { sourceTokens } from './sourceTokens';

interface WordInfo {
  word: string;
  start: number;
  end: number;
}

interface ParsedOptionName {
  extensionName: string;
  suffixPath: string[];
}

export class DefinitionProvider {
  private analyzer: SemanticAnalyzer;

  constructor(analyzer: SemanticAnalyzer) {
    this.analyzer = analyzer;
  }

  getDefinition(
    uri: string,
    position: Position,
    lineText: string,
    documentText?: string
  ): Location | Location[] | null {
    const file = this.analyzer.getFile(uri);
    // Use the parsed statement so modifiers, path separators, multiline imports
    // and multiple imports on the same line all select the correct target.
    const statement = file?.imports.find(imp => this.isPositionInRange(position, imp.range));
    if (statement) {
      return this.resolveImportLocation(uri, statement.path);
    }

    // Extract word at position (including dots for fully qualified names)
    const wordInfo = this.getWordInfoAtPosition(lineText, position.character);
    if (!wordInfo) {
      return null;
    }
    const word = wordInfo.word;

    // Built-in types don't have definitions
    if (BUILTIN_TYPES.includes(word)) {
      return null;
    }

    // Keywords don't have definitions
    if (PROTOBUF_KEYWORDS.includes(word)) {
      return null;
    }

    // If the cursor is already on a symbol's declaration, return that location immediately
    const localSymbol = this.findSymbolAtPosition(uri, position);
    if (localSymbol) {
      return localSymbol.location;
    }

    // When the option cannot be resolved, avoid unrelated same-name fields.
    if (documentText && /^\s*[:{]/.test(lineText.slice(wordInfo.end))) {
      const option = this.findEnclosingAggregateOption(documentText, position);
      if (option) {
        return this.resolveOptionFieldDefinition(uri, word, option);
      }
    }

    const packageName = file?.package?.name || '';

    // Find the current message context (for resolving nested types)
    const currentContext = this.findContextAtPosition(file, position);

    // Try to resolve the type with various scopes
    const symbol = this.resolveTypeWithContext(word, uri, packageName, currentContext);

    if (symbol) {
      return symbol.location;
    }

    return null;
  }

  /**
   * Resolve type reference considering the current context
   * Tries multiple resolution strategies to handle different import styles
   */
  private resolveTypeWithContext(
    typeName: string,
    uri: string,
    packageName: string,
    currentContext?: string
  ): { location: Location } | undefined {
    return this.analyzer.resolveType(typeName, uri, currentContext ?? packageName);
  }

  /**
   * Resolve aggregate option field keys (e.g., post/body in option (google.api.http) = { ... })
   */
  private resolveOptionFieldDefinition(uri: string, word: string, parsedOption: ParsedOptionName): Location | null {
    const extensionField = this.resolveOptionExtensionField(uri, parsedOption.extensionName);
    if (!extensionField) {
      return null;
    }

    const extensionType = this.analyzer.resolveType(
      extensionField.fieldType,
      extensionField.uri,
      extensionField.packageName
    );
    if (!extensionType || extensionType.kind !== SymbolKind.Message) {
      return null;
    }

    const fullPath = [...parsedOption.suffixPath, word];
    const fieldSymbol = this.resolveMessageFieldPath(extensionType, fullPath);
    return fieldSymbol?.location ?? null;
  }

  private findEnclosingAggregateOption(documentText: string, position: Position): ParsedOptionName | null {
    const lines = documentText.split('\n', position.line + 1);
    if (!lines[position.line]) {
      return null;
    }
    lines[position.line] = lines[position.line]!.slice(0, position.character);
    const tokens = sourceTokens(lines.join('\n')).filter(token => token.kind !== 'comment');
    const scopes: Array<ParsedOptionName | null> = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.text === '}') {
        scopes.pop();
      }
      if (token.text !== '{') {
        continue;
      }

      const previous = tokens[i - 1]?.text;
      if (previous === '=') {
        // Read a possibly multiline "(extension).suffix" before the assignment.
        let start = i - 2;
        while (start >= 0 && /^[\w.()]+$/.test(tokens[start]!.text) && tokens[start]!.text !== '(') {
          start--;
        }
        const name = tokens
          .slice(start, i - 1)
          .map(part => part.text)
          .join('');
        scopes.push(this.parseOptionName(name));
        continue;
      }

      const parent = scopes.at(-1);
      const key = previous === ':' ? tokens[i - 2]?.text : previous;
      scopes.push(
        parent && key && /^\w+$/.test(key)
          ? { extensionName: parent.extensionName, suffixPath: [...parent.suffixPath, key] }
          : null
      );
    }
    return scopes.at(-1) ?? null;
  }

  private parseOptionName(optionName: string): ParsedOptionName | null {
    const match = optionName.match(/^\(([^)]+)\)(?:\.(.+))?$/);
    if (!match) {
      return null;
    }

    const extensionName = match[1]!.replace(/^\.+/, '');
    const suffixPath = match[2] ? match[2].split('.').filter(Boolean) : [];

    return {
      extensionName,
      suffixPath,
    };
  }

  private resolveOptionExtensionField(
    currentUri: string,
    extensionName: string
  ): { fieldType: string; uri: string; packageName: string } | null {
    const normalizedExtension = extensionName.replace(/^\.+/, '');
    const accessibleUris = this.collectAccessibleFileUris(currentUri);

    for (const fileUri of accessibleUris) {
      const file = this.analyzer.getFile(fileUri);
      if (!file) {
        continue;
      }

      const packageName = file.package?.name || '';
      for (const extendDef of file.extends) {
        for (const field of extendDef.fields) {
          const candidates = new Set<string>([field.name]);
          if (packageName) {
            candidates.add(`${packageName}.${field.name}`);
          }

          if (candidates.has(normalizedExtension)) {
            return {
              fieldType: field.fieldType,
              uri: fileUri,
              packageName,
            };
          }
        }
      }
    }

    return null;
  }

  private collectAccessibleFileUris(startUri: string): string[] {
    return this.analyzer.getVisibleFileUris(startUri);
  }

  private resolveMessageFieldPath(rootMessage: SymbolInfo, pathSegments: string[]): SymbolInfo | null {
    if (pathSegments.length === 0) {
      return null;
    }

    let currentMessage = rootMessage;
    for (let i = 0; i < pathSegments.length; i++) {
      const segment = pathSegments[i]!;
      const fieldSymbol = this.findFieldSymbol(currentMessage.location.uri, currentMessage.fullName, segment);
      if (!fieldSymbol) {
        return null;
      }

      if (i === pathSegments.length - 1) {
        return fieldSymbol;
      }

      const fieldType = this.getMessageFieldType(currentMessage.fullName, segment, currentMessage.location.uri);
      if (!fieldType) {
        return null;
      }

      const nextMessage = this.analyzer.resolveType(fieldType, currentMessage.location.uri, currentMessage.fullName);
      if (!nextMessage || nextMessage.kind !== SymbolKind.Message) {
        return null;
      }
      currentMessage = nextMessage;
    }

    return null;
  }

  private findFieldSymbol(currentUri: string, containerFullName: string, fieldName: string): SymbolInfo | null {
    const accessibleSymbols = this.analyzer.getAccessibleSymbols(currentUri);

    for (const symbol of accessibleSymbols) {
      if (symbol.kind === SymbolKind.Field && symbol.containerName === containerFullName && symbol.name === fieldName) {
        return symbol;
      }
    }

    return null;
  }

  private getMessageFieldType(messageFullName: string, fieldName: string, uri: string): string | undefined {
    const messageDefinition = this.analyzer.getMessageDefinition(messageFullName, uri);
    if (!messageDefinition) {
      return undefined;
    }

    const directField = messageDefinition.fields.find(field => field.name === fieldName);
    if (directField) {
      return directField.fieldType;
    }

    const mapField = messageDefinition.maps.find(field => field.name === fieldName);
    if (mapField) {
      return mapField.valueType;
    }

    for (const oneof of messageDefinition.oneofs) {
      const oneofField = oneof.fields.find(field => field.name === fieldName);
      if (oneofField) {
        return oneofField.fieldType;
      }
    }

    return undefined;
  }

  private findSymbolAtPosition(uri: string, position: Position) {
    const symbolsInFile = this.analyzer.getSymbolsInFile(uri);
    for (const symbol of symbolsInFile) {
      if (symbol.location?.range && this.isPositionInRange(position, symbol.location.range)) {
        return symbol;
      }
    }
    return undefined;
  }

  /**
   * Find the current context (message/enum name) at the given position
   */
  private findContextAtPosition(file: ProtoFile | undefined, position: Position): string | undefined {
    if (!file) {
      return undefined;
    }

    for (const message of file.messages) {
      const context = this.findContextInMessage(message, position, file.package?.name || '');
      if (context) {
        return context;
      }
    }

    return file.package?.name;
  }

  private findContextInMessage(message: MessageDefinition, position: Position, prefix: string): string | undefined {
    const fullName = prefix ? `${prefix}.${message.name}` : message.name;

    if (this.isPositionInRange(position, message.range)) {
      // Check nested messages first for more specific context
      for (const nested of message.nestedMessages || []) {
        const nestedContext = this.findContextInMessage(nested, position, fullName);
        if (nestedContext) {
          return nestedContext;
        }
      }
      return fullName;
    }

    return undefined;
  }

  private isPositionInRange(position: Position, range: Range): boolean {
    if (!range) {
      return false;
    }
    if (position.line < range.start.line || position.line > range.end.line) {
      return false;
    }
    if (position.line === range.start.line && position.character < range.start.character) {
      return false;
    }
    if (position.line === range.end.line && position.character > range.end.character) {
      return false;
    }
    return true;
  }

  private getWordInfoAtPosition(line: string, character: number): WordInfo | null {
    // Expand valid chars to include underscore (proto identifiers allow it)
    const isIdentChar = (ch: string) => /[a-zA-Z0-9_.]/.test(ch) || ch === '_';

    let start = character;
    let end = character;

    // If cursor is on whitespace/non-word, step left once to catch the nearest symbol
    if (start > 0 && !isIdentChar(line[start]!) && isIdentChar(line[start - 1]!)) {
      start -= 1;
      end = start;
    }

    while (start > 0 && isIdentChar(line[start - 1]!)) {
      start--;
    }

    while (end < line.length && isIdentChar(line[end]!)) {
      end++;
    }

    if (start === end) {
      return null;
    }

    const word = line.substring(start, end);

    // Remove trailing dots but keep leading dots (they're significant in protobuf)
    const normalizedWord = word.replace(/\.+$/g, '');
    const trailingDots = word.length - normalizedWord.length;
    const adjustedEnd = trailingDots > 0 ? end - trailingDots : end;

    return {
      word: normalizedWord,
      start,
      end: adjustedEnd,
    };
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

    const normalizedImport = importPath.replace(/\\/g, '/');

    // Fallback: Try to find the imported file in the workspace using multiple strategies
    for (const [fileUri] of this.analyzer.getAllFiles()) {
      const normalizedUri = fileUri.replace(/\\/g, '/');

      // Strategy 1: Match only at a path boundary. A raw suffix match would
      // incorrectly treat "foo_common.proto" as an import of "common.proto".
      if (normalizedUri.endsWith('/' + normalizedImport)) {
        return {
          uri: fileUri,
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 0 },
          },
        };
      }
    }

    // Strategy 2: Try relative path resolution from current file
    const currentPath = currentUri.replace('file://', '').replace(/\\/g, '/');
    const currentDir = path.dirname(currentPath);
    const resolvedPath = path.resolve(currentDir, normalizedImport).replace(/\\/g, '/');

    for (const [fileUri] of this.analyzer.getAllFiles()) {
      const normalizedFileUri = fileUri.replace(/\\/g, '/').replace('file://', '');

      if (normalizedFileUri === resolvedPath) {
        return {
          uri: fileUri,
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 0 },
          },
        };
      }
    }

    // Strategy 4: Filename-only match for simple imports
    const importFileName = path.basename(normalizedImport);
    if (!normalizedImport.includes('/')) {
      for (const [fileUri] of this.analyzer.getAllFiles()) {
        const uriFileName = path.basename(fileUri);
        if (uriFileName === importFileName) {
          return {
            uri: fileUri,
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 0 },
            },
          };
        }
      }
    }

    return null;
  }
}
