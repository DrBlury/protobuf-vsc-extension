import { chooseBufProject, findBufConfig, runBufCommand, writeBufDependencies } from './bufProject';
import * as vscode from 'vscode';
import * as path from 'path';

export class RegistryManager {
  private outputChannel: vscode.OutputChannel;

  constructor(outputChannel: vscode.OutputChannel) {
    this.outputChannel = outputChannel;
  }

  public async addDependency(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const moduleName = await vscode.window.showInputBox({
      prompt: 'Enter Buf module name (e.g., buf.build/acme/weather)',
      placeHolder: 'buf.build/owner/repository',
    });

    if (!moduleName) {
      return;
    }

    const project = await chooseBufProject(editor?.document.uri);
    if (!project) {
      return;
    }

    try {
      const existing = await findBufConfig(project.directory, project.root);
      const directory = existing ? path.dirname(existing) : project.root;
      if (!existing) {
        const create = await vscode.window.showInformationMessage('buf.yaml not found. Create one?', 'Yes', 'No');
        if (create === 'Yes') {
          await runBufCommand(directory, ['mod', 'init'], this.outputChannel);
        } else {
          return;
        }
      }

      const { file, changed } = await writeBufDependencies(directory, [moduleName]);
      if (!changed) {
        vscode.window.showInformationMessage('Dependency already present in ' + path.basename(file));
        return;
      }
      this.outputChannel.appendLine('Added ' + moduleName + ' to ' + path.basename(file));
      await runBufCommand(directory, ['dep', 'update'], this.outputChannel);
      vscode.window.showInformationMessage(`Added dependency ${moduleName}`);
    } catch (e) {
      vscode.window.showErrorMessage(`Failed to add dependency: ${e}`);
    }
  }
}
