/**
 * Symbol Provider for Protocol Buffers
 * Provides document and workspace symbols
 */

import type { DocumentSymbol, SymbolInformation, Range } from 'vscode-languageserver/node';
import { SymbolKind as VSCodeSymbolKind } from 'vscode-languageserver/node';

import type {
  SymbolInfo,
  MessageDefinition,
  GroupFieldDefinition,
  ExtendDefinition,
  EnumDefinition,
  ServiceDefinition,
  Range as AstRange,
  FieldDefinition,
} from '../core/ast';
import { SymbolKind } from '../core/ast';
import type { SemanticAnalyzer } from '../core/analyzer';

function bySource(a: DocumentSymbol, b: DocumentSymbol): number {
  return a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character;
}

export class SymbolProvider {
  private analyzer: SemanticAnalyzer;

  constructor(analyzer: SemanticAnalyzer) {
    this.analyzer = analyzer;
  }

  getDocumentSymbols(uri: string): DocumentSymbol[] {
    const file = this.analyzer.getFile(uri);
    if (!file) {
      return [];
    }

    const symbols: DocumentSymbol[] = [];

    // Package - only include if name is non-empty
    if (file.package && file.package.name) {
      symbols.push({
        name: file.package.name,
        kind: VSCodeSymbolKind.Namespace,
        range: this.toRange(file.package.range),
        selectionRange: this.toRange(file.package.range),
      });
    }

    // Messages - skip messages with empty names
    for (const message of file.messages) {
      if (message.name) {
        symbols.push(this.messageToSymbol(message));
      }
    }

    // Enums - skip enums with empty names
    for (const enumDef of file.enums) {
      if (enumDef.name) {
        symbols.push(this.enumToSymbol(enumDef));
      }
    }

    // Services - skip services with empty names
    for (const service of file.services) {
      if (service.name) {
        symbols.push(this.serviceToSymbol(service));
      }
    }

    this.addExtensions(file.extends, symbols);
    return symbols.sort(bySource);
  }

  getWorkspaceSymbols(query: string): SymbolInformation[] {
    const matches: Array<{ symbol: SymbolInfo; score: number }> = [];
    const lowerQuery = query.trim().replace(/^\./, '').replace(/\s+/g, '_').toLowerCase();
    for (const symbol of this.analyzer.getAllSymbols()) {
      const member = symbol.kind === SymbolKind.Field || symbol.kind === SymbolKind.EnumValue;
      // Preserve the top-level overview for an empty query. A package or type
      // name alone should not crowd out its peers with all of its fields.
      if (!symbol.name || (member && !lowerQuery)) {
        continue;
      }
      const score = lowerQuery ? this.calculateMatchScore(symbol, lowerQuery, !member || lowerQuery.includes('.')) : 0;
      if (!lowerQuery || score > 0) {
        matches.push({ symbol, score });
      }
    }
    matches.sort((a, b) => b.score - a.score || a.symbol.name.localeCompare(b.symbol.name));
    return matches.slice(0, 100).map(({ symbol }) => ({
      name: symbol.name,
      kind: this.toVSCodeSymbolKind(symbol.kind),
      location: { uri: symbol.location.uri, range: this.toRange(symbol.location.range) },
      containerName: symbol.containerName,
    }));
  }

  /**
   * Calculate match score for fuzzy search
   * Higher score = better match
   */
  private calculateMatchScore(
    symbol: { name: string; fullName: string },
    query: string,
    matchContainer = true
  ): number {
    const nameLower = symbol.name.toLowerCase();
    const fullNameLower = matchContainer ? symbol.fullName.toLowerCase() : '';

    // Exact match gets highest score
    if (nameLower === query) {
      return 1000;
    }

    // Full name exact match
    if (fullNameLower === query) {
      return 900;
    }

    // Starts with query
    if (nameLower.startsWith(query)) {
      return 800;
    }

    // Full name starts with query
    if (fullNameLower.startsWith(query)) {
      return 700;
    }

    // Contains query (substring match)
    if (nameLower.includes(query)) {
      return 500;
    }

    // Full name contains query
    if (fullNameLower.includes(query)) {
      return 400;
    }

    // Fuzzy match - check if all query characters appear in order
    if (this.fuzzyMatch(nameLower, query)) {
      return 300;
    }

    if (this.fuzzyMatch(fullNameLower, query)) {
      return 200;
    }

    // Match separated words against camel-case and snake-case identifiers.
    if (query.includes('_')) {
      const parts = symbol.name
        .split(/(?=[A-Z])|_/)
        .filter(Boolean)
        .map(part => part.toLowerCase());
      const words = query.split('_').filter(Boolean);
      if (words.length && words.every(word => parts.some(part => part.includes(word)))) {
        return 100;
      }
    }

    return 0;
  }

  /**
   * Check if query characters appear in order in the text (fuzzy match)
   */
  private fuzzyMatch(text: string, query: string): boolean {
    let textIndex = 0;
    for (let i = 0; i < query.length; i++) {
      const char = query[i]!;
      const foundIndex = text.indexOf(char, textIndex);
      if (foundIndex === -1) {
        return false;
      }
      textIndex = foundIndex + 1;
    }
    return true;
  }

  private fieldToSymbol(field: FieldDefinition): DocumentSymbol {
    const range = this.toRange(field.range);
    return {
      name: field.name,
      detail: `${field.fieldType} = ${field.number}`,
      kind: VSCodeSymbolKind.Field,
      range,
      selectionRange: this.safeSelectionRange(range, this.toRange(field.nameRange)),
    };
  }

  private addExtensions(extensions: ExtendDefinition[] | undefined, symbols: DocumentSymbol[]): void {
    for (const extension of extensions ?? []) {
      if (!extension.extendType) {
        continue;
      }
      const range = this.toRange(extension.range);
      const children = extension.fields.filter(field => field.name).map(field => this.fieldToSymbol(field));
      for (const group of extension.groups) {
        if (group.name) {
          children.push(this.messageToSymbol(group));
        }
      }
      symbols.push({
        name: `extend ${extension.extendType}`,
        kind: VSCodeSymbolKind.Struct,
        range,
        selectionRange: this.safeSelectionRange(range, this.toRange(extension.extendTypeRange)),
        children: children.sort(bySource),
      });
    }
  }

  private messageToSymbol(message: MessageDefinition | GroupFieldDefinition): DocumentSymbol {
    const children = message.fields.filter(field => field.name).map(field => this.fieldToSymbol(field));
    this.addExtensions(message.extends, children);

    // Map fields - skip fields with empty names
    for (const mapField of message.maps) {
      if (!mapField.name) {
        continue;
      }
      const mapRange = this.toRange(mapField.range);
      const mapSelectionRange = this.toRange(mapField.nameRange);
      children.push({
        name: mapField.name,
        detail: `map<${mapField.keyType}, ${mapField.valueType}> = ${mapField.number}`,
        kind: VSCodeSymbolKind.Field,
        range: mapRange,
        selectionRange: this.safeSelectionRange(mapRange, mapSelectionRange),
      });
    }

    // Oneofs - skip oneofs with empty names
    for (const oneof of message.oneofs) {
      if (!oneof.name) {
        continue;
      }
      const oneofChildren = oneof.fields.filter(field => field.name).map(field => this.fieldToSymbol(field));

      const oneofRange = this.toRange(oneof.range);
      const oneofSelectionRange = this.toRange(oneof.nameRange);
      children.push({
        name: oneof.name,
        kind: VSCodeSymbolKind.Struct,
        range: oneofRange,
        selectionRange: this.safeSelectionRange(oneofRange, oneofSelectionRange),
        children: oneofChildren,
      });
    }

    // Nested messages
    for (const nested of [...message.nestedMessages, ...message.groups]) {
      if (nested.name) {
        children.push(this.messageToSymbol(nested));
      }
    }

    // Nested enums
    for (const nested of message.nestedEnums) {
      if (nested.name) {
        children.push(this.enumToSymbol(nested));
      }
    }

    const messageRange = this.toRange(message.range);
    const messageSelectionRange = this.toRange(message.nameRange);
    return {
      name: message.name,
      kind: VSCodeSymbolKind.Class,
      range: messageRange,
      selectionRange: this.safeSelectionRange(messageRange, messageSelectionRange),
      children: children.sort(bySource),
    };
  }

  private enumToSymbol(enumDef: EnumDefinition): DocumentSymbol {
    const children = enumDef.values
      .filter(value => value.name) // Filter out values with empty names
      .map(value => {
        const valueRange = this.toRange(value.range);
        const valueSelectionRange = this.toRange(value.nameRange);
        return {
          name: value.name,
          detail: `= ${value.number}`,
          kind: VSCodeSymbolKind.EnumMember,
          range: valueRange,
          selectionRange: this.safeSelectionRange(valueRange, valueSelectionRange),
        };
      });

    const enumRange = this.toRange(enumDef.range);
    const enumSelectionRange = this.toRange(enumDef.nameRange);
    return {
      name: enumDef.name,
      kind: VSCodeSymbolKind.Enum,
      range: enumRange,
      selectionRange: this.safeSelectionRange(enumRange, enumSelectionRange),
      children,
    };
  }

  private serviceToSymbol(service: ServiceDefinition): DocumentSymbol {
    const children = service.rpcs
      .filter(rpc => rpc.name) // Filter out RPCs with empty names
      .map(rpc => {
        const inputDesc = (rpc.requestStreaming ? 'stream ' : '') + rpc.requestType;
        const outputDesc = (rpc.responseStreaming ? 'stream ' : '') + rpc.responseType;
        const rpcRange = this.toRange(rpc.range);
        const rpcSelectionRange = this.toRange(rpc.nameRange);

        return {
          name: rpc.name,
          detail: `(${inputDesc}) returns (${outputDesc})`,
          kind: VSCodeSymbolKind.Method,
          range: rpcRange,
          selectionRange: this.safeSelectionRange(rpcRange, rpcSelectionRange),
        };
      });

    const serviceRange = this.toRange(service.range);
    const serviceSelectionRange = this.toRange(service.nameRange);
    return {
      name: service.name,
      kind: VSCodeSymbolKind.Interface,
      range: serviceRange,
      selectionRange: this.safeSelectionRange(serviceRange, serviceSelectionRange),
      children,
    };
  }

  private toVSCodeSymbolKind(kind: SymbolKind): VSCodeSymbolKind {
    switch (kind) {
      case SymbolKind.Message:
        return VSCodeSymbolKind.Class;
      case SymbolKind.Enum:
        return VSCodeSymbolKind.Enum;
      case SymbolKind.Service:
        return VSCodeSymbolKind.Interface;
      case SymbolKind.Rpc:
        return VSCodeSymbolKind.Method;
      case SymbolKind.Field:
        return VSCodeSymbolKind.Field;
      case SymbolKind.EnumValue:
        return VSCodeSymbolKind.EnumMember;
      case SymbolKind.Oneof:
        return VSCodeSymbolKind.Struct;
      case SymbolKind.Package:
        return VSCodeSymbolKind.Namespace;
      default:
        return VSCodeSymbolKind.Variable;
    }
  }

  private toRange(range: AstRange): Range {
    // Ensure all values are valid numbers (not NaN or undefined)
    const startLine = Number.isFinite(range.start.line) ? range.start.line : 0;
    const startChar = Number.isFinite(range.start.character) ? range.start.character : 0;
    const endLine = Number.isFinite(range.end.line) ? range.end.line : startLine;
    const endChar = Number.isFinite(range.end.character) ? range.end.character : startChar;

    return {
      start: { line: startLine, character: startChar },
      end: { line: endLine, character: endChar },
    };
  }

  /**
   * Ensures selectionRange is contained within range.
   * If not, returns the range as selectionRange to prevent VS Code errors.
   */
  private safeSelectionRange(range: Range, selectionRange: Range): Range {
    // Check if selectionRange is within range
    const selectionIsValid =
      (selectionRange.start.line > range.start.line ||
        (selectionRange.start.line === range.start.line && selectionRange.start.character >= range.start.character)) &&
      (selectionRange.end.line < range.end.line ||
        (selectionRange.end.line === range.end.line && selectionRange.end.character <= range.end.character));

    return selectionIsValid ? selectionRange : range;
  }
}
