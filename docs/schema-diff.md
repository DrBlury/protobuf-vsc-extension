# Schema Diff

Use **Protobuf: Diff Schema with Git Ref** to review text changes to one saved `.proto` file. The current side includes unsaved edits.

1. Open a file in a Git checkout and run the command from the Command Palette.
2. Enter a revision available locally. Use `HEAD` for current edits, `HEAD~1` for the previous commit, or a branch, tag or commit ID such as `origin/main`, `v1.0.0` or `abc1234`.
3. Review the result in VS Code’s diff editor. In side-by-side mode the left side is a read-only snapshot at that revision. The right side is the current file.
4. To check changes to field numbers, types or RPCs, select the current file and run [Check for Breaking Changes](./breaking-changes.md). That command uses its own [baseline settings](./breaking-changes.md#choose-a-baseline).

Each diff has its own in-memory snapshot. The extension releases it when VS Code closes the historical document. Run the command again for a fresh comparison after switching branches or reloading the window.

## Troubleshooting

- **Git cannot start.** Check that `git --version` works in the environment where the extension runs. The command invokes Git in the schema’s directory.
- **The revision is missing.** A new repository may have no `HEAD~1`. Try `HEAD` or choose a locally available branch. Remote-tracking branches reflect the most recent fetch.
- **The file is missing at that revision.** The same path must exist in the chosen revision. The command does not follow renames. To compare a renamed schema, use a separate [baseline file](./breaking-changes.md#file) for the structural check.
- **The editor asks for a .proto file.** Select the saved file on the current side of the diff. A read-only snapshot or untitled editor cannot serve as the current file.

The command ID for keybindings is `protobuf.diffSchema`.
