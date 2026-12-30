import * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import type { BreakingReview } from '../../shared/breaking';
import { REQUEST_METHODS, VALIDATION_MESSAGES, SUCCESS_MESSAGES, ERROR_MESSAGES } from '../../server/utils/constants';

const REVIEW = 'Review locations';
const CONFIGURE = 'Baseline settings';
const STALE = 'The schema changed during review. Run the check again.';

export function registerBreakingCommands(
  context: vscode.ExtensionContext,
  client: LanguageClient
): vscode.Disposable[] {
  let output: vscode.OutputChannel | undefined;
  let latest = 0;
  const command = vscode.commands.registerCommand('protobuf.checkBreakingChanges', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'proto') {
      vscode.window.showWarningMessage(VALIDATION_MESSAGES.NO_PROTO_FILE);
      return;
    }
    const document = editor.document;
    if (document.uri.scheme !== 'file') {
      vscode.window.showWarningMessage('Select the current file in the diff or open a saved .proto file to compare.');
      return;
    }
    const version = document.version;
    const request = ++latest;
    const stale = () => document.isClosed || document.version !== version;
    const file = document.uri.path?.split('/').pop() || 'Schema';

    try {
      const result = await client.sendRequest<BreakingReview>(REQUEST_METHODS.CHECK_BREAKING_CHANGES, {
        uri: document.uri.toString(),
      });
      if (request !== latest) {
        return;
      }
      output?.clear();
      if (stale()) {
        vscode.window.showWarningMessage(STALE);
        return;
      }
      if (result?.status === 'unavailable') {
        const action = await vscode.window.showWarningMessage(`Comparison skipped. ${result.reason}`, CONFIGURE);
        if (action === CONFIGURE) {
          await vscode.commands.executeCommand('workbench.action.openSettings', 'protobuf.breaking');
        }
        return;
      }
      if (result?.status !== 'checked' || !Array.isArray(result.changes)) {
        throw new Error('The language server did not confirm a comparison. Reload the extension and try again.');
      }

      const scope = `${file} · ${result.baseline}`;
      if (!result.changes.length) {
        vscode.window.showInformationMessage(`${SUCCESS_MESSAGES.NO_BREAKING_CHANGES} · ${scope}`);
        return;
      }
      if (!output) {
        output = vscode.window.createOutputChannel('Protobuf Breaking Changes');
        context.subscriptions.push(output);
      }
      output.appendLine(scope);
      const items = result.changes.map(change => {
        const { line, character } = change.location;
        const description = `${change.code} · Line ${line + 1}, column ${character + 1}`;
        return {
          label: `$(${change.level}) ${change.message.replace(/^Breaking change: /, '')}`,
          description,
          change,
        };
      });
      for (const { description, change } of items) {
        output.appendLine(`${description}  ${change.message}`);
      }
      output.show(true);
      const count = items.length;
      const action = await vscode.window.showWarningMessage(
        `${count} potential breaking change${count === 1 ? '' : 's'} · ${scope}`,
        REVIEW
      );
      if (action !== REVIEW || request !== latest) {
        return;
      }
      const selected = await vscode.window.showQuickPick(items, {
        title: `Review schema changes · ${scope}`,
        placeHolder: 'Search for a field, RPC, rule or line to open its location',
        matchOnDescription: true,
      });
      if (!selected || request !== latest) {
        return;
      }
      if (stale()) {
        vscode.window.showWarningMessage(STALE);
        return;
      }
      const { line, character } = selected.change.location;
      await vscode.window.showTextDocument(document, {
        selection: new vscode.Range(line, character, line, character),
      });
    } catch (error) {
      if (request === latest) {
        output?.clear();
        vscode.window.showErrorMessage(`${ERROR_MESSAGES.ERROR_CHECKING_BREAKING_CHANGES}: ${error}`);
      }
    }
  });
  return [command];
}
