import * as fs from 'fs';
import * as path from 'path';
import { Language } from 'web-tree-sitter';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { ProtoParser } from '../../core/parser';
import { SemanticAnalyzer } from '../../core/analyzer';
import type { IProtoParser } from '../../core/parserFactory';
import { TreeSitterProtoParser, initTreeSitterParser } from '../../core/treeSitterParser';
import { SemanticTokensProvider, tokenTypes, type SemanticHighlightingMode } from '../semanticTokens';
import { SymbolProvider } from '../symbols';
import { InlayHintsProvider } from '../inlayHints';

jest.unmock('web-tree-sitter');

const uri = 'file:///layout.proto';
const wasm = path.resolve(__dirname, '../../../../tree-sitter-proto/tree-sitter-proto.wasm');
const modes = fs.existsSync(wasm) || process.env.REQUIRE_TREE_SITTER ? ['legacy', 'tree-sitter'] : ['legacy'];

describe.each(modes)('editor ranges (%s)', mode => {
  let parser: IProtoParser;
  beforeAll(async () => {
    parser = new ProtoParser();
    if (mode === 'tree-sitter') {
      const loadLanguage = Language.load.bind(Language);
      const load = jest
        .spyOn(Language, 'load')
        .mockImplementationOnce(input => loadLanguage(typeof input === 'string' ? fs.readFileSync(input) : input));
      try {
        await initTreeSitterParser(wasm);
      } finally {
        load.mockRestore();
      }
      parser = new TreeSitterProtoParser();
    }
  });

  function tokens(text: string, highlighting: SemanticHighlightingMode) {
    const analyzer = new SemanticAnalyzer();
    analyzer.updateFile(uri, parser.parse(text, uri));
    const { data } = new SemanticTokensProvider(analyzer).getSemanticTokens(uri, text, highlighting);
    const lines = text.split('\n');
    const decoded: string[] = [];
    let line = 0;
    let column = 0;
    let end = 0;
    for (let i = 0; i < data.length; i += 5) {
      if (data[i]) {
        line += data[i]!;
        column = end = 0;
      }
      column += data[i + 1]!;
      expect(column).toBeGreaterThanOrEqual(end);
      end = column + data[i + 2]!;
      expect(end).toBeLessThanOrEqual(lines[line]!.length);
      decoded.push(tokenTypes[data[i + 3]!] + ':' + lines[line]!.slice(column, end));
    }
    return decoded;
  }

  it('emits distinct declarations and exact numeric spellings on compact lines', () => {
    const text = 'message A { optional int32 id = 0x10; } message B { optional string optional_name = 02; }';
    const result = tokens(text, 'semantic');
    expect(result.filter(item => item === 'keyword:message')).toHaveLength(2);
    expect(result).toEqual(
      expect.arrayContaining(['class:A', 'class:B', 'property:optional_name', 'number:0x10', 'number:02'])
    );
  });

  it('keeps signed literals intact after Unicode comments and option strings', () => {
    const text = `syntax = "proto2";
/* 🎛️ */ enum Status { UNKNOWN = -2; }
message Values { optional double ratio = 1 [default = -1.25e+3]; }`;
    const result = tokens(text, 'semantic');
    expect(result).toEqual(
      expect.arrayContaining(['enum:Status', 'enumMember:UNKNOWN', 'number:-2', 'number:-1.25e+3'])
    );
  });

  it('leaves scalar types, literals, modifiers and keywords to TextMate in hybrid mode', () => {
    const text = 'syntax = "proto3";\nmessage User { repeated string names = 1; User parent = 2; }';
    expect(tokens(text, 'hybrid')).toEqual(['class:User', 'property:names', 'type:User', 'property:parent']);
  });

  it('uses the actual declaration and type tokens across comments and line breaks', () => {
    const text = `syntax = "proto3";
message /* Hidden */
  Visible {
    map<string,
        Visible> /* name */ names = 1;
  }
service API {
  rpc List(
    stream Visible
  ) returns (
    stream Visible
  );
}`;
    const result = tokens(text, 'hybrid');
    expect(result).toEqual([
      'class:Visible',
      'type:Visible',
      'property:names',
      'interface:API',
      'method:List',
      'parameter:Visible',
      'parameter:Visible',
    ]);
    expect(tokens(text, 'semantic').filter(value => value === 'modifier:stream')).toHaveLength(2);
  });

  it('anchors nested hints on real statement terminators, ignoring literal and comment semicolons', () => {
    const text = `syntax = "proto2";
message Outer {
  message Inner {
    optional string value = 1 [
      default = "a;b" /* ; */
    ];
    enum Mode { LARGE = 5000; }
  }
  optional group Details = 2 {
    optional int32 count = 3 [default = 10];
  }
}`;
    const hints = new InlayHintsProvider().getInlayHints(parser.parse(text, uri), text.split('\n'));
    const document = TextDocument.create(uri, 'proto', 1, text);
    expect(hints.map(hint => hint.position)).toEqual([
      document.positionAt(text.indexOf('];') + 1),
      document.positionAt(text.indexOf('5000;') + 4),
      document.positionAt(text.lastIndexOf('];') + 1),
    ]);
    expect(hints.map(hint => hint.label)).toEqual([' // default: "a;b"', ' // 0x1388', ' // default: 10']);
  });

  it('orders the document outline by source and includes groups and extensions', () => {
    const text = `syntax = "proto2";
enum Status { ZERO = 0; }
message Base {
  optional group Details = 1 { optional string name = 1; }
  optional Status state = 2;
  extensions 100 to max;
}
extend Base { optional int32 priority = 100; }`;
    const analyzer = new SemanticAnalyzer();
    analyzer.updateFile(uri, parser.parse(text, uri));
    const outline = new SymbolProvider(analyzer).getDocumentSymbols(uri);
    expect(outline.map(node => node.name)).toEqual(['Status', 'Base', 'extend Base']);
    expect(outline[1]!.children?.map(node => node.name)).toEqual(['Details', 'state']);
    expect(outline[1]!.children![0]!.children![0]!.name).toBe('name');
    expect(outline[2]!.children![0]!.name).toBe('priority');
    const document = TextDocument.create(uri, 'proto', 1, text);
    expect(document.getText(outline[2]!.selectionRange)).toBe('Base');
    expect(tokens(text, 'hybrid')).toEqual(
      expect.arrayContaining(['class:Details', 'property:name', 'type:Base', 'property:priority'])
    );
  });
});
