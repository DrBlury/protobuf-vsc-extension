# Develop Protobuf VSC

Use a small, shareable schema that shows the behavior you want to change. Describe the previous behavior, the expected result and the exact command or setting involved. For a larger change, check existing issues and agree on the scope with the maintainer first.

## Build and launch

Use the Node.js version in [.nvmrc](.nvmrc), npm, VS Code 1.109 or newer, and either Emscripten (`emcc`) or a running Docker engine.

```sh
npm ci
npm run build
```

Open the repository folder in VS Code. Select **Run Extension** and press `F5`. The [launch task](.vscode/tasks.json) runs the full build. A TypeScript-only compile leaves the runtime bundle and parser assets unchanged. Open [the shipping schema](examples/schema-graph/fulfillment.proto) in the Extension Development Host and try **Protobuf: Show Schema Graph**.

## Find the right layer

| Change | Implementation | What to verify |
| --- | --- | --- |
| Language syntax | [Grammar](tree-sitter-proto/grammar.js), [Tree-sitter adapter](src/server/core/treeSitterParser.ts), [legacy parser](src/server/core/parser.ts) | AST shape, ranges, syntax recovery and parser parity |
| Navigation or edits | [Providers](src/server/providers), [server requests](src/server/server.ts) and [client commands](src/client/commands) | Exact file and range, nested names, stale document versions and cancellation |
| Schema review | [Comparison rules](src/server/services/breaking.ts), [shared result](src/shared/breaking.ts) and [review command](src/client/commands/breaking.ts) | Baseline availability, diagnostics and line navigation with both parsers |
| Graph | [Graph data](src/server/providers/schemaGraph.ts) and [webview](src/client/panels/schemaGraphPanel.ts) | Imports, cycles, duplicate basenames, methods, keyboard, narrow views and exports |
| Configuration | [Contribution manifest](package.json), [server defaults](src/server/utils/types.ts), [configuration mapping](src/server/utils/configManager.ts) | Actual runtime defaults, preference changes, [settings reference](docs/settings.md) and command titles |

Keep webview resources local and preserve the content security policy. Treat schema names and comments as document text. Pass symbol identities to the editor and resolve destinations against the current graph. Avoid sending unrestricted paths from the webview. A canceled or stale edit must leave the entire document unchanged.

## Check a change

From a built checkout on macOS or Linux, run

```sh
npm run type-check
npm run lint -- --max-warnings=0
npm run format:check
REQUIRE_TREE_SITTER=1 npm test -- --maxWorkers=4
npm run test:grammar
npm run test:parsers
npm run test:regressions
npm run test:docs
```

In PowerShell, set `$env:REQUIRE_TREE_SITTER = '1'` before `npm test -- --maxWorkers=4`. The environment flag makes a missing WASM parser visible in the suites that require it. The [fixture checks](scripts/check-regression-fixtures.ts) exercise formatter and source-fix behavior on real files. The [reference check](scripts/check-documentation.cjs) verifies setting defaults, documented command names and local Markdown links against the manifest and checkout.

When changing navigation, try a declaration with the same leaf name in two scopes. For compatibility work, compare a real Git revision, an unreadable baseline and an unchanged schema. For interactive changes, try a keyboard-only workflow, both color schemes, reduced motion and a narrow editor. Describe what you exercised in a native Extension Development Host separately from automated webview tests.

## Package locally

```sh
npm run package -- --out protobuf-local.vsix
```

The packaging hook rebuilds the extension. Check that the archive contains `dist/extension.js`, `dist/server/server.js`, the parser and webview dependencies. The [vector kit](assets/brand/README.md) stays in the source repository. The README uses PNG exports suitable for extension listings. Use a disposable VS Code profile for manual installation checks.

Include the focused tests and any unavailable checks in the change description. [CI](.github/workflows/ci.yml) runs platform jobs on Linux, Windows and macOS. Publishing is a separate release workflow. Leave release tags and store credentials out of routine verification.
