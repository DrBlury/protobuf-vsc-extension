/**
 * Tests for migration provider
 */

import { MigrationProvider } from '../migration';
import { ProtoParser } from '../../core/parser';
import { TextDocument } from 'vscode-languageserver-textdocument';

describe('MigrationProvider', () => {
  let provider: MigrationProvider;
  let parser: ProtoParser;

  beforeEach(() => {
    provider = new MigrationProvider();
    parser = new ProtoParser();
  });

  describe('convertToProto3', () => {
    const uri = 'file:///test.proto';
    const migrate = (text: string) => {
      const edits = provider.convertToProto3(parser.parse(text, uri), text, uri);
      return TextDocument.applyEdits(TextDocument.create(uri, 'proto', 1, text), edits);
    };

    it.each([
      ['group', 'message M { optional group Entry = 1 { required uint32 id = 2; } }'],
      ['oneof group', 'message M { oneof choice { group Entry = 1 { optional int32 id = 2; } } }'],
      ['MessageSet', 'message M { option message_set_wire_format = true; }'],
      ['nested extension range', 'message M { message Child { extensions 10 to max; } }'],
      ['ordinary extend', 'import "base.proto"; extend Base { optional string label = 100; }'],
      [
        'custom option group',
        'extend google.protobuf.FileOptions { optional group Meta = 51000 { optional string name = 1; } }',
      ],
      ['nonzero enum', 'enum E { ONE = 1; }'],
      ['nested enum starting with a negative value', 'message M { enum E { UNKNOWN = -1; OK = 0; } }'],
      ['reserved zero', 'enum E { reserved 0; ONE = 1; }'],
      ['JSON name collision', 'message M { optional string fooBar = 1; optional int32 foo_bar = 2; }'],
      ['oneof and map JSON conflict', 'message M { oneof pick { string foo_bar = 1; } map<string,int32> fooBar = 2; }'],
      ['custom JSON conflict', 'message M { optional string name = 1 [json_name = "id"]; optional int32 id = 2; }'],
      ['incomplete source', 'message M { optional string name = 1;'],
    ])('leaves the entire file untouched for %s', (_reason, declaration) => {
      const text = `syntax = "proto2";\n${declaration}\nmessage Other { required int32 id = 1 [default = 123]; }`;
      expect(migrate(text)).toBe(text);
    });

    it('inserts a missing syntax after the BOM, retaining CRLF, comments and explicit presence', () => {
      const text = '\uFEFF// license\r\nmessage M { required /* keep */ string id = 1; }\r\n';
      expect(migrate(text)).toBe(
        '\uFEFFsyntax = "proto3";\r\n// license\r\nmessage M { optional /* keep */ string id = 1; }\r\n'
      );
    });

    it('removes default option spacing without changing quoted data, surrounding comments or line endings', () => {
      const fields = [
        '  optional int32 id = 1 [default = 123];',
        '  optional string name = 2 [default = "a, = b", deprecated = true]; // keep here',
        '  optional int32 total = 3 [deprecated = true, default = 5];',
        '  optional int32 state = 4 [default = 7, /* keep */ deprecated = true];',
      ];
      const wrap = (syntax: string, lines: string[]) =>
        ['syntax = "' + syntax + '";', 'message User {', ...lines, '}'].join('\r\n');
      expect(migrate(wrap('proto2', fields))).toBe(
        wrap('proto3', [
          '  optional int32 id = 1;',
          '  optional string name = 2 [deprecated = true]; // keep here',
          '  optional int32 total = 3 [deprecated = true];',
          '  optional int32 state = 4 [/* keep */ deprecated = true];',
        ])
      );
    });

    it('migrates default options inside supported file and message-scoped custom option declarations', () => {
      const text = `syntax = "proto2"; import "google/protobuf/descriptor.proto";
        extend google.protobuf.FileOptions {
          optional string label = 51234 [default = "ab" /* join */ ",]", deprecated = true]; // file
        }
        message Custom {
          extend .google.protobuf.MessageOptions {
            optional string hint = 51234 [deprecated = true, /* keep */ default = "legacy"]; // nested
          }
        }`;
      const result = migrate(text);
      expect(result).toContain('syntax = "proto3"');
      expect(result).not.toContain('default');
      for (const comment of ['/* join */', '/* keep */', '// file', '// nested']) {
        expect(result).toContain(comment);
      }
      const migrated = parser.parse(result, uri);
      expect(migrated.syntaxErrors).toEqual([]);
      for (const extension of [migrated.extends[0]!, migrated.messages[0]!.extends![0]!]) {
        expect(extension.fields[0]!.options?.map(option => option.name)).toEqual(['deprecated']);
      }
      expect(migrate(result)).toBe(result);
    });

    it('does not partially rewrite syntax when a default option cannot be matched to the source', () => {
      const text = 'syntax="proto2"; message M { required int32 id = 1 [default=12]; }';
      const ast = parser.parse(text, uri);
      ast.messages[0]!.fields[0]!.nameRange.start = { line: 99, character: 0 };
      expect(provider.convertToProto3(ast, text, uri)).toEqual([]);
    });

    it('should convert proto2 syntax to proto3', () => {
      const text = 'syntax = "proto2";\nmessage Test {}';
      const file = parser.parse(text, 'file:///test.proto');
      const edits = provider.convertToProto3(file, text, 'file:///test.proto');

      expect(edits.length).toBeGreaterThan(0);
      const syntaxEdit = edits.find(e => e.newText.includes('proto3'));
      expect(syntaxEdit).toBeDefined();
    });

    it('should add syntax when missing', () => {
      const text = 'message Test {}';
      const file = parser.parse(text, 'file:///test.proto');
      const edits = provider.convertToProto3(file, text, 'file:///test.proto');

      expect(edits.length).toBeGreaterThan(0);
      const syntaxEdit = edits.find(e => e.newText.includes('syntax = "proto3"'));
      expect(syntaxEdit).toBeDefined();
    });

    it('should remove required modifier from fields', () => {
      const text = `syntax = "proto2";
message Test {
  required string name = 1;
}`;
      const file = parser.parse(text, 'file:///test.proto');
      const edits = provider.convertToProto3(file, text, 'file:///test.proto');

      expect(edits.length).toBeGreaterThan(0);
      const requiredEdit = edits.find(e => e.newText && !e.newText.includes('required'));
      expect(requiredEdit).toBeDefined();
    });

    it('should remove default option from fields', () => {
      const text = `syntax = "proto2";
message Test {
  string name = 1 [default = "test"];
}`;
      const file = parser.parse(text, 'file:///test.proto');
      const edits = provider.convertToProto3(file, text, 'file:///test.proto');

      expect(edits.length).toBeGreaterThan(0);
      const defaultEdit = edits.find(e => e.newText && !e.newText.includes('default'));
      expect(defaultEdit).toBeDefined();
    });

    it('should handle nested messages', () => {
      const text = `syntax = "proto2";
message Outer {
  required string name = 1;
  message Inner {
    required int32 id = 1;
  }
}`;
      const file = parser.parse(text, 'file:///test.proto');
      const edits = provider.convertToProto3(file, text, 'file:///test.proto');

      expect(edits.length).toBeGreaterThan(0);
    });

    it('should handle fields with multiple options', () => {
      const text = `syntax = "proto2";
message Test {
  string name = 1 [default = "test", deprecated = true];
}`;
      const file = parser.parse(text, 'file:///test.proto');
      const edits = provider.convertToProto3(file, text, 'file:///test.proto');

      expect(edits.length).toBeGreaterThan(0);
    });

    it('should handle already proto3 files', () => {
      const text = 'syntax = "proto3";\nmessage Test {}';
      const file = parser.parse(text, 'file:///test.proto');
      const edits = provider.convertToProto3(file, text, 'file:///test.proto');

      // Should not modify syntax
      const syntaxEdit = edits.find(e => e.newText && e.newText.includes('proto2'));
      expect(syntaxEdit).toBeUndefined();
    });
  });
});
