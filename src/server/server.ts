/**
 * Protocol Buffers Language Server
 * Main server implementation
 */

import type {
  InitializeParams,
  InitializeResult,
  CompletionItem,
  TextDocumentPositionParams,
  DefinitionParams,
  ReferenceParams,
  DocumentFormattingParams,
  DocumentRangeFormattingParams,
  HoverParams,
  DocumentSymbolParams,
  WorkspaceSymbolParams,
  FoldingRangeParams,
  FoldingRange,
  Diagnostic,
  DidChangeWatchedFilesParams,
  RenameParams,
  PrepareRenameParams,
  CodeActionParams,
  CodeAction,
} from 'vscode-languageserver/node';
import {
  createConnection,
  TextDocuments,
  ProposedFeatures,
  DidChangeConfigurationNotification,
  DiagnosticSeverity,
  CodeActionKind,
  FileChangeType,
} from 'vscode-languageserver/node';

import * as fs from 'fs';
import { URI } from 'vscode-uri';

import { TextDocument } from 'vscode-languageserver-textdocument';

// Core functionality
import type {
  MessageDefinition,
  EnumDefinition,
  ProtoFile,
  Range as AstRange,
  OptionStatement,
  FieldOption,
  GroupFieldDefinition,
  ExtendDefinition,
} from './core/ast';

// Providers and services are now managed through ProviderRegistry

// Utilities
import { logger, LogLevel } from './utils/logger';
import {
  REQUEST_METHODS,
  SERVICE_COUNTS_NOTIFICATION,
  isTextProtoDocument,
  isTextProtoUri,
  DIAGNOSTIC_SOURCE,
  ERROR_CODES,
  TIMING,
  DEFAULT_POSITIONS,
} from './utils/constants';
import { normalizePath, getErrorMessage, isPathInDirectory } from './utils/utils';
import type { Settings } from './utils/types';
import { defaultSettings } from './utils/types';
import {
  scanWorkspaceForProtoFiles,
  scanImportPaths,
  reconcileWorkspaceFiles,
  isFileInWorkspaceScope,
} from './utils/workspace';
import { configureProtoc, updateProvidersWithSettings, resolveSettings } from './utils/configManager';
import { ContentHashCache, simpleHash } from './utils/cache';
import { ProviderRegistry } from './utils/providerRegistry';
import { refreshDocumentAndImports } from './utils/documentRefresh';
import {
  handleCompletion,
  handleHover,
  handleDefinition,
  handleReferences,
  handleDocumentFormatting,
  handleRangeFormatting,
  handleDocumentSymbols,
  handleWorkspaceSymbols,
  handleCodeLens,
  handleDocumentLinks,
  handlePrepareRename,
  handleRename,
  handleCodeActions,
  handleSemanticTokensFull,
  handleInlayHints,
} from './handlers';
import { getFoldingRanges } from './providers/folding';
import { ProtocCompiler } from './services/protoc';
import { bufConfigProvider } from './services/bufConfig';

// Initialization helpers
import { discoverWellKnownIncludePath, preloadGoogleWellKnownProtos } from './initialization';
import { getServerCapabilities } from './initialization';

// Shared types
import type { SchemaGraphRequest } from '../shared/schemaGraph';

// Create connection and document manager
const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

// Initialize logger - will be updated when settings are loaded
logger.initialize(connection, LogLevel.INFO, false);

// Capture unexpected errors so the server doesn't silently die
process.on('uncaughtException', err => {
  logger.errorWithContext('Uncaught exception', { error: err });
});

process.on('unhandledRejection', reason => {
  logger.errorWithContext('Unhandled rejection', { error: reason });
});

// Create provider registry (manages all providers and their lifecycle)
const providers = new ProviderRegistry();

// Configuration
let hasConfigurationCapability = false;
let hasWorkspaceFoldersCapability = false;
let wellKnownCacheDir: string | undefined;

// Try to find real well-known proto includes (protoc install) so navigation
// can open the actual files; fall back to bundled stubs if not found.
const wellKnownIncludePath = discoverWellKnownIncludePath();

// Initialization options from client will set wellKnownCacheDir later; we still
// seed import paths with discovered include early.
if (wellKnownIncludePath) {
  providers.analyzer.setImportPaths([wellKnownIncludePath]);
}

let globalSettings: Settings = defaultSettings;
let workspaceFolders: string[] = [];
let protoSrcsDir: string = '';
let workspaceIgnorePatterns: string[] = [];
let independentImportRoots: string[] = [];
let dependencyRoots: string[] = [];
let folderSettings = new Map<string, Settings['protobuf']>();
let discoverySignature = '';
let configurationRevision = 0;
// Discovery belongs to the workspace, not a particular configuration request.
// An empty set requests a scan; removed roots also need reconciliation.
let pendingWorkspaceScan: Set<string> | undefined;

// Cache for parsed files to avoid re-parsing unchanged content
const parsedFileCache = new ContentHashCache<ProtoFile>();

type ParserPreference = 'tree-sitter' | 'legacy';

function resolveParserPreference(config: Settings['protobuf']): ParserPreference {
  if (config.parser === 'legacy') {
    return 'legacy';
  }
  if (config.parser === 'tree-sitter') {
    return 'tree-sitter';
  }

  const experimental = (config as { experimental?: { parser?: ParserPreference; useTreeSitter?: boolean } })
    .experimental;
  if (experimental?.parser === 'legacy' || experimental?.parser === 'tree-sitter') {
    return experimental.parser;
  }

  if (typeof experimental?.useTreeSitter === 'boolean') {
    return experimental.useTreeSitter ? 'tree-sitter' : 'legacy';
  }

  return 'tree-sitter';
}

function applyEditorSettings(config: Settings['protobuf']): void {
  providers.hover.updateSettings(config.hover);
  providers.completion.updateSettings(config.completion, config.renumber.autoSuggestNext);
}

function getOpenContents(): Map<string, string> {
  return new Map(
    documents
      .all()
      .filter(document => !isTextProtoDocument(document))
      .map(document => [document.uri, document.getText()])
  );
}

// Send a complete snapshot on discovery or when service totals change. Ordinary
// edits inspect only the affected files and require no extra client requests.
const serviceCounts = new Map<string, number>();
function updateServiceCounts(uris?: Iterable<string>): void {
  let changed = !uris;
  if (!uris) {
    serviceCounts.clear();
  }
  for (const uri of uris ?? providers.analyzer.getAllFiles().keys()) {
    const count = providers.analyzer.getFile(uri)?.services.length ?? 0;
    if ((serviceCounts.get(uri) ?? 0) === count) {
      continue;
    }
    changed = true;
    if (count) {
      serviceCounts.set(uri, count);
    } else {
      serviceCounts.delete(uri);
    }
  }
  if (changed) {
    void connection.sendNotification(SERVICE_COUNTS_NOTIFICATION, { counts: Array.from(serviceCounts) });
  }
}

function rescanWorkspaceFiles(previousRoots: string[] = []): void {
  providers.analyzer.resetProtoRoots();
  const openContents = getOpenContents();
  const discoveredUris = scanWorkspaceForProtoFiles(
    workspaceFolders,
    providers.parser,
    providers.analyzer,
    protoSrcsDir,
    workspaceIgnorePatterns,
    openContents,
    folderSettings
  );
  scanImportPaths(dependencyRoots, providers.parser, providers.analyzer, openContents, discoveredUris);
  // The scan used current editor contents. Reuse those parse trees for open
  // documents and imports instead of immediately parsing them a second time.
  for (const [uri, text] of openContents) {
    const file = discoveredUris.has(uri) && providers.analyzer.getFile(uri);
    if (file) {
      parsedFileCache.set(uri, file, simpleHash(text));
    }
  }
  for (const uri of openContents.keys()) {
    discoveredUris.add(uri);
    refreshDocumentAndImports(uri, documents, providers.parser, providers.analyzer, parsedFileCache);
  }
  const removedUris = reconcileWorkspaceFiles(
    [...workspaceFolders, ...dependencyRoots, ...previousRoots],
    discoveredUris,
    providers.analyzer,
    independentImportRoots.filter(root => root === wellKnownIncludePath || root === wellKnownCacheDir)
  );
  for (const uri of removedUris) {
    parsedFileCache.delete(uri);
  }
  updateServiceCounts();
  logger.info(`Workspace reconciliation complete: ${discoveredUris.size} discovered, ${removedUris.length} removed`);
}

connection.onInitialize((params: InitializeParams): InitializeResult => {
  const capabilities = params.capabilities;

  hasConfigurationCapability = !!(capabilities.workspace && !!capabilities.workspace.configuration);
  hasWorkspaceFoldersCapability = !!capabilities.workspace?.workspaceFolders;

  // Capture cache path from client initialization options
  const initOpts = params.initializationOptions as { wellKnownCachePath?: string } | undefined;
  if (initOpts?.wellKnownCachePath) {
    wellKnownCacheDir = initOpts.wellKnownCachePath;
  }

  // Store workspace folders for scanning
  if (params.workspaceFolders) {
    workspaceFolders = params.workspaceFolders.map((folder: { uri: string; name: string }) =>
      normalizePath(URI.parse(folder.uri).fsPath)
    );
  } else if (params.rootUri) {
    workspaceFolders = [normalizePath(URI.parse(params.rootUri).fsPath)];
  } else if (params.rootPath) {
    workspaceFolders = [normalizePath(params.rootPath)];
  }

  // Set workspace roots for providers
  providers.setWorkspaceRoots(workspaceFolders);

  // If cache dir is available, add it to import paths so built-in files can be resolved
  const importPaths: string[] = [];
  if (wellKnownIncludePath) {
    importPaths.push(wellKnownIncludePath);
  }
  if (wellKnownCacheDir) {
    importPaths.push(wellKnownCacheDir);
  }
  if (importPaths.length > 0) {
    providers.analyzer.setImportPaths(importPaths);
  }
  independentImportRoots = importPaths;

  // Preload Google well-known protos after we know cache/include paths so
  // go-to-definition uses real file URIs where possible.
  preloadGoogleWellKnownProtos(wellKnownIncludePath, providers.parser, providers.analyzer, wellKnownCacheDir);

  return getServerCapabilities();
});

connection.onExit(() => {
  logger.info('Language server process exiting');
});

connection.onInitialized(async () => {
  if (hasWorkspaceFoldersCapability) {
    connection.workspace.onDidChangeWorkspaceFolders(async event => {
      const removed = new Set(event.removed.map(folder => normalizePath(URI.parse(folder.uri).fsPath)));
      pendingWorkspaceScan ??= new Set();
      for (const root of removed) {
        pendingWorkspaceScan.add(root);
      }
      workspaceFolders = workspaceFolders.filter(folder => !removed.has(folder));
      for (const folder of event.added) {
        const uri = URI.parse(folder.uri);
        const root = normalizePath(uri.fsPath);
        if (uri.scheme === 'file' && !workspaceFolders.includes(root)) {
          workspaceFolders.push(root);
        }
      }
      providers.setWorkspaceRoots(workspaceFolders);
      await handleConfigurationChange({ settings: globalSettings });
    });
  }
  if (hasConfigurationCapability) {
    connection.client.register(DidChangeConfigurationNotification.type, undefined);
  }
  pendingWorkspaceScan ??= new Set();
  await handleConfigurationChange({ settings: globalSettings });
});

// Handle Tree-sitter initialization request
connection.onRequest('protobuf/initTreeSitter', async (params: { wasmPath: string }) => {
  try {
    const { initTreeSitterParser } = await import('./core/treeSitterParser');
    await initTreeSitterParser(params.wasmPath);
    logger.info(`Tree-sitter parser initialized with wasmPath: ${params.wasmPath}`);

    // Initialize Tree-sitter in parser factory
    providers.parser.initializeTreeSitter();
    providers.setUseTreeSitter(resolveParserPreference(globalSettings.protobuf) === 'tree-sitter');
    parsedFileCache.clear();
    rescanWorkspaceFiles();
    documents.all().forEach(validateDocument);

    return { success: true };
  } catch (error) {
    logger.errorWithContext('Failed to initialize Tree-sitter parser', { error });
    return { success: false, error: String(error) };
  }
});

// Handle file changes from workspace file watcher
connection.onDidChangeWatchedFiles(async (params: DidChangeWatchedFilesParams) => {
  let needsRevalidation = false;
  let hasFileRenameOrDelete = false;
  let hasBufConfigChange = false;
  let hasWorkspaceDiscoveryChange = false;

  for (const change of params.changes) {
    const uri = change.uri;

    if (uri.endsWith('/.gitignore') || uri.endsWith('\\.gitignore')) {
      hasWorkspaceDiscoveryChange = true;
      needsRevalidation = true;
      logger.verboseWithContext('Git ignore file changed', { uri, type: change.type });
    }

    // Check if this is a buf config file change
    if (
      uri.endsWith('buf.yaml') ||
      uri.endsWith('buf.yml') ||
      uri.endsWith('buf.work.yaml') ||
      uri.endsWith('buf.work.yml') ||
      uri.endsWith('buf.lock')
    ) {
      hasBufConfigChange = true;
      needsRevalidation = true;
      logger.verboseWithContext('Buf config file changed', { uri, type: change.type });
    }

    if (uri.endsWith('.proto')) {
      if (documents.get(uri)) {
        // The editor owns open contents, including when the on-disk file changes
        // or disappears. Revalidate dependants using that buffer, not disk.
        hasFileRenameOrDelete ||= change.type !== FileChangeType.Changed;
        needsRevalidation = true;
        continue;
      }
      // Events queued before an exclusion or workspace change can arrive
      // after the index has been reconciled. Preserve known dependencies
      // loaded on demand, but only discover new files inside the active scope.
      if (
        change.type !== FileChangeType.Deleted &&
        !providers.analyzer.getFile(uri) &&
        !isFileInWorkspaceScope(
          uri,
          workspaceFolders,
          independentImportRoots,
          protoSrcsDir,
          workspaceIgnorePatterns,
          folderSettings
        )
      ) {
        continue;
      }
      needsRevalidation = true;
      if (change.type === FileChangeType.Deleted) {
        hasFileRenameOrDelete = true;
        providers.analyzer.removeFile(uri);
        parsedFileCache.delete(uri);
        logger.verboseWithContext('File deleted, removed from cache and analyzer', { uri });
      } else if (change.type === FileChangeType.Created) {
        // A new file was created - this could be part of a rename operation
        hasFileRenameOrDelete = true;
        // File created - try to read and parse it
        try {
          const filePath = URI.parse(uri).fsPath;
          const content = fs.readFileSync(filePath, 'utf-8');
          const contentHash = simpleHash(content);

          const file = providers.parser.parse(content, uri);
          parsedFileCache.set(uri, file, contentHash);
          providers.analyzer.updateFile(uri, file);
          logger.verboseWithContext('File created, parsed and cached', { uri });
        } catch (error) {
          parsedFileCache.delete(uri);
          logger.verboseWithContext('Failed to parse created file', { uri, error });
        }
      } else {
        // File changed - try to read and parse it
        try {
          const filePath = URI.parse(uri).fsPath;
          const content = fs.readFileSync(filePath, 'utf-8');
          const contentHash = simpleHash(content);

          // Check cache first
          const cachedFile = parsedFileCache.get(uri, contentHash);
          if (!cachedFile) {
            const file = providers.parser.parse(content, uri);
            parsedFileCache.set(uri, file, contentHash);
            providers.analyzer.updateFile(uri, file);
            logger.verboseWithContext('File changed, parsed and cached', { uri });
          } else {
            providers.analyzer.updateFile(uri, cachedFile);
            logger.verboseWithContext('File changed but content unchanged, using cache', { uri });
          }
        } catch (error) {
          // Clear cache on error
          parsedFileCache.delete(uri);
          logger.verboseWithContext('Failed to parse watched file change', {
            uri,
            error,
          });
        }
      }
    }
  }

  if (hasBufConfigChange) {
    // Module roots are derived from Buf configuration and cached per file.
    // Recompute includes as well as file roots, even for unchanged buffers.
    bufConfigProvider.clearCache();
    applyConfiguration(globalSettings, true);
    return;
  }
  if (hasWorkspaceDiscoveryChange) {
    rescanWorkspaceFiles();
  } else if (needsRevalidation) {
    updateServiceCounts(params.changes.map(change => change.uri));
  }

  // Clear import resolution cache on file renames/deletes to force re-resolution
  if (hasFileRenameOrDelete) {
    providers.analyzer.clearImportResolutionCache();
    logger.verboseWithContext('Cleared import resolution cache due to file rename/delete', {});
  }

  // Re-validate all open documents when files change (handles renames, deletions, etc.)
  if (needsRevalidation) {
    documents.all().forEach(validateDocument);
  }
});

async function handleConfigurationChange(change: { settings: unknown }): Promise<void> {
  const revision = ++configurationRevision;
  let configured = change.settings;
  const scoped = new Map<string, unknown>();
  if (hasConfigurationCapability) {
    try {
      // A .code-workspace with one folder still has resource-specific overrides.
      const onlyRoot = workspaceFolders.length === 1 && workspaceFolders[0];
      configured = await connection.workspace.getConfiguration({
        scopeUri: onlyRoot ? URI.file(onlyRoot).toString() : undefined,
        section: 'protobuf',
      });
      if (workspaceFolders.length > 1 && revision === configurationRevision) {
        const roots = [...workspaceFolders];
        const perFolder = await connection.workspace.getConfiguration(
          roots.map(root => ({ scopeUri: URI.file(root).toString(), section: 'protobuf' }))
        );
        if (Array.isArray(perFolder)) {
          roots.forEach((root, index) => scoped.set(root, perFolder[index]));
        }
      }
    } catch {
      // The notification still supplies usable overrides if the request fails.
    }
  }
  if (revision !== configurationRevision) {
    return;
  }

  const config = resolveSettings(configured);
  folderSettings = new Map([...scoped].map(([root, settings]) => [root, resolveSettings(settings, config).protobuf]));
  applyConfiguration(config);
}

function applyConfiguration(config: Settings, forceDiscovery = false): void {
  const previousImportPaths = providers.analyzer.getImportPaths();
  globalSettings = config;
  applyEditorSettings(globalSettings.protobuf);
  const settings = updateProvidersWithSettings(
    globalSettings,
    providers.diagnostics,
    providers.formatter,
    providers.renumber,
    providers.analyzer,
    providers.protoc,
    providers.breaking,
    providers.externalLinter,
    providers.clangFormat,
    wellKnownIncludePath,
    wellKnownCacheDir,
    workspaceFolders,
    providers.codeActions,
    folderSettings
  );
  protoSrcsDir = globalSettings.protobuf.protoSrcsDir;
  workspaceIgnorePatterns = globalSettings.protobuf.workspace.ignorePatterns;
  const parserPreference = resolveParserPreference(globalSettings.protobuf);
  providers.setUseTreeSitter(parserPreference === 'tree-sitter');
  logger.info(`Parser selection updated: ${parserPreference}`);

  dependencyRoots = settings.includePaths;
  const importPaths = providers.analyzer.getImportPaths();
  independentImportRoots = importPaths.filter(
    root => root === wellKnownIncludePath || root === wellKnownCacheDir || dependencyRoots.includes(root)
  );
  // A preference such as hover visibility should never reparse every dependency.
  const signature = JSON.stringify([
    parserPreference,
    importPaths,
    dependencyRoots,
    protoSrcsDir,
    workspaceIgnorePatterns,
    [...folderSettings].map(([root, scoped]) => [root, scoped.protoSrcsDir, scoped.workspace.ignorePatterns]),
  ]);
  if (forceDiscovery || pendingWorkspaceScan || discoverySignature !== signature) {
    discoverySignature = signature;
    parsedFileCache.clear();
    rescanWorkspaceFiles([...previousImportPaths, ...(pendingWorkspaceScan ?? [])]);
    pendingWorkspaceScan = undefined;
  }
  documents.all().forEach(validateDocument);
}

connection.onDidChangeConfiguration(change => handleConfigurationChange(change));

// Each document needs its own timer and validation identity: activity in one
// editor must not cancel another, or let an older async result replace new errors.
const validationTimers = new Map<string, ReturnType<typeof setTimeout>>();
const validationRuns = new Map<string, object>();
// An interactive request can refresh the index without cancelling diagnostics.
// Only hash and parse a pending document once per edit.
const pendingRefresh = new Set<string>();

function cancelValidation(uri: string): void {
  const timer = validationTimers.get(uri);
  if (timer !== undefined) {
    clearTimeout(timer);
    validationTimers.delete(uri);
  }
  validationRuns.delete(uri);
}

// Document events
documents.onDidChangeContent((change: { document: TextDocument }) => {
  const { document } = change;
  cancelValidation(document.uri);
  if (isTextProtoDocument(document)) {
    return;
  }
  pendingRefresh.add(document.uri);
  validationTimers.set(
    document.uri,
    setTimeout(() => {
      // Index the new schema before looking for importers, including files
      // that could not resolve the import before this document opened.
      void validateDocument(document);
      for (const other of documents.all()) {
        if (other.uri === document.uri || validationTimers.has(other.uri)) {
          continue;
        }
        // A removed import can also make a declaration in another open file unused.
        if (
          globalSettings.protobuf.diagnostics.unusedSymbols ||
          providers.analyzer.getVisibleFileUris(other.uri).includes(document.uri)
        ) {
          void validateDocument(other);
        }
      }
    }, TIMING.VALIDATION_DEBOUNCE_MS)
  );
});

documents.onDidClose((event: { document: TextDocument }) => {
  const uri = event.document.uri;
  if (isTextProtoDocument(event.document)) {
    return;
  }
  cancelValidation(uri);
  pendingRefresh.delete(uri);
  parsedFileCache.delete(uri);
  // Closing an editor can discard unsaved changes. Keep only the saved schema
  // in the index, and remove closed files that are no longer in discovery scope.
  try {
    if (
      !isFileInWorkspaceScope(
        uri,
        workspaceFolders,
        independentImportRoots,
        protoSrcsDir,
        workspaceIgnorePatterns,
        folderSettings
      )
    ) {
      providers.analyzer.removeFile(uri);
    } else {
      const text = fs.readFileSync(URI.parse(uri).fsPath, 'utf8');
      const file = providers.parser.parse(text, uri);
      parsedFileCache.set(uri, file, simpleHash(text));
      providers.analyzer.updateFile(uri, file);
    }
  } catch {
    providers.analyzer.removeFile(uri);
  }
  providers.analyzer.clearImportResolutionCache();
  updateServiceCounts([uri]);
  connection.sendDiagnostics({ uri, diagnostics: [] });
  for (const document of documents.all()) {
    if (document.uri !== uri) {
      void validateDocument(document);
    }
  }
});

function refreshPendingDocuments(): void {
  if (!pendingRefresh.size) {
    return;
  }
  const touched = new Set<string>();
  for (const uri of pendingRefresh) {
    const refreshed = refreshDocumentAndImports(uri, documents, providers.parser, providers.analyzer, parsedFileCache);
    for (const indexed of refreshed) {
      pendingRefresh.delete(indexed);
      touched.add(indexed);
    }
  }
  updateServiceCounts(touched);
}

async function validateDocument(document: TextDocument): Promise<void> {
  if (isTextProtoDocument(document)) {
    return;
  }
  refreshPendingDocuments();
  const text = document.getText();
  const uri = document.uri;
  const version = document.version;
  cancelValidation(uri);
  const run = {};
  validationRuns.set(uri, run);
  const isCurrent = (): boolean =>
    validationRuns.get(uri) === run && documents.get(uri) === document && document.version === version;
  const publish = (diagnostics: Diagnostic[]): void => {
    if (isCurrent()) {
      connection.sendDiagnostics({ uri, version, diagnostics });
    }
  };
  const startTime = Date.now();

  try {
    // Check cache first
    const contentHash = simpleHash(text);
    const cachedFile = parsedFileCache.get(uri, contentHash);

    let file: ProtoFile;
    if (!cachedFile) {
      // Cache miss - parse the document
      logger.verboseWithContext('Cache miss, parsing document', { uri });
      file = providers.parser.parse(text, uri);
      parsedFileCache.set(uri, file, contentHash);
    } else {
      file = cachedFile;
      logger.verboseWithContext('Using cached parse result', { uri });
    }

    pendingRefresh.delete(uri);
    // Importer diagnostics can change even when their own syntax tree hasn't.
    if (providers.analyzer.getFile(uri) !== file) {
      providers.analyzer.updateFile(uri, file);
      updateServiceCounts([uri]);
    }

    if (!globalSettings.protobuf.diagnostics.enabled) {
      logger.verboseWithContext('Diagnostics disabled via settings, skipping publish', { uri });
      publish([]);
      return;
    }

    // Run built-in diagnostics only if useBuiltIn is enabled
    let diagnostics: Diagnostic[] = [];
    if (globalSettings.protobuf.diagnostics.useBuiltIn !== false) {
      diagnostics = await providers.diagnostics.validate(uri, file, providers, text);
    } else {
      logger.verboseWithContext('Built-in diagnostics disabled, skipping AST validation', { uri });
    }

    const duration = Date.now() - startTime;
    logger.verboseWithContext('Document validation complete', {
      uri,
      diagnosticsCount: diagnostics.length,
      duration,
    });

    publish(diagnostics);
  } catch (error) {
    if (!isCurrent()) {
      return;
    }
    // Clear cache entry on parse error
    parsedFileCache.delete(uri);

    logger.errorWithContext('Document validation failed', {
      uri,
      error,
    });

    // Only send parse error as diagnostic if built-in diagnostics are enabled
    if (globalSettings.protobuf.diagnostics.enabled && globalSettings.protobuf.diagnostics.useBuiltIn !== false) {
      const diagnostics: Diagnostic[] = [
        {
          severity: DiagnosticSeverity.Error,
          range: {
            start: { line: DEFAULT_POSITIONS.ERROR_START_LINE, character: DEFAULT_POSITIONS.ERROR_START_CHAR },
            end: { line: DEFAULT_POSITIONS.ERROR_START_LINE, character: DEFAULT_POSITIONS.ERROR_END_CHAR },
          },
          message: `Parse error: ${getErrorMessage(error)}`,
          source: DIAGNOSTIC_SOURCE,
          code: ERROR_CODES.PARSE_ERROR,
        },
      ];
      publish(diagnostics);
    } else {
      // Clear diagnostics when built-in is disabled
      publish([]);
    }
  }
}

// Text-format files contain message data. They share formatting and folding
// with schemas, but must never receive schema edits or enter the symbol index.
function isDataDocument(uri: string): boolean {
  const doc = documents.get(uri);
  return doc ? isTextProtoDocument(doc) : isTextProtoUri(uri);
}

// Completion
connection.onCompletion((params: TextDocumentPositionParams): CompletionItem[] => {
  if (isDataDocument(params.textDocument.uri)) {
    return [];
  }
  refreshPendingDocuments();
  return handleCompletion(params, documents, providers.completion);
});

// Hover
connection.onHover((params: HoverParams) => {
  if (isDataDocument(params.textDocument.uri)) {
    return null;
  }
  refreshPendingDocuments();
  return handleHover(params, documents, providers.hover);
});

// Definition
connection.onDefinition((params: DefinitionParams) => {
  if (isDataDocument(params.textDocument.uri)) {
    return null;
  }
  refreshPendingDocuments();
  return handleDefinition(
    params,
    documents,
    providers.definition,
    providers.parser,
    providers.analyzer,
    parsedFileCache
  );
});

// References
connection.onReferences((params: ReferenceParams) => {
  if (isDataDocument(params.textDocument.uri)) {
    return [];
  }
  refreshPendingDocuments();
  return handleReferences(params, documents, providers.references);
});

// Document Symbols
connection.onDocumentSymbol((params: DocumentSymbolParams) => {
  if (isDataDocument(params.textDocument.uri)) {
    return [];
  }
  refreshPendingDocuments();
  return handleDocumentSymbols(params, providers.symbols);
});

// Workspace Symbols
connection.onWorkspaceSymbol((params: WorkspaceSymbolParams) => {
  refreshPendingDocuments();
  return handleWorkspaceSymbols(params, providers.symbols);
});

// Code Lens
connection.onCodeLens(params => {
  if (isDataDocument(params.textDocument.uri)) {
    return [];
  }
  refreshPendingDocuments();
  return handleCodeLens(params, documents, providers.codeLens, providers.parser);
});

// Document Links
connection.onDocumentLinks(params => {
  if (isDataDocument(params.textDocument.uri)) {
    return [];
  }
  refreshPendingDocuments();
  return handleDocumentLinks(params, documents, providers.documentLinks, providers.parser);
});

// Semantic Tokens
connection.languages.semanticTokens.on(params => {
  if (isDataDocument(params.textDocument.uri)) {
    return { data: [] };
  }
  refreshPendingDocuments();
  const mode = globalSettings.protobuf?.semanticHighlighting?.enabled ?? 'textmate';
  return handleSemanticTokensFull(
    params,
    providers.semanticTokens,
    uri => documents.get(uri),
    mode as 'hybrid' | 'semantic' | 'textmate'
  );
});

// Inlay Hints
connection.languages.inlayHint.on(params => {
  if (isDataDocument(params.textDocument.uri)) {
    return [];
  }
  refreshPendingDocuments();
  return handleInlayHints(params, documents, providers.parser);
});

// Formatting
connection.onDocumentFormatting((params: DocumentFormattingParams) => {
  return handleDocumentFormatting(params, documents, providers.formatter, globalSettings);
});

connection.onDocumentRangeFormatting((params: DocumentRangeFormattingParams) => {
  return handleRangeFormatting(params, documents, providers.formatter, globalSettings);
});

// Folding Ranges
connection.onFoldingRanges((params: FoldingRangeParams): FoldingRange[] => {
  const document = documents.get(params.textDocument.uri);
  if (!document) {
    return [];
  }

  return getFoldingRanges(document.getText());
});

// Schema graph
connection.onRequest(REQUEST_METHODS.GET_SCHEMA_GRAPH, (params: SchemaGraphRequest) => {
  const startTime = Date.now();

  refreshPendingDocuments();

  const graph = providers.schemaGraph.buildGraph(params);
  const duration = Date.now() - startTime;

  logger.verboseWithContext('Schema graph built', {
    scope: graph.scope,
    uri: params.uri || '<none>',
    nodeCount: graph.nodes.length,
    edgeCount: graph.edges.length,
    duration,
  });

  return graph;
});

// List imports with resolution status
connection.onRequest(REQUEST_METHODS.LIST_IMPORTS, (params: { uri: string }) => {
  refreshPendingDocuments();
  return providers.analyzer.getImportsWithResolutions(params.uri);
});

// Custom request handlers for renumbering
connection.onRequest(REQUEST_METHODS.RENUMBER_DOCUMENT, (params: { uri: string }) => {
  const document = documents.get(params.uri);
  if (!document || isTextProtoDocument(document)) {
    return [];
  }

  return providers.renumber.renumberDocument(document.getText(), params.uri);
});

connection.onRequest(REQUEST_METHODS.RENUMBER_MESSAGE, (params: { uri: string; messageName: string }) => {
  const document = documents.get(params.uri);
  if (!document || isTextProtoDocument(document)) {
    return [];
  }

  return providers.renumber.renumberMessage(document.getText(), params.uri, params.messageName);
});

connection.onRequest(
  REQUEST_METHODS.RENUMBER_FROM_POSITION,
  (params: { uri: string; position: { line: number; character: number } }) => {
    const document = documents.get(params.uri);
    if (!document || isTextProtoDocument(document)) {
      return [];
    }

    return providers.renumber.renumberFromField(document.getText(), params.uri, params.position);
  }
);

connection.onRequest(REQUEST_METHODS.RENUMBER_ENUM, (params: { uri: string; enumName: string }) => {
  const document = documents.get(params.uri);
  if (!document || isTextProtoDocument(document)) {
    return [];
  }

  return providers.renumber.renumberEnum(document.getText(), params.uri, params.enumName);
});

function currentFile(document: TextDocument): ProtoFile {
  refreshPendingDocuments();
  const file = providers.analyzer.getFile(document.uri);
  if (file && !pendingRefresh.has(document.uri)) {
    return file;
  }
  return providers.parser.parse(document.getText(), document.uri);
}

connection.onRequest(REQUEST_METHODS.GET_MESSAGES, (params: { uri: string; text?: string }) => {
  const document = documents.get(params.uri);
  const text = document?.getText() ?? params.text;
  if (!text || isDataDocument(params.uri)) {
    return [];
  }

  const file = document ? currentFile(document) : providers.parser.parse(text, params.uri);
  return providers.renumber.getDeclarationNames(file, 'message');
});

connection.onRequest(REQUEST_METHODS.GET_ENUMS, (params: { uri: string }) => {
  const document = documents.get(params.uri);
  if (!document || isTextProtoDocument(document)) {
    return [];
  }

  const file = currentFile(document);
  return providers.renumber.getDeclarationNames(file, 'enum');
});

connection.onRequest(
  REQUEST_METHODS.GET_MESSAGE_AT_POSITION,
  (params: { uri: string; position: { line: number; character: number }; text?: string }) => {
    const document = documents.get(params.uri);
    const text = document?.getText() ?? params.text;
    if (!text || isDataDocument(params.uri)) {
      return null;
    }

    const file = document ? currentFile(document) : providers.parser.parse(text, params.uri);

    return providers.renumber.getMessageAtPosition(file, params.position);
  }
);

connection.onRequest(REQUEST_METHODS.GET_NEXT_FIELD_NUMBER, (params: { uri: string; messageName: string }) => {
  const document = documents.get(params.uri);
  if (!document || isTextProtoDocument(document)) {
    return 1;
  }

  return providers.renumber.getNextFieldNumber(document.getText(), params.uri, params.messageName);
});

// Rename - Prepare
connection.onPrepareRename((params: PrepareRenameParams) => {
  if (isDataDocument(params.textDocument.uri)) {
    return null;
  }
  refreshPendingDocuments();
  return handlePrepareRename(params, documents, providers.rename);
});

// Rename - Execute
connection.onRenameRequest((params: RenameParams) => {
  if (isDataDocument(params.textDocument.uri)) {
    return null;
  }
  refreshPendingDocuments();
  return handleRename(params, documents, providers.rename);
});

// Code Actions
connection.onCodeAction((params: CodeActionParams, token): CodeAction[] => {
  if (token.isCancellationRequested || isDataDocument(params.textDocument.uri)) {
    return [];
  }
  // Source actions use the current buffer and the supplied diagnostics. Leave
  // pending workspace and import analysis on its normal validation timer.
  const sourceOnly = params.context.only?.every(
    kind => kind === CodeActionKind.Source || kind.startsWith(CodeActionKind.Source + '.')
  );
  if (!sourceOnly) {
    refreshPendingDocuments();
  }
  return handleCodeActions(params, documents, providers.codeActions);
});

interface CompilerRequest {
  uri?: string;
  workspaceRoot?: string;
}

/** A save in one folder must not change the compiler used by an in-flight build in another. */
async function compilerFor(params?: CompilerRequest): Promise<ProtocCompiler> {
  const file = params?.uri && URI.parse(params.uri).fsPath;
  const root = params?.workspaceRoot
    ? normalizePath(params.workspaceRoot)
    : file && workspaceFolders.filter(folder => isPathInDirectory(file, folder)).sort((a, b) => b.length - a.length)[0];
  if (root && !workspaceFolders.includes(root)) {
    throw new Error('The selected workspace folder is no longer open.');
  }
  if (!root || workspaceFolders.length <= 1) {
    return providers.protoc;
  }

  const scoped = hasConfigurationCapability
    ? await connection.workspace.getConfiguration({ scopeUri: URI.file(root).toString(), section: 'protobuf' })
    : undefined;
  if (!workspaceFolders.includes(root)) {
    throw new Error('The selected workspace folder closed during configuration.');
  }
  const compiler = new ProtocCompiler();
  compiler.setWorkspaceRoot(root);
  configureProtoc(compiler, resolveSettings(scoped, globalSettings), [root]);
  return compiler;
}

// Custom request handlers for protoc compilation
connection.onRequest(REQUEST_METHODS.COMPILE_FILE, async (params: { uri: string }) => {
  const document = documents.get(params.uri);
  if (!document) {
    return { success: false, errors: [{ message: 'Document not found' }] };
  }

  const filePath = URI.parse(params.uri).fsPath;
  const version = document.version;
  const compiler = await compilerFor(params);
  if (documents.get(params.uri) !== document || document.version !== version) {
    return { success: false, errors: [{ message: 'Document changed before compilation.' }] };
  }
  return compiler.compileFile(filePath);
});

connection.onRequest(REQUEST_METHODS.COMPILE_ALL, async (params?: CompilerRequest) => {
  return (await compilerFor(params)).compileAll();
});

connection.onRequest(REQUEST_METHODS.VALIDATE_FILE, async (params: { uri: string }) => {
  const filePath = URI.parse(params.uri).fsPath;
  return (await compilerFor(params)).validate(filePath);
});

connection.onRequest(REQUEST_METHODS.IS_PROTOC_AVAILABLE, async (params?: CompilerRequest) => {
  return (await compilerFor(params)).isAvailable();
});

connection.onRequest(REQUEST_METHODS.GET_PROTOC_VERSION, async (params?: CompilerRequest) => {
  return (await compilerFor(params)).getVersion();
});

// Custom request handlers for external linter
connection.onRequest(REQUEST_METHODS.RUN_EXTERNAL_LINTER, async (params: { uri: string }) => {
  const filePath = URI.parse(params.uri).fsPath;
  try {
    const diagnostics = await providers.externalLinter.lint(filePath);
    return {
      success: true,
      diagnostics,
      issueCount: diagnostics.length,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      diagnostics: [],
      issueCount: 0,
      error: errorMessage,
      errorInfo: {
        message: errorMessage,
        suggestion: 'Check that your linter (buf, protolint, or api-linter) is installed and configured correctly.',
        settingKey: 'protobuf.externalLinter.linter',
      },
    };
  }
});

connection.onRequest(REQUEST_METHODS.RUN_EXTERNAL_LINTER_WORKSPACE, async () => {
  try {
    const diagnosticsMap = await providers.externalLinter.lintWorkspace();
    return {
      success: true,
      diagnosticsMap: Object.fromEntries(diagnosticsMap),
      fileCount: diagnosticsMap.size,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      diagnosticsMap: {},
      fileCount: 0,
      error: errorMessage,
    };
  }
});

connection.onRequest(REQUEST_METHODS.IS_EXTERNAL_LINTER_AVAILABLE, async () => {
  const available = await providers.externalLinter.isAvailable();
  return {
    available,
    linter: providers.externalLinter['settings']?.linter || 'none',
  };
});

connection.onRequest(REQUEST_METHODS.GET_AVAILABLE_LINT_RULES, async () => {
  const rules = await providers.externalLinter.getAvailableRules();
  return { rules };
});

// Custom request handlers for breaking change detection
connection.onRequest(REQUEST_METHODS.CHECK_BREAKING_CHANGES, async (params: { uri: string }) => {
  const document = documents.get(params.uri);
  if (!document) {
    return { status: 'unavailable', reason: 'Open the schema in the editor and try again.' };
  }
  const version = document.version;
  const result = await providers.breaking.review(params.uri, document.getText(), providers.parser);
  if (documents.get(params.uri) !== document || document.version !== version) {
    return { status: 'unavailable', reason: 'The schema changed during comparison. Run the check again.' };
  }
  return result;
});

// Helper to collect options from AST
interface CollectedOption {
  name: string;
  value: string | number | boolean;
  range: AstRange;
  parent: string;
}

function collectOptions(file: ProtoFile): CollectedOption[] {
  const options: CollectedOption[] = [];
  function add(items: (OptionStatement | FieldOption)[] | undefined, parent: string): void {
    for (const { name, value, range } of items ?? []) {
      options.push({ name, value, range, parent });
    }
  }

  function visitEnum(node: EnumDefinition, prefix: string): void {
    const name = prefix + node.name;
    add(node.options, `Enum ${name}`);
    for (const value of node.values) {
      add(value.options, `Enum value ${name}.${value.name}`);
    }
  }

  function visitFields(node: MessageDefinition | GroupFieldDefinition | ExtendDefinition, prefix: string): void {
    for (const field of node.fields) {
      add(field.options, `Field ${prefix}${field.name}`);
    }
    for (const group of node.groups) {
      add(group.fieldOptions, `Field ${prefix}${group.name}`);
      visitMessage(group, prefix);
    }
  }

  function visitMessage(node: MessageDefinition | GroupFieldDefinition, prefix: string): void {
    const name = prefix + node.name;
    const childPrefix = name + '.';
    add(node.options, `Message ${name}`);
    visitFields(node, childPrefix);
    for (const map of node.maps) {
      add(map.options, `Field ${childPrefix}${map.name}`);
    }
    for (const oneof of node.oneofs) {
      add(oneof.options, `Oneof ${childPrefix}${oneof.name}`);
      for (const field of oneof.fields) {
        add(field.options, `Field ${childPrefix}${field.name}`);
      }
    }
    for (const message of node.nestedMessages) {
      visitMessage(message, childPrefix);
    }
    for (const enumeration of node.nestedEnums) {
      visitEnum(enumeration, childPrefix);
    }
    for (const extension of node.extends ?? []) {
      visitFields(extension, childPrefix);
    }
  }

  add(file.options, 'File');
  for (const message of file.messages) {
    visitMessage(message, '');
  }
  for (const enumeration of file.enums) {
    visitEnum(enumeration, '');
  }
  for (const service of file.services) {
    add(service.options, `Service ${service.name}`);
    for (const rpc of service.rpcs) {
      add(rpc.options, `RPC ${service.name}.${rpc.name}`);
    }
  }
  for (const extension of file.extends) {
    visitFields(extension, '');
  }
  return options.sort(
    (a, b) => a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character
  );
}

connection.onRequest(REQUEST_METHODS.GET_ALL_OPTIONS, (params: { uri: string }) => {
  const document = documents.get(params.uri);
  if (!document || isTextProtoDocument(document)) {
    return [];
  }
  const file = currentFile(document);
  return collectOptions(file);
});

// gRPC Service handlers
connection.onRequest(REQUEST_METHODS.GET_GRPC_SERVICES, () => {
  refreshPendingDocuments();
  return providers.grpc.getAllServices();
});

connection.onRequest(REQUEST_METHODS.GET_GRPC_SERVICE, (params: { serviceName: string; uri?: string }) => {
  refreshPendingDocuments();
  return providers.grpc.getService(params.serviceName, params.uri);
});

connection.onRequest(REQUEST_METHODS.GET_GRPC_RPC, (params: { rpcFullName: string }) => {
  refreshPendingDocuments();
  return providers.grpc.getRpc(params.rpcFullName);
});

connection.onRequest(REQUEST_METHODS.GET_GRPC_RPCS_USING_TYPE, (params: { typeName: string }) => {
  refreshPendingDocuments();
  return providers.grpc.getRpcsUsingType(params.typeName);
});

// The handlers below return either a result or an error object. Newer
// vscode-languageserver versions cannot infer that union, so it is spelled out.
connection.onRequest<{ code: string } | { error: string }, void>(
  REQUEST_METHODS.GENERATE_GRPC_CLIENT_STUB,
  (params: { serviceName: string; language: 'go' | 'java' | 'python' | 'typescript'; uri?: string }) => {
    refreshPendingDocuments();
    const service = providers.grpc.getService(params.serviceName, params.uri);
    if (!service) {
      return { error: `Service ${params.serviceName} not found` };
    }
    return { code: providers.grpc.generateClientStubPreview(service, params.language) };
  }
);

connection.onRequest<{ code: string } | { error: string }, void>(
  REQUEST_METHODS.GENERATE_GRPC_SERVER_TEMPLATE,
  (params: { serviceName: string; language: 'go' | 'java' | 'python' | 'typescript'; uri?: string }) => {
    refreshPendingDocuments();
    const service = providers.grpc.getService(params.serviceName, params.uri);
    if (!service) {
      return { error: `Service ${params.serviceName} not found` };
    }
    return { code: providers.grpc.generateServerTemplate(service, params.language) };
  }
);

connection.onRequest<ReturnType<typeof providers.grpc.getServiceStats> | { error: string }, void>(
  REQUEST_METHODS.GET_GRPC_SERVICE_STATS,
  (params: { serviceName: string; uri?: string }) => {
    refreshPendingDocuments();
    const service = providers.grpc.getService(params.serviceName, params.uri);
    if (!service) {
      return { error: `Service ${params.serviceName} not found` };
    }
    return providers.grpc.getServiceStats(service);
  }
);

connection.onRequest<
  ReturnType<typeof providers.migration.prepareMigration> | ReturnType<typeof providers.migration.convertToProto3>,
  void
>(REQUEST_METHODS.MIGRATE_TO_PROTO3, (params: { uri: string; includeDiagnostics?: boolean }) => {
  const document = documents.get(params.uri);
  if (!document || isTextProtoDocument(document)) {
    return params.includeDiagnostics ? { edits: [], blockedReason: 'Open a proto schema before migrating.' } : [];
  }
  const file = currentFile(document);
  const plan = providers.migration.prepareMigration(file, document.getText(), params.uri, providers.analyzer);
  return params.includeDiagnostics ? plan : plan.edits;
});

// Documentation preview
connection.onRequest(REQUEST_METHODS.GET_DOCUMENTATION, (params: { uri: string }) => {
  refreshPendingDocuments();
  return providers.documentation.getDocumentation(params.uri);
});

// Start listening
documents.listen(connection);
connection.listen();
