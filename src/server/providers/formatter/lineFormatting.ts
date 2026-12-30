/**
 * Line formatting utilities for formatter
 */

import type { AlignmentData, FormatterSettings } from './types';
import { fieldAssignment } from './alignment';

/**
 * Get indent string for a given level
 */
export function getIndent(level: number, settings: FormatterSettings): string {
  if (settings.useTabIndent) {
    return '\t'.repeat(level);
  }
  return ' '.repeat(level * settings.indentSize);
}

/**
 * Format a basic line with indent
 */
export function formatLine(
  line: string,
  indentLevel: number,
  settings: FormatterSettings,
  originalLine?: string
): string {
  return formatLineWithAlignment(line, indentLevel, undefined, settings, originalLine);
}

/** Range and document formatting share the same source-preserving field handling. */
export function formatLineWithAlignment(
  line: string,
  indentLevel: number,
  alignmentData: AlignmentData | undefined,
  settings: FormatterSettings,
  originalLine?: string
): string {
  const alignment = alignmentData?.isOptionBlock ? undefined : alignmentData;
  const indent = getIndent(indentLevel, settings);

  // Handle comment-only lines - preserve original indentation for continuation comments
  // This handles cases like multi-line Doxygen comments where the continuation
  // is indented to align with the comment above
  if (line.startsWith('//') || line.startsWith('/*')) {
    // If we have the original line, preserve its leading whitespace
    if (originalLine !== undefined) {
      const originalIndent = originalLine.match(/^(\s*)/)?.[1] || '';
      return originalIndent + line;
    }
    return indent + line;
  }

  const field = fieldAssignment(line);
  if (field) {
    const { type, name, tail } = field;
    if (!tail || tail.startsWith('//')) {
      return `${indent}${type} ${name} =${tail ? ' ' + tail : ''}`;
    }
    if (/^\d/.test(tail)) {
      return `${indent}${type.padEnd(alignment?.maxTypeLength ?? 0)} ${name.padEnd(alignment?.maxFieldNameLength ?? 0)} = ${tail}`;
    }
  }

  // Handle multi-line field continuation (e.g., "    1;  // comment")
  // This is a line that starts with a number followed by semicolon
  const multiLineContinuation = line.match(/^(\d+)(\s*)(.*)$/);
  if (multiLineContinuation) {
    const [, number, space, rest] = multiLineContinuation;
    // Use a deeper indent for continuation lines
    const continuationIndent = getIndent(indentLevel + 2, settings);
    return `${continuationIndent}${number}${space && !/^[;,]/.test(rest!) ? ' ' : ''}${rest}`;
  }

  // Format enum values while preserving all options and trailing comments
  const enumValueMatch = line.match(/^(\w+)\s*=\s*(-?\d+)(.*)$/);
  if (enumValueMatch && !line.match(/^(option|syntax|edition)\s/)) {
    const [, name, value, rest] = enumValueMatch;
    return `${indent}${name!.padEnd(alignment?.maxFieldNameLength ?? 0)} = ${value}${rest}`;
  }

  // Format declarations (message, enum, service, etc.)
  const declMatch = line.match(/^(message|enum|service|oneof|extend|rpc)\s+(.*)$/);
  if (declMatch) {
    const [, keyword, rest] = declMatch;
    return `${indent}${keyword} ${rest}`;
  }

  // Format option statements
  const optionMatch = line.match(/^option\s+(.*)$/);
  if (optionMatch) {
    return `${indent}option ${optionMatch[1]}`;
  }

  // Format option key-value pairs inside option blocks (e.g., "title: value")
  // This handles lines within complex option blocks
  const optionKeyMatch = line.match(/^(\w+)\s*:\s*(.*)$/);
  if (optionKeyMatch) {
    const [, key, value] = optionKeyMatch;
    return `${indent}${key}:${value ? ' ' + value : ''}`;
  }

  if (/^(?:syntax|edition|package|import)\b/.test(line)) {
    return line;
  }

  return indent + line;
}

/**
 * Format an option block line with alignment (e.g., CEL expressions)
 */
export function formatOptionLine(
  line: string,
  indentLevel: number,
  alignmentData: AlignmentData | undefined,
  settings: FormatterSettings
): string {
  const indent = getIndent(indentLevel, settings);

  if (!alignmentData || !alignmentData.isOptionBlock) {
    return indent + line;
  }

  const { maxKeyLength } = alignmentData;

  // Match option key-value pairs (e.g., "id: value", "message: value")
  // The pattern now allows optional whitespace before the colon to handle already-aligned lines
  const keyValueMatch = line.match(/^(\w+)\s*:\s*(.*)$/);
  if (keyValueMatch) {
    const [, key, value] = keyValueMatch;
    const keyPadding = ' '.repeat(Math.max(0, maxKeyLength - key!.length));
    return `${indent}${key}${keyPadding}:${value ? ' ' + value : ''}`;
  }

  // For other lines (like closing braces, expressions), just add indent
  return indent + line;
}
