Issue 88: Text editor destroys the file on other lines

Files

- `repro.proto` reproduces the enum edit plus the two affected lines from the issue report.
- `editor-destroys-lines.code-workspace` enables `protobuf.formatOnSave` and disables renumbering so the fixture is independent of user-level settings.

How to validate

1. Open `editor-destroys-lines.code-workspace` in VS Code.
2. Open `repro.proto`.
3. Edit the enum (for example, add or reorder a value) and save the file.
4. Check that `shippingCharges` and `requestingAccountDetails` still have field numbers `1` and `2`.
5. To reproduce the original numbering, change those fields to `24` and `26`, respectively. Save, edit the enum again, and save once more.

Expected result

- Each save should preserve the field names, comments, and assigned numbers, including the nonconsecutive numbers `24` and `26`.
