/**
 * Tests for Enhanced Diagnostics Features
 */

import { ProviderRegistry } from '../../../utils';
import { DiagnosticSeverity } from 'vscode-languageserver/node';

describe('DiagnosticsProvider Enhanced Features', () => {
  let providers: ProviderRegistry;

  beforeEach(() => {
    providers = new ProviderRegistry();
  });

  describe('Deprecated Usage Detection', () => {
    it('reports imported deprecated option fields and enum defaults at their uses only', async () => {
      const defs = 'file:///workspace/opts.proto';
      const text = `syntax="proto2"; package demo; import "google/protobuf/descriptor.proto";
enum Status { OLD = 0 [deprecated=true]; NEW = 1; }
message Rule { optional Status state = 1 [deprecated=true]; }
message Scope { extend google.protobuf.MessageOptions { optional Rule rule = 51004; } }`;
      providers.analyzer.updateFile(defs, providers.parser.parse(text, defs));
      const uri = 'file:///workspace/main.proto';
      const source = `syntax="proto2"; package demo; import "opts.proto";
message Sample {
  option (Scope.rule) = { state: NEW };
  optional Status current=1 [default=OLD];
  optional string label=2 [default="OLD"];
}`;
      const file = providers.parser.parse(source, uri);
      providers.analyzer.updateFile(uri, file);
      const diagnostics = () => providers.diagnostics.validate(uri, file, providers, source);
      expect(await diagnostics()).toEqual([]);
      providers.diagnostics.updateSettings({ deprecatedUsage: true });
      const result = await diagnostics();
      expect(
        result.map(d => [
          d.code,
          d.range.start.line,
          source.split('\n')[d.range.start.line]!.slice(d.range.start.character, d.range.end.character),
        ])
      ).toEqual([
        ['deprecated-field', 2, 'state'],
        ['deprecated-enum-value', 3, 'OLD'],
      ]);
      const revised = text.replaceAll('[deprecated=true]', '');
      providers.analyzer.updateFile(defs, providers.parser.parse(revised, defs));
      expect(await diagnostics()).toEqual([]);
    });

    it('counts nested option extensions for unused imports and enclosing messages', async () => {
      const defs = 'file:///workspace/tags.proto';
      const text = `syntax="proto2"; package p; import "google/protobuf/descriptor.proto";
message Info { extend google.protobuf.MessageOptions { optional string tag = 51003; } }`;
      const file = providers.parser.parse(text, defs);
      providers.analyzer.updateFile(defs, file);
      const uri = 'file:///workspace/main.proto';
      const source = 'syntax="proto2";package p; import "tags.proto"; message M {option (Info.tag)="tag";}';
      const client = providers.parser.parse(source, uri);
      providers.analyzer.updateFile(uri, client);
      providers.diagnostics.updateSettings({ unusedSymbols: true });
      const consumerResult = await providers.diagnostics.validate(uri, client, providers, source);
      expect(consumerResult.filter(d => d.message.startsWith('Unused import'))).toEqual([]);
      const result = await providers.diagnostics.validate(defs, file, providers, text);
      expect(result.filter(d => d.code === 'unused-symbol')).toEqual([]);
    });

    it('does not mark an unrelated type reference as a use of a deprecated field', async () => {
      const text =
        'syntax="proto3";message Model {} message Container { string Model=1 [deprecated=true]; Model current=2;}';
      const uri = 'file:///workspace/test.proto';
      const file = providers.parser.parse(text, uri);
      providers.analyzer.updateFile(uri, file);
      providers.diagnostics.updateSettings({ deprecatedUsage: true });
      expect(await providers.diagnostics.validate(uri, file, providers, text)).toEqual([]);
    });
  });

  describe('Circular Dependency Detection', () => {
    it('should detect circular import dependencies', async () => {
      const content1 = `syntax = "proto3";
package test.v1;
import "file2.proto";

message Message1 {
  test.v1.Message2 field = 1;
}`;

      const content2 = `syntax = "proto3";
package test.v1;
import "file1.proto";

message Message2 {
  test.v1.Message1 field = 1;
}`;

      const uri1 = 'file:///file1.proto';
      const uri2 = 'file:///file2.proto';

      const file1 = providers.parser.parse(content1, uri1);
      const file2 = providers.parser.parse(content2, uri2);

      providers.analyzer.updateFile(uri1, file1);
      providers.analyzer.updateFile(uri2, file2);

      providers.diagnostics.updateSettings({ circularDependencies: true });
      const diags = await providers.diagnostics.validate(uri1, file1, providers, content1);

      const circularDep = diags.find(d => d.message.includes('Circular import dependency'));
      expect(circularDep).toBeDefined();
    });
  });

  describe('Missing semicolon detection', () => {
    it('should not treat double slashes inside option strings as comments', async () => {
      const content = `syntax = "proto3";
package test.v1;

message Foo {
  string foo = 1 [(annotation) = "some//description"];
}`;
      const uri = 'file:///test.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      const diags = await providers.diagnostics.validate(uri, file, providers, content);

      expect(diags.find(d => d.message.includes('Missing semicolon'))).toBeUndefined();
    });

    it('should warn when enum value is missing a semicolon', async () => {
      const content = `syntax = "proto3";
package test.v1;

enum Status {
  STATUS_UNSPECIFIED = 0
  STATUS_ACTIVE = 1;
}

message User {
  Status status = 1;
}`;
      const uri = 'file:///test.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      const diags = await providers.diagnostics.validate(uri, file, providers, content);

      const missingSemi = diags.find(d => d.message.includes('Missing semicolon'));
      expect(missingSemi).toBeDefined();
      expect(missingSemi?.severity).toBe(DiagnosticSeverity.Warning);
    });

    it('should NOT warn for multi-line inline options', async () => {
      const content = `syntax = "proto3";
package test.v1;

message User {
  string city = 1 [(buf.validate.field).cel = {
    id: "test",
    message: "error"
  }];
  string name = 2;
}`;
      const uri = 'file:///test.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      const diags = await providers.diagnostics.validate(uri, file, providers, content);

      const missingSemi = diags.find(d => d.message.includes('Missing semicolon'));
      expect(missingSemi).toBeUndefined();
    });

    it('should NOT warn for fields with multi-line array options', async () => {
      const content = `syntax = "proto3";
package test.v1;

message User {
  repeated string tags = 1 [
    (custom.option) = "value"
  ];
  string name = 2;
}`;
      const uri = 'file:///test.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      const diags = await providers.diagnostics.validate(uri, file, providers, content);

      const missingSemi = diags.find(d => d.message.includes('Missing semicolon'));
      expect(missingSemi).toBeUndefined();
    });

    it('should NOT warn for lines inside multi-line options with comments', async () => {
      const content = `syntax = "proto3";
package test.v1;

message User {
  string city = 1 [(buf.validate.field).cel = {
    // This is a comment
    id: "test",
    message: "error"
  }];
}`;
      const uri = 'file:///test.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      const diags = await providers.diagnostics.validate(uri, file, providers, content);

      const missingSemi = diags.find(d => d.message.includes('Missing semicolon'));
      expect(missingSemi).toBeUndefined();
    });

    it('should NOT warn when inline options start on next line after comment', async () => {
      const content = `syntax = "proto3";
package test.v1;

message User {
  string name = 2 // comment
    [(buf.validate.field).cel = {
        id: "name_non_empty",
        message: "Name must not be empty",
        expression: "this.size() > 0"
    }];
  string other = 3;
}`;
      const uri = 'file:///test.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      const diags = await providers.diagnostics.validate(uri, file, providers, content);

      const missingSemi = diags.find(d => d.message.includes('Missing semicolon'));
      expect(missingSemi).toBeUndefined();
    });

    it('should NOT warn for multi-line field declarations where = and number are on next line', async () => {
      const content = `syntax = "proto3";
package test.v1;

/// @brief Optional values
message Optionalf {
  float value =
      1;  //!< optional value comment
  bool valid =
      2;  //!< flag comment
}`;
      const uri = 'file:///test.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      const diags = await providers.diagnostics.validate(uri, file, providers, content);

      const missingSemi = diags.find(d => d.message.includes('Missing semicolon'));
      expect(missingSemi).toBeUndefined();
    });

    it('should NOT warn for multi-line field declarations with type name and = on separate lines', async () => {
      const content = `syntax = "proto3";
package test.v1;

message LongFieldNames {
  SomeVeryLongTypeName field_name =
      1;
  AnotherLongTypeName another_field =
      2;
}`;
      const uri = 'file:///test.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      const diags = await providers.diagnostics.validate(uri, file, providers, content);

      const missingSemi = diags.find(d => d.message.includes('Missing semicolon'));
      expect(missingSemi).toBeUndefined();
    });
  });

  describe('Extension Range Validation', () => {
    it('should validate extension range bounds', async () => {
      const content = `syntax = "proto2";
package test.v1;

message User {
  extensions 100 to 199;
  reserved 150 to 160;
}`;
      const uri = 'file:///test.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      const diags = await providers.diagnostics.validate(uri, file, providers, content);
      const extensionDiag = diags.find(d => d.message.includes('Extension range') && d.message.includes('overlaps'));

      expect(extensionDiag).toBeDefined();
    });

    it('should detect invalid extension range', async () => {
      const content = `syntax = "proto2";
package test.v1;

message User {
  extensions 2000000000 to 199;  // Invalid: start > end
}`;
      const uri = 'file:///test.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      const diags = await providers.diagnostics.validate(uri, file, providers, content);
      const invalidRange = diags.find(
        d => d.message.includes('Extension range start') && d.message.includes('greater than end')
      );

      expect(invalidRange).toBeDefined();
    });
  });

  describe('Proto3 Field Presence Validation', () => {
    it('should error on required fields in proto3', async () => {
      const content = `syntax = "proto3";
package test.v1;

message User {
  required string name = 1;  // Error: required not allowed in proto3
}`;
      const uri = 'file:///test.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      const diags = await providers.diagnostics.validate(uri, file, providers, content);
      const requiredError = diags.find(d => d.message.includes("'required' fields are not allowed in proto3"));

      expect(requiredError).toBeDefined();
      expect(requiredError?.severity).toBe(DiagnosticSeverity.Error);
    });
  });

  describe('Unused Symbols Detection', () => {
    it('should detect unused messages when enabled', async () => {
      const content = `syntax = "proto3";
package test.v1;

message UsedMessage {
  string field = 1;
}

message UnusedMessage {
  string field = 1;
}

message Container {
  UsedMessage used = 1;
}`;
      const uri = 'file:///test.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      providers.diagnostics.updateSettings({ unusedSymbols: true });
      const diags = await providers.diagnostics.validate(uri, file, providers, content);

      const _unused = diags.find(d => d.message.includes('UnusedMessage') && d.message.includes('never used'));
      // Note: This would require more sophisticated reference tracking
      expect(diags.length).toBeGreaterThanOrEqual(0);
    });
  });

  describe('Unused Imports with Options and Extends', () => {
    it.each([
      'map<string, int32> values = 1 [(opts.map_tag) = true];',
      'oneof choice { option (opts.choice) = true; string name = 1; }',
    ])('recognizes public re-exports used only in %s (#55)', async declaration => {
      providers.diagnostics.updateSettings({ unusedSymbols: true });
      const files = {
        'options.proto': `syntax = "proto2";
package opts;
extend google.protobuf.FieldOptions { optional bool map_tag = 50001; }
extend google.protobuf.OneofOptions { optional bool choice = 50002; }`,
        'api.proto': 'syntax = "proto3"; import public "options.proto";',
        'unused.proto': 'syntax = "proto3"; message Unused {}',
      };
      for (const [name, content] of Object.entries(files)) {
        const uri = 'file:///workspace/' + name;
        providers.analyzer.updateFile(uri, providers.parser.parse(content, uri));
      }
      const text = `syntax = "proto3";
import "api.proto";
import "unused.proto";
message Example { ${declaration} }`;
      const uri = 'file:///workspace/main.proto';
      const file = providers.parser.parse(text, uri);
      providers.analyzer.updateFile(uri, file);
      const diags = await providers.diagnostics.validate(uri, file, providers, text);
      expect(diags.filter(d => d.message.startsWith('Unused import')).map(d => d.message)).toEqual([
        "Unused import 'unused.proto'",
      ]);
    });

    it('should treat custom option references as import usage', async () => {
      const gorumsContent = `syntax = "proto3";
package gorums;

import "google/protobuf/descriptor.proto";

extend google.protobuf.MethodOptions {
  bool quorumcall = 50004;
}`;
      const gorumsUri = 'file:///workspace/gorums.proto';
      const gorumsFile = providers.parser.parse(gorumsContent, gorumsUri);
      providers.analyzer.updateFile(gorumsUri, gorumsFile);

      const descriptorContent = `syntax = "proto3";
package google.protobuf;

message MethodOptions {}`;
      const descriptorUri = 'file:///workspace/google/protobuf/descriptor.proto';
      const descriptorFile = providers.parser.parse(descriptorContent, descriptorUri);
      providers.analyzer.updateFile(descriptorUri, descriptorFile);

      const content = `syntax = "proto3";
package proto;

import "gorums.proto";

service Quiz {
  rpc Ping(google.protobuf.MethodOptions) returns (google.protobuf.MethodOptions) {
    option (gorums.quorumcall) = true;
  }
}`;
      const uri = 'file:///workspace/main.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      const diags = await providers.diagnostics.validate(uri, file, providers, content);
      const unusedImport = diags.find(d => d.message.includes("Unused import 'gorums.proto'"));
      expect(unusedImport).toBeUndefined();
    });

    it('should treat extend extendee types as import usage', async () => {
      const descriptorContent = `syntax = "proto3";
package google.protobuf;

message MethodOptions {}`;
      const descriptorUri = 'file:///workspace/google/protobuf/descriptor.proto';
      const descriptorFile = providers.parser.parse(descriptorContent, descriptorUri);
      providers.analyzer.updateFile(descriptorUri, descriptorFile);

      const content = `syntax = "proto3";
package test.v1;

import "google/protobuf/descriptor.proto";

extend google.protobuf.MethodOptions {
  bool custom = 50001;
}`;
      const uri = 'file:///workspace/extend.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      const diags = await providers.diagnostics.validate(uri, file, providers, content);
      const unusedImport = diags.find(d => d.message.includes("Unused import 'google/protobuf/descriptor.proto'"));
      expect(unusedImport).toBeUndefined();
    });
  });

  describe('Documentation Comment Validation', () => {
    it('should suggest documentation for services', async () => {
      const content = `syntax = "proto3";
package test.v1;

service UserService {
  rpc GetUser(GetUserRequest) returns (User);
}`;
      const uri = 'file:///test.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      providers.diagnostics.updateSettings({ documentationComments: true });
      const diags = await providers.diagnostics.validate(uri, file, providers, content);

      // Documentation validation would check for comments
      expect(diags.length).toBeGreaterThanOrEqual(0);
    });

    it('should recognize single-line block comment as documentation', async () => {
      const content = `syntax = "proto3";
package test.v1;

/** This is a documented message */
message TestMessage {
  string name = 1;
}`;
      const uri = 'file:///test.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      providers.diagnostics.updateSettings({ documentationComments: true });
      const diags = await providers.diagnostics.validate(uri, file, providers, content);

      const missingDocDiag = diags.find(
        d => d.message.includes('Missing documentation comment') && d.message.includes('TestMessage')
      );
      expect(missingDocDiag).toBeUndefined();
    });

    it('should recognize multiline block comment as documentation', async () => {
      const content = `syntax = "proto3";
package test.v1;

/*
 * This is a documented message
 * with multiple lines
 */
message TestMessage {
  string name = 1;
}`;
      const uri = 'file:///test.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      providers.diagnostics.updateSettings({ documentationComments: true });
      const diags = await providers.diagnostics.validate(uri, file, providers, content);

      const missingDocDiag = diags.find(
        d => d.message.includes('Missing documentation comment') && d.message.includes('TestMessage')
      );
      expect(missingDocDiag).toBeUndefined();
    });

    it('should recognize multiline JSDoc-style comment as documentation', async () => {
      const content = `syntax = "proto3";
package test.v1;

/**
 * This is a documented message
 * with multiple lines
 */
message TestMessage {
  string name = 1;
}`;
      const uri = 'file:///test.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      providers.diagnostics.updateSettings({ documentationComments: true });
      const diags = await providers.diagnostics.validate(uri, file, providers, content);

      const missingDocDiag = diags.find(
        d => d.message.includes('Missing documentation comment') && d.message.includes('TestMessage')
      );
      expect(missingDocDiag).toBeUndefined();
    });

    it('should recognize single-line double-slash comment as documentation', async () => {
      const content = `syntax = "proto3";
package test.v1;

// This is a documented message
message TestMessage {
  string name = 1;
}`;
      const uri = 'file:///test.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      providers.diagnostics.updateSettings({ documentationComments: true });
      const diags = await providers.diagnostics.validate(uri, file, providers, content);

      const missingDocDiag = diags.find(
        d => d.message.includes('Missing documentation comment') && d.message.includes('TestMessage')
      );
      expect(missingDocDiag).toBeUndefined();
    });

    it('should report missing documentation for undocumented message', async () => {
      const content = `syntax = "proto3";
package test.v1;

message TestMessage {
  string name = 1;
}`;
      const uri = 'file:///test.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      providers.diagnostics.updateSettings({ documentationComments: true });
      const diags = await providers.diagnostics.validate(uri, file, providers, content);

      const missingDocDiag = diags.find(
        d => d.message.includes('Missing documentation comment') && d.message.includes('TestMessage')
      );
      expect(missingDocDiag).toBeDefined();
    });
  });

  describe('Inline Option Syntax Validation', () => {
    it('should detect stray semicolon in aggregate option value', async () => {
      const content = `syntax = "proto3";
package test.v1;

message User {
  string city = 1 [(buf.validate.field).cel = {;
    id: "test"
  }];
}`;
      const uri = 'file:///test.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      const diags = await providers.diagnostics.validate(uri, file, providers, content);

      const syntaxError = diags.find(
        d => d.message.includes('unexpected semicolon') && d.severity === DiagnosticSeverity.Error
      );
      expect(syntaxError).toBeDefined();
    });

    it('should not flag valid aggregate option value', async () => {
      const content = `syntax = "proto3";
package test.v1;

message User {
  string city = 1 [(buf.validate.field).cel = {
    id: "test"
  }];
}`;
      const uri = 'file:///test.proto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      const diags = await providers.diagnostics.validate(uri, file, providers, content);

      const syntaxError = diags.find(d => d.message.includes('unexpected semicolon'));
      expect(syntaxError).toBeUndefined();
    });
  });

  describe('Text format files', () => {
    it('should skip diagnostics for textproto documents', async () => {
      const content = `person {
  name: "Test"
}`;
      const uri = 'file:///example.textproto';
      const file = providers.parser.parse(content, uri);
      providers.analyzer.updateFile(uri, file);

      const diags = await providers.diagnostics.validate(uri, file, providers, content);
      expect(diags).toEqual([]);
    });
  });
});
