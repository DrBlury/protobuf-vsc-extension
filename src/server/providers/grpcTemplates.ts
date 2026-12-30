import * as path from 'node:path';
import { URI } from 'vscode-uri';
import type { SemanticAnalyzer } from '../core/analyzer';
import type { GrpcRpcInfo, GrpcServiceInfo } from './grpc';

export type GrpcLanguage = 'go' | 'java' | 'python' | 'typescript';
type Target = 'client' | 'server';

// A leading dot only belongs in protobuf source. A nested type in Go uses its
// enclosing message names as a prefix and only the import alias as a qualifier.
function messageType(
  analyzer: SemanticAnalyzer,
  service: GrpcServiceInfo,
  name: string,
  language: GrpcLanguage
): string {
  const resolved = analyzer.resolveType(name, service.uri, service.package);
  const declaration = resolved && analyzer.getFile(resolved.location.uri);
  const fullName = resolved?.fullName ?? name.replace(/^\./, '');
  const pkg = declaration?.package?.name ?? '';
  const local = pkg ? fullName.slice(pkg.length + 1) : fullName;
  if (language === 'go') {
    if (!declaration) {
      return fullName;
    }
    const goPackage = declaration.options.find(option => option.name === 'go_package')?.value;
    const alias = typeof goPackage === 'string' ? goPackage.split(/[;/]/).at(-1) : pkg.split('.').at(-1);
    const prefix = alias && pkg !== service.package ? alias + '.' : '';
    return prefix + local.replace(/\./g, '_');
  }
  return pkg === service.package ? local : fullName;
}

export function generateGrpcPreview(
  analyzer: SemanticAnalyzer,
  service: GrpcServiceInfo,
  language: GrpcLanguage,
  target: Target
): string {
  if (language === 'python') {
    return pythonPreview(service, target);
  }
  const methods = service.rpcs.map(rpc => ({
    ...rpc,
    inputType: messageType(analyzer, service, rpc.inputType, language),
    outputType: messageType(analyzer, service, rpc.outputType, language),
  }));
  switch (language) {
    case 'go':
      return goPreview(service, methods, target);
    case 'java':
      return javaPreview(service, methods, target);
    case 'typescript':
      return typescriptPreview(service, methods, target);
  }
}

function goStream(rpc: GrpcRpcInfo, side: 'Client' | 'Server'): string {
  if (!rpc.inputStream) {
    return `grpc.ServerStreaming${side}[${rpc.outputType}]`;
  }
  const kind = rpc.outputStream ? 'Bidi' : 'Client';
  return `grpc.${kind}Streaming${side}[${rpc.inputType}, ${rpc.outputType}]`;
}

function goPreview(service: GrpcServiceInfo, methods: GrpcRpcInfo[], target: Target): string {
  const client = target === 'client';
  const name = service.name + (client ? 'Client' : 'ServerImpl');
  const receiver = client ? 'c' : 's';
  const lines = [
    `// Go ${client ? 'client stub' : 'server implementation'} for ${service.fullName}`,
    `type ${name} struct {`,
    client ? '  cc grpc.ClientConnInterface' : `  Unimplemented${service.name}Server`,
    '}',
    '',
  ];
  for (const rpc of methods) {
    const streaming = rpc.inputStream || rpc.outputStream;
    const args = [];
    if (client || !streaming) {
      args.push('ctx context.Context');
    }
    if (!rpc.inputStream) {
      args.push(`req *${rpc.inputType}`);
    }
    if (!client && streaming) {
      args.push('stream ' + goStream(rpc, 'Server'));
    }
    const output = !streaming
      ? `(*${rpc.outputType}, error)`
      : client
        ? `(${goStream(rpc, 'Client')}, error)`
        : 'error';
    lines.push(
      `func (${receiver} *${name}) ${rpc.name}(${args.join(', ')}) ${output} {`,
      `  // TODO: Implement ${rpc.name}`,
      `  return ${output === 'error' ? '' : 'nil, '}status.Error(codes.Unimplemented, "method ${rpc.name} not implemented")`,
      '}',
      ''
    );
  }
  return lines.join('\n');
}

function javaPreview(service: GrpcServiceInfo, methods: GrpcRpcInfo[], target: Target): string {
  const grpc = service.name + 'Grpc';
  const lines =
    target === 'client'
      ? [
          `// Java client stub for ${service.fullName}`,
          `public class ${service.name}Client {`,
          `  private final ${grpc}.${service.name}BlockingStub blockingStub;`,
          `  private final ${grpc}.${service.name}Stub asyncStub;`,
          '',
          `  public ${service.name}Client(io.grpc.Channel channel) {`,
          `    blockingStub = ${grpc}.newBlockingStub(channel);`,
          `    asyncStub = ${grpc}.newStub(channel);`,
          '  }',
          '',
        ]
      : [
          `// Java server implementation for ${service.fullName}`,
          `public class ${service.name}Impl extends ${grpc}.${service.name}ImplBase {`,
          '',
        ];
  for (const rpc of methods) {
    const method =
      rpc.name.charAt(0).toLowerCase() + rpc.name.slice(1).replace(/_([a-zA-Z])/g, (_, ch: string) => ch.toUpperCase());
    const observer = `StreamObserver<${rpc.outputType}> responseObserver`;
    const iterator = rpc.outputStream ? `java.util.Iterator<${rpc.outputType}>` : rpc.outputType;
    if (target === 'client') {
      lines.push(
        rpc.inputStream
          ? `  public StreamObserver<${rpc.inputType}> ${rpc.name}(${observer}) {`
          : `  public ${iterator} ${rpc.name}(${rpc.inputType} request) {`,
        rpc.inputStream
          ? `    return asyncStub.${method}(responseObserver);`
          : `    return blockingStub.${method}(request);`
      );
    } else {
      lines.push(
        '  @Override',
        rpc.inputStream
          ? `  public StreamObserver<${rpc.inputType}> ${method}(${observer}) {`
          : `  public void ${method}(${rpc.inputType} request, ${observer}) {`,
        `    // TODO: Implement ${rpc.name} (${rpc.streamingType})`,
        `    throw Status.UNIMPLEMENTED.withDescription("method ${rpc.name} not implemented").asRuntimeException();`
      );
    }
    lines.push('  }', '');
  }
  lines.push('}');
  return lines.join('\n');
}

function pythonPreview(service: GrpcServiceInfo, target: Target): string {
  const moduleName = path.basename(URI.parse(service.uri).path, '.proto').replace(/\W/g, '_') + '_pb2_grpc';
  const lines =
    target === 'client'
      ? [
          `# Python client stub for ${service.fullName}`,
          `class ${service.name}Client:`,
          '  def __init__(self, channel):',
          `    self.stub = ${moduleName}.${service.name}Stub(channel)`,
          '',
        ]
      : [
          `# Python server implementation for ${service.fullName}`,
          `class ${service.name}Servicer(${moduleName}.${service.name}Servicer):`,
          '',
        ];
  if (!service.rpcs.length && target === 'server') {
    lines.push('  pass');
  }
  for (const rpc of service.rpcs) {
    const request = rpc.inputStream ? 'request_iterator' : 'request';
    if (target === 'client') {
      const method = rpc.name
        .replace(/([A-Z])/g, '_$1')
        .toLowerCase()
        .replace(/^_/, '');
      lines.push(
        `  def ${method}(self, ${request}):`,
        `    ${rpc.outputStream ? 'yield from' : 'return'} self.stub.${rpc.name}(${request})`
      );
    } else {
      // The generated servicer dispatches by the exact protobuf method name.
      lines.push(
        `  def ${rpc.name}(self, ${request}, context):`,
        `    # TODO: Implement ${rpc.name} (${rpc.streamingType})`,
        `    context.abort(grpc.StatusCode.UNIMPLEMENTED, 'method ${rpc.name} not implemented')`
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

function typescriptPreview(service: GrpcServiceInfo, methods: GrpcRpcInfo[], target: Target): string {
  const lines =
    target === 'client'
      ? [
          `// TypeScript client stub for ${service.fullName}`,
          `export class ${service.name}Client {`,
          '  constructor(private client: Client) {}',
          '',
        ]
      : [`// TypeScript server implementation for ${service.fullName}`, `export class ${service.name}Service {`, ''];
  for (const rpc of methods) {
    if (target === 'client') {
      const input = rpc.inputStream ? `AsyncIterable<${rpc.inputType}>` : rpc.inputType;
      const output = rpc.outputStream ? `AsyncIterable<${rpc.outputType}>` : `Promise<${rpc.outputType}>`;
      lines.push(
        `  ${rpc.name}(request: ${input}): ${output} {`,
        `    throw new Error('method ${rpc.name} not implemented');`
      );
    } else {
      const call = rpc.inputStream
        ? rpc.outputStream
          ? 'ServerDuplexStream'
          : 'ServerReadableStream'
        : rpc.outputStream
          ? 'ServerWritableStream'
          : 'ServerUnaryCall';
      const callback = rpc.outputStream ? '' : `, callback: sendUnaryData<${rpc.outputType}>`;
      const error = `{ code: status.UNIMPLEMENTED, details: 'method ${rpc.name} not implemented' }`;
      lines.push(
        `  ${rpc.name}(call: ${call}<${rpc.inputType}, ${rpc.outputType}>${callback}): void {`,
        `    // TODO: Implement ${rpc.name}`,
        rpc.outputStream ? `    call.emit('error', ${error});` : `    callback(${error});`
      );
    }
    lines.push('  }', '');
  }
  lines.push('}');
  return lines.join('\n');
}
