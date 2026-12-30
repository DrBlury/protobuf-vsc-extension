# Settings Reference

These settings and defaults correspond to the [extension manifest](../package.json). Run `npm run test:docs` from the repository root to verify them.

## Configuration Location

Settings can be configured in:

- **User Settings**: `File → Preferences → Settings` (applies to all workspaces)
- **Workspace Settings**: `.vscode/settings.json` (applies to current workspace)

## Settings Categories

### Parsing and editor features

#### `protobuf.parser`

- **Type**: `"tree-sitter"` | `"legacy"`
- **Default**: `"tree-sitter"`
- **Description**: Choose the parser used for language features. See [the parser guide](tree-sitter.md).

#### `protobuf.semanticHighlighting.enabled`

- **Type**: `"hybrid"` | `"semantic"` | `"textmate"`
- **Default**: `"textmate"`
- **Description**: Use the TextMate grammar, a mix of grammar and semantic highlighting, or semantic highlighting.

#### `protobuf.enableBetaFeatures`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Enable experimental features including the request playground. Reload the extension after changing this setting.

### Diagnostics

#### `protobuf.diagnostics.editionFeatures`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Check for missing edition declarations and edition-specific usage.

#### `protobuf.diagnostics.breakingChanges`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Request baseline diagnostics. Also enable `protobuf.breaking.enabled` and choose a baseline. The [manual comparison](breaking-changes.md) works independently.

#### `protobuf.diagnostics.enabled`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Enable/disable all diagnostics

#### `protobuf.diagnostics.useBuiltIn`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Enable/disable built-in AST-based diagnostics. When disabled, only external linters (buf, protolint) will provide diagnostics. Useful when testing the Tree-sitter parser or preferring external tool validation over built-in checks.

#### `protobuf.diagnostics.namingConventions`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Check Protobuf style-guide naming conventions (PascalCase for messages/enums, snake_case for fields)

#### `protobuf.diagnostics.referenceChecks`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Check for undefined references

#### `protobuf.diagnostics.importChecks`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Validate import statements

#### `protobuf.diagnostics.fieldTagChecks`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Check for field tag issues (duplicates, reserved, out of range)

#### `protobuf.diagnostics.duplicateFieldChecks`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Check for duplicate field names

#### `protobuf.diagnostics.discouragedConstructs`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Warn about valid but discouraged patterns

#### `protobuf.diagnostics.deprecatedUsage`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Warn when deprecated fields or enum values are used

#### `protobuf.diagnostics.unusedSymbols`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Warn about unused imports, messages, enums, and services

#### `protobuf.diagnostics.circularDependencies`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Detect circular import dependencies

#### `protobuf.diagnostics.documentationComments`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Detect undocumented APIs

#### Severity Settings

##### `protobuf.diagnostics.severity.namingConventions`

- **Type**: `"error" | "warning" | "information" | "hint" | "none"`
- **Default**: `"warning"`
- **Description**: Severity level for naming convention violations. Use `"none"` to disable this category.

##### `protobuf.diagnostics.severity.referenceErrors`

- **Type**: `"error" | "warning" | "information" | "hint" | "none"`
- **Default**: `"error"`
- **Description**: Severity level for undefined reference errors. Use `"none"` to disable reference diagnostics.

##### `protobuf.diagnostics.severity.fieldTagIssues`

- **Type**: `"error" | "warning" | "information" | "hint" | "none"`
- **Default**: `"error"`
- **Description**: Severity level for field tag issues. Use `"none"` to disable field-tag/duplicate-field diagnostics.

##### `protobuf.diagnostics.severity.discouragedConstructs`

- **Type**: `"error" | "warning" | "information" | "hint" | "none"`
- **Default**: `"warning"`
- **Description**: Severity level for discouraged constructs. Use `"none"` to disable this category.

##### `protobuf.diagnostics.severity.nonCanonicalImportPath`

- **Type**: `"error" | "warning" | "information" | "hint" | "none"`
- **Default**: `"none"`
- **Description**: Severity for non-canonical import path warnings. Use `"none"` to suppress this warning.

##### `protobuf.diagnostics.severity.breakingChanges`

- **Type**: `"error" | "warning" | "information" | "hint" | "none"`
- **Default**: `"error"`
- **Description**: Severity level for breaking changes. Use `"none"` to disable breaking-change diagnostics.

### Formatter

#### `protobuf.formatter.preserveMultiLineFields`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Keep field declarations split across lines when using the built-in formatter.

#### `protobuf.formatter.enabled`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Enable/disable the formatter and automatic semicolon fixes. When disabled, document formatting will not run and the "Add missing semicolons" code action will not be suggested.

#### `protobuf.formatOnSave`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Automatically format proto files on save. When disabled, saving `.proto`/`.textproto` files skips formatting even if VS Code's `editor.formatOnSave` is turned on. When enabled, the extension formats proto files on save even if the global editor setting is turned off (unless VS Code's `editor.formatOnSaveMode` is set to `modifications`, in which case VS Code must remain responsible for formatting).

#### `protobuf.indentSize`

- **Type**: `number`
- **Default**: `2`
- **Minimum**: `1`
- **Maximum**: `8`
- **Description**: Number of spaces for indentation

#### `protobuf.useTabIndent`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Use tabs instead of spaces

#### `protobuf.maxLineLength`

- **Type**: `number`
- **Default**: `120`
- **Minimum**: `80`
- **Maximum**: `200`
- **Description**: Maximum line length for formatting

#### `protobuf.formatter.preset`

- **Type**: `"minimal" | "google" | "buf" | "custom"`
- **Default**: `"minimal"`
- **Description**: Formatter preset to use
  - `"minimal"` - Built-in minimal formatter (default)
  - `"google"` - Use clang-format with Google style (requires clang-format)
  - `"buf"` - Use buf format (requires buf to be installed)
  - `"custom"` - Use custom formatting settings

Text-format data files such as `.textproto` and `.pbtxt` use clang-format in TextProto mode when the Google preset or clang-format is enabled. Otherwise the extension adjusts indentation only. Buf and schema-specific edits do not run on message data.

#### `protobuf.formatter.alignFields`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Align field names and field numbers for prettier formatting using **gofmt-style grouping**. When enabled:
  - Only **adjacent fields** (without blank lines between them) are aligned together
  - Blank lines break alignment groups, creating independent alignment contexts
  - Each nested message/enum has its own independent alignment
  - Option block keys (e.g., in CEL expressions) have colons aligned vertically

This behavior matches `gofmt` where alignment is context-aware and only applies to consecutive lines.

**Example with alignment enabled (default):**

```proto
message User {
  // These three fields are aligned together (no blank lines between them)
  string             id     = 1;
  string             name   = 2;
  int32              age    = 3;

  // Blank line above starts a new alignment group
  repeated string    tags   = 10;
  map<string, int32> scores = 20;
}

// Nested messages have independent alignment
message Container {
  message Nested {
    int32 a   = 1;
    int32 bbb = 2;  // Aligned with 'a' above
  }

  int32 very_long_field_name = 1;
  int32 b                    = 2;  // Aligned with long field above
}

option (buf.validate.message).cel = {
  id        : "Check",
  message   : "Validation message",
  expression: "this.id != ''"
};
```

**Example with alignment disabled:**

```proto
message User {
  string id = 1;
  string name = 2;
  int32 age = 3;
  repeated string tags = 10;
  map<string, int32> scores = 20;
}
```

#### `protobuf.formatter.insertEmptyLineBetweenDefinitions`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Insert a single empty line between top-level definitions (messages, enums, services) when one is missing. Leading comments that belong to a definition are kept attached to it, and the separator is placed above those comments.

#### `protobuf.formatter.maxEmptyLines`

- **Type**: `number`
- **Default**: `1`
- **Minimum**: `0`
- **Description**: Collapse consecutive blank lines down to this limit across the file. Set to `1` (default) to keep at most one empty line in a row, or to `0` to remove blank lines entirely. Applies to the built-in formatter (minimal preset and fallback).

### Completion

#### `protobuf.completion.autoImport`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Automatically add import statements when completing types from other files

#### `protobuf.completion.includeGoogleTypes`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Include Google well-known types in completions

### Hover

#### `protobuf.hover.showFieldNumbers`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Show field numbers in hover information

#### `protobuf.hover.showDocumentation`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Show documentation comments in hover information

### Import Paths

#### `protobuf.includes`

- **Type**: `string[]`
- **Default**: `[]`
- The language server and `protoc` both search these directories for imports. Relative paths resolve from the workspace folder. Explicit `--proto_path` or `-I` flags in `protobuf.protoc.options` take precedence over these paths during compilation and validation.

**Example:**

```jsonc
{
  "protobuf.includes": ["${workspaceFolder}/protos", "${workspaceFolder}/third_party"],
}
```

**Path mappings (Go-style module imports):**

You can map a virtual import prefix to a local directory by using `virtual=path` entries. This is helpful for imports like `example.com/org/my-project/...` when your repository lives at `${workspaceFolder}`.

```jsonc
{
  "protobuf.includes": ["example.com/org/my-project=${workspaceFolder}", "example.com/org=${workspaceFolder}/.."],
}
```

In a multi-root workspace, you can set different include paths, source directories and ignore patterns in each folder’s `.vscode/settings.json`. If two projects have a file with the same import path, the language server prefers the importing project’s configured paths.

#### Automatic import roots

Even without `protobuf.includes`, the language server discovers import roots from:

- `buf.yaml` files in each workspace folder (proto roots declared via `modules`, `deps`, or `build` settings)
- `buf.work.yaml` workspaces (every directory listed under `directories` is treated as an include root)
- `protobuf.protoc.options` entries such as `--proto_path=/path/to/includes` or `-I includes`

These sources now populate the analyzer automatically, so most projects no longer need to duplicate their Buf/protoc configuration inside VS Code settings.

#### `protobuf.protoSrcsDir`

- **Type**: `string`
- **Default**: `""`
- **Description**: Optional subdirectory (relative to the workspace root) to limit proto discovery and file watching. When set, the extension limits ordinary workspace discovery to `${workspaceFolder}/${protoSrcsDir}/**/*.proto`. This is helpful when the repository contains large non-proto trees or when you only want to index a regression sample directory.

**Example:**

```jsonc
{
  "protobuf.protoSrcsDir": "examples/regressions",
}
```

#### `protobuf.workspace.ignorePatterns`

- **Type**: `string[]`
- **Default**: `[]`
- **Description**: Add folders or gitignore-style patterns to the exclusions used by workspace proto discovery (indexing for diagnostics/symbols/go-to-definition). Repository `.gitignore` files are honored automatically; use this setting for generated paths that are not already ignored by Git.

**Example:**

```jsonc
{
  "protobuf.workspace.ignorePatterns": ["build", "**/generated/**"],
}
```

Ignored files are excluded from ordinary workspace discovery and sidebar counts. Directories explicitly listed in `protobuf.includes` or in `-I` or `--proto_path` flags are still indexed and watched for `.proto` changes, even outside the source directory. This lets you keep a vendored dependency in `.gitignore` while editing schemas that import it.

VS Code manages the recursive watcher for unscoped workspaces. Use `files.watcherExclude` to exclude build directories at the editor level.

### Organizing imports and suggesting dependencies

#### `protobuf.organizeImports.enabled`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Allow the extension to sort and group imports.

#### `protobuf.organizeImports.groupByCategory`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Group well-known, third-party and local imports separately.

#### `protobuf.dependencySuggestion.enabled`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Offer dependency suggestions when imports cannot be resolved.

#### `protobuf.dependencySuggestion.autoAdd`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Allow dependency suggestions to change the configuration without a prompt. Leave disabled to review changes.

### Renumbering

#### `protobuf.renumber.startNumber`

- **Type**: `number`
- **Default**: `1`
- **Minimum**: `1`
- **Description**: Starting field number when renumbering

#### `protobuf.renumber.increment`

- **Type**: `number`
- **Default**: `1`
- **Minimum**: `1`
- **Maximum**: `100`
- **Description**: Increment between field numbers when renumbering

#### `protobuf.renumber.preserveReserved`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Skip reserved field numbers when renumbering

#### `protobuf.renumber.skipInternalRange`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Skip the internal reserved range (19000-19999) when renumbering

#### `protobuf.renumber.autoSuggestNext`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Automatically suggest the next available field number in completions

#### `protobuf.renumber.onFormat`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Automatically renumber fields sequentially when formatting

### Code Generation

#### `protobuf.codegen.generateOnSave`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Run the selected generator on save.

#### `protobuf.codegen.tool`

- **Type**: `"protoc"` | `"buf"`
- **Default**: `"buf"`
- **Description**: Choose the executable used to generate code.

#### `protobuf.codegen.profiles`

- **Type**: `Record<string, string[]>`
- **Default**: `{}`
- **Description**: Code generation profiles. Each profile is a named array of protoc arguments.
- **Example**:

  ```json
  {
    "protobuf.codegen.profiles": {
      "go": ["--go_out=${workspaceFolder}/gen/go", "--go_opt=paths=source_relative", "${file}"],
      "typescript": [
        "--plugin=protoc-gen-ts=./node_modules/.bin/protoc-gen-ts",
        "--ts_out=${workspaceFolder}/gen/ts",
        "${file}"
      ]
    }
  }
  ```

- **Variables**: Supports VS Code variables (`${workspaceFolder}`, `${file}`, `${fileDirname}`, `${fileBasename}`, `${fileBasenameNoExtension}`)
- **See**: [Code Generation Guide](./codegen.md) for detailed usage

### Protoc Compilation

#### `protobuf.protoc.path`

- **Type**: `string`
- **Default**: `"protoc"`
- **Description**: Path to the protoc compiler

#### `protobuf.protoc.compileOnSave`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Automatically compile proto files on save

#### `protobuf.protoc.compileAllPath`

- **Type**: `string`
- **Default**: `""`
- **Description**: Directory to search for 'Compile All Protos'. Relative paths start at the workspace folder. In a multi-root workspace, the command asks which folder to compile and uses its compiler settings.

#### `protobuf.protoc.useAbsolutePath`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Use absolute paths when compiling

#### `protobuf.protoc.options`

- **Type**: `string[]`
- **Default**: `[]`
- **Description**: Additional protoc compiler options

**Note:** `--proto_path` (`-I`) entries placed here are now mirrored into the language server's import resolver, so you no longer need to copy those directories into `protobuf.includes`.

**Example:**

```jsonc
{
  "protobuf.protoc.options": [
    "--proto_path=${workspaceFolder}",
    "--go_out=${workspaceFolder}/gen/go",
    "--java_out=${workspaceFolder}/gen/java",
  ],
}
```

#### `protobuf.protoc.excludePatterns`

- **Type**: `string[]`
- **Default**: `[]`
- **Description**: Folders or patterns to exclude from "Compile All Protos". This is useful for excluding third-party libraries (like nanopb) or test directories that should not be compiled.

**Supported patterns:**

- **Folder names**: `"nanopb"` - Matches any folder with this name
- **Path segments**: `"nanopb/tests"` - Matches specific paths
- **Glob patterns**: `"**/test/**"` - Matches using wildcards

**Example:**

```jsonc
{
  "protobuf.protoc.excludePatterns": ["nanopb", "third_party", "**/test/**", "**/tests/**"],
}
```

**Note:** This setting only affects `Compile All Protos`. Buf excludes in `buf.yaml` are parsed for configuration awareness but are not used as editor ignore patterns.

### Buf CLI Configuration

#### `protobuf.buf.path`

- **Type**: `string`
- **Default**: `"buf"`
- **Description**: Path to the buf CLI used for formatting (`formatter.preset = "buf"`), linting, breaking change checks, and code generation when `protobuf.codegen.tool` is `buf`.

#### `protobuf.buf.useManaged`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: When `true`, ignore `protobuf.buf.path` and use the managed buf binary bundled with the extension. This is useful for teams that want reproducible toolchains without altering PATH.

### grpcurl Configuration

#### `protobuf.grpcurl.path`

- **Type**: `string`
- **Default**: `"grpcurl"`
- **Description**: Path to the grpcurl CLI used by the Protobuf Playground for making gRPC requests. Can be installed via the toolchain manager (`Protobuf: Manage Protobuf Toolchain`).

### Binary Inspector

#### `protobuf.binaryInspector.enabled`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Enable the read-only inspector for `.pb` and `.bin` files. Choose **Reopen With** → **Protobuf Binary Inspector**.

The inspector uses `protoc` to decode a single binary message. It suggests a type from the filename and uses raw field numbers when the match is ambiguous or a named decode fails. Enter a fully qualified name such as `shop.v1.Order` and choose **Decode**, or clear the name to decode without a schema. Use **Refresh types** after saving schema changes.

The selected schema's workspace supplies `protobuf.protoc.path`, `protobuf.protoSrcsDir`, `protobuf.includes` and the import flags in `protobuf.protoc.options`. Check **Open schema** to confirm the type. Different message types can decode the same bytes.

**JSON** is a preview derived from the named text output. Field names, maps, bytes and single-item lists can differ from canonical ProtoJSON. The inspector accepts files up to 16 MiB, limits compiler output to 4 MiB and shows the first 64 KiB in **Hex**.

### Toolchain Auto-Detection

#### `protobuf.autoDetection.enabled`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Automatically probe the workspace for buf, protoc, clang-format, and protolint at startup and record their locations for use in commands.

#### `protobuf.autoDetection.prompted`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Internal flag used by the extension to avoid re-prompting you about auto-detection choices. You should not need to edit this manually.

### Breaking Changes

#### `protobuf.breaking.enabled`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Enable breaking change detection

#### `protobuf.breaking.againstStrategy`

- **Type**: `"git" | "file" | "none"`
- **Default**: `"git"`
- **Description**: Strategy for breaking change detection baseline

#### `protobuf.breaking.againstGitRef`

- **Type**: `string`
- **Default**: `"HEAD~1"`
- **Description**: Git reference to compare against

#### `protobuf.breaking.againstFilePath`

- **Type**: `string`
- **Default**: `""`
- **Description**: File path to compare against (when strategy is 'file')

### External Linter

#### `protobuf.externalLinter.enabled`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Enable external linter integration (buf, protolint, or api-linter)

#### `protobuf.externalLinter.linter`

- **Type**: `"buf" | "protolint" | "api-linter" | "none"`
- **Default**: `"none"`
- **Description**: External linter to use. Each linter has different focuses:
  - **buf**: General-purpose linting with configurable rules via `buf.yaml`
  - **protolint**: Style and convention checking with many built-in rules
  - **api-linter**: Google API style guide enforcement (AIP compliance)

  api-linter resolves imports itself. It receives the workspace root and every `protobuf.includes` path as proto paths, so add the directories that hold imports such as `google/api/annotations.proto` there.

  If a linter cannot run (missing binary, bad config path, unresolved import), the error is shown instead of a clean result.

#### `protobuf.externalLinter.bufPath`

- **Type**: `string`
- **Default**: `"buf"`
- **Description**: Path to the buf CLI. Supports `${workspaceFolder}` variables.

#### `protobuf.externalLinter.protolintPath`

- **Type**: `string`
- **Default**: `"protolint"`
- **Description**: Path to the protolint CLI. Supports `${workspaceFolder}` variables.

#### `protobuf.externalLinter.apiLinterPath`

- **Type**: `string`
- **Default**: `"api-linter"`
- **Description**: Path to the Google api-linter CLI. Supports `${workspaceFolder}` variables.

#### `protobuf.externalLinter.bufConfigPath`

- **Type**: `string`
- **Default**: `""`
- **Description**: Path to buf.yaml configuration file. When set, this takes priority over auto-detected buf.yaml files. Supports `${workspaceFolder}` variables.

#### `protobuf.externalLinter.protolintConfigPath`

- **Type**: `string`
- **Default**: `""`
- **Description**: Path to .protolint.yaml configuration file. Supports `${workspaceFolder}` variables.

#### `protobuf.externalLinter.apiLinterConfigPath`

- **Type**: `string`
- **Default**: `""`
- **Description**: Path to api-linter configuration file. Supports `${workspaceFolder}` variables.

#### `protobuf.externalLinter.runOnSave`

- **Type**: `boolean`
- **Default**: `true`
- **Description**: Run external linter on file save

### Clang Format

#### `protobuf.clangFormat.configPath`

- **Type**: `string`
- **Default**: `""`
- **Description**: Path to a custom clang-format configuration. Supports `${workspaceFolder}`.

#### `protobuf.clangFormat.enabled`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Use clang-format for formatting instead of built-in formatter

#### `protobuf.clangFormat.path`

- **Type**: `string`
- **Default**: `"clang-format"`
- **Description**: Path to clang-format executable

#### `protobuf.clangFormat.style`

- **Type**: `string`
- **Default**: `"file"`
- **Description**: clang-format style (LLVM, Google, Chromium, Mozilla, WebKit, Microsoft, GNU, or file). Using `"file"` (the default) makes the formatter read the closest `.clang-format` file.

#### `protobuf.clangFormat.fallbackStyle`

- **Type**: `string`
- **Default**: `"Google"`
- **Description**: Fallback style when 'file' style is used but no .clang-format file is found

### Buf Format

When `protobuf.formatter.preset` is set to `"buf"`, the extension uses `buf format` for formatting.

#### Requirements

- **buf installed** - Must have `buf` installed and in your PATH
- **buf.yaml** - Works best with a `buf.yaml` configuration file

#### Notes

- Buf format uses the formatting rules defined by Buf
- Range formatting falls back to the built-in formatter
- Requires `buf` to be available (see [Toolchain Management](./toolchain.md))

### Debug logging

#### `protobuf.debug.logLevel`

- **Type**: `"error"` | `"warn"` | `"info"` | `"debug"` | `"verbose"`
- **Default**: `"info"`
- **Description**: Set the language server log level.

#### `protobuf.debug.verboseLogging`

- **Type**: `boolean`
- **Default**: `false`
- **Description**: Enable additional debug output. Review logs for source text and private paths before sharing.

## Variable Substitution

Settings support VS Code-style variables in path settings (`protobuf.protoc.path`, `protobuf.clangFormat.path`, `protobuf.buf.path`, external linter paths, include paths, etc.). The following tokens are expanded:

- `${workspaceFolder}` / `${workspaceRoot}` - Workspace root folder
- `${workspaceFolderBasename}` - Name of the first workspace folder
- `${env:VAR}` or `${env.VAR}` - Environment variables

## Example Configuration

```jsonc
{
  // Diagnostics
  "protobuf.diagnostics.enabled": true,
  "protobuf.diagnostics.namingConventions": false,
  "protobuf.diagnostics.deprecatedUsage": false,
  "protobuf.diagnostics.circularDependencies": true,
  "protobuf.diagnostics.documentationComments": false,

  // Formatter
  "protobuf.formatter.enabled": true,
  "protobuf.formatOnSave": true,
  "protobuf.indentSize": 2,

  // Completion
  "protobuf.completion.autoImport": true,
  "protobuf.completion.includeGoogleTypes": true,

  // Import paths
  "protobuf.includes": ["${workspaceFolder}/protos", "${workspaceFolder}/third_party"],

  // Protoc
  "protobuf.protoc.path": "protoc",
  "protobuf.protoc.options": ["--proto_path=${workspaceFolder}", "--go_out=${workspaceFolder}/gen/go"],
  "protobuf.protoc.excludePatterns": ["nanopb", "third_party", "**/test/**"],

  // External linter
  "protobuf.externalLinter.enabled": true,
  "protobuf.externalLinter.linter": "buf",
  "protobuf.externalLinter.runOnSave": true,
}
```
