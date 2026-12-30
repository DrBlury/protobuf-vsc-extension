/**
 * Tests for configuration manager
 */

import * as path from 'path';
import * as fs from 'fs';
import { resolveSettings, updateProvidersWithSettings } from '../configManager';
import { Settings } from '../types';
import { DiagnosticsProvider } from '../../providers/diagnostics';
import { ProtoFormatter } from '../../providers/formatter';
import { RenumberProvider } from '../../providers/renumber';
import { SemanticAnalyzer } from '../../core/analyzer';
import { ProtocCompiler } from '../../services/protoc';
import { BreakingChangeDetector } from '../../services/breaking';
import { ExternalLinterProvider } from '../../services/externalLinter';
import { ClangFormatProvider } from '../../services/clangFormat';
import { logger, LogLevel } from '../logger';
import { defaultSettings } from '../types';

jest.mock('fs', () => ({
  existsSync: jest.fn(),
  readFileSync: jest.fn(),
}));

jest.mock('../logger', () => {
  const actualLogger = jest.requireActual('../logger');
  return {
    ...actualLogger,
    logger: {
      setVerboseLogging: jest.fn(),
      setLevel: jest.fn(),
      info: jest.fn(),
      verbose: jest.fn(),
      verboseWithContext: jest.fn(),
      debug: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    },
  };
});

describe('ConfigManager', () => {
  let diagnosticsProvider: jest.Mocked<DiagnosticsProvider>;
  let formatter: jest.Mocked<ProtoFormatter>;
  let renumberProvider: jest.Mocked<RenumberProvider>;
  let analyzer: jest.Mocked<SemanticAnalyzer>;
  let protocCompiler: jest.Mocked<ProtocCompiler>;
  let breakingChangeDetector: jest.Mocked<BreakingChangeDetector>;
  let externalLinter: jest.Mocked<ExternalLinterProvider>;
  let clangFormat: jest.Mocked<ClangFormatProvider>;

  beforeEach(() => {
    diagnosticsProvider = {
      updateSettings: jest.fn(),
    } as any;

    formatter = {
      updateSettings: jest.fn(),
      setBufPath: jest.fn(),
      setClangFormatEnabled: jest.fn(),
    } as any;

    renumberProvider = {
      updateSettings: jest.fn(),
    } as any;

    analyzer = {
      setImportPaths: jest.fn(),
      setImportPathMappings: jest.fn(),
    } as any;

    protocCompiler = {
      updateSettings: jest.fn(),
    } as any;

    breakingChangeDetector = {
      updateSettings: jest.fn(),
    } as any;

    externalLinter = {
      updateSettings: jest.fn(),
    } as any;

    clangFormat = {
      updateSettings: jest.fn(),
    } as any;

    jest.clearAllMocks();
  });

  it('should update diagnostics provider settings', () => {
    const settings: Settings = defaultSettings;
    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined
    );

    expect(diagnosticsProvider.updateSettings).toHaveBeenCalledWith({
      namingConventions: settings.protobuf.diagnostics.namingConventions,
      referenceChecks: settings.protobuf.diagnostics.referenceChecks,
      importChecks: settings.protobuf.diagnostics.importChecks,
      fieldTagChecks: settings.protobuf.diagnostics.fieldTagChecks,
      duplicateFieldChecks: settings.protobuf.diagnostics.duplicateFieldChecks,
      editionFeatures: settings.protobuf.diagnostics.editionFeatures,
      breakingChanges: settings.protobuf.diagnostics.breakingChanges,
      discouragedConstructs: settings.protobuf.diagnostics.discouragedConstructs,
      deprecatedUsage: false,
      unusedSymbols: false,
      circularDependencies: true,
      documentationComments: false,
      severity: {
        discouragedConstructs: settings.protobuf.diagnostics.severity.discouragedConstructs,
        fieldTagIssues: settings.protobuf.diagnostics.severity.fieldTagIssues,
        namingConventions: settings.protobuf.diagnostics.severity.namingConventions,
        referenceErrors: settings.protobuf.diagnostics.severity.referenceErrors,
        nonCanonicalImportPath: settings.protobuf.diagnostics.severity.nonCanonicalImportPath,
        breakingChanges: settings.protobuf.diagnostics.severity.breakingChanges,
      },
    });
  });

  it('should update formatter settings', () => {
    const settings: Settings = defaultSettings;
    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined
    );

    expect(formatter.updateSettings).toHaveBeenCalledWith({
      indentSize: settings.protobuf.indentSize,
      useTabIndent: settings.protobuf.useTabIndent,
      maxLineLength: settings.protobuf.maxLineLength,
      renumberOnFormat: settings.protobuf.renumber.onFormat,
      renumberStartNumber: settings.protobuf.renumber.startNumber,
      renumberIncrement: settings.protobuf.renumber.increment,
      preserveReserved: settings.protobuf.renumber.preserveReserved,
      skipInternalRange: settings.protobuf.renumber.skipInternalRange,
      preset: settings.protobuf.formatter.preset,
      alignFields: settings.protobuf.formatter.alignFields,
      preserveMultiLineFields: settings.protobuf.formatter.preserveMultiLineFields,
      insertEmptyLineBetweenDefinitions: settings.protobuf.formatter.insertEmptyLineBetweenDefinitions,
      maxEmptyLines: settings.protobuf.formatter.maxEmptyLines,
    });
  });

  it('should update renumber provider settings', () => {
    const settings: Settings = defaultSettings;
    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined
    );

    expect(renumberProvider.updateSettings).toHaveBeenCalledWith({
      startNumber: settings.protobuf.renumber.startNumber,
      increment: settings.protobuf.renumber.increment,
      preserveReserved: settings.protobuf.renumber.preserveReserved,
      skipReservedRange: settings.protobuf.renumber.skipInternalRange,
    });
  });

  it('should update analyzer with import paths', () => {
    const settings: Settings = {
      ...defaultSettings,
      protobuf: {
        ...defaultSettings.protobuf,
        includes: ['/path1', '/path2'],
      },
    };

    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined
    );

    expect(analyzer.setImportPaths).toHaveBeenCalledWith(['/path1', '/path2'], new Map());
  });

  it('should extract --proto_path options from protoc.options and add to import paths', () => {
    const settings: Settings = {
      ...defaultSettings,
      protobuf: {
        ...defaultSettings.protobuf,
        protoc: {
          ...defaultSettings.protobuf.protoc,
          options: ['--proto_path=/proto/path1', '-I/proto/path2', '--go_out=/out'],
        },
      },
    };

    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined
    );

    const importPaths = (analyzer.setImportPaths as jest.Mock).mock.calls[0][0];
    expect(importPaths).toContain('/proto/path1');
    expect(importPaths).toContain('/proto/path2');
  });

  it('should support --proto-path (with hyphen) as well as --proto_path (with underscore)', () => {
    const settings: Settings = {
      ...defaultSettings,
      protobuf: {
        ...defaultSettings.protobuf,
        protoc: {
          ...defaultSettings.protobuf.protoc,
          options: ['--proto-path=/proto/hyphen', '--proto_path=/proto/underscore'],
        },
      },
    };

    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined
    );

    const importPaths = (analyzer.setImportPaths as jest.Mock).mock.calls[0][0];
    expect(importPaths).toContain('/proto/hyphen');
    expect(importPaths).toContain('/proto/underscore');
  });

  it('should expand ${workspaceFolder} in --proto-path options', () => {
    const settings: Settings = {
      ...defaultSettings,
      protobuf: {
        ...defaultSettings.protobuf,
        protoc: {
          ...defaultSettings.protobuf.protoc,
          options: ['--proto-path=${workspaceFolder}/path/to/proto'],
        },
      },
    };

    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined,
      ['/workspace']
    );

    const importPaths = (analyzer.setImportPaths as jest.Mock).mock.calls[0][0];
    expect(importPaths).toContain('/workspace/path/to/proto');
  });

  it('should add well-known include path to analyzer', () => {
    const settings: Settings = defaultSettings;
    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      '/well-known',
      undefined
    );

    expect(analyzer.setImportPaths).toHaveBeenCalledWith(['/well-known'], new Map());
  });

  it('should add well-known cache dir to analyzer', () => {
    const settings: Settings = defaultSettings;
    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      '/cache-dir'
    );

    expect(analyzer.setImportPaths).toHaveBeenCalledWith(['/cache-dir'], new Map());
  });

  it('should combine includes with well-known paths', () => {
    const settings: Settings = {
      ...defaultSettings,
      protobuf: {
        ...defaultSettings.protobuf,
        includes: ['/path1'],
      },
    };

    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      '/well-known',
      '/cache-dir'
    );

    expect(analyzer.setImportPaths).toHaveBeenCalledWith(['/path1', '/well-known', '/cache-dir'], new Map());
  });

  it('should not duplicate well-known paths', () => {
    const settings: Settings = {
      ...defaultSettings,
      protobuf: {
        ...defaultSettings.protobuf,
        includes: ['/well-known'],
      },
    };

    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      '/well-known',
      undefined
    );

    expect(analyzer.setImportPaths).toHaveBeenCalledWith(['/well-known'], new Map());
  });

  it('passes explicit includes to protoc after its own options, excluding internal stubs (#132, #82)', () => {
    const settings = {
      protobuf: {
        ...defaultSettings.protobuf,
        includes: ['${workspaceFolder}/googleapis', 'example.com/repo=protos'],
        protoc: { ...defaultSettings.protobuf.protoc, options: ['-I', 'first'] },
      },
    };
    const root = path.resolve('project');
    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      '/protoc/include',
      '/stubs',
      [root]
    );
    expect(protocCompiler.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        options: [
          '-I',
          'first',
          // Variable expansion preserves the configured slash until protoc normalizes the path.
          `--proto_path=${root}/googleapis`,
          '--proto_path=example.com/repo=' + path.join(root, 'protos'),
        ],
      })
    );
    expect(settings.protobuf.protoc.options).toEqual(['-I', 'first']);
  });

  it('should update protoc compiler settings', () => {
    const settings: Settings = defaultSettings;
    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined
    );

    expect(protocCompiler.updateSettings).toHaveBeenCalledWith({
      path: settings.protobuf.protoc.path,
      compileOnSave: settings.protobuf.protoc.compileOnSave,
      compileAllPath: settings.protobuf.protoc.compileAllPath,
      useAbsolutePath: settings.protobuf.protoc.useAbsolutePath,
      options: settings.protobuf.protoc.options,
      excludePatterns: settings.protobuf.protoc.excludePatterns || [],
    });
  });

  it('should update breaking change detector settings', () => {
    const settings: Settings = defaultSettings;
    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined
    );

    expect(breakingChangeDetector.updateSettings).toHaveBeenCalledWith({
      enabled: settings.protobuf.breaking.enabled,
      againstStrategy: settings.protobuf.breaking.againstStrategy,
      againstGitRef: settings.protobuf.breaking.againstGitRef,
      againstFilePath: settings.protobuf.breaking.againstFilePath,
    });
  });

  it('should update external linter settings', () => {
    const settings: Settings = defaultSettings;
    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined
    );

    expect(externalLinter.updateSettings).toHaveBeenCalledWith({
      enabled: settings.protobuf.externalLinter.enabled,
      linter: settings.protobuf.externalLinter.linter,
      bufPath: settings.protobuf.externalLinter.bufPath,
      protolintPath: settings.protobuf.externalLinter.protolintPath,
      apiLinterPath: settings.protobuf.externalLinter.apiLinterPath,
      bufConfigPath: settings.protobuf.externalLinter.bufConfigPath,
      protolintConfigPath: settings.protobuf.externalLinter.protolintConfigPath,
      apiLinterConfigPath: settings.protobuf.externalLinter.apiLinterConfigPath,
      includePaths: [],
      protoSrcsDir: '',
      ignorePatterns: [],
      runOnSave: settings.protobuf.externalLinter.runOnSave,
    });
  });

  it('enables the clang-format process for the Google preset without requiring a second setting', () => {
    const settings = resolveSettings({ formatter: { preset: 'google' } });
    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined
    );
    expect(clangFormat.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
  });

  it('should update clang-format settings', () => {
    const settings: Settings = defaultSettings;
    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined
    );

    expect(clangFormat.updateSettings).toHaveBeenCalledWith({
      enabled: settings.protobuf.clangFormat.enabled,
      path: settings.protobuf.clangFormat.path,
      style: settings.protobuf.clangFormat.style,
      fallbackStyle: settings.protobuf.clangFormat.fallbackStyle,
      configPath: settings.protobuf.clangFormat.configPath,
    });
  });

  it('expands workspace variables in tool paths and clang-format file style', () => {
    const workspaceFolders = ['/workspaces/project'];
    const settings = JSON.parse(JSON.stringify(defaultSettings)) as Settings;

    settings.protobuf.protoc.path = '${workspaceFolder}/bin/protoc';
    settings.protobuf.protoc.compileAllPath = '${workspaceFolder}/all-protos';
    settings.protobuf.breaking = {
      ...settings.protobuf.breaking,
      enabled: true,
      againstStrategy: 'file',
      againstGitRef: 'HEAD',
      againstFilePath: '${workspaceFolder}/baselines/current.proto',
    };
    settings.protobuf.externalLinter = {
      ...settings.protobuf.externalLinter,
      enabled: true,
      linter: 'buf',
      bufPath: '${workspaceFolder}/tools/buf',
      protolintPath: '${workspaceFolder}/tools/protolint',
      bufConfigPath: '${workspaceFolder}/configs/buf.yaml',
      protolintConfigPath: '${workspaceFolder}/configs/protolint.yaml',
      runOnSave: true,
    };
    settings.protobuf.buf = {
      path: '${workspaceFolder}/custom/buf',
    };
    settings.protobuf.clangFormat = {
      ...settings.protobuf.clangFormat,
      enabled: true,
      path: '${workspaceFolder}/bin/clang-format',
      style: 'file:${workspaceFolder}/config/codestyle/.clang-format',
      fallbackStyle: 'Google',
      configPath: '${workspaceFolder}/configs/.clang-format',
    };

    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined,
      workspaceFolders
    );

    expect(protocCompiler.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        path: '/workspaces/project/bin/protoc',
        compileAllPath: '/workspaces/project/all-protos',
      })
    );

    expect(breakingChangeDetector.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        againstFilePath: '/workspaces/project/baselines/current.proto',
      })
    );

    expect(externalLinter.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        bufPath: '/workspaces/project/tools/buf',
        protolintPath: '/workspaces/project/tools/protolint',
        bufConfigPath: '/workspaces/project/configs/buf.yaml',
        protolintConfigPath: '/workspaces/project/configs/protolint.yaml',
      })
    );

    expect(formatter.setBufPath).toHaveBeenCalledWith(
      '/workspaces/project/custom/buf',
      new Map([['/workspaces/project', '/workspaces/project/custom/buf']])
    );

    expect(clangFormat.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        path: '/workspaces/project/bin/clang-format',
        style: 'file:/workspaces/project/config/codestyle/.clang-format',
        configPath: '/workspaces/project/configs/.clang-format',
      })
    );
  });

  it.each([
    ['error', LogLevel.ERROR],
    ['debug', LogLevel.DEBUG],
  ] as const)('sets the %s log level', (logLevel, expected) => {
    const settings: Settings = {
      ...defaultSettings,
      protobuf: {
        ...defaultSettings.protobuf,
        debug: {
          verboseLogging: true,
          logLevel,
        },
      },
    };

    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined
    );

    expect(logger.setVerboseLogging).toHaveBeenCalledWith(true);
    expect(logger.setLevel).toHaveBeenCalledWith(expected);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Verbose logging enabled'));
  });

  it('should handle missing debug settings', () => {
    const settings: Settings = {
      ...defaultSettings,
      protobuf: {
        ...defaultSettings.protobuf,
        debug: undefined as any,
      },
    };

    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined
    );

    expect(logger.setVerboseLogging).not.toHaveBeenCalled();
  });

  it('should handle null/undefined diagnostic settings', () => {
    const settings: Settings = {
      ...defaultSettings,
      protobuf: {
        ...defaultSettings.protobuf,
        diagnostics: {
          ...defaultSettings.protobuf.diagnostics,
          deprecatedUsage: undefined as any,
          unusedSymbols: undefined as any,
          circularDependencies: undefined as any,
          documentationComments: undefined as any,
        },
      },
    };

    updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined
    );

    expect(diagnosticsProvider.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        deprecatedUsage: false,
        unusedSymbols: false,
        circularDependencies: true,
        documentationComments: false,
      })
    );
  });

  it('should return empty protoSrcsDir when not set', () => {
    const settings: Settings = defaultSettings;
    const result = updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined
    );

    expect(result.protoSrcsDir).toBe('');
  });

  it('should return protoSrcsDir when set', () => {
    const settings: Settings = {
      ...defaultSettings,
      protobuf: {
        ...defaultSettings.protobuf,
        protoSrcsDir: 'protos',
      },
    };

    const result = updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined
    );

    expect(result.protoSrcsDir).toBe('protos');
  });

  it('should expand variables in protoSrcsDir', () => {
    const settings: Settings = {
      ...defaultSettings,
      protobuf: {
        ...defaultSettings.protobuf,
        protoSrcsDir: '${workspaceFolder}/src/protos',
      },
    };

    const result = updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined,
      ['/workspace']
    );

    expect(result.protoSrcsDir).toBe('/workspace/src/protos');
  });

  it('should return empty workspace ignore patterns when not set', () => {
    const settings: Settings = defaultSettings;
    const result = updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined
    );

    expect(result.workspaceIgnorePatterns).toEqual([]);
  });

  it('should expand variables in workspace ignore patterns', () => {
    const settings: Settings = {
      ...defaultSettings,
      protobuf: {
        ...defaultSettings.protobuf,
        workspace: {
          ignorePatterns: ['build', '${workspaceFolder}/generated'],
        },
      },
    };

    const result = updateProvidersWithSettings(
      settings,
      diagnosticsProvider,
      formatter,
      renumberProvider,
      analyzer,
      protocCompiler,
      breakingChangeDetector,
      externalLinter,
      clangFormat,
      undefined,
      undefined,
      ['/workspace']
    );

    expect(result.workspaceIgnorePatterns).toEqual(['build', '/workspace/generated']);
  });

  describe('proto path extraction edge cases', () => {
    it('should handle --proto_path with space-separated value', () => {
      const settings: Settings = {
        ...defaultSettings,
        protobuf: {
          ...defaultSettings.protobuf,
          protoc: {
            ...defaultSettings.protobuf.protoc,
            options: ['--proto_path', '/path/with/space'],
          },
        },
      };

      updateProvidersWithSettings(
        settings,
        diagnosticsProvider,
        formatter,
        renumberProvider,
        analyzer,
        protocCompiler,
        breakingChangeDetector,
        externalLinter,
        clangFormat,
        undefined,
        undefined
      );

      const importPaths = (analyzer.setImportPaths as jest.Mock).mock.calls[0][0];
      expect(importPaths).toContain('/path/with/space');
    });

    it('should handle --proto-path with space-separated value', () => {
      const settings: Settings = {
        ...defaultSettings,
        protobuf: {
          ...defaultSettings.protobuf,
          protoc: {
            ...defaultSettings.protobuf.protoc,
            options: ['--proto-path', '/path/hyphen/space'],
          },
        },
      };

      updateProvidersWithSettings(
        settings,
        diagnosticsProvider,
        formatter,
        renumberProvider,
        analyzer,
        protocCompiler,
        breakingChangeDetector,
        externalLinter,
        clangFormat,
        undefined,
        undefined
      );

      const importPaths = (analyzer.setImportPaths as jest.Mock).mock.calls[0][0];
      expect(importPaths).toContain('/path/hyphen/space');
    });

    it('should handle -I with space-separated value', () => {
      const settings: Settings = {
        ...defaultSettings,
        protobuf: {
          ...defaultSettings.protobuf,
          protoc: {
            ...defaultSettings.protobuf.protoc,
            options: ['-I', '/path/after/dash/I'],
          },
        },
      };

      updateProvidersWithSettings(
        settings,
        diagnosticsProvider,
        formatter,
        renumberProvider,
        analyzer,
        protocCompiler,
        breakingChangeDetector,
        externalLinter,
        clangFormat,
        undefined,
        undefined
      );

      const importPaths = (analyzer.setImportPaths as jest.Mock).mock.calls[0][0];
      expect(importPaths).toContain('/path/after/dash/I');
    });

    it('should handle missing next value after --proto_path', () => {
      const settings: Settings = {
        ...defaultSettings,
        protobuf: {
          ...defaultSettings.protobuf,
          protoc: {
            ...defaultSettings.protobuf.protoc,
            options: ['--proto_path'], // No value after
          },
        },
      };

      updateProvidersWithSettings(
        settings,
        diagnosticsProvider,
        formatter,
        renumberProvider,
        analyzer,
        protocCompiler,
        breakingChangeDetector,
        externalLinter,
        clangFormat,
        undefined,
        undefined
      );

      // Should not throw
      expect(analyzer.setImportPaths).toHaveBeenCalled();
    });

    it('should handle empty options array', () => {
      const settings: Settings = {
        ...defaultSettings,
        protobuf: {
          ...defaultSettings.protobuf,
          protoc: {
            ...defaultSettings.protobuf.protoc,
            options: [],
          },
        },
      };

      updateProvidersWithSettings(
        settings,
        diagnosticsProvider,
        formatter,
        renumberProvider,
        analyzer,
        protocCompiler,
        breakingChangeDetector,
        externalLinter,
        clangFormat,
        undefined,
        undefined
      );

      expect(analyzer.setImportPaths).toHaveBeenCalled();
    });

    it('should handle null options in array', () => {
      const settings: Settings = {
        ...defaultSettings,
        protobuf: {
          ...defaultSettings.protobuf,
          protoc: {
            ...defaultSettings.protobuf.protoc,
            options: [null as any, undefined as any, '--proto_path=/valid'],
          },
        },
      };

      updateProvidersWithSettings(
        settings,
        diagnosticsProvider,
        formatter,
        renumberProvider,
        analyzer,
        protocCompiler,
        breakingChangeDetector,
        externalLinter,
        clangFormat,
        undefined,
        undefined
      );

      const importPaths = (analyzer.setImportPaths as jest.Mock).mock.calls[0][0];
      expect(importPaths).toContain('/valid');
    });
  });

  describe('variable expansion edge cases', () => {
    it('should expand ${workspaceRoot} variable', () => {
      const settings: Settings = {
        ...defaultSettings,
        protobuf: {
          ...defaultSettings.protobuf,
          includes: ['${workspaceRoot}/protos'],
        },
      };

      updateProvidersWithSettings(
        settings,
        diagnosticsProvider,
        formatter,
        renumberProvider,
        analyzer,
        protocCompiler,
        breakingChangeDetector,
        externalLinter,
        clangFormat,
        undefined,
        undefined,
        ['/workspace']
      );

      const importPaths = (analyzer.setImportPaths as jest.Mock).mock.calls[0][0];
      expect(importPaths).toContain('/workspace/protos');
    });

    it('should expand ${workspaceFolderBasename} variable', () => {
      const settings: Settings = {
        ...defaultSettings,
        protobuf: {
          ...defaultSettings.protobuf,
          includes: ['/${workspaceFolderBasename}/protos'],
        },
      };

      updateProvidersWithSettings(
        settings,
        diagnosticsProvider,
        formatter,
        renumberProvider,
        analyzer,
        protocCompiler,
        breakingChangeDetector,
        externalLinter,
        clangFormat,
        undefined,
        undefined,
        ['/path/to/myproject']
      );

      const importPaths = (analyzer.setImportPaths as jest.Mock).mock.calls[0][0];
      expect(importPaths).toContain('/myproject/protos');
    });

    it('should expand ${env:VAR} variables', () => {
      process.env.MY_TEST_VAR = '/from/env';
      const settings: Settings = {
        ...defaultSettings,
        protobuf: {
          ...defaultSettings.protobuf,
          includes: ['${env:MY_TEST_VAR}/protos'],
        },
      };

      updateProvidersWithSettings(
        settings,
        diagnosticsProvider,
        formatter,
        renumberProvider,
        analyzer,
        protocCompiler,
        breakingChangeDetector,
        externalLinter,
        clangFormat,
        undefined,
        undefined
      );

      const importPaths = (analyzer.setImportPaths as jest.Mock).mock.calls[0][0];
      expect(importPaths).toContain('/from/env/protos');
      delete process.env.MY_TEST_VAR;
    });

    it('should expand ${env.VAR} variables (dot syntax)', () => {
      process.env.MY_DOT_VAR = '/dot/env';
      const settings: Settings = {
        ...defaultSettings,
        protobuf: {
          ...defaultSettings.protobuf,
          includes: ['${env.MY_DOT_VAR}/protos'],
        },
      };

      updateProvidersWithSettings(
        settings,
        diagnosticsProvider,
        formatter,
        renumberProvider,
        analyzer,
        protocCompiler,
        breakingChangeDetector,
        externalLinter,
        clangFormat,
        undefined,
        undefined
      );

      const importPaths = (analyzer.setImportPaths as jest.Mock).mock.calls[0][0];
      expect(importPaths).toContain('/dot/env/protos');
      delete process.env.MY_DOT_VAR;
    });

    it('should handle missing env variables', () => {
      const settings: Settings = {
        ...defaultSettings,
        protobuf: {
          ...defaultSettings.protobuf,
          includes: ['${env:NONEXISTENT_VAR}/protos'],
        },
      };

      updateProvidersWithSettings(
        settings,
        diagnosticsProvider,
        formatter,
        renumberProvider,
        analyzer,
        protocCompiler,
        breakingChangeDetector,
        externalLinter,
        clangFormat,
        undefined,
        undefined
      );

      const importPaths = (analyzer.setImportPaths as jest.Mock).mock.calls[0][0];
      // An absent variable must not turn a relative search into a filesystem-root scan.
      expect(importPaths).toEqual([]);
    });

    it('should handle empty workspace folders', () => {
      const settings: Settings = {
        ...defaultSettings,
        protobuf: {
          ...defaultSettings.protobuf,
          includes: ['${workspaceFolder}/protos'],
        },
      };

      updateProvidersWithSettings(
        settings,
        diagnosticsProvider,
        formatter,
        renumberProvider,
        analyzer,
        protocCompiler,
        breakingChangeDetector,
        externalLinter,
        clangFormat,
        undefined,
        undefined,
        [] // Empty workspace folders
      );

      const importPaths = (analyzer.setImportPaths as jest.Mock).mock.calls[0][0];
      // An absent variable must not turn a relative search into a filesystem-root scan.
      expect(importPaths).toEqual([]);
    });

    it('should handle whitespace-only path setting', () => {
      const settings: Settings = {
        ...defaultSettings,
        protobuf: {
          ...defaultSettings.protobuf,
          includes: ['   '], // Just whitespace
        },
      };

      updateProvidersWithSettings(
        settings,
        diagnosticsProvider,
        formatter,
        renumberProvider,
        analyzer,
        protocCompiler,
        breakingChangeDetector,
        externalLinter,
        clangFormat,
        undefined,
        undefined
      );

      expect(analyzer.setImportPaths).toHaveBeenCalled();
    });
  });

  describe('buf workspace config collection', () => {
    it('should collect paths from buf.yaml in workspace folders', () => {
      const workspaceFolder = '/workspace';
      const bufConfigPath = path.join(workspaceFolder, 'buf.yaml');

      (fs.existsSync as jest.Mock).mockImplementation((p: string) => {
        return p === bufConfigPath;
      });

      // Mock bufConfigProvider (we need to access it differently since it's imported)
      jest.doMock('../../services/bufConfig', () => ({
        bufConfigProvider: {
          getProtoRoots: jest.fn().mockReturnValue(['/workspace/proto1', '/workspace/proto2']),
          getWorkDirectories: jest.fn().mockReturnValue([]),
        },
      }));

      const settings: Settings = defaultSettings;

      updateProvidersWithSettings(
        settings,
        diagnosticsProvider,
        formatter,
        renumberProvider,
        analyzer,
        protocCompiler,
        breakingChangeDetector,
        externalLinter,
        clangFormat,
        undefined,
        undefined,
        [workspaceFolder]
      );

      expect(analyzer.setImportPaths).toHaveBeenCalled();
    });

    it('should handle empty workspace folder in array', () => {
      const settings: Settings = defaultSettings;

      updateProvidersWithSettings(
        settings,
        diagnosticsProvider,
        formatter,
        renumberProvider,
        analyzer,
        protocCompiler,
        breakingChangeDetector,
        externalLinter,
        clangFormat,
        undefined,
        undefined,
        ['', '/workspace', ''] // Has empty strings
      );

      expect(analyzer.setImportPaths).toHaveBeenCalled();
    });
  });

  describe('codeActionsProvider update', () => {
    it('should update codeActionsProvider when provided', () => {
      const codeActionsProvider = {
        updateSettings: jest.fn(),
      } as any;

      const settings: Settings = defaultSettings;

      updateProvidersWithSettings(
        settings,
        diagnosticsProvider,
        formatter,
        renumberProvider,
        analyzer,
        protocCompiler,
        breakingChangeDetector,
        externalLinter,
        clangFormat,
        undefined,
        undefined,
        [],
        codeActionsProvider
      );

      expect(codeActionsProvider.updateSettings).toHaveBeenCalledWith({
        renumberOnFormat: settings.protobuf.renumber.onFormat,
        formatterEnabled: settings.protobuf.formatter?.enabled ?? true,
        organizeImports: {
          enabled: settings.protobuf.organizeImports?.enabled ?? true,
          groupByCategory: settings.protobuf.organizeImports?.groupByCategory ?? true,
        },
      });
    });

    it('should not throw when codeActionsProvider is undefined', () => {
      const settings: Settings = defaultSettings;

      expect(() => {
        updateProvidersWithSettings(
          settings,
          diagnosticsProvider,
          formatter,
          renumberProvider,
          analyzer,
          protocCompiler,
          breakingChangeDetector,
          externalLinter,
          clangFormat,
          undefined,
          undefined,
          [],
          undefined // No codeActionsProvider
        );
      }).not.toThrow();
    });
  });

  describe('google protos deduplication - nanopb scenario', () => {
    /**
     * These tests cover GitHub issue #38 where users with nanopb had duplicate
     * google/protobuf protos - one from their nanopb directory and one from
     * the system protoc installation.
     */

    it('should skip system well-known paths when user provides google protos', () => {
      // Simulate nanopb providing google/protobuf/timestamp.proto
      const nanopbPath = '/workspace/nanopb/generator/proto';
      const userGoogleProtoPath = path.join(nanopbPath, 'google/protobuf/timestamp.proto');
      const systemWellKnownPath = '/usr/local/include';

      (fs.existsSync as jest.Mock).mockImplementation((p: string) => {
        // User's nanopb directory contains google protos
        if (p === userGoogleProtoPath) {
          return true;
        }
        return false;
      });

      const settings: Settings = {
        ...defaultSettings,
        protobuf: {
          ...defaultSettings.protobuf,
          includes: [nanopbPath],
        },
      };

      updateProvidersWithSettings(
        settings,
        diagnosticsProvider,
        formatter,
        renumberProvider,
        analyzer,
        protocCompiler,
        breakingChangeDetector,
        externalLinter,
        clangFormat,
        systemWellKnownPath, // This should be skipped
        '/cache/well-known', // This should also be skipped
        ['/workspace']
      );

      // User path should be included
      expect(analyzer.setImportPaths).toHaveBeenCalled();
      const importPaths = (analyzer.setImportPaths as jest.Mock).mock.calls[0][0];
      expect(importPaths).toContain(nanopbPath);

      // System paths should NOT be included when user has google protos
      expect(importPaths).not.toContain(systemWellKnownPath);
      expect(importPaths).not.toContain('/cache/well-known');

      // Should log that user-supplied google protos were detected
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('User-supplied google protos detected'));
    });

    it('should include system well-known paths when user does NOT provide google protos', () => {
      const userPath = '/workspace/protos';
      const systemWellKnownPath = '/usr/local/include';

      (fs.existsSync as jest.Mock).mockImplementation(() => {
        // User's directory does NOT contain google protos
        return false;
      });

      const settings: Settings = {
        ...defaultSettings,
        protobuf: {
          ...defaultSettings.protobuf,
          includes: [userPath],
        },
      };

      updateProvidersWithSettings(
        settings,
        diagnosticsProvider,
        formatter,
        renumberProvider,
        analyzer,
        protocCompiler,
        breakingChangeDetector,
        externalLinter,
        clangFormat,
        systemWellKnownPath,
        '/cache/well-known',
        ['/workspace']
      );

      // Both user and system paths should be included
      const importPaths = (analyzer.setImportPaths as jest.Mock).mock.calls[0][0];
      expect(importPaths).toContain(userPath);
      expect(importPaths).toContain(systemWellKnownPath);
      expect(importPaths).toContain('/cache/well-known');
    });

    it('should prefer user paths over system paths by adding them first', () => {
      const userPath = '/workspace/protos';
      const systemWellKnownPath = '/usr/local/include';

      (fs.existsSync as jest.Mock).mockReturnValue(false);

      const settings: Settings = {
        ...defaultSettings,
        protobuf: {
          ...defaultSettings.protobuf,
          includes: [userPath],
        },
      };

      updateProvidersWithSettings(
        settings,
        diagnosticsProvider,
        formatter,
        renumberProvider,
        analyzer,
        protocCompiler,
        breakingChangeDetector,
        externalLinter,
        clangFormat,
        systemWellKnownPath,
        undefined,
        ['/workspace']
      );

      const importPaths = (analyzer.setImportPaths as jest.Mock).mock.calls[0][0];

      // User paths should come before system paths
      const userIndex = importPaths.indexOf(userPath);
      const systemIndex = importPaths.indexOf(systemWellKnownPath);
      expect(userIndex).toBeLessThan(systemIndex);
    });
  });
});
