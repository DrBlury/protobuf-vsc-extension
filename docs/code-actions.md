# Code Actions

Code actions provide quick fixes and refactorings for proto files.

## Overview

Code Actions appear as lightbulb icons (💡) when:

- There are diagnostics (errors/warnings)
- You select code that can be refactored
- You right-click on code

## Saving a proto file

By default, an explicit save requests `source.fixAll` for `.proto` files. If the language server takes longer than 1.5 seconds to answer an automatic source action, Protobuf VSC cancels that request and lets the save continue. It ignores late edits and logs the skipped action in the Output panel.

You can run **Source Action...** from the Command Palette to retry a fix manually. Manual requests have no 1.5-second limit.

## Types of Code Actions

### Quick Fixes

Automatically fix common issues:

#### 1. Add Missing Imports

**When it appears:** When a type is used but not imported

**What it does:** Adds the required import statement

**Example:**

```proto
message User {
  Timestamp created_at = 1;  // Error: Timestamp not imported
}
```

**Fix:** Click lightbulb → "Add import 'google/protobuf/timestamp.proto'"

#### 2. Fix Naming Conventions

**When it appears:** When naming doesn't follow conventions

**What it does:** Converts names to proper case

**Example:**

```proto
message userMessage {  // Should be UserMessage
  string UserName = 1;  // Should be user_name
}
```

**Fix:** Click lightbulb → "Convert to PascalCase" or "Convert to snake_case"

#### 3. Fix Editions Modifiers (Auto-fix on Save)

**When it appears:** In edition 2023 files when `optional` or `required` modifiers are used

**What it does:** Converts deprecated modifiers to `features.field_presence` options

**Example:**

```proto
edition = "2023";

message User {
  optional string name = 1;  // 'optional' not allowed in editions
  required string email = 2; // 'required' not allowed in editions
}
```

**Fix:** Click lightbulb → "Convert 'optional' to 'features.field_presence = EXPLICIT'"

The extension enables this setting for `.proto` files by default.

```jsonc
{
  "[proto]": {
    "editor.codeActionsOnSave": {
      "source.fixAll": "explicit",
    },
  },
}
```

This will convert:

- `optional` fields → `[features.field_presence = EXPLICIT]`
- `required` fields → `[features.field_presence = LEGACY_REQUIRED]`

#### 4. Add Missing Semicolons

**When it appears:** When a field is missing a semicolon

**What it does:** Adds the semicolon

**Example:**

```proto
message User {
  string name = 1  // Missing semicolon
}
```

**Fix:** Click lightbulb → "Add semicolon"

#### 4. Fix Field Numbers

**When it appears:** When there are duplicate or invalid field numbers

**What it does:** Suggests the next available field number

**Example:**

```proto
message User {
  string name = 1;
  string email = 1;  // Duplicate field number
}
```

**Fix:** Click lightbulb → "Change field number to 2"

#### 5. Remove Unused Imports

**When it appears:** When an import is not used

**What it does:** Removes the unused import

**Example:**

```proto
import "unused.proto";  // Not used anywhere
```

**Fix:** Click lightbulb → "Remove unused import"

#### 6. Organize Imports

**When it appears:** Always available via Command Palette or as a code action

**What it does:**

- Sorts imports alphabetically
- Removes duplicates
- Groups imports by category (when `protobuf.organizeImports.groupByCategory` is enabled):
  - **Google well-known protos** (`google/protobuf/*`) - first
  - **Third-party libraries** (`buf/`, `google/api/`, `validate/`, `grpc/`, etc.) - second
  - **Local project imports** - last
- Groups are separated by blank lines
- Groups by modifier (public, weak, regular) within each category

**How to use:**

1. Press `Cmd/Ctrl+Shift+P`
2. Type "Protobuf: Organize Imports"
3. Or use the code action via `Cmd/Ctrl+.`
4. Or configure to run on save (see [Configuration](#configuration))

**Example - Before (Messy):**

```proto
syntax = "proto3";

import "google/protobuf/timestamp.proto";
import "myproject/v1/user.proto";
import "google/protobuf/any.proto";
import "third_party/validate/validate.proto";
import "myproject/v1/auth.proto";
```

**After organizing (with grouping enabled):**

```proto
syntax = "proto3";

import "google/protobuf/any.proto";
import "google/protobuf/timestamp.proto";

import "third_party/validate/validate.proto";

import "myproject/v1/auth.proto";
import "myproject/v1/user.proto";
```

### Refactoring Actions

#### 1. Convert a message to proto3 style

On a proto2 message declaration, **Convert message to proto3 style** changes `required` labels to `optional` and removes explicit defaults in the selected message and its nested messages. The file keeps its proto2 syntax declaration. To migrate the entire file, use [Migrate File to Proto3](migration.md).

**Example:**

```proto
syntax = "proto2";

message User {
  required string name = 1 [default = "Unknown"];
  optional string email = 2;
}
```

**After conversion:**

```proto
syntax = "proto2";

message User {
  optional string name = 1;
  optional string email = 2;
}
```

#### 2. Add Field Options

Place the cursor on the field you want to change. The following actions append to the existing option list or create one. Each action appears only when the field lacks that option.

- `[deprecated = true]` - Mark field as deprecated
- `[json_name = "camelCase"]` - Set JSON field name

**Example:**

```proto
message User {
  string old_name = 1;
}
```

**After adding deprecated:**

```proto
message User {
  string old_name = 1 [deprecated = true];
}
```

#### 3. Review field and enum numbering

Changing existing field tags or enum numbers can make old data mean something different. Use renumbering while designing a new schema. In a published schema, keep existing numbers stable and reserve any retired field tags.

Place the cursor in a message or enum and open **Quick Fix**. When numbers would change, the action names the enclosing declaration, including parents such as `Delivery.Item`. The Command Palette also offers four scopes.

| Protobuf command                | Scope                                                          |
| ------------------------------- | -------------------------------------------------------------- |
| Renumber Fields in Message      | The message at the cursor, or a message you select             |
| Renumber Fields from Cursor     | The current field and following fields in the same message     |
| Renumber Enum Values            | One enum you select                                            |
| Renumber All Fields in Document | Messages and enums throughout the file, including nested types |

Check the filename, lines and old → new numbers in the confirmation. **Review changes** opens a searchable list. Selecting a change takes you to its original number without editing it. Run the command again when ready and choose **Apply changes** to apply the complete proposal. Dismissing either view cancels. If the document changes during review, the extension discards the proposal.

By default, the extension skips reserved tags and the internal range 19000–19999. Enum values with `option allow_alias = true` keep their aliases. The separate `protobuf.renumber.onFormat` setting defaults to `false`. Enabling it allows automatic field numbering during formatting and source fixes without the interactive review.

Proto2 groups have their own numbering scope. For example, selecting `Log.Entry` renumbers the fields inside the `Entry` group and keeps the group tag in `Log`. Whole-document numbering visits each group separately, including extension groups. The same applies to field numbering when you enable `protobuf.renumber.onFormat`. If a declaration is incomplete, fix the syntax error before renumbering.

For example, consider this unpublished message.

```proto
message User {
  string name = 1;
  string email = 3;  // Gap at 2
  int32 age = 5;     // Gap at 4
}
```

With the default increment and starting number, the reviewed result is

```proto
message User {
  string name = 1;
  string email = 2;
  int32 age = 3;
}
```

### Source Actions

#### 1. Add Missing Imports (All)

**When it appears:** When multiple imports are missing

**What it does:** Adds all missing imports at once

**How to use:**

1. Press `Cmd/Ctrl+Shift+P`
2. Type "Source: Organize Imports"
3. Or use `Cmd/Ctrl+.` → "Source: Organize Imports"

#### 2. Fix All

**When it appears:** When multiple issues can be fixed

**What it does:** Applies all applicable quick fixes

**How to use:**

1. Press `Cmd/Ctrl+Shift+P`
2. Type "Source: Fix All"
3. Or use `Cmd/Ctrl+.` → "Source: Fix All"

## Keyboard Shortcuts

- **Show Code Actions**: `Cmd/Ctrl+.` (Mac/Windows/Linux)
- **Quick Fix**: `Cmd/Ctrl+.` then select fix
- **Organize Imports**: `Shift+Alt+O` (Windows/Linux) or `Shift+Option+O` (Mac)

## Configuration

Code Actions are enabled by default. You can configure:

```jsonc
{
  // Organize imports on save
  "editor.codeActionsOnSave": {
    "source.organizeImports": "explicit", // Organize imports on save
  },

  // Protobuf-specific settings
  "protobuf.organizeImports.groupByCategory": true, // Group imports by category (default: true)
}
```

### Organize Imports Settings

| Setting                                    | Default | Description                                                                                                                                       |
| ------------------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `protobuf.organizeImports.groupByCategory` | `true`  | Group imports by category: Google well-known protos first, third-party libraries second, local imports last. Groups are separated by blank lines. |
