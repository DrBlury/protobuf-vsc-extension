# Compare one schema with a baseline

Open a saved `.proto` file and run **Protobuf: Check for Breaking Changes**. The command compares the current editor contents, including unsaved edits, with a Git revision or a second schema on disk. A successful result names the baseline. If the file is unavailable, the baseline is disabled or a parser reports a syntax error, the extension explains why it skipped the comparison.

## Try a change

1. Open [fulfillment.proto](../examples/schema-graph/fulfillment.proto) in a Git checkout. Set `protobuf.breaking.againstGitRef` to `HEAD`. Keep the Git strategy selected.
2. In `Shipment`, change `string tracking_id = 1;` to `int64 tracking_id = 1;`. Leave the file unsaved.
3. Run **Protobuf: Check for Breaking Changes**. Look for `FIELD_SAME_TYPE` in **Protobuf Breaking Changes**. Select **Review locations** to search the results or jump to the changed field.
4. Undo the edit and compare again. The earlier finding should disappear. Use **Protobuf: Diff Schema with Git Ref** to see a text diff.

## Choose a baseline

### Git

```jsonc
{
  "protobuf.breaking.againstStrategy": "git",
  "protobuf.breaking.againstGitRef": "origin/main",
}
```

Choose a locally available branch, tag or commit. `HEAD` compares edits with the current commit. The default `HEAD~1` compares with its first parent. The file must have existed at the same path. For a moved declaration or renamed file, select a baseline file directly.

### File

```jsonc
{
  "protobuf.breaking.againstStrategy": "file",
  "protobuf.breaking.againstFilePath": "baselines/fulfillment.proto",
}
```

Use a separate, nonempty copy of an earlier schema. A link to the current file cannot serve as its own baseline. A relative path uses the first workspace root. Set an absolute path for a different root. This option points at a single file, so adjust it when reviewing a different schema. Choosing `none` disables baseline comparison.

### Background diagnostics

An explicit comparison works independently of automatic diagnostics. Enable both options below for background checks. The main diagnostics switch must also be on. The severity setting controls the diagnostic error level. Rules that report warnings retain that distinction.

```jsonc
{
  "protobuf.breaking.enabled": true,
  "protobuf.diagnostics.breakingChanges": true,
  "protobuf.diagnostics.severity.breakingChanges": "error",
}
```

An empty Problems panel can also mean the baseline was unavailable. Run the command when you need confirmation that a comparison took place.

## What the comparison covers

| Scope                    | Examples                                                                                                                                 |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Package and declarations | Package name changes, removed messages, enums or services, including nested message and enum definitions                                 |
| Fields                   | Tag changes, type and map changes, oneof membership, labels, required fields and effective JSON names                                    |
| Extensions               | Removed extension ranges, deleted extension fields, target changes, tag moves and type changes, including nested declarations and groups |
| Reservations             | Removed reserved numbers, ranges and names. A retired ordinary field with its old number reserved is exempt from the deletion rule.      |
| Enums                    | Removed numbers or names, renumbered values, missing aliases, preferred alias changes and changes to the implicit numeric default        |
| RPCs                     | Removed methods, request or response type changes and changes to either streaming direction                                              |

A warning can matter to code generators, JSON users or application callers even when the binary layout stays compatible. For example, swapping `READY = 1;` and `OK = 1;` in an enum with aliases can change the name printed for a stored value of `1`. Keep published tag numbers stable and reserve retired numbers and names. [Interactive renumbering](code-actions.md) is intended for drafts.

## Limits and team use

The comparison resolves declarations within each file. It can flag different spellings of the same imported type or miss changes in a dependency. It checks extension declarations but does not evaluate arbitrary custom option values, explicit field defaults or Editions feature-derived presence. Compare generated clients, run representative serialization tests and use the repository’s schema checker in CI.

[Comparison rules](../src/server/services/breaking.ts) · [Parser fixtures](../src/server/services/__tests__/breaking.contract.test.ts) · [Baseline tests](../src/server/services/__tests__/breaking.review.test.ts)
