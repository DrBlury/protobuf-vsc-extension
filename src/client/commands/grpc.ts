/**
 * gRPC command handlers
 */

import * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import type { GrpcProvider, GrpcServiceInfo, GrpcRpcInfo } from '../../server/providers/grpc';
import { REQUEST_METHODS } from '../../server/utils/constants';
import { isPositionInRange } from '../../server/utils/utils';

type ServiceStats = ReturnType<GrpcProvider['getServiceStats']>;
const languages = [
  { label: 'Go', value: 'go' },
  { label: 'Java', value: 'java' },
  { label: 'Python', value: 'python' },
  { label: 'TypeScript', value: 'typescript' },
] as const;

export function registerGrpcCommands(_context: vscode.ExtensionContext, client: LanguageClient): vscode.Disposable[] {
  const register = (id: string, action: string, execute: () => Promise<void>) =>
    vscode.commands.registerCommand('protobuf.' + id, async () => {
      try {
        await execute();
      } catch (error) {
        vscode.window.showErrorMessage(`Failed to ${action}: ${error}`);
      }
    });

  return [
    register('listGrpcServices', 'list gRPC services', async () => {
      const services = await client.sendRequest<GrpcServiceInfo[]>(REQUEST_METHODS.GET_GRPC_SERVICES);
      if (!services.length) {
        vscode.window.showInformationMessage('No gRPC services found in workspace');
        return;
      }
      const selected = await vscode.window.showQuickPick(
        services.map(service => ({
          label: service.fullName,
          description: `${service.rpcs.length} RPC${service.rpcs.length !== 1 ? 's' : ''}`,
          detail: service.uri,
          service,
        })),
        { placeHolder: 'Select a gRPC service to view details', matchOnDetail: true }
      );
      if (selected && (await openDeclaration(selected.service))) {
        await showServiceDetails(selected.service);
      }
    }),
    register('showGrpcService', 'show gRPC service details', async () => {
      const service = await selectService(client, true);
      if (service) {
        await showServiceDetails(service);
      }
    }),
    register('generateGrpcClientStub', 'generate client stub', () =>
      generate(client, REQUEST_METHODS.GENERATE_GRPC_CLIENT_STUB)
    ),
    register('generateGrpcServerTemplate', 'generate server template', () =>
      generate(client, REQUEST_METHODS.GENERATE_GRPC_SERVER_TEMPLATE)
    ),
    register('showGrpcServiceStats', 'get service stats', async () => {
      const service = await selectService(client);
      if (!service) {
        return;
      }
      const stats = await client.sendRequest<ServiceStats | { error: string }>(REQUEST_METHODS.GET_GRPC_SERVICE_STATS, {
        serviceName: service.fullName,
        uri: service.uri,
      });
      if ('error' in stats) {
        vscode.window.showErrorMessage(stats.error);
        return;
      }
      const detail = [
        `Total RPCs: ${stats.totalRpcs}`,
        `Unary RPCs: ${stats.unaryRpcs}`,
        `Streaming RPCs: ${stats.streamingRpcs}`,
        `  - Server streaming: ${stats.serverStreamingRpcs}`,
        `  - Client streaming: ${stats.clientStreamingRpcs}`,
        `  - Bidirectional: ${stats.bidirectionalStreamingRpcs}`,
      ].join('\n');
      vscode.window.showInformationMessage(`${service.fullName} statistics`, { modal: true, detail });
    }),
  ];
}

async function selectService(client: LanguageClient, useCursor = false): Promise<GrpcServiceInfo | undefined> {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.languageId !== 'proto') {
    vscode.window.showWarningMessage('Please open a .proto file');
    return;
  }
  const uri = editor.document.uri.toString();
  const cursor = editor.selection.active;
  const services = await client.sendRequest<GrpcServiceInfo[]>(REQUEST_METHODS.GET_GRPC_SERVICES);
  const local = services.filter(service => service.uri === uri);
  if (!local.length) {
    vscode.window.showInformationMessage('No gRPC services found in this file');
    return;
  }
  if (useCursor) {
    const current = local.find(service => isPositionInRange(cursor, service.range));
    if (current || local.length === 1) {
      return current ?? local[0];
    }
  }
  const selected = await vscode.window.showQuickPick(
    local.map(service => ({ label: service.name, description: service.fullName, service })),
    { placeHolder: 'Select a service' }
  );
  return selected?.service;
}

async function generate(client: LanguageClient, method: string): Promise<void> {
  const service = await selectService(client);
  if (!service) {
    return;
  }
  const language = await vscode.window.showQuickPick(languages, { placeHolder: 'Select target language' });
  if (!language) {
    return;
  }
  const result = await client.sendRequest<{ code: string } | { error: string }>(method, {
    serviceName: service.fullName,
    language: language.value,
    uri: service.uri,
  });
  if ('error' in result) {
    vscode.window.showErrorMessage(result.error);
    return;
  }
  const document = await vscode.workspace.openTextDocument({ content: result.code, language: language.value });
  await vscode.window.showTextDocument(document);
}

async function openDeclaration(symbol: GrpcServiceInfo | GrpcRpcInfo): Promise<boolean> {
  const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(symbol.uri));
  const { start, end } = symbol.nameRange;
  const selection = new vscode.Range(start.line, start.character, end.line, end.character);
  if (document.getText(selection) !== symbol.name) {
    vscode.window.showWarningMessage('This declaration moved. Reopen the gRPC service list to refresh its location.');
    return false;
  }
  await vscode.window.showTextDocument(document, { selection });
  return true;
}

async function showServiceDetails(service: GrpcServiceInfo): Promise<void> {
  if (!service.rpcs.length) {
    vscode.window.showInformationMessage(`${service.fullName} has no RPC methods.`);
    return;
  }
  const selected = await vscode.window.showQuickPick(
    service.rpcs.map(rpc => ({
      label: rpc.name,
      description: `(${rpc.inputStream ? 'stream ' : ''}${rpc.inputType}) → ${rpc.outputStream ? 'stream ' : ''}${rpc.outputType}`,
      detail: rpc.streamingType,
      rpc,
    })),
    {
      title: `${service.fullName} · ${service.rpcs.length} RPC${service.rpcs.length === 1 ? '' : 's'}`,
      placeHolder: 'Select an RPC to open its declaration',
      matchOnDescription: true,
      matchOnDetail: true,
    }
  );
  if (selected) {
    await openDeclaration(selected.rpc);
  }
}
