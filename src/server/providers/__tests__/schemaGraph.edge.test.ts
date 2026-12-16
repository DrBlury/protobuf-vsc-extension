/**
 * Edge case tests for schema graph provider
 */

import { SchemaGraphProvider } from '../schemaGraph';
import { SemanticAnalyzer } from '../../core/analyzer';
import { ProtoParser } from '../../core/parser';

describe('SchemaGraphProvider Edge Cases', () => {
  let provider: SchemaGraphProvider;
  let analyzer: SemanticAnalyzer;
  let parser: ProtoParser;

  beforeEach(() => {
    parser = new ProtoParser();
    analyzer = new SemanticAnalyzer();
    provider = new SchemaGraphProvider(analyzer);
  });

  describe('buildGraph', () => {
    it('resolves streaming methods against imported and nested types with declaration ranges', () => {
      const uri = 'file:///shipping.proto',
        imported = 'file:///common.proto';
      const text = `syntax = "proto3";
package shipping.v1;
import "common.proto";
service Shipping {
  rpc Track(stream Envelope.In) returns (stream .events.v1.Event);
}
message Envelope {
  message In { string id = 1; }
}`;
      analyzer.updateFile(imported, parser.parse('syntax = "proto3"; package events.v1; message Event {}', imported));
      analyzer.updateFile(uri, parser.parse(text, uri));

      const graph = provider.buildGraph({ uri, scope: 'file' });
      const service = graph.nodes.find(n => n.kind === 'service');
      expect(service).toMatchObject({
        id: 'shipping.v1.Shipping',
        uri,
        nameRange: { start: { line: 3, character: 8 }, end: { line: 3, character: 16 } },
        fields: [
          {
            kind: 'rpc',
            name: 'Track',
            requestStreaming: true,
            responseStreaming: true,
            nameRange: { start: { line: 4, character: 6 }, end: { line: 4, character: 11 } },
          },
        ],
      });
      expect(graph.edges.filter(edge => edge.from === service?.id)).toEqual([
        {
          from: 'shipping.v1.Shipping',
          to: 'shipping.v1.Envelope.In',
          kind: 'rpcRequest',
          label: 'Track',
          streaming: true,
        },
        { from: 'shipping.v1.Shipping', to: 'events.v1.Event', kind: 'rpcResponse', label: 'Track', streaming: true },
      ]);
      expect(graph.nodes.find(n => n.id === 'events.v1.Event')?.uri).toBe(imported);
    });

    it('separates lexical lookup from package membership and preserves source order for maps and oneofs', () => {
      const uri = 'file:///local.proto';
      const text = `syntax = "proto3";
package demo;
message Address {}
message Customer {
  message Address {}
  map<string, Address> locations = 2;
  oneof contact { Address home = 3; }
  .demo.Address billing = 1;
  Address delivery = 4;
}`;
      analyzer.updateFile(uri, parser.parse(text, uri));
      const graph = provider.buildGraph({ uri, scope: 'file' });
      expect(graph.nodes.map(n => n.package)).toEqual(['demo', 'demo', 'demo']);
      const customer = graph.nodes.find(n => n.id === 'demo.Customer');
      expect(customer?.fields?.map(f => [f.name, f.number, f.nameRange?.start.line])).toEqual([
        ['locations', 2, 5],
        ['contact.home', 3, 6],
        ['billing', 1, 7],
        ['delivery', 4, 8],
      ]);
      expect(graph.edges.filter(edge => edge.kind !== 'nested').map(e => [e.label, e.to])).toEqual(
        expect.arrayContaining([
          ['delivery', 'demo.Customer.Address'],
          ['billing', 'demo.Address'],
          ['locations', 'demo.Customer.Address'],
          ['contact.home', 'demo.Customer.Address'],
        ])
      );
    });

    it('keeps links local when separate roots define the same fully qualified names', () => {
      const text = 'syntax = "proto3"; package demo; message Box { Item item=1; } message Item {}';
      for (const path of ['one', 'two']) {
        const uri = `file:///${path}/store.proto`;
        analyzer.updateFile(uri, parser.parse(text, uri));
      }
      const graph = provider.buildGraph({ scope: 'workspace' });
      const byId = new Map(graph.nodes.map(n => [n.id, n]));
      expect(byId.size).toBe(4);
      expect(graph.edges).toHaveLength(2);
      for (const edge of graph.edges) {
        expect(byId.get(edge.from)?.uri).toBe(byId.get(edge.to)?.uri);
        expect(byId.get(edge.to)?.fullName).toBe('demo.Item');
      }
    });

    it('leaves unavailable references unlinked and visits cyclic imports once', () => {
      for (const [a, b] of [
        ['A', 'B'],
        ['B', 'A'],
      ]) {
        const uri = `file:///${a}.proto`;
        const text = `syntax = "proto3"; import "${b}.proto"; message ${a} { ${b} ref=1; Absent unavailable=2; }`;
        analyzer.updateFile(uri, parser.parse(text, uri));
      }
      const graph = provider.buildGraph({ uri: 'file:///A.proto', scope: 'file' });
      expect(graph.nodes.map(n => n.id)).toEqual(['A', 'B']);
      expect(graph.edges.map(e => [e.from, e.to])).toEqual([
        ['A', 'B'],
        ['B', 'A'],
      ]);
    });

    it('should build graph for single file', () => {
      const text = `syntax = "proto3";
message User {
  string name = 1;
}`;
      const uri = 'file:///user.proto';
      const protoFile = parser.parse(text, uri);
      analyzer.updateFile(uri, protoFile);

      const graph = provider.buildGraph({ uri, scope: 'file' });

      expect(graph.nodes.length).toBeGreaterThan(0);
      expect(graph.edges.length).toBeGreaterThanOrEqual(0);
    });

    it('should build graph with imports', () => {
      const text1 = `syntax = "proto3";
message User {}`;
      const text2 = `syntax = "proto3";
import "user.proto";
message Test {
  User user = 1;
}`;
      const uri1 = 'file:///user.proto';
      const uri2 = 'file:///test.proto';
      const file1 = parser.parse(text1, uri1);
      const file2 = parser.parse(text2, uri2);
      analyzer.updateFile(uri1, file1);
      analyzer.updateFile(uri2, file2);

      const graph = provider.buildGraph({ uri: uri2, scope: 'file' });

      expect(graph.nodes.length).toBeGreaterThan(0);
    });

    it('should handle nested messages', () => {
      const text = `syntax = "proto3";
message Outer {
  message Inner {
    string name = 1;
  }
  Inner inner = 1;
}`;
      const uri = 'file:///test.proto';
      const protoFile = parser.parse(text, uri);
      analyzer.updateFile(uri, protoFile);

      const graph = provider.buildGraph({ uri, scope: 'file' });

      expect(graph.nodes.length).toBeGreaterThan(0);
    });

    it('should handle circular dependencies', () => {
      const text1 = `syntax = "proto3";
message A {
  B b = 1;
}`;
      const text2 = `syntax = "proto3";
message B {
  A a = 1;
}`;
      const uri1 = 'file:///a.proto';
      const uri2 = 'file:///b.proto';
      const file1 = parser.parse(text1, uri1);
      const file2 = parser.parse(text2, uri2);
      analyzer.updateFile(uri1, file1);
      analyzer.updateFile(uri2, file2);

      const graph = provider.buildGraph({ uri: uri1, scope: 'file' });

      expect(graph.nodes.length).toBeGreaterThan(0);
    });
  });
});
