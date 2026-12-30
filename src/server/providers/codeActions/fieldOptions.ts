import { TextDocument, type Position, type TextEdit } from 'vscode-languageserver-textdocument';
import {
  messageTypesIn,
  type FieldDefinition,
  type MapFieldDefinition,
  type MessageType,
  type ProtoFile,
} from '../../core/ast';
import { sourceTokens } from '../sourceTokens';

type Field = FieldDefinition | MapFieldDefinition;

/** Match the actual field under the cursor, including its options and any leading indentation. */
export function fieldOptionsAt(file: ProtoFile, text: string, position: Position) {
  const document = TextDocument.create('', 'proto', 0, text);
  const offset = document.offsetAt(position);
  const tokens = sourceTokens(text).filter(token => token.kind !== 'comment');
  let first = 0;
  let depth = 0;
  for (const [index, token] of tokens.entries()) {
    if (token.text === '[') {
      depth++;
    } else if (token.text === ']') {
      depth--;
    }
    if (depth || ![';', '{', '}'].includes(token.text)) {
      continue;
    }
    if (token.end <= offset) {
      first = index + 1;
      continue;
    }
    if (token.text !== ';' || /[\r\n\S]/.test(text.slice(offset, tokens[first]!.start))) {
      return undefined;
    }
    const statement = tokens.slice(first, index);
    const equals = statement.findIndex(item => item.text === '=');
    const name = statement[equals - 1];
    if (!name || equals < 2) {
      return undefined;
    }
    const matches = (entry: Field) =>
      entry.name === name.text && document.offsetAt(entry.nameRange.start) === name.start;
    const find = (scope: ProtoFile | MessageType): Field | undefined => {
      for (const message of messageTypesIn(scope)) {
        if (document.offsetAt(message.range.start) <= name.start && document.offsetAt(message.range.end) > name.end) {
          return (
            message.fields.find(matches) ??
            message.maps.find(matches) ??
            message.oneofs.flatMap(oneof => oneof.fields).find(matches) ??
            find(message)
          );
        }
      }
      return undefined;
    };
    const field = find(file);
    if (!field) {
      return undefined;
    }
    const hasOptions = statement.at(-1)?.text === ']';
    const previous = statement.at(hasOptions ? -2 : -1)!;
    const at = document.positionAt(previous.end);
    const add = (value: string): TextEdit => ({
      range: { start: at, end: at },
      newText: hasOptions ? (previous.text === ',' || previous.text === '[' ? ' ' : ', ') + value : ` [${value}]`,
    });
    const has = (option: string) => field.options?.some(entry => entry.name === option);
    const jsonName = field.name.replace(/_+([^_])?/g, (_, next?: string) => next?.toUpperCase() ?? '');
    return {
      deprecated: has('deprecated') ? undefined : add('deprecated = true'),
      json_name: has('json_name') ? undefined : add(`json_name = "${jsonName}"`),
    };
  }
  return undefined;
}
