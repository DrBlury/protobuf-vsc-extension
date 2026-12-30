import type { ExtendDefinition, GroupFieldDefinition, MessageDefinition, ProtoFile, Range, TypeNameRange } from './ast';

/** A type as written, before resolving it against the current set of imports. */
export interface TypeReference {
  name: string;
  range: TypeNameRange;
  scope: string;
}

/** Collect once per edit so navigation and refactors use the same source ranges and lexical scopes. */
export function collectTypeReferences(file: ProtoFile): TypeReference[] {
  const references: TypeReference[] = [];
  const packageName = file.package?.name ?? '';
  function add(name: string | undefined, range: TypeNameRange | undefined, scope: string): void {
    if (name && range) {
      references.push({ name, range, scope });
    }
  }

  function visitExtend(extend: ExtendDefinition, scope: string): void {
    add(extend.extendType ?? extend.messageName, extend.extendTypeRange ?? extend.messageNameRange, scope);
    for (const field of extend.fields) {
      add(field.fieldType, field.fieldTypeRange, scope);
    }
    for (const group of extend.groups) {
      visitMessage(group, scope);
    }
  }

  function visitMessage(message: MessageDefinition | GroupFieldDefinition, prefix: string): void {
    const scope = prefix ? `${prefix}.${message.name}` : message.name;
    for (const field of message.fields) {
      add(field.fieldType, field.fieldTypeRange, scope);
    }
    for (const map of message.maps) {
      add(map.valueType, map.valueTypeRange, scope);
    }
    for (const oneof of message.oneofs) {
      for (const field of oneof.fields) {
        add(field.fieldType, field.fieldTypeRange, scope);
      }
    }
    for (const nested of [...message.nestedMessages, ...message.groups]) {
      visitMessage(nested, scope);
    }
    for (const extend of message.extends ?? []) {
      visitExtend(extend, scope);
    }
  }

  for (const message of file.messages) {
    visitMessage(message, packageName);
  }
  for (const service of file.services) {
    for (const rpc of service.rpcs) {
      add(rpc.requestType ?? rpc.inputType, rpc.requestTypeRange ?? rpc.inputTypeRange, packageName);
      add(rpc.responseType ?? rpc.outputType, rpc.responseTypeRange ?? rpc.outputTypeRange, packageName);
    }
  }
  for (const extend of file.extends) {
    visitExtend(extend, packageName);
  }
  return references;
}

/** Identifier ranges in source order. Never guess offsets in recovered or multiline syntax. */
export function typeIdentifierRanges({ name, range }: Pick<TypeReference, 'name' | 'range'>): Range[] {
  const parts = name.replace(/^\./, '').split('.');
  if (range.identifiers) {
    return range.identifiers.length === parts.length ? range.identifiers : [];
  }
  if (range.start.line !== range.end.line || range.end.character - range.start.character !== name.length) {
    return [];
  }
  const line = range.start.line;
  let character = range.start.character + (name.startsWith('.') ? 1 : 0);
  return parts.map(part => {
    const start = { line, character };
    const end = { line, character: character + part.length };
    character = end.character + 1;
    return { start, end };
  });
}
