export type SchemaGraphScope = 'workspace' | 'file';

export interface SchemaGraphRequest {
  uri?: string;
  scope?: SchemaGraphScope;
}

export type SchemaGraphNodeKind = 'message' | 'enum' | 'service';
export type SchemaGraphFieldKind = 'field' | 'map' | 'oneof' | 'enumValue' | 'rpc';

export interface SchemaGraphRange {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

export interface SchemaGraphField {
  name: string;
  type: string;
  kind: SchemaGraphFieldKind;
  number?: number;
  repeated?: boolean;
  optional?: boolean;
  nameRange?: SchemaGraphRange;
  requestType?: string;
  responseType?: string;
  requestStreaming?: boolean;
  responseStreaming?: boolean;
}

export interface SchemaGraphNode {
  id: string;
  fullName?: string;
  label: string;
  kind: SchemaGraphNodeKind;
  file: string;
  uri?: string;
  nameRange?: SchemaGraphRange;
  package?: string;
  fields?: SchemaGraphField[];
}

export type SchemaGraphEdgeKind = 'field' | 'map' | 'oneof' | 'nested' | 'extend' | 'rpcRequest' | 'rpcResponse';

export interface SchemaGraphEdge {
  from: string;
  to: string;
  label: string;
  kind: SchemaGraphEdgeKind;
  repeated?: boolean;
  optional?: boolean;
  streaming?: boolean;
}

export interface SchemaGraph {
  nodes: SchemaGraphNode[];
  edges: SchemaGraphEdge[];
  scope: SchemaGraphScope;
  sourceUri?: string;
}
