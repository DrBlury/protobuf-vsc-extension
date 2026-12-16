import { URI } from 'vscode-uri';
import type { EnumDefinition, FieldDefinition, MessageDefinition, ServiceDefinition } from '../core/ast';
import type { SemanticAnalyzer } from '../core/analyzer';
import type { SchemaGraph, SchemaGraphEdge, SchemaGraphNode, SchemaGraphRequest } from '../../shared/schemaGraph';

type Declaration = MessageDefinition | EnumDefinition | ServiceDefinition;
type Node = Required<Pick<SchemaGraphNode, 'fields' | 'uri' | 'fullName'>> & SchemaGraphNode;

export class SchemaGraphProvider {
  constructor(private readonly analyzer: SemanticAnalyzer) {}

  buildGraph(params: SchemaGraphRequest): SchemaGraph {
    const scope = params.scope === 'file' && params.uri ? 'file' : 'workspace';
    const files = scope === 'file' ? this.fileAndImports(params.uri!) : this.analyzer.getAllFiles().keys();
    const nodes = new Map<string, Node>();
    const edges: SchemaGraphEdge[] = [];
    const references: { owner: Node; type: string; edge: Omit<SchemaGraphEdge, 'to' | 'from'> }[] = [];
    const ids = new Set<string>();

    const add = (uri: string, pkg: string, declaration: Declaration, parent?: Node): void => {
      const prefix = parent?.fullName ?? pkg;
      const fullName = prefix ? prefix + '.' + declaration.name : declaration.name;
      const key = uri + '\0' + fullName;
      if (nodes.has(key)) {
        return;
      }
      // Separate workspaces can contain independent copies of the same symbol.
      // Resolve edges by declaration URI, never by display name alone.
      const id = ids.has(fullName) ? fullName + '@' + ids.size : fullName;
      ids.add(id);
      const node: Node = {
        id,
        fullName,
        label: declaration.name,
        kind: declaration.type,
        file: URI.parse(uri).fsPath,
        uri,
        nameRange: declaration.nameRange,
        package: pkg || undefined,
        fields: [],
      };
      nodes.set(key, node);
      if (parent) {
        edges.push({ from: parent.id, to: id, kind: 'nested', label: 'nested' });
      }
      if (declaration.type === 'enum') {
        node.fields = declaration.values.map(value => ({
          kind: 'enumValue',
          name: value.name,
          type: String(value.number),
          nameRange: value.nameRange,
        }));
        return;
      }
      if (declaration.type === 'service') {
        for (const rpc of declaration.rpcs) {
          const { name, nameRange, requestType, responseType, requestStreaming, responseStreaming } = rpc;
          const type =
            (requestStreaming ? 'stream ' : '') +
            requestType +
            ' → ' +
            (responseStreaming ? 'stream ' : '') +
            responseType;
          node.fields.push({
            kind: 'rpc',
            name,
            nameRange,
            type,
            requestType,
            responseType,
            requestStreaming,
            responseStreaming,
          });
          references.push(
            { owner: node, type: requestType, edge: { kind: 'rpcRequest', label: name, streaming: requestStreaming } },
            {
              owner: node,
              type: responseType,
              edge: { kind: 'rpcResponse', label: name, streaming: responseStreaming },
            }
          );
        }
        return;
      }
      const addField = (field: FieldDefinition, group?: string) => {
        const name = group ? group + '.' + field.name : field.name;
        const kind = group ? 'oneof' : 'field';
        const flags = { repeated: field.modifier === 'repeated', optional: field.modifier === 'optional' };
        node.fields.push({
          name,
          kind,
          type: field.fieldType,
          number: field.number,
          nameRange: field.nameRange,
          ...flags,
        });
        references.push({ owner: node, type: field.fieldType, edge: { label: name, kind, ...flags } });
      };
      for (const field of declaration.fields) {
        addField(field);
      }
      for (const field of declaration.maps) {
        node.fields.push({
          name: field.name,
          kind: 'map',
          type: 'map<' + field.keyType + ', ' + field.valueType + '>',
          number: field.number,
          nameRange: field.nameRange,
        });
        references.push({ owner: node, type: field.valueType, edge: { kind: 'map', label: field.name } });
      }
      for (const group of declaration.oneofs) {
        for (const field of group.fields) {
          addField(field, group.name);
        }
      }
      node.fields.sort(
        (a, b) =>
          a.nameRange!.start.line - b.nameRange!.start.line ||
          a.nameRange!.start.character - b.nameRange!.start.character
      );
      for (const child of [...declaration.nestedMessages, ...declaration.nestedEnums]) {
        add(uri, pkg, child, node);
      }
    };

    for (const uri of Array.from(files).sort()) {
      const file = this.analyzer.getFile(uri);
      if (file) {
        for (const declaration of [...file.services, ...file.messages, ...file.enums]) {
          add(uri, file.package?.name ?? '', declaration);
        }
      }
    }

    for (const { owner, type, edge } of references) {
      // The lexical owner includes the enclosing message. The package filter
      // is intentionally independent of that nested path.
      const target = this.analyzer.resolveType(type, owner.uri, owner.fullName);
      if (target) {
        const to = nodes.get(target.location.uri + '\0' + target.fullName);
        if (to) {
          edges.push({ from: owner.id, to: to.id, ...edge });
        }
      }
    }
    return { nodes: Array.from(nodes.values()), edges, scope, sourceUri: params.uri };
  }

  private fileAndImports(uri: string): Set<string> {
    const visited = new Set<string>();
    const stack = [uri];
    while (stack.length) {
      const current = stack.pop()!;
      if (!visited.has(current)) {
        visited.add(current);
        stack.push(...this.analyzer.getImportedFileUris(current));
      }
    }
    return visited;
  }
}
