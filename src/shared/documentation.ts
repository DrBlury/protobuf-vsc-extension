/**
 * Shared types for live documentation preview
 */

export interface DocumentationRequest {
  uri: string;
}

export type DocumentationElementKind =
  'message' | 'group' | 'enum' | 'service' | 'rpc' | 'field' | 'enumValue' | 'oneof' | 'file';

export interface DocumentationField {
  name: string;
  /** Group field names are lowercase even though the source names the group type. */
  sourceName?: string;
  namePosition?: { line: number; character: number };
  type: string;
  number: number;
  modifier?: 'optional' | 'required' | 'repeated';
  comments?: string;
  deprecated?: boolean;
  options?: string[];
}

export interface DocumentationExtension {
  type: string;
  comments?: string;
  fields: DocumentationField[];
}

export interface DocumentationEnumValue {
  name: string;
  namePosition?: { line: number; character: number };
  number: number;
  comments?: string;
  deprecated?: boolean;
  options?: string[];
}

export interface DocumentationRpc {
  name: string;
  namePosition?: { line: number; character: number };
  requestType: string;
  responseType: string;
  requestStreaming: boolean;
  responseStreaming: boolean;
  comments?: string;
  deprecated?: boolean;
  options?: string[];
}

export interface DocumentationElement {
  kind: DocumentationElementKind;
  name: string;
  fullName: string;
  namePosition?: { line: number; character: number };
  comments?: string;
  deprecated?: boolean;
  fields?: DocumentationField[];
  extensions?: DocumentationExtension[];
  reservedNames?: string[];
  reservedNumbers?: string[];
  extensionRanges?: string[];
  values?: DocumentationEnumValue[];
  rpcs?: DocumentationRpc[];
  nestedMessages?: DocumentationElement[];
  nestedEnums?: DocumentationElement[];
  options?: string[];
}

export interface DocumentationData {
  uri: string;
  fileName: string;
  syntax?: string;
  edition?: string;
  package?: string;
  imports: string[];
  messages: DocumentationElement[];
  enums: DocumentationElement[];
  services: DocumentationElement[];
  extensions?: DocumentationExtension[];
  fileComments?: string;
  options?: string[];
}
