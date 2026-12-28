/**
 * Protobuf Language Support Extension
 * Main entry point
 */

import * as vscode from 'vscode';
import * as path from 'path';
import type { LanguageClientOptions, ServerOptions } from 'vscode-languageclient/node';
import { LanguageClient, TransportKind, Trace, RevealOutputChannelOn } from 'vscode-languageclient/node';
import { DEBUG_PORT, OUTPUT_CHANNEL_NAME, SERVER_IDS } from './server/utils/constants';
import { registerAllCommands } from './client/commands';
import { ToolchainManager } from './client/toolchain/toolchainManager';
import { AutoDetector } from './client/toolchain/autoDetector';
import { DependencySuggestionProvider } from './client/toolchain/dependencySuggestion';
import { CodegenManager } from './client/codegen/codegenManager';
import { SchemaDiffManager } from './client/diff/schemaDiff';
import { PlaygroundManager } from './client/playground/playgroundManager';
import {
  ProtovalidatePlaygroundManager,
  type ProtovalidateRule,
} from './client/playground/protovalidatePlaygroundManager';
import { OptionInspectorProvider } from './client/inspector/optionInspector';
import { addBufDependencies, readBufDependencies } from './client/registry/bufDependencies';
import { exportBufDependencies } from './client/registry/bufExport';
import { RegistryManager } from './client/registry/registryManager';
import { SaveStateTracker } from './client/formatting/saveState';
import { BinaryDecoderProvider } from './client/binary-decoder/binaryDecoder';
import { fileExists, readFile, writeFile } from './client/utils/fsUtils';
import { registerProtobufSidebar } from './client/sidebar/protobufSidebarProvider';
import { hasSymlinkedPathComponentSync, WorkspacePathFilter } from './shared/workspaceFileDiscovery';

let client: LanguageClient;
let outputChannel: vscode.LogOutputChannel;
let toolchainManager: ToolchainManager;
let autoDetector: AutoDetector;
let dependencySuggestionProvider: DependencySuggestionProvider;
let codegenManager: CodegenManager;
let schemaDiffManager: SchemaDiffManager;
let playgroundManager: PlaygroundManager | undefined;
let protovalidatePlaygroundManager: ProtovalidatePlaygroundManager | undefined;
let registryManager: RegistryManager;

const workspacePathFilters = new Map<string, { signature: string; filter: WorkspacePathFilter }>();

// Debounce map for dependency suggestions to avoid multiple prompts
const dependencySuggestionDebounce = new Map<string, ReturnType<typeof setTimeout>>();
const saveStateTracker = new SaveStateTracker();
const SOURCE_ACTION_TIMEOUT_MS = 1500;
let modificationsModeWarningShown = false;

function clearWorkspacePathFilters(): void {
  workspacePathFilters.clear();
}

function isPathWithin(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function shouldForwardWorkspaceFileEvent(uriValue: string): boolean {
  const uri = vscode.Uri.parse(uriValue);
  if (path.basename(uri.fsPath) === '.gitignore') {
    clearWorkspacePathFilters();
    return true;
  }

  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (!folder) {
    return true;
  }

  const rootDir = folder.uri.fsPath;
  const config = vscode.workspace.getConfiguration('protobuf', uri);
  const configuredIgnorePatterns = config.get<unknown>('workspace.ignorePatterns', []);
  const ignorePatterns = (Array.isArray(configuredIgnorePatterns) ? configuredIgnorePatterns : [])
    .filter((pattern): pattern is string => typeof pattern === 'string')
    .map(pattern => pattern.replace(/\$\{workspaceFolder\}/g, rootDir).trim())
    .filter(Boolean);
  const configuredProtoRootValue = config.get<unknown>('protoSrcsDir', '');
  const configuredProtoRoot =
    typeof configuredProtoRootValue === 'string'
      ? configuredProtoRootValue.trim().replace(/\$\{workspaceFolder\}/g, rootDir)
      : '';

  if (/\.(?:proto|textproto|pbtxt|prototxt)$/.test(uri.fsPath) && configuredProtoRoot) {
    const protoRoot = path.resolve(
      path.isAbsolute(configuredProtoRoot) ? configuredProtoRoot : path.join(rootDir, configuredProtoRoot)
    );
    if (isPathWithin(rootDir, protoRoot) && !isPathWithin(protoRoot, uri.fsPath)) {
      return false;
    }
  }

  const signature = JSON.stringify(ignorePatterns);
  const cached = workspacePathFilters.get(rootDir);
  let filter: WorkspacePathFilter;
  if (!cached || cached.signature !== signature) {
    filter = new WorkspacePathFilter(rootDir, { ignorePatterns });
    workspacePathFilters.set(rootDir, { signature, filter });
  } else {
    filter = cached.filter;
  }

  return !filter.isIgnored(uri.fsPath, false);
}

class ReconfigurableProtoWatcher implements vscode.FileSystemWatcher {
  readonly ignoreCreateEvents = false;
  readonly ignoreChangeEvents = false;
  readonly ignoreDeleteEvents = false;

  private readonly createEmitter = new vscode.EventEmitter<vscode.Uri>();
  private readonly changeEmitter = new vscode.EventEmitter<vscode.Uri>();
  private readonly deleteEmitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidCreate = this.createEmitter.event;
  readonly onDidChange = this.changeEmitter.event;
  readonly onDidDelete = this.deleteEmitter.event;

  private readonly rawWatchers: vscode.FileSystemWatcher[] = [];
  private readonly configurationListener: vscode.Disposable;
  private readonly workspaceFoldersListener: vscode.Disposable;

  constructor() {
    this.rebuild();
    this.configurationListener = vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('protobuf.protoSrcsDir')) {
        this.rebuild();
      }
    });
    this.workspaceFoldersListener = vscode.workspace.onDidChangeWorkspaceFolders(() => this.rebuild());
  }

  dispose(): void {
    this.disposeRawWatchers();
    this.configurationListener.dispose();
    this.workspaceFoldersListener.dispose();
    this.createEmitter.dispose();
    this.changeEmitter.dispose();
    this.deleteEmitter.dispose();
  }

  private rebuild(): void {
    this.disposeRawWatchers();
    for (const pattern of this.getPatterns()) {
      const watcher = vscode.workspace.createFileSystemWatcher(pattern);
      watcher.onDidCreate(uri => {
        if (shouldForwardWorkspaceFileEvent(uri.toString())) {
          this.createEmitter.fire(uri);
        }
      });
      watcher.onDidChange(uri => {
        if (shouldForwardWorkspaceFileEvent(uri.toString())) {
          this.changeEmitter.fire(uri);
        }
      });
      watcher.onDidDelete(uri => {
        if (shouldForwardWorkspaceFileEvent(uri.toString())) {
          this.deleteEmitter.fire(uri);
        }
      });
      this.rawWatchers.push(watcher);
    }
  }

  private disposeRawWatchers(): void {
    for (const watcher of this.rawWatchers.splice(0)) {
      watcher.dispose();
    }
  }

  private getPatterns(): vscode.GlobPattern[] {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 0) {
      return ['**/*.{proto,textproto,pbtxt,prototxt}'];
    }

    const roots = folders.map(folder => {
      const config = vscode.workspace.getConfiguration('protobuf', folder.uri);
      const configuredValue = config.get<unknown>('protoSrcsDir', '');
      const configured =
        typeof configuredValue === 'string'
          ? configuredValue.trim().replace(/\$\{workspaceFolder\}/g, folder.uri.fsPath)
          : '';
      if (!configured) {
        return { folder, root: undefined, skip: false };
      }

      const candidate = path.resolve(
        path.isAbsolute(configured) ? configured : path.join(folder.uri.fsPath, configured)
      );
      if (!isPathWithin(folder.uri.fsPath, candidate)) {
        return { folder, root: undefined, skip: false };
      }

      if (hasSymlinkedPathComponentSync(folder.uri.fsPath, candidate)) {
        return { folder, root: candidate, skip: true };
      }
      return { folder, root: candidate, skip: false };
    });

    if (roots.every(({ root, skip }) => !root && !skip)) {
      // Reuse VS Code's workspace watcher so files.watcherExclude is applied.
      return ['**/*.{proto,textproto,pbtxt,prototxt}'];
    }

    return roots.flatMap(({ folder, root, skip }) => {
      if (skip) {
        return [];
      }
      return [
        new vscode.RelativePattern(vscode.Uri.file(root ?? folder.uri.fsPath), '**/*.{proto,textproto,pbtxt,prototxt}'),
      ];
    });
  }
}

function isBetaFeaturesEnabled(): boolean {
  return vscode.workspace.getConfiguration('protobuf').get<boolean>('enableBetaFeatures', false);
}

function isProtoDocument(document: vscode.TextDocument): boolean {
  return document.languageId === 'proto' || document.languageId === 'textproto';
}

function isProtoEditor(editor: vscode.TextEditor | undefined): boolean {
  return !!editor && editor.document.languageId === 'proto';
}

async function updateOptionInspectorVisibilityContext(editor: vscode.TextEditor | undefined): Promise<void> {
  await vscode.commands.executeCommand('setContext', 'protobuf.optionInspector.visible', isProtoEditor(editor));
}

function markSaveInProgress(uri: vscode.Uri): void {
  saveStateTracker.mark(uri.toString());
}

function clearSaveInProgress(uri: vscode.Uri): void {
  saveStateTracker.clear(uri.toString());
}

function shouldSkipFormatRequest(document: vscode.TextDocument): boolean {
  if (!isProtoDocument(document)) {
    return false;
  }

  const protoConfig = vscode.workspace.getConfiguration('protobuf', document.uri);
  const formatOnSaveEnabled = protoConfig.get<boolean>('formatOnSave', false);
  if (formatOnSaveEnabled) {
    return false;
  }

  return saveStateTracker.isSaving(document.uri.toString());
}

function getFormattingOptionsForDocument(document: vscode.TextDocument): vscode.FormattingOptions {
  const editorConfig = vscode.workspace.getConfiguration('editor', document.uri);
  const tabSize = editorConfig.get<number>('tabSize', 4);
  const insertSpaces = editorConfig.get<boolean>('insertSpaces', true);
  return {
    tabSize: Number.isInteger(tabSize) ? tabSize : 4,
    insertSpaces,
  };
}

async function formatDocumentIfNeeded(document: vscode.TextDocument): Promise<vscode.TextEdit[]> {
  if (!isProtoDocument(document)) {
    return [];
  }

  const protoConfig = vscode.workspace.getConfiguration('protobuf', document.uri);
  const formatOnSave = protoConfig.get<boolean>('formatOnSave', false);
  if (!formatOnSave) {
    return [];
  }

  const editorConfig = vscode.workspace.getConfiguration('editor', document.uri);
  const editorFormatOnSave = editorConfig.get<boolean>('formatOnSave', false);
  if (editorFormatOnSave) {
    // VS Code will handle formatting automatically.
    return [];
  }

  const formatMode = editorConfig.get<'file' | 'modifications' | 'modificationsIfAvailable'>(
    'formatOnSaveMode',
    'file'
  );
  if (formatMode === 'modifications') {
    if (!modificationsModeWarningShown) {
      outputChannel.appendLine(
        'Skipping manual proto formatting because editor.formatOnSaveMode is set to "modifications". Enable VS Code formatOnSave or switch formatOnSaveMode to "file" or "modificationsIfAvailable" to allow protobuf.formatOnSave.'
      );
      modificationsModeWarningShown = true;
    }
    return [];
  }

  const version = document.version;
  const formattingOptions = getFormattingOptionsForDocument(document);

  let edits: vscode.TextEdit[] | undefined;
  try {
    edits = await vscode.commands.executeCommand<vscode.TextEdit[]>(
      'vscode.executeFormatDocumentProvider',
      document.uri,
      formattingOptions
    );
  } catch (err) {
    outputChannel.appendLine(
      `Failed to request proto formatting edits: ${err instanceof Error ? err.message : String(err)}`
    );
    return [];
  }

  if (!edits || edits.length === 0) {
    return [];
  }

  // Return save-participant edits so VS Code applies them atomically before writing.
  // A formatter may finish after the user has continued typing.
  return document.isClosed || document.version !== version ? [] : edits;
}

export async function activate(context: vscode.ExtensionContext) {
  outputChannel = vscode.window.createOutputChannel(OUTPUT_CHANNEL_NAME, { log: true });
  context.subscriptions.push(outputChannel);
  context.subscriptions.push({
    dispose: () => {
      dependencySuggestionDebounce.forEach(timer => clearTimeout(timer));
      dependencySuggestionDebounce.clear();
      clearWorkspacePathFilters();
    },
  });
  outputChannel.appendLine('Activating Protobuf extension...');
  const betaFeaturesEnabled = isBetaFeaturesEnabled();

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(event => {
      if (
        event.affectsConfiguration('protobuf.protoSrcsDir') ||
        event.affectsConfiguration('protobuf.workspace.ignorePatterns')
      ) {
        clearWorkspacePathFilters();
      }
    })
  );

  void updateOptionInspectorVisibilityContext(vscode.window.activeTextEditor);
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(editor => {
      void updateOptionInspectorVisibilityContext(editor);
    })
  );

  // Initialize toolchain manager
  const isTestEnv = Boolean(process.env.JEST_WORKER_ID);
  toolchainManager = new ToolchainManager(context, outputChannel, { autoInitialize: !isTestEnv });
  context.subscriptions.push(
    vscode.commands.registerCommand('protobuf.toolchain.manage', () => toolchainManager.manageToolchain()),
    vscode.commands.registerCommand('protobuf.toolchain.useManaged', () => toolchainManager.useToolchain('managed')),
    vscode.commands.registerCommand('protobuf.toolchain.useSystem', () => toolchainManager.useToolchain('system'))
  );

  // Respect protobuf.formatOnSave and provide manual formatting when editor.formatOnSave is disabled
  context.subscriptions.push(
    vscode.workspace.onWillSaveTextDocument(event => {
      if (!isProtoDocument(event.document)) {
        return;
      }

      markSaveInProgress(event.document.uri);

      event.waitUntil(
        formatDocumentIfNeeded(event.document).catch(err => {
          outputChannel.appendLine(
            `Failed to run protobuf.formatOnSave for ${event.document.uri.fsPath}: ${err instanceof Error ? err.message : String(err)}`
          );
          return [];
        })
      );
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument(document => {
      if (isProtoDocument(document)) {
        clearSaveInProgress(document.uri);
      }
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidCloseTextDocument(document => {
      if (isProtoDocument(document)) {
        clearSaveInProgress(document.uri);
        const key = document.uri.toString();
        const timer = dependencySuggestionDebounce.get(key);
        if (timer !== undefined) {
          clearTimeout(timer);
          dependencySuggestionDebounce.delete(key);
        }
      }
    })
  );
  context.subscriptions.push({ dispose: () => saveStateTracker.dispose() });

  // Initialize auto-detector for tools
  autoDetector = new AutoDetector(context, outputChannel);
  context.subscriptions.push(
    vscode.commands.registerCommand('protobuf.detectTools', () => {
      autoDetector.detectAndPrompt();
    })
  );

  // Initialize dependency suggestion provider
  dependencySuggestionProvider = new DependencySuggestionProvider(outputChannel);
  context.subscriptions.push(
    vscode.commands.registerCommand('protobuf.suggestDependencies', async () => {
      const editor = vscode.window.activeTextEditor;
      if (editor && editor.document.languageId === 'proto') {
        // This will be called with actual unresolved imports from diagnostics
        vscode.window.showInformationMessage(
          'Dependency suggestions are shown automatically when unresolved imports are detected.'
        );
      }
    })
  );

  // Run auto-detection on first proto file opened (delayed to avoid startup noise)
  const config = vscode.workspace.getConfiguration('protobuf');
  const autoDetectionPrompted = config.get<boolean>('autoDetection.prompted', false);
  if (!autoDetectionPrompted) {
    // Delay auto-detection to avoid impacting startup performance
    const autoDetectionTimer = setTimeout(() => {
      void autoDetector
        .detectAndPrompt()
        .catch(error => outputChannel.appendLine(`Tool detection failed: ${String(error)}`));
    }, 3000);
    context.subscriptions.push({ dispose: () => clearTimeout(autoDetectionTimer) });
  }

  // Initialize codegen manager
  codegenManager = new CodegenManager(outputChannel);
  context.subscriptions.push(
    vscode.commands.registerCommand('protobuf.generateCode', (uri?: vscode.Uri) => {
      codegenManager.generateCode(uri);
    })
  );

  // Initialize schema diff manager
  schemaDiffManager = new SchemaDiffManager(outputChannel);
  context.subscriptions.push(
    vscode.commands.registerCommand('protobuf.diffSchema', (uri?: vscode.Uri) => {
      schemaDiffManager.diffSchema(uri);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('protobuf.openPlayground', () => {
      if (!isBetaFeaturesEnabled()) {
        vscode.window.showInformationMessage(
          'Enable protobuf.enableBetaFeatures to use the Playground (reload may be required).'
        );
        return;
      }
      if (!playgroundManager) {
        playgroundManager = new PlaygroundManager(context, outputChannel);
      }
      playgroundManager.openPlayground();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('protobuf.openProtovalidatePlayground', (rule?: ProtovalidateRule) => {
      if (!isBetaFeaturesEnabled()) {
        vscode.window.showInformationMessage(
          'Enable protobuf.enableBetaFeatures to use the Protovalidate Playground (reload may be required).'
        );
        return;
      }
      if (!protovalidatePlaygroundManager) {
        protovalidatePlaygroundManager = new ProtovalidatePlaygroundManager(context, outputChannel);
      }
      protovalidatePlaygroundManager.openPlayground(rule);
    })
  );

  // Initialize registry manager
  registryManager = new RegistryManager(outputChannel);
  context.subscriptions.push(
    vscode.commands.registerCommand('protobuf.addBufDependency', () => {
      registryManager.addDependency();
    })
  );

  // Register Binary Decoder Provider (gated by protobuf.binaryInspector.enabled inside the provider)
  context.subscriptions.push(BinaryDecoderProvider.register(context, outputChannel));

  // Register Protobuf Sidebar
  registerProtobufSidebar(context, betaFeaturesEnabled);
  outputChannel.appendLine('Protobuf sidebar registered');

  // Register quick add dependency command (used by code actions)
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'protobuf.addBufDependencyQuick',
      async (moduleName: string, _importPath: string) => {
        if (!moduleName) {
          vscode.window.showErrorMessage('No module name provided');
          return;
        }

        const editor = vscode.window.activeTextEditor;
        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (!workspaceFolders) {
          vscode.window.showErrorMessage('No workspace open');
          return;
        }

        // Find buf.yaml (or buf.yml) starting from document directory
        const documentDir = editor ? path.dirname(editor.document.uri.fsPath) : workspaceFolders[0]!.uri.fsPath;
        let searchDir = documentDir;
        let bufYamlPath: string | null = null;

        // Search up the directory tree for buf.yaml or buf.yml
        while (searchDir !== path.dirname(searchDir)) {
          const yamlCandidate = path.join(searchDir, 'buf.yaml');
          const ymlCandidate = path.join(searchDir, 'buf.yml');

          if (await fileExists(yamlCandidate)) {
            bufYamlPath = yamlCandidate;
            break;
          }
          if (await fileExists(ymlCandidate)) {
            bufYamlPath = ymlCandidate;
            break;
          }
          searchDir = path.dirname(searchDir);
        }

        if (!bufYamlPath) {
          // Determine best location for new buf.yaml - prefer directory closest to document
          // that contains proto files or is a reasonable project root
          let createDir = documentDir;

          // If there's a buf.work.yaml nearby, find the appropriate module directory
          let workSearchDir = documentDir;
          while (workSearchDir !== path.dirname(workSearchDir)) {
            if (await fileExists(path.join(workSearchDir, 'buf.work.yaml'))) {
              // Found a buf workspace - suggest creating buf.yaml in the document's module directory
              // which is typically one level below the workspace
              createDir = documentDir;
              break;
            }
            workSearchDir = path.dirname(workSearchDir);
          }

          const create = await vscode.window.showInformationMessage(
            `buf.yaml not found. Create one at '${createDir}' with dependency '${moduleName}'?`,
            'Create',
            'Choose Location',
            'Cancel'
          );

          if (create === 'Create') {
            bufYamlPath = path.join(createDir, 'buf.yaml');
          } else if (create === 'Choose Location') {
            const selected = await vscode.window.showOpenDialog({
              canSelectFiles: false,
              canSelectFolders: true,
              canSelectMany: false,
              defaultUri: vscode.Uri.file(createDir),
              title: 'Select folder for buf.yaml',
            });
            if (selected && selected[0]) {
              bufYamlPath = path.join(selected[0].fsPath, 'buf.yaml');
            } else {
              return;
            }
          } else {
            return;
          }

          const content = `version: v2
deps:
  - ${JSON.stringify(moduleName)}
lint:
  use:
    - STANDARD
breaking:
  use:
    - FILE
`;
          await writeFile(bufYamlPath, content);
          outputChannel.appendLine(`Created ${bufYamlPath} with dependency ${moduleName}`);
        } else {
          // Add dependency to existing buf.yaml
          let content = await readFile(bufYamlPath);

          const updatedContent = addBufDependencies(content, [moduleName]);
          if (updatedContent === content) {
            vscode.window.showInformationMessage(`Dependency '${moduleName}' already exists in buf.yaml`);
            return;
          }

          content = updatedContent;

          await writeFile(bufYamlPath, content);
          outputChannel.appendLine(`Added ${moduleName} to ${bufYamlPath}`);
        }

        // Run buf dep update with auto-fix for editions issues
        const config = vscode.workspace.getConfiguration('protobuf');
        const bufPath = config.get<string>('buf.path') || config.get<string>('externalLinter.bufPath') || 'buf';
        const bufYamlDir = path.dirname(bufYamlPath);

        const { spawn } = await import('child_process');

        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Adding dependency ${moduleName}...`,
            cancellable: false,
          },
          async () => {
            const runBufDepUpdateWithAutoFix = async (retryCount: number = 0): Promise<void> => {
              const maxRetries = 3;

              return new Promise<void>((resolve, reject) => {
                outputChannel.appendLine(`Running: ${bufPath} dep update`);
                // Don't use shell: true as it breaks paths with spaces
                const proc = spawn(bufPath, ['dep', 'update'], { cwd: bufYamlDir });

                let stderrOutput = '';

                proc.stdout?.on('data', d => outputChannel.append(d.toString()));
                proc.stderr?.on('data', d => {
                  const str = d.toString();
                  stderrOutput += str;
                  outputChannel.append(str);
                });

                proc.on('close', async code => {
                  if (code === 0) {
                    outputChannel.appendLine('buf dep update completed');
                    resolve();
                  } else {
                    // Check if the error is about 'optional' or 'required' labels in editions
                    const editionsErrors = parseEditionsErrors(stderrOutput, bufYamlDir);

                    if (editionsErrors.length > 0 && retryCount < maxRetries) {
                      outputChannel.appendLine(
                        `\nDetected ${editionsErrors.length} editions compatibility issue(s). Auto-fixing...`
                      );

                      try {
                        await fixEditionsErrors(editionsErrors, outputChannel);
                        outputChannel.appendLine('Auto-fix applied. Retrying buf dep update...\n');

                        // Retry after fixing
                        await runBufDepUpdateWithAutoFix(retryCount + 1);
                        resolve();
                      } catch (fixErr) {
                        const msg = fixErr instanceof Error ? fixErr.message : String(fixErr);
                        outputChannel.appendLine(`Auto-fix failed: ${msg}`);
                        reject(new Error(`buf dep update failed with code ${code}`));
                      }
                    } else {
                      reject(new Error(`buf dep update failed with code ${code}`));
                    }
                  }
                });

                proc.on('error', err => {
                  outputChannel.appendLine(`buf dep update error: ${err.message}`);
                  reject(err);
                });
              });
            };

            try {
              await runBufDepUpdateWithAutoFix();
              vscode.window.showInformationMessage(`Added dependency '${moduleName}' and updated buf.lock`);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              outputChannel.appendLine(`Error: ${msg}`);
              vscode.window.showErrorMessage(`Failed to run 'buf dep update'. Check output for details.`);
            }
          }
        );
      }
    )
  );

  // Register buf export command for resolving BSR dependencies
  context.subscriptions.push(
    vscode.commands.registerCommand('protobuf.exportBufDependencies', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showWarningMessage('No active editor. Open a .proto file first.');
        return;
      }

      // Find the workspace folder containing the current file
      const workspaceFolder = vscode.workspace.getWorkspaceFolder(editor.document.uri);

      if (!workspaceFolder) {
        vscode.window.showWarningMessage('Could not determine workspace folder.');
        return;
      }

      // Try to find buf.yaml in the file's directory hierarchy
      let currentDir = path.dirname(editor.document.uri.fsPath);
      let bufYamlDir: string | null = null;

      let bufYamlPath: string | undefined;
      while (isPathWithin(workspaceFolder.uri.fsPath, currentDir)) {
        for (const name of ['buf.yaml', 'buf.yml']) {
          const candidate = path.join(currentDir, name);
          if (await fileExists(candidate)) {
            bufYamlPath = candidate;
            bufYamlDir = currentDir;
            break;
          }
        }
        if (bufYamlPath || currentDir === path.dirname(currentDir)) {
          break;
        }
        currentDir = path.dirname(currentDir);
      }

      if (!bufYamlDir || !bufYamlPath) {
        vscode.window.showWarningMessage('No buf.yaml found in the file hierarchy. Create a buf.yaml first.');
        return;
      }

      // Parse buf.yaml to get dependencies
      let deps: string[];
      try {
        deps = readBufDependencies(await readFile(bufYamlPath));
      } catch (error) {
        vscode.window.showErrorMessage(`Could not read Buf dependencies: ${String(error)}`);
        return;
      }

      if (deps.length === 0) {
        vscode.window.showWarningMessage(
          'No dependencies found in buf.yaml. Add dependencies using the "deps:" section.'
        );
        return;
      }

      const outputDir = '.buf-deps';
      const config = vscode.workspace.getConfiguration('protobuf', editor.document.uri);
      const configuredBuf = config.get<string>('buf.path') || config.get<string>('externalLinter.bufPath') || 'buf';
      const executable = configuredBuf
        .replace(/\$\{workspaceFolder\}/g, workspaceFolder.uri.fsPath)
        .replace(/\$\{env(?::|\.)([^}]+)\}/g, (_match, name: string) => process.env[name] || '');
      try {
        const directory = bufYamlDir;
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'Exporting Buf dependencies' },
          () => exportBufDependencies(executable, directory, deps)
        );
      } catch (error) {
        outputChannel.appendLine(`Buf export failed: ${String(error)}`);
        vscode.window.showErrorMessage(`Buf export failed: ${String(error)}`);
        return;
      }

      // Check if the path is already in protobuf.includes
      const absoluteOutputPath = path.join(bufYamlDir, outputDir);
      const workspaceFolderPath = workspaceFolder.uri.fsPath;
      const currentIncludes: string[] = config.get('includes') || [];

      // Check if path is already configured (with or without ${workspaceFolder} variable)
      const isAlreadyConfigured = currentIncludes.some(includePath => {
        // Expand ${workspaceFolder} variable if present
        const expandedPath = includePath.replace(/\$\{workspaceFolder\}/g, workspaceFolderPath);
        return expandedPath === absoluteOutputPath;
      });

      if (isAlreadyConfigured) {
        vscode.window.showInformationMessage(
          `Exported ${deps.length} buf dependencies to ${outputDir}/. Path is already configured in "protobuf.includes".`
        );
      } else {
        // Use ${workspaceFolder} variable in suggested path if possible for better portability
        const suggestedPath = isPathWithin(workspaceFolderPath, absoluteOutputPath)
          ? '${workspaceFolder}' + absoluteOutputPath.slice(workspaceFolderPath.length)
          : absoluteOutputPath;

        await vscode.window
          .showInformationMessage(
            `Exported ${deps.length} buf dependencies to ${outputDir}/. Add "${suggestedPath}" to "protobuf.includes" in settings.`,
            'Add to Settings',
            'Open Settings'
          )
          .then(async selection => {
            if (selection === 'Add to Settings') {
              // Add the path to protobuf.includes configuration
              const config = vscode.workspace.getConfiguration('protobuf', workspaceFolder.uri);
              const latestIncludes: string[] = config.get('includes') || [];

              // Check if path already exists (in case settings changed since initial check)
              const alreadyExists = latestIncludes.some(includePath => {
                const expandedPath = includePath.replace(/\$\{workspaceFolder\}/g, workspaceFolderPath);
                return expandedPath === absoluteOutputPath;
              });

              if (alreadyExists) {
                vscode.window.showInformationMessage(`Path "${suggestedPath}" is already in "protobuf.includes".`);
              } else {
                const updatedIncludes = [...latestIncludes, suggestedPath];
                await config.update('includes', updatedIncludes, vscode.ConfigurationTarget.WorkspaceFolder);
                vscode.window.showInformationMessage(
                  `Added "${suggestedPath}" to "protobuf.includes" in workspace settings.`
                );
              }
            } else if (selection === 'Open Settings') {
              vscode.commands.executeCommand('workbench.action.openSettings', 'protobuf.includes');
            }
          });
      }
    })
  );

  // Server module path
  const serverModule = context.asAbsolutePath(path.join('dist', 'server', 'server.js'));
  outputChannel.appendLine(`Server module: ${serverModule}`);

  // Server options
  const serverOptions: ServerOptions = {
    run: {
      module: serverModule,
      transport: TransportKind.ipc,
    },
    debug: {
      module: serverModule,
      transport: TransportKind.ipc,
      options: {
        execArgv: ['--nolazy', `--inspect=${DEBUG_PORT}`],
      },
    },
  };

  const protoFileWatcher = new ReconfigurableProtoWatcher();
  const bufConfigWatcher = vscode.workspace.createFileSystemWatcher(
    '**/{buf.yaml,buf.yml,buf.work.yaml,buf.work.yml,buf.lock}'
  );
  const gitIgnoreWatcher = vscode.workspace.createFileSystemWatcher('**/.gitignore');
  context.subscriptions.push(protoFileWatcher, bufConfigWatcher, gitIgnoreWatcher);

  // Client options
  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      { scheme: 'file', language: 'proto' },
      { scheme: 'file', language: 'textproto' },
    ],
    initializationOptions: {
      wellKnownCachePath: context.globalStorageUri.fsPath,
    },
    synchronize: {
      configurationSection: 'protobuf',
      fileEvents: [protoFileWatcher, bufConfigWatcher, gitIgnoreWatcher],
    },
    middleware: {
      workspace: {
        didChangeWatchedFile: async (event, next) => {
          if (shouldForwardWorkspaceFileEvent(event.uri)) {
            await next(event);
          }
        },
      },
      provideCodeActions: async (document, range, context, token, next) => {
        const kind = context.only?.value;
        if (
          context.triggerKind !== vscode.CodeActionTriggerKind.Automatic ||
          !(kind === 'source' || kind?.startsWith('source.'))
        ) {
          return next(document, range, context, token);
        }
        if (token.isCancellationRequested || !['source', 'source.fixAll', 'source.organizeImports'].includes(kind)) {
          return [];
        }

        // VS Code waits for automatic source actions before writing the file.
        // Cancelling an LSP request alone still waits for the server to reply.
        const version = document.version;
        const request = new vscode.CancellationTokenSource();
        const cancelled = new Promise<[]>(resolve => {
          request.token.onCancellationRequested(() => resolve([]));
        });
        const listener = token.onCancellationRequested(() => request.cancel());
        const timeout = setTimeout(() => {
          request.cancel();
          outputChannel.appendLine(`Skipped ${kind} after ${SOURCE_ACTION_TIMEOUT_MS} ms to allow saving.`);
        }, SOURCE_ACTION_TIMEOUT_MS);
        try {
          const actions = await Promise.race([next(document, range, context, request.token), cancelled]);
          return request.token.isCancellationRequested || document.isClosed || document.version !== version
            ? []
            : actions;
        } finally {
          clearTimeout(timeout);
          listener.dispose();
          request.dispose();
        }
      },
      provideDocumentFormattingEdits: (document, options, token, next) => {
        if (shouldSkipFormatRequest(document)) {
          return [];
        }
        return next ? next(document, options, token) : [];
      },
      provideDocumentRangeFormattingEdits: (document, range, options, token, next) => {
        if (shouldSkipFormatRequest(document)) {
          return [];
        }
        return next ? next(document, range, options, token) : [];
      },
    },
    outputChannel,
    outputChannelName: OUTPUT_CHANNEL_NAME,
    revealOutputChannelOn: RevealOutputChannelOn.Error,
  };

  // Create the language client
  client = new LanguageClient(
    SERVER_IDS.LANGUAGE_SERVER,
    SERVER_IDS.LANGUAGE_SERVER_NAME,
    serverOptions,
    clientOptions
  );

  // Enable verbose tracing to capture definition crashes
  client.setTrace(Trace.Verbose);

  client.onDidChangeState(e => {
    outputChannel.appendLine(`Client state changed: ${e.oldState} -> ${e.newState}`);
  });

  client.onNotification('window/logMessage', (msg: { type: number; message: string }) => {
    outputChannel.appendLine(`server log [${msg.type}]: ${msg.message}`);
  });

  client.onNotification('window/showMessage', (msg: { type: number; message: string }) => {
    outputChannel.appendLine(`server message [${msg.type}]: ${msg.message}`);
  });

  client.onTelemetry((e: unknown) => {
    outputChannel.appendLine(`telemetry: ${JSON.stringify(e)}`);
  });

  client.onNotification('$/logTrace', (params: { message?: string; verbose?: string }) => {
    const msg = params.verbose || params.message || '(trace message without content)';
    outputChannel.appendLine(`server trace: ${msg}`);
  });

  // Start the client (also starts the server) and wait for it to be ready
  try {
    await client.start();
    outputChannel.appendLine('Language server started successfully');

    // Initialize Tree-sitter parser (if enabled)
    try {
      const wasmPath = path.join(context.extensionPath, 'dist', 'tree-sitter', 'tree-sitter-proto.wasm');
      // Send initialization request to server
      await client.sendRequest('protobuf/initTreeSitter', { wasmPath });
      outputChannel.appendLine('Tree-sitter parser initialized');
    } catch (err) {
      outputChannel.appendLine(
        `Tree-sitter initialization failed (will use fallback parser): ${err instanceof Error ? err.message : String(err)}`
      );
    }
  } catch (err) {
    const msg = `Failed to start language server: ${err instanceof Error ? err.message : String(err)}`;
    outputChannel.appendLine(msg);
    vscode.window.showErrorMessage(msg);
    return;
  }

  // Register Option Inspector Provider
  const optionInspectorProvider = new OptionInspectorProvider(client);
  context.subscriptions.push(
    optionInspectorProvider,
    vscode.window.registerTreeDataProvider('protobufOptionInspector', optionInspectorProvider)
  );

  // Register all commands
  const commandDisposables = registerAllCommands(context, client);
  context.subscriptions.push(...commandDisposables);

  // Listen for diagnostics to suggest dependencies for unresolved imports
  context.subscriptions.push(
    vscode.languages.onDidChangeDiagnostics(async e => {
      for (const uri of e.uris) {
        if (!uri.fsPath.endsWith('.proto')) {
          continue;
        }

        const diagnostics = vscode.languages.getDiagnostics(uri);
        const unresolvedImports: string[] = [];

        for (const diagnostic of diagnostics) {
          // Look for unresolved import diagnostics
          if (
            diagnostic.source === 'protobuf' &&
            diagnostic.message.includes("Import '") &&
            diagnostic.message.includes('cannot be resolved')
          ) {
            const match = diagnostic.message.match(/Import '([^']+)' cannot be resolved/);
            if (match) {
              unresolvedImports.push(match[1]!);
            }
          }
        }

        // Suggest dependencies if we found unresolved imports that look like BSR modules
        if (unresolvedImports.length > 0) {
          // Debounce to avoid multiple prompts
          const key = uri.toString();
          if (!dependencySuggestionDebounce.has(key)) {
            const timer = setTimeout(async () => {
              dependencySuggestionDebounce.delete(key);
              try {
                await dependencySuggestionProvider.suggestDependencies(unresolvedImports, uri);
              } catch (error) {
                outputChannel.appendLine(`Dependency suggestion failed: ${String(error)}`);
              }
            }, 1000);
            dependencySuggestionDebounce.set(key, timer);
          }
        }
      }
    })
  );

  // Register code generation on save handler
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument(async document => {
      if (document.languageId !== 'proto') {
        return;
      }

      const config = vscode.workspace.getConfiguration('protobuf', document.uri);
      const generateOnSave = config.get<boolean>('codegen.generateOnSave', false);
      const legacyCompileOnSave = config.get<boolean>('protoc.compileOnSave', false);

      if (!generateOnSave && !legacyCompileOnSave) {
        return;
      }

      const tool = config.get<string>('codegen.tool', 'buf');

      if (tool === 'buf' && generateOnSave) {
        await runBufGenerate(document.uri, outputChannel);
      } else if (tool === 'protoc' || legacyCompileOnSave) {
        // Use existing protoc compilation via language server
        try {
          const result = (await client.sendRequest('protobuf/compileFile', { uri: document.uri.toString() })) as {
            success: boolean;
            stderr?: string;
            errors?: Array<{ file: string; line: number; column: number; message: string }>;
          };

          if (!result.success) {
            // Build detailed error message
            let errorDetail = '';
            if (result.errors && result.errors.length > 0) {
              errorDetail = result.errors
                .map(e => (e.file ? `${e.file}:${e.line}:${e.column}: ${e.message}` : e.message))
                .join('\n');
            } else if (result.stderr) {
              errorDetail = result.stderr.trim();
            }

            outputChannel.appendLine(`Protoc compilation failed: ${errorDetail || 'Unknown error'}`);
            outputChannel.show(true);
          }
        } catch (err) {
          outputChannel.appendLine(`Protoc compilation failed: ${err}`);
          outputChannel.show(true);
        }
      }
    })
  );

  outputChannel.appendLine('Protobuf Language Support is now active');
}

/**
 * Run buf generate for a proto file
 */
async function runBufGenerate(uri: vscode.Uri, outputChannel: vscode.OutputChannel): Promise<void> {
  // Find buf.yaml in the file's directory hierarchy
  let currentDir = path.dirname(uri.fsPath);
  let bufYamlDir: string | null = null;

  const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
  while (!workspaceFolder || isPathWithin(workspaceFolder.uri.fsPath, currentDir)) {
    if ((await fileExists(path.join(currentDir, 'buf.yaml'))) || (await fileExists(path.join(currentDir, 'buf.yml')))) {
      bufYamlDir = currentDir;
      break;
    }
    if (currentDir === path.dirname(currentDir)) {
      break;
    }
    currentDir = path.dirname(currentDir);
  }

  if (!bufYamlDir) {
    outputChannel.appendLine('No buf.yaml found, skipping buf generate');
    return;
  }

  // Check if buf.gen.yaml exists
  const bufGenPath = path.join(bufYamlDir, 'buf.gen.yaml');
  if (!(await fileExists(bufGenPath)) && !(await fileExists(path.join(bufYamlDir, 'buf.gen.yml')))) {
    outputChannel.appendLine('No buf.gen.yaml found, skipping buf generate');
    return;
  }

  const config = vscode.workspace.getConfiguration('protobuf', uri);
  const bufPath = config
    .get<string>('buf.path', 'buf')
    .replace(/\$\{workspaceFolder\}/g, workspaceFolder?.uri.fsPath || bufYamlDir)
    .replace(/\$\{env(?::|\.)([^}]+)\}/g, (_match, name: string) => process.env[name] || '');

  outputChannel.appendLine(`Running buf generate in ${bufYamlDir}...`);

  const { spawn } = await import('child_process');

  return new Promise(resolve => {
    const proc = spawn(bufPath, ['generate'], {
      cwd: bufYamlDir,
      shell: false,
    });

    let _stdout = '';
    let stderr = '';

    proc.stdout?.on('data', (data: Buffer) => {
      _stdout += data.toString('utf8');
    });

    proc.stderr?.on('data', (data: Buffer) => {
      stderr += data.toString('utf8');
    });

    proc.on('close', (code: number | null) => {
      if (code === 0) {
        outputChannel.appendLine('buf generate completed successfully');
      } else {
        outputChannel.appendLine(`buf generate failed with code ${code}`);
        if (stderr) {
          outputChannel.appendLine(stderr);
        }
      }
      resolve();
    });

    proc.on('error', (err: Error) => {
      outputChannel.appendLine(`buf generate error: ${err.message}`);
      resolve();
    });
  });
}

/**
 * Parse buf output for editions-related errors (optional/required labels)
 */
function parseEditionsErrors(
  stderr: string,
  cwd: string
): Array<{ filePath: string; line: number; fieldName: string; label: 'optional' | 'required' }> {
  const errors: Array<{ filePath: string; line: number; fieldName: string; label: 'optional' | 'required' }> = [];

  // Pattern: file.proto:43:9:field package.Message.field_name: label 'optional' is not allowed in editions
  const regex =
    /^([^:]+):(\d+):\d+:field\s+[\w.]+\.(\w+):\s+label\s+'(optional|required)'\s+is\s+not\s+allowed\s+in\s+editions/gm;

  let match;
  while ((match = regex.exec(stderr)) !== null) {
    const [, filePath, lineStr, fieldName, label] = match;
    const fullPath = path.isAbsolute(filePath!) ? filePath! : path.join(cwd, filePath!);
    errors.push({
      filePath: fullPath,
      line: parseInt(lineStr!, 10),
      fieldName: fieldName!,
      label: label as 'optional' | 'required',
    });
  }

  return errors;
}

/**
 * Fix editions errors by converting optional/required to features.field_presence
 */
async function fixEditionsErrors(
  errors: Array<{ filePath: string; line: number; fieldName: string; label: 'optional' | 'required' }>,
  outputChannel: vscode.OutputChannel
): Promise<void> {
  // Group errors by file
  const errorsByFile = new Map<string, Array<{ line: number; fieldName: string; label: 'optional' | 'required' }>>();

  for (const error of errors) {
    const existing = errorsByFile.get(error.filePath) || [];
    existing.push({ line: error.line, fieldName: error.fieldName, label: error.label });
    errorsByFile.set(error.filePath, existing);
  }

  for (const [filePath, fileErrors] of errorsByFile) {
    try {
      // Check if file exists
      if (!(await fileExists(filePath))) {
        outputChannel.appendLine(`  ERROR: File not found: ${filePath}`);
        throw new Error(`File not found: ${filePath}`);
      }

      let content = await readFile(filePath);
      const originalContent = content;
      const lines = content.split('\n');
      outputChannel.appendLine(`  Reading ${filePath} (${lines.length} lines)`);

      // Sort errors by line number in descending order to avoid index shifts
      fileErrors.sort((a, b) => b.line - a.line);

      let fixCount = 0;
      for (const error of fileErrors) {
        const lineIndex = error.line - 1;
        if (lineIndex >= 0 && lineIndex < lines.length) {
          const line = lines[lineIndex]!;
          outputChannel.appendLine(`  Line ${error.line}: "${line.substring(0, 60)}..."`);

          // Match: optional/required Type name = N; or optional/required Type name = N [options];
          const fieldMatch = line.match(/^(\s*)(optional|required)\s+(\S+)\s+(\w+)\s*=\s*(\d+)\s*(\[[^\]]*\])?\s*;/);
          if (fieldMatch) {
            const [, indent, , type, name, number, existingOptions] = fieldMatch;
            const presenceValue = error.label === 'optional' ? 'EXPLICIT' : 'LEGACY_REQUIRED';

            let newLine: string;
            if (existingOptions) {
              // Append to existing options
              const optionsContent = existingOptions.slice(1, -1).trim();
              newLine = `${indent!}${type!} ${name!} = ${number!} [${optionsContent}, features.field_presence = ${presenceValue}];`;
            } else {
              newLine = `${indent!}${type!} ${name!} = ${number!} [features.field_presence = ${presenceValue}];`;
            }

            lines[lineIndex] = newLine;
            fixCount++;
            outputChannel.appendLine(
              `  Fixed: ${filePath}:${error.line} - converted '${error.label}' to features.field_presence = ${presenceValue}`
            );
          } else {
            outputChannel.appendLine(
              `  WARNING: Line ${error.line} did not match expected pattern: "${line.substring(0, 80)}"`
            );
          }
        }
      }

      if (fixCount > 0) {
        content = lines.join('\n');
        if (content !== originalContent) {
          await writeFile(filePath, content);
          outputChannel.appendLine(`  Saved: ${filePath} (${fixCount} fixes applied)`);
        } else {
          outputChannel.appendLine(`  WARNING: No changes detected in ${filePath}`);
        }
      } else {
        outputChannel.appendLine(`  WARNING: No fixes applied to ${filePath}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to fix ${filePath}: ${msg}`);
    }
  }
}

export function deactivate(): Thenable<void> | undefined {
  if (!client) {
    return undefined;
  }
  return client.stop();
}
