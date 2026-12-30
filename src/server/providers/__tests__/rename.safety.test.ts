import * as fs from 'fs';
import * as path from 'path';
import { Language } from 'web-tree-sitter';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { ProtoParser } from '../../core/parser';
import { SemanticAnalyzer } from '../../core/analyzer';
import { RenameProvider } from '../rename';
import { DefinitionProvider } from '../definition';
import { ReferencesProvider } from '../references';
import { HoverProvider } from '../hover';

import type { IProtoParser } from '../../core/parserFactory';
import { TreeSitterProtoParser, initTreeSitterParser } from '../../core/treeSitterParser';

jest.unmock('web-tree-sitter');

const wasmPath = path.resolve(__dirname, '../../../../tree-sitter-proto/tree-sitter-proto.wasm');
let parser: IProtoParser = new ProtoParser();
const parserModes = fs.existsSync(wasmPath) ? ['legacy', 'tree-sitter'] : ['legacy'];

const uri = 'file:///rename.proto';

function setup(text: string) {
  const analyzer = new SemanticAnalyzer();
  analyzer.updateFile(uri, parser.parse(text, uri));
  const provider = new RenameProvider(analyzer);
  const document = TextDocument.create(uri, 'proto', 1, text);
  const at = (needle: string, within = 0) => document.positionAt(text.indexOf(needle) + within);
  const rename = (needle: string, newName: string, within = 0) => {
    const position = at(needle, within);
    const edits = provider.rename(uri, position, text.split('\n')[position.line]!, newName);
    return TextDocument.applyEdits(document, edits.changes.get(uri) || []);
  };
  return { analyzer, provider, document, at, rename };
}

describe.each(parserModes)('rename preserves unrelated source (%s)', mode => {
  beforeAll(async () => {
    if (mode === 'tree-sitter') {
      // Supplying actual WASM bytes avoids the module's dynamic fs import,
      // which otherwise requires experimental VM modules inside Jest.
      const loadLanguage = Language.load.bind(Language);
      const load = jest
        .spyOn(Language, 'load')
        .mockImplementationOnce(input => loadLanguage(typeof input === 'string' ? fs.readFileSync(input) : input));
      try {
        await initTreeSitterParser(wasmPath);
      } finally {
        load.mockRestore();
      }
      parser = new TreeSitterProtoParser();
    } else {
      parser = new ProtoParser();
    }
  });
  it('renames only the selected field when other messages use the same field name', () => {
    const text = `syntax = "proto3";
message First { string name = 1; }
message Second { string name = 1; }
message Third {
  message Nested { string name = 1; }
}`;
    const { rename } = setup(text);
    expect(rename('Second { string name', 'display_name', 'Second { string '.length)).toBe(
      text.replace('Second { string name', 'Second { string display_name')
    );
  });

  it('renames a field instead of an identically named message type', () => {
    const text = `syntax = "proto3";
message Value {}
message Holder { Value Value = 1; }`;
    const { rename } = setup(text);
    expect(rename('Value =', 'value')).toBe(text.replace('Value =', 'value ='));
  });

  it('prepares and renames a map name without changing another map', () => {
    const text = `syntax = "proto3";
message First { map<string, string> labels = 1; }
message Second { map<string, string> labels = 1; }`;
    const { rename, provider, at } = setup(text);
    const position = at('labels');
    expect(provider.prepareRename(uri, position, text.split('\n')[position.line]!)).toMatchObject({
      placeholder: 'labels',
    });
    expect(rename('labels', 'tags')).toBe(text.replace('labels', 'tags'));
  });

  it('preserves a message body and package prefixes when renaming from an absolute reference', () => {
    const text = `syntax = "proto3";
package example;
message Value { string name = 1; }
message Holder {
  .example.Value first = 1;
  example.Value second = 2;
  Value third = 3;
}`;
    const { rename } = setup(text);
    expect(rename('.example.Value', 'Result', '.example.'.length)).toBe(text.replace(/\bValue\b/g, 'Result'));
  });

  it('renames a relative nested type in fields, maps, oneofs, and RPC signatures', () => {
    const text = `syntax = "proto3";
package example;
message Outer { message Inner {} }
message Holder {
  Outer.Inner value = 1;
  map<string, Outer.Inner> values = 2;
  oneof choice { Outer.Inner selected = 3; }
}
service API { rpc Get(Outer.Inner) returns (.example.Outer.Inner); }`;
    const { rename } = setup(text);
    expect(rename('Inner {}', 'Nested')).toBe(text.replace(/\bInner\b/g, 'Nested'));
  });

  it('updates enclosing type identifiers without changing implicit nested references', () => {
    const text = `syntax = "proto3";
package example;
message Outer {
  message Inner {}
  Inner local = 1;
}
message Holder {
  Outer.Inner value = 1;
  .example.Outer.Inner absolute = 2;
}`;
    const { rename } = setup(text);
    expect(rename('Outer.Inner value', 'Container')).toBe(text.replace(/\bOuter\b/g, 'Container'));
  });

  it('preserves spaces and comments between qualified identifiers during rename', () => {
    const text = `syntax = "proto3";
package demo;
message Outer {
  message Inner {}
  Inner local = 1;
}
message Holder {
  Outer /* keep */ . Inner value = 1;
  map<string, .demo.Outer .
    Inner> entries = 2;
  oneof choice { Outer.  Inner other = 3; }
}
service API { rpc Get(Outer . Inner) returns (.demo.Outer /* keep */ .Inner); }`;
    const { rename } = setup(text);
    expect(rename('Outer {', 'Container')).toBe(text.replace(/\bOuter\b/g, 'Container'));
    expect(rename('Inner {}', 'Item')).toBe(text.replace(/\bInner\b/g, 'Item'));
    expect(rename('Inner> entries', 'Item')).toBe(text.replace(/\bInner\b/g, 'Item'));
    expect(rename('keep', 'Item')).toBe(text);
  });

  it('uses the full parsed type for navigation from a split qualified reference', () => {
    const text = `syntax = "proto3";
package demo;
message Outer { message Inner {} }
message Inner {}
message Holder {
  Outer.
    Inner value = 1;
}`;
    const { analyzer, at } = setup(text);
    const position = at('Inner value');
    const line = text.split('\n')[position.line]!;
    const target = analyzer.getSymbol('demo.Outer.Inner')!.location;
    expect(new DefinitionProvider(analyzer).getDefinition(uri, position, line)).toEqual(target);
    expect(new ReferencesProvider(analyzer).findReferences(uri, position, line, true)[0]).toEqual(target);
    expect(new HoverProvider(analyzer).getHover(uri, position, line)?.contents).toMatchObject({
      value: expect.stringContaining('demo.Outer.Inner'),
    });
  });

  it('renames types inside extension groups and preserves qualified package spelling', () => {
    const text = `syntax = "proto2";
package demo /* version */ . v1;
message Base { extensions 10 to max; }
extend .demo.v1 . Base {
  optional group Details = 10 {
    message Item {}
    optional Item local = 1;
  }
}
message Consumer { optional Details.Item item = 1; }`;
    const { analyzer, rename } = setup(text);
    expect(analyzer.getSymbol('demo.v1.Details.Item')?.name).toBe('Item');
    expect(rename('Item {}', 'Entry')).toBe(text.replace(/\bItem\b/g, 'Entry'));
    expect(rename('Details =', 'Metadata')).toBe(text.replace(/\bDetails\b/g, 'Metadata'));
    expect(rename('Base {', 'Host')).toBe(text.replace(/\bBase\b/g, 'Host'));
  });

  it.each(['// Value name', 'option java_package = "Value name";'])(
    'does not offer a rename from unrelated text: %s',
    unrelated => {
      const text = `syntax = "proto3";\n${unrelated}\nmessage Value { string name = 1; }`;
      const { provider, rename, at } = setup(text);
      for (const word of ['Value', 'name']) {
        const position = at(word);
        expect(provider.prepareRename(uri, position, text.split('\n')[position.line]!)).toBeNull();
        expect(rename(word, 'Renamed')).toBe(text);
      }
    }
  );

  it('renames only the selected RPC among identically named methods', () => {
    const text = `syntax = "proto3";
message Request {}
service First { rpc Get(Request) returns (Request); }
service Second { rpc Get(Request) returns (Request); }`;
    const { rename } = setup(text);
    expect(rename('Get(Request)', 'Fetch')).toBe(text.replace('Get(Request)', 'Fetch(Request)'));
  });
  it('updates only resolved enum defaults, including those in groups and extensions', () => {
    const text = `syntax = "proto2";
message Host { extensions 10 to max; }
enum Level { LOW = 0; HIGH = 1; }
extend Host { optional Level threshold = 10 [default=HIGH]; }
message Holder {
  optional Level level = 1 [default = /* HIGH */ HIGH];
  optional string text = 2 [default = "HIGH"];
  optional group Limits = 3 { optional Level max = 4 [default=HIGH]; }
  message Local { enum Level { HIGH = 1; } optional Level val=1 [default=HIGH]; }
}`;
    const { rename } = setup(text);
    const expected = text
      .replace('HIGH = 1;', 'TOP = 1;')
      .replace('/* HIGH */ HIGH', '/* HIGH */ TOP')
      .replace('threshold = 10 [default=HIGH]', 'threshold = 10 [default=TOP]')
      .replace('max = 4 [default=HIGH]', 'max = 4 [default=TOP]');
    expect(rename('HIGH = 1', 'TOP')).toBe(expected);
    expect(rename('HIGH];', 'TOP')).toBe(expected);
    expect(rename('HIGH */', 'TOP')).toBe(text);
  });

  it('navigates and renames a default through a public import, then drops it when the import changes', () => {
    const text = 'syntax="proto2"; import "bridge.proto"; message M { optional p.State status=1 [default=OK]; }';
    const { analyzer, at, provider } = setup(text);
    const dependency = 'file:///states.proto';
    const bridge = 'file:///bridge.proto';
    analyzer.updateFile(dependency, parser.parse('syntax="proto2";package p;enum State {OK=0;}', dependency));
    const setBridge = (modifier: string) =>
      analyzer.updateFile(bridge, parser.parse('syntax="proto2";import ' + modifier + ' "states.proto";', bridge));
    setBridge('public');
    const target = analyzer.getSymbol('p.State.OK')!.location;
    const pos = at('OK');
    const refs = new ReferencesProvider(analyzer);
    const def = new DefinitionProvider(analyzer);
    expect(def.getDefinition(uri, pos, text)).toEqual(target);
    expect(refs.findReferences(uri, pos, text, true)).toEqual([
      target,
      { uri, range: { start: pos, end: at('OK', 2) } },
    ]);
    expect(new HoverProvider(analyzer).getHover(uri, pos, text)?.contents).toMatchObject({
      value: expect.stringContaining('p.State.OK'),
    });
    expect([...provider.rename(uri, pos, text, 'READY').changes.keys()].sort()).toEqual([uri, dependency].sort());
    setBridge('');
    expect(refs.findReferences(uri, pos, text, true)).toEqual([]);
    expect(provider.prepareRename(uri, pos, text)).toBeNull();
  });

  it('renames custom options and their containers without touching strings or similarly named fields', () => {
    const text = `syntax="proto2";
package audit;
import "google/protobuf/descriptor.proto";
message Tags { extend google.protobuf.FieldOptions { repeated string tag=51002; } }
message Data {
  optional string tag = 1 [(Tags.tag)="tag", (Tags.tag)="tag",
    (.audit.Tags /* tag */ . tag)="Tags.tag"];
}`;
    const { rename, at, analyzer } = setup(text);
    const expected = text
      .replace('string tag=51002', 'string label=51002')
      .replace(/\(Tags\.tag\)/g, '(Tags.label)')
      .replace('. tag)=', '. label)=');
    expect(rename('tag=51002', 'label')).toBe(expected);
    expect(rename('tag)=', 'label')).toBe(expected);
    expect(rename('Tags {', 'Metadata')).toBe(text.replace(/Tags(?!\.tag")/g, 'Metadata'));
    const line = text.split('\n')[5]!;
    expect(new ReferencesProvider(analyzer).findReferences(uri, at('tag)='), line, false)).toHaveLength(3);
  });

  it('renames nested aggregate keys, suffixes and enum option values only within their resolved type', () => {
    const text = `syntax="proto2";
package audit;
import "google/protobuf/descriptor.proto";
enum Tier { LOW = 0; HIGH = 1; }
message Rule { optional Tier tier = 1; optional string info = 2; }
message Config { optional Rule rule = 1; }
extend google.protobuf.MessageOptions { optional Config cfg = 51003; }
message A { option (cfg) = { rule: { tier: HIGH info: "tier: HIGH" } }; }
message B { option (cfg).rule.tier = HIGH; }
message Other { optional string tier = 1; }`;
    const { rename, at, analyzer } = setup(text);
    const key = text.replace('Tier tier', 'Tier level').replace('{ tier:', '{ level:').replace('.tier =', '.level =');
    expect(rename('tier = 1', 'level')).toBe(key);
    expect(rename('tier: HIGH', 'level')).toBe(key);
    expect(rename('HIGH = 1', 'TOP')).toBe(
      text.replace('HIGH = 1', 'TOP = 1').replace('HIGH info', 'TOP info').replace('= HIGH;', '= TOP;')
    );
    const pos = at('tier = HIGH');
    expect(new DefinitionProvider(analyzer).getDefinition(uri, pos, text.split('\n')[pos.line]!)).toEqual(
      analyzer.getSymbol('audit.Rule.tier')!.location
    );
  });

  it('distinguishes an enclosing type from the leaf for navigation, hover and reference counts', () => {
    const text =
      'syntax="proto3"; package p; message Outer { message Inner {} Inner local=1; } message M { p.Outer.Inner item=1; Outer /* keep */ . Inner other=2; }';
    const { analyzer, at, document } = setup(text);
    const position = at('Outer.Inner');
    expect(new DefinitionProvider(analyzer).getDefinition(uri, position, text)).toEqual(
      analyzer.getSymbol('p.Outer')!.location
    );
    expect(new HoverProvider(analyzer).getHover(uri, position, text)?.contents).toMatchObject({
      value: expect.stringContaining('**message** `Outer`'),
    });
    const refs = new ReferencesProvider(analyzer).findReferences(uri, position, text, false);
    expect(refs.map(ref => document.getText(ref.range))).toEqual(['Outer', 'Outer']);
    expect(analyzer.findReferences('Inner', 'p.Outer.Inner', uri)).toHaveLength(3);
  });

  it('allows keyword and scalar spellings in field declarations and rejects conflicting renames', () => {
    const text = 'syntax="proto3"; message M { string string=1; int32 message=2; oneof data { bool flag=3; } }';
    const { rename } = setup(text);
    expect(rename('string=1', 'label')).toBe(text.replace('string=1', 'label=1'));
    expect(rename('message=2', 'count')).toBe(text.replace('message=2', 'count=2'));
    expect(rename('flag=3', 'string')).toBe(text);
    expect(rename('string string', 'label')).toBe(text);
  });

  it('prevents a new name from silently redirecting a type reference', () => {
    const text = 'syntax="proto3"; message Item {} message Box { message Other {} Item item=1; }';
    const { rename } = setup(text);
    expect(rename('Item {}', 'Other')).toBe(text);
    expect(rename('Item {}', 'Box')).toBe(text);
    expect(rename('Item {}', 'string')).toBe(text);
    expect(rename('Other {}', 'Item')).toBe(text);
  });
  it('does not navigate from comments, option strings, or unknown keys to similarly named types', () => {
    const text = 'syntax="proto2"; message Value {} message M { option (missing) = { Value: "Value" }; } // Value';
    const { analyzer, at } = setup(text);
    const provider = new DefinitionProvider(analyzer);
    const hover = new HoverProvider(analyzer);
    for (const pos of [at('Value:'), at('"Value"', 1), at('// Value', 3)]) {
      expect(hover.getHover(uri, pos, text)).toBeNull();
      expect(provider.getDefinition(uri, pos, text, text)).toBeNull();
    }
  });
  it('prevents collisions with enum values in the enclosing namespace, reserved names and imported types', () => {
    const text =
      'syntax="proto2"; package p; import "other.proto"; enum A { reserved "PAST"; OK=0; } enum B { TAKEN=0; } message Local { reserved "old"; optional string name=1; }';
    const { analyzer, rename } = setup(text);
    const imported = 'file:///other.proto';
    analyzer.updateFile(imported, parser.parse('syntax="proto2";package p;message Shared {}', imported));
    expect(rename('OK=', 'TAKEN')).toBe(text);
    expect(rename('OK=', 'PAST')).toBe(text);
    expect(rename('name=', 'old')).toBe(text);
    expect(rename('Local {', 'Shared')).toBe(text);
    expect(rename('Local {', 'TAKEN')).toBe(text);
  });
  it('distinguishes declaration hovers from same-named types and built-in words', () => {
    const text = 'syntax="proto3"; message Value {} message M { Value Value=1; string message=2; string string=3; }';
    const { analyzer, at } = setup(text);
    const hover = new HoverProvider(analyzer);
    for (const word of ['Value', 'message', 'string']) {
      expect(hover.getHover(uri, at(word + '='), text)?.contents).toMatchObject({
        value: expect.stringContaining('**field** `' + word + '`'),
      });
    }
    expect(hover.getHover(uri, at('Value Value'), text)?.contents).toMatchObject({
      value: expect.stringContaining('**message** `Value`'),
    });
  });
});
