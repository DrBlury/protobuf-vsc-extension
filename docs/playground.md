# Protobuf Playgrounds

Enable `protobuf.enableBetaFeatures` to use both playgrounds. Reload VS Code if the commands are unavailable.

## Protovalidate Playground

Select **Test in Protovalidate Playground** above a field in a schema that imports `buf/validate/validate.proto` or `validate/validate.proto`. Enter the field's JSON value and click **Validate**. For example, try `"US"` and `"USA"` with this field.

```proto
string country = 1 [(buf.validate.field).string = {len: 2}];
```

The local preview handles dotted options and flat groups of common rules. It checks string lengths in Unicode code points or UTF-8 bytes, patterns, email and UUID formats, numeric bounds and constants, boolean constants, list size and uniqueness of scalar items, and map size. It needs no server or `grpcurl`.

Patterns use JavaScript regular expressions. **Not evaluated** means the preview could not check the rule, for example with CEL, nested item rules or integers outside JavaScript's safe range. Confirm results with your project's Protovalidate runtime.

## Request Playground

Use the Request Playground to send JSON requests to a plaintext gRPC server from VS Code.

The Playground supports:

- Sending unary requests through `grpcurl`
- Listing services from the active proto file
- Listing services through server reflection
- JSON request bodies
- Response output in the webview
- Import paths from `protobuf.includes`

## Prerequisites

The Playground requires:

- **grpcurl** - Must be installed (can be installed via the toolchain manager)
- **gRPC server** - A running gRPC server to test against
- **Proto file** - A `.proto` file with service definitions (or use Server Reflection mode)

### Protobuf Editions Limitation

If your installed `grpcurl` rejects Editions syntax, enable **Use Server Reflection**, enter the server address and select **Refresh Services**. The server must support reflection.

To enable server reflection in your server:

- **Go**: Import `google.golang.org/grpc/reflection` and call `reflection.Register(server)`
- **Python**: Use `grpc_reflection.v1alpha.reflection.enable_server_reflection()`
- **Java**: Add `ProtoReflectionService` to your server

### Installing `grpcurl`

#### Toolchain Manager

1. Open the Command Palette (`Cmd/Ctrl+Shift+P`).
2. Run `Protobuf: Manage Protobuf Toolchain`.
3. Select `Install grpcurl`

#### Manual Installation

**macOS**:

```bash
brew install grpcurl
```

**Linux**:

```bash
# Download from https://github.com/fullstorydev/grpcurl/releases
# Or use package manager if available
```

**Windows**:

```bash
# Download from https://github.com/fullstorydev/grpcurl/releases
# Add to PATH
```

### Configuring grpcurl Path

If grpcurl is installed in a non-standard location, configure the path in your settings:

```json
{
  "protobuf.grpcurl.path": "/path/to/grpcurl"
}
```

## Usage

### Opening the Playground

1. Open a `.proto` file with service definitions, or use reflection mode with a running server.
2. Press `Cmd/Ctrl+Shift+P`.
3. Run `Protobuf: Open Request Playground`.

### Playground Interface

The playground opens in a side panel with:

- **Target File** - The current `.proto` file (read-only)
- **Server Address** - gRPC server address (default: `localhost:50051`)
- **Service** - Dropdown of available services (auto-populated)
- **Method** - Method name to call
- **Request Body** - JSON request body
- **Send Request** - Button to send the request
- **Response** - Area showing the response

### Sending Requests

1. **Select Service**:
   - The playground automatically lists services from your proto file
   - Select a service from the dropdown

2. **Enter Method**:
   - Type the method name (e.g., `GetUser`, `CreateOrder`)

3. **Set Server Address**:
   - Enter the gRPC server address (e.g., `localhost:50051`)
   - Format: `host:port`

4. **Write Request Body**:
   - Enter JSON request body
   - Example: `{"user_id": "123", "name": "John"}`

5. **Send Request**:
   - Click "Send Request"
   - View the response in the response area

## Examples

### Basic Request

```json
{
  "user_id": "12345",
  "name": "John Doe"
}
```

### Empty Request

For methods with no parameters:

```json
{}
```

### Nested Messages

```json
{
  "user": {
    "id": "123",
    "name": "John",
    "email": "john@example.com"
  },
  "metadata": {
    "source": "web",
    "timestamp": "2024-01-01T00:00:00Z"
  }
}
```

## Configuration

### Import Paths

The playground uses your configured import paths:

```json
{
  "protobuf.includes": ["./proto", "./vendor"]
}
```

The Playground passes directories from `protobuf.protoc.options` (`-I` or `--proto_path`), `protobuf.includes`, and `protobuf.protoSrcsDir` to `grpcurl` as `-import-path` flags. Relative paths resolve from the workspace folder containing the selected file. Reopen the Playground from another editor to switch to that schema.

### Server Settings

The Playground currently passes `-plaintext` to `grpcurl`. It is intended for plaintext local or development servers.

## Integration

The playground integrates with:

- **Current file** - Uses the active `.proto` file
- **Import paths** - Respects your `protobuf.includes` settings
- **grpcurl** - Uses `grpcurl` for service discovery and requests

## Troubleshooting

### Services Not Loading

If services don't appear:

1. Verify `grpcurl` is installed: `grpcurl --version`
2. Check the Output panel for errors
3. Ensure your proto file has service definitions
4. Verify import paths are correct

### Request Fails

Common issues:

1. **Server not running** - Ensure the gRPC server is running
2. **Wrong address** - Verify the server address is correct
3. **Connection refused** - Check firewall and network settings
4. **Invalid JSON** - Ensure request body is valid JSON
5. **Method not found** - Verify method name matches proto definition

### grpcurl Not Found

If you see "grpcurl not found":

1. Install `grpcurl` (see Prerequisites)
2. Ensure it's in your PATH
3. Restart VS Code after installation

### Import Errors

If imports fail:

1. Check `protobuf.includes` settings
2. Verify import paths exist
3. Ensure proto files are accessible
4. Check the Output panel for detailed errors

## Commands

- `protobuf.openPlayground` opens the Request Playground.
- `protobuf.openProtovalidatePlayground` opens the validation panel. Use a field's CodeLens to load its rules.

## Request Playground limitations

- **Plaintext only** - Uses `grpcurl -plaintext`; TLS is not currently exposed in the Playground UI
- **Single file** - Works with one proto file at a time
- **grpcurl required** - Requires `grpcurl` to be installed

## Usage Notes

- Use the Playground for local development and plaintext test servers.
- Ensure the JSON request body matches the selected RPC request type.
- Enable server reflection on the target server when using reflection mode.

---

For more information, see:

- [Settings Reference](./settings.md)
- [Configuration Examples](./configuration-examples.md)
