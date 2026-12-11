/**
 * Code Formatter for Protocol Buffers
 */

import type { TextEdit } from 'vscode-languageserver/node';
import { Range } from 'vscode-languageserver/node';
import { URI } from 'vscode-uri';
import type { ClangFormatProvider } from '../services/clangFormat';
import type { BufFormatProvider } from '../services/bufFormat';
import { logger } from '../utils/logger';
import { splitLines } from '../../shared/textUtils';
import type { FormatterSettings, AlignmentData } from './formatter/types';
import { DEFAULT_SETTINGS } from './formatter/types';
import { calculateAlignmentInfo } from './formatter/alignment';
import { getIndent, formatLine, formatLineWithAlignment, formatOptionLine } from './formatter/lineFormatting';
import { maskNonCode } from './sourceTokens';
import { renumberFields } from './formatter/renumber';

// Re-export types for backwards compatibility
export type { FormatterSettings } from './formatter/types';

/** Track braces and brackets in masked code. An inline "[... = {" opens
 * one indentation level until both delimiters have been closed. */
class Indentation {
  private readonly levels: number[] = [];
  private brackets = 0;

  get inFieldOptions(): boolean {
    return this.brackets > 0;
  }

  consume(code: string): number {
    let indent = this.levels.length;
    let opened = 0;
    const leadingClosers = code.match(/^[\s}\]]*/)?.[0].length ?? 0;
    for (const match of code.matchAll(/[{}[\]]/g)) {
      const delimiter = match[0];
      if (delimiter === '[') {
        this.brackets++;
      } else if (delimiter === ']') {
        this.brackets = Math.max(0, this.brackets - 1);
      }
      if (delimiter === '{' || delimiter === '[') {
        opened++;
      } else if (opened) {
        opened--;
      } else if (this.levels.length) {
        const remaining = this.levels.pop()! - 1;
        if (remaining > 0) {
          this.levels.push(remaining);
        }
        if (match.index < leadingClosers) {
          indent = this.levels.length;
        }
      }
    }
    if (opened) {
      this.levels.push(opened);
    }
    return indent;
  }
}

export class ProtoFormatter {
  private settings: FormatterSettings = DEFAULT_SETTINGS;
  private clangFormatEnabled: boolean = false;

  constructor(
    private clangFormat?: ClangFormatProvider,
    private bufFormat?: BufFormatProvider
  ) {}

  updateSettings(settings: Partial<FormatterSettings>): void {
    this.settings = { ...this.settings, ...settings };
    // Reset warning flags when settings change so users can see warnings again
    this.clangFormatWarningShown = false;
    this.bufFormatWarningShown = false;
  }

  /**
   * Set whether clang-format is enabled (from protobuf.clangFormat.enabled setting)
   * This allows using clang-format even without preset='google'
   */
  setClangFormatEnabled(enabled: boolean): void {
    this.clangFormatEnabled = enabled;
    // Reset warning flag when clang-format enabled state changes
    this.clangFormatWarningShown = false;
  }

  setBufPath(path: string): void {
    this.bufFormat?.setBufPath(path);
  }

  private clangFormatWarningShown = false;
  private bufFormatWarningShown = false;

  async formatDocument(text: string, uri?: string): Promise<TextEdit[]> {
    // Use clang-format if preset is 'google' OR if clangFormat is explicitly enabled
    const useClangFormat = (this.settings.preset === 'google' || this.clangFormatEnabled) && this.clangFormat;
    if (useClangFormat) {
      const lines = splitLines(text);
      const range = Range.create(0, 0, lines.length - 1, lines[lines.length - 1]!.length);
      const filePath = this.getFsPathFromUri(uri);
      const edits = await this.clangFormat!.formatRange(text, range, filePath);

      // null means clang-format is disabled or failed - fall back to minimal
      // empty array means no changes needed - return as-is (don't fall back!)
      // non-empty array means changes - return them
      if (edits !== null) {
        return edits; // Success - either changes or no changes needed
      }

      // clang-format failed - log warning once and fall back
      if (!this.clangFormatWarningShown) {
        logger.warn(
          'clang-format failed or is not available. Falling back to minimal formatter. Check that clang-format is installed and the path is correct in settings.'
        );
        this.clangFormatWarningShown = true;
      }
    }

    if (this.settings.preset === 'buf' && this.bufFormat) {
      const filePath = this.getFsPathFromUri(uri);
      const formatted = await this.bufFormat.format(text, filePath);
      if (formatted !== null) {
        if (formatted === text) {
          return [];
        }
        const lines = splitLines(text);
        return [
          {
            range: Range.create(0, 0, lines.length - 1, lines[lines.length - 1]!.length),
            newText: formatted,
          },
        ];
      }
      // buf format failed - log warning once
      if (!this.bufFormatWarningShown) {
        logger.warn(
          'Formatter preset is "buf" but buf format failed or is not available. Falling back to minimal formatter. Check that buf is installed and the path is correct in settings.'
        );
        this.bufFormatWarningShown = true;
      }
    }

    const formatted = this.format(text);
    const lines = splitLines(text);

    return [
      {
        range: {
          start: { line: 0, character: 0 },
          end: { line: lines.length - 1, character: lines[lines.length - 1]!.length },
        },
        newText: formatted,
      },
    ];
  }

  async formatRange(text: string, range: Range, uri?: string): Promise<TextEdit[]> {
    // Use clang-format if preset is 'google' OR if clangFormat is explicitly enabled
    const useClangFormat = (this.settings.preset === 'google' || this.clangFormatEnabled) && this.clangFormat;
    if (useClangFormat) {
      const filePath = this.getFsPathFromUri(uri);
      const edits = await this.clangFormat!.formatRange(text, range, filePath);

      // null means clang-format is disabled or failed - fall back to minimal
      // empty array or non-empty array means success
      if (edits !== null) {
        return edits;
      }

      // clang-format failed for range formatting - log warning once
      if (!this.clangFormatWarningShown) {
        logger.warn('clang-format failed or is not available. Falling back to minimal formatter.');
        this.clangFormatWarningShown = true;
      }
    }

    // Buf doesn't support range formatting easily, fall back to minimal

    const lines = splitLines(text);
    const startLine = Math.max(0, Math.min(range.start.line, lines.length - 1));
    const endLine = Math.min(
      lines.length - 1,
      range.end.line - (range.end.character === 0 && range.end.line > startLine ? 1 : 0)
    );
    if (endLine < startLine || (range.start.line === range.end.line && range.start.character === range.end.character)) {
      return [];
    }

    // Extract the range to format
    const rangeLines = lines.slice(startLine, endLine + 1);
    const rangeText = rangeLines.join('\n');

    // Determine indent level at start of range
    const indentation = new Indentation();
    const codeLines = maskNonCode(text).split('\n');
    for (let i = 0; i < startLine; i++) {
      indentation.consume(codeLines[i]!);
    }

    const formatted = this.formatRangeWithIndent(rangeText, indentation);

    return [
      {
        range: {
          start: { line: startLine, character: 0 },
          end: { line: endLine, character: lines[endLine]!.length },
        },
        newText: formatted,
      },
    ];
  }

  private format(text: string): string {
    // Preprocess: join multi-line field declarations (unless preserveMultiLineFields is enabled)
    // This handles cases like:
    //   float value =
    //       1;  // comment
    // Which should become:
    //   float value = 1;  // comment
    const preprocessedText = this.settings.preserveMultiLineFields ? text : this.joinMultiLineFieldDeclarations(text);
    const lines = splitLines(preprocessedText);
    const codeLines = maskNonCode(preprocessedText).split('\n');

    // If alignment is enabled, first pass to collect alignment info
    let alignmentInfo: Map<number, AlignmentData> | undefined;
    if (this.settings.alignFields) {
      alignmentInfo = calculateAlignmentInfo(lines, codeLines);
    }

    const formattedLines: string[] = [];
    const indentation = new Indentation();
    let inBlockComment = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmedLine = line.trim();
      const codeLine = codeLines[i]!;
      const inFieldOptions = indentation.inFieldOptions;
      const indentLevel = indentation.consume(codeLine);

      // Handle block comments
      if (inBlockComment) {
        formattedLines.push(`${getIndent(indentLevel, this.settings)} ${trimmedLine}`);
        if (trimmedLine.includes('*/')) {
          inBlockComment = false;
        }
        continue;
      }

      if (trimmedLine.startsWith('/*') && !trimmedLine.includes('*/')) {
        inBlockComment = true;
        formattedLines.push(getIndent(indentLevel, this.settings) + trimmedLine);
        continue;
      }

      // Skip empty lines but preserve them
      if (trimmedLine === '') {
        formattedLines.push('');
        continue;
      }

      const alignment = alignmentInfo?.get(i);
      if (inFieldOptions && !trimmedLine.startsWith('//')) {
        formattedLines.push(getIndent(indentLevel, this.settings) + trimmedLine);
      } else if (alignment?.isOptionBlock) {
        formattedLines.push(formatOptionLine(trimmedLine, indentLevel, alignment, this.settings));
      } else {
        formattedLines.push(formatLineWithAlignment(trimmedLine, indentLevel, alignment, this.settings, line));
      }
    }

    const normalizedLines = this.applyVerticalSpacingRules(formattedLines);
    let result = normalizedLines.join('\n');

    // Apply renumbering if enabled
    logger.verbose(
      `Renumbering setting check: renumberOnFormat=${this.settings.renumberOnFormat} (type: ${typeof this.settings.renumberOnFormat})`
    );
    if (this.settings.renumberOnFormat) {
      logger.verbose('Renumbering enabled, applying field renumbering');
      result = renumberFields(result, this.settings);
    } else {
      logger.verbose('Renumbering disabled, skipping field renumbering');
    }

    // Defensive: ensure no stray \r characters in output
    // This prevents corruption when the output is applied to a CRLF document
    result = result.replace(/\r/g, '');

    return result;
  }

  private formatRangeWithIndent(text: string, indentation: Indentation): string {
    // Preprocess: join multi-line field declarations (unless preserveMultiLineFields is enabled)
    const preprocessedText = this.settings.preserveMultiLineFields ? text : this.joinMultiLineFieldDeclarations(text);
    const lines = splitLines(preprocessedText);
    const codeLines = maskNonCode(preprocessedText).split('\n');
    const formattedLines: string[] = [];

    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]!;
      const trimmedLine = line.trim();
      const inFieldOptions = indentation.inFieldOptions;
      const indentLevel = indentation.consume(codeLines[index]!);
      if (trimmedLine === '') {
        formattedLines.push('');
      } else if (inFieldOptions && !trimmedLine.startsWith('//')) {
        formattedLines.push(getIndent(indentLevel, this.settings) + trimmedLine);
      } else {
        formattedLines.push(formatLine(trimmedLine, indentLevel, this.settings, line));
      }
    }

    // Defensive: ensure no stray \r characters in output
    return formattedLines.join('\n').replace(/\r/g, '');
  }

  private applyVerticalSpacingRules(lines: string[]): string[] {
    let result = [...lines];

    if (this.settings.insertEmptyLineBetweenDefinitions !== false) {
      result = this.ensureBlankLineBetweenTopLevelDefinitions(result);
    }

    const maxEmptyLines = this.settings.maxEmptyLines ?? DEFAULT_SETTINGS.maxEmptyLines ?? 0;
    result = this.collapseEmptyLines(result, maxEmptyLines);

    return result;
  }

  private ensureBlankLineBetweenTopLevelDefinitions(lines: string[]): string[] {
    const ranges = this.findTopLevelDefinitionRanges(lines);
    if (ranges.length < 2) {
      return lines;
    }

    const insertBefore = new Set<number>();

    for (let i = 0; i < ranges.length - 1; i++) {
      const current = ranges[i]!;
      const next = ranges[i + 1]!;
      const between = lines.slice(current.end + 1, next.start);
      const hasEmptyLine = between.some(line => line.trim() === '');

      if (!hasEmptyLine) {
        insertBefore.add(next.start);
      }
    }

    if (insertBefore.size === 0) {
      return lines;
    }

    const result: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (insertBefore.has(i)) {
        result.push('');
      }
      result.push(lines[i]!);
    }

    return result;
  }

  private findTopLevelDefinitionRanges(lines: string[]): Array<{ start: number; end: number }> {
    const ranges: Array<{ start: number; end: number }> = [];
    let depth = 0;
    let current: { start: number; end: number } | null = null;
    const codeLines = maskNonCode(lines.join('\n')).split('\n');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      const isComment = this.isCommentLine(trimmed);

      if (!isComment && depth === 0 && /^(?:(?:export|local)\s+)?(message|enum|service)\s+\w+/.test(trimmed)) {
        const start = this.includeLeadingComments(lines, i);
        current = { start, end: i };
      }

      const openBraces = (codeLines[i]!.match(/\{/g) || []).length;
      const closeBraces = (codeLines[i]!.match(/\}/g) || []).length;
      depth += openBraces - closeBraces;

      if (current) {
        current.end = i;
        if (depth <= 0) {
          ranges.push(current);
          current = null;
          depth = Math.max(0, depth);
        }
      }
    }

    return ranges;
  }

  private includeLeadingComments(lines: string[], definitionIndex: number): number {
    let start = definitionIndex;

    for (let i = definitionIndex - 1; i >= 0; i--) {
      const trimmed = lines[i]!.trim();

      if (trimmed === '') {
        break;
      }

      if (this.isCommentLine(trimmed)) {
        start = i;
        continue;
      }

      break;
    }

    return start;
  }

  private isCommentLine(trimmedLine: string): boolean {
    return (
      trimmedLine.startsWith('//') ||
      trimmedLine.startsWith('/*') ||
      trimmedLine.startsWith('*') ||
      trimmedLine.startsWith('*/')
    );
  }

  private collapseEmptyLines(lines: string[], maxEmptyLines: number): string[] {
    const limit = Math.max(0, maxEmptyLines);
    const result: string[] = [];
    let emptyCount = 0;

    for (const line of lines) {
      if (line.trim() === '') {
        if (emptyCount < limit) {
          result.push('');
        }
        emptyCount++;
      } else {
        emptyCount = 0;
        result.push(line);
      }
    }

    return result;
  }

  private getFsPathFromUri(uri?: string): string | undefined {
    if (!uri) {
      return undefined;
    }

    try {
      return URI.parse(uri).fsPath;
    } catch {
      return undefined;
    }
  }

  /**
   * Join multi-line field declarations into single lines.
   * This handles cases where a field declaration is split across multiple lines:
   *   float value =
   *       1;  // comment
   * becomes:
   *   float value = 1;  // comment
   */
  private joinMultiLineFieldDeclarations(text: string): string {
    const lines = splitLines(text);
    const result: string[] = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i]!;
      const trimmed = line.trim();

      // Check if this line looks like the start of a multi-line field declaration
      // Pattern: ends with '=' (possibly followed by comment), no semicolon
      const lineWithoutComment = trimmed
        .replace(/\/\/.*$/, '')
        .replace(/\/\*.*?\*\/$/, '')
        .trim();

      // Check for field-like pattern ending with '='
      // e.g., "float value =", "optional string name =", "repeated int32 ids ="
      const isMultiLineFieldStart =
        /^(?:(?:optional|required|repeated)\s+)?[A-Za-z_][\w<>.,\s]*\s+[A-Za-z_]\w*\s*=$/.test(lineWithoutComment);

      if (isMultiLineFieldStart && !trimmed.includes('//') && !trimmed.includes('/*')) {
        // Collect continuation lines until we find the semicolon
        let joinedLine = line;
        let j = i + 1;

        while (j < lines.length) {
          const nextLine = lines[j]!;
          const nextTrimmed = nextLine.trim();

          // Skip empty lines
          if (nextTrimmed === '') {
            j++;
            continue;
          }

          // Check if this continuation line has the field number and possibly semicolon
          // Pattern: starts with a number, may have options [...], ends with semicolon
          const continuationMatch = nextTrimmed.match(/^(0[xX][\da-fA-F]+|\d+)\b\s*(.*?)(;.*)$/);
          if (continuationMatch) {
            // Join the lines: take the first line's content and append the number + rest
            const firstLineTrimmed = line.trimEnd();
            const [, number, options, semicolonAndAfter] = continuationMatch;
            // Preserve any comment from the continuation line
            joinedLine = `${firstLineTrimmed} ${number}${options ? ' ' + options.trim() : ''}${semicolonAndAfter}`;
            i = j; // Skip to after the continuation line
            break;
          }

          // If it's not a valid continuation, stop trying to join
          break;
        }

        result.push(joinedLine);
      } else {
        result.push(line);
      }

      i++;
    }

    return result.join('\n');
  }
}
