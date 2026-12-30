import * as vscode from 'vscode';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
import { readGitSchema } from '../../shared/breaking';

const SNAPSHOT_SCHEME = 'protobuf-diff';

export class SchemaDiffManager {
  private readonly snapshots = new Map<string, string>();
  private readonly registrations: vscode.Disposable[] = [];

  constructor(_outputChannel: vscode.OutputChannel) {
    // outputChannel reserved for future use
  }

  // A file: URI would index the historical declarations as another live
  // schema. Virtual documents are read-only and need no temporary files.
  private createSnapshot(filename: string, text: string): vscode.Uri {
    const uri = vscode.Uri.from({ scheme: SNAPSHOT_SCHEME, path: `/${randomUUID()}/${filename}` });
    if (!this.snapshots.size) {
      this.registrations.push(
        vscode.workspace.registerTextDocumentContentProvider(SNAPSHOT_SCHEME, {
          provideTextDocumentContent: document => this.snapshots.get(document.toString()),
        }),
        vscode.workspace.onDidCloseTextDocument(document => this.releaseSnapshot(document.uri))
      );
    }
    this.snapshots.set(uri.toString(), text);
    return uri;
  }

  private releaseSnapshot(uri: vscode.Uri): void {
    if (uri.scheme === SNAPSHOT_SCHEME && this.snapshots.delete(uri.toString()) && !this.snapshots.size) {
      this.registrations.splice(0).forEach(registration => registration.dispose());
    }
  }

  public async diffSchema(uri?: vscode.Uri): Promise<void> {
    const activeEditor = vscode.window.activeTextEditor;
    const targetUri = uri || activeEditor?.document.uri;

    if (!targetUri || targetUri.scheme !== 'file' || !targetUri.fsPath.endsWith('.proto')) {
      vscode.window.showErrorMessage('Please open a .proto file to diff.');
      return;
    }

    const gitRef = await vscode.window.showInputBox({
      prompt: 'Enter Git reference to compare against (e.g., HEAD~1, main, origin/main)',
      placeHolder: 'HEAD~1',
      value: 'HEAD~1',
    });

    if (!gitRef) {
      return;
    }

    let original: vscode.Uri | undefined;
    try {
      const fileContent = await readGitSchema(targetUri.fsPath, gitRef);
      const filename = path.basename(targetUri.fsPath);
      original = this.createSnapshot(filename, fileContent);
      await vscode.commands.executeCommand('vscode.diff', original, targetUri, `${filename} (${gitRef}) ↔ Current`);
    } catch (e) {
      if (original) {
        this.releaseSnapshot(original);
      }
      vscode.window.showErrorMessage(`Failed to diff schema: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
