import { createMockVscode, createMockTextEditor } from '../../__tests__/testUtils';

const mockVscodeModule = createMockVscode();

jest.mock('vscode', () => mockVscodeModule, { virtual: true });

jest.mock(
  'vscode-languageclient/node',
  () => ({
    LanguageClient: jest.fn(),
    CodeActionKind: {
      QuickFix: 'quickfix',
      Refactor: 'refactor',
      Source: 'source',
      SourceOrganizeImports: 'source.organizeImports',
    },
  }),
  { virtual: true }
);

import * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import { registerFormatCommand } from '../format';
import { registerCompileCommands } from '../compile';
import { registerGoToDefinitionCommand } from '../definition';
import { registerBreakingCommands } from '../breaking';
import { registerLinterCommands } from '../linter';
import { registerRenumberCommands } from '../renumber';
import { registerAllCommands } from '../index';
import { REQUEST_METHODS, VALIDATION_MESSAGES, SUCCESS_MESSAGES } from '../../../server/utils/constants';

const mockVscode = vscode as unknown as {
  commands: {
    registerCommand: jest.Mock;
    executeCommand: jest.Mock;
  };
  languages: {
    createDiagnosticCollection: jest.Mock;
  };
  window: {
    activeTextEditor: any;
    showWarningMessage: jest.Mock;
    showInformationMessage: jest.Mock;
    showErrorMessage: jest.Mock;
    showQuickPick: jest.Mock;
    showTextDocument: jest.Mock;
    createOutputChannel: jest.Mock;
  };
  workspace: {
    workspaceFolders: unknown;
    applyEdit: jest.Mock;
    getConfiguration: jest.Mock;
    onDidSaveTextDocument: jest.Mock;
    openTextDocument: jest.Mock;
  };
  env: {
    openExternal: jest.Mock;
    clipboard: { writeText: jest.Mock };
  };
};

describe('Client Commands', () => {
  let mockClient: jest.Mocked<LanguageClient>;
  let mockContext: vscode.ExtensionContext;

  beforeEach(() => {
    jest.clearAllMocks();
    mockVscode.languages.createDiagnosticCollection.mockImplementation(() => ({
      set: jest.fn(),
      delete: jest.fn(),
      dispose: jest.fn(),
    }));
    mockVscode.window.createOutputChannel.mockImplementation(() => ({
      appendLine: jest.fn(),
      show: jest.fn(),
      clear: jest.fn(),
    }));
    mockVscode.window.showInformationMessage.mockResolvedValue(undefined);

    mockClient = {
      sendRequest: jest.fn(),
      onRequest: jest.fn(),
      start: jest.fn(),
      stop: jest.fn(),
      onReady: jest.fn(),
      onNotification: jest.fn(),
      onDidChangeState: jest.fn(),
      dispose: jest.fn(),
      outputChannel: undefined,
      clientOptions: {} as never,
      info: {} as never,
      state: 1 as never,
    } as unknown as jest.Mocked<LanguageClient>;

    mockContext = {
      subscriptions: [],
      workspaceState: {
        get: jest.fn(),
        update: jest.fn(),
      },
      globalState: {
        get: jest.fn(),
        update: jest.fn(),
      },
      extensionUri: { fsPath: '/test/extension' } as never,
      extensionPath: '/test/extension',
      storagePath: '/test/storage',
      globalStoragePath: '/test/global-storage',
      logPath: '/test/log',
      extensionMode: 1 as never,
      environmentVariableCollection: {} as never,
      secrets: {} as never,
    } as unknown as vscode.ExtensionContext;
  });

  describe('Format Command', () => {
    it('should register format document command', () => {
      const disposable = registerFormatCommand(mockContext, mockClient);

      expect(mockVscode.commands.registerCommand).toHaveBeenCalledWith('protobuf.formatDocument', expect.any(Function));
      expect(disposable).toBeDefined();
    });

    it('should format active proto document', async () => {
      const mockEditor = {
        document: {
          languageId: 'proto',
          uri: { toString: () => 'file://test.proto' },
        },
      };
      mockVscode.window.activeTextEditor = mockEditor;

      registerFormatCommand(mockContext, mockClient);
      const commandHandler = mockVscode.commands.registerCommand.mock.calls[0][1];

      await commandHandler();

      expect(mockVscode.commands.executeCommand).toHaveBeenCalledWith('editor.action.formatDocument');
    });

    it('should not format non-proto documents', async () => {
      const mockEditor = {
        document: {
          languageId: 'javascript',
          uri: { toString: () => 'file://test.js' },
        },
      };
      mockVscode.window.activeTextEditor = mockEditor;

      registerFormatCommand(mockContext, mockClient);
      const commandHandler = mockVscode.commands.registerCommand.mock.calls[0][1];

      await commandHandler();

      expect(mockVscode.commands.executeCommand).not.toHaveBeenCalled();
    });

    it('should handle no active editor', async () => {
      mockVscode.window.activeTextEditor = undefined;

      registerFormatCommand(mockContext, mockClient);
      const commandHandler = mockVscode.commands.registerCommand.mock.calls[0][1];

      await commandHandler();

      expect(mockVscode.commands.executeCommand).not.toHaveBeenCalled();
    });
  });

  describe('Compile Commands', () => {
    it('should register compile file and all commands', () => {
      const disposables = registerCompileCommands(mockContext, mockClient);

      expect(disposables).toHaveLength(2);
      expect(mockVscode.commands.registerCommand).toHaveBeenCalledWith('protobuf.compileFile', expect.any(Function));
      expect(mockVscode.commands.registerCommand).toHaveBeenCalledWith('protobuf.compileAll', expect.any(Function));
    });

    it('should compile active proto file successfully', async () => {
      const mockEditor = {
        document: {
          languageId: 'proto',
          uri: { toString: () => 'file://test.proto' },
          fsPath: '/test/test.proto',
        },
      };
      mockVscode.window.activeTextEditor = mockEditor;

      mockClient.sendRequest.mockResolvedValueOnce(true).mockResolvedValueOnce({ success: true });

      registerCompileCommands(mockContext, mockClient);
      const compileFileHandler = mockVscode.commands.registerCommand.mock.calls.find(
        ([command]: [string]) => command === 'protobuf.compileFile'
      )![1];

      await compileFileHandler();

      expect(mockClient.sendRequest).toHaveBeenCalledWith(REQUEST_METHODS.IS_PROTOC_AVAILABLE, {});
      expect(mockClient.sendRequest).toHaveBeenCalledWith(REQUEST_METHODS.COMPILE_FILE, {
        uri: 'file://test.proto',
      });
      expect(mockVscode.window.showInformationMessage).toHaveBeenCalledWith(SUCCESS_MESSAGES.COMPILED_SUCCESSFULLY);
    });

    it('should show warning for non-proto file', async () => {
      const mockEditor = {
        document: {
          languageId: 'javascript',
          uri: { toString: () => 'file://test.js' },
          fsPath: '/test/test.js',
        },
      };
      mockVscode.window.activeTextEditor = mockEditor;

      registerCompileCommands(mockContext, mockClient);
      const compileFileHandler = mockVscode.commands.registerCommand.mock.calls.find(
        ([command]: [string]) => command === 'protobuf.compileFile'
      )![1];

      await compileFileHandler();

      expect(mockVscode.window.showWarningMessage).toHaveBeenCalledWith(VALIDATION_MESSAGES.NO_PROTO_FILE);
    });

    it('should handle protoc not available', async () => {
      const mockEditor = {
        document: {
          languageId: 'proto',
          uri: { toString: () => 'file://test.proto' },
          fsPath: '/test/test.proto',
        },
      };
      mockVscode.window.activeTextEditor = mockEditor;

      mockClient.sendRequest.mockResolvedValueOnce(false);
      mockVscode.window.showErrorMessage.mockResolvedValueOnce('Configure Path');

      registerCompileCommands(mockContext, mockClient);
      const compileFileHandler = mockVscode.commands.registerCommand.mock.calls.find(
        ([command]: [string]) => command === 'protobuf.compileFile'
      )![1];

      await compileFileHandler();

      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining('protoc is not available'),
        'Configure Path',
        'Install protoc'
      );
      expect(mockVscode.commands.executeCommand).toHaveBeenCalledWith(
        'workbench.action.openSettings',
        'protobuf.protoc.path'
      );
    });

    it('should compile all files successfully', async () => {
      mockVscode.workspace.workspaceFolders = [{ uri: { fsPath: '/test/workspace' } }];

      mockClient.sendRequest.mockResolvedValueOnce(true).mockResolvedValueOnce({ success: true, fileCount: 5 });

      registerCompileCommands(mockContext, mockClient);
      const compileAllHandler = mockVscode.commands.registerCommand.mock.calls.find(
        ([command]: [string]) => command === 'protobuf.compileAll'
      )![1];

      await compileAllHandler();

      expect(mockClient.sendRequest).toHaveBeenCalledWith(REQUEST_METHODS.IS_PROTOC_AVAILABLE, {});
      expect(mockClient.sendRequest).toHaveBeenCalledWith(REQUEST_METHODS.COMPILE_ALL, {
        workspaceRoot: '/test/workspace',
      });
      expect(mockVscode.window.showInformationMessage).toHaveBeenCalledWith(SUCCESS_MESSAGES.COMPILED_ALL(5));
    });

    it('should handle no workspace folders for compile all', async () => {
      mockVscode.workspace.workspaceFolders = undefined;

      registerCompileCommands(mockContext, mockClient);
      const compileAllHandler = mockVscode.commands.registerCommand.mock.calls.find(
        ([command]: [string]) => command === 'protobuf.compileAll'
      )![1];

      await compileAllHandler();

      expect(mockVscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('No workspace folder'));
    });
  });

  describe('Go To Definition Command', () => {
    it('should register go to definition command', () => {
      const disposable = registerGoToDefinitionCommand(mockContext, mockClient);

      expect(mockVscode.commands.registerCommand).toHaveBeenCalledWith('protobuf.goToDefinition', expect.any(Function));
      expect(disposable).toBeDefined();
    });

    it('should execute reveal definition for proto files', () => {
      const mockEditor = {
        document: { languageId: 'proto' },
      };
      mockVscode.window.activeTextEditor = mockEditor;

      registerGoToDefinitionCommand(mockContext, mockClient);
      const commandHandler = mockVscode.commands.registerCommand.mock.calls[0][1];

      commandHandler();

      expect(mockVscode.commands.executeCommand).toHaveBeenCalledWith('editor.action.revealDefinition');
    });

    it('should not execute for non-proto files', () => {
      const mockEditor = {
        document: { languageId: 'javascript' },
      };
      mockVscode.window.activeTextEditor = mockEditor;

      registerGoToDefinitionCommand(mockContext, mockClient);
      const commandHandler = mockVscode.commands.registerCommand.mock.calls[0][1];

      commandHandler();

      expect(mockVscode.commands.executeCommand).not.toHaveBeenCalled();
    });
  });

  describe('Breaking Changes Commands', () => {
    it('should register breaking changes command', () => {
      const disposables = registerBreakingCommands(mockContext, mockClient);

      expect(disposables).toHaveLength(1);
      expect(mockVscode.commands.registerCommand).toHaveBeenCalledWith(
        'protobuf.checkBreakingChanges',
        expect.any(Function)
      );
    });

    it('should show warning for non-proto file', async () => {
      mockVscode.window.activeTextEditor = {
        document: { languageId: 'javascript' },
      };

      registerBreakingCommands(mockContext, mockClient);
      const commandHandler = mockVscode.commands.registerCommand.mock.calls[0][1];

      await commandHandler();

      expect(mockVscode.window.showWarningMessage).toHaveBeenCalledWith(VALIDATION_MESSAGES.NO_PROTO_FILE);
    });

    it('should show success when no breaking changes', async () => {
      mockVscode.window.activeTextEditor = {
        document: {
          languageId: 'proto',
          uri: { toString: () => 'file://test.proto' },
        },
      };
      mockClient.sendRequest.mockResolvedValue({
        status: 'checked',
        baseline: 'main',
        changes: [],
      });

      registerBreakingCommands(mockContext, mockClient);
      const commandHandler = mockVscode.commands.registerCommand.mock.calls[0][1];

      await commandHandler();

      expect(mockVscode.window.showInformationMessage).toHaveBeenCalledWith(
        expect.stringContaining(SUCCESS_MESSAGES.NO_BREAKING_CHANGES)
      );
    });

    it('should show output panel when breaking changes detected', async () => {
      mockVscode.window.activeTextEditor = {
        document: {
          languageId: 'proto',
          uri: { toString: () => 'file://test.proto' },
        },
      };
      mockClient.sendRequest.mockResolvedValue({
        status: 'checked',
        baseline: 'main',
        changes: [
          { code: 'FIELD_NO_DELETE', level: 'error', message: 'Field deleted', location: { line: 5, character: 0 } },
        ],
      });

      registerBreakingCommands(mockContext, mockClient);
      const commandHandler = mockVscode.commands.registerCommand.mock.calls[0][1];

      await commandHandler();

      expect(mockVscode.window.createOutputChannel).toHaveBeenCalledWith('Protobuf Breaking Changes');
      expect(mockVscode.window.showWarningMessage).toHaveBeenCalledWith(
        expect.stringContaining('1 potential breaking change'),
        'Review locations'
      );
    });

    it('never reports success for a skipped comparison, and can open the baseline settings', async () => {
      mockVscode.window.activeTextEditor = {
        document: { languageId: 'proto', uri: { toString: () => 'file:///test.proto' } },
      };
      mockClient.sendRequest.mockResolvedValue({ status: 'unavailable', reason: 'Missing main' });
      mockVscode.window.showWarningMessage.mockResolvedValueOnce('Baseline settings');
      registerBreakingCommands(mockContext, mockClient);
      await mockVscode.commands.registerCommand.mock.calls[0][1]();
      expect(mockVscode.window.showWarningMessage).toHaveBeenCalledWith(
        expect.stringContaining('Missing main'),
        'Baseline settings'
      );
      expect(mockVscode.commands.executeCommand).toHaveBeenCalledWith(
        'workbench.action.openSettings',
        'protobuf.breaking'
      );
      expect(mockVscode.window.showInformationMessage).not.toHaveBeenCalled();
    });

    it('refuses a response with no confirmed check', async () => {
      mockVscode.window.activeTextEditor = {
        document: { languageId: 'proto', uri: { toString: () => 'file:///test.proto' } },
      };
      mockClient.sendRequest.mockResolvedValue({ changes: [] });
      registerBreakingCommands(mockContext, mockClient);
      await mockVscode.commands.registerCommand.mock.calls[0][1]();
      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('did not confirm'));
      expect(mockVscode.window.showInformationMessage).not.toHaveBeenCalled();
    });

    it.each([false, true])('reviews the exact location only for an unchanged document (changed %s)', async changed => {
      const document = {
        version: 1,
        languageId: 'proto',
        uri: { path: '/test.proto', toString: () => 'file:///test.proto' },
      };
      mockVscode.window.activeTextEditor = { document };
      mockClient.sendRequest.mockResolvedValue({
        status: 'checked',
        baseline: 'main',
        changes: [
          { code: 'FIELD_SAME_TYPE', message: 'Field changed', level: 'error', location: { line: 4, character: 7 } },
        ],
      });
      mockVscode.window.showWarningMessage.mockResolvedValueOnce('Review locations');
      mockVscode.window.showQuickPick.mockImplementationOnce(items => {
        if (changed) {
          document.version++;
        }
        return Promise.resolve(items[0]);
      });
      registerBreakingCommands(mockContext, mockClient);
      await mockVscode.commands.registerCommand.mock.calls[0][1]();
      expect(mockVscode.window.showQuickPick).toHaveBeenCalledWith(
        [expect.objectContaining({ description: 'FIELD_SAME_TYPE · Line 5, column 8' })],
        expect.anything()
      );
      if (changed) {
        expect(mockVscode.window.showTextDocument).not.toHaveBeenCalled();
        expect(mockVscode.window.showWarningMessage).toHaveBeenLastCalledWith(
          expect.stringContaining('schema changed')
        );
      } else {
        expect(mockVscode.window.showTextDocument).toHaveBeenCalledWith(
          document,
          expect.objectContaining({ selection: expect.anything() })
        );
      }
    });

    it('should handle errors gracefully', async () => {
      mockVscode.window.activeTextEditor = {
        document: {
          languageId: 'proto',
          uri: { toString: () => 'file://test.proto' },
        },
      };
      mockClient.sendRequest.mockRejectedValue(new Error('Connection failed'));

      registerBreakingCommands(mockContext, mockClient);
      const commandHandler = mockVscode.commands.registerCommand.mock.calls[0][1];

      await commandHandler();

      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('Connection failed'));
    });
  });

  describe('Linter Commands', () => {
    it('should register linter commands', () => {
      const disposables = registerLinterCommands(mockContext, mockClient);

      expect(disposables).toHaveLength(4);
      expect(mockVscode.languages.createDiagnosticCollection).toHaveBeenCalledWith('protobuf-linter');
      expect(mockVscode.commands.registerCommand).toHaveBeenCalledWith(
        'protobuf.runExternalLinter',
        expect.any(Function)
      );
      expect(mockVscode.commands.registerCommand).toHaveBeenCalledWith(
        'protobuf.showAvailableLintRules',
        expect.any(Function)
      );
    });

    it('should show warning for non-proto file when running linter', async () => {
      mockVscode.window.activeTextEditor = {
        document: { languageId: 'javascript' },
      };

      registerLinterCommands(mockContext, mockClient);
      const runLinterHandler = mockVscode.commands.registerCommand.mock.calls.find(
        ([command]: [string]) => command === 'protobuf.runExternalLinter'
      )![1];

      await runLinterHandler();

      expect(mockVscode.window.showWarningMessage).toHaveBeenCalledWith(VALIDATION_MESSAGES.NO_PROTO_FILE);
    });

    it('should show warning when linter not available', async () => {
      mockVscode.window.activeTextEditor = {
        document: {
          languageId: 'proto',
          uri: { toString: () => 'file://test.proto' },
        },
      };
      mockClient.sendRequest.mockResolvedValue({ available: false, linter: 'none' });
      mockVscode.window.showWarningMessage.mockResolvedValue(undefined);

      registerLinterCommands(mockContext, mockClient);
      const runLinterHandler = mockVscode.commands.registerCommand.mock.calls.find(
        ([command]: [string]) => command === 'protobuf.runExternalLinter'
      )![1];

      await runLinterHandler();

      expect(mockVscode.window.showWarningMessage).toHaveBeenCalledWith(
        expect.stringContaining('No external linter is configured'),
        'Configure Linter',
        'Learn More'
      );
    });

    it('should run linter and show success', async () => {
      mockVscode.window.activeTextEditor = {
        document: {
          languageId: 'proto',
          uri: { toString: () => 'file://test.proto' },
        },
      };
      mockClient.sendRequest
        .mockResolvedValueOnce({ available: true, linter: 'buf' })
        .mockResolvedValueOnce({ success: true, issueCount: 0 });

      registerLinterCommands(mockContext, mockClient);
      const runLinterHandler = mockVscode.commands.registerCommand.mock.calls.find(
        ([command]: [string]) => command === 'protobuf.runExternalLinter'
      )![1];

      await runLinterHandler();

      expect(mockVscode.window.showInformationMessage).toHaveBeenCalledWith(SUCCESS_MESSAGES.LINTER_PASSED);
    });

    it('should run the configured external linter when a proto document is saved', async () => {
      const document = {
        languageId: 'proto',
        uri: { toString: () => 'vscode-remote://ssh-remote+host/workspace/test.proto' },
      };
      mockVscode.workspace.getConfiguration.mockReturnValue({
        get: jest.fn((key: string, defaultValue: unknown) => {
          if (key === 'enabled' || key === 'runOnSave') {
            return true;
          }
          return defaultValue;
        }),
      });
      mockClient.sendRequest.mockResolvedValue({ success: true, issueCount: 0, diagnostics: [] });

      registerLinterCommands(mockContext, mockClient);
      const saveHandler = mockVscode.workspace.onDidSaveTextDocument.mock.calls.at(-1)?.[0];

      expect(saveHandler).toEqual(expect.any(Function));
      await saveHandler(document);
      expect(mockVscode.workspace.getConfiguration).toHaveBeenCalledWith('protobuf.externalLinter', document.uri);
      expect(mockClient.sendRequest).toHaveBeenCalledWith(REQUEST_METHODS.RUN_EXTERNAL_LINTER, {
        uri: 'vscode-remote://ssh-remote+host/workspace/test.proto',
      });
    });

    it('should surface linter issues with diagnostics and navigation options', async () => {
      mockVscode.window.activeTextEditor = {
        document: {
          languageId: 'proto',
          uri: { toString: () => 'file://test.proto', fsPath: '/workspace/test.proto' },
        },
      };
      mockClient.sendRequest.mockResolvedValueOnce({ available: true, linter: 'buf' }).mockResolvedValueOnce({
        success: true,
        issueCount: 1,
        diagnostics: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
            message: 'Test issue',
            severity: 1,
            source: 'buf',
            code: 'RULE',
          },
        ],
      });

      mockVscode.window.showInformationMessage.mockResolvedValue('Show Problems');

      registerLinterCommands(mockContext, mockClient);
      const runLinterHandler = mockVscode.commands.registerCommand.mock.calls.find(
        ([command]: [string]) => command === 'protobuf.runExternalLinter'
      )![1];

      await runLinterHandler();

      expect(mockClient.sendRequest).toHaveBeenCalledWith(REQUEST_METHODS.RUN_EXTERNAL_LINTER, {
        uri: 'file://test.proto',
      });
      expect(mockVscode.window.showErrorMessage).not.toHaveBeenCalled();
      expect(mockVscode.window.showInformationMessage).toHaveBeenCalledWith(
        SUCCESS_MESSAGES.LINTER_FOUND_ISSUES(1),
        'Show Problems',
        'Go to first issue',
        'View Lint Output'
      );
      expect(mockVscode.commands.executeCommand).toHaveBeenCalledWith('workbench.action.problems.focus');
      expect(mockVscode.window.createOutputChannel).toHaveBeenCalledWith('Protobuf Linter');
    });

    it('should show lint rules in output panel', async () => {
      mockClient.sendRequest.mockResolvedValue({
        rules: ['FIELD_NAMES_LOWER_SNAKE_CASE', 'MESSAGE_NAMES_CAMEL_CASE'],
      });

      registerLinterCommands(mockContext, mockClient);
      const showRulesHandler = mockVscode.commands.registerCommand.mock.calls.find(
        ([command]: [string]) => command === 'protobuf.showAvailableLintRules'
      )![1];

      await showRulesHandler();

      expect(mockVscode.window.createOutputChannel).toHaveBeenCalledWith('Protobuf Lint Rules');
    });
  });

  describe('Renumber Commands', () => {
    const text = 'message Delivery {\n  string label = 23;\n}';
    const edit = { range: { start: { line: 1, character: 17 }, end: { line: 1, character: 19 } }, newText: '2' };
    const setupPreview = (command = 'protobuf.renumberDocument') => {
      const editor = createMockTextEditor({ uri: 'file:///test/parcel.proto', text });
      mockVscode.window.activeTextEditor = editor;
      mockClient.sendRequest.mockResolvedValue([edit]);
      registerRenumberCommands(mockContext, mockClient);
      const handler = mockVscode.commands.registerCommand.mock.calls.find(([name]) => name === command)![1];
      return { editor, handler };
    };

    beforeEach(() => {
      mockVscode.window.showWarningMessage.mockReset().mockResolvedValue(undefined);
      mockVscode.window.showQuickPick.mockReset().mockResolvedValue(undefined);
      mockVscode.workspace.applyEdit.mockResolvedValue(true);
    });

    it.each([
      ['protobuf.renumberDocument', undefined],
      ['protobuf.renumberMessage', 'Delivery.Item'],
      ['protobuf.renumberEnum', 'Delivery.State'],
      ['protobuf.renumberFromCursor', { line: 1, character: 8 }],
    ])('reviews numbers and cancels %s without applying anything', async (command, argument) => {
      const { handler } = setupPreview(command as string);
      await handler(undefined, argument);
      expect(mockVscode.window.showWarningMessage).toHaveBeenCalledWith(
        expect.stringContaining('Renumber'),
        expect.objectContaining({
          modal: true,
          detail: expect.stringMatching(/parcel\.proto[\s\S]*break clients[\s\S]*Line 2\s+label\s+23 → 2/),
        }),
        'Apply changes',
        'Review changes'
      );
      expect(mockVscode.workspace.applyEdit).not.toHaveBeenCalled();
      expect(mockVscode.window.showInformationMessage).not.toHaveBeenCalled();
    });

    it('never applies until explicit approval and reports a rejected workspace edit', async () => {
      const { handler } = setupPreview();
      mockVscode.window.showWarningMessage.mockImplementationOnce(async () => {
        expect(mockVscode.workspace.applyEdit).not.toHaveBeenCalled();
        return 'Apply changes';
      });
      mockVscode.workspace.applyEdit.mockResolvedValueOnce(false);
      await handler();
      expect(mockVscode.workspace.applyEdit).toHaveBeenCalledTimes(1);
      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('Could not apply'));
      expect(mockVscode.window.showInformationMessage).not.toHaveBeenCalled();
    });

    it.each(['changed', 'closed'])('rechecks the document after approval if it has %s', async condition => {
      const { editor, handler } = setupPreview();
      mockVscode.window.showWarningMessage.mockImplementationOnce(async () => {
        if (condition === 'closed') {
          editor.document.isClosed = true;
        } else {
          editor.document.version++;
        }
        return 'Apply changes';
      });
      await handler();
      expect(mockVscode.window.showWarningMessage).toHaveBeenLastCalledWith(
        expect.stringContaining('document changed')
      );
      expect(mockVscode.workspace.applyEdit).not.toHaveBeenCalled();
    });

    it('allows inspection of the original line without applying edits', async () => {
      const { editor, handler } = setupPreview();
      mockVscode.window.showWarningMessage.mockResolvedValueOnce('Review changes');
      mockVscode.window.showQuickPick.mockImplementationOnce(async rows => rows[0]);
      await handler();
      expect(mockVscode.window.showQuickPick).toHaveBeenCalledWith(
        [expect.objectContaining({ label: expect.stringContaining('23 → 2'), description: 'Line 2' })],
        expect.objectContaining({ matchOnDescription: true })
      );
      expect(mockVscode.window.showTextDocument).toHaveBeenCalledWith(editor.document, { selection: edit.range });
      expect(mockVscode.workspace.applyEdit).not.toHaveBeenCalled();
    });

    it('does not write or navigate if the searchable preview is dismissed', async () => {
      const { handler } = setupPreview();
      mockVscode.window.showWarningMessage.mockResolvedValueOnce('Review changes');
      await handler();
      expect(mockVscode.window.showQuickPick).toHaveBeenCalledTimes(1);
      expect(mockVscode.window.showTextDocument).not.toHaveBeenCalled();
      expect(mockVscode.workspace.applyEdit).not.toHaveBeenCalled();
    });

    it('rejects a range pointing at a name instead of a number before asking for approval', async () => {
      const { handler } = setupPreview();
      mockClient.sendRequest.mockResolvedValueOnce([
        { ...edit, range: { start: { line: 1, character: 9 }, end: { line: 1, character: 14 } } },
      ]);
      await handler();
      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('Could not match'));
      expect(mockVscode.window.showWarningMessage).not.toHaveBeenCalled();
      expect(mockVscode.workspace.applyEdit).not.toHaveBeenCalled();
    });

    it('reports exhausted tag ranges and does not apply partial edits', async () => {
      const { handler } = setupPreview();
      const reason = 'No available field number remains within the valid protobuf range.';
      mockClient.sendRequest.mockRejectedValueOnce(new Error('Request failed: ' + reason));
      await handler();
      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(reason);
      expect(mockVscode.workspace.applyEdit).not.toHaveBeenCalled();
    });

    it.each([
      ['protobuf.renumberDocument', undefined],
      ['protobuf.renumberMessage', 'Target'],
      ['protobuf.renumberEnum', 'TargetEnum'],
      ['protobuf.renumberFromCursor', { line: 2, character: 3 }],
    ])('discards stale edits from %s after the user types', async (command, argument) => {
      const editor = createMockTextEditor();
      mockVscode.window.activeTextEditor = editor;
      mockClient.sendRequest.mockImplementation(async () => {
        editor.document.version++;
        return [{ range: { start: { line: 2, character: 3 }, end: { line: 2, character: 4 } }, newText: '1' }];
      });
      registerRenumberCommands(mockContext, mockClient);
      const handler = mockVscode.commands.registerCommand.mock.calls.find(([name]) => name === command)![1];

      await handler(undefined, argument);

      expect(mockVscode.workspace.applyEdit).not.toHaveBeenCalled();
      expect(mockVscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('document changed'));
    });
    it.each([
      ['protobuf.renumberDocument', undefined, REQUEST_METHODS.RENUMBER_DOCUMENT],
      ['protobuf.renumberMessage', 'Target', REQUEST_METHODS.RENUMBER_MESSAGE],
      ['protobuf.renumberEnum', 'TargetEnum', REQUEST_METHODS.RENUMBER_ENUM],
      ['protobuf.renumberFromCursor', { line: 2, character: 3 }, REQUEST_METHODS.RENUMBER_FROM_POSITION],
    ])('applies %s edits to its explicit target when another file is active', async (command, argument, request) => {
      mockVscode.window.activeTextEditor = createMockTextEditor({ uri: 'file:///test/other.proto' });
      const target = createMockTextEditor({ uri: 'file:///test/target.proto', text }).document;
      mockVscode.workspace.openTextDocument.mockResolvedValue(target);
      mockClient.sendRequest.mockResolvedValue([edit]);
      mockVscode.window.showWarningMessage.mockResolvedValueOnce('Apply changes');
      registerRenumberCommands(mockContext, mockClient);
      const handler = mockVscode.commands.registerCommand.mock.calls.find(([name]) => name === command)![1];

      await handler(target.uri.toString(), argument);

      expect(mockClient.sendRequest).toHaveBeenCalledWith(
        request,
        expect.objectContaining({ uri: target.uri.toString() })
      );
      const applied = mockVscode.workspace.applyEdit.mock.calls[0][0];
      expect([...applied._edits.keys()]).toEqual([target.uri.toString()]);
    });

    it('renumbers an explicit message without requiring an active editor', async () => {
      mockVscode.window.activeTextEditor = undefined;
      const target = createMockTextEditor({ uri: 'file:///test/target.proto' }).document;
      mockVscode.workspace.openTextDocument.mockResolvedValue(target);
      mockClient.sendRequest.mockResolvedValue([]);
      registerRenumberCommands(mockContext, mockClient);
      const handler = mockVscode.commands.registerCommand.mock.calls.find(
        ([name]) => name === 'protobuf.renumberMessage'
      )![1];

      await handler(target.uri.toString(), 'Target');

      expect(mockClient.sendRequest).toHaveBeenCalledWith(REQUEST_METHODS.RENUMBER_MESSAGE, {
        uri: target.uri.toString(),
        messageName: 'Target',
      });
      expect(mockVscode.window.showWarningMessage).not.toHaveBeenCalled();
    });

    it('lists messages from the target document instead of using another editor cursor or text', async () => {
      mockVscode.window.activeTextEditor = createMockTextEditor({
        uri: 'file:///test/other.proto',
        text: 'message Other {}',
      });
      const target = createMockTextEditor({ uri: 'file:///test/target.proto', text: 'message Target {}' }).document;
      mockVscode.workspace.openTextDocument.mockResolvedValue(target);
      mockClient.sendRequest.mockResolvedValueOnce(['Target']).mockResolvedValueOnce([]);
      mockVscode.window.showQuickPick.mockResolvedValue('Target');
      registerRenumberCommands(mockContext, mockClient);
      const handler = mockVscode.commands.registerCommand.mock.calls.find(
        ([name]) => name === 'protobuf.renumberMessage'
      )![1];

      await handler(target.uri.toString());

      expect(mockClient.sendRequest).toHaveBeenNthCalledWith(1, REQUEST_METHODS.GET_MESSAGES, {
        uri: target.uri.toString(),
        text: 'message Target {}',
      });
    });

    it('should register all renumber commands', () => {
      const disposables = registerRenumberCommands(mockContext, mockClient);

      expect(disposables).toHaveLength(4);
      expect(mockVscode.commands.registerCommand).toHaveBeenCalledWith(
        'protobuf.renumberDocument',
        expect.any(Function)
      );
      expect(mockVscode.commands.registerCommand).toHaveBeenCalledWith(
        'protobuf.renumberMessage',
        expect.any(Function)
      );
      expect(mockVscode.commands.registerCommand).toHaveBeenCalledWith(
        'protobuf.renumberFromCursor',
        expect.any(Function)
      );
      expect(mockVscode.commands.registerCommand).toHaveBeenCalledWith('protobuf.renumberEnum', expect.any(Function));
    });

    it('should show warning for non-proto file when renumbering document', async () => {
      mockVscode.window.activeTextEditor = {
        document: { languageId: 'javascript' },
      };

      registerRenumberCommands(mockContext, mockClient);
      const renumberDocHandler = mockVscode.commands.registerCommand.mock.calls.find(
        ([command]: [string]) => command === 'protobuf.renumberDocument'
      )![1];

      await renumberDocHandler();

      expect(mockVscode.window.showWarningMessage).toHaveBeenCalledWith(VALIDATION_MESSAGES.NO_PROTO_FILE);
    });

    it('accepts a VS Code URI argument and applies exactly the reviewed target', async () => {
      const { editor, handler } = setupPreview();
      mockVscode.window.showWarningMessage.mockResolvedValueOnce('Apply changes');
      await handler(editor.document.uri);
      expect(mockVscode.workspace.openTextDocument).not.toHaveBeenCalled();
      expect(mockClient.sendRequest).toHaveBeenCalledWith(REQUEST_METHODS.RENUMBER_DOCUMENT, {
        uri: editor.document.uri.toString(),
      });
      expect(mockVscode.workspace.applyEdit).toHaveBeenCalledTimes(1);
      expect(mockVscode.window.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining('1 change'));
    });

    it('should show message when no fields to renumber', async () => {
      mockVscode.window.activeTextEditor = {
        document: {
          languageId: 'proto',
          uri: { toString: () => 'file://test.proto' },
        },
      };
      mockClient.sendRequest.mockResolvedValue([]);

      registerRenumberCommands(mockContext, mockClient);
      const renumberDocHandler = mockVscode.commands.registerCommand.mock.calls.find(
        ([command]: [string]) => command === 'protobuf.renumberDocument'
      )![1];

      await renumberDocHandler();

      expect(mockVscode.window.showInformationMessage).toHaveBeenCalledWith(VALIDATION_MESSAGES.NO_FIELDS_TO_RENUMBER);
    });
  });

  describe('registerAllCommands', () => {
    it('does not apply stale migration edits after the source changes', async () => {
      const editor = createMockTextEditor();
      mockVscode.window.activeTextEditor = editor;
      mockClient.sendRequest.mockImplementation(async () => {
        editor.document.version++;
        return [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: 'proto3' }];
      });
      registerAllCommands(mockContext, mockClient);
      const handler = mockVscode.commands.registerCommand.mock.calls.find(
        ([name]) => name === 'protobuf.migrateToProto3'
      )![1];

      await handler();

      expect(mockVscode.workspace.applyEdit).not.toHaveBeenCalled();
    });

    it('discards stale organize-import edits and does not report success when applyEdit fails', async () => {
      const editor = createMockTextEditor();
      mockVscode.window.activeTextEditor = editor;
      const action = { kind: { value: 'source.organizeImports' }, edit: new vscode.WorkspaceEdit() };
      mockVscode.commands.executeCommand.mockImplementationOnce(async () => {
        editor.document.version++;
        return [action];
      });
      registerAllCommands(mockContext, mockClient);
      const handler = mockVscode.commands.registerCommand.mock.calls.find(
        ([name]) => name === 'protobuf.organizeImports'
      )![1];
      await handler();
      expect(mockVscode.workspace.applyEdit).not.toHaveBeenCalled();

      mockVscode.commands.executeCommand.mockResolvedValueOnce([action]);
      mockVscode.workspace.applyEdit.mockResolvedValueOnce(false);
      await handler();
      expect(mockVscode.window.showInformationMessage).not.toHaveBeenCalled();
      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining('Could not apply import')
      );
    });
    it('should register all command groups', () => {
      const disposables = registerAllCommands(mockContext, mockClient);

      expect(Array.isArray(disposables)).toBe(true);
      expect(disposables.length).toBeGreaterThan(10);
    });

    it('should register migrateToProto3 command', () => {
      registerAllCommands(mockContext, mockClient);

      expect(mockVscode.commands.registerCommand).toHaveBeenCalledWith(
        'protobuf.migrateToProto3',
        expect.any(Function)
      );
    });

    it('should register copyToClipboard command', () => {
      registerAllCommands(mockContext, mockClient);

      expect(mockVscode.commands.registerCommand).toHaveBeenCalledWith(
        'protobuf.copyToClipboard',
        expect.any(Function)
      );
    });
  });
});
