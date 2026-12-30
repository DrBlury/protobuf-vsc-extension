/**
 * Command registration module
 * Centralizes all command handler registrations
 */

import * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import { registerFormatCommand } from './format';
import { registerGoToDefinitionCommand } from './definition';
import { registerRenumberCommands } from './renumber';
import { registerCompileCommands } from './compile';
import { registerDebugCommand } from './debug';
import { registerSchemaGraphCommand } from './schemaGraph';
import { registerImportCommands } from './imports';
import { registerReferenceCommands } from './references';
import { registerBreakingCommands } from './breaking';
import { registerLinterCommands } from './linter';
import { registerGrpcCommands } from './grpc';
import { registerDocumentationCommand } from './documentation';
import { createWorkspaceEditFromTextEdits, isDocumentUnchanged } from '../utils/textEditHelpers';
import type { MigrationPlan } from '../../server/providers/migration';

/**
 * Registers all commands for the Protobuf extension
 * This function centralizes command registration and should be called during extension activation
 * @param context - The VS Code extension context
 * @param client - The language client instance
 * @returns Array of disposables for all registered commands, which should be added to context.subscriptions
 */
export function registerAllCommands(context: vscode.ExtensionContext, client: LanguageClient): vscode.Disposable[] {
  const disposables: vscode.Disposable[] = [];

  // Core commands
  disposables.push(registerFormatCommand(context, client));
  disposables.push(registerGoToDefinitionCommand(context, client));
  disposables.push(registerDebugCommand(context, client));
  disposables.push(registerSchemaGraphCommand(context, client));

  // Feature command groups
  disposables.push(...registerRenumberCommands(context, client));
  disposables.push(...registerCompileCommands(context, client));
  disposables.push(...registerImportCommands(context, client));
  disposables.push(...registerReferenceCommands(context, client));
  disposables.push(...registerBreakingCommands(context, client));
  disposables.push(...registerLinterCommands(context, client));
  disposables.push(...registerGrpcCommands(context, client));
  disposables.push(registerDocumentationCommand(context, client));

  // Migrate to proto3 command
  disposables.push(
    vscode.commands.registerCommand('protobuf.migrateToProto3', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.languageId !== 'proto') {
        return;
      }
      const version = editor.document.version;

      try {
        const result = await client.sendRequest<MigrationPlan | MigrationPlan['edits']>('protobuf/migrateToProto3', {
          uri: editor.document.uri.toString(),
          includeDiagnostics: true,
        });
        if (!isDocumentUnchanged(editor.document, version)) {
          return;
        }
        const plan = Array.isArray(result) ? { edits: result } : result;
        if (plan.blockedReason) {
          void vscode.window.showWarningMessage(`Cannot migrate to proto3. ${plan.blockedReason}`);
          return;
        }
        if (!plan.edits.length) {
          void vscode.window.showInformationMessage('No migration changes needed.');
          return;
        }
        const workspaceEdit = createWorkspaceEditFromTextEdits(editor.document.uri, plan.edits);
        if (!(await vscode.workspace.applyEdit(workspaceEdit))) {
          void vscode.window.showErrorMessage('Could not apply the proto3 migration edits.');
        } else if (plan.warning) {
          void vscode.window.showWarningMessage(plan.warning);
        }
      } catch (error) {
        void vscode.window.showErrorMessage(
          `Failed to migrate to proto3. ${error instanceof Error ? error.message : String(error)}`
        );
      }
    })
  );

  // Copy to clipboard helper
  disposables.push(
    vscode.commands.registerCommand('protobuf.copyToClipboard', async (text: string) => {
      await vscode.env.clipboard.writeText(text);
      vscode.window.showInformationMessage('Copied to clipboard');
    })
  );

  return disposables;
}
