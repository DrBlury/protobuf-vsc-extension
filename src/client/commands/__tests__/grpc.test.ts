import { createMockLanguageClient, createMockTextEditor, createMockVscode } from '../../__tests__/testUtils';
import { REQUEST_METHODS } from '../../../server/utils/constants';

const mockVscode = createMockVscode();
jest.mock('vscode', () => mockVscode, { virtual: true });

import { registerGrpcCommands } from '../grpc';

const uri = 'file:///src/orders.proto';
const serviceRange = { start: { line: 5, character: 0 }, end: { line: 9, character: 1 } };
const serviceName = { start: { line: 5, character: 8 }, end: { line: 5, character: 14 } };
const methodName = { start: { line: 7, character: 6 }, end: { line: 7, character: 11 } };
const service = {
  uri,
  name: 'Orders',
  fullName: 'shop.Orders',
  package: 'shop',
  range: serviceRange,
  nameRange: serviceName,
  rpcs: [
    {
      name: 'Write',
      inputType: 'Item',
      outputType: 'Ack',
      streamingType: 'client-streaming',
      inputStream: true,
      outputStream: false,
      uri,
    },
    {
      name: 'Watch',
      inputType: 'Query',
      outputType: 'Item',
      streamingType: 'server-streaming',
      inputStream: false,
      outputStream: true,
      uri,
      nameRange: methodName,
    },
  ],
};

describe('gRPC commands', () => {
  let client: ReturnType<typeof createMockLanguageClient>;

  beforeEach(() => {
    jest.clearAllMocks();
    client = createMockLanguageClient();
    mockVscode.window.activeTextEditor = createMockTextEditor({ uri, line: 7, character: 10 });
    mockVscode.window.showQuickPick.mockReset();
    registerGrpcCommands({} as never, client);
  });

  function run(name: string) {
    const calls = (mockVscode.commands.registerCommand as jest.Mock).mock.calls;
    return calls.find(([id]) => id === 'protobuf.' + name)![1]() as Promise<void>;
  }

  it('navigates to the selected service and RPC with distinct request and response stream signatures', async () => {
    client.sendRequest.mockResolvedValueOnce([{ ...service, uri: 'file:///other/orders.proto' }, service]);
    mockVscode.window.showQuickPick.mockImplementation(async items => items[1]);
    const document = { getText: jest.fn().mockReturnValueOnce('Orders').mockReturnValueOnce('Watch') };
    mockVscode.workspace.openTextDocument.mockResolvedValue(document);
    await run('listGrpcServices');

    expect(mockVscode.workspace.openTextDocument).toHaveBeenCalledWith(
      expect.objectContaining({ fsPath: '/src/orders.proto' })
    );
    expect(mockVscode.window.showTextDocument).toHaveBeenNthCalledWith(
      1,
      document,
      expect.objectContaining({ selection: serviceName })
    );
    expect(mockVscode.window.showQuickPick.mock.calls[1]?.[0]).toMatchObject([
      { label: 'Write', description: '(stream Item) → Ack' },
      { label: 'Watch', description: '(Query) → stream Item' },
    ]);
    expect(mockVscode.window.showTextDocument).toHaveBeenNthCalledWith(
      2,
      document,
      expect.objectContaining({ selection: methodName })
    );
  });

  it('uses the service containing the cursor and lets users dismiss RPC navigation', async () => {
    client.sendRequest.mockResolvedValueOnce([
      { ...service, name: 'Other', range: { start: { line: 0, character: 0 }, end: { line: 4, character: 1 } } },
      service,
    ]);
    await run('showGrpcService');
    expect(mockVscode.window.showQuickPick).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ label: 'Watch' })]),
      expect.objectContaining({ title: expect.stringContaining('shop.Orders') })
    );
    expect(mockVscode.workspace.openTextDocument).not.toHaveBeenCalled();
  });

  it('does not open a stale source selection if the declaration moved while the picker was open', async () => {
    client.sendRequest.mockResolvedValueOnce([service]);
    mockVscode.window.showQuickPick.mockImplementationOnce(async items => items[0]);
    mockVscode.workspace.openTextDocument.mockResolvedValueOnce({ getText: () => 'Other' });
    await run('listGrpcServices');
    expect(mockVscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('moved'));
    expect(mockVscode.window.showTextDocument).not.toHaveBeenCalled();
    expect(mockVscode.window.showQuickPick).toHaveBeenCalledTimes(1);
  });

  it('reports stale service stats without rendering undefined counts', async () => {
    client.sendRequest
      .mockResolvedValueOnce([service])
      .mockResolvedValueOnce({ error: 'Service shop.Orders not found' });
    mockVscode.window.showQuickPick.mockImplementationOnce(async items => items[0]);
    await run('showGrpcServiceStats');
    expect(client.sendRequest).toHaveBeenLastCalledWith(REQUEST_METHODS.GET_GRPC_SERVICE_STATS, {
      serviceName: 'shop.Orders',
      uri,
    });
    expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith('Service shop.Orders not found');
    expect(mockVscode.window.showInformationMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['generateGrpcClientStub', REQUEST_METHODS.GENERATE_GRPC_CLIENT_STUB],
    ['generateGrpcServerTemplate', REQUEST_METHODS.GENERATE_GRPC_SERVER_TEMPLATE],
  ])('passes the chosen declaration and language through %s', async (command, request) => {
    client.sendRequest.mockResolvedValueOnce([service]).mockResolvedValueOnce({ code: 'example' });
    mockVscode.window.showQuickPick
      .mockImplementationOnce(async items => items[0])
      .mockImplementationOnce(async items => items[2]);
    await run(command);
    expect(client.sendRequest).toHaveBeenLastCalledWith(request, {
      serviceName: 'shop.Orders',
      uri,
      language: 'python',
    });
    expect(mockVscode.workspace.openTextDocument).toHaveBeenCalledWith({ content: 'example', language: 'python' });
  });

  it.each(['showGrpcService', 'showGrpcServiceStats', 'generateGrpcClientStub', 'generateGrpcServerTemplate'])(
    'reports service discovery failures in %s',
    async command => {
      client.sendRequest.mockRejectedValueOnce(new Error('Server offline'));
      await run(command);
      expect(mockVscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('Server offline'));
      expect(mockVscode.workspace.openTextDocument).not.toHaveBeenCalled();
    }
  );
});
