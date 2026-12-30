/**
 * Configuration Manager
 * Handles loading and updating configuration settings
 */

import * as fs from 'fs';
import * as path from 'path';
import { LogLevel } from './logger';
import { expandWorkspaceVariables, isInsideRoot } from '../../shared/workspaceFileDiscovery';
import { logger } from './logger';
import type { Settings } from './types';
import { defaultSettings } from './types';
import type { DiagnosticsProvider, DiagnosticsSettings } from '../providers/diagnostics';
import type { ProtoFormatter } from '../providers/formatter';
import type { RenumberProvider } from '../providers/renumber';
import type { SemanticAnalyzer } from '../core/analyzer';
import type { ProtocCompiler } from '../services/protoc';
import type { BreakingChangeDetector } from '../services/breaking';
import type { ExternalLinterProvider } from '../services/externalLinter';
import type { ClangFormatProvider } from '../services/clangFormat';

// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- dynamic import avoids circular dependency
type CodeActionsProvider = import('../providers/codeActions').CodeActionsProvider;
import { bufConfigProvider } from '../services/bufConfig';
import { GOOGLE_WELL_KNOWN_TEST_FILE } from './constants';
import { expandedIncludes, explicitImports, parsePathMapping } from './protoPaths';

/**
 * Map string log level to LogLevel enum
 */
const LOG_LEVEL_MAP: Record<string, LogLevel> = {
  error: LogLevel.ERROR,
  warn: LogLevel.WARN,
  info: LogLevel.INFO,
  debug: LogLevel.DEBUG,
  verbose: LogLevel.VERBOSE,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** LSP clients may return only overrides, or null when a setting is removed. */
export function resolveSettings(value: unknown, base: Settings = defaultSettings): Settings {
  const supplied = isRecord(value) ? (isRecord(value.protobuf) ? value.protobuf : value) : {};
  const merge = (defaults: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> => {
    const result = { ...overrides };
    for (const [key, fallback] of Object.entries(defaults)) {
      const configured = overrides[key];
      if (isRecord(fallback)) {
        result[key] = merge(fallback, isRecord(configured) ? configured : {});
      } else if (Array.isArray(fallback)) {
        result[key] = Array.isArray(configured) ? configured.filter(item => typeof item === 'string') : [...fallback];
      } else {
        result[key] =
          typeof configured === typeof fallback && (typeof configured !== 'number' || Number.isFinite(configured))
            ? configured
            : fallback;
      }
    }
    return result;
  };
  return { protobuf: merge(base.protobuf, supplied) } as unknown as Settings;
}

/**
 * Check if a directory contains google well-known protos.
 * This is used to detect when user provides their own google/protobuf protos
 * (e.g., from nanopb) so we can skip adding system/bundled protos.
 */
function containsGoogleProtos(includePath: string): boolean {
  try {
    const testFile = path.join(includePath, GOOGLE_WELL_KNOWN_TEST_FILE);
    return fs.existsSync(testFile);
  } catch {
    return false;
  }
}

/**
 * Expands VS Code variables like ${workspaceFolder} in a path
 */
function expandVariables(value: string, workspaceFolders: string[]): string {
  return expandWorkspaceVariables(value, workspaceFolders[0] ?? '');
}

function expandPathSetting(value: string | undefined, workspaceFolders: string[]): string | undefined {
  if (!value) {
    return value;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return trimmed;
  }

  return expandVariables(trimmed, workspaceFolders);
}

function findExistingConfig(base: string, candidates: string[]): string | undefined {
  for (const candidate of candidates) {
    const resolved = path.join(base, candidate);
    if (fs.existsSync(resolved)) {
      return resolved;
    }
  }
  return undefined;
}

function collectWorkspaceBufIncludes(workspaceFolders: string[]): string[] {
  const includeSet = new Set<string>();

  for (const folder of workspaceFolders) {
    if (!folder) {
      continue;
    }

    const bufConfigPath = findExistingConfig(folder, ['buf.yaml', 'buf.yml']);
    if (bufConfigPath) {
      try {
        const roots = bufConfigProvider.getProtoRoots(bufConfigPath);
        for (const root of roots) {
          includeSet.add(path.normalize(root));
        }
      } catch {
        // ignore parse errors and continue collecting
      }
    }

    const bufWorkPath = findExistingConfig(folder, ['buf.work.yaml', 'buf.work.yml']);
    if (bufWorkPath) {
      try {
        const directories = bufConfigProvider.getWorkDirectories(bufWorkPath);
        for (const dir of directories) {
          includeSet.add(path.normalize(dir));
        }
      } catch {
        // ignore parse errors and continue collecting
      }
    }
  }

  return Array.from(includeSet);
}

export function configureProtoc(protocCompiler: ProtocCompiler, settings: Settings, workspaceFolders: string[]) {
  const configuredIncludes = expandedIncludes(settings.protobuf.includes ?? [], workspaceFolders);
  const protocSettings = settings.protobuf.protoc;
  const expandedProtocPath = expandPathSetting(protocSettings.path, workspaceFolders);
  const expandedCompileAllPath = expandPathSetting(protocSettings.compileAllPath, workspaceFolders);
  const compilerSettings = {
    path: expandedProtocPath || protocSettings.path,
    compileOnSave: protocSettings.compileOnSave,
    compileAllPath: expandedCompileAllPath || protocSettings.compileAllPath,
    useAbsolutePath: protocSettings.useAbsolutePath,
    // Compiler flags take precedence. Only forward explicit project includes,
    // never the language server's generated fallback files.
    options: [...protocSettings.options, ...configuredIncludes.map(include => `--proto_path=${include}`)],
    excludePatterns: protocSettings.excludePatterns || [],
  };
  protocCompiler.updateSettings(compilerSettings);
  return compilerSettings;
}

/**
 * Updates all providers with new settings
 * @returns Additional directories to scan, protoSrcsDir, and workspace discovery ignore patterns
 */
export function updateProvidersWithSettings(
  settings: Settings,
  diagnosticsProvider: DiagnosticsProvider,
  formatter: ProtoFormatter,
  renumberProvider: RenumberProvider,
  analyzer: SemanticAnalyzer,
  protocCompiler: ProtocCompiler,
  breakingChangeDetector: BreakingChangeDetector,
  externalLinter: ExternalLinterProvider,
  clangFormat: ClangFormatProvider,
  wellKnownIncludePath: string | undefined,
  wellKnownCacheDir: string | undefined,
  workspaceFolders: string[] = [],
  codeActionsProvider?: CodeActionsProvider,
  folderSettings: ReadonlyMap<string, Settings['protobuf']> = new Map()
): { includePaths: string[]; protoSrcsDir: string; workspaceIgnorePatterns: string[] } {
  // Update diagnostics settings
  const diag = settings.protobuf.diagnostics;
  const diagSettings: Partial<DiagnosticsSettings> = {
    namingConventions: diag.namingConventions,
    referenceChecks: diag.referenceChecks,
    importChecks: diag.importChecks,
    fieldTagChecks: diag.fieldTagChecks,
    duplicateFieldChecks: diag.duplicateFieldChecks,
    discouragedConstructs: diag.discouragedConstructs,
    deprecatedUsage: diag.deprecatedUsage ?? false,
    unusedSymbols: diag.unusedSymbols ?? false,
    circularDependencies: diag.circularDependencies ?? true,
    documentationComments: diag.documentationComments ?? false,
    editionFeatures: diag.editionFeatures ?? true,
    breakingChanges: diag.breakingChanges ?? false,
    severity: {
      namingConventions: diag.severity.namingConventions,
      referenceErrors: diag.severity.referenceErrors,
      fieldTagIssues: diag.severity.fieldTagIssues,
      discouragedConstructs: diag.severity.discouragedConstructs,
      nonCanonicalImportPath: diag.severity.nonCanonicalImportPath,
      breakingChanges: diag.severity.breakingChanges,
    },
  };
  diagnosticsProvider.updateSettings(diagSettings);
  logger.info(`Diagnostics settings:\n${JSON.stringify(diagSettings, null, 2)}`);

  // Update formatter settings
  const formatterSettings = {
    indentSize: settings.protobuf.indentSize,
    useTabIndent: settings.protobuf.useTabIndent,
    maxLineLength: settings.protobuf.maxLineLength,
    renumberOnFormat: settings.protobuf.renumber.onFormat,
    renumberStartNumber: settings.protobuf.renumber.startNumber,
    renumberIncrement: settings.protobuf.renumber.increment,
    preserveReserved: settings.protobuf.renumber.preserveReserved,
    skipInternalRange: settings.protobuf.renumber.skipInternalRange,
    preset: settings.protobuf.formatter?.preset as 'minimal' | 'google' | 'buf' | 'custom',
    alignFields: settings.protobuf.formatter?.alignFields,
    preserveMultiLineFields: settings.protobuf.formatter?.preserveMultiLineFields,
    insertEmptyLineBetweenDefinitions: settings.protobuf.formatter?.insertEmptyLineBetweenDefinitions,
    maxEmptyLines: settings.protobuf.formatter?.maxEmptyLines,
  };
  formatter.updateSettings(formatterSettings);
  const clangEnabled = settings.protobuf.clangFormat.enabled || formatterSettings.preset === 'google';
  // Pass clangFormat.enabled to formatter so it can use clang-format even without preset='google'
  formatter.setClangFormatEnabled(settings.protobuf.clangFormat.enabled);
  logger.info(
    `Formatter settings updated: renumberOnFormat=${formatterSettings.renumberOnFormat}, preset=${formatterSettings.preset}, alignFields=${formatterSettings.alignFields}, preserveMultiLineFields=${formatterSettings.preserveMultiLineFields}, insertEmptyLineBetweenDefinitions=${formatterSettings.insertEmptyLineBetweenDefinitions}, maxEmptyLines=${formatterSettings.maxEmptyLines}, clangFormatEnabled=${clangEnabled}`
  );

  // Update code actions settings
  if (codeActionsProvider) {
    const codeActionsSettings = {
      renumberOnFormat: settings.protobuf.renumber.onFormat,
      formatterEnabled: settings.protobuf.formatter?.enabled ?? true,
      organizeImports: {
        enabled: settings.protobuf.organizeImports?.enabled ?? true,
        groupByCategory: settings.protobuf.organizeImports?.groupByCategory ?? true,
      },
    };
    codeActionsProvider.updateSettings(codeActionsSettings);
    logger.info(
      `Code actions settings updated: renumberOnFormat=${codeActionsSettings.renumberOnFormat}, formatterEnabled=${codeActionsSettings.formatterEnabled}, organizeImports.enabled=${codeActionsSettings.organizeImports.enabled}, organizeImports.groupByCategory=${codeActionsSettings.organizeImports.groupByCategory}`
    );
  }

  // Update renumber settings
  const renumberSettings = settings.protobuf.renumber;
  renumberProvider.updateSettings({
    startNumber: renumberSettings.startNumber,
    increment: renumberSettings.increment,
    preserveReserved: renumberSettings.preserveReserved,
    skipReservedRange: renumberSettings.skipInternalRange,
  });

  // Update analyzer with import paths (expand variables like ${workspaceFolder})
  const workspaceBufIncludes = collectWorkspaceBufIncludes(workspaceFolders);

  const importsByFolder = new Map<string, string[]>();
  const explicitIncludes = (workspaceFolders.length ? workspaceFolders : ['']).flatMap(folder => {
    const config = folderSettings.get(folder) ?? settings.protobuf;
    const imports = explicitImports(folder, config.includes, config.protoc?.options);
    if (workspaceFolders.length > 1) {
      importsByFolder.set(folder, imports);
    }
    return imports;
  });
  const expandedIncludePaths = [...workspaceBufIncludes, ...explicitIncludes];

  const includePaths: string[] = [];
  const pathMappings: Array<{ virtual: string; actual: string }> = [];
  const seenPaths = new Set<string>();
  let userHasGoogleProtos = false;

  for (const expanded of expandedIncludePaths) {
    if (!expanded) {
      continue;
    }
    const mapping = parsePathMapping(expanded);
    if (mapping) {
      pathMappings.push(mapping);
    }

    const actual = mapping?.actual ?? expanded;
    const normalized = path.normalize(actual);
    if (!seenPaths.has(normalized)) {
      seenPaths.add(normalized);
      includePaths.push(actual);

      // Check if user provides their own google protos (e.g., from nanopb)
      if (containsGoogleProtos(actual)) {
        userHasGoogleProtos = true;
        logger.info(`User-supplied google protos detected in: ${actual}`);
      }
    }
  }

  // Only add well-known paths if user hasn't provided their own google protos
  // This prevents duplicate google/protobuf imports when user has e.g. nanopb's protos
  if (userHasGoogleProtos) {
    logger.info('Skipping system/bundled well-known protos since user provides their own google/protobuf files');
  } else {
    if (wellKnownIncludePath) {
      const normalized = path.normalize(wellKnownIncludePath);
      if (!seenPaths.has(normalized)) {
        includePaths.push(wellKnownIncludePath);
        seenPaths.add(normalized);
      }
    }

    if (wellKnownCacheDir) {
      const normalized = path.normalize(wellKnownCacheDir);
      if (!seenPaths.has(normalized)) {
        includePaths.push(wellKnownCacheDir);
        seenPaths.add(normalized);
      }
    }
  }

  analyzer.setImportPathMappings(pathMappings);
  analyzer.setImportPaths(includePaths, importsByFolder);

  // Update protoc compiler settings
  const protocSettings = configureProtoc(protocCompiler, settings, workspaceFolders);

  // Update breaking change detector settings
  const breakingSettings = settings.protobuf.breaking;
  const expandedBreakingFilePath = expandPathSetting(breakingSettings.againstFilePath, workspaceFolders);
  breakingChangeDetector.updateSettings({
    enabled: breakingSettings.enabled,
    againstStrategy: breakingSettings.againstStrategy as 'git' | 'file' | 'none',
    againstGitRef: breakingSettings.againstGitRef,
    againstFilePath: expandedBreakingFilePath || breakingSettings.againstFilePath,
  });

  // Expand protoSrcsDir with variable substitution
  const protoSrcsDir = expandVariables(settings.protobuf.protoSrcsDir || '', workspaceFolders);
  const workspaceIgnorePatterns = (settings.protobuf.workspace?.ignorePatterns || [])
    .map(pattern => expandVariables(pattern, workspaceFolders).trim())
    .filter(Boolean);

  // Update external linter settings
  const linterSettings = settings.protobuf.externalLinter;
  const expandedLinterBufPath = expandPathSetting(linterSettings.bufPath, workspaceFolders);
  const expandedProtolintPath = expandPathSetting(linterSettings.protolintPath, workspaceFolders);
  const expandedApiLinterPath = expandPathSetting(linterSettings.apiLinterPath, workspaceFolders);
  const expandedBufConfigPath = expandPathSetting(linterSettings.bufConfigPath, workspaceFolders);
  const expandedProtolintConfigPath = expandPathSetting(linterSettings.protolintConfigPath, workspaceFolders);
  const expandedApiLinterConfigPath = expandPathSetting(linterSettings.apiLinterConfigPath, workspaceFolders);
  externalLinter.updateSettings({
    enabled: linterSettings.enabled,
    linter: linterSettings.linter as 'buf' | 'protolint' | 'api-linter' | 'none',
    bufPath: expandedLinterBufPath || linterSettings.bufPath,
    protolintPath: expandedProtolintPath || linterSettings.protolintPath,
    apiLinterPath: expandedApiLinterPath || linterSettings.apiLinterPath,
    bufConfigPath: expandedBufConfigPath || linterSettings.bufConfigPath,
    protolintConfigPath: expandedProtolintConfigPath || linterSettings.protolintConfigPath,
    apiLinterConfigPath: expandedApiLinterConfigPath || linterSettings.apiLinterConfigPath,
    includePaths,
    protoSrcsDir,
    ignorePatterns: workspaceIgnorePatterns,
    runOnSave: linterSettings.runOnSave,
  });

  const bufExecutable = (config: Settings['protobuf'], root: string | undefined) => {
    const configured = config.buf?.path?.trim() || config.externalLinter.bufPath?.trim() || 'buf';
    const expanded = expandWorkspaceVariables(configured, root ?? '') || 'buf';
    return root && !path.isAbsolute(expanded) && /[\\/]/.test(expanded) ? path.resolve(root, expanded) : expanded;
  };
  const folderExecutables = new Map<string, string>();
  for (const root of workspaceFolders) {
    folderExecutables.set(root, bufExecutable(folderSettings.get(root) ?? settings.protobuf, root));
  }
  const resolvedBufPath = bufExecutable(settings.protobuf, workspaceFolders[0]);
  formatter.setBufPath(resolvedBufPath, folderExecutables);

  // Update clang-format settings
  const clangSettings = settings.protobuf.clangFormat;
  const expandedClangPath = expandPathSetting(clangSettings.path, workspaceFolders);
  const expandedClangConfigPath = expandPathSetting(clangSettings.configPath, workspaceFolders);
  const expandedClangStyle = expandPathSetting(clangSettings.style, workspaceFolders);
  const resolvedClangPath = expandedClangPath || clangSettings.path || 'clang-format';
  const resolvedClangStyle = expandedClangStyle || clangSettings.style;
  clangFormat.updateSettings({
    enabled: clangEnabled,
    path: resolvedClangPath,
    style: resolvedClangStyle,
    fallbackStyle: clangSettings.fallbackStyle,
    configPath: expandedClangConfigPath || clangSettings.configPath,
  });

  if (clangEnabled) {
    const configuredPath = clangSettings.path?.trim() || 'clang-format';
    const usedPath = resolvedClangPath;
    let pathDetails = 'resolved via PATH';
    if (path.isAbsolute(usedPath)) {
      pathDetails = fs.existsSync(usedPath) ? 'exists' : 'missing on disk';
    } else if (usedPath !== 'clang-format') {
      pathDetails = 'relative path';
    }

    const expansionInfo = expandedClangPath && clangSettings.path ? ` (expanded from "${clangSettings.path}")` : '';

    const configPathInfo = expandedClangConfigPath ? `, configPath="${expandedClangConfigPath}"` : '';

    logger.info(
      `clang-format enabled. configured="${configuredPath}" resolved="${usedPath}"${expansionInfo} (${pathDetails}). style=${resolvedClangStyle || 'file'}, fallback=${clangSettings.fallbackStyle || 'Google'}${configPathInfo}`
    );

    logger.verboseWithContext('clang-format configuration expanded', {
      operation: 'config',
      configuredPath,
      expandedPath: expandedClangPath,
      resolvedPath: resolvedClangPath,
      configPath: expandedClangConfigPath || clangSettings.configPath || '(auto-detect)',
      workspaceFolders: workspaceFolders.join(', ') || '(none)',
      style: resolvedClangStyle,
      fallbackStyle: clangSettings.fallbackStyle,
    });
  } else {
    logger.info('clang-format disabled. Built-in formatter will handle proto files unless buf preset is selected.');
    logger.verboseWithContext('clang-format disabled configuration snapshot', {
      operation: 'config',
      configuredPath: clangSettings.path,
      style: clangSettings.style,
      fallbackStyle: clangSettings.fallbackStyle,
      configPath: clangSettings.configPath,
    });
  }

  // Update logger with debug settings
  const debugSettings = settings.protobuf.debug;
  if (debugSettings) {
    logger.setVerboseLogging(debugSettings.verboseLogging || false);

    const level = LOG_LEVEL_MAP[debugSettings.logLevel?.toLowerCase() || 'info'] ?? LogLevel.INFO;
    logger.setLevel(level);

    if (debugSettings.verboseLogging) {
      logger.info('Verbose logging enabled - all operations will be logged in detail');
    }
  }

  logger.info('Tool configuration summary:');
  logger.info(`  protoc.path: ${protocSettings.path || 'protoc'}`);
  logger.info(`  protoc.compileOnSave: ${protocSettings.compileOnSave}`);
  logger.info(`  buf.path: ${resolvedBufPath ?? 'not configured'}`);
  logger.info(`  externalLinter.enabled: ${linterSettings.enabled} (linter=${linterSettings.linter})`);
  logger.info(
    `  externalLinter.bufConfigPath: ${expandedBufConfigPath || linterSettings.bufConfigPath || 'not configured'}`
  );
  logger.info(
    `  externalLinter.protolintPath: ${expandedProtolintPath || linterSettings.protolintPath || 'not configured'}`
  );
  logger.info(
    `  externalLinter.protolintConfigPath: ${expandedProtolintConfigPath || linterSettings.protolintConfigPath || 'not configured'}`
  );
  logger.info(
    `  externalLinter.apiLinterPath: ${expandedApiLinterPath || linterSettings.apiLinterPath || 'not configured'}`
  );
  logger.info(
    `  externalLinter.apiLinterConfigPath: ${expandedApiLinterConfigPath || linterSettings.apiLinterConfigPath || 'not configured'}`
  );
  logger.info(`  clangFormat.path: ${resolvedClangPath} (enabled=${clangEnabled})`);
  logger.info(`  includePaths: ${includePaths.join(', ') || '(none)'}`);
  logger.info(`  protoSrcsDir: ${protoSrcsDir || '(workspace root)'}`);
  logger.info(`  workspace.ignorePatterns: ${workspaceIgnorePatterns.join(', ') || '(none)'}`);

  // A Buf module in the workspace supplies an import prefix, but its files
  // are already discovered by the filtered workspace scan. Only scan it
  // separately when the user explicitly includes it as a dependency root.
  const explicitRoots = new Set(explicitIncludes.map(p => path.normalize(parsePathMapping(p)?.actual ?? p)));
  return {
    includePaths: includePaths.filter(
      p =>
        p !== wellKnownIncludePath &&
        p !== wellKnownCacheDir &&
        (explicitRoots.has(path.normalize(p)) || !workspaceFolders.some(folder => isInsideRoot(folder, p)))
    ),
    protoSrcsDir,
    workspaceIgnorePatterns,
  };
}
