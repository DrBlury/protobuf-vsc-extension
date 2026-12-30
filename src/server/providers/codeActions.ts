/**
 * Code Actions Provider for Protocol Buffers
 * Provides quick fixes and refactoring actions
 */

import type { CodeAction, Diagnostic, Range, TextEdit, Position } from 'vscode-languageserver/node';
import { sourceTokens, type SourceToken } from './sourceTokens';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { fieldOptionsAt } from './codeActions/fieldOptions';
import { ImportEdits } from './codeActions/imports';
import { SymbolKind, messageTypesIn, type MessageType, type EnumDefinition } from '../core/ast';
import { editionFields, type EditionField } from '../../shared/editionFields';
import { missingSemicolonEdits } from './semicolons';
import { MigrationProvider } from './migration';
import { CodeActionKind } from 'vscode-languageserver/node';
import type { MessageDefinition } from '../core/ast';
import type { SemanticAnalyzer } from '../core/analyzer';
import { NumberRangeError, type RenumberProvider } from './renumber';
import { logger } from '../utils/logger';
import type { CodeActionContext, CodeActionsSettings } from './codeActions/index';
import { DEFAULT_CODE_ACTIONS_SETTINGS, splitLines } from './codeActions/index';
import { getWordAtRange } from './codeActions/index';

// Re-export types for external consumers
export type { CodeActionContext, CodeActionsSettings } from './codeActions/index';

/** Plain text of a diagnostic message, which newer LSP versions also allow as MarkupContent. */
function messageText(diagnostic: { message: string | { value: string } }): string {
  return typeof diagnostic.message === 'string' ? diagnostic.message : diagnostic.message.value;
}

function numberProposal<T>(prepare: () => T): T | undefined {
  try {
    return prepare();
  } catch (error) {
    if (error instanceof NumberRangeError) {
      return undefined;
    }
    throw error;
  }
}

export class CodeActionsProvider {
  private analyzer: SemanticAnalyzer;
  private renumberProvider: RenumberProvider;
  private settings: CodeActionsSettings = DEFAULT_CODE_ACTIONS_SETTINGS;

  constructor(analyzer: SemanticAnalyzer, renumberProvider: RenumberProvider) {
    this.analyzer = analyzer;
    this.renumberProvider = renumberProvider;
  }

  updateSettings(settings: Partial<CodeActionsSettings>): void {
    this.settings = { ...this.settings, ...settings };
    logger.info(`CodeActionsProvider settings updated: renumberOnFormat=${this.settings.renumberOnFormat}`);
  }

  getCodeActions(uri: string, range: Range, context: CodeActionContext, documentText: string): CodeAction[] {
    const actions: CodeAction[] = [];

    // A request for a parent includes its children, never the reverse. In
    // particular, source.fixAll.eslint must not run protobuf fixes on save.
    const wants = (kind: CodeActionKind): boolean =>
      !context.only || context.only.some(parent => !parent || kind === parent || kind.startsWith(parent + '.'));

    let imports: ImportEdits | undefined;
    const getImports = () => (imports ??= new ImportEdits(documentText));
    let fields: EditionField[] | undefined;
    const getEditionFields = () => (fields ??= editionFields(documentText));
    let semicolons: Map<number, TextEdit> | undefined;
    const getSemicolons = () => (semicolons ??= missingSemicolonEdits(documentText));

    // Generate quick fixes for diagnostics
    if (wants(CodeActionKind.QuickFix)) {
      for (const diagnostic of context.diagnostics) {
        const fixes = this.getQuickFixes(uri, diagnostic, documentText, getSemicolons, getEditionFields, getImports);
        actions.push(...fixes);
      }
    }

    // Source-organize imports: add missing imports in one go so users can hook this to codeActionsOnSave
    if (wants(CodeActionKind.SourceOrganizeImports)) {
      const edits = getImports();
      const missingImports = this.extractMissingImportPaths(context.diagnostics, edits);
      const add = missingImports.length ? edits.add(missingImports) : undefined;
      if (add) {
        actions.push({
          title: 'Add missing imports',
          kind: CodeActionKind.SourceOrganizeImports,
          edit: { changes: { [uri]: [add] } },
        });
      }
      // Removing unused imports is an interactive choice, separate from sorting on save.
      if (!context.only) {
        const changes = new Set<TextEdit>();
        for (const diagnostic of context.diagnostics) {
          const message = messageText(diagnostic);
          if (/unused import/i.test(message)) {
            const remove = edits.remove(message, diagnostic.range.start);
            if (remove) {
              changes.add(remove);
            }
          }
        }
        if (add) {
          changes.add(add);
        }
        if (changes.size) {
          actions.push({
            title: 'Fix imports (add missing, remove unused)',
            kind: CodeActionKind.SourceFixAll,
            edit: { changes: { [uri]: Array.from(changes) } },
          });
        }
      }
      // Add organize imports action (sort and remove duplicates)
      const organizeImports = this.createOrganizeImportsAction(uri, documentText, edits);
      if (organizeImports) {
        actions.push(organizeImports);
      }
    }

    if (wants(CodeActionKind.SourceFixAll)) {
      const editionsFixAction = this.createFixEditionsModifiersAction(uri, getEditionFields());
      if (editionsFixAction) {
        actions.push(editionsFixAction);
      }

      if (this.settings.renumberOnFormat) {
        const renumberAction = numberProposal(() => this.createRenumberDocumentAction(uri, documentText, range));
        if (renumberAction) {
          actions.push(renumberAction);
        }
      }

      // Only provide semicolon fix when formatter is enabled
      if (this.settings.formatterEnabled) {
        const semicolonAction = this.createAddMissingSemicolonsAction(uri, Array.from(getSemicolons().values()));
        if (semicolonAction) {
          actions.push(semicolonAction);
        }
      } else {
        logger.info('Skipping semicolon source action because formatterEnabled=false');
      }
    }

    if (wants(CodeActionKind.RefactorExtract) || wants(CodeActionKind.RefactorRewrite)) {
      for (const action of this.getRefactoringActions(uri, range, documentText)) {
        if (action.kind && wants(action.kind)) {
          actions.push(action);
        }
      }
    }

    // Keep interactive renumber commands out of source actions on save.
    if (wants(CodeActionKind.QuickFix) || wants(CodeActionKind.RefactorRewrite)) {
      const proposals = numberProposal(() => this.renumberProvider.getCodeActions(documentText, uri, range));
      for (const action of proposals ?? []) {
        if (context.only ? action.kind && wants(action.kind) : action.kind === CodeActionKind.QuickFix) {
          actions.push(action);
        }
      }
    }

    if (wants(CodeActionKind.Refactor)) {
      actions.push(...this.getScaffoldingActions(uri, range, documentText));
    }

    return actions;
  }

  private getScaffoldingActions(_uri: string, range: Range, documentText: string): CodeAction[] {
    const actions: CodeAction[] = [];
    const lines = splitLines(documentText);
    const line = lines[range.start.line];

    if (!line) {
      return actions;
    }

    // Oneof Switch Scaffolding
    const oneofMatch = line.match(/^\s*oneof\s+(\w+)\s*\{/);
    if (oneofMatch?.[1]) {
      const oneofName = oneofMatch[1];

      // Find fields inside the oneof
      const fields: string[] = [];
      let braceDepth = 1;
      for (let i = range.start.line + 1; i < lines.length; i++) {
        const l = lines[i]!.trim();
        if (l.includes('{')) {
          braceDepth++;
        }
        if (l.includes('}')) {
          braceDepth--;
        }
        if (braceDepth === 0) {
          break;
        }

        // Very simple field match
        const fieldMatch = l.match(/^(?:[\w.]+\s+)?(\w+)\s*=\s*\d+/);
        if (fieldMatch && fieldMatch[1] && !l.startsWith('//') && !l.startsWith('option')) {
          fields.push(fieldMatch[1]);
        }
      }

      if (fields.length > 0) {
        // TypeScript Snippet
        const tsSnippet =
          `switch (message.${oneofName ?? ''}.case) {\n` +
          fields.map(f => `  case '${f}':\n    // Handle ${f}\n    break;`).join('\n') +
          `\n  default:\n    // Handle default\n}`;

        // Go Snippet
        const goSnippet =
          `switch v := message.Get${this.toPascalCase(oneofName ?? '')}().(type) {\n` +
          fields.map(f => `case *${this.toPascalCase(f)}:\n\t// Handle ${f}`).join('\n') +
          `\ndefault:\n\t// Handle default\n}`;

        actions.push({
          title: 'Copy TypeScript Switch Snippet',
          kind: CodeActionKind.Refactor,
          command: {
            title: 'Copy to Clipboard',
            command: 'protobuf.copyToClipboard',
            arguments: [tsSnippet],
          },
        });

        actions.push({
          title: 'Copy Go Switch Snippet',
          kind: CodeActionKind.Refactor,
          command: {
            title: 'Copy to Clipboard',
            command: 'protobuf.copyToClipboard',
            arguments: [goSnippet],
          },
        });
      }
    }

    return actions;
  }

  private createRenumberDocumentAction(uri: string, documentText: string, range: Range): CodeAction | null {
    // Match the formatter's field-only policy. Complete missing tags without
    // simultaneously normalizing the numbers that were already present.
    const missing = this.renumberProvider.assignMissingNumbers(documentText, uri, range.start);
    const edits = missing?.edits ?? this.renumberProvider.renumberDocument(documentText, uri, false);
    if (edits.length === 0) {
      return null;
    }

    return {
      title: missing ? 'Assign field numbers in message ' + missing.name : 'Assign/normalize field numbers',
      kind: CodeActionKind.SourceFixAll,
      edit: {
        changes: {
          [uri]: edits,
        },
      },
    };
  }

  private createAddMissingSemicolonsAction(uri: string, edits: TextEdit[]): CodeAction | null {
    if (edits.length === 0) {
      return null;
    }

    return {
      title: 'Add missing semicolons to proto fields',
      kind: CodeActionKind.SourceFixAll,
      edit: {
        changes: {
          [uri]: edits,
        },
      },
    };
  }

  /**
   * Create an action to fix all editions-specific issues:
   * - Convert 'optional' to features.field_presence = EXPLICIT
   * - Convert 'required' to features.field_presence = LEGACY_REQUIRED
   */
  private createFixEditionsModifiersAction(uri: string, fields: EditionField[]): CodeAction | null {
    const edits = fields.map(field => field.convert ?? field.remove);
    if (edits.length === 0) {
      return null;
    }

    return {
      title: 'Fix editions modifiers (convert optional/required to features.field_presence)',
      kind: CodeActionKind.SourceFixAll,
      edit: {
        changes: {
          [uri]: edits,
        },
      },
    };
  }

  private getQuickFixes(
    uri: string,
    diagnostic: Diagnostic,
    documentText: string,
    getSemicolons: () => Map<number, TextEdit>,
    getEditionFields: () => EditionField[],
    getImports: () => ImportEdits
  ): CodeAction[] {
    const fixes: CodeAction[] = [];
    const message = messageText(diagnostic).toLowerCase();

    // Fix naming conventions
    if (message.includes('should be pascalcase')) {
      const word = getWordAtRange(documentText, diagnostic.range);
      if (word) {
        const pascalCase = this.toPascalCase(word);
        fixes.push(
          this.createQuickFix(`Convert to PascalCase: ${pascalCase}`, uri, diagnostic.range, pascalCase, diagnostic)
        );
      }
    }

    if (message.includes('missing semicolon')) {
      const edit = getSemicolons().get(diagnostic.range.start.line);
      if (edit) {
        fixes.push({
          title: 'Add semicolon',
          kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic],
          edit: { changes: { [uri]: [edit] } },
        });
      }
    }

    const missingHeader = message.includes('missing syntax or edition declaration');
    const needsEdition = /^edition feature(?:s| '.+')? requires? an edition declaration/.test(message);
    if (missingHeader || needsEdition) {
      const tokens = sourceTokens(documentText).filter(token => token.kind !== 'comment');
      if (!['syntax', 'edition'].includes(tokens[0]?.text ?? '')) {
        const insertPos = { line: 0, character: documentText.startsWith('\uFEFF') ? 1 : 0 };
        const eol = documentText.includes('\r\n') ? '\r\n' : '\n';
        const add = (declaration: string) => {
          fixes.push(
            this.createQuickFix(
              `Insert ${declaration}`,
              uri,
              { start: insertPos, end: insertPos },
              declaration + eol,
              diagnostic
            )
          );
        };
        // A missing header defaults to proto2. A declaration-only fix must
        // not silently require other migration edits to keep the schema valid.
        const file = this.analyzer.getFile(uri);
        const plan =
          file && !file.syntax && !file.edition && !file.syntaxErrors?.length
            ? new MigrationProvider().prepareMigration(file, documentText, uri, this.analyzer)
            : undefined;
        const usesFeatures = tokens.some(
          (token, index) =>
            token.text === 'features' &&
            tokens[index + 1]?.text === '.' &&
            ['option', '[', ','].includes(tokens[index - 1]?.text ?? '')
        );
        if (needsEdition || usesFeatures) {
          add('edition = "2023";');
        } else if (plan?.warning || plan?.blockedReason) {
          add('syntax = "proto2";');
        } else {
          add('syntax = "proto3";');
          if (!tokens.some(token => token.text === 'optional' || token.text === 'required')) {
            add('edition = "2023";');
          }
        }
      }
    }

    const packageMismatch = message.includes('package') && message.includes('does not appear to match directory');
    const oneof = message.includes('oneof') && /(?:cannot use|should not use) modifier/.test(message);
    const required = /'required' (?:is deprecated|fields are deprecated)/.test(message);
    const option = /expects (?:a boolean value|a string value|one of:)/.test(message);
    if (packageMismatch || oneof || required || option) {
      // Neither a diagnostic range nor a physical line necessarily describes a
      // complete statement. Only edit the token(s) belonging to the diagnostic.
      const doc = TextDocument.create(uri, 'proto', 0, documentText);
      const offset = doc.offsetAt(diagnostic.range.start);
      const tokens = sourceTokens(documentText).filter(t => t.kind !== 'comment');
      const index = tokens.findIndex(t => t.start === offset);
      const rangeOf = (token: SourceToken) => ({ start: doc.positionAt(token.start), end: doc.positionAt(token.end) });
      const token = tokens[index];
      if (token && packageMismatch && token.text === 'package') {
        const name = [];
        for (let i = index + 1; i < tokens.length && /^[\w.]+$/.test(tokens[i]!.text); i++) {
          name.push(tokens[i]!);
        }
        const suggested = this.inferPackageFromUri(uri);
        if (suggested && name.length && tokens[index + name.length + 1]?.text === ';') {
          const edits = name.map((part, i) => ({ range: rangeOf(part), newText: i === 0 ? suggested : '' }));
          fixes.push(
            this.createQuickFix(`Set package to '${suggested}'`, uri, diagnostic.range, '', diagnostic, edits)
          );
        }
      }
      if (token && option && token.text === 'option' && tokens[index + 2]?.text === '=') {
        const value = tokens[index + 3];
        const expected = messageText(diagnostic).match(/expects one of: (\w+)/i)?.[1];
        const replacement = expected ?? (message.includes('boolean') ? 'true' : '""');
        if (value && tokens[index + 4]?.text === ';') {
          fixes.push(
            this.createQuickFix(`Set option value to ${replacement}`, uri, rangeOf(value), replacement, diagnostic)
          );
        }
      }
      if (token && (oneof || required)) {
        const label = /^(optional|required|repeated)$/.test(token.text) ? token : tokens[index - 1];
        if (label && /^(optional|required|repeated)$/.test(label.text)) {
          const remove = rangeOf(label);
          remove.end = doc.positionAt(label.end + (/^[ \t]*/.exec(documentText.slice(label.end))?.[0].length ?? 0));
          if (oneof) {
            fixes.push(this.createQuickFix('Remove modifier from oneof field', uri, remove, '', diagnostic));
          } else if (label.text === 'required') {
            fixes.push(
              this.createQuickFix("Replace 'required' with 'optional'", uri, rangeOf(label), 'optional', diagnostic)
            );
            if (message.includes('proto3')) {
              fixes.push(this.createQuickFix("Remove 'required' modifier (proto3 style)", uri, remove, '', diagnostic));
            }
          }
        }
      }
    }

    if (message.includes('rpc') && message.includes('missing request type')) {
      const edit = this.fillRpcType(uri, diagnostic.range, documentText, getImports(), 'request');
      if (edit) {
        fixes.push(edit);
      }
    }

    if (message.includes('rpc') && message.includes('missing response type')) {
      const edit = this.fillRpcType(uri, diagnostic.range, documentText, getImports(), 'response');
      if (edit) {
        fixes.push(edit);
      }
    }

    // Handle unresolved imports - use original message for regex extraction
    const unresolved = message.includes('cannot be resolved') && message.includes('import');
    if (unresolved) {
      // Extract the import path from the original diagnostic message (not lowercased)
      const importMatch = messageText(diagnostic).match(/Import '([^']+)' cannot be resolved/i);
      const importPath = importMatch?.[1] ?? '';

      // Check if this looks like a buf registry dependency import
      const isBufDependency = this.isBufRegistryImport(importPath);
      const suggestedModule = isBufDependency ? this.suggestBufModule(importPath) : null;

      if (isBufDependency) {
        // Add suggestion to add dependency to buf.yaml
        if (suggestedModule) {
          fixes.push({
            title: `Add '${suggestedModule}' to buf.yaml dependencies`,
            kind: CodeActionKind.QuickFix,
            isPreferred: true,
            diagnostics: [diagnostic],
            command: {
              title: 'Add Buf Dependency',
              command: 'protobuf.addBufDependencyQuick',
              arguments: [suggestedModule, importPath],
            },
          });
        }

        // Add a suggestion to run buf export
        fixes.push({
          title: `Run 'buf export' to download dependencies (${importPath})`,
          kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic],
          command: {
            title: 'Export Buf Dependencies',
            command: 'protobuf.exportBufDependencies',
          },
        });
      }
    }

    if (unresolved || message.includes('unused import')) {
      const remove = getImports().remove(messageText(diagnostic), diagnostic.range.start);
      if (remove) {
        fixes.push({
          title: unresolved ? 'Remove unresolved import' : 'Remove unused import',
          kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic],
          edit: { changes: { [uri]: [remove] } },
        });
      }
    }

    // Handle unqualified type references
    if (message.includes('must be fully qualified')) {
      // Extract the fully qualified name from the message
      const fqnMatch = messageText(diagnostic).match(/must be fully qualified as '([^']+)'/);
      const fullyQualifiedName = fqnMatch?.[1];

      if (fullyQualifiedName) {
        // Check if this also requires an import (new case for types found in workspace but not imported)
        const requiresImport = message.includes('and requires import');
        const diagnosticData = diagnostic.data as
          { typeName?: string; fullName?: string; symbolUri?: string } | undefined;

        const importPath =
          requiresImport && diagnosticData?.symbolUri
            ? this.analyzer.getImportPathForFile(uri, diagnosticData.symbolUri)
            : undefined;
        const qualify = { range: diagnostic.range, newText: fullyQualifiedName };
        const add = importPath && !getImports().has(importPath) ? getImports().add([importPath]) : undefined;
        if (add) {
          fixes.push({
            title: `Use '${fullyQualifiedName}' and add import`,
            kind: CodeActionKind.QuickFix,
            isPreferred: true,
            diagnostics: [diagnostic],
            edit: { changes: { [uri]: [qualify, add] } },
          });
        }
        fixes.push({
          title: `Use fully qualified name: ${fullyQualifiedName}`,
          kind: CodeActionKind.QuickFix,
          isPreferred: !add,
          diagnostics: [diagnostic],
          edit: { changes: { [uri]: [qualify] } },
        });
        if (add) {
          fixes.push({
            title: `Add import "${importPath}"`,
            kind: CodeActionKind.QuickFix,
            diagnostics: [diagnostic],
            edit: { changes: { [uri]: [add] } },
          });
        }
      }
    }

    // Handle resolved BSR imports that aren't in buf.yaml dependencies
    if (message.includes('is not in buf.yaml dependencies')) {
      // Extract the suggested module from the diagnostic message
      const moduleMatch = messageText(diagnostic).match(/'([^']+)' is not in buf\.yaml dependencies/);
      const suggestedModule = moduleMatch?.[1] ?? null;

      // Extract import path from message
      const importMatch = messageText(diagnostic).match(/Import '([^']+)' resolves/);
      const importPath = importMatch?.[1] ?? '';

      if (suggestedModule) {
        fixes.push({
          title: `Add '${suggestedModule}' to buf.yaml dependencies`,
          kind: CodeActionKind.QuickFix,
          isPreferred: true,
          diagnostics: [diagnostic],
          command: {
            title: 'Add Buf Dependency',
            command: 'protobuf.addBufDependencyQuick',
            arguments: [suggestedModule, importPath],
          },
        });
      }
    }

    if (/screaming_snake_case/i.test(message)) {
      const word = getWordAtRange(documentText, diagnostic.range);
      if (word) {
        const screamingSnakeCase = this.toScreamingSnakeCase(word);
        fixes.push(
          this.createQuickFix(
            `Convert to SCREAMING_SNAKE_CASE: ${screamingSnakeCase}`,
            uri,
            diagnostic.range,
            screamingSnakeCase,
            diagnostic
          )
        );
      }
    }

    if (/\bsnake_case/i.test(message)) {
      const word = getWordAtRange(documentText, diagnostic.range);
      // Avoid offering lowercase snake_case for identifiers that are already screaming snake case (enum values)
      if (word && !/^[A-Z][A-Z0-9_]*$/.test(word)) {
        const snakeCase = this.toSnakeCase(word);
        fixes.push(
          this.createQuickFix(`Convert to snake_case: ${snakeCase}`, uri, diagnostic.range, snakeCase, diagnostic)
        );
      }
    }

    // Fix unknown type - suggest import
    if (message.includes('unknown type')) {
      const typeMatch = messageText(diagnostic).match(/unknown type '\.?([^']+)'/i);
      if (typeMatch?.[1]) {
        const typeName = typeMatch[1];
        const importActions = this.suggestImportsForType(uri, typeName, getImports());
        fixes.push(...importActions);
      }
    }

    // Missing import (detected by diagnostics provider)
    if (message.includes('not imported')) {
      const imports = getImports();
      const [importPath] = this.extractMissingImportPaths([diagnostic], imports);
      if (importPath) {
        fixes.push({
          title: `Add import "${importPath}"`,
          kind: CodeActionKind.QuickFix,
          isPreferred: true,
          diagnostics: [diagnostic],
          edit: { changes: { [uri]: [imports.add([importPath])] } },
        });
      }
    }

    // Incorrect import path for resolved type
    if (message.includes('should be imported via')) {
      const match = messageText(diagnostic).match(/via "([^"]+)" .*"([^"]+)"/i);
      const expected = match?.[1];
      const found = match?.[2];

      const edits = expected && found ? getImports().replace(found, expected) : [];
      if (edits.length) {
        fixes.push({
          title: `Replace import "${found}" with "${expected}"`,
          kind: CodeActionKind.QuickFix,
          isPreferred: true,
          diagnostics: [diagnostic],
          edit: { changes: { [uri]: edits } },
        });
      }
    }

    if (/first enum value (?:must|should) be 0/.test(message)) {
      const edit = this.getAddEnumZeroValueEdit(uri, documentText, diagnostic.range);
      if (edit) {
        fixes.push(
          this.createQuickFix('Add UNKNOWN = 0 as first enum value', uri, edit.range, edit.newText, diagnostic)
        );
      }
    }

    const duplicate = this.settings.renumberOnFormat && message.includes('duplicate field number');
    const reserved =
      message.includes('field number') && (message.includes('is reserved') || message.includes('is in reserved range'));
    if (duplicate || reserved) {
      const replacement = numberProposal(() =>
        this.renumberProvider.repairFieldNumber(documentText, uri, diagnostic.range.start)
      );
      if (replacement) {
        fixes.push(
          this.createQuickFix(
            'Change field number to ' + replacement.newText,
            uri,
            replacement.range,
            replacement.newText,
            diagnostic
          )
        );
      }
    }

    const label = message.match(/'(optional|required)' label is not allowed in editions/)?.[1];
    if (label) {
      // The parser may highlight the type rather than the label.
      const position = diagnostic.range.start;
      const field = getEditionFields().find(candidate => {
        const { start, end } = candidate.remove.range;
        return (
          candidate.label === label &&
          (position.line > start.line || (position.line === start.line && position.character >= start.character)) &&
          (position.line < end.line || (position.line === end.line && position.character < end.character))
        );
      });
      if (field) {
        if (field.convert) {
          fixes.push(
            this.createQuickFix(
              `Convert '${label}' to 'features.field_presence = ${field.presence}'`,
              uri,
              field.convert.range,
              field.convert.newText,
              diagnostic
            )
          );
        }
        fixes.push({
          title:
            label === 'optional' ? "Remove 'optional' modifier (uses edition default)" : "Remove 'required' modifier",
          kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic],
          edit: { changes: { [uri]: [field.remove] } },
        });
      }
    }

    return fixes;
  }

  private getRefactoringActions(uri: string, range: Range, documentText: string): CodeAction[] {
    const actions: CodeAction[] = [];
    const lines = splitLines(documentText);
    const line = lines[range.start.line];

    if (!line) {
      return actions;
    }

    const file = this.analyzer.getFile(uri);
    // Extract message refactoring
    const messageMatch = line.match(/^\s*(message)\s+(\w+)/);
    if (messageMatch) {
      actions.push({
        title: 'Extract nested types to top level',
        kind: CodeActionKind.RefactorExtract,
        disabled: { reason: 'Not yet implemented' },
      });

      if (file?.syntax?.version === 'proto2' && !file.syntaxErrors?.length && messageMatch[2]) {
        const edit = this.createProto3ConversionEdit(uri, documentText, messageMatch[2], range.start.line);
        if (edit) {
          actions.push({
            title: 'Convert message to proto3 style',
            kind: CodeActionKind.RefactorRewrite,
            edit,
          });
        }
      }
    }

    if (file && !file.syntaxErrors?.length) {
      const fieldOptions = fieldOptionsAt(file, documentText, range.start);
      for (const [name, edit] of Object.entries(fieldOptions ?? {})) {
        if (edit) {
          actions.push({
            title: `Add ${name} option`,
            kind: CodeActionKind.RefactorRewrite,
            edit: { changes: { [uri]: [edit] } },
          });
        }
      }
    }

    // Sort fields by number
    if (this.isInsideMessage(documentText, range.start.line)) {
      actions.push({
        title: 'Sort fields by number',
        kind: CodeActionKind.SourceOrganizeImports,
        disabled: { reason: 'Use the Format Document command instead' },
      });
    }

    return actions;
  }

  private suggestImportsForType(uri: string, typeName: string, imports: ImportEdits): CodeAction[] {
    const paths = new Set<string>();
    for (const symbol of this.analyzer.getAllSymbols()) {
      if (
        symbol.location.uri !== uri &&
        (symbol.kind === SymbolKind.Message || symbol.kind === SymbolKind.Enum) &&
        (symbol.name === typeName || symbol.fullName === typeName || symbol.fullName.endsWith(`.${typeName}`))
      ) {
        paths.add(this.analyzer.getImportPathForFile(uri, symbol.location.uri));
      }
    }

    // Also suggest Google well-known types if applicable
    const googleTypes: { [key: string]: string } = {
      Any: 'google/protobuf/any.proto',
      Api: 'google/protobuf/api.proto',
      Method: 'google/protobuf/api.proto',
      Mixin: 'google/protobuf/api.proto',
      SourceContext: 'google/protobuf/source_context.proto',
      Type: 'google/protobuf/type.proto',
      Field: 'google/protobuf/type.proto',
      Enum: 'google/protobuf/type.proto',
      EnumValue: 'google/protobuf/type.proto',
      Option: 'google/protobuf/type.proto',
      Syntax: 'google/protobuf/type.proto',
      Duration: 'google/protobuf/duration.proto',
      Empty: 'google/protobuf/empty.proto',
      FieldMask: 'google/protobuf/field_mask.proto',
      Struct: 'google/protobuf/struct.proto',
      Timestamp: 'google/protobuf/timestamp.proto',
      Value: 'google/protobuf/struct.proto',
      ListValue: 'google/protobuf/struct.proto',
      BoolValue: 'google/protobuf/wrappers.proto',
      BytesValue: 'google/protobuf/wrappers.proto',
      DoubleValue: 'google/protobuf/wrappers.proto',
      FloatValue: 'google/protobuf/wrappers.proto',
      Int32Value: 'google/protobuf/wrappers.proto',
      Int64Value: 'google/protobuf/wrappers.proto',
      StringValue: 'google/protobuf/wrappers.proto',
      UInt32Value: 'google/protobuf/wrappers.proto',
      UInt64Value: 'google/protobuf/wrappers.proto',
      // Additional google well-known-ish stubs
      Status: 'google/rpc/status.proto',
      Code: 'google/rpc/code.proto',
      RetryInfo: 'google/rpc/error_details.proto',
      Date: 'google/type/date.proto',
      TimeOfDay: 'google/type/timeofday.proto',
      DateTime: 'google/type/datetime.proto',
      LatLng: 'google/type/latlng.proto',
      Money: 'google/type/money.proto',
      Color: 'google/type/color.proto',
      PostalAddress: 'google/type/postal_address.proto',
      PhoneNumber: 'google/type/phone_number.proto',
      LocalizedText: 'google/type/localized_text.proto',
      Expr: 'google/type/expr.proto',
      Operation: 'google/longrunning/operations.proto',
      HttpRequest: 'google/logging/type/http_request.proto',
      LogSeverity: 'google/logging/type/log_severity.proto',
      AuditLog: 'google/cloud/audit/audit_log.proto',
    };

    // Check both with and without google.protobuf prefix
    const simpleTypeName = typeName.replace(/^google\.protobuf\./, '');

    const googlePath = Object.hasOwn(googleTypes, simpleTypeName) ? googleTypes[simpleTypeName] : undefined;
    if (googlePath) {
      paths.add(googlePath);
    }
    return Array.from(paths)
      .filter(path => !imports.has(path))
      .map(path => ({
        title: `Add import "${path}"`,
        kind: CodeActionKind.QuickFix,
        isPreferred: path === googlePath,
        edit: { changes: { [uri]: [imports.add([path])] } },
      }));
  }

  private inferPackageFromUri(uri: string): string | null {
    try {
      const fsPath = decodeURI(uri.replace('file://', ''));
      const segments = fsPath.split(/[\\/]+/);
      if (segments.length < 2) {
        return null;
      }
      const dir = segments[segments.length - 2];
      if (!dir) {
        return null;
      }
      return dir.replace(/[^a-zA-Z0-9_]/g, '_').replace(/^(?=\d)/, '_');
    } catch {
      return null;
    }
  }

  private fillRpcType(
    uri: string,
    range: Range,
    documentText: string,
    imports: ImportEdits,
    which: 'request' | 'response'
  ): CodeAction | null {
    const lines = splitLines(documentText);
    const lineIndex = range.start.line;
    const line = lines[lineIndex] || '';
    const pattern = which === 'request' ? /rpc\s+\w+\s*\(\s*\)/ : /returns\s*\(\s*\)/;
    const match = pattern.exec(line);
    if (!match) {
      return null;
    }
    const position = { line: lineIndex, character: match.index + match[0].indexOf('(') + 1 };
    const edits: TextEdit[] = [{ range: { start: position, end: position }, newText: 'google.protobuf.Empty' }];
    const path = 'google/protobuf/empty.proto';
    if (!imports.has(path)) {
      edits.push(imports.add([path]));
    }
    return {
      title:
        which === 'request' ? 'Fill request with google.protobuf.Empty' : 'Fill response with google.protobuf.Empty',
      kind: CodeActionKind.QuickFix,
      diagnostics: [],
      edit: { changes: { [uri]: edits } },
    };
  }

  private extractMissingImportPaths(diagnostics: Diagnostic[], existing: ImportEdits): string[] {
    const imports = new Set<string>();
    for (const diagnostic of diagnostics) {
      if (!messageText(diagnostic).toLowerCase().includes('not imported')) {
        continue;
      }
      const match = messageText(diagnostic).match(/import "([^"]+)"/i);
      const dataImportPath =
        typeof diagnostic.data === 'object' &&
        diagnostic.data !== null &&
        'importPath' in diagnostic.data &&
        typeof diagnostic.data.importPath === 'string'
          ? diagnostic.data.importPath
          : undefined;
      const path = dataImportPath ?? match?.[1];
      if (path && !existing.has(path)) {
        imports.add(path);
      }
    }
    return Array.from(imports);
  }

  private createQuickFix(
    title: string,
    uri: string,
    range: Range,
    newText: string,
    diagnostic: Diagnostic,
    customEdit?: TextEdit[]
  ): CodeAction {
    return {
      title,
      kind: CodeActionKind.QuickFix,
      diagnostics: [diagnostic],
      isPreferred: true,
      edit: {
        changes: {
          [uri]: customEdit || [
            {
              range,
              newText,
            },
          ],
        },
      },
    };
  }

  private getAddEnumZeroValueEdit(uri: string, documentText: string, range: Range): TextEdit | undefined {
    const file = this.analyzer.getFile(uri);
    if (!file) {
      return undefined;
    }
    const scopes = [file.enums];
    const visit = (message: MessageType) => {
      scopes.push(message.nestedEnums);
      messageTypesIn(message).forEach(visit);
    };
    messageTypesIn(file).forEach(visit);
    const matches = (item: EnumDefinition) => {
      const start = item.values[0]?.range.start;
      return start?.line === range.start.line && start.character === range.start.character;
    };
    const siblings = scopes.find(enums => enums.some(matches));
    const target = siblings?.find(matches);
    if (!target || !siblings) {
      return undefined;
    }
    const name = target.name.toUpperCase() + '_UNKNOWN';
    // Enum value names share the enclosing message or package scope.
    if (
      target.values.some(value => value.number === 0) ||
      siblings.some(item => item.name === name || item.values.some(value => value.name === name)) ||
      target.reserved.some(
        reserved =>
          reserved.names.includes(name) || reserved.ranges.some(r => r.start <= 0 && (r.end === 'max' || r.end >= 0))
      )
    ) {
      return undefined;
    }
    const doc = TextDocument.create(uri, 'proto', 0, documentText);
    const declaration = doc.getText(target.range);
    const brace = sourceTokens(declaration).find(token => token.text === '{');
    if (!brace) {
      return undefined;
    }
    const start = doc.positionAt(doc.offsetAt(target.range.start) + brace.end);
    const indent = ' '.repeat(target.range.start.character + 2);
    const newline = documentText.includes('\r\n') ? '\r\n' : '\n';
    return { range: { start, end: start }, newText: `${newline}${indent}${name} = 0;` };
  }

  private isInsideMessage(documentText: string, lineNumber: number): boolean {
    const lines = splitLines(documentText);
    let braceCount = 0;

    for (let i = 0; i < lineNumber; i++) {
      const line = lines[i]!;
      for (const char of line) {
        if (char === '{') {
          braceCount++;
        }
        if (char === '}') {
          braceCount--;
        }
      }
    }

    return braceCount > 0;
  }

  private toPascalCase(str: string): string {
    return str.replace(/[_-](.)/g, (_, c) => c.toUpperCase()).replace(/^(.)/, (_, c) => c.toUpperCase());
  }

  private toSnakeCase(str: string): string {
    return str
      .replace(/([A-Z])/g, '_$1')
      .toLowerCase()
      .replace(/^_/, '');
  }

  private toScreamingSnakeCase(str: string): string {
    return this.toSnakeCase(str).toUpperCase();
  }

  private createProto3ConversionEdit(
    uri: string,
    documentText: string,
    messageName: string,
    declarationLine?: number
  ): { changes: { [uri: string]: TextEdit[] } } | undefined {
    const file = this.analyzer.getFile(uri);
    const findMessage = (messages: MessageDefinition[]): MessageDefinition | undefined => {
      for (const message of messages) {
        if (
          message.name === messageName &&
          (declarationLine === undefined || message.nameRange.start.line === declarationLine)
        ) {
          return message;
        }
        const nested = findMessage(message.nestedMessages);
        if (nested) {
          return nested;
        }
      }
      return undefined;
    };
    const message = findMessage(file?.messages || []);
    if (!message) {
      return undefined;
    }
    const edits = new MigrationProvider().convertFieldsToProto3([message], documentText);
    return edits.length ? { changes: { [uri]: edits } } : undefined;
  }

  /**
   * Categorize an import path into one of three groups:
   * - 'google': Google well-known protos (google/protobuf/*)
   * - 'thirdParty': Third-party libraries (buf/, validate/, grpc/, envoy/, etc.)
   * - 'local': Local project imports
   */
  private categorizeImport(importPath: string): 'google' | 'thirdParty' | 'local' {
    // Google well-known protos
    if (importPath.startsWith('google/protobuf/')) {
      return 'google';
    }

    // Third-party libraries patterns
    const thirdPartyPatterns = [
      /^google\/api\//, // googleapis
      /^google\/type\//, // googleapis
      /^google\/rpc\//, // googleapis
      /^google\/cloud\//, // googleapis
      /^google\/logging\//, // googleapis
      /^google\/longrunning\//, // googleapis
      /^buf\//, // buf.build modules
      /^grpc\//, // grpc modules
      /^envoy\//, // envoy proxy
      /^validate\//, // protoc-gen-validate (PGV)
      /^xds\//, // xDS API
      /^opencensus\//, // OpenCensus
      /^opentelemetry\//, // OpenTelemetry
      /^cosmos\//, // Cosmos SDK
      /^tendermint\//, // Tendermint
      /^connectrpc\//, // Connect RPC
      /^third_party\//, // Common third-party folder
    ];

    if (thirdPartyPatterns.some(pattern => pattern.test(importPath))) {
      return 'thirdParty';
    }

    // Everything else is local
    return 'local';
  }

  /**
   * Organize imports: sort them, remove duplicates, and optionally group by category
   */
  private createOrganizeImportsAction(uri: string, documentText: string, imports: ImportEdits): CodeAction | null {
    // Check if organize imports is enabled
    if (this.settings.organizeImports?.enabled === false) {
      return null;
    }

    const importLines = imports.firstBlock;
    if (!importLines.length) {
      return null;
    }

    // Remove duplicates
    const uniqueImports = new Map<string, { text: string; modifier?: string; path: string }>();
    for (const imp of importLines) {
      if (imp.path) {
        const key = `${imp.modifier || ''}:${imp.path}`;
        if (!uniqueImports.has(key)) {
          uniqueImports.set(key, { text: imp.text, modifier: imp.modifier, path: imp.path });
        } else {
          const comments = sourceTokens(imp.text)
            .filter(token => token.kind === 'comment')
            .map(token => token.text);
          if (comments.length) {
            uniqueImports.get(key)!.text += '\n' + comments.join('\n');
          }
        }
      }
    }

    const groupByCategory = this.settings.organizeImports?.groupByCategory ?? true;

    // Sort imports by modifier (public first, then weak, then regular), then by category, then alphabetically
    const sortedImports = Array.from(uniqueImports.values()).sort((a, b) => {
      // First sort by modifier
      if (a.modifier === 'public' && b.modifier !== 'public') {
        return -1;
      }
      if (a.modifier !== 'public' && b.modifier === 'public') {
        return 1;
      }
      if (a.modifier === 'weak' && b.modifier !== 'weak') {
        return -1;
      }
      if (a.modifier !== 'weak' && b.modifier === 'weak') {
        return 1;
      }

      // Then sort by category if grouping is enabled
      if (groupByCategory) {
        const aCat = this.categorizeImport(a.path);
        const bCat = this.categorizeImport(b.path);
        const categoryOrder = { google: 0, thirdParty: 1, local: 2 };
        if (categoryOrder[aCat] !== categoryOrder[bCat]) {
          return categoryOrder[aCat] - categoryOrder[bCat];
        }
      }

      // Finally sort alphabetically
      return a.path.localeCompare(b.path);
    });

    // Format the output with blank lines between groups if grouping is enabled
    let formattedImports: string;
    if (groupByCategory && sortedImports.length > 1) {
      const groups: string[][] = [[], [], []]; // google, thirdParty, local
      const categoryIndex = { google: 0, thirdParty: 1, local: 2 };

      for (const imp of sortedImports) {
        const cat = this.categorizeImport(imp.path);
        groups[categoryIndex[cat]]!.push(imp.text.trim());
      }

      // Join groups with blank lines between non-empty groups
      formattedImports = groups
        .filter(g => g.length > 0)
        .map(g => g.join('\n'))
        .join('\n\n');
    } else {
      formattedImports = sortedImports.map(i => i.text.trim()).join('\n');
    }

    const first = importLines[0]!;
    const last = importLines[importLines.length - 1]!;
    const originalSection = documentText.slice(first.start, last.end);
    // A moved // comment must not absorb a declaration following the old last import.
    if (
      /^[^\r\n]*\S/.test(documentText.slice(last.end)) &&
      sourceTokens(formattedImports).at(-1)?.text.startsWith('//')
    ) {
      formattedImports += '\n';
    }
    if (documentText.includes('\r\n')) {
      formattedImports = formattedImports.replace(/\r?\n/g, '\r\n');
    }
    if (originalSection === formattedImports) {
      return null;
    }
    const positionAt = (offset: number): Position => {
      const prefix = documentText.slice(0, offset).split('\n');
      return { line: prefix.length - 1, character: prefix[prefix.length - 1]!.length };
    };
    // One replacement avoids overlapping delete/insert edits and preserves inline neighbors.
    const edits: TextEdit[] = [
      {
        range: { start: positionAt(first.start), end: positionAt(last.end) },
        newText: formattedImports,
      },
    ];

    return {
      title: 'Organize imports (sort, dedupe, and group)',
      kind: CodeActionKind.SourceOrganizeImports,
      edit: {
        changes: {
          [uri]: edits,
        },
      },
    };
  }

  /**
   * Check if an import path looks like it comes from the Buf Schema Registry
   * Common patterns:
   * - buf/validate/validate.proto (protovalidate)
   * - buf/... (any buf.build module)
   * - google/api/... (googleapis)
   * - google/type/... (googleapis)
   * - google/rpc/... (googleapis)
   * - grpc/... (grpc modules)
   * - envoy/... (envoy proxy)
   * - validate/validate.proto (protoc-gen-validate)
   */
  private isBufRegistryImport(importPath: string): boolean {
    // Common Buf Schema Registry module patterns
    const bufRegistryPatterns = [
      /^buf\//, // buf.build/bufbuild/* modules
      /^google\/api\//, // googleapis - google/api
      /^google\/type\//, // googleapis - google/type
      /^google\/rpc\//, // googleapis - google/rpc
      /^google\/cloud\//, // googleapis - google/cloud
      /^google\/logging\//, // googleapis - google/logging
      /^grpc\//, // grpc modules
      /^envoy\//, // envoy proxy
      /^validate\/validate\.proto$/, // protoc-gen-validate (PGV)
      /^xds\//, // xDS API
      /^opencensus\//, // OpenCensus
      /^opentelemetry\//, // OpenTelemetry
      /^cosmos\//, // Cosmos SDK
      /^tendermint\//, // Tendermint
    ];

    return bufRegistryPatterns.some(pattern => pattern.test(importPath));
  }

  /**
   * Suggest a Buf Schema Registry module for an import path
   */
  private suggestBufModule(importPath: string): string | null {
    // Map of import path patterns to BSR modules
    const moduleMap: { pattern: RegExp; module: string }[] = [
      // Google APIs
      { pattern: /^google\/api\//, module: 'buf.build/googleapis/googleapis' },
      { pattern: /^google\/type\//, module: 'buf.build/googleapis/googleapis' },
      { pattern: /^google\/rpc\//, module: 'buf.build/googleapis/googleapis' },
      { pattern: /^google\/cloud\//, module: 'buf.build/googleapis/googleapis' },
      { pattern: /^google\/logging\//, module: 'buf.build/googleapis/googleapis' },

      // Buf Validate (protovalidate)
      { pattern: /^buf\/validate\//, module: 'buf.build/bufbuild/protovalidate' },

      // Legacy protoc-gen-validate
      { pattern: /^validate\/validate\.proto$/, module: 'buf.build/envoyproxy/protoc-gen-validate' },

      // gRPC
      { pattern: /^grpc\//, module: 'buf.build/grpc/grpc' },

      // Envoy
      { pattern: /^envoy\//, module: 'buf.build/envoyproxy/envoy' },

      // xDS
      { pattern: /^xds\//, module: 'buf.build/cncf/xds' },

      // OpenTelemetry
      { pattern: /^opentelemetry\//, module: 'buf.build/opentelemetry/opentelemetry' },

      // Cosmos SDK
      { pattern: /^cosmos\//, module: 'buf.build/cosmos/cosmos-sdk' },
      { pattern: /^tendermint\//, module: 'buf.build/cosmos/cosmos-sdk' },

      // Connect RPC
      { pattern: /^connectrpc\//, module: 'buf.build/connectrpc/connect' },
    ];

    for (const { pattern, module } of moduleMap) {
      if (pattern.test(importPath)) {
        return module;
      }
    }

    return null;
  }
}
