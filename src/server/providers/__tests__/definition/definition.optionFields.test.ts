/**
 * Regression tests for option map field go-to-definition
 */

import type { Location } from 'vscode-languageserver/node';
import { DefinitionProvider } from '../../definition';
import { SemanticAnalyzer } from '../../../core/analyzer';
import { ProtoParser } from '../../../core/parser';

describe('DefinitionProvider Option Field Navigation', () => {
  let provider: DefinitionProvider;
  let analyzer: SemanticAnalyzer;
  let parser: ProtoParser;

  beforeEach(() => {
    parser = new ProtoParser();
    analyzer = new SemanticAnalyzer();
    provider = new DefinitionProvider(analyzer);
  });

  function loadWorkspaceFiles(): string {
    const descriptorProto = `syntax = "proto3";
package google.protobuf;

message MethodOptions {}
`;

    const httpProto = `syntax = "proto3";
package google.api;

message HttpRule {
  oneof pattern {
    string get = 2;
    string post = 4;
  }
  string body = 7;
  Custom custom = 8;
  map<string, string> metadata = 9;
}
message Custom { string body = 1; }
`;

    const googleAnnotationsProto = `syntax = "proto3";
package google.api;

import "google/protobuf/descriptor.proto";
import "google/api/http.proto";

extend google.protobuf.MethodOptions {
  HttpRule http = 72295728;
}
`;

    const openapiProto = `syntax = "proto3";
package openapi.v3;

message PathItem {
  string post = 8;
}

message Link {
  string request_body = 1;
}
`;

    const openapiAnnotationsProto = `syntax = "proto3";
package openapi.v3;

import "openapi/v3/openapi.proto";
`;

    const demoProto = `syntax = "proto3";
package api.demo;

import "google/api/annotations.proto";
import "openapi/v3/annotations.proto";

service DemoService {
  rpc CreateDemo(CreateDemoRequest) returns (Demo) {
    option (google.api.http) = {
      post: "/v1/demos"
      body: "demo"
    };
  }
}

message Demo {}
message CreateDemoRequest {}
`;

    // Intentionally add OpenAPI files first so naive name matching picks the wrong symbol.
    analyzer.updateFile(
      'file:///third_party/openapi/v3/openapi.proto',
      parser.parse(openapiProto, 'file:///third_party/openapi/v3/openapi.proto')
    );
    analyzer.updateFile(
      'file:///third_party/openapi/v3/annotations.proto',
      parser.parse(openapiAnnotationsProto, 'file:///third_party/openapi/v3/annotations.proto')
    );
    analyzer.updateFile(
      'file:///third_party/google/protobuf/descriptor.proto',
      parser.parse(descriptorProto, 'file:///third_party/google/protobuf/descriptor.proto')
    );
    analyzer.updateFile(
      'file:///third_party/google/api/http.proto',
      parser.parse(httpProto, 'file:///third_party/google/api/http.proto')
    );
    analyzer.updateFile(
      'file:///third_party/google/api/annotations.proto',
      parser.parse(googleAnnotationsProto, 'file:///third_party/google/api/annotations.proto')
    );
    analyzer.updateFile('file:///api/demo.proto', parser.parse(demoProto, 'file:///api/demo.proto'));

    return demoProto;
  }

  it('follows nested fields in multiline option declarations and ignores braces in comments (#98)', () => {
    const text = loadWorkspaceFiles().replace(
      'option (google.api.http) = {',
      `option(google.api.http) =
    { /* } */
      custom {
        body: "nested"
      }`
    );
    const uri = 'file:///api/demo.proto';
    analyzer.updateFile(uri, parser.parse(text, uri));
    const line = text.split('\n').findIndex(value => value.includes('"nested"'));
    const definition = provider.getDefinition(uri, { line, character: 9 }, text.split('\n')[line], text);
    expect(definition).toMatchObject({
      uri: 'file:///third_party/google/api/http.proto',
      range: { start: { line: 12 } },
    });
  });

  it('navigates from an aggregate option map key to the map declaration', () => {
    const text = loadWorkspaceFiles().replace('body: "demo"', 'metadata { key: "team" value: "demo" }');
    const uri = 'file:///api/demo.proto';
    analyzer.updateFile(uri, parser.parse(text, uri));
    const lines = text.split('\n');
    const line = lines.findIndex(value => value.includes('metadata'));
    const position = { line, character: lines[line]!.indexOf('metadata') };
    expect(provider.getDefinition(uri, position, lines[line]!, text)).toMatchObject({
      uri: 'file:///third_party/google/api/http.proto',
      range: { start: { line: 10, character: 22 }, end: { line: 10, character: 30 } },
    });
  });

  it('should resolve post to google.api.HttpRule.post (issue #98)', () => {
    const demoProto = loadWorkspaceFiles();
    const lineText = '      post: "/v1/demos"';
    const position = { line: 9, character: 8 };

    const definition = provider.getDefinition('file:///api/demo.proto', position, lineText, demoProto) as Location;

    expect(definition).toBeDefined();
    expect(definition.uri).toBe('file:///third_party/google/api/http.proto');
    expect(definition.range.start.line).toBe(6);
  });

  it('should resolve body to google.api.HttpRule.body (issue #98)', () => {
    const demoProto = loadWorkspaceFiles();
    const lineText = '      body: "demo"';
    const position = { line: 10, character: 8 };

    const definition = provider.getDefinition('file:///api/demo.proto', position, lineText, demoProto) as Location;

    expect(definition).toBeDefined();
    expect(definition.uri).toBe('file:///third_party/google/api/http.proto');
    expect(definition.range.start.line).toBe(8);
  });

  it('should not fall through to unrelated fields when option extension is unresolved (issue #98)', () => {
    const openapiProto = `syntax = "proto3";
package openapi.v3;

message PathItem {
  string post = 8;
}
`;

    const openapiAnnotationsProto = `syntax = "proto3";
package openapi.v3;

import "openapi/v3/openapi.proto";
`;

    const demoProto = `syntax = "proto3";
package api.demo;

import "google/api/annotations.proto";
import "openapi/v3/annotations.proto";

service DemoService {
  rpc CreateDemo(CreateDemoRequest) returns (Demo) {
    option (google.api.http) = {
      post : "/v1/demos"
    };
  }
}

message Demo {}
message CreateDemoRequest {}
`;

    analyzer.updateFile(
      'file:///third_party/openapi/v3/openapi.proto',
      parser.parse(openapiProto, 'file:///third_party/openapi/v3/openapi.proto')
    );
    analyzer.updateFile(
      'file:///third_party/openapi/v3/annotations.proto',
      parser.parse(openapiAnnotationsProto, 'file:///third_party/openapi/v3/annotations.proto')
    );
    analyzer.updateFile('file:///api/demo.proto', parser.parse(demoProto, 'file:///api/demo.proto'));

    const definition = provider.getDefinition(
      'file:///api/demo.proto',
      { line: 9, character: 8 },
      '      post : "/v1/demos"',
      demoProto
    );

    expect(definition).toBeNull();
  });
});
