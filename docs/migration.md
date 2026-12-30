# Proto2 to Proto3 Migration

Use **Protobuf: Migrate File to Proto3** to convert the active schema. The command edits one open file at a time and leaves its imports and dependencies in place.

## Usage

1. Open a proto2 schema in VS Code. A schema without a syntax declaration is treated as proto2.
2. Open the Command Palette with `Cmd+Shift+P` on macOS or `Ctrl+Shift+P` on Windows and Linux.
3. Run **Protobuf: Migrate File to Proto3**. The command applies the edits directly in the editor. Use **Undo** to revert the migration.
4. Review the diff, compile the migrated schema and test the clients that use it.

If the document changes while the command prepares its edits, run it again against the latest version.

## What Gets Changed

- The command changes the syntax version to `proto3` or adds a missing declaration. It preserves any leading byte-order mark.
- It changes `required` to `optional` and keeps existing `optional` labels. Explicit field presence is retained, but a missing value no longer violates a required-field constraint.
- It removes explicit `default` options, including those on custom option declarations. It keeps other options and comments. An absent field can return a different value after migration.
- It applies the same rules inside nested messages. Field names, field numbers and enum numbers stay unchanged.

## Example

**Before**

```protobuf
syntax = "proto2";
package example;

message User {
  required string name = 1;
  optional string status = 2 [default = "active", deprecated = true];
  repeated string roles = 3;
}
```

**After formatting**

```protobuf
syntax = "proto3";
package example;

message User {
  optional string name = 1;
  optional string status = 2 [deprecated = true];
  repeated string roles = 3;
}
```

In this example, a consumer that previously read `"active"` for an absent `status` must now handle that default in application code. If a name is still mandatory, validate it in the application.

## Limitations

The command skips a file already using proto3. If it detects an unsupported conversion, it leaves the whole file unchanged and explains what needs attention.

- Fix syntax errors and finish incomplete declarations first. Editions require a separate migration.
- Choose a zero-valued first member for every enum. Review reserved values and existing consumers before changing a declaration.
- Resolve field names that conflict under proto3 JSON naming rules, including names from maps and oneofs.
- Review groups, MessageSet, extension ranges and ordinary extensions manually. Proto3 supports extensions that define custom options on the standard descriptor option messages.
- Migrate imported proto2 enums before using them in proto3 fields. The command checks dependencies the language server can resolve.

The migration command does not run `protoc`. Compile the result with your project's imports and compiler version, then check generated APIs, serialization and compatibility with older consumers.

## Commands

- `protobuf.migrateToProto3` runs the file migration.

## Related Features

- [Code Actions](./code-actions.md) - Other refactoring options
- [Formatting](./settings.md#formatter) - Format your proto files
- [Breaking Changes](./breaking-changes.md) - Check for breaking changes

## Additional Resources

- [Proto3 Language Guide](https://protobuf.dev/programming-guides/proto3/)
- [Migrating from Proto2](https://protobuf.dev/programming-guides/proto3/#migrating-from-proto2)
- [Proto2 vs Proto3](https://protobuf.dev/programming-guides/proto3/#migrating-from-proto2)

---

For more information, see:

- [Settings Reference](./settings.md)
- [Code Actions](./code-actions.md)
