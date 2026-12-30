/**
 * Field Renumbering Provider for Protocol Buffers
 * Provides automatic field number adjustment
 */

import type { TextEdit, Range, CodeAction, Position } from 'vscode-languageserver/node';
import { CodeActionKind } from 'vscode-languageserver/node';

import type {
  ProtoFile,
  MessageType,
  EnumDefinition,
  FieldDefinition,
  MapFieldDefinition,
  EnumValue,
  Range as AstRange,
} from '../core/ast';
import { MAX_FIELD_NUMBER, messageTypesIn } from '../core/ast';
import type { IProtoParser } from '../core/parserFactory';
import { FIELD_NUMBER } from '../utils/constants';
import { maskNonCode, sourceTokens } from './sourceTokens';
import { TextDocument } from 'vscode-languageserver-textdocument';

type RenumberTarget =
  { kind: 'message'; name: string; node: MessageType } | { kind: 'enum'; name: string; node: EnumDefinition };

// The command picker and cursor requests use paths relative to the file,
// e.g. Delivery.Item. A bare nested name can occur in multiple scopes.
function declarations(file: ProtoFile): RenumberTarget[] {
  const targets: RenumberTarget[] = [];
  function visit(messages: MessageType[], enums: EnumDefinition[], prefix: string) {
    for (const node of enums) {
      targets.push({ kind: 'enum', name: prefix + node.name, node });
    }
    for (const node of messages) {
      const name = prefix + node.name;
      targets.push({ kind: 'message', name, node });
      visit(messageTypesIn(node), node.nestedEnums, name + '.');
    }
  }
  visit(messageTypesIn(file), file.enums, '');
  return targets;
}

function orderedFields(message: MessageType) {
  return [...message.fields, ...message.maps, ...message.oneofs.flatMap(o => o.fields)].sort(
    (a, b) => a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character
  );
}

// Explicit commands report exhaustion. Background code-action requests can
// skip this proposal and still show unrelated fixes for the same document.
export class NumberRangeError extends Error {}

export interface RenumberSettings {
  startNumber: number;
  preserveReserved: boolean;
  skipReservedRange: boolean;
  increment: number;
}

const DEFAULT_SETTINGS: RenumberSettings = {
  startNumber: 1,
  preserveReserved: true,
  skipReservedRange: true,
  increment: 1,
};

export class RenumberProvider {
  private settings: RenumberSettings = DEFAULT_SETTINGS;
  private parser: IProtoParser;

  constructor(parser: IProtoParser) {
    this.parser = parser;
  }

  updateSettings(settings: Partial<RenumberSettings>): void {
    this.settings = { ...this.settings, ...settings };
    if (!Number.isSafeInteger(this.settings.increment) || this.settings.increment < 1) {
      this.settings.increment = DEFAULT_SETTINGS.increment;
    }
  }

  getDeclarationNames(file: ProtoFile, kind: RenumberTarget['kind']): string[] {
    return declarations(file)
      .filter(target => target.kind === kind)
      .map(target => target.name);
  }

  getMessageAtPosition(file: ProtoFile, position: Position): string | null {
    const target = this.targetAtPosition(file, position);
    return target?.kind === 'message' ? target.name : null;
  }

  /**
   * Renumber all fields in a message
   */
  renumberMessage(text: string, uri: string, messageName: string): TextEdit[] {
    const file = this.parser.parse(text, uri);
    if (file.syntaxErrors?.length) {
      return [];
    }
    const message = this.findMessage(file, messageName);

    if (!message) {
      return [];
    }

    return this.renumberMessageFields(text.split('\n'), message);
  }

  /**
   * Renumber all fields in the entire document
   */
  renumberDocument(text: string, uri: string, includeEnums = true): TextEdit[] {
    const file = this.parser.parse(text, uri);
    if (file.syntaxErrors?.length) {
      return [];
    }
    const edits: TextEdit[] = [];

    const lines = text.split('\n');
    for (const target of declarations(file)) {
      if (target.kind === 'message') {
        edits.push(...this.renumberMessageFields(lines, target.node));
      } else if (includeEnums) {
        edits.push(...this.renumberEnumValues(lines, target.node));
      }
    }

    return edits;
  }

  /**
   * Renumber fields in a message starting from a specific field
   */
  renumberFromField(text: string, uri: string, position: Position): TextEdit[] {
    const file = this.parser.parse(text, uri);
    if (file.syntaxErrors?.length) {
      return [];
    }
    const lines = text.split('\n');

    // Find which message contains this position
    const target = this.targetAtPosition(file, position);
    if (target?.kind !== 'message') {
      return [];
    }
    const message = target.node;

    const allFields = orderedFields(message);

    // Include the field containing the cursor and subsequent fields, even when
    // multiple declarations share a line or a declaration spans several lines.
    let firstField = allFields.findIndex(
      field =>
        field.nameRange.end.line > position.line ||
        (field.nameRange.end.line === position.line && field.nameRange.end.character >= position.character)
    );
    if (firstField < 0) {
      firstField = allFields.length;
    }
    // The built-in parser ends a field range at the tag. A cursor in its
    // options is still in that field, even when a string contains a semicolon.
    const previous = allFields[firstField - 1];
    if (previous) {
      const doc = TextDocument.create(uri, 'proto', 0, text);
      const between = text.slice(doc.offsetAt(previous.nameRange.end), doc.offsetAt(position));
      let depth = 0;
      const complete = sourceTokens(between).some(token => {
        if (token.text === '[') {
          depth++;
        } else if (token.text === ']') {
          depth--;
        }
        return token.text === ';' && depth === 0;
      });
      if (!complete) {
        firstField--;
      }
    }
    const fieldsToRenumber = allFields.slice(firstField);

    if (fieldsToRenumber.length === 0) {
      return [];
    }

    // Get the starting number (from the first field to renumber or calculate)
    let nextNumber = this.settings.startNumber;

    // If there are fields before, continue from the last number
    const fieldsBefore = allFields.slice(0, firstField);
    if (fieldsBefore.length > 0) {
      const lastField = fieldsBefore[fieldsBefore.length - 1]!;
      nextNumber = lastField.number + this.settings.increment;
    }

    // Get reserved numbers to skip
    const reservedRanges = this.getReservedRanges(message);
    const taken = new Set(fieldsBefore.map(field => field.number));

    const edits: TextEdit[] = [];

    for (const field of fieldsToRenumber) {
      nextNumber = this.availableNumber(nextNumber, reservedRanges, taken);

      if (field.number !== nextNumber) {
        const edit = this.createFieldNumberEdit(lines, field, nextNumber);
        if (edit) {
          edits.push(edit);
        }
      }

      nextNumber += this.settings.increment;
    }

    return edits;
  }

  /**
   * Renumber enum values
   */
  renumberEnum(text: string, uri: string, enumName: string): TextEdit[] {
    const file = this.parser.parse(text, uri);
    if (file.syntaxErrors?.length) {
      return [];
    }
    const enumDef = this.findEnum(file, enumName);

    if (!enumDef) {
      return [];
    }

    return this.renumberEnumValues(text.split('\n'), enumDef);
  }

  /**
   * Get the next available field number for a message
   */
  getNextFieldNumber(text: string, uri: string, messageName: string): number {
    const file = this.parser.parse(text, uri);
    const message = this.findMessage(file, messageName);

    if (!message) {
      return this.settings.startNumber;
    }

    return this.nextFieldNumber(message);
  }

  private nextFieldNumber(message: MessageType, repair = false): number {
    const fields = orderedFields(message);
    const next = fields.length
      ? fields.reduce((highest, field) => Math.max(highest, field.number), -Infinity) + this.settings.increment
      : this.settings.startNumber;
    return this.skipReservedNumbers(next, this.getReservedRanges(message, repair));
  }

  /** Complete an unfinished declaration using the same scope and range rules as renumbering. */
  suggestNumber(text: string, uri: string, position: Position, kind: RenumberTarget['kind']): number | undefined {
    // An incomplete field can prevent either parser from returning its enclosing
    // message. Omit only the unfinished line and close any still-open blocks.
    const code = maskNonCode(text);
    if (!code.split('\n')[position.line]?.trim()) {
      return undefined;
    }
    const lines = text.split('\n');
    lines[position.line] = '';
    let depth = 0;
    for (const char of code) {
      if (char === '{') {
        depth++;
      } else if (char === '}') {
        depth--;
      }
    }
    const file = this.parser.parse(lines.join('\n') + '\n' + '}'.repeat(Math.max(0, depth)), uri);
    const target = this.targetAtPosition(file, { line: position.line, character: 0 });
    if (!target || target.kind !== kind) {
      return undefined;
    }
    try {
      return target.kind === 'enum' ? this.nextEnumNumber(target.node, true) : this.nextFieldNumber(target.node, true);
    } catch (error) {
      if (error instanceof NumberRangeError) {
        return undefined;
      }
      throw error;
    }
  }

  /**
   * Get the next available enum value number
   */
  getNextEnumNumber(text: string, uri: string, enumName: string): number {
    const file = this.parser.parse(text, uri);
    const enumDef = this.findEnum(file, enumName);

    if (!enumDef) {
      return 0;
    }
    return this.nextEnumNumber(enumDef);
  }

  private nextEnumNumber(enumDef: EnumDefinition, repair = false): number {
    const next = enumDef.values.length
      ? enumDef.values.reduce((highest, value) => Math.max(highest, value.number), -Infinity) + this.settings.increment
      : 0;
    return this.skipReservedNumbers(next, this.getEnumReservedRanges(enumDef, repair), true);
  }

  private renumberMessageFields(lines: string[], message: MessageType): TextEdit[] {
    const edits: TextEdit[] = [];

    const allFields = orderedFields(message);

    const reservedRanges = this.getReservedRanges(message);
    let nextNumber = this.settings.startNumber;

    for (const field of allFields) {
      nextNumber = this.skipReservedNumbers(nextNumber, reservedRanges);

      if (field.number !== nextNumber) {
        const edit = this.createFieldNumberEdit(lines, field, nextNumber);
        if (edit) {
          edits.push(edit);
        }
      }

      nextNumber += this.settings.increment;
    }

    return edits;
  }

  private renumberEnumValues(lines: string[], enumDef: EnumDefinition): TextEdit[] {
    const edits: TextEdit[] = [];

    // Sort values by their position in the document
    const sortedValues = [...enumDef.values].sort((a, b) => {
      if (a.range.start.line !== b.range.start.line) {
        return a.range.start.line - b.range.start.line;
      }
      return a.range.start.character - b.range.start.character;
    });

    // First value should be 0 in proto3. Enum reservations apply independently
    // of the field-only 19000-19999 reserved range.
    let nextNumber = 0;
    const reserved = this.getEnumReservedRanges(enumDef);

    const aliases = enumDef.options.some(option => option.name === 'allow_alias' && option.value === true)
      ? new Map<number, number>()
      : undefined;
    for (const value of sortedValues) {
      let number = aliases?.get(value.number);
      if (number === undefined) {
        number = this.skipReservedNumbers(nextNumber, reserved, true);
        aliases?.set(value.number, number);
        nextNumber = number + this.settings.increment;
      }
      if (value.number !== number) {
        const edit = this.createEnumValueEdit(lines, value, number);
        if (edit) {
          edits.push(edit);
        }
      }
    }

    return edits;
  }

  private createFieldNumberEdit(
    lines: string[],
    field: FieldDefinition | MapFieldDefinition,
    newNumber: number
  ): TextEdit | null {
    return this.createNumberEdit(lines, field, newNumber);
  }

  private createEnumValueEdit(lines: string[], value: EnumValue, newNumber: number): TextEdit | null {
    return this.createNumberEdit(lines, value, newNumber);
  }

  private createNumberEdit(
    lines: string[],
    node: { nameRange: Range; range: Range },
    newNumber: number
  ): TextEdit | null {
    const start = node.nameRange.end;
    const end = node.range.end;
    const declarationLines = lines.slice(start.line, end.line + 1);
    if (!declarationLines.length) {
      return null;
    }
    declarationLines[declarationLines.length - 1] = declarationLines[declarationLines.length - 1]!.slice(
      0,
      end.character
    );
    declarationLines[0] = declarationLines[0]!.slice(start.character);
    // Mask comments to preserve source offsets while ignoring any '=' or
    // digits in them. Only search the portion after this declaration's name.
    const original = declarationLines.join('\n');
    const source = maskNonCode(original);
    const match = /^\s*=\s*(([+-]\s*)?(?:0[xX][0-9a-fA-F]+|\d+))\b/.exec(source);
    if (!match) {
      return null;
    }
    const numberOffset = match[0].length - match[1]!.length;
    const positionAt = (offset: number) => {
      const before = source.slice(0, offset).split('\n');
      return {
        line: start.line + before.length - 1,
        character: before[before.length - 1]!.length + (before.length === 1 ? start.character : 0),
      };
    };
    // A sign can be separated from an enum value by whitespace or comments.
    const between = match[2] ? original.slice(numberOffset + 1, numberOffset + match[2].length) : '';
    return {
      range: { start: positionAt(numberOffset), end: positionAt(match[0].length) },
      newText: between + newNumber.toString(),
    };
  }

  private getEnumReservedRanges(enumDef: EnumDefinition, repair = false): Array<{ start: number; end: number }> {
    return repair || this.settings.preserveReserved
      ? enumDef.reserved
          .flatMap(statement =>
            statement.ranges.map(range => ({
              start: range.start,
              end: range.end === 'max' ? 2147483647 : range.end,
            }))
          )
          .sort((left, right) => left.start - right.start)
      : [];
  }

  private getReservedRanges(message: MessageType, repair = false): Array<{ start: number; end: number }> {
    const ranges =
      repair || this.settings.preserveReserved
        ? message.reserved.flatMap(reserved =>
            reserved.ranges.map(range => ({
              start: range.start,
              end: range.end === 'max' ? MAX_FIELD_NUMBER : range.end,
            }))
          )
        : [];
    // Groups keep their own tags, and extension numbers belong to other declarations.
    for (const group of message.groups) {
      ranges.push({ start: group.number, end: group.number });
    }
    for (const statement of message.extensions) {
      for (const range of statement.ranges) {
        ranges.push({ start: range.start, end: range.end === 'max' ? MAX_FIELD_NUMBER : range.end });
      }
    }
    if (repair || this.settings.skipReservedRange) {
      ranges.push({ start: FIELD_NUMBER.RESERVED_RANGE_START, end: FIELD_NUMBER.RESERVED_RANGE_END });
    }
    return ranges.sort((left, right) => left.start - right.start);
  }

  private availableNumber(next: number, reserved: Array<{ start: number; end: number }>, taken: Set<number>): number {
    let candidate = this.skipReservedNumbers(next, reserved);
    while (taken.has(candidate)) {
      candidate = this.skipReservedNumbers(candidate + this.settings.increment, reserved);
    }
    return candidate;
  }

  /** Repair only the field identified by a diagnostic, even on a shared line. */
  repairFieldNumber(text: string, uri: string, position: Position): TextEdit | null {
    const target = this.targetAtPosition(this.parser.parse(text, uri), position);
    if (target?.kind !== 'message') {
      return null;
    }
    const fields = orderedFields(target.node);
    const field = fields.find(candidate => this.isPositionInRange(position, candidate.range));
    if (!field) {
      return null;
    }
    const reserved = this.getReservedRanges(target.node, true);
    const number = this.availableNumber(this.settings.startNumber, reserved, new Set(fields.map(f => f.number)));
    return this.createFieldNumberEdit(text.split('\n'), field, number);
  }

  /**
   * For unfinished fields only, insert temporary tags into a private copy and
   * require the parser to confirm each name and scope. No whole-line rewrites.
   */
  assignMissingNumbers(text: string, uri: string, position: Position): { name: string; edits: TextEdit[] } | null {
    const lines = text.split('\n');
    const slots = new Map<number, number>();
    const field =
      /^(\s*(?:(?:optional|required|repeated)\s+)?(?:\.?[A-Za-z_][\w.]*|map\s*<[^<>;{}]+>)\s+[A-Za-z_]\w*)\s*;\s*$/;
    for (const [line, code] of maskNonCode(text).split('\n').entries()) {
      if (
        /^\s*(?:edition|syntax|package|import|reserved|extensions|option|message|enum|service|oneof|extend|rpc)\b/.test(
          code
        )
      ) {
        continue;
      }
      const column = field.exec(code)?.[1]?.length;
      if (column !== undefined) {
        slots.set(line, column);
        const original = lines[line]!;
        lines[line] = original.slice(0, column) + ' = 1' + original.slice(column);
      }
    }
    if (!slots.size) {
      return null;
    }
    const target = this.targetAtPosition(this.parser.parse(lines.join('\n'), uri), position);
    if (target?.kind !== 'message') {
      return null;
    }
    const fields = orderedFields(target.node);
    const missing = (entry: FieldDefinition | MapFieldDefinition) =>
      slots.get(entry.nameRange.end.line) === entry.nameRange.end.character;
    const taken = new Set(fields.filter(entry => !missing(entry)).map(entry => entry.number));
    const reserved = this.getReservedRanges(target.node, true);
    const edits: TextEdit[] = [];
    let next = this.settings.startNumber;
    for (const entry of fields) {
      if (missing(entry)) {
        const at = entry.nameRange.end;
        next = this.availableNumber(next, reserved, taken);
        edits.push({ range: { start: at, end: at }, newText: ' = ' + next });
        next += this.settings.increment;
      } else {
        next = Math.max(next, entry.number + this.settings.increment);
      }
    }
    return edits.length ? { name: target.name, edits } : null;
  }

  private skipReservedNumbers(
    nextNumber: number,
    ranges: Array<{ start: number; end: number }>,
    isEnum = false
  ): number {
    for (const range of ranges) {
      if (nextNumber >= range.start && nextNumber <= range.end) {
        // Jump over intervals without expanding potentially hundreds of
        // millions of reserved tags or truncating them to an arbitrary limit.
        nextNumber += Math.ceil((range.end + 1 - nextNumber) / this.settings.increment) * this.settings.increment;
      }
    }
    if (isEnum) {
      if (!Number.isSafeInteger(nextNumber) || nextNumber < -2147483648 || nextNumber > 2147483647) {
        throw new NumberRangeError('No available enum number remains within the valid protobuf range.');
      }
    } else if (!Number.isSafeInteger(nextNumber) || nextNumber < 1 || nextNumber > MAX_FIELD_NUMBER) {
      throw new NumberRangeError('No available field number remains within the valid protobuf range.');
    }
    return nextNumber;
  }

  private namedTarget(file: ProtoFile, kind: RenumberTarget['kind'], name: string): RenumberTarget | undefined {
    const candidates = declarations(file).filter(target => target.kind === kind);
    const exact = candidates.filter(target => target.name === name);
    if (exact.length > 0) {
      return exact.length === 1 ? exact[0] : undefined;
    }
    // Preserve unqualified API calls only when the declaration is unique.
    const short = candidates.filter(target => target.node.name === name);
    return short.length === 1 ? short[0] : undefined;
  }

  private findMessage(file: ProtoFile, name: string): MessageType | null {
    const target = this.namedTarget(file, 'message', name);
    return target?.kind === 'message' ? target.node : null;
  }

  private findEnum(file: ProtoFile, name: string): EnumDefinition | null {
    const target = this.namedTarget(file, 'enum', name);
    return target?.kind === 'enum' ? target.node : null;
  }

  private targetAtPosition(file: ProtoFile, position: Position): RenumberTarget | undefined {
    // Children follow parents, so the last containing declaration wins.
    const target = declarations(file)
      .reverse()
      .find(target => this.isPositionInRange(position, target.node.range));
    // A nested extend block assigns tags to a different message.
    if (
      target?.kind === 'message' &&
      target.node.extends?.some(extension => this.isPositionInRange(position, extension.range))
    ) {
      return undefined;
    }
    return target;
  }

  private isPositionInRange(position: Position, range: AstRange): boolean {
    if (position.line < range.start.line || position.line > range.end.line) {
      return false;
    }
    if (position.line === range.start.line && position.character < range.start.character) {
      return false;
    }
    if (position.line === range.end.line && position.character >= range.end.character) {
      return false;
    }
    return true;
  }

  /**
   * Create code actions for renumbering
   */
  getCodeActions(text: string, uri: string, range: Range): CodeAction[] {
    const file = this.parser.parse(text, uri);
    if (file.syntaxErrors?.length) {
      return [];
    }
    const actions: CodeAction[] = [];

    const target = this.targetAtPosition(file, range.start);
    if (target) {
      const lines = text.split('\n');
      const edits =
        target.kind === 'message'
          ? this.renumberMessageFields(lines, target.node)
          : this.renumberEnumValues(lines, target.node);
      if (edits.length > 0) {
        const title =
          target.kind === 'message'
            ? 'Renumber fields in message ' + target.name
            : 'Renumber values in enum ' + target.name;
        // Recompute edits when invoked and require the same review as the
        // palette command. Never attach eager edits to a quick fix.
        actions.push({
          title,
          kind: CodeActionKind.QuickFix,
          command: {
            title,
            command: target.kind === 'message' ? 'protobuf.renumberMessage' : 'protobuf.renumberEnum',
            arguments: [uri, target.name],
          },
        });
      }
    }

    if (target?.kind === 'message') {
      actions.push({
        title: `Renumber fields from cursor in '${target.name}'`,
        kind: CodeActionKind.RefactorRewrite,
        command: {
          title: 'Renumber From Here',
          command: 'protobuf.renumberFromCursor',
          arguments: [uri, range.start],
        },
      });
    }

    // Add document-wide action
    actions.push({
      title: 'Renumber all fields in document',
      kind: CodeActionKind.RefactorRewrite,
      command: {
        title: 'Renumber Document',
        command: 'protobuf.renumberDocument',
        arguments: [uri],
      },
    });

    return actions;
  }
}
