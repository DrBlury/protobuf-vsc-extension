import * as path from 'path';
import * as vscode from 'vscode';
import { spawn } from 'child_process';
import { expandWorkspaceVariables, isInsideRoot } from '../../shared/workspaceFileDiscovery';
import { fileExists, readFile, writeFile } from '../utils/fsUtils';
import { fixEditionsErrors, parseEditionsErrors } from '../toolchain/editionFixes';
import { addBufDependencies } from './bufDependencies';

/** Determine the project before searching for or creating a dependency file. */
export async function chooseBufProject(
  resource?: vscode.Uri
): Promise<{ root: string; directory: string } | undefined> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders?.length) {
    vscode.window.showErrorMessage('No workspace open');
    return;
  }
  const owner = resource && vscode.workspace.getWorkspaceFolder(resource);
  if (owner && resource) {
    return { root: owner.uri.fsPath, directory: path.dirname(resource.fsPath) };
  }
  const selected =
    folders.length === 1 && !resource
      ? folders[0]
      : await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Choose a folder for the Buf dependency' });
  if (selected) {
    return { root: selected.uri.fsPath, directory: selected.uri.fsPath };
  }
  return;
}

/** A command on a nested module must not edit a parent project outside its workspace. */
export async function findBufConfig(directory: string, root = directory): Promise<string | undefined> {
  let current = directory;
  while (isInsideRoot(root, current)) {
    for (const name of ['buf.yaml', 'buf.yml']) {
      const file = path.join(current, name);
      if (await fileExists(file)) {
        return file;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return undefined;
}

export function bufPathSetting(resource?: vscode.Uri): string {
  const config = vscode.workspace.getConfiguration('protobuf', resource);
  // VS Code returns the contributed 'buf' default even when the user has only
  // set the older external linter path. Respect an explicit 'buf' at any scope.
  const source = config.inspect?.<string>('buf.path');
  const bufPath = config.get<string>('buf.path')?.trim();
  const usesDefault =
    source &&
    source.defaultValue === bufPath &&
    source.workspaceFolderValue === undefined &&
    source.workspaceValue === undefined &&
    source.globalValue === undefined;
  return (!usesDefault && bufPath) || config.get<string>('externalLinter.bufPath')?.trim() || 'buf';
}

export function configuredBufPath(resource: vscode.Uri): string {
  const configured = bufPathSetting(resource);
  const root = vscode.workspace.getWorkspaceFolder(resource)?.uri.fsPath ?? path.dirname(resource.fsPath);
  const expanded = expandWorkspaceVariables(configured, root);
  if (!expanded) {
    throw new Error('Unable to resolve protobuf.buf.path.');
  }
  return !path.isAbsolute(expanded) && /[\\/]/.test(expanded) ? path.resolve(root, expanded) : expanded;
}

const newConfig = 'version: v2\ndeps:\nlint:\n  use:\n    - STANDARD\nbreaking:\n  use:\n    - FILE\n';

/** Recheck both filenames after the location picker. A config may already exist there. */
export async function writeBufDependencies(
  directory: string,
  modules: string[],
  allowCreate = false
): Promise<{ file: string; changed: boolean }> {
  const existing = await findBufConfig(directory);
  if (!existing && !allowCreate) {
    throw new Error('Buf configuration no longer exists in ' + directory);
  }
  const file = existing ?? path.join(directory, 'buf.yaml');
  const content = existing ? await readFile(file) : newConfig;
  const updated = addBufDependencies(content, modules);
  if (updated === content) {
    return { file, changed: false };
  }
  if (vscode.workspace.textDocuments?.some(document => document.isDirty && document.uri.fsPath === file)) {
    throw new Error('Save unsaved changes in ' + file + ' before adding dependencies.');
  }
  await writeFile(file, updated);
  return { file, changed: true };
}

export async function runBufCommand(
  directory: string,
  args: string[],
  output: vscode.OutputChannel,
  options: { fixEditions?: boolean; resource?: vscode.Uri } = {}
): Promise<void> {
  const executable = configuredBufPath(options.resource ?? vscode.Uri.file(path.join(directory, 'buf.yaml')));
  const command = args.join(' ');
  for (let attempt = 0; ; attempt++) {
    output.appendLine('Running: ' + executable + ' ' + command);
    const { code, stderr } = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const proc = spawn(executable, args, { cwd: directory, shell: false });
      let errors = '';
      proc.stdout.on('data', chunk => output.append(chunk.toString()));
      proc.stderr.on('data', chunk => {
        errors += chunk.toString();
        output.append(chunk.toString());
      });
      proc.on('error', reject);
      proc.on('close', code => resolve({ code, stderr: errors }));
    });
    if (code === 0) {
      // Some Buf versions silently ignore buf.yml and exit successfully.
      if (command === 'dep update' && /No configured dependencies were found/i.test(stderr)) {
        throw new Error(
          'Buf did not find the added dependencies. Check the module root and use the filename buf.yaml.'
        );
      }
      return;
    }
    const issues = options.fixEditions && attempt < 3 ? parseEditionsErrors(stderr, directory) : [];
    if (!issues.length) {
      throw new Error('Buf exited with code ' + code);
    }
    await fixEditionsErrors(issues, output);
    output.appendLine('Retrying buf dep update after Editions fixes.');
  }
}
