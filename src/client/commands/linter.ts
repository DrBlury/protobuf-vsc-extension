/**
 * Linter command handlers
 */

import * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import { REQUEST_METHODS, VALIDATION_MESSAGES, SUCCESS_MESSAGES, ERROR_MESSAGES } from '../../server/utils/constants';

/**
 * Response from external linter requests
 */
interface LinterResult {
  success: boolean;
  diagnostics?: unknown[];
  issueCount?: number;
  error?: string;
  errorInfo?: {
    message: string;
    details?: string;
    suggestion?: string;
    settingKey?: string;
  };
}

interface LintRulesResult {
  rules: string[];
}

interface LinterAvailabilityResult {
  available: boolean;
  linter: string;
}

interface LintSession {
  collection: vscode.DiagnosticCollection;
  output(): vscode.OutputChannel;
  begin(document: vscode.TextDocument): () => boolean;
}

/**
 * Registers all linter-related commands
 * @param context - The VS Code extension context
 * @param client - The language client instance
 * @returns Array of disposables for registered commands
 */
export function registerLinterCommands(context: vscode.ExtensionContext, client: LanguageClient): vscode.Disposable[] {
  const latest = new WeakMap<vscode.TextDocument, symbol>();
  let output: vscode.OutputChannel | undefined;
  const session: LintSession = {
    collection: vscode.languages.createDiagnosticCollection('protobuf-linter'),
    output() {
      if (!output) {
        output = vscode.window.createOutputChannel('Protobuf Linter');
        context.subscriptions.push(output);
      }
      return output;
    },
    // Both commands lint the file on disk. A later run or an edit invalidates its locations.
    begin(document) {
      const request = Symbol();
      const version = document.version;
      latest.set(document, request);
      return () => latest.get(document) === request && !document.isClosed && document.version === version;
    },
  };
  return [
    session.collection,
    registerRunExternalLinterOnSave(client, session),
    registerRunExternalLinterCommand(client, session),
    registerShowAvailableLintRulesCommand(context, client),
  ];
}

/**
 * Show error message with optional action buttons
 */
async function showLinterError(
  session: LintSession,
  message: string,
  errorInfo?: LinterResult['errorInfo']
): Promise<void> {
  const actions: string[] = [];

  if (errorInfo?.settingKey) {
    actions.push('Open Settings');
  }
  actions.push('Show Output');

  const fullMessage = errorInfo?.suggestion ? `${message}\n\n💡 ${errorInfo.suggestion}` : message;
  session.output().appendLine(fullMessage);

  const selection = await vscode.window.showErrorMessage(fullMessage, ...actions);

  if (selection === 'Open Settings' && errorInfo?.settingKey) {
    vscode.commands.executeCommand('workbench.action.openSettings', errorInfo.settingKey);
  } else if (selection === 'Show Output') {
    session.output().show(true);
  }
}

function mapSeverity(severity?: number): vscode.DiagnosticSeverity {
  // The server sends LSP severities (1–4). VS Code's enum starts at zero.
  switch (severity) {
    case 1:
      return vscode.DiagnosticSeverity.Error;
    case 3:
      return vscode.DiagnosticSeverity.Information;
    case 4:
      return vscode.DiagnosticSeverity.Hint;
    case 2:
    default:
      return vscode.DiagnosticSeverity.Warning;
  }
}

function convertDiagnostics(diagnostics: unknown[] | undefined): vscode.Diagnostic[] {
  if (!Array.isArray(diagnostics)) {
    return [];
  }

  return diagnostics
    .map(diag => {
      const range = (diag as { range?: unknown }).range as {
        start?: { line?: number; character?: number };
        end?: { line?: number; character?: number };
      };

      if (!range?.start || !range?.end) {
        return null;
      }

      const start = new vscode.Position(range.start.line ?? 0, range.start.character ?? 0);
      const end = new vscode.Position(range.end.line ?? start.line, range.end.character ?? start.character);
      const diagnostic = new vscode.Diagnostic(
        new vscode.Range(start, end),
        (diag as { message?: string }).message || '',
        mapSeverity((diag as { severity?: number }).severity)
      );

      diagnostic.source = (diag as { source?: string }).source || 'external-linter';
      diagnostic.code = (diag as { code?: string | number }).code;

      return diagnostic;
    })
    .filter((d): d is vscode.Diagnostic => d !== null);
}

function logLintDiagnostics(
  channel: vscode.OutputChannel,
  fileUri: vscode.Uri,
  diagnostics: vscode.Diagnostic[]
): void {
  const timestamp = new Date().toISOString();

  channel.appendLine(`\n[${timestamp}] Lint results for ${fileUri.fsPath}`);

  if (diagnostics.length === 0) {
    channel.appendLine('No issues found.');
    return;
  }

  diagnostics.forEach((diag, index) => {
    const location = `${diag.range.start.line + 1}:${diag.range.start.character + 1}`;
    const severityLabel = vscode.DiagnosticSeverity[diag.severity] ?? 'Warning';
    const codeLabel = diag.code ? ` [${diag.code}]` : '';
    channel.appendLine(`${index + 1}. (${severityLabel}) ${location}${codeLabel} - ${diag.message}`);
  });
}

async function revealFirstDiagnostic(fileUri: vscode.Uri, diagnostic: vscode.Diagnostic): Promise<void> {
  const document = await vscode.workspace.openTextDocument(fileUri);
  const editor = await vscode.window.showTextDocument(document, { selection: diagnostic.range });
  editor.revealRange(diagnostic.range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

function registerRunExternalLinterOnSave(client: LanguageClient, session: LintSession): vscode.Disposable {
  return vscode.workspace.onDidSaveTextDocument(async document => {
    if (document.languageId !== 'proto') {
      return;
    }

    const current = session.begin(document);
    const config = vscode.workspace.getConfiguration('protobuf.externalLinter', document.uri);
    if (!config.get<boolean>('enabled', false) || !config.get<boolean>('runOnSave', true)) {
      session.collection.delete(document.uri);
      return;
    }

    try {
      const result = (await client.sendRequest<LinterResult>(REQUEST_METHODS.RUN_EXTERNAL_LINTER, {
        uri: document.uri.toString(),
      })) as LinterResult;

      if (!current()) {
        return;
      }
      if (!result.success) {
        session
          .output()
          .appendLine(
            `External linter failed for ${document.uri.fsPath}: ${result.errorInfo?.message || result.error || ERROR_MESSAGES.UNKNOWN_ERROR}`
          );
        return;
      }

      const diagnostics = convertDiagnostics(result.diagnostics);
      if (diagnostics.length === 0) {
        session.collection.delete(document.uri);
      } else {
        session.collection.set(document.uri, diagnostics);
        logLintDiagnostics(session.output(), document.uri, diagnostics);
      }
    } catch (error) {
      if (!current()) {
        return;
      }
      session
        .output()
        .appendLine(
          `External linter failed for ${document.uri.fsPath}: ${error instanceof Error ? error.message : String(error)}`
        );
    }
  });
}

/**
 * Registers the run external linter command
 * Runs buf, protolint, or api-linter on the current proto file
 * @param client - The language client instance
 * @param session - Shared results and request state for manual and automatic linting
 * @returns A disposable for the registered command
 */
function registerRunExternalLinterCommand(client: LanguageClient, session: LintSession): vscode.Disposable {
  return vscode.commands.registerCommand('protobuf.runExternalLinter', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'proto') {
      vscode.window.showWarningMessage(VALIDATION_MESSAGES.NO_PROTO_FILE);
      return;
    }
    if (editor.document.isDirty || editor.document.isUntitled) {
      vscode.window.showWarningMessage('Save this file before running the external linter.');
      return;
    }
    const current = session.begin(editor.document);

    try {
      // First check if linter is available
      const availability = (await client.sendRequest<LinterAvailabilityResult>(
        REQUEST_METHODS.IS_EXTERNAL_LINTER_AVAILABLE,
        {}
      )) as LinterAvailabilityResult;

      if (!current()) {
        return;
      }
      if (!availability.available) {
        const configureAction = 'Configure Linter';
        const selection = await vscode.window.showWarningMessage(
          `No external linter is configured or available. Configure buf, protolint, or api-linter to enable linting.`,
          configureAction,
          'Learn More'
        );

        if (selection === configureAction) {
          vscode.commands.executeCommand('workbench.action.openSettings', 'protobuf.externalLinter');
        } else if (selection === 'Learn More') {
          vscode.env.openExternal(vscode.Uri.parse('https://buf.build/docs/lint/overview'));
        }
        return;
      }

      const result = (await client.sendRequest<LinterResult>(REQUEST_METHODS.RUN_EXTERNAL_LINTER, {
        uri: editor.document.uri.toString(),
      })) as LinterResult;

      if (!current()) {
        return;
      }
      if (result.success) {
        const diagnostics = convertDiagnostics(result.diagnostics);
        const count = Math.max(result.issueCount ?? 0, diagnostics.length);

        if (count === 0) {
          session.collection.delete(editor.document.uri);
          vscode.window.showInformationMessage(SUCCESS_MESSAGES.LINTER_PASSED);
        } else {
          session.collection.set(editor.document.uri, diagnostics);
          logLintDiagnostics(session.output(), editor.document.uri, diagnostics);

          const selection = await vscode.window.showInformationMessage(
            SUCCESS_MESSAGES.LINTER_FOUND_ISSUES(count),
            'Show Problems',
            'Go to first issue',
            'View Lint Output'
          );

          if (selection === 'Show Problems') {
            vscode.commands.executeCommand('workbench.action.problems.focus');
          } else if (selection === 'Go to first issue' && diagnostics.length > 0 && current()) {
            await revealFirstDiagnostic(editor.document.uri, diagnostics[0]!);
          } else if (selection === 'View Lint Output') {
            session.output().show(true);
          }
        }
      } else {
        // Build detailed error message
        const errorMessage = result.errorInfo?.message || result.error || ERROR_MESSAGES.UNKNOWN_ERROR;
        await showLinterError(session, `${ERROR_MESSAGES.LINTER_ERROR}: ${errorMessage}`, result.errorInfo);
      }
    } catch (error) {
      if (!current()) {
        return;
      }
      const errorMessage = error instanceof Error ? error.message : String(error);
      await showLinterError(session, `${ERROR_MESSAGES.LINTER_ERROR}: ${errorMessage}`, {
        message: errorMessage,
        suggestion: 'Make sure the language server is running and the linter is properly configured.',
        settingKey: 'protobuf.externalLinter',
      });
    }
  });
}

/**
 * Registers the show available lint rules command
 * Displays all available lint rules from the configured linter
 * @param context - The VS Code extension context
 * @param client - The language client instance
 * @returns A disposable for the registered command
 */
function registerShowAvailableLintRulesCommand(
  _context: vscode.ExtensionContext,
  client: LanguageClient
): vscode.Disposable {
  return vscode.commands.registerCommand('protobuf.showAvailableLintRules', async () => {
    try {
      const result = (await client.sendRequest<LintRulesResult>(
        REQUEST_METHODS.GET_AVAILABLE_LINT_RULES,
        {}
      )) as LintRulesResult;

      if (result.rules && result.rules.length > 0) {
        const panel = vscode.window.createOutputChannel('Protobuf Lint Rules');
        panel.clear();
        panel.appendLine('Available Lint Rules:');
        panel.appendLine('');
        for (const rule of result.rules) {
          panel.appendLine(`  • ${rule}`);
        }
        panel.show();
      } else {
        vscode.window.showInformationMessage(VALIDATION_MESSAGES.LINTER_NOT_CONFIGURED);
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      vscode.window.showErrorMessage(`${ERROR_MESSAGES.ERROR_GETTING_LINT_RULES}: ${errorMessage}`);
    }
  });
}
