import { URI } from 'vscode-uri';
import type {
  EnumDefinition,
  ExtendDefinition,
  FieldDefinition,
  GroupFieldDefinition,
  MessageDefinition,
  ServiceDefinition,
} from '../core/ast';
import type { SemanticAnalyzer } from '../core/analyzer';
import type { SchemaGraph, SchemaGraphEdge, SchemaGraphNode, SchemaGraphRequest } from '../../shared/schemaGraph';

type Declaration = MessageDefinition | GroupFieldDefinition | EnumDefinition | ServiceDefinition;
type Node = Required<Pick<SchemaGraphNode, 'fields' | 'uri' | 'fullName'>> & SchemaGraphNode;
type Scope = Pick<Node, 'uri' | 'file' | 'fullName'>;

export class SchemaGraphProvider {
  constructor(private readonly analyzer: SemanticAnalyzer) {}

  buildGraph(params: SchemaGraphRequest): SchemaGraph {
    const scope = params.scope === 'file' && params.uri ? 'file' : 'workspace';
    const files = scope === 'file' ? this.fileAndImports(params.uri!) : this.analyzer.getAllFiles().keys();
    const nodes = new Map<string, Node>();
    const edges: SchemaGraphEdge[] = [];
    const references: { owner: Node; scope?: Scope; type: string; edge: Omit<SchemaGraphEdge, 'to' | 'from'> }[] = [];
    const extensions: { scope: Scope; declaration: ExtendDefinition }[] = [];
    const ids = new Set<string>();

    const resolve = (type: string, scope: Scope) => {
      const target = this.analyzer.resolveType(type, scope.uri, scope.fullName);
      return target && nodes.get(target.location.uri + '\0' + target.fullName);
    };

    const addField = (
      owner: Node,
      field: FieldDefinition | GroupFieldDefinition,
      oneof?: string,
      extension?: Scope
    ) => {
      const prefix = extension?.fullName ?? oneof;
      const key = field.type === 'group' ? field.name.toLowerCase() : field.name;
      const name = prefix ? prefix + '.' + key : key;
      const kind = extension ? 'extend' : oneof ? 'oneof' : 'field';
      const type = field.type === 'group' ? field.name : field.fieldType;
      const flags = {
        repeated: field.modifier === 'repeated',
        optional: field.modifier === 'optional',
        required: field.modifier === 'required',
        file: extension?.file,
      };
      owner.fields.push({
        name,
        kind,
        type: field.type === 'group' ? 'group ' + type : type,
        number: field.number,
        nameRange: field.nameRange,
        sourceName: field.type === 'group' ? field.name : undefined,
        uri: extension?.uri,
        ...flags,
      });
      references.push({ owner, scope: extension, type, edge: { label: name, kind, ...flags } });
    };

    const collectExtensions = (uri: string, pkg: string, declarations: ExtendDefinition[], parent?: Node) => {
      if (!declarations.length) {
        return;
      }
      const scope = parent ?? { uri, file: URI.parse(uri).fsPath, fullName: pkg };
      for (const declaration of declarations) {
        extensions.push({ scope, declaration });
        for (const group of declaration.groups) {
          add(uri, pkg, group, parent);
        }
      }
    };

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
        kind: declaration.type === 'group' ? 'message' : declaration.type,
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
      for (const field of [...declaration.fields, ...declaration.groups]) {
        addField(node, field);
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
          addField(node, field, group.name);
        }
      }
      node.fields.sort(
        (a, b) =>
          a.nameRange!.start.line - b.nameRange!.start.line ||
          a.nameRange!.start.character - b.nameRange!.start.character
      );
      for (const child of [...declaration.nestedMessages, ...declaration.nestedEnums, ...declaration.groups]) {
        add(uri, pkg, child, node);
      }
      collectExtensions(uri, pkg, declaration.extends ?? [], node);
    };

    for (const uri of Array.from(files).sort()) {
      const file = this.analyzer.getFile(uri);
      if (file) {
        for (const declaration of [...file.services, ...file.messages, ...file.enums]) {
          add(uri, file.package?.name ?? '', declaration);
        }
        collectExtensions(uri, file.package?.name ?? '', file.extends);
      }
    }

    // Extension fields belong to the extended message, but their types and
    // editor locations are relative to the file and scope of the extend block.
    for (const { scope, declaration } of extensions) {
      const owner = resolve(declaration.extendType, scope);
      if (owner?.kind !== 'message') {
        continue;
      }
      const fields = [...declaration.fields, ...declaration.groups];
      fields.sort(
        (a, b) =>
          a.nameRange.start.line - b.nameRange.start.line || a.nameRange.start.character - b.nameRange.start.character
      );
      for (const field of fields) {
        addField(owner, field, undefined, scope);
      }
    }

    for (const { owner, scope = owner, type, edge } of references) {
      const to = resolve(type, scope);
      if (to) {
        edges.push({ from: owner.id, to: to.id, ...edge });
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
