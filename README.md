# ![Protobuf VSC — Protocol Buffers for VS Code](assets/banner.jpg)

<div align="center">

Jump to definitions, find references, and catch schema changes that could break clients.

[**Install for VS Code**](https://marketplace.visualstudio.com/items?itemName=DrBlury.protobuf-vsc) &nbsp;·&nbsp; [Open VSX](https://open-vsx.org/extension/DrBlury/protobuf-vsc) &nbsp;·&nbsp; [Docs](./docs/README.md)

</div>

## Quick Start

1. In VS Code, open **Extensions** and install **Protobuf VSC** by DrBlury.
2. Open a `.proto` or `.textproto` file. Both proto2 and proto3 are supported.
3. In a `.proto` file, right-click a message type and choose **Go to Definition** or **Find All References**.

### Explore a schema

Open the Command Palette with <kbd>Cmd+Shift+P</kbd> on macOS or <kbd>Ctrl+Shift+P</kbd> on Windows and Linux.

| Task                                                    | Command                               |
| ------------------------------------------------------- | ------------------------------------- |
| See how messages and services connect                    | `Protobuf: Show Schema Graph`          |
| Compare your schema with a Git revision or file          | `Protobuf: Check for Breaking Changes` |
| Compile the active file with [`protoc`](#optional-tools) | `Protobuf: Compile This Proto`         |

### Configure imports and compilation

Add your import directories to `protobuf.includes` in `.vscode/settings.json`. If you also use `protoc`, set the output options for your language.

```jsonc
{
  "protobuf.includes": ["${workspaceFolder}/path/to/protos"],

  // Optional Go output
  "protobuf.protoc.path": "protoc",
  "protobuf.protoc.options": [
    "--proto_path=${workspaceFolder}",
    "--go_out=${workspaceFolder}/gen/go",
  ],
}
```

The extension also reads `--proto_path` from `protobuf.protoc.options` as a fallback. For Go-style module imports, map a virtual prefix to a local directory with `virtual=path`.

```jsonc
{
  "protobuf.includes": ["example.com/org/my-project=${workspaceFolder}"],
}
```

See the [settings cheat sheet](#settings-cheat-sheet) for more examples or [troubleshooting](#troubleshooting) if imports still fail.

---

## Install

- Marketplace: `ext install DrBlury.protobuf-vsc` or search "Protobuf VSC" in Extensions.
- From source: `git clone`, `npm install`, `npm run compile`, then press `F5` to launch the Extension Development Host.

---

## What You Get

- **Navigation and IntelliSense**: definitions, references, workspace symbols, import completion, auto-imports, fuzzy search
- **Diagnostics**: validation for syntax, imports, duplicate names/tags, reserved ranges, undefined types, edition rules, and circular dependencies; optional style and cleanup checks
- **Code Lens**: Reference counts and metadata above symbols
- **Document Links**: Clickable import paths for quick navigation
- **Hover Information**: symbol details, definitions, documentation, and reference counts
- **Code Actions**: quick fixes, organize imports, proto3 conversion, and renumbering
- **Completions**: type-based field name suggestions, import paths, keywords, options, and context-aware completions
- **CEL / Protovalidate Support**: completions for buf.validate CEL expressions, field references, and CEL functions
- **Formatting**: Built-in formatter with field alignment, `clang-format`, or `buf format`. Supports format on save and format selection
- **Compilation**: Run protoc per file or all files, with custom options and variables
- **Linting**: Buf or Protolint integration on demand or on save
- **Breaking-change Detection**: Compare against a git ref or file baseline
- **Schema Graph**: Interactive view of message/enum relationships
- **Buf Configuration**: detection of `buf.yaml`, `buf.yml`, `buf.work.yaml`, and `buf.work.yml` roots for import resolution
- **Templates**: Pre-built templates for common proto patterns
- **Refactoring**: Rename, renumber fields/enums, quick fixes for imports and naming
- **Toolchain Management**: Install and manage protoc/buf directly from VS Code
- **Auto-Detection**: detect installed tools (`buf`, `protolint`, `protoc`) and suggest configuration
- **Dependency Suggestions**: Suggest adding BSR modules to buf.yaml when external imports are detected

See the [Feature Reference](./docs/FEATURES.md) for a structured list of supported features.

---

## Common Tasks

- Format current file: `Protobuf: Format Document`.
- Compile current file: `Protobuf: Compile This Proto`; compile all: `Protobuf: Compile All Protos`.
- Check for breaking changes: `Protobuf: Check for Breaking Changes` (configure baseline in settings).
- Run lint: `Protobuf: Run External Linter` (Buf/Protolint).
- View schema: `Protobuf: Show Schema Graph`.
- Renumber: `Protobuf: Renumber Fields/Enums` commands from palette or editor menu.

---

## Commands (Palette)

| Command                                        | What it does                                                         |
| ---------------------------------------------- | -------------------------------------------------------------------- |
| `Protobuf: Compile This Proto`                 | Runs `protoc` on the active file using configured options/variables. |
| `Protobuf: Compile All Protos`                 | Compiles every proto in the workspace.                               |
| `Protobuf: Check for Breaking Changes`         | Compares current schema to a configured git ref or file.             |
| `Protobuf: Show Schema Graph`                  | Opens an interactive graph of messages/enums and their relations.    |
| `Protobuf: Renumber Fields/Enums`              | Rewrites tag numbers to close gaps or reorder.                       |
| `Protobuf: Format Document`                    | Formats current proto via built-in or `clang-format`.                |
| `Protobuf: Run External Linter`                | Runs Buf or Protolint with configured options.                       |
| `Protobuf: Go to Definition / Find References` | Standard navigation for symbols and imports.                         |

---

## Settings Cheat Sheet

Search for "protobuf" in VS Code settings. Common options:

| Setting                                                | Purpose                                                                                                                                                                                                                                                          | Default    |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| `protobuf.formatter.enabled`                           | Enable built-in formatter and automatic semicolon fixes                                                                                                                                                                                                          | `true`     |
| `protobuf.formatter.insertEmptyLineBetweenDefinitions` | Ensure a single blank line between top-level messages/enums/services                                                                                                                                                                                             | `true`     |
| `protobuf.formatter.maxEmptyLines`                     | Collapse consecutive blank lines down to this limit                                                                                                                                                                                                              | `1`        |
| `protobuf.formatOnSave`                                | Format on save (overrides VS Code's `editor.formatOnSave` just for `.proto`/`.textproto`). When `editor.formatOnSaveMode` is set to `modifications`, the extension defers to VS Code and will not run its own formatter while `editor.formatOnSave` is disabled. | `false`    |
| `protobuf.protoc.path`                                 | Path to `protoc`                                                                                                                                                                                                                                                 | `"protoc"` |
| `protobuf.protoc.options`                              | Extra `protoc` args                                                                                                                                                                                                                                              | `[]`       |
| `protobuf.protoc.compileOnSave`                        | Compile on save                                                                                                                                                                                                                                                  | `false`    |
| `protobuf.breaking.enabled`                            | Turn on breaking-change checks                                                                                                                                                                                                                                   | `false`    |
| `protobuf.breaking.againstGitRef`                      | Git ref baseline                                                                                                                                                                                                                                                 | `"HEAD~1"` |
| `protobuf.externalLinter.linter`                       | `buf`, `protolint`, `api-linter`                                                                                                                                                                                                                                 | `"none"`   |
| `protobuf.clangFormat.enabled`                         | Use `clang-format`                                                                                                                                                                                                                                               | `false`    |
| `protobuf.clangFormat.style`                           | `clang-format` style (`"file"` reads `.clang-format`)                                                                                                                                                                                                            | `"file"`   |

Example workspace settings (popular defaults):

```jsonc
// .vscode/settings.json
{
  // Formatting
  "protobuf.formatOnSave": true,
  "protobuf.formatter.alignFields": true,

  // Import search paths
  "protobuf.includes": ["${workspaceFolder}/protos"],

  // Protoc tool and outputs
  "protobuf.protoc.path": "protoc",
  "protobuf.protoc.options": [
    "--proto_path=${workspaceFolder}",
    "--go_out=${workspaceFolder}/gen/go",
    "--go_opt=paths=source_relative",
  ],

  // Linting (Buf) on save
  "protobuf.externalLinter.enabled": true,
  "protobuf.externalLinter.linter": "buf",
  "protobuf.externalLinter.runOnSave": true,

  // IntelliSense/hover polish
  "protobuf.completion.autoImport": true,
  "protobuf.hover.showDocumentation": true,
}
```

---

## Documentation

Documentation is available in the [`docs/`](./docs/) folder:

### Core Features

- [Diagnostics](./docs/diagnostics.md) - Validation and error checking
- [Code Lens](./docs/code-lens.md) - Reference counts and metadata display
- [Document Links](./docs/document-links.md) - Clickable import paths
- [Hover Information](./docs/hover.md) - Symbol information on hover
- [Code Actions](./docs/code-actions.md) - Quick fixes and refactoring
- [Completions](./docs/completions.md) - IntelliSense suggestions
- [Symbol Search](./docs/symbol-search.md) - Fuzzy workspace symbol search

### Advanced Features

- [Buf.yaml Support](./docs/buf-config.md) - Integration with Buf configuration
- [Templates](./docs/templates.md) - Proto file templates
- [Settings Reference](./docs/settings.md) - Complete settings documentation

See the [Documentation Index](./docs/README.md) for all documentation topics.

---

## Optional Tools

- `protoc` for compilation: `brew install protobuf` (macOS) or download from releases.
- Buf: `brew install bufbuild/buf/buf` or `npm install -g @bufbuild/buf`.
- Protolint: `brew install protolint` or `go install github.com/yoheimuta/protolint/cmd/protolint@latest`.
- Google API Linter: `go install github.com/googleapis/api-linter/cmd/api-linter@latest` (for AIP compliance).
- `clang-format`: `brew install clang-format` (or via LLVM on Windows/Linux).

---

## Development

[![CI](https://github.com/DrBlury/protobuf-vsc-extension/actions/workflows/ci.yml/badge.svg)](https://github.com/DrBlury/protobuf-vsc-extension/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/DrBlury/protobuf-vsc-extension/graph/badge.svg?token=EJR1L0SBBC)](https://codecov.io/gh/DrBlury/protobuf-vsc-extension)
[![Open VSX Version](https://img.shields.io/open-vsx/v/DrBlury/protobuf-vsc?label=Open%20VSX)](https://open-vsx.org/extension/DrBlury/protobuf-vsc)
[![License](https://img.shields.io/github/license/DrBlury/protobuf-vsc-extension)](LICENSE)

Requirements: Node.js 20+, npm 9+, VS Code 1.109+.

- Install deps: `npm install`
- Lint: `npm run lint`
- Type-check: `npm run type-check`
- Build: `npm run build`
- Package: `npm run package`
- Test: `npm run test`
- Pre-commit hooks: `pre-commit run --all-files` (requires `pip install pre-commit`)
- Debug: open in VS Code and press `F5` to launch the Extension Development Host.

For sample files, see `examples/` and `resources/google-protos/`.

---

## Support

Created by [Julian Bensch](https://github.com/DrBlury). Protobuf VSC is an independently maintained successor to [vscode-proto3](https://marketplace.visualstudio.com/items?itemName=zxh404.vscode-proto3).

- Report bugs or request features: [GitHub Issues](https://github.com/DrBlury/protobuf-vsc-extension/issues)
- Discussions: [GitHub Discussions](https://github.com/DrBlury/protobuf-vsc-extension/discussions)
- Marketplace page: [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=DrBlury.protobuf-vsc)

## Troubleshooting

- `protoc: command not found`: install `protoc` and ensure it is on PATH, or set `protobuf.protoc.path` to the absolute binary path.
- Buf/Protolint not found: install the tool and restart VS Code so the PATH is picked up.
- Imports unresolved: confirm `--proto_path` covers your source roots; you can set multiple entries in `protobuf.protoc.options`.
- Formatting issues: set `protobuf.clangFormat.enabled` when you want to delegate formatting to your local `clang-format` config.

---

## Contributing

Open an issue before starting large changes. This keeps fixes aligned with the extension architecture and avoids duplicate work.

Use the provided issue template and include:

- A clear description of the problem or feature
- Reproduction steps (for bugs)
- Expected vs actual behavior
- Test cases or examples
- Relevant configuration, logs, or screenshots

---

## License

MIT License © 2025 Julian Bensch. See `LICENSE` for details.
