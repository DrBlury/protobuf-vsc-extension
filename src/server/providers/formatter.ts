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
import { calculateAlignmentInfo, fieldAssignment } from './formatter/alignment';
import { getIndent, formatLine, formatLineWithAlignment, formatOptionLine } from './formatter/lineFormatting';
import { maskNonCode, sourceTokens } from './sourceTokens';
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

type CommentContinuation = 'block' | 'trailing';

/**
 * Lines that begin inside a block comment. A 'block' comment starts its own
 * line; a 'trailing' one follows code.
 */
function commentContinuations(text: string): Map<number, CommentContinuation> {
  const result = new Map<number, CommentContinuation>();
  let line = 0;
  let offset = 0;
  for (const token of sourceTokens(text)) {
    if (token.kind !== 'comment' || !token.text.includes('\n')) {
      continue;
    }
    line += text.slice(offset, token.start).split('\n').length - 1;
    const ownsLine = !text.slice(text.lastIndexOf('\n', token.start - 1) + 1, token.start).trim();
    for (const end = line + token.text.split('\n').length - 1; line < end;) {
      result.set(++line, token.start === 0 || ownsLine ? 'block' : 'trailing');
    }
    offset = token.end;
  }
  return result;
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
    // Hand-edited workspace settings can fall outside the manifest's 1–8 range.
    const { indentSize } = this.settings;
    if (!Number.isInteger(indentSize) || indentSize < 1 || indentSize > 8) {
      this.settings.indentSize = DEFAULT_SETTINGS.indentSize;
    }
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

  setBufPath(path: string, folders?: ReadonlyMap<string, string>): void {
    this.bufFormat?.setBufPath(path, folders);
  }

  private clangFormatWarningShown = false;
  private bufFormatWarningShown = false;

  /** Text-format data has its own grammar. Never run Buf's schema formatter
   * or declaration alignment and renumbering on message values. */
  async formatTextProto(text: string, uri: string, range?: Range): Promise<TextEdit[]> {
    const lines = splitLines(text);
    if (this.clangFormat && (this.settings.preset === 'google' || this.clangFormatEnabled)) {
      // clang-format infers C++ for aliases such as .pbtxt and .prototxt.
      // Keep the real parent directory for local .clang-format discovery.
      const file = this.getFsPathFromUri(uri) || 'input';
      const filename = file.endsWith('.textproto') ? file : `${file}.textproto`;
      const target = range ?? Range.create(0, 0, lines.length - 1, lines[lines.length - 1]!.length);
      const edits = await this.clangFormat.formatRange(text, target, filename);
      if (edits !== null) {
        return edits;
      }
    }

    // Restrict the built-in fallback to leading whitespace. TextProto supports
    // nested messages in angle brackets, lists, and '#' comments.
    const start = range?.start.line ?? 0;
    const end = range ? range.end.line - (range.end.character === 0 ? 1 : 0) : lines.length - 1;
    const indentation = new Indentation();
    const edits: TextEdit[] = [];
    for (let i = 0; i <= end && i < lines.length; i++) {
      const line = lines[i]!;
      const code = maskNonCode(line).split('#', 1)[0]!.replaceAll('<', '{').replaceAll('>', '}');
      const level = indentation.consume(code);
      if (i < start || !line.trim()) {
        continue;
      }
      const whitespace = line.match(/^[ \t]*/)![0];
      const indent = getIndent(level, this.settings);
      if (whitespace !== indent) {
        edits.push({ range: Range.create(i, 0, i, whitespace.length), newText: indent });
      }
    }
    return edits;
  }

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

    const formatted = this.formatRangeWithIndent(rangeText, indentation, commentContinuations(text).get(startLine));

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
    const { lines, codeLines, comments } = this.prepareDocument(preprocessedText);

    // If alignment is enabled, first pass to collect alignment info
    let alignmentInfo: Map<number, AlignmentData> | undefined;
    if (this.settings.alignFields) {
      alignmentInfo = calculateAlignmentInfo(lines, codeLines);
    }

    const formattedLines: string[] = [];
    const indentation = new Indentation();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmedLine = line.trim();
      const codeLine = codeLines[i]!;
      const inFieldOptions = indentation.inFieldOptions;
      const indentLevel = indentation.consume(codeLine);

      const commentLine = this.formatCommentContinuation(line, indentLevel, comments.get(i));
      if (commentLine !== undefined) {
        formattedLines.push(commentLine);
        continue;
      }

      if (comments.get(i + 1) === 'block') {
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

    let result = formattedLines.join('\n');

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

  /** Block comment content is never reformatted as code; only a comment that owns its lines is re-indented. */
  private formatCommentContinuation(line: string, indentLevel: number, kind?: CommentContinuation): string | undefined {
    if (!kind) {
      return undefined;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      return '';
    }
    return kind === 'block' ? `${getIndent(indentLevel, this.settings)} ${trimmed}` : line.trimEnd();
  }

  private formatRangeWithIndent(text: string, indentation: Indentation, startsIn?: CommentContinuation): string {
    // Restore the comment opener before joining split fields so selections
    // starting inside documentation never fold examples into a single line.
    const opener = startsIn === 'block' ? '/*\n' : startsIn ? ';/*\n' : '\n';
    const source = this.settings.preserveMultiLineFields
      ? opener + text
      : this.joinMultiLineFieldDeclarations(opener + text);
    const lines = splitLines(source).slice(1);
    const codeLines = maskNonCode(source).split('\n');
    const comments = commentContinuations(source);
    const formattedLines: string[] = [];

    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]!;
      const trimmedLine = line.trim();
      const inFieldOptions = indentation.inFieldOptions;
      const indentLevel = indentation.consume(codeLines[index + 1]!);
      const commentLine = this.formatCommentContinuation(line, indentLevel, comments.get(index + 1));
      if (commentLine !== undefined) {
        formattedLines.push(commentLine);
      } else if (trimmedLine === '') {
        formattedLines.push('');
      } else if (comments.get(index + 2) === 'block' || (inFieldOptions && !trimmedLine.startsWith('//'))) {
        formattedLines.push(getIndent(indentLevel, this.settings) + trimmedLine);
      } else {
        formattedLines.push(formatLine(trimmedLine, indentLevel, this.settings, line));
      }
    }

    // Defensive: ensure no stray \r characters in output
    return formattedLines.join('\n').replace(/\r/g, '');
  }

  /** Apply blank-line rules before alignment so removing a separator merges
   * adjacent field groups on the first pass. Keep masked code and block
   * comment locations in sync with the resulting line numbers.
   */
  private prepareDocument(text: string) {
    const original = splitLines(text);
    const masked = maskNonCode(text).split('\n');
    const continuations = commentContinuations(text);
    const limit = Math.max(0, this.settings.maxEmptyLines ?? DEFAULT_SETTINGS.maxEmptyLines ?? 0);
    const before = new Set<number>();

    if (limit > 0 && this.settings.insertEmptyLineBetweenDefinitions !== false) {
      let depth = 0;
      let seenDefinition = false;
      for (let i = 0; i < original.length; i++) {
        const code = masked[i]!;
        if (depth === 0 && /^\s*(?:(?:export|local)\s+)?(?:message|enum|service)\s+\w+/.test(code)) {
          if (seenDefinition && continuations.get(i) !== 'trailing') {
            let at = i;
            // Keep the entire leading comment attached, even unstarred
            // paragraphs and blank lines inside a block. A trailing block
            // belongs to the preceding definition.
            while (
              at > 0 &&
              !masked[at - 1]!.trim() &&
              continuations.get(at - 1) !== 'trailing' &&
              (continuations.has(at - 1) || /^\s*\/[*/]/.test(original[at - 1]!))
            ) {
              at--;
            }
            if (at > 0 && original[at - 1]!.trim()) {
              before.add(at);
            }
          }
          seenDefinition = true;
        }
        for (const match of code.matchAll(/[{}]/g)) {
          depth = Math.max(0, depth + (match[0] === '{' ? 1 : -1));
        }
      }
    }

    const lines: string[] = [];
    const codeLines: string[] = [];
    const comments = new Map<number, CommentContinuation>();
    let emptyCount = 0;
    for (let i = 0; i < original.length; i++) {
      if (before.has(i)) {
        lines.push('');
        codeLines.push('');
      }
      const line = original[i]!;
      const continuation = continuations.get(i);
      // The final split element represents the file's line terminator.
      if (!continuation && !line.trim() && i < original.length - 1) {
        if (++emptyCount > limit) {
          continue;
        }
      } else {
        emptyCount = 0;
      }
      if (continuation) {
        comments.set(lines.length, continuation);
      }
      lines.push(line);
      codeLines.push(masked[i]!);
    }
    return { lines, codeLines, comments };
  }

  private getFsPathFromUri(uri?: string): string | undefined {
    if (!uri) {
      return undefined;
    }

    try {
      const parsed = URI.parse(uri);
      return parsed.scheme === 'file' ? parsed.fsPath : undefined;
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
    if (!/=[ \t]*\r?\n/.test(text)) {
      return text;
    }
    const lines = splitLines(text);
    const masked = maskNonCode(text).split('\n');
    const result: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      // Require a real field prefix, with no trailing comment that could
      // swallow the next line, and a real semicolon outside option literals.
      if (trimmed.endsWith('=') && trimmed === masked[i]!.trim() && fieldAssignment(trimmed)?.tail === '') {
        let next = i + 1;
        while (next < lines.length && !lines[next]!.trim()) {
          next++;
        }
        if (/^\s*(?:0[xX][\da-fA-F]+|\d+)\s*(?:\[.*\]\s*)?;/.test(masked[next] ?? '')) {
          // Join only the whitespace between the lines. A semicolon within
          // a string is data, and the whitespace before it may be meaningful.
          result.push(line.trimEnd() + ' ' + lines[next]!.trimStart());
          i = next;
          continue;
        }
      }
      result.push(line);
    }
    return result.join('\n');
  }
}
