/**
 * Documentation Provider for Protocol Buffers
 * Generates structured documentation data for live preview
 */

import { URI, Utils } from 'vscode-uri';
import { MAX_FIELD_NUMBER, messageTypesIn } from '../core/ast';
import type { SemanticAnalyzer } from '../core/analyzer';
import type {
  ProtoFile,
  MessageType,
  EnumDefinition,
  ServiceDefinition,
  FieldDefinition,
  EnumValue,
  RpcDefinition,
  MapFieldDefinition,
  ExtendDefinition,
  GroupFieldDefinition,
  ReservedRange,
  OptionStatement,
} from '../core/ast';
import type {
  DocumentationData,
  DocumentationElement,
  DocumentationField,
  DocumentationExtension,
  DocumentationEnumValue,
  DocumentationRpc,
} from '../../shared/documentation';

function formatRange({ start, end }: ReservedRange, max: number): string {
  // The two parsers can represent an open upper bound as "max" or its value.
  return start === end ? String(start) : `${start} to ${end === max ? 'max' : end}`;
}

function reservations(type: MessageType | EnumDefinition) {
  const max = type.type === 'enum' ? 2147483647 : MAX_FIELD_NUMBER;
  return {
    reservedNames: type.reserved.flatMap(statement => statement.names),
    reservedNumbers: type.reserved.flatMap(statement => statement.ranges.map(range => formatRange(range, max))),
  };
}

export class DocumentationProvider {
  private analyzer: SemanticAnalyzer;

  constructor(analyzer: SemanticAnalyzer) {
    this.analyzer = analyzer;
  }

  /**
   * Generate documentation data for a proto file
   */
  getDocumentation(uri: string): DocumentationData | null {
    const file = this.analyzer.getFile(uri);
    if (!file) {
      return null;
    }

    return this.buildDocumentationData(uri, file);
  }

  private buildDocumentationData(uri: string, file: ProtoFile): DocumentationData {
    const fileName = Utils.basename(URI.parse(uri)) || uri;

    return {
      uri,
      fileName,
      syntax: file.syntax?.version,
      edition: file.edition?.edition,
      package: file.package?.name,
      imports: file.imports.map(imp => imp.path),
      messages: messageTypesIn(file).map(msg => this.buildMessageDoc(msg)),
      enums: file.enums.map(enm => this.buildEnumDoc(enm)),
      services: file.services.map(svc => this.buildServiceDoc(svc)),
      extensions: file.extends.map(ext => this.buildExtensionDoc(ext)),
      fileComments: file.comments,
      options: file.options.map(opt => this.formatOption(opt)),
    };
  }

  private buildMessageDoc(message: MessageType, parentName?: string): DocumentationElement {
    const fullName = parentName ? `${parentName}.${message.name}` : message.name;

    // Collect all fields including map fields and oneof fields
    const fields = this.buildFields(message);

    // Map fields
    for (const mapField of message.maps) {
      fields.push(this.buildMapFieldDoc(mapField));
    }

    // Oneof fields (flattened but marked with oneof name)
    for (const oneof of message.oneofs) {
      for (const field of oneof.fields) {
        const fieldDoc = this.buildFieldDoc(field);
        fieldDoc.options = fieldDoc.options || [];
        fieldDoc.options.push(`oneof: ${oneof.name}`);
        fields.push(fieldDoc);
      }
    }

    // Sort fields by number
    fields.sort((a, b) => a.number - b.number);

    return {
      kind: message.type,
      name: message.name,
      namePosition: message.nameRange.start,
      fullName,
      comments: message.comments,
      deprecated: this.isDeprecated(message.options),
      fields,
      extensions: message.extends?.map(ext => this.buildExtensionDoc(ext)),
      extensionRanges: message.extensions.flatMap(statement =>
        statement.ranges.map(range => formatRange(range, MAX_FIELD_NUMBER))
      ),
      ...reservations(message),
      nestedMessages: messageTypesIn(message).map(nm => this.buildMessageDoc(nm, fullName)),
      nestedEnums: message.nestedEnums.map(ne => this.buildEnumDoc(ne, fullName)),
      options: message.options.map(opt => this.formatOption(opt)),
    };
  }

  private buildExtensionDoc(extension: ExtendDefinition): DocumentationExtension {
    // Document the declaration even if its target is in a separate file.
    return {
      type: extension.extendType,
      comments: extension.comments,
      fields: this.buildFields(extension).sort((a, b) => a.number - b.number),
    };
  }

  private buildFields(scope: MessageType | ExtendDefinition): DocumentationField[] {
    return [...scope.fields, ...scope.groups].map(field => this.buildFieldDoc(field));
  }

  private buildFieldDoc(field: FieldDefinition | GroupFieldDefinition): DocumentationField {
    const options = field.type === 'group' ? field.fieldOptions : field.options;
    return {
      name: field.type === 'group' ? field.name.toLowerCase() : field.name,
      sourceName: field.type === 'group' ? field.name : undefined,
      namePosition: field.nameRange.start,
      type: field.type === 'group' ? field.name : field.fieldType,
      number: field.number,
      modifier: field.modifier,
      comments: field.comments,
      deprecated: this.isFieldDeprecated(options),
      options: options?.map(opt => `${opt.name} = ${opt.value}`),
    };
  }

  private buildMapFieldDoc(mapField: MapFieldDefinition): DocumentationField {
    return {
      name: mapField.name,
      namePosition: mapField.nameRange.start,
      type: `map<${mapField.keyType}, ${mapField.valueType}>`,
      number: mapField.number,
      comments: mapField.comments,
      deprecated: this.isFieldDeprecated(mapField.options),
      options: mapField.options?.map(opt => `${opt.name} = ${opt.value}`),
    };
  }

  private buildEnumDoc(enumDef: EnumDefinition, parentName?: string): DocumentationElement {
    const fullName = parentName ? `${parentName}.${enumDef.name}` : enumDef.name;

    return {
      kind: 'enum',
      name: enumDef.name,
      namePosition: enumDef.nameRange.start,
      fullName,
      comments: enumDef.comments,
      deprecated: this.isDeprecated(enumDef.options),
      values: enumDef.values.map(val => this.buildEnumValueDoc(val)),
      ...reservations(enumDef),
      options: enumDef.options.map(opt => this.formatOption(opt)),
    };
  }

  private buildEnumValueDoc(value: EnumValue): DocumentationEnumValue {
    return {
      name: value.name,
      namePosition: value.nameRange.start,
      number: value.number,
      comments: value.comments,
      deprecated: this.isFieldDeprecated(value.options),
      options: value.options?.map(opt => `${opt.name} = ${opt.value}`),
    };
  }

  private buildServiceDoc(service: ServiceDefinition): DocumentationElement {
    return {
      kind: 'service',
      name: service.name,
      namePosition: service.nameRange.start,
      fullName: service.name,
      comments: service.comments,
      deprecated: this.isDeprecated(service.options),
      rpcs: service.rpcs.map(rpc => this.buildRpcDoc(rpc)),
      options: service.options.map(opt => this.formatOption(opt)),
    };
  }

  private buildRpcDoc(rpc: RpcDefinition): DocumentationRpc {
    return {
      name: rpc.name,
      namePosition: rpc.nameRange.start,
      requestType: rpc.requestType,
      responseType: rpc.responseType,
      requestStreaming: rpc.requestStreaming,
      responseStreaming: rpc.responseStreaming,
      comments: rpc.comments,
      deprecated: this.isDeprecated(rpc.options),
      options: rpc.options.map(opt => this.formatOption(opt)),
    };
  }

  private isDeprecated(options: OptionStatement[]): boolean {
    return options.some(opt => opt.name === 'deprecated' && opt.value === true);
  }

  private isFieldDeprecated(options?: Array<{ name: string; value: string | number | boolean }>): boolean {
    return options?.some(opt => opt.name === 'deprecated' && opt.value === true) ?? false;
  }

  private formatOption(opt: OptionStatement): string {
    // The parser represents enum identifiers, aggregates and string literals as strings.
    const isIdentifier = ['optimize_for', 'idempotency_level'].includes(opt.name) || opt.name.startsWith('features.');
    const value =
      typeof opt.value === 'string' && !isIdentifier && !opt.value.startsWith('{')
        ? `"${opt.value}"`
        : String(opt.value);
    return `${opt.name} = ${value}`;
  }
}
