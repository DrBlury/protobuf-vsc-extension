# ![Protobuf VSC · Protocol Buffers for VS Code](assets/banner.png)

**See which RPC uses a field before you change it.** Protobuf VSC brings definitions, references, diagnostics, formatting and schema review into VS Code. Open a `.proto` file to navigate the schema or a `.textproto` file to work with message data.

[Install for VS Code](https://marketplace.visualstudio.com/items?itemName=DrBlury.protobuf-vsc) · [Open VSX](https://open-vsx.org/extension/DrBlury/protobuf-vsc) · [Schema graph](docs/schema-graph.md) · [Settings](docs/settings.md) · [Development](CONTRIBUTING.md) · [Brand kit](assets/brand/README.md)

[![CI](https://github.com/DrBlury/protobuf-vsc-extension/actions/workflows/ci.yml/badge.svg)](https://github.com/DrBlury/protobuf-vsc-extension/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/DrBlury/protobuf-vsc-extension)](LICENSE)

## Quick Start

1. Install **Protobuf VSC** by DrBlury. Open a folder containing your schemas.
2. Open a message field. Use **Go to Definition** on its type or **Find All References** on the declaration.
3. Run **Protobuf: Show Schema Graph** from the Command Palette. Select **File + imports** for the active schema or **Workspace** for indexed files.

This guide describes the source on `main`. Installed releases can differ. To try the graph inspector, reviewed renumbering and baseline checks shown here, [run the source version](#development).

## Follow a shipment

A developer needs to change `Parcel.weight_grams`. Which RPCs and message types should the team review? Open [fulfillment.proto](examples/schema-graph/fulfillment.proto) and trace the types in the graph.

[![Schema graph of ShippingService, its RPCs, six messages and one enum. Shipment is selected with a field inspector on the right.](assets/schema-graph.png)](docs/schema-graph.md)

- Search for `TrackShipment` and inspect the streaming response. Select the method to jump to its declaration.
- Choose **Trace path**, then **ShippingService** and **Parcel**. The graph highlights a shortest directed path. Inspect **Shipment** to find its `parcels` field and incoming references.
- Use **Export** for a vector SVG, PNG or single-page PDF. The export includes the filtered diagram beyond the visible pane. Review names and labels before sharing.

Narrow editors open a searchable symbol list. Press `/` to search, `Space` to inspect and `Enter` to open a definition. [Layouts, filters and keyboard shortcuts](docs/schema-graph.md)

## Review a schema change

In a tracked file, run **Protobuf: Check for Breaking Changes**. The command compares the open editor with a Git revision or another file. Select **Review locations** to jump to a finding. If the baseline cannot be loaded, the command explains what prevented comparison.

```jsonc
{
  "protobuf.breaking.againstStrategy": "git",
  "protobuf.breaking.againstGitRef": "origin/main"
}
```

Choose a ref present in your local repository. The command checks a single file. Keep your compiler, downstream tests and repository compatibility checks in CI. [Rules and limitations](docs/breaking-changes.md)

### Renumber a draft

**Keep published field and enum numbers stable.** While designing an unpublished schema, place the cursor inside a nested message and run **Protobuf: Renumber Fields in Message**. Check the enclosing name, old and new numbers and source lines. **Review changes** opens the proposed edits without applying them. Run the command again and choose **Apply changes** when ready.

[![Delivery.Item skips reserved tags 1 and 3. Its fields move to 2 and 4 while Checkout.Item keeps tag 13.](assets/renumber.png)](docs/code-actions.md)

The [nested-message regression test](src/server/providers/__tests__/renumber.safety.test.ts) covers this exact example. The separate `protobuf.renumber.onFormat` setting defaults to `false`. Enabling it allows automatic changes without the interactive review.

## Install

Search for `DrBlury.protobuf-vsc` in Extensions or use VS Code’s command-line launcher.

```sh
code --install-extension DrBlury.protobuf-vsc
```

## What You Get

| Work | Start here |
| --- | --- |
| Understand a schema | [Hover documentation](docs/hover.md), [reference counts](docs/code-lens.md), [import links](docs/document-links.md) and [symbol search](docs/symbol-search.md) |
| Write and validate | [Completions](docs/completions.md), [diagnostics](docs/diagnostics.md), [code actions](docs/code-actions.md) and [snippets](docs/snippets.md) |
| Review changes | [Interactive graph](docs/schema-graph.md), [Git diff](docs/schema-diff.md) and [baseline comparison](docs/breaking-changes.md) |
| Work with services | [gRPC tools](docs/grpc.md), [code generation](docs/codegen.md) and the [beta request playground](docs/playground.md) |

## Common Tasks

### Commands (Palette)

Open the Command Palette with `Cmd+Shift+P` on macOS or `Ctrl+Shift+P` on Windows and Linux.

| Command | Scope |
| --- | --- |
| `Protobuf: Organize Imports` | Sort and group imports in the active file |
| `Protobuf: Format Document` | Format the open document |
| `Protobuf: Diff Schema with Git Ref` | Inspect the text diff against a revision |
| `Protobuf: Renumber Fields from Cursor` | Review changes from the current field in its message |
| `Protobuf: Renumber Enum Values` | Review one enum |
| `Protobuf: Renumber All Fields in Document` | Review messages and enums, including nested types |
| `Protobuf: Compile This Proto` | Run the configured compiler on the active file |
| `Protobuf: Compile All Protos` | Compile the workspace schema set |
| `Protobuf: Run External Linter` | Run the configured linter |

## Settings Cheat Sheet

Add project choices to `.vscode/settings.json`. Adjust the import directory to match your layout.

```jsonc
{
  "protobuf.includes": ["${workspaceFolder}/protos"],
  "protobuf.formatOnSave": true,
  "protobuf.formatter.alignFields": true,
  "protobuf.renumber.onFormat": false
}
```

| Setting | Default | Purpose |
| --- | --- | --- |
| `protobuf.includes` | `[]` | Add import roots or virtual prefixes |
| `protobuf.parser` | `"tree-sitter"` | Select the language parser |
| `protobuf.formatOnSave` | `false` | Enable the extension’s save-time formatter |
| `protobuf.completion.autoImport` | `true` | Add imports for supported completions |
| `protobuf.externalLinter.enabled` | `false` | Enable the selected external linter |
| `protobuf.breaking.againstGitRef` | `"HEAD~1"` | Select a baseline revision |

[All settings and defaults](docs/settings.md) · [Project examples](docs/configuration-examples.md) · [Buf roots](docs/buf-config.md)

## Optional Tools

Basic navigation and the built-in formatter work without an external compiler. Use [toolchain management](docs/toolchain.md) for supported tools or configure the paths to existing installations.

- **Compilation** uses `protoc`. Language output may also require plugins. For Go, make `protoc-gen-go` available and create your output directory first.
- **Formatting** can use `clang-format` or `buf format` when configured.
- **Linting** can use Buf, Protolint or Google API Linter.
- **gRPC requests** use `grpcurl`. Enable `protobuf.enableBetaFeatures` and reload to try the request playground. Sending a request can change a running service.

## Development

Use Node.js 24, VS Code 1.109 or newer, and Emscripten or a running Docker engine for the WebAssembly build.

```sh
git clone https://github.com/DrBlury/protobuf-vsc-extension.git
cd protobuf-vsc-extension
npm ci
npm run build
npm run test:docs
```

Open the repository in VS Code. Choose **Run Extension** and press `F5`. The development host loads the bundled extension from `dist`. [Build, test and package locally](CONTRIBUTING.md)

## Troubleshooting

- For unresolved imports, check `protobuf.includes` and the configured [Buf workspace](docs/buf-config.md). Open the folder containing the source roots.
- If compilation fails, check `protobuf.protoc.path` and the active output plugins. Use **Protobuf: Detect and Configure Tools** to inspect installed tools.
- For a missing schema graph link, check the import and symbol diagnostics, then use **Refresh**. A symbol with no incoming references in the loaded scope may still have external consumers.
- If a comparison is skipped, check whether the active file existed at the chosen ref or configure a separate baseline file.

## Documentation

[Documentation index](docs/README.md) · [Feature reference](docs/FEATURES.md) · [Parser internals](docs/tree-sitter.md) · [Contributing](CONTRIBUTING.md)

## Support

Maintained by [Julian Bensch](https://github.com/DrBlury). [Report a bug](https://github.com/DrBlury/protobuf-vsc-extension/issues) with a minimal schema, your extension version and the command you used. Remove private identifiers and credentials first.

## License

[MIT](LICENSE)
