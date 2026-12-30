/**
 * Inlay Hints Provider
 * Shows inline hints for field numbers and type information
 */

import type { InlayHint } from 'vscode-languageserver/node';
import { InlayHintKind, type Position } from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { sourceTokens } from './sourceTokens';

import type {
  ProtoFile,
  FieldDefinition,
  MessageDefinition,
  GroupFieldDefinition,
  EnumDefinition,
  ExtendDefinition,
} from '../core/ast';

/**
 * Inlay hint settings
 */
export interface InlayHintsSettings {
  /** Show field numbers after field names */
  showFieldNumbers: boolean;
  /** Show enum values after enum field names */
  showEnumValues: boolean;
  /** Show default values for fields with defaults */
  showDefaults: boolean;
}

const defaultSettings: InlayHintsSettings = {
  showFieldNumbers: true,
  showEnumValues: true,
  showDefaults: true,
};

/**
 * Provides inlay hints for Protocol Buffer files
 */
export class InlayHintsProvider {
  private settings: InlayHintsSettings;

  constructor(settings?: Partial<InlayHintsSettings>) {
    this.settings = { ...defaultSettings, ...settings };
  }

  /**
   * Get inlay hints for a parsed proto file
   */
  getInlayHints(protoFile: ProtoFile, lines: string[]): InlayHint[] {
    const settings = this.settings;
    const pending: Array<{ after: Position; label: string }> = [];

    function visitFields(fields: FieldDefinition[]): void {
      if (!settings.showDefaults) {
        return;
      }
      for (const field of fields) {
        const option = field.options?.find(item => item.name === 'default');
        if (option && field.nameRange) {
          const label = formatValue(option.value, field.fieldType);
          pending.push({ after: field.nameRange.end, label: ` // default: ${label}` });
        }
      }
    }

    function visitEnum(node: EnumDefinition): void {
      if (!settings.showEnumValues) {
        return;
      }
      for (const value of node.values) {
        if (value.nameRange && (value.number > 1000 || value.number < 0)) {
          const hex = Math.abs(value.number).toString(16).toUpperCase();
          pending.push({ after: value.nameRange.end, label: ` // ${value.number < 0 ? '-' : ''}0x${hex}` });
        }
      }
    }

    function visitExtend(node: ExtendDefinition): void {
      visitFields(node.fields);
      node.groups.forEach(visitMessage);
    }

    function visitMessage(node: MessageDefinition | GroupFieldDefinition): void {
      visitFields(node.fields);
      for (const oneof of node.oneofs) {
        visitFields(oneof.fields);
      }
      node.nestedMessages.forEach(visitMessage);
      node.nestedEnums.forEach(visitEnum);
      node.groups.forEach(visitMessage);
      node.extends?.forEach(visitExtend);
    }

    protoFile.messages.forEach(visitMessage);
    protoFile.enums.forEach(visitEnum);
    protoFile.extends.forEach(visitExtend);
    if (!pending.length) {
      return [];
    }

    // The parsers differ on whether field ranges include options and the
    // terminator. Match real semicolons in one pass, skipping quoted text,
    // comments, and separators inside aggregate field options.
    pending.sort((a, b) => a.after.line - b.after.line || a.after.character - b.after.character);
    const text = lines.join('\n');
    const document = TextDocument.create('', 'proto', 0, text);
    const hints: InlayHint[] = [];
    let next = 0;
    let brackets = 0;
    for (const token of sourceTokens(text)) {
      if (token.text === '[') {
        brackets++;
      } else if (token.text === ']') {
        brackets = Math.max(0, brackets - 1);
      } else if (!brackets && (token.text === ';' || token.text === '}')) {
        let candidate;
        while (next < pending.length && document.offsetAt(pending[next]!.after) <= token.start) {
          candidate = pending[next++];
        }
        if (candidate && token.text === ';') {
          hints.push({
            position: document.positionAt(token.start),
            label: candidate.label,
            kind: InlayHintKind.Parameter,
            paddingLeft: false,
          });
        }
      }
    }
    return hints;
  }
}

function formatValue(value: unknown, type: string): string {
  if (typeof value === 'string') {
    return type === 'string' || type === 'bytes' ? `"${value}"` : value;
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'number') {
    if (Number.isNaN(value)) {
      return 'nan';
    }
    if (!Number.isFinite(value)) {
      return value > 0 ? 'inf' : '-inf';
    }
    return String(value);
  }
  return String(value);
}
