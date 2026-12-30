/**
 * Semantic Tokens Provider for Protocol Buffers
 * Provides context-aware syntax highlighting using Tree-sitter AST
 */

import type { SemanticTokensLegend } from 'vscode-languageserver/node';
import { SemanticTokenTypes, SemanticTokenModifiers } from 'vscode-languageserver/node';

import { SemanticTokensBuilder } from 'vscode-languageserver/node';

import { TextDocument } from 'vscode-languageserver-textdocument';
import type {
  MessageDefinition,
  GroupFieldDefinition,
  EnumDefinition,
  ExtendDefinition,
  FieldDefinition,
  OptionStatement,
  FieldOption,
  Range as AstRange,
} from '../core/ast';
import { BUILTIN_TYPES, PROTOBUF_KEYWORDS } from '../core/ast';
import { sourceTokens, type SourceToken } from './sourceTokens';
import type { SemanticAnalyzer } from '../core/analyzer';

/**
 * Token types for Protocol Buffers semantic tokens
 */
export const tokenTypes: string[] = [
  SemanticTokenTypes.namespace, // 0: package
  SemanticTokenTypes.type, // 1: message type references
  SemanticTokenTypes.class, // 2: message definitions
  SemanticTokenTypes.enum, // 3: enum definitions
  SemanticTokenTypes.interface, // 4: service definitions
  SemanticTokenTypes.property, // 5: field names
  SemanticTokenTypes.enumMember, // 6: enum values
  SemanticTokenTypes.method, // 7: rpc methods
  SemanticTokenTypes.keyword, // 8: keywords (message, enum, service, etc.)
  SemanticTokenTypes.string, // 9: string literals
  SemanticTokenTypes.number, // 10: numeric literals
  SemanticTokenTypes.comment, // 11: comments
  SemanticTokenTypes.modifier, // 12: modifiers (optional, repeated, required)
  SemanticTokenTypes.decorator, // 13: options/annotations
  SemanticTokenTypes.parameter, // 14: rpc parameters
  SemanticTokenTypes.variable, // 15: oneof names
];

/**
 * Token modifiers for Protocol Buffers semantic tokens
 */
export const tokenModifiers: string[] = [
  SemanticTokenModifiers.declaration, // 0: declaration
  SemanticTokenModifiers.definition, // 1: definition
  SemanticTokenModifiers.deprecated, // 2: deprecated
  SemanticTokenModifiers.readonly, // 3: readonly (for field numbers)
  SemanticTokenModifiers.defaultLibrary, // 4: well-known types
];

/**
 * Semantic tokens legend for the LSP
 */
export const semanticTokensLegend: SemanticTokensLegend = {
  tokenTypes,
  tokenModifiers,
};

// Token type indices
const TOKEN_NAMESPACE = 0;
const TOKEN_TYPE = 1;
const TOKEN_CLASS = 2;
const TOKEN_ENUM = 3;
const TOKEN_INTERFACE = 4;
const TOKEN_PROPERTY = 5;
const TOKEN_ENUM_MEMBER = 6;
const TOKEN_METHOD = 7;
const TOKEN_KEYWORD = 8;
const TOKEN_STRING = 9;
const TOKEN_NUMBER = 10;
const TOKEN_COMMENT = 11;
const TOKEN_MODIFIER = 12;
const TOKEN_DECORATOR = 13;
const TOKEN_PARAMETER = 14;
const TOKEN_VARIABLE = 15;

// Token modifier bitmasks
const MOD_DECLARATION = 1 << 0;
const MOD_DEFINITION = 1 << 1;
// const MOD_DEPRECATED = 1 << 2;
const MOD_READONLY = 1 << 3;
const MOD_DEFAULT_LIBRARY = 1 << 4;

// Well-known types that should be highlighted specially
const WELL_KNOWN_TYPES = new Set([
  'google.protobuf.Any',
  'google.protobuf.Api',
  'google.protobuf.BoolValue',
  'google.protobuf.BytesValue',
  'google.protobuf.DoubleValue',
  'google.protobuf.Duration',
  'google.protobuf.Empty',
  'google.protobuf.Enum',
  'google.protobuf.EnumValue',
  'google.protobuf.Field',
  'google.protobuf.FieldMask',
  'google.protobuf.FloatValue',
  'google.protobuf.Int32Value',
  'google.protobuf.Int64Value',
  'google.protobuf.ListValue',
  'google.protobuf.Method',
  'google.protobuf.Mixin',
  'google.protobuf.NullValue',
  'google.protobuf.Option',
  'google.protobuf.SourceContext',
  'google.protobuf.StringValue',
  'google.protobuf.Struct',
  'google.protobuf.Syntax',
  'google.protobuf.Timestamp',
  'google.protobuf.Type',
  'google.protobuf.UInt32Value',
  'google.protobuf.UInt64Value',
  'google.protobuf.Value',
]);

const SCALAR_TYPES = new Set(BUILTIN_TYPES);
const KEYWORDS = new Set(PROTOBUF_KEYWORDS);
const MODIFIERS = new Set(['optional', 'required', 'repeated', 'stream', 'public', 'weak']);

export type SemanticHighlightingMode = 'hybrid' | 'semantic';

interface Highlight {
  type: number;
  modifiers: number;
}

function lexicalHighlight(token: SourceToken): Highlight | undefined {
  if (token.kind === 'comment') {
    return { type: TOKEN_COMMENT, modifiers: 0 };
  }
  if (token.kind === 'string') {
    return { type: TOKEN_STRING, modifiers: 0 };
  }
  if (MODIFIERS.has(token.text)) {
    return { type: TOKEN_MODIFIER, modifiers: 0 };
  }
  if (KEYWORDS.has(token.text)) {
    return { type: TOKEN_KEYWORD, modifiers: 0 };
  }
  if (SCALAR_TYPES.has(token.text)) {
    return { type: TOKEN_TYPE, modifiers: MOD_DEFAULT_LIBRARY };
  }
  return undefined;
}

export class SemanticTokensProvider {
  constructor(private readonly analyzer: SemanticAnalyzer) {}

  getSemanticTokens(uri: string, content: string, mode: SemanticHighlightingMode = 'hybrid'): { data: number[] } {
    const file = this.analyzer.getFile(uri);
    if (!file) {
      return { data: [] };
    }

    // Attach AST roles to exact lexical tokens. Searching an entire line for
    // names can highlight an earlier declaration, a comment or a string.
    const document = TextDocument.create(uri, 'proto', 0, content);
    const tokens = sourceTokens(content);
    const index = new Map(tokens.map((token, i) => [token.start, i]));
    const highlights = new Map<number, Highlight>();

    function declaration(node: { name: string; nameRange: AstRange }, type: number, definition = false): void {
      if (!node.name || !node.nameRange) {
        return;
      }
      const i = index.get(document.offsetAt(node.nameRange.start));
      if (i !== undefined && tokens[i]!.kind === 'code' && tokens[i]!.text === node.name) {
        highlights.set(i, { type, modifiers: MOD_DECLARATION | (definition ? MOD_DEFINITION : 0) });
      }
    }

    function identifiers(range: AstRange, type: number, modifiers = 0, skipKeyword = false): void {
      const first = index.get(document.offsetAt(range.start));
      if (first === undefined) {
        return;
      }
      const end = document.offsetAt(range.end);
      for (let i = first + Number(skipKeyword); i < tokens.length; i++) {
        const token = tokens[i]!;
        if (token.end > end || token.text === '=') {
          break;
        }
        if (token.kind === 'code' && /^[a-zA-Z_]/.test(token.text)) {
          highlights.set(i, { type, modifiers });
        }
      }
    }

    function typeReference(name: string, range: AstRange, type = TOKEN_TYPE): void {
      if (name && range && !SCALAR_TYPES.has(name)) {
        const isWellKnown = WELL_KNOWN_TYPES.has(name.replace(/^\./, ''));
        identifiers(range, type, isWellKnown ? MOD_DEFAULT_LIBRARY : 0);
      }
    }

    function options(items?: (FieldOption | OptionStatement)[]): void {
      for (const option of items ?? []) {
        identifiers(option.range, TOKEN_DECORATOR, 0, option.type === 'option');
      }
    }

    function visitEnum(node: EnumDefinition): void {
      declaration(node, TOKEN_ENUM, true);
      options(node.options);
      for (const value of node.values) {
        declaration(value, TOKEN_ENUM_MEMBER);
        options(value.options);
      }
    }

    function visitFields(fields: FieldDefinition[]): void {
      for (const field of fields) {
        declaration(field, TOKEN_PROPERTY);
        typeReference(field.fieldType, field.fieldTypeRange);
        options(field.options);
      }
    }

    function visitExtend(node: ExtendDefinition): void {
      typeReference(node.extendType, node.extendTypeRange);
      visitFields(node.fields);
      node.groups.forEach(visitMessage);
    }

    function visitMessage(node: MessageDefinition | GroupFieldDefinition): void {
      declaration(node, TOKEN_CLASS, true);
      options(node.options);
      if (node.type === 'group') {
        options(node.fieldOptions);
      }
      visitFields(node.fields);
      for (const map of node.maps) {
        declaration(map, TOKEN_PROPERTY);
        typeReference(map.valueType, map.valueTypeRange);
        options(map.options);
      }
      for (const oneof of node.oneofs) {
        declaration(oneof, TOKEN_VARIABLE);
        visitFields(oneof.fields);
        options(oneof.options);
      }
      node.nestedMessages.forEach(visitMessage);
      node.nestedEnums.forEach(visitEnum);
      node.groups.forEach(visitMessage);
      node.extends?.forEach(visitExtend);
    }

    if (file.package) {
      identifiers(file.package.range, TOKEN_NAMESPACE, MOD_DECLARATION, true);
    }
    options(file.options);
    file.messages.forEach(visitMessage);
    file.enums.forEach(visitEnum);
    file.extends.forEach(visitExtend);
    for (const service of file.services) {
      declaration(service, TOKEN_INTERFACE, true);
      options(service.options);
      for (const rpc of service.rpcs) {
        declaration(rpc, TOKEN_METHOD, true);
        typeReference(rpc.requestType, rpc.requestTypeRange, TOKEN_PARAMETER);
        typeReference(rpc.responseType, rpc.responseTypeRange, TOKEN_PARAMETER);
        options(rpc.options);
      }
    }

    // Emit once per source token in document order. Hybrid mode leaves
    // literals, scalar types, comments and keywords to the TextMate grammar.
    const builder = new SemanticTokensBuilder();
    // The edit tokenizer separates signs, decimal points and exponents.
    // A semantic span should include the whole original literal.
    const number = /[+-]?(?:0[xX][\da-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/y;
    let numberEnd = 0;
    for (const [i, token] of tokens.entries()) {
      if (token.start < numberEnd) {
        continue;
      }
      if (mode === 'semantic' && /^[+\d.-]/.test(token.text)) {
        number.lastIndex = token.start;
        if (number.test(content)) {
          const { line, character } = document.positionAt(token.start);
          numberEnd = number.lastIndex;
          builder.push(line, character, numberEnd - token.start, TOKEN_NUMBER, MOD_READONLY);
          continue;
        }
      }
      const highlight = highlights.get(i) ?? (mode === 'semantic' ? lexicalHighlight(token) : undefined);
      if (!highlight) {
        continue;
      }
      let { line, character } = document.positionAt(token.start);
      // LSP clients need separate spans for each line of a block comment.
      for (const part of token.text.split(/\r\n|[\r\n]/)) {
        if (part.length) {
          builder.push(line, character, part.length, highlight.type, highlight.modifiers);
        }
        line++;
        character = 0;
      }
    }
    return builder.build();
  }
}
