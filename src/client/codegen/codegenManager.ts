import * as vscode from 'vscode';
import * as path from 'path';
import * as cp from 'child_process';
import { expandWorkspaceVariables, isInsideRoot } from '../../shared/workspaceFileDiscovery';

export class CodegenManager {
  private outputChannel: vscode.OutputChannel;

  constructor(outputChannel: vscode.OutputChannel) {
    this.outputChannel = outputChannel;
  }

  public async generateCode(uri?: vscode.Uri): Promise<void> {
    const activeDocument = vscode.window.activeTextEditor?.document;
    const resource = uri ?? activeDocument?.uri;
    const targetUri = resource?.scheme === 'untitled' ? undefined : resource;
    const folders = vscode.workspace.workspaceFolders ?? [];
    let workspaceFolder = targetUri ? vscode.workspace.getWorkspaceFolder(targetUri) : folders[0];
    if (!targetUri && folders.length > 1) {
      workspaceFolder = await vscode.window.showWorkspaceFolderPick({
        placeHolder: 'Choose a folder for code generation',
      });
      if (!workspaceFolder) {
        return;
      }
    }
    const config = vscode.workspace.getConfiguration('protobuf', targetUri ?? workspaceFolder?.uri);
    const profiles = config.get<Record<string, string[]>>('codegen.profiles', {});

    const profileNames =
      profiles && typeof profiles === 'object' && !Array.isArray(profiles) ? Object.keys(profiles) : [];
    if (profileNames.length === 0) {
      const openSettings = 'Open Settings';
      const result = await vscode.window.showWarningMessage(
        'No codegen profiles defined. Please configure "protobuf.codegen.profiles" in settings.',
        openSettings
      );
      if (result === openSettings) {
        vscode.commands.executeCommand('workbench.action.openSettings', 'protobuf.codegen.profiles');
      }
      return;
    }

    const selected = await vscode.window.showQuickPick(profileNames, {
      placeHolder: 'Select a codegen profile to run',
    });

    if (!selected) {
      return;
    }

    const argsTemplate = profiles[selected];
    if (!Array.isArray(argsTemplate) || !argsTemplate.every(arg => typeof arg === 'string')) {
      vscode.window.showErrorMessage(`Profile "${selected}" is invalid. It must be an array of string arguments.`);
      return;
    }

    if (!argsTemplate.some(arg => arg.trim())) {
      vscode.window.showErrorMessage(`Profile "${selected}" is empty. Configure protoc arguments and input files.`);
      return;
    }

    const pathSetting = config.get<unknown>('protoc.path') ?? 'protoc';
    if (typeof pathSetting !== 'string') {
      vscode.window.showErrorMessage('Configure protobuf.protoc.path as a string path to the protoc executable.');
      return;
    }
    const configuredPath = pathSetting.trim() || 'protoc';
    const root = workspaceFolder?.uri.fsPath;
    const file = targetUri?.fsPath;
    const needsFile = argsTemplate.some(arg => /\$\{file(?:Dirname|Basename(?:NoExtension)?)?\}/.test(arg));
    if (needsFile && !file) {
      vscode.window.showErrorMessage(`Profile "${selected}" needs a saved file. Open or select a .proto file first.`);
      return;
    }
    if (
      !root &&
      [configuredPath, ...argsTemplate].some(arg => /\$\{workspace(?:Root|Folder(?:Basename)?)\}/.test(arg))
    ) {
      vscode.window.showErrorMessage(`Open a workspace folder to resolve paths for profile "${selected}".`);
      return;
    }
    for (const [, name] of configuredPath.matchAll(/\$\{env[:.]([^}]+)\}/g)) {
      if (!process.env[name!]) {
        vscode.window.showErrorMessage(`Set environment variable "${name}" to resolve protobuf.protoc.path.`);
        return;
      }
    }

    const protocPath = expandWorkspaceVariables(configuredPath, root ?? '');
    const cwd = root ?? (file && needsFile ? path.dirname(file) : undefined);
    const command =
      cwd && !path.isAbsolute(protocPath) && /[\\/]/.test(protocPath) ? path.resolve(cwd, protocPath) : protocPath;
    const args = argsTemplate.map(arg => this.substituteVariables(arg, file, root));

    if (needsFile && targetUri) {
      const document =
        vscode.workspace.textDocuments?.find(doc => doc.uri.toString() === targetUri.toString()) ??
        (activeDocument?.uri.toString() === targetUri.toString() ? activeDocument : undefined);
      if (document?.isDirty) {
        const save = 'Save and Generate';
        const choice = await vscode.window.showWarningMessage(
          `Save ${path.basename(targetUri.fsPath)} before generating code?`,
          save
        );
        if (choice !== save) {
          return;
        }
        try {
          if (!(await document.save()) || document.isDirty) {
            vscode.window.showErrorMessage('Could not save the selected file. Code generation cancelled.');
            return;
          }
        } catch (error) {
          vscode.window.showErrorMessage(`Could not save the selected file: ${String(error)}`);
          return;
        }
      }
    }

    // protoc compares absolute inputs against literal include prefixes. Its
    // implicit "." does not cover an absolute ${file}, even when cwd matches.
    if (file && cwd && args.includes(file)) {
      this.resolveImportPaths(args, cwd, file);
    }

    await this.runProtoc(command, args, cwd);
  }

  private resolveImportPaths(args: string[], cwd: string, file: string): void {
    if (!args.some(arg => /^(?:-I|--proto_path(?:=|$)|@)/.test(arg))) {
      args.unshift(`--proto_path=${cwd}`);
      return;
    }

    // Keep virtual mappings and unrelated import roots exactly as configured.
    const resolveRoot = (value: string) => {
      if (!value || path.isAbsolute(value) || value.includes('=') || value.includes(path.delimiter)) {
        return value;
      }
      const absolute = path.resolve(cwd, value);
      return isInsideRoot(absolute, file) ? absolute : value;
    };
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === '-I' || arg === '--proto_path') {
        if (args[i + 1]) {
          args[i + 1] = resolveRoot(args[i + 1]!);
          i++;
        }
      } else if (arg.startsWith('-I') || arg.startsWith('--proto_path=')) {
        const prefix = arg.startsWith('-I') ? '-I' : '--proto_path=';
        args[i] = prefix + resolveRoot(arg.slice(prefix.length));
      }
    }
  }

  private substituteVariables(template: string, file = '', workspaceFolder = ''): string {
    // A replacement may itself contain "$&", "$$" or placeholder-looking text.
    // Substitute the original tokens once, treating every path as literal data.
    const variables: Record<string, string> = {
      workspaceFolder,
      workspaceRoot: workspaceFolder,
      workspaceFolderBasename: path.basename(workspaceFolder),
      file,
      fileDirname: path.dirname(file),
      fileBasename: path.basename(file),
      fileBasenameNoExtension: path.basename(file, path.extname(file)),
    };
    return template.replace(/\$\{(\w+)\}/g, (token, key: string) =>
      Object.hasOwn(variables, key) ? variables[key]! : token
    );
  }

  private async runProtoc(command: string, args: string[], cwd?: string): Promise<void> {
    this.outputChannel.show(true);
    this.outputChannel.appendLine(`Running: ${command} ${args.join(' ')}`);

    return new Promise(resolve => {
      let failedToStart = false;
      const onError = (error: unknown) => {
        if (failedToStart) {
          return;
        }
        failedToStart = true;
        this.outputChannel.appendLine(`Failed to start process: ${error}`);
        vscode.window.showErrorMessage(
          `Failed to start protoc: ${error instanceof Error ? error.message : String(error)}`
        );
        resolve();
      };
      let proc: cp.ChildProcessWithoutNullStreams;
      try {
        proc = cp.spawn(command, args, { cwd, shell: false });
      } catch (error) {
        onError(error);
        return;
      }
      proc.on('error', onError);

      proc.stdout.on('data', (data: Buffer) => {
        this.outputChannel.append(data.toString('utf8'));
      });

      proc.stderr.on('data', (data: Buffer) => {
        this.outputChannel.append(data.toString('utf8'));
      });

      proc.on('close', code => {
        if (failedToStart) {
          return;
        }
        if (code === 0) {
          this.outputChannel.appendLine('Codegen completed successfully.');
          vscode.window.showInformationMessage('Codegen completed successfully.');
        } else {
          this.outputChannel.appendLine(`Codegen failed with exit code ${code}.`);
          vscode.window.showErrorMessage(`Codegen failed with exit code ${code}. Check output for details.`);
        }
        resolve();
      });
    });
  }
}
