/**
 * gRPC Service Provider
 * Provides gRPC-specific analysis and utilities
 */

import type { SemanticAnalyzer } from '../core/analyzer';
import { generateGrpcPreview, type GrpcLanguage } from './grpcTemplates';
import type { Range } from '../core/ast';

export interface GrpcServiceInfo {
  name: string;
  fullName: string;
  package: string;
  rpcs: GrpcRpcInfo[];
  uri: string;
  range: Range;
  nameRange: Range;
}

export interface GrpcRpcInfo {
  name: string;
  fullName: string;
  inputType: string;
  outputType: string;
  inputStream: boolean;
  outputStream: boolean;
  streamingType: 'unary' | 'server-streaming' | 'client-streaming' | 'bidirectional-streaming';
  uri: string;
  range: Range;
  nameRange: Range;
}

export class GrpcProvider {
  private analyzer: SemanticAnalyzer;

  constructor(analyzer: SemanticAnalyzer) {
    this.analyzer = analyzer;
  }

  /**
   * Get all gRPC services in the workspace
   */
  getAllServices(): GrpcServiceInfo[] {
    const services: GrpcServiceInfo[] = [];
    const files = this.analyzer.getAllFiles();

    for (const [uri, file] of files.entries()) {
      const packageName = file.package?.name || '';

      for (const service of file.services) {
        const fullName = packageName ? `${packageName}.${service.name}` : service.name;

        const rpcs: GrpcRpcInfo[] = service.rpcs.map(rpc => {
          const rpcFullName = `${fullName}.${rpc.name}`;
          const inputType = rpc.requestType ?? rpc.inputType ?? '';
          const outputType = rpc.responseType ?? rpc.outputType ?? '';
          const inputStream = rpc.requestStreaming ?? rpc.inputStream ?? false;
          const outputStream = rpc.responseStreaming ?? rpc.outputStream ?? false;

          return {
            name: rpc.name,
            fullName: rpcFullName,
            inputType,
            outputType,
            inputStream,
            outputStream,
            streamingType: inputStream
              ? outputStream
                ? 'bidirectional-streaming'
                : 'client-streaming'
              : outputStream
                ? 'server-streaming'
                : 'unary',
            uri,
            range: rpc.range,
            nameRange: rpc.nameRange,
          };
        });

        services.push({
          name: service.name,
          fullName,
          package: packageName,
          rpcs,
          uri,
          range: service.range,
          nameRange: service.nameRange,
        });
      }
    }

    return services;
  }

  /**
   * Get service by name (fully qualified or simple)
   */
  getService(serviceName: string, uri?: string): GrpcServiceInfo | null {
    // Commands pass the selected file. A same-named service in another file
    // must not supply its methods, even if the original was just removed.
    const services = this.getAllServices().filter(service => !uri || service.uri === uri);
    const name = serviceName.replace(/^\./, '');
    return (
      services.find(service => service.fullName === name) ?? services.find(service => service.name === name) ?? null
    );
  }

  /**
   * Get an RPC by name or by its gRPC method path (/package.Service/Method).
   */
  getRpc(rpcFullName: string): GrpcRpcInfo | null {
    const name = rpcFullName.replace(/^[./]/, '').replace('/', '.');
    for (const service of this.getAllServices()) {
      const rpc = service.rpcs.find(r => r.fullName === name || r.name === name);
      if (rpc) {
        return rpc;
      }
    }

    return null;
  }

  /**
   * Get all RPCs that use a specific message type
   */
  getRpcsUsingType(typeName: string): GrpcRpcInfo[] {
    const query = typeName.replace(/^\./, '');
    const simple = !typeName.includes('.');
    const qualified = !simple && (typeName.startsWith('.') || this.analyzer.getSymbol(query)?.fullName === query);
    const result: GrpcRpcInfo[] = [];
    for (const service of this.getAllServices()) {
      const matches = (name: string) => {
        if (simple) {
          return name.split('.').at(-1) === query;
        }
        // A short spelling can refer to a different message in each package.
        const target = this.analyzer.resolveType(name, service.uri, service.package);
        return (target?.fullName ?? name.replace(/^\./, '')) === query || (!qualified && name === query);
      };
      for (const rpc of service.rpcs) {
        if (matches(rpc.inputType) || matches(rpc.outputType)) {
          result.push(rpc);
        }
      }
    }
    return result;
  }

  generateClientStubPreview(service: GrpcServiceInfo, language: GrpcLanguage): string {
    return generateGrpcPreview(this.analyzer, service, language, 'client');
  }

  generateServerTemplate(service: GrpcServiceInfo, language: GrpcLanguage): string {
    return generateGrpcPreview(this.analyzer, service, language, 'server');
  }

  /**
   * Get service statistics
   */
  getServiceStats(service: GrpcServiceInfo): {
    totalRpcs: number;
    unaryRpcs: number;
    streamingRpcs: number;
    serverStreamingRpcs: number;
    clientStreamingRpcs: number;
    bidirectionalStreamingRpcs: number;
  } {
    return {
      totalRpcs: service.rpcs.length,
      unaryRpcs: service.rpcs.filter(r => r.streamingType === 'unary').length,
      streamingRpcs: service.rpcs.filter(r => r.streamingType !== 'unary').length,
      serverStreamingRpcs: service.rpcs.filter(r => r.streamingType === 'server-streaming').length,
      clientStreamingRpcs: service.rpcs.filter(r => r.streamingType === 'client-streaming').length,
      bidirectionalStreamingRpcs: service.rpcs.filter(r => r.streamingType === 'bidirectional-streaming').length,
    };
  }
}
