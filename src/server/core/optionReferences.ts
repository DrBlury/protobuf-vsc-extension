import { TextDocument } from 'vscode-languageserver-textdocument';
import { sourceTokens, type SourceToken } from '../../shared/sourceTokens';
import {
  messageTypesIn,
  type FieldOption,
  type OptionStatement,
  type ProtoFile,
  type MessageType,
  type TypeNameRange,
} from './ast';

/** Option paths and unquoted values. A parent points to a preceding field in the same file. */
export type OptionReference = { name: string; range: TypeNameRange } & (
  | { kind: 'extension'; scope: string }
  | { kind: 'default'; scope: string; fieldType: string }
  | { kind: 'field' | 'value'; parent: number }
);

/** Both parsers preserve the option's range but normalize comments, strings and
 * whitespace differently. Keep exact identifier spans before discarding the source. */
export function recordOptionReferences(file: ProtoFile, text: string): void {
  if (!text.includes('(') && !text.includes('default')) {
    return;
  }
  let document: TextDocument | undefined;
  const refs: OptionReference[] = [];
  const identifier = (token?: SourceToken) => !!token && token.kind === 'code' && /^[a-zA-Z_]\w*$/.test(token.text);

  function visitOption(option: OptionStatement | FieldOption, scope: string, fieldType?: string) {
    if (!option.name.includes('(') && !(option.name === 'default' && fieldType)) {
      return;
    }
    const doc = (document ??= TextDocument.create('', 'proto', 0, text));
    const offset = doc.offsetAt(option.range.start);
    const tokens = sourceTokens(doc.getText(option.range)).filter(t => t.kind !== 'comment');
    const range = (first: SourceToken, last = first) => ({
      start: doc.positionAt(offset + first.start),
      end: doc.positionAt(offset + last.end),
    });
    const equals = tokens.findIndex(t => t.text === '=');
    if (equals < 0) {
      return;
    }
    const value = tokens[equals + 1];
    if (option.name === 'default' && fieldType) {
      if (value && identifier(value)) {
        refs.push({ kind: 'default', name: value.text, range: range(value), fieldType, scope });
      }
      return;
    }

    // An extension starts a new path. Both (a.b).key and { key: ... }
    // select the field by the type of the preceding option, never by spelling alone.
    let parent = -1;
    const stack: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      const part = token.text;
      if (part === '(' || (part === '[' && identifier(tokens[i + 1]) && tokens[i + 2]?.text === '.')) {
        const close = part === '(' ? ')' : ']';
        const first = i + 1;
        while (tokens[i + 1]?.text === '.' || identifier(tokens[i + 1])) {
          i++;
        }
        if (i < first || tokens[i + 1]?.text !== close) {
          continue;
        }
        const path = tokens.slice(first, i + 1);
        const name = path.map(t => t.text).join('');
        const span: TypeNameRange = range(path[0]!, path.at(-1)!);
        span.identifiers = path.filter(identifier).map(t => range(t));
        parent = refs.push({ kind: 'extension', scope, name, range: span }) - 1;
        i++;
      } else if (part === '{' || part === '<' || part === '[') {
        stack.push(parent);
      } else if (part === '}' || part === '>' || part === ']') {
        parent = stack.pop() ?? -1;
      } else if (identifier(token)) {
        const next = tokens[i + 1]?.text;
        const key = i < equals || next === ':' || next === '{' || next === '<';
        if (key && i > equals) {
          parent = stack.at(-1) ?? -1;
        }
        if (parent >= 0) {
          const index = refs.push({ kind: key ? 'field' : 'value', name: part, range: range(token), parent }) - 1;
          if (key) {
            parent = index;
          }
        }
      }
    }
  }

  function visitScope(node: ProtoFile | MessageType, scope: string) {
    const visit = (options?: (OptionStatement | FieldOption)[], type?: string) => {
      for (const option of options ?? []) {
        visitOption(option, scope, type);
      }
    };
    visit(node.options);
    if (node.type === 'file') {
      for (const service of node.services) {
        visit(service.options);
        for (const rpc of service.rpcs) {
          visit(rpc.options);
        }
      }
    } else {
      if (node.type === 'group') {
        visit(node.fieldOptions);
      }
      for (const field of node.fields) {
        visit(field.options, field.fieldType);
      }
      for (const map of node.maps) {
        visit(map.options);
      }
      for (const oneof of node.oneofs) {
        visit(oneof.options);
        for (const field of oneof.fields) {
          visit(field.options);
        }
      }
    }
    for (const extension of node.extends ?? []) {
      for (const field of extension.fields) {
        visit(field.options, field.fieldType);
      }
    }
    for (const enumeration of node.type === 'file' ? node.enums : node.nestedEnums) {
      visit(enumeration.options);
      for (const value of enumeration.values) {
        visit(value.options);
      }
    }
    for (const nested of messageTypesIn(node)) {
      visitScope(nested, scope ? scope + '.' + nested.name : nested.name);
    }
  }

  visitScope(file, file.package?.name ?? '');
  if (refs.length) {
    file.optionReferences = refs;
  }
}
