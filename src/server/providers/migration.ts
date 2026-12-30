import { TextDocument, type TextEdit } from 'vscode-languageserver-textdocument';
import type { SemanticAnalyzer } from '../core/analyzer';
import {
  SymbolKind,
  type ProtoFile,
  type MessageDefinition,
  type FieldDefinition,
  type MapFieldDefinition,
} from '../core/ast';
import { sourceTokens, type SourceToken } from './sourceTokens';

export interface MigrationPlan {
  edits: TextEdit[];
  blockedReason?: string;
  warning?: string;
}

// Proto3 only permits extensions defining custom options on descriptor messages.
const customOptionTarget =
  /^google\.protobuf\.(File|Message|Field|Oneof|Enum|EnumValue|Service|Method|ExtensionRange)Options$/;

function jsonNameConflict(fields: (FieldDefinition | MapFieldDefinition)[]): string | undefined {
  const seen = new Map<string, string>();
  for (const field of fields) {
    // protoc checks default names even when a custom json_name is specified.
    const defaultName = field.name.replace(/_+([^_])?/g, (_, next?: string) => next?.toUpperCase() ?? '');
    const customName = field.options?.find(option => option.name === 'json_name')?.value;
    for (const name of [defaultName, customName]) {
      if (typeof name !== 'string') {
        continue;
      }
      const previous = seen.get(name);
      if (previous && previous !== field.name) {
        return `Fields ${previous} and ${field.name} share the JSON name "${name}". Rename one before migrating.`;
      }
      seen.set(name, field.name);
    }
  }
  return undefined;
}

export class MigrationProvider {
  public convertToProto3(file: ProtoFile, text: string, uri: string): TextEdit[] {
    return this.prepareMigration(file, text, uri).edits;
  }

  public prepareMigration(file: ProtoFile, text: string, uri: string, analyzer?: SemanticAnalyzer): MigrationPlan {
    if (file.edition) {
      return { edits: [], blockedReason: 'Edition files cannot be migrated using the proto2 command.' };
    }
    if (file.syntax?.version === 'proto3') {
      return { edits: [] };
    }
    if (file.syntaxErrors?.length) {
      const error = file.syntaxErrors[0]!;
      return {
        edits: [],
        blockedReason: `Fix the syntax error on line ${error.range.start.line + 1} before migrating.`,
      };
    }
    const blockedReason = this.findBlocker(file, uri, analyzer);
    if (blockedReason) {
      return { edits: [], blockedReason };
    }

    const doc = TextDocument.create(uri, 'proto', 0, text);
    const edits = this.buildFieldEdits(
      file.messages,
      doc,
      file.extends.flatMap(extension => extension.fields)
    );
    if (!edits) {
      return { edits: [], blockedReason: 'Could not locate all field modifiers and defaults in the current source.' };
    }
    const changes = [];
    if (edits.some(edit => edit.newText === 'optional')) {
      changes.push('required fields are now optional');
    }
    if (edits.some(edit => !edit.newText)) {
      changes.push('explicit defaults were removed');
    }
    if (file.syntax) {
      // The parsers disagree on whether the range ends before or after ';'.
      // Replace just the version, retaining quotes and any intervening comments.
      const version = sourceTokens(doc.getText(file.syntax.range)).find(token => token.kind === 'string');
      if (!version || version.text.slice(1, -1) !== 'proto2') {
        return { edits: [], blockedReason: 'Expected a proto2 syntax declaration.' };
      }
      const offset = doc.offsetAt(file.syntax.range.start);
      edits.unshift({
        range: { start: doc.positionAt(offset + version.start + 1), end: doc.positionAt(offset + version.end - 1) },
        newText: 'proto3',
      });
    } else {
      const start = { line: 0, character: text.startsWith('\uFEFF') ? 1 : 0 };
      edits.unshift({
        range: { start, end: start },
        newText: 'syntax = "proto3";' + (text.includes('\r\n') ? '\r\n' : '\n'),
      });
    }
    return {
      edits,
      warning: changes.length ? `Review the migrated schema because ${changes.join(' and ')}.` : undefined,
    };
  }

  private findBlocker(file: ProtoFile, uri: string, analyzer?: SemanticAnalyzer): string | undefined {
    const visit = (scope: ProtoFile | MessageDefinition, scopeName: string): string | undefined => {
      const fields: (FieldDefinition | MapFieldDefinition)[] = [];
      if (scope.type === 'message') {
        if (scope.groups.length) {
          return `Message ${scopeName} uses groups, which proto3 does not support.`;
        }
        if (scope.extensions.length) {
          return `Message ${scopeName} declares extension ranges, which proto3 does not support.`;
        }
        if (scope.options.some(option => option.name === 'message_set_wire_format' && option.value === true)) {
          return `Message ${scopeName} uses the MessageSet wire format, which proto3 does not support.`;
        }
        fields.push(...scope.fields, ...scope.maps, ...scope.oneofs.flatMap(oneof => oneof.fields));
        const conflict = jsonNameConflict(fields);
        if (conflict) {
          return conflict;
        }
      }
      for (const extension of scope.extends ?? []) {
        const target =
          analyzer?.resolveType(extension.extendType, uri, scopeName)?.fullName ??
          extension.extendType.replace(/^\./, '');
        if (
          !customOptionTarget.test(target) &&
          !(file.package?.name === 'google.protobuf' && customOptionTarget.test(`google.protobuf.${target}`))
        ) {
          return `Cannot extend ${extension.extendType} in proto3. Only custom option extensions are supported.`;
        }
        if (extension.groups.length) {
          return 'Proto3 does not support groups in custom option declarations.';
        }
        fields.push(...extension.fields);
      }
      if (analyzer) {
        for (const field of fields) {
          const type = field.type === 'field' ? field.fieldType : field.valueType;
          const symbol = analyzer.resolveType(type, uri, scopeName);
          if (symbol?.kind === SymbolKind.Enum && symbol.location.uri !== uri) {
            const imported = analyzer.getFile(symbol.location.uri);
            if (imported && !imported.edition && imported.syntax?.version !== 'proto3') {
              return `Migrate the imported proto2 enum ${symbol.fullName} before using it in a proto3 field.`;
            }
          }
        }
      }
      for (const definition of scope.type === 'file' ? scope.enums : scope.nestedEnums) {
        if (definition.values[0]?.number !== 0) {
          return `Enum ${definition.name} must start with a zero value in proto3. Choose that value before migrating.`;
        }
      }
      for (const message of scope.type === 'file' ? scope.messages : scope.nestedMessages) {
        const reason = visit(message, scopeName ? `${scopeName}.${message.name}` : message.name);
        if (reason) {
          return reason;
        }
      }
      return undefined;
    };
    return visit(file, file.package?.name ?? '');
  }

  public convertFieldsToProto3(messages: MessageDefinition[], text: string): TextEdit[] {
    return this.buildFieldEdits(messages, TextDocument.create('', 'proto', 0, text)) ?? [];
  }

  private buildFieldEdits(
    messages: MessageDefinition[],
    doc: TextDocument,
    extraFields: FieldDefinition[] = []
  ): TextEdit[] | undefined {
    const source = doc.getText();
    const tokens = sourceTokens(source).filter(token => token.kind !== 'comment');
    const indices = new Map(tokens.map((token, index) => [token.start, index]));
    const edits = new Map<number, TextEdit>();
    const replace = (token: SourceToken, newText = '') =>
      edits.set(token.start, {
        range: { start: doc.positionAt(token.start), end: doc.positionAt(token.end) },
        newText,
      });

    const visitField = (field: FieldDefinition): boolean => {
      const typeIndex = indices.get(doc.offsetAt(field.fieldTypeRange.start)) ?? -1;
      if (field.modifier === 'required') {
        if (tokens[typeIndex - 1]?.text !== 'required') {
          return false;
        }
        // optional retains explicit presence and remains valid while converting a single proto2 message.
        replace(tokens[typeIndex - 1]!, 'optional');
      }
      if (!field.options?.some(option => option.name === 'default')) {
        return true;
      }
      let start = indices.get(doc.offsetAt(field.nameRange.start)) ?? -1;
      if (tokens[start]?.text !== field.name) {
        return false;
      }
      while (start >= 0 && start < tokens.length && !['[', ';'].includes(tokens[start]!.text)) {
        start++;
      }
      if (tokens[start]?.text !== '[') {
        return false;
      }
      const segments: SourceToken[][] = [[]];
      const commas: SourceToken[] = [];
      let depth = 0;
      let end = start + 1;
      for (; end < tokens.length; end++) {
        const token = tokens[end]!;
        if (token.kind === 'code' && token.text === ']' && depth === 0) {
          break;
        }
        if (token.kind === 'code' && token.text === ',' && depth === 0) {
          commas.push(token);
          segments.push([]);
        } else {
          segments[segments.length - 1]!.push(token);
          if (token.kind === 'code' && ['[', '{', '<', '('].includes(token.text)) {
            depth++;
          }
          if (token.kind === 'code' && [']', '}', '>', ')'].includes(token.text)) {
            depth--;
          }
        }
      }
      if (tokens[end]?.text !== ']') {
        return false;
      }
      const removed = segments.map(segment => segment[0]?.text === 'default' && segment[1]?.text === '=');
      if (!removed.some(Boolean)) {
        return false;
      }
      const dropped = new Set(segments.flatMap((segment, i) => (removed[i] ? segment : [])));
      const kept = segments.map((_segment, index) => index).filter(index => segments[index]!.length && !removed[index]);
      if (!kept.length) {
        dropped.add(tokens[start]!);
        dropped.add(tokens[end]!);
      }
      // Keep exactly one delimiter between surviving options.
      const keptCommas = new Set(kept.slice(0, -1).map(index => commas[index]));
      for (const comma of commas) {
        if (!keptCommas.has(comma)) {
          dropped.add(comma);
        }
      }

      // Delete adjacent tokens together, including horizontal spaces between
      // them. Stop before a comment or line break, even in a removed option.
      for (let i = start; i <= end; i++) {
        const first = tokens[i]!;
        if (!dropped.has(first)) {
          continue;
        }
        let last = first;
        while (
          i < end &&
          dropped.has(tokens[i + 1]!) &&
          /^[ \t]*$/.test(source.slice(last.end, tokens[i + 1]!.start))
        ) {
          last = tokens[++i]!;
        }
        let from = first.start;
        let to = last.end;
        if (first.text === '[') {
          while (from > 0 && /[ \t]/.test(source[from - 1]!)) {
            from--;
          }
        }
        if (last.text === ',') {
          while (to < source.length && /[ \t]/.test(source[to]!)) {
            to++;
          }
        }
        edits.set(from, { range: { start: doc.positionAt(from), end: doc.positionAt(to) }, newText: '' });
      }
      return true;
    };
    const visit = (message: MessageDefinition): boolean =>
      message.fields.every(visitField) &&
      message.oneofs.every(oneof => oneof.fields.every(visitField)) &&
      (message.extends ?? []).every(extension => extension.fields.every(visitField)) &&
      message.nestedMessages.every(visit);
    return messages.every(visit) && extraFields.every(visitField) ? [...edits.values()] : undefined;
  }
}
