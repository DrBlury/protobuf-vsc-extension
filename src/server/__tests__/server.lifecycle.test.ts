import { TextDocument } from 'vscode-languageserver-textdocument';
import type { Diagnostic } from 'vscode-languageserver/node';
import type { ProviderRegistry } from '../utils/providerRegistry';
import { ProtocCompiler } from '../services/protoc';
import { defaultSettings } from '../utils/types';
import { REQUEST_METHODS, TIMING } from '../utils/constants';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { URI } from 'vscode-uri';

const mockHandlers = new Map<string, (...args: any[]) => any>();
const mockDocuments = new Map<string, TextDocument>();
const mockSendDiagnostics = jest.fn();
const mockSendNotification = jest.fn();
const mockGetConfiguration = jest.fn();
let mockProviders: ProviderRegistry;

jest.mock('vscode-languageserver/node', () => {
  const actual = jest.requireActual('vscode-languageserver/node');
  const register = (name: string) => (handler: (...args: any[]) => any) => mockHandlers.set(name, handler);
  return {
    ...actual,
    createConnection: () =>
      new Proxy(
        {
          console: { log: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
          sendDiagnostics: mockSendDiagnostics,
          sendNotification: mockSendNotification,
          workspace: {
            getConfiguration: mockGetConfiguration,
            onDidChangeWorkspaceFolders: register('workspaceFoldersChange'),
          },
          client: { register: jest.fn() },
          languages: { semanticTokens: { on: jest.fn() }, inlayHint: { on: jest.fn() } },
          onRequest: (method: string, handler: (...args: any[]) => any) => mockHandlers.set(method, handler),
          listen: jest.fn(),
        },
        { get: (target: any, key: string) => target[key] ?? register(key) }
      ),
    TextDocuments: class {
      get(uri: string) {
        return mockDocuments.get(uri);
      }
      all() {
        return [...mockDocuments.values()];
      }
      onDidChangeContent = register('documentChange');
      onDidClose = register('documentClose');
      listen() {}
    },
  };
});

jest.mock('../utils/providerRegistry', () => {
  const actual = jest.requireActual('../utils/providerRegistry');
  return {
    ProviderRegistry: jest.fn().mockImplementation(() => {
      mockProviders = new actual.ProviderRegistry();
      return mockProviders;
    }),
  };
});
jest.mock('../initialization', () => ({
  discoverWellKnownIncludePath: jest.fn(),
  preloadGoogleWellKnownProtos: jest.fn(),
  getServerCapabilities: () => ({ capabilities: {} }),
}));
jest.mock('../core/treeSitterParser', () => ({
  ...jest.requireActual('../core/treeSitterParser'),
  initTreeSitterParser: jest.fn().mockResolvedValue(undefined),
}));

describe('language server document lifecycle', () => {
  const firstUri = 'file:///first.proto';
  const secondUri = 'file:///second.proto';
  let validate: jest.SpyInstance;
  let directory: string;

  beforeAll(() => {
    // Loading the server must not install process-level handlers in Jest.
    const processOn = jest.spyOn(process, 'on').mockReturnValue(process);
    require('../server');
    processOn.mockRestore();
    mockHandlers.get('onInitialize')!({ capabilities: { workspace: { configuration: true } } });
  });

  beforeEach(async () => {
    jest.useFakeTimers();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'protobuf-lifecycle-'));
    mockSendDiagnostics.mockClear();
    mockGetConfiguration.mockResolvedValue(JSON.parse(JSON.stringify(defaultSettings.protobuf)));
    validate = jest.spyOn(mockProviders.diagnostics, 'validate').mockResolvedValue([]);
    mockHandlers.get('onInitialize')!({
      capabilities: { workspace: { configuration: true, workspaceFolders: true } },
      workspaceFolders: [{ uri: URI.file(directory).toString(), name: 'test' }],
    });
    await mockHandlers.get('onInitialized')!();
  });

  afterEach(() => {
    for (const document of mockDocuments.values()) {
      mockHandlers.get('documentClose')!({ document });
    }
    mockDocuments.clear();
    fs.rmSync(directory, { recursive: true, force: true });
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function change(uri: string, version = 1, text = 'syntax = "proto3"; message Example {}'): TextDocument {
    const document = TextDocument.create(uri, 'proto', version, text);
    mockDocuments.set(uri, document);
    mockHandlers.get('documentChange')!({ document });
    return document;
  }

  async function flushValidation(): Promise<void> {
    jest.advanceTimersByTime(TIMING.VALIDATION_DEBOUNCE_MS);
    await Promise.resolve();
  }

  it('validates every file when multiple documents open within the debounce interval', async () => {
    change(firstUri);
    change(secondUri);
    await flushValidation();
    expect(mockSendDiagnostics.mock.calls.map(([params]) => params.uri)).toEqual([firstUri, secondUri]);
  });

  it.each(['textproto', 'txtpb', 'pb.txt', 'pbtxt', 'prototxt', 'textpb', 'data'])(
    'keeps text-format data (.%s) out of schema analysis and source actions',
    async extension => {
      const uri = 'file:///records.' + extension;
      const document = TextDocument.create(uri, 'textproto', 1, 'name: "Ada"\nmessage: "Welcome"\n');
      const parse = jest.spyOn(mockProviders.parser, 'parse');
      mockDocuments.set(uri, document);
      mockHandlers.get('documentChange')!({ document });
      await flushValidation();
      const params = { textDocument: { uri }, position: { line: 0, character: 0 } };
      expect(mockHandlers.get('onCompletion')!(params)).toEqual([]);
      const action = jest.spyOn(mockProviders.codeActions, 'getCodeActions');
      expect(
        mockHandlers.get('onCodeAction')!(
          { ...params, context: { only: ['source.fixAll'], diagnostics: [] } },
          { isCancellationRequested: false }
        )
      ).toEqual([]);
      expect(action).not.toHaveBeenCalled();
      await mockHandlers.get('onInitialized')!();
      expect(parse).not.toHaveBeenCalled();
      expect(mockProviders.analyzer.getFile(uri)).toBeUndefined();
      expect(validate).not.toHaveBeenCalled();
    }
  );

  it('refreshes unused declarations when an open consumer stops importing them', async () => {
    mockGetConfiguration.mockResolvedValue({
      ...defaultSettings.protobuf,
      diagnostics: { ...defaultSettings.protobuf.diagnostics, unusedSymbols: true },
    });
    await mockHandlers.get('onDidChangeConfiguration')!({ settings: {} });
    const definition = change(firstUri);
    change(secondUri, 1, 'syntax = "proto3"; import "first.proto"; message Owner { Example x = 1; }');
    await flushValidation();
    validate.mockClear();
    change(secondUri, 2, 'syntax = "proto3"; message Owner {}');
    await flushValidation();
    expect(validate.mock.calls.some(call => call[0] === definition.uri)).toBe(true);
  });

  it('coalesces rapid edits to the same document', async () => {
    change(firstUri);
    change(firstUri, 2);
    await flushValidation();
    expect(validate).toHaveBeenCalledTimes(1);
    expect(mockSendDiagnostics).toHaveBeenCalledWith({ uri: firstUri, version: 2, diagnostics: [] });
  });

  it('fixes the current text on save without refreshing pending documents or preparing refactors (#284)', async () => {
    change(firstUri, 1, 'message Example {\n  string id = 1\n}');
    change(secondUri, 1, 'syntax = "proto3";\nmessage Unrelated {}');
    const parse = jest.spyOn(mockProviders.parser, 'parse');
    const range = { start: { line: 0, character: 0 }, end: { line: 2, character: 1 } };
    const actions = mockHandlers.get('onCodeAction')!(
      {
        textDocument: { uri: firstUri },
        range,
        context: { only: ['source.fixAll'], diagnostics: [{ range, message: 'Gap in field numbers' }] },
      },
      { isCancellationRequested: false }
    );
    expect(parse).not.toHaveBeenCalled();
    expect(actions).toEqual([
      expect.objectContaining({
        kind: 'source.fixAll',
        edit: { changes: { [firstUri]: [expect.objectContaining({ newText: '  string id = 1;' })] } },
      }),
    ]);
    await flushValidation();
    expect(validate).toHaveBeenCalledTimes(2);
  });

  it('skips cancelled code actions and still refreshes symbols for interactive requests', () => {
    change(firstUri, 1, 'syntax = "proto2";\nmessage Example {\n  required string id = 1;\n}');
    const parse = jest.spyOn(mockProviders.parser, 'parse');
    const params = {
      textDocument: { uri: firstUri },
      range: { start: { line: 1, character: 0 }, end: { line: 1, character: 7 } },
      context: { only: ['refactor.rewrite'], diagnostics: [] },
    };
    const codeActions = mockHandlers.get('onCodeAction')!;
    expect(codeActions(params, { isCancellationRequested: true })).toEqual([]);
    expect(parse).not.toHaveBeenCalled();
    expect(codeActions(params, { isCancellationRequested: false })).toContainEqual(
      expect.objectContaining({ title: 'Convert message to proto3 style' })
    );
  });

  it('does not validate a document closed before its timer runs', async () => {
    const document = change(firstUri);
    mockDocuments.delete(firstUri);
    mockHandlers.get('documentClose')!({ document });
    mockSendDiagnostics.mockClear();
    await flushValidation();
    expect(validate).not.toHaveBeenCalled();
    expect(mockSendDiagnostics).not.toHaveBeenCalled();
  });

  it('discards an old async result after a newer document version is validated', async () => {
    let resolveOld!: (diagnostics: Diagnostic[]) => void;
    validate.mockImplementationOnce(() => new Promise(resolve => (resolveOld = resolve)));
    change(firstUri);
    await flushValidation();
    change(firstUri, 2);
    await flushValidation();
    mockSendDiagnostics.mockClear();
    resolveOld([{ message: 'stale' } as Diagnostic]);
    await Promise.resolve();
    expect(mockSendDiagnostics).not.toHaveBeenCalled();
  });

  it('does not republish an in-flight result after the editor closes', async () => {
    let resolveOld!: (diagnostics: Diagnostic[]) => void;
    validate.mockImplementationOnce(() => new Promise(resolve => (resolveOld = resolve)));
    const document = change(firstUri);
    await flushValidation();
    mockDocuments.delete(firstUri);
    mockHandlers.get('documentClose')!({ document });
    mockSendDiagnostics.mockClear();
    resolveOld([{ message: 'closed' } as Diagnostic]);
    await Promise.resolve();
    expect(mockSendDiagnostics).not.toHaveBeenCalled();
  });

  it('applies changed formatter and import preferences to code actions without a restart', async () => {
    const config = JSON.parse(JSON.stringify(defaultSettings.protobuf));
    config.formatter.enabled = false;
    config.organizeImports.enabled = false;
    mockGetConfiguration.mockResolvedValue(config);
    const update = jest.spyOn(mockProviders.codeActions, 'updateSettings');
    await mockHandlers.get('onDidChangeConfiguration')!({ settings: {} });
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ formatterEnabled: false, organizeImports: { enabled: false, groupByCategory: true } })
    );
  });

  it('reapplies the configured parser after asynchronous WASM initialization', async () => {
    const select = jest.spyOn(mockProviders, 'setUseTreeSitter');
    await mockHandlers.get('protobuf/initTreeSitter')!({ wasmPath: '/mock/proto.wasm' });
    expect(select).toHaveBeenLastCalledWith(true);
  });

  it('reparses open documents after a parser setting change instead of reusing the old AST', async () => {
    const parse = jest.spyOn(mockProviders.parser, 'parse');
    change(firstUri);
    await flushValidation();
    parse.mockClear();
    const config = JSON.parse(JSON.stringify(defaultSettings.protobuf));
    config.parser = 'legacy';
    mockGetConfiguration.mockResolvedValue(config);
    await mockHandlers.get('onDidChangeConfiguration')!({ settings: {} });
    expect(parse).toHaveBeenCalledWith(expect.any(String), firstUri);
    const select = jest.spyOn(mockProviders, 'setUseTreeSitter');
    await mockHandlers.get('protobuf/initTreeSitter')!({ wasmPath: '/mock/proto.wasm' });
    expect(select).toHaveBeenLastCalledWith(false);
  });

  it('answers symbol requests using edits that are still awaiting debounced validation', async () => {
    change(firstUri);
    await flushValidation();
    change(firstUri, 2, 'syntax = "proto3"; message Latest {}');
    const symbols = mockHandlers.get('onDocumentSymbol')!({ textDocument: { uri: firstUri } });
    expect(symbols.map((symbol: { name: string }) => symbol.name)).toContain('Latest');
    expect(symbols.map((symbol: { name: string }) => symbol.name)).not.toContain('Example');
  });

  it('shares parsed service counts with the sidebar, including edits and discarded changes', async () => {
    const file = path.join(directory, 'saved.proto');
    const uri = URI.file(file).toString();
    fs.writeFileSync(file, 'syntax="proto3"; // service Fake {}\nservice Actual {}');
    await mockHandlers.get('onDidChangeWatchedFiles')!({ changes: [{ uri, type: 1 }] });
    expect(mockSendNotification).toHaveBeenLastCalledWith('protobuf/serviceCounts', { counts: [[uri, 1]] });
    const document = change(uri, 2, 'syntax="proto3"; service First {} service Second {}');
    await flushValidation();
    expect(mockSendNotification).toHaveBeenLastCalledWith('protobuf/serviceCounts', { counts: [[uri, 2]] });
    mockDocuments.delete(uri);
    mockHandlers.get('documentClose')!({ document });
    expect(mockSendNotification).toHaveBeenLastCalledWith('protobuf/serviceCounts', { counts: [[uri, 1]] });
    await mockHandlers.get('onDidChangeWatchedFiles')!({ changes: [{ uri, type: 3 }] });
    expect(mockSendNotification).toHaveBeenLastCalledWith('protobuf/serviceCounts', { counts: [] });
  });

  it('uses the current parsed buffer for repeated option requests', () => {
    change(firstUri, 1, 'syntax="proto3"; option java_package = "updated";');
    const parse = jest.spyOn(mockProviders.parser, 'parse');
    const request = () => mockHandlers.get(REQUEST_METHODS.GET_ALL_OPTIONS)!({ uri: firstUri });
    expect(request()).toMatchObject([{ name: 'java_package', value: 'updated' }]);
    expect(request()).toHaveLength(1);
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it('applies hover and completion settings to open editors without a restart', async () => {
    const source = 'syntax = "proto3";\n// Public API\nmessage User { string id = 6; map<string, int32> data = 7; }';
    change(firstUri, 1, source);
    const hover = () =>
      mockHandlers.get('onHover')!({
        textDocument: { uri: firstUri },
        position: { line: 2, character: 9 },
      }).contents.value;
    const complete = (text: string) => {
      change(secondUri, 1, text);
      const lines = text.split('\n');
      return mockHandlers.get('onCompletion')!({
        textDocument: { uri: secondUri },
        position: { line: lines.length - 1, character: lines.at(-1)!.length },
      });
    };
    expect(hover()).toContain('Public API');
    expect(hover()).toContain('id = 6');
    mockGetConfiguration.mockResolvedValue({
      hover: { showDocumentation: false, showFieldNumbers: false },
      completion: { includeGoogleTypes: false },
      renumber: { autoSuggestNext: false },
    });
    await mockHandlers.get('onDidChangeConfiguration')!({ settings: {} });
    expect(hover()).toContain('map<string, int32> data;');
    expect(hover()).not.toContain('Public API');
    expect(hover()).not.toContain('id = 6');
    expect(complete('import "')).not.toContainEqual(
      expect.objectContaining({ label: 'google/protobuf/timestamp.proto' })
    );
    expect(complete('message Foo {\n  string id = ')).toEqual([]);
  });

  it('honors source and ignore filters inside a Buf module while preserving explicit includes', async () => {
    const file = (name: string) => URI.file(path.join(directory, name)).toString();
    const config = 'buf.yaml';
    fs.writeFileSync(path.join(directory, config), 'version: v2\nmodules:\n  - path: .\n');
    fs.writeFileSync(path.join(directory, '.gitignore'), 'ignored.proto\n');
    for (const name of [
      'src/api.proto',
      'src/generated.proto',
      'src/ignored.proto',
      'outside.proto',
      'deps/type.proto',
    ]) {
      fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
      fs.writeFileSync(path.join(directory, name), 'syntax = "proto3"; message Example {}');
    }
    const settings = { workspace: { ignorePatterns: ['generated.proto'] }, protoSrcsDir: 'src', includes: ['deps'] };
    mockGetConfiguration.mockResolvedValue(settings);
    await mockHandlers.get('onDidChangeConfiguration')!({ settings: {} });
    await mockHandlers.get('onDidChangeWatchedFiles')!({ changes: [{ uri: file(config), type: 2 }] });
    expect(mockProviders.analyzer.getFile(file('src/api.proto'))).toBeDefined();
    expect(mockProviders.analyzer.getFile(file('deps/type.proto'))).toBeDefined();
    for (const name of ['src/generated.proto', 'src/ignored.proto', 'outside.proto']) {
      expect(mockProviders.analyzer.getFile(file(name))).toBeUndefined();
    }
    const document = change(file('src/generated.proto'));
    await flushValidation();
    expect(mockProviders.analyzer.getFile(document.uri)).toBeDefined();
    mockDocuments.delete(document.uri);
    mockHandlers.get('documentClose')!({ document });
    expect(mockProviders.analyzer.getFile(document.uri)).toBeUndefined();
    // An explicit root may coincide with the implicit module root.
    for (const includeAll of [true, false]) {
      mockGetConfiguration.mockResolvedValue(includeAll ? { ...settings, includes: ['.', 'deps'] } : settings);
      await mockHandlers.get('onDidChangeConfiguration')!({ settings: {} });
      expect(!!mockProviders.analyzer.getFile(file('outside.proto'))).toBe(includeAll);
    }
  });

  it('refreshes Buf module roots for an unchanged editor when buf.yaml changes', async () => {
    const filename = path.join(directory, 'buf.yaml');
    const configUri = URI.file(filename).toString();
    const mainUri = URI.file(path.join(directory, 'main.proto')).toString();
    for (const root of ['first', 'second']) {
      const folder = path.join(directory, root, 'domain');
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'item.proto'), 'syntax = "proto3"; message Item {}');
    }
    change(mainUri, 1, 'syntax = "proto3"; import "domain/item.proto"; message Wrapper { Item item = 1; }');
    await flushValidation();
    for (const root of ['first', 'second']) {
      fs.writeFileSync(filename, 'version: v2\nmodules:\n  - path: ' + root + '\n');
      await mockHandlers.get('onDidChangeWatchedFiles')!({ changes: [{ uri: configUri, type: 2 }] });
      expect(mockProviders.analyzer.resolveImportToUri(mainUri, 'domain/item.proto')).toBe(
        URI.file(path.join(directory, root, 'domain', 'item.proto')).toString()
      );
    }
  });

  it('does not reintroduce ignored or out-of-scope files from queued watcher events', async () => {
    const file = (name: string) => URI.file(path.join(directory, name)).toString();
    mockGetConfiguration.mockResolvedValue({
      workspace: { ignorePatterns: ['generated.proto'] },
      protoSrcsDir: 'src',
      includes: ['deps'],
    });
    await mockHandlers.get('onDidChangeConfiguration')!({ settings: {} });
    fs.writeFileSync(path.join(directory, '.gitignore'), 'ignored.proto\n');
    const excluded = ['src/ignored.proto', 'src/generated.proto', 'outside.proto'];
    const included = ['src/added.proto', 'deps/type.proto'];
    for (const name of [...excluded, ...included]) {
      fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
      fs.writeFileSync(path.join(directory, name), 'syntax = "proto3"; message Initial {}');
    }
    const notify = mockHandlers.get('onDidChangeWatchedFiles')!;
    const parse = jest.spyOn(mockProviders.parser, 'parse');
    for (const type of [1, 2]) {
      await notify({ changes: [...excluded, ...included].map(name => ({ uri: file(name), type })) });
      for (const name of excluded) {
        expect(mockProviders.analyzer.getFile(file(name))).toBeUndefined();
        expect(parse).not.toHaveBeenCalledWith(expect.anything(), file(name));
      }
      for (const name of included) {
        expect(mockProviders.analyzer.getFile(file(name))).toBeDefined();
      }
    }
    await notify({ changes: included.map(name => ({ uri: file(name), type: 3 })) });
    for (const name of included) {
      expect(mockProviders.analyzer.getFile(file(name))).toBeUndefined();
    }
  });

  it('updates and removes an already indexed dependency outside the discovery root', async () => {
    mockGetConfiguration.mockResolvedValue({ protoSrcsDir: 'src' });
    await mockHandlers.get('onDidChangeConfiguration')!({ settings: {} });
    const filename = path.join(directory, 'dependency.proto');
    const uri = URI.file(filename).toString();
    mockProviders.analyzer.updateFile(uri, mockProviders.parser.parse('syntax = "proto3"; message Initial {}', uri));
    fs.writeFileSync(filename, 'syntax = "proto3"; message Changed {}');
    const notify = mockHandlers.get('onDidChangeWatchedFiles')!;
    await notify({ changes: [{ uri, type: 2 }] });
    expect(mockProviders.analyzer.getFile(uri)?.messages[0]?.name).toBe('Changed');
    await notify({ changes: [{ uri, type: 3 }] });
    expect(mockProviders.analyzer.getFile(uri)).toBeUndefined();
  });

  it('refreshes the index only once while a validation timer is pending', async () => {
    const parse = jest.spyOn(mockProviders.parser, 'parse');
    change(firstUri);
    const request = () => mockHandlers.get('onWorkspaceSymbol')!({ query: 'Example' });
    request();
    request();
    await flushValidation();
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it('updates diagnostics in importers when a re-exported type changes without saving', async () => {
    validate.mockRestore();
    const leafUri = URI.file(path.join(directory, 'leaf.proto')).toString();
    const middleUri = URI.file(path.join(directory, 'middle.proto')).toString();
    const rootUri = URI.file(path.join(directory, 'root.proto')).toString();
    change(leafUri, 1, 'syntax = "proto3"; message Request {}');
    change(middleUri, 1, 'syntax = "proto3"; import public "leaf.proto";');
    change(rootUri, 1, 'syntax = "proto3"; import "middle.proto"; message Wrapper { Request value = 1; }');
    change(firstUri);
    await flushValidation();
    mockSendDiagnostics.mockClear();

    change(leafUri, 2, 'syntax = "proto3"; message Renamed {}');
    await flushValidation();
    expect(mockSendDiagnostics).toHaveBeenCalledWith(
      expect.objectContaining({
        uri: rootUri,
        version: 1,
        diagnostics: expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining('Request') })]),
      })
    );
    expect(mockSendDiagnostics).not.toHaveBeenCalledWith(expect.objectContaining({ uri: firstUri }));

    mockSendDiagnostics.mockClear();
    change(leafUri, 3, 'syntax = "proto3"; message Request {}');
    await flushValidation();
    expect(mockSendDiagnostics).toHaveBeenCalledWith({ uri: rootUri, version: 1, diagnostics: [] });
  });

  it('lists imports and builds workspace graphs from pending edits', async () => {
    change(firstUri);
    await flushValidation();
    change(firstUri, 2, 'syntax = "proto3"; import "second.proto"; message Request { Response data = 1; }');
    change(secondUri, 1, 'syntax = "proto3"; message Response {}');
    expect(mockHandlers.get(REQUEST_METHODS.LIST_IMPORTS)!({ uri: firstUri })).toEqual([
      { importPath: 'second.proto', isResolved: true, resolvedUri: secondUri },
    ]);
    change(secondUri, 2, 'syntax = "proto3"; message NewResponse {}');
    const graph = mockHandlers.get(REQUEST_METHODS.GET_SCHEMA_GRAPH)!({ scope: 'workspace' });
    expect(graph.nodes).toContainEqual(expect.objectContaining({ label: 'NewResponse' }));
  });

  it('uses the selected service and the latest RPCs when generating gRPC previews', async () => {
    change(firstUri, 1, 'syntax = "proto3"; package a; service Api { rpc First (Q) returns (A); }');
    change(secondUri, 1, 'syntax = "proto3"; package b; service Api { rpc Old (Q) returns (A); }');
    await flushValidation();
    change(secondUri, 2, 'syntax = "proto3"; package b; service Api { rpc Latest (Q) returns (A); }');
    const preview = mockHandlers.get(REQUEST_METHODS.GENERATE_GRPC_CLIENT_STUB)!({
      serviceName: 'Api',
      uri: secondUri,
      language: 'typescript',
    });
    expect(preview.code).toContain('Latest(');
    expect(preview.code).not.toContain('First(');
  });

  it('reports options on maps, oneofs and enum values with individual selection ranges', () => {
    const document = change(
      firstUri,
      1,
      `syntax = "proto3";
message Outer {
  string name = 1 [deprecated = true, json_name = "value"];
  map<string, string> entries = 2 [deprecated = true];
  oneof choice { string alt = 3 [deprecated = true]; }
  enum State { NONE = 0 [deprecated = true]; }
}`
    );
    const options = mockHandlers.get(REQUEST_METHODS.GET_ALL_OPTIONS)!({ uri: firstUri });
    expect(options.map((option: { parent: string }) => option.parent)).toEqual([
      'Field Outer.name',
      'Field Outer.name',
      'Field Outer.entries',
      'Field Outer.alt',
      'Enum value Outer.State.NONE',
    ]);
    expect(document.getText(options[1].range)).toBe('json_name = "value"');
  });

  it('restores the saved schema when unsaved changes are discarded on close', async () => {
    const filename = path.join(directory, 'discard.proto');
    const uri = URI.file(filename).toString();
    fs.writeFileSync(filename, 'syntax = "proto3"; message Saved {}');
    const document = change(uri, 1, 'syntax = "proto3"; message Unsaved {}');
    await flushValidation();
    mockDocuments.delete(uri);
    mockHandlers.get('documentClose')!({ document });
    expect(mockProviders.analyzer.getFile(uri)?.messages.map(message => message.name)).toEqual(['Saved']);
  });

  it('keeps an imported open buffer authoritative while revalidating a watcher event', async () => {
    const filename = path.join(directory, 'import.proto');
    const uri = URI.file(filename).toString();
    fs.writeFileSync(filename, 'syntax = "proto3"; message Saved {}');
    change(firstUri);
    change(uri, 1, 'syntax = "proto3"; message Unsaved {}');
    await flushValidation();
    validate.mockImplementation(async (validatedUri: string) => {
      if (validatedUri === firstUri) {
        expect(mockProviders.analyzer.getFile(uri)?.messages[0]?.name).toBe('Unsaved');
      }
      return [];
    });
    await mockHandlers.get('onDidChangeWatchedFiles')!({ changes: [{ uri, type: 2 }] });
    // validateDocument catches provider errors, so also assert no synthetic parse error was published.
    await Promise.resolve();
    expect(mockSendDiagnostics.mock.calls.flatMap(([params]) => params.diagnostics)).toEqual([]);
  });

  it('merges partial configuration with defaults instead of throwing', async () => {
    mockGetConfiguration.mockResolvedValue({ diagnostics: { enabled: false } });
    await expect(mockHandlers.get('onDidChangeConfiguration')!({ settings: {} })).resolves.toBeUndefined();
    change(firstUri);
    await flushValidation();
    expect(validate).not.toHaveBeenCalled();
  });

  it('does not apply an older configuration response after a newer one', async () => {
    let resolveOlder!: (settings: unknown) => void;
    const oldConfig = JSON.parse(JSON.stringify(defaultSettings.protobuf));
    oldConfig.formatter.enabled = false;
    mockGetConfiguration.mockImplementationOnce(() => new Promise(resolve => (resolveOlder = resolve)));
    const older = mockHandlers.get('onDidChangeConfiguration')!({ settings: {} });
    const update = jest.spyOn(mockProviders.codeActions, 'updateSettings');
    await mockHandlers.get('onDidChangeConfiguration')!({ settings: {} });
    resolveOlder(oldConfig);
    await older;
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ formatterEnabled: true }));
  });

  it('carries startup discovery into a newer configuration response with unchanged paths', async () => {
    const filename = path.join(directory, 'pending.proto');
    fs.writeFileSync(filename, 'syntax = "proto3"; message Pending {}');
    const uri = URI.file(filename).toString();
    let resolveStartup!: (settings: unknown) => void;
    mockGetConfiguration.mockImplementationOnce(() => new Promise(resolve => (resolveStartup = resolve)));
    const startup = mockHandlers.get('onInitialized')!();
    await mockHandlers.get('onDidChangeConfiguration')!({ settings: {} });
    expect(mockProviders.analyzer.getFile(uri)?.messages[0]?.name).toBe('Pending');
    resolveStartup({ protoSrcsDir: 'stale' });
    await startup;
    expect(mockProviders.analyzer.getFile(uri)?.messages[0]?.name).toBe('Pending');
  });

  it('reconciles removed folders before a superseded workspace configuration request returns', async () => {
    const filename = path.join(directory, 'removed.proto');
    fs.writeFileSync(filename, 'syntax = "proto3"; message Removed {}');
    const uri = URI.file(filename).toString();
    await mockHandlers.get('onInitialized')!();
    expect(mockProviders.analyzer.getFile(uri)).toBeDefined();
    let resolveFolderChange!: (settings: unknown) => void;
    mockGetConfiguration.mockImplementationOnce(() => new Promise(resolve => (resolveFolderChange = resolve)));
    const folderChange = mockHandlers.get('workspaceFoldersChange')!({
      added: [],
      removed: [{ uri: URI.file(directory).toString(), name: 'test' }],
    });
    await mockHandlers.get('onDidChangeConfiguration')!({ settings: {} });
    expect(mockProviders.analyzer.getFile(uri)).toBeUndefined();
    resolveFolderChange({});
    await folderChange;
    expect(mockProviders.analyzer.getFile(uri)).toBeUndefined();
  });

  it('indexes added workspace folders and removes closed files from removed folders', async () => {
    const added = fs.mkdtempSync(path.join(os.tmpdir(), 'protobuf-added-workspace-'));
    try {
      const filename = path.join(added, 'added.proto');
      const uri = URI.file(filename).toString();
      fs.writeFileSync(filename, 'syntax = "proto3"; message Added {}');
      const folder = { uri: URI.file(added).toString(), name: 'added' };
      await mockHandlers.get('workspaceFoldersChange')!({ added: [folder], removed: [] });
      expect(mockProviders.analyzer.getFile(uri)?.messages[0]?.name).toBe('Added');
      const normalizedAdded = URI.parse(folder.uri).fsPath.replace(/\\/g, '/');
      expect(mockProviders.analyzer.getWorkspaceRoots()).toContain(normalizedAdded);
      await mockHandlers.get('workspaceFoldersChange')!({ added: [], removed: [folder] });
      expect(mockProviders.analyzer.getFile(uri)).toBeUndefined();
      expect(mockProviders.analyzer.getWorkspaceRoots()).not.toContain(normalizedAdded);
    } finally {
      fs.rmSync(added, { recursive: true, force: true });
    }
  });

  it('preserves an unsaved schema across a workspace rescan', async () => {
    const filename = path.join(directory, 'rescan.proto');
    const uri = URI.file(filename).toString();
    fs.writeFileSync(filename, 'syntax = "proto3"; message Saved {}');
    change(uri, 1, 'syntax = "proto3"; message Unsaved {}');
    await flushValidation();
    const observed: string[] = [];
    const update = mockProviders.analyzer.updateFile.bind(mockProviders.analyzer);
    jest.spyOn(mockProviders.analyzer, 'updateFile').mockImplementation((updatedUri, file) => {
      if (updatedUri === uri) {
        observed.push(file.messages[0]!.name);
      }
      update(updatedUri, file);
    });
    await mockHandlers.get('onDidChangeWatchedFiles')!({
      changes: [{ uri: URI.file(path.join(directory, '.gitignore')).toString(), type: 2 }],
    });
    expect(observed).toEqual(['Unsaved']);
  });

  it('accepts configuration notifications from clients without configuration request support', async () => {
    mockHandlers.get('onInitialize')!({ capabilities: {}, workspaceFolders: [] });
    await mockHandlers.get('onDidChangeConfiguration')!({
      settings: { protobuf: { diagnostics: { enabled: false } } },
    });
    change(firstUri);
    await flushValidation();
    expect(validate).not.toHaveBeenCalled();
  });

  it('refreshes dependencies during rediscovery and parses overlapping files once', async () => {
    const common = path.join(directory, 'common');
    fs.mkdirSync(common);
    const model = path.join(common, 'model.proto');
    const uri = URI.file(model).toString();
    fs.writeFileSync(model, 'syntax="proto3"; message Initial {}');
    mockGetConfiguration.mockResolvedValue({ includes: ['.', 'common'] });
    const parse = jest.spyOn(mockProviders.parser, 'parse');
    const configure = mockHandlers.get('onDidChangeConfiguration')!;
    await configure({ settings: {} });
    const parsed = () => parse.mock.calls.filter(([, file]) => file === uri).length;
    expect(parsed()).toBe(1);
    expect(mockProviders.analyzer.getFile(uri)?.messages[0]?.name).toBe('Initial');
    mockGetConfiguration.mockResolvedValue({ includes: ['.', 'common'], hover: { showFieldNumbers: false } });
    await configure({ settings: {} });
    expect(parsed()).toBe(1);
    const refresh = () =>
      mockHandlers.get('onDidChangeWatchedFiles')!({
        changes: [{ uri: URI.file(path.join(directory, '.gitignore')).toString(), type: 2 }],
      });
    fs.unlinkSync(model);
    await refresh();
    expect(mockProviders.analyzer.getFile(uri)).toBeUndefined();
    fs.writeFileSync(model, 'syntax="proto3"; message Replacement {}');
    await refresh();
    expect(mockProviders.analyzer.getFile(uri)?.messages[0]?.name).toBe('Replacement');
  });

  it('honors distinct source directories and exclusions on initial discovery and later changes', async () => {
    const second = path.join(directory, 'nested');
    const roots = [directory, second];
    const scoped = roots.map((root, i) => {
      const protoSrcsDir = 'api' + i;
      const src = path.join(root, protoSrcsDir);
      fs.mkdirSync(src, { recursive: true });
      for (const name of ['visible', 'ignored']) {
        fs.writeFileSync(path.join(src, name + '.proto'), 'syntax="proto3"; message Item {}');
      }
      fs.writeFileSync(path.join(root, 'unrelated.proto'), 'syntax="proto3"; message Unrelated {}');
      return { protoSrcsDir, workspace: { ignorePatterns: ['ignored.proto', 'new.proto'] } };
    });
    mockGetConfiguration.mockImplementation(async query => (Array.isArray(query) ? scoped : {}));
    await mockHandlers.get('workspaceFoldersChange')!({
      added: [{ uri: URI.file(second).toString(), name: 'other' }],
      removed: [],
    });
    for (const [i, root] of roots.entries()) {
      const uri = (name: string) => URI.file(path.join(root, name + '.proto')).toString();
      const indexed = (name: string) => mockProviders.analyzer.getFile(uri(name));
      expect(indexed('api' + i + '/visible')).toBeDefined();
      expect(indexed('api' + i + '/ignored')).toBeUndefined();
      expect(indexed('unrelated')).toBeUndefined();
      const file = 'api' + i + '/new';
      fs.writeFileSync(path.join(root, file + '.proto'), 'syntax="proto3"; message New {}');
      await mockHandlers.get('onDidChangeWatchedFiles')!({ changes: [{ uri: uri(file), type: 1 }] });
      expect(indexed(file)).toBeUndefined();
    }
    scoped[1]!.workspace.ignorePatterns = [];
    await mockHandlers.get('onDidChangeConfiguration')!({ settings: {} });
    expect(mockProviders.analyzer.getFile(URI.file(path.join(second, 'api1/new.proto')).toString())).toBeDefined();
    expect(mockProviders.analyzer.getFile(URI.file(path.join(directory, 'api0/new.proto')).toString())).toBeUndefined();
  });

  it('resolves external includes, mappings and auto-imports in the importing folder, even after reconfiguration', async () => {
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'protobuf-imports-'));
    try {
      const roots = [directory, path.join(directory, 'other')];
      const deps = [path.join(external, 'a'), path.join(external, 'b')];
      for (const [i, root] of roots.entries()) {
        fs.mkdirSync(root, { recursive: true });
        fs.mkdirSync(deps[i]!);
        fs.writeFileSync(path.join(deps[i]!, 'model.proto'), 'syntax="proto3"; package common; message Model {}');
        fs.writeFileSync(path.join(root, 'use.proto'), 'syntax="proto3"; message Uses {}');
      }
      const scoped = deps.map(dep => ({ includes: [dep], protoc: { options: ['-Iv=' + dep] } }));
      mockGetConfiguration.mockImplementation(async query => (Array.isArray(query) ? scoped : {}));
      await mockHandlers.get('workspaceFoldersChange')!({
        added: [{ uri: URI.file(roots[1]!).toString(), name: 'other' }],
        removed: [],
      });
      const verify = () => {
        for (const [i, root] of roots.entries()) {
          const uri = URI.file(path.join(root, 'use.proto')).toString();
          const expected = URI.file(path.join(scoped[i]!.includes[0]!, 'model.proto')).toString();
          expect(mockProviders.analyzer.resolveImportToUri(uri, 'model.proto')).toBe(expected);
          expect(mockProviders.analyzer.resolveImportToUri(uri, 'v/model.proto')).toBe(expected);
          const type = mockProviders.analyzer.getTypeCompletions(uri).find(item => item.fullName === 'common.Model');
          expect(type?.location.uri).toBe(expected);
        }
      };
      verify();
      scoped.reverse();
      await mockHandlers.get('onDidChangeConfiguration')!({ settings: {} });
      verify();

      const firstUri = URI.file(path.join(directory, 'use.proto')).toString();
      const model = path.join(deps[1]!, 'model.proto');
      fs.unlinkSync(model);
      await mockHandlers.get('onDidChangeWatchedFiles')!({ changes: [{ uri: URI.file(model).toString(), type: 3 }] });
      expect(mockProviders.analyzer.resolveImportToUri(firstUri, 'model.proto')).toBeUndefined();
      expect(mockProviders.analyzer.resolveImportToUri(firstUri, 'v/model.proto')).toBeUndefined();
      expect(mockProviders.analyzer.getTypeCompletions(firstUri).some(item => item.fullName === 'common.Model')).toBe(
        false
      );
      const text = 'syntax="proto3"; import "model.proto";';
      mockProviders.analyzer.updateFile(firstUri, mockProviders.parser.parse(text, firstUri));
      expect(
        mockProviders.definition.getDefinition(firstUri, { line: 0, character: text.indexOf('model') }, text)
      ).toBeNull();
      const link = mockProviders.documentLinks.getDocumentLinks(firstUri, mockProviders.analyzer.getFile(firstUri)!)[0];
      expect(link?.target).not.toBe(URI.file(path.join(deps[0]!, 'model.proto')).toString());

      scoped[0] = { includes: [], protoc: { options: ['-Ione=' + deps[0]!] } };
      scoped[1] = { includes: [], protoc: { options: ['-Itwo=' + deps[0]!] } };
      await mockHandlers.get('onDidChangeConfiguration')!({ settings: {} });
      const shared = URI.file(path.join(deps[0]!, 'model.proto')).toString();
      for (const [i, root] of roots.entries()) {
        const user = URI.file(path.join(root, 'use.proto')).toString();
        const ownPrefix = i ? 'two/' : 'one/';
        expect(mockProviders.analyzer.getImportPathForFile(user, shared)).toBe(ownPrefix + 'model.proto');
        expect(mockProviders.analyzer.resolveImportToUri(user, ownPrefix + 'model.proto')).toBe(shared);
        expect(mockProviders.analyzer.resolveImportToUri(user, (i ? 'one/' : 'two/') + 'model.proto')).toBeUndefined();
      }
    } finally {
      fs.rmSync(external, { recursive: true, force: true });
    }
  });

  it('reads resource settings for a workspace file with only one folder', async () => {
    const file = path.join(directory, 'outside.proto');
    fs.writeFileSync(file, 'syntax="proto3"; message Outside {}');
    mockGetConfiguration.mockImplementation(async query =>
      query.scopeUri === URI.file(directory).toString() ? { protoSrcsDir: 'schemas' } : {}
    );
    await mockHandlers.get('onDidChangeConfiguration')!({ settings: {} });
    await mockHandlers.get('onDidChangeWatchedFiles')!({ changes: [{ uri: URI.file(file).toString(), type: 1 }] });
    expect(mockProviders.analyzer.getFile(URI.file(file).toString())).toBeUndefined();
  });

  it('expands folder-specific Buf executables against their own workspace roots', async () => {
    const second = path.join(directory, 'other');
    fs.mkdirSync(second);
    const setPath = jest.spyOn(mockProviders.bufFormat, 'setBufPath');
    mockGetConfiguration.mockImplementation(async query =>
      Array.isArray(query) ? [{ buf: { path: 'tools/buf' } }, { buf: { path: '${workspaceFolder}/local/buf' } }] : {}
    );
    await mockHandlers.get('workspaceFoldersChange')!({
      added: [{ uri: URI.file(second).toString(), name: 'other' }],
      removed: [],
    });
    const paths = setPath.mock.calls.at(-1)?.[1];
    expect(paths?.get(directory.replace(/\\/g, '/'))).toEqual(path.join(directory, 'tools', 'buf'));
    expect(paths?.get(second.replace(/\\/g, '/'))).toEqual(path.join(second, 'local', 'buf'));
  });

  it('resolves matching import paths using the compiler roots of the importing workspace', async () => {
    const second = path.join(directory, 'other');
    const folders = [directory, second];
    for (const [i, root] of folders.entries()) {
      const imports = path.join(root, 'vendor' + i);
      fs.mkdirSync(imports, { recursive: true });
      fs.writeFileSync(path.join(imports, 'model.proto'), 'syntax="proto3"; message Example {}');
      fs.writeFileSync(path.join(root, 'use.proto'), 'syntax="proto3"; import "model.proto";');
    }
    const options = [
      ['-I', 'vendor0', '-Iv=vendor0'],
      ['-I', 'vendor1', '-Iv=vendor1'],
    ];
    mockGetConfiguration.mockImplementation(async query =>
      Array.isArray(query)
        ? options.map(values => ({ protoc: { options: values } }))
        : { workspace: { ignorePatterns: ['vendor0', 'vendor1'] } }
    );
    await mockHandlers.get('workspaceFoldersChange')!({
      added: [{ uri: URI.file(second).toString(), name: 'other' }],
      removed: [],
    });
    for (const [i, root] of folders.entries()) {
      const user = URI.file(path.join(root, 'use.proto')).toString();
      const model = URI.file(path.join(root, 'vendor' + i, 'model.proto')).toString();
      expect(mockProviders.analyzer.resolveImportToUri(user, 'model.proto')).toBe(model);
      expect(mockProviders.analyzer.resolveImportToUri(user, 'v/model.proto')).toBe(model);
    }
  });

  it('compiles with the selected workspace settings without changing concurrent single-file requests', async () => {
    const other = path.join(directory, 'nested project');
    fs.mkdirSync(other);
    const folder = { uri: URI.file(other).toString(), name: 'nested' };
    await mockHandlers.get('workspaceFoldersChange')!({ added: [folder], removed: [] });
    const main = URI.file(path.join(directory, 'first.proto')).toString();
    const nested = URI.file(path.join(other, 'second.proto')).toString();
    change(main);
    change(nested);
    mockGetConfiguration.mockImplementation(async ({ scopeUri }) => ({
      protoc: { path: scopeUri === folder.uri ? '${workspaceFolder}/tools/other' : '${workspaceFolder}/tools/main' },
      includes: ['vendor'],
    }));
    const success = { success: true, stdout: '', stderr: '', errors: [] };
    const available = jest.spyOn(ProtocCompiler.prototype, 'isAvailable').mockResolvedValue(true);
    const compileFile = jest.spyOn(ProtocCompiler.prototype, 'compileFile').mockResolvedValue(success);
    const compileAll = jest.spyOn(ProtocCompiler.prototype, 'compileAll').mockResolvedValue(success);
    const all = mockHandlers.get(REQUEST_METHODS.COMPILE_ALL)!;
    const single = mockHandlers.get(REQUEST_METHODS.COMPILE_FILE)!;
    await Promise.all([
      all({ workspaceRoot: other }),
      single({ uri: main }),
      single({ uri: nested }),
      mockHandlers.get(REQUEST_METHODS.IS_PROTOC_AVAILABLE)!({ workspaceRoot: other }),
    ]);
    const expectCompiler = (compiler: ProtocCompiler, root: string, name: string) => {
      expect(path.normalize(compiler['workspaceRoot'])).toBe(root);
      expect(path.normalize(compiler['settings'].path)).toBe(path.join(root, 'tools', name));
      expect(compiler['settings'].options).toEqual(['--proto_path=' + path.join(root, 'vendor')]);
    };
    expectCompiler(compileAll.mock.contexts[0]!, other, 'other');
    expectCompiler(available.mock.contexts[0]!, other, 'other');
    expectCompiler(compileFile.mock.contexts[0]!, directory, 'main');
    expectCompiler(compileFile.mock.contexts[1]!, other, 'other');
    mockGetConfiguration.mockResolvedValue(defaultSettings.protobuf);
    await mockHandlers.get('workspaceFoldersChange')!({ added: [], removed: [folder] });
    await expect(all({ workspaceRoot: other })).rejects.toThrow(/workspace folder/i);
    expect(compileAll).toHaveBeenCalledTimes(1);
  });

  it('scopes variable-based discovery and relative includes separately for every workspace root', async () => {
    const added = fs.mkdtempSync(path.join(os.tmpdir(), 'protobuf-scoped-workspace-'));
    try {
      for (const root of [directory, added]) {
        fs.mkdirSync(path.join(root, 'protos'));
        fs.mkdirSync(path.join(root, 'vendor'));
        fs.writeFileSync(path.join(root, 'protos', 'included.proto'), 'syntax = "proto3"; message Included {}');
        fs.writeFileSync(path.join(root, 'outside.proto'), 'syntax = "proto3"; message Outside {}');
        fs.writeFileSync(path.join(root, 'vendor', 'import.proto'), 'syntax = "proto3"; message Import {}');
      }
      mockGetConfiguration.mockResolvedValue({ protoSrcsDir: '${workspaceFolder}/protos', includes: ['vendor'] });
      await mockHandlers.get('workspaceFoldersChange')!({
        added: [{ uri: URI.file(added).toString(), name: 'added' }],
        removed: [],
      });
      for (const root of [directory, added]) {
        expect(
          mockProviders.analyzer.getFile(URI.file(path.join(root, 'protos', 'included.proto')).toString())
        ).toBeDefined();
        expect(
          mockProviders.analyzer.getFile(URI.file(path.join(root, 'vendor', 'import.proto')).toString())
        ).toBeDefined();
        expect(mockProviders.analyzer.getFile(URI.file(path.join(root, 'outside.proto')).toString())).toBeUndefined();
      }
    } finally {
      fs.rmSync(added, { recursive: true, force: true });
    }
  });

  it('explains blocked proto3 migrations and preserves the legacy edits-only response', () => {
    const migrate = mockHandlers.get(REQUEST_METHODS.MIGRATE_TO_PROTO3)!;
    expect(migrate({ uri: firstUri, includeDiagnostics: true })).toEqual({
      edits: [],
      blockedReason: expect.stringMatching(/open/i),
    });
    change(secondUri, 1, 'syntax="proto2"; package dep; enum State { NONE = 0; }');
    change(firstUri, 1, 'syntax="proto2"; import "second.proto"; message M { required dep.State state = 1; }');
    expect(migrate({ uri: firstUri })).toEqual([]);
    expect(migrate({ uri: firstUri, includeDiagnostics: true })).toEqual({
      edits: [],
      blockedReason: expect.stringMatching(/dep\.State/),
    });
    change(secondUri, 2, 'syntax="proto3"; package dep; enum State { NONE = 0; }');
    const edits = migrate({ uri: firstUri });
    expect(edits.map((edit: { newText: string }) => edit.newText)).toEqual(['proto3', 'optional']);
    expect(migrate({ uri: firstUri, includeDiagnostics: true })).toMatchObject({ edits });
  });

  it('uses the same group scopes for renumber pickers, cursor lookup and requested edits', () => {
    const text = `syntax="proto2"; message Log {
      optional group Entry = 1 { optional string body = 9; enum State { OK = 0; READY = 2; } }
      optional string other = 7; extensions 100 to max;
    }
    extend Log { optional group Custom = 100 { optional int32 id = 4; } }`;
    const document = change(firstUri, 1, text);
    const request = { uri: firstUri };
    expect(mockHandlers.get(REQUEST_METHODS.GET_MESSAGES)!(request)).toEqual(['Log', 'Log.Entry', 'Custom']);
    expect(mockHandlers.get(REQUEST_METHODS.GET_ENUMS)!(request)).toEqual(['Log.Entry.State']);
    const position = document.positionAt(text.indexOf('body'));
    const messageName = mockHandlers.get(REQUEST_METHODS.GET_MESSAGE_AT_POSITION)!({ ...request, position });
    expect(messageName).toBe('Log.Entry');
    const edits = mockHandlers.get(REQUEST_METHODS.RENUMBER_MESSAGE)!({ ...request, messageName });
    expect(TextDocument.applyEdits(document, edits)).toBe(text.replace('body = 9', 'body = 1'));
  });
});
