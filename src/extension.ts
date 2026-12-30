/**
 * Protobuf Language Support Extension
 * Main entry point
 */

import * as vscode from 'vscode';
import * as path from 'path';
import type { LanguageClientOptions, ServerOptions } from 'vscode-languageclient/node';
import { LanguageClient, TransportKind, Trace, RevealOutputChannelOn } from 'vscode-languageclient/node';
import {
  DEBUG_PORT,
  OUTPUT_CHANNEL_NAME,
  REQUEST_METHODS,
  SERVER_IDS,
  SERVICE_COUNTS_NOTIFICATION,
} from './server/utils/constants';
import { explicitImports, parsePathMapping } from './server/utils/protoPaths';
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
import { readBufDependencies } from './client/registry/bufDependencies';
import { exportBufDependencies } from './client/registry/bufExport';
import { RegistryManager } from './client/registry/registryManager';
import { SaveStateTracker } from './client/formatting/saveState';
import { BinaryDecoderProvider } from './client/binary-decoder/binaryDecoder';
import { fileExists, readFile } from './client/utils/fsUtils';
import {
  bufPathSetting,
  chooseBufProject,
  findBufConfig,
  runBufCommand,
  configuredBufPath,
  writeBufDependencies,
} from './client/registry/bufProject';
import { formatErrorsForDisplay } from './client/commands/compile';
import { registerProtobufSidebar } from './client/sidebar/protobufSidebarProvider';
import {
  expandWorkspaceVariables,
  hasSymlinkedPathComponentSync,
  isInsideRoot,
  WorkspacePathFilter,
  workspaceSourceRoot,
} from './shared/workspaceFileDiscovery';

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

function cancelDependencySuggestion(key: string): void {
  const timer = dependencySuggestionDebounce.get(key);
  if (timer !== undefined) {
    clearTimeout(timer);
    dependencySuggestionDebounce.delete(key);
  }
}

function shouldForwardWorkspaceFileEvent(uri: vscode.Uri, importRoots: readonly string[]): boolean {
  if (uri.fsPath.endsWith('.proto') && importRoots.some(root => isInsideRoot(root, uri.fsPath))) {
    return true;
  }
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
    .map(pattern => expandWorkspaceVariables(pattern, rootDir).trim())
    .filter(Boolean);

  if (/\.(?:proto|textproto|pbtxt|prototxt)$/.test(uri.fsPath)) {
    const configured = config.get<unknown>('protoSrcsDir', '');
    const protoRoot = workspaceSourceRoot(rootDir, typeof configured === 'string' ? configured : '');
    if (!isInsideRoot(protoRoot, uri.fsPath)) {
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

  private importRoots: string[] = [];
  private readonly rawWatchers: vscode.FileSystemWatcher[] = [];
  private readonly configurationListener: vscode.Disposable;
  private readonly workspaceFoldersListener: vscode.Disposable;

  constructor() {
    this.rebuild();
    this.configurationListener = vscode.workspace.onDidChangeConfiguration(event => {
      if (
        event.affectsConfiguration('protobuf.protoSrcsDir') ||
        event.affectsConfiguration('protobuf.includes') ||
        event.affectsConfiguration('protobuf.protoc.options')
      ) {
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

  accepts(uri: vscode.Uri): boolean {
    return shouldForwardWorkspaceFileEvent(uri, this.importRoots);
  }

  private rebuild(): void {
    this.disposeRawWatchers();
    for (const pattern of this.getPatterns()) {
      const watcher = vscode.workspace.createFileSystemWatcher(pattern);
      watcher.onDidCreate(uri => {
        if (this.accepts(uri)) {
          this.createEmitter.fire(uri);
        }
      });
      watcher.onDidChange(uri => {
        if (this.accepts(uri)) {
          this.changeEmitter.fire(uri);
        }
      });
      watcher.onDidDelete(uri => {
        if (this.accepts(uri)) {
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
    const pattern = '**/*.{proto,textproto,pbtxt,prototxt}';
    const includes = new Set<string>();
    const sources = new Set<string>();
    for (const folder of folders) {
      const root = folder.uri.fsPath;
      const config = vscode.workspace.getConfiguration('protobuf', folder.uri);
      const configured = config.get<unknown>('protoSrcsDir', '');
      const source = workspaceSourceRoot(root, typeof configured === 'string' ? configured : '');
      if (source === path.resolve(root) || !hasSymlinkedPathComponentSync(root, source)) {
        sources.add(source);
      }
      for (const spec of explicitImports(root, config.get('includes'), config.get('protoc.options'))) {
        includes.add(path.resolve(parsePathMapping(spec)?.actual ?? spec));
      }
    }

    // Keep VS Code's default workspace watcher and its files.watcherExclude
    // behavior when no source scope has been set.
    const allSources = [...sources];
    const patterns: vscode.GlobPattern[] = folders.every(folder => sources.has(path.resolve(folder.uri.fsPath)))
      ? [pattern]
      : allSources.map(root => new vscode.RelativePattern(vscode.Uri.file(root), pattern));

    this.importRoots = [...includes];
    for (const root of includes) {
      const covered =
        allSources.some(parent => isInsideRoot(parent, root)) ||
        this.importRoots.some(parent => parent !== root && isInsideRoot(parent, root));
      if (!covered) {
        patterns.push(new vscode.RelativePattern(vscode.Uri.file(root), '**/*.proto'));
      }
    }
    return patterns;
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
        cancelDependencySuggestion(document.uri.toString());
      }
    })
  );
  context.subscriptions.push({ dispose: () => saveStateTracker.dispose() });

  // Initialize auto-detector for tools
  autoDetector = new AutoDetector(context, outputChannel);
  context.subscriptions.push(
    vscode.commands.registerCommand('protobuf.detectTools', async () => {
      try {
        await autoDetector.detectAndPrompt('manual');
      } catch (error) {
        vscode.window.showErrorMessage(`Tool detection failed: ${String(error)}`);
      }
    })
  );

  // Initialize dependency suggestion provider
  dependencySuggestionProvider = new DependencySuggestionProvider(outputChannel);
  context.subscriptions.push(
    vscode.commands.registerCommand('protobuf.suggestDependencies', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.languageId !== 'proto') {
        vscode.window.showWarningMessage('Open a .proto file to suggest dependencies.');
        return;
      }
      const { uri } = editor.document;
      cancelDependencySuggestion(uri.toString());
      try {
        const imports = await client.sendRequest<{ importPath: string; isResolved: boolean }[]>(
          REQUEST_METHODS.LIST_IMPORTS,
          { uri: uri.toString() }
        );
        const unresolved = imports.filter(item => !item.isResolved).map(item => item.importPath);
        await dependencySuggestionProvider.suggestDependencies(unresolved, uri, 'manual');
      } catch (error) {
        vscode.window.showErrorMessage(`Failed to suggest dependencies: ${String(error)}`);
      }
    })
  );

  // Run auto-detection on first proto file opened (delayed to avoid startup noise)
  const config = vscode.workspace.getConfiguration('protobuf');
  const autoDetectionPrompted = config.get<boolean>('autoDetection.prompted', false);
  if (!autoDetectionPrompted && config.get<boolean>('autoDetection.enabled', true)) {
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
    vscode.commands.registerCommand('protobuf.generateCode', (uri?: vscode.Uri) => codegenManager.generateCode(uri))
  );

  // Initialize schema diff manager
  schemaDiffManager = new SchemaDiffManager(outputChannel);
  context.subscriptions.push(
    vscode.commands.registerCommand('protobuf.diffSchema', (uri?: vscode.Uri) => schemaDiffManager.diffSchema(uri))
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
    vscode.commands.registerCommand('protobuf.addBufDependency', () => registryManager.addDependency())
  );

  // Register Binary Decoder Provider (gated by protobuf.binaryInspector.enabled inside the provider)
  context.subscriptions.push(BinaryDecoderProvider.register(context, outputChannel));

  // Register Protobuf Sidebar
  const sidebar = registerProtobufSidebar(context, betaFeaturesEnabled);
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

        const project = await chooseBufProject(vscode.window.activeTextEditor?.document.uri);
        if (!project) {
          return;
        }

        const { directory: createDir, root } = project;
        const existing = await findBufConfig(createDir, root);
        let directory = existing ? path.dirname(existing) : createDir;
        if (!existing) {
          const create = await vscode.window.showInformationMessage(
            `buf.yaml not found. Create one at '${createDir}' with dependency '${moduleName}'?`,
            'Create',
            'Choose Location',
            'Cancel'
          );

          if (create === 'Choose Location') {
            const selected = await vscode.window.showOpenDialog({
              canSelectFiles: false,
              canSelectFolders: true,
              canSelectMany: false,
              defaultUri: vscode.Uri.file(createDir),
              title: 'Select folder for buf.yaml',
            });
            if (!selected?.[0]) {
              return;
            }
            directory = selected[0].fsPath;
          } else if (create !== 'Create') {
            return;
          }
        }
        try {
          const { file, changed } = await writeBufDependencies(directory, [moduleName], !existing);
          if (!changed) {
            vscode.window.showInformationMessage('Dependency already present in ' + path.basename(file));
            return;
          }
          outputChannel.appendLine('Added ' + moduleName + ' to ' + file);
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: 'Adding dependency ' + moduleName,
              cancellable: false,
            },
            () => runBufCommand(directory, ['dep', 'update'], outputChannel, { fixEditions: true })
          );
          vscode.window.showInformationMessage('Added dependency ' + moduleName + ' and updated buf.lock');
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          outputChannel.appendLine(message);
          vscode.window.showErrorMessage('Failed to update Buf dependencies. ' + message);
        }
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

      const bufYamlPath = await findBufConfig(path.dirname(editor.document.uri.fsPath), workspaceFolder.uri.fsPath);
      if (!bufYamlPath) {
        vscode.window.showWarningMessage('No buf.yaml found in the file hierarchy. Create a buf.yaml first.');
        return;
      }

      const bufYamlDir = path.dirname(bufYamlPath);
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
      try {
        const executable = configuredBufPath(editor.document.uri);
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
        const expandedPath = expandWorkspaceVariables(includePath, workspaceFolderPath);
        return expandedPath === absoluteOutputPath;
      });

      if (isAlreadyConfigured) {
        vscode.window.showInformationMessage(
          `Exported ${deps.length} buf dependencies to ${outputDir}/. Path is already configured in "protobuf.includes".`
        );
      } else {
        // Use ${workspaceFolder} variable in suggested path if possible for better portability
        const suggestedPath = isInsideRoot(workspaceFolderPath, absoluteOutputPath)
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
                const expandedPath = expandWorkspaceVariables(includePath, workspaceFolderPath);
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
        // Only VS Code knows whether "buf" came from the manifest or was
        // explicitly selected. Pass the same setting used by client commands.
        configuration: async (params, token, next) => {
          const values = await next(params, token);
          if (!Array.isArray(values)) {
            return values;
          }
          return values.map((value, index) => {
            const item = params.items[index];
            if (item?.section !== 'protobuf' || value?.buf?.path !== 'buf') {
              return value;
            }
            const executable = bufPathSetting(item.scopeUri ? vscode.Uri.parse(item.scopeUri) : undefined);
            return { ...value, buf: { ...value.buf, path: executable } };
          });
        },
        didChangeWatchedFile: async (event, next) => {
          if (protoFileWatcher.accepts(vscode.Uri.parse(event.uri))) {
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

  let verboseLogging = false;
  const updateTrace = async () => {
    verboseLogging = vscode.workspace.getConfiguration('protobuf').get<boolean>('debug.verboseLogging', false);
    try {
      await client.setTrace(verboseLogging ? Trace.Verbose : Trace.Off);
    } catch (error) {
      outputChannel.appendLine(`Failed to update language client tracing: ${String(error)}`);
    }
  };

  client.onDidChangeState(e => {
    outputChannel.appendLine(`Client state changed: ${e.oldState} -> ${e.newState}`);
  });

  client.onNotification(SERVICE_COUNTS_NOTIFICATION, ({ counts }: { counts: [string, number][] }) => {
    sidebar.setServiceCounts(counts);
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
    if (!verboseLogging) {
      return;
    }
    const msg = params.verbose || params.message || '(trace message without content)';
    outputChannel.appendLine(`server trace: ${msg}`);
  });

  // Start the client (also starts the server) and wait for it to be ready
  try {
    await client.start();
    outputChannel.appendLine('Language server started successfully');
    // The language client resets tracing at startup and on every configuration
    // or log-level event. Apply the extension preference after its listeners.
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration(updateTrace),
      outputChannel.onDidChangeLogLevel(updateTrace)
    );
    await updateTrace();

    // Initialize Tree-sitter parser (if enabled)
    try {
      const wasmPath = path.join(context.extensionPath, 'dist', 'tree-sitter', 'tree-sitter-proto.wasm');
      const result = await client.sendRequest<{ success: boolean; error?: string }>('protobuf/initTreeSitter', {
        wasmPath,
      });
      if (!result?.success) {
        throw new Error(result?.error || 'The server did not confirm parser initialization.');
      }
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

        // A later diagnostics update supersedes even a previously scheduled prompt.
        const key = uri.toString();
        cancelDependencySuggestion(key);
        if (unresolvedImports.length > 0) {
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
    })
  );

  // Register code generation on save handler
  const savedVersions = new WeakMap<vscode.TextDocument, object>();
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument(async document => {
      if (document.languageId !== 'proto') {
        return;
      }

      const version = document.version;
      const save = {};
      savedVersions.set(document, save);
      const isCurrent = () =>
        !document.isClosed && document.version === version && savedVersions.get(document) === save;
      const config = vscode.workspace.getConfiguration('protobuf', document.uri);
      const generateOnSave = config.get<boolean>('codegen.generateOnSave', false);
      const legacyCompileOnSave = config.get<boolean>('protoc.compileOnSave', false);

      if (!generateOnSave && !legacyCompileOnSave) {
        return;
      }

      const tool = config.get<string>('codegen.tool', 'buf');

      if (tool === 'buf' && generateOnSave) {
        try {
          await runBufGenerate(document.uri, outputChannel, isCurrent);
        } catch (error) {
          if (isCurrent()) {
            outputChannel.appendLine(
              'buf generate failed. ' + (error instanceof Error ? error.message : String(error))
            );
            outputChannel.show(true);
          }
        }
      } else if (tool === 'protoc' || legacyCompileOnSave) {
        // Use existing protoc compilation via language server
        try {
          const result = (await client.sendRequest('protobuf/compileFile', { uri: document.uri.toString() })) as {
            success: boolean;
            stderr?: string;
            errors?: Array<{
              file: string;
              line: number;
              column: number;
              message: string;
              severity: 'error' | 'warning';
            }>;
          };

          if (!result.success && isCurrent()) {
            const errorDetail = formatErrorsForDisplay(result);
            outputChannel.appendLine(`Protoc compilation failed: ${errorDetail || 'Unknown error'}`);
            outputChannel.show(true);
          }
        } catch (err) {
          if (isCurrent()) {
            outputChannel.appendLine(`Protoc compilation failed: ${err}`);
            outputChannel.show(true);
          }
        }
      }
    })
  );

  outputChannel.appendLine('Protobuf Language Support is now active');
}

/**
 * Run buf generate for a proto file
 */
async function runBufGenerate(
  uri: vscode.Uri,
  outputChannel: vscode.OutputChannel,
  isCurrent: () => boolean
): Promise<void> {
  const root = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;
  const bufConfig = await findBufConfig(path.dirname(uri.fsPath), root);
  if (!bufConfig) {
    outputChannel.appendLine('No buf.yaml found, skipping buf generate');
    return;
  }

  const bufYamlDir = path.dirname(bufConfig);
  const args = ['generate'];
  if (path.basename(bufConfig) === 'buf.yml') {
    args.push('--config', 'buf.yml');
  }
  if (!(await fileExists(path.join(bufYamlDir, 'buf.gen.yaml')))) {
    if (!(await fileExists(path.join(bufYamlDir, 'buf.gen.yml')))) {
      outputChannel.appendLine('No buf.gen.yaml found, skipping buf generate');
      return;
    }
    args.push('--template', 'buf.gen.yml');
  }
  if (!isCurrent()) {
    return;
  }
  await runBufCommand(bufYamlDir, args, outputChannel, { resource: uri });
  if (isCurrent()) {
    outputChannel.appendLine('buf generate completed successfully');
  }
}

export function deactivate(): Thenable<void> | undefined {
  if (!client) {
    return undefined;
  }
  return client.stop();
}
