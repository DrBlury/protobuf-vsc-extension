# Tree-sitter Parser

The extension uses [Tree-sitter](https://tree-sitter.github.io/tree-sitter/) to parse Protocol Buffer files. The grammar compiles to WebAssembly and ships with the extension.

## Overview

Tree-sitter is used for **LSP features** (go-to-definition, completions, diagnostics, etc.) while **TextMate grammars** remain unchanged for syntax highlighting.

```
┌─────────────────────────────────────┐
│         VS Code Extension           │
├─────────────────────────────────────┤
│  Syntax Highlighting                │
│  ├─ proto.tmLanguage.json           │ ← TextMate (unchanged)
│  └─ textproto.tmLanguage.json       │ ← TextMate (unchanged)
├─────────────────────────────────────┤
│  LSP Features                       │
│  └─ Tree-sitter Parser (WASM)       │ ← Default parser
└─────────────────────────────────────┘
```

## Configuration

Tree-sitter is enabled by default. To use the legacy built-in parser instead:

```json
{
  "protobuf.parser": "legacy"
}
```

The parser can be changed dynamically without restarting VS Code.

## Parsing behavior

The [parser factory](../src/server/core/parserFactory.ts) uses Tree-sitter when available and can fall back to the legacy parser if initialization or parsing fails. The [Tree-sitter adapter](../src/server/core/treeSitterParser.ts) parses the document text and collects syntax errors from the tree. The extension can supply navigation while you are still editing a declaration. Check compilation before shipping the result.

## Supported Syntax

The Tree-sitter grammar supports:

- proto2, proto3, and editions syntax
- Messages, enums, services, and extensions
- All field types (scalar, message, map, oneof, group)
- Options (file, message, field, enum, service, method)
- Reserved statements and extensions ranges
- Comments (single-line and block)

## Development

### Grammar Location

The Tree-sitter grammar is located at `tree-sitter-proto/grammar.js`.

### Building the WASM

```bash
# From the repository root, after npm ci
npm run build:tree-sitter
```

The build uses Emscripten (`emcc`) or a running Docker engine. It creates `tree-sitter-proto/tree-sitter-proto.wasm` and copies it into `out/tree-sitter/`. Run `npm run build` to include it in `dist/` with the extension and language server. Set `REQUIRE_TREE_SITTER=1` for tests so a missing parser fails the run.

### Testing

Run the parser comparison to verify Tree-sitter matches the built-in parser:

```bash
npx ts-node scripts/compare-parsers.ts
```

For CI mode (requires 100% match rate):

```bash
npx ts-node scripts/compare-parsers.ts --ci
```

### Files

| File                                       | Description            |
| ------------------------------------------ | ---------------------- |
| `tree-sitter-proto/grammar.js`             | Grammar definition     |
| `tree-sitter-proto/src/parser.c`           | Generated C parser     |
| `tree-sitter-proto/tree-sitter-proto.wasm` | Compiled WASM          |
| `src/server/core/treeSitterParser.ts`      | AST adapter            |
| `src/server/core/parserFactory.ts`         | Parser switcher        |
| `scripts/compare-parsers.ts`               | Parser comparison tool |
