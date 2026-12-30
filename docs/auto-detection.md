# Auto-Detection & Dependency Suggestions

## Overview

The extension detects installed protobuf tools and can suggest configuration for unresolved external dependencies.

## Tool Auto-Detection

### Supported Tools

The extension automatically detects the following tools:

- **buf** - Buf CLI for linting, formatting, and code generation
- **protolint** - Protocol Buffer linter for style and convention checking
- **api-linter** - Google API Linter for AIP compliance checking
- **protoc** - Protocol Buffer compiler
- **clang-format** - C/C++ formatter (also works with proto files)

### How It Works

On first activation, the extension scans for installed tools in:

1. **Extension-managed location** - Tools installed by the extension itself
2. **Common installation paths**:
   - macOS: `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`
   - Linux: `/usr/local/bin`, `/usr/bin`, `/snap/bin`, `~/.local/bin`
   - Windows: Program Files, Scoop, WinGet, Go bin directories
3. **System PATH** - Standard PATH environment variable

The extension checks for project configuration files from the active document's directory up to its workspace folder. This keeps tools configured in other folders from affecting its suggestions.

### Configuration Prompt

When tools are detected, the extension offers to configure settings:

```text
Protobuf tools detected: buf (1.28.1), protolint (0.45.0), api-linter (1.67.0). Configure settings?
[Configure Now] [Later] [Don't Ask Again]
```

Selecting "Configure Now" opens a quick pick with options:

- **Enable Buf Linting** - Set up buf lint integration
- **Enable Protolint** - Set up protolint integration
- **Enable Google API Linter** - Set up api-linter for AIP compliance
- $(symbol-color) **Enable clang-format** - Use clang-format for formatting
- $(gear) **Set buf path** - Configure explicit path to buf
- $(gear) **Set protoc path** - Configure explicit path to protoc

### Manual Detection

You can manually trigger tool detection at any time:

1. Open Command Palette (`Cmd+Shift+P` / `Ctrl+Shift+P`)
2. Run: **Protobuf: Detect and Configure Tools**

Manual scans remain available after you select **Don't Ask Again** or disable startup detection. You can scan again after installing a tool. If there are no settings to change, the command reports what it found.

## Dependency Suggestions

### Automatic Detection

When you import an external proto file that cannot be resolved, the extension recognizes common Buf Schema Registry (BSR) modules and suggests adding them as dependencies.

To check on demand, open the relevant `.proto` file and run **Protobuf: Suggest Dependencies for Unresolved Imports**. This command checks current import resolution even when automatic suggestions are disabled. It skips modules already listed in the nearest Buf configuration, including pinned versions, and asks before changing files.

### Supported External Dependencies

| Import Pattern            | BSR Module                               | Description            |
| ------------------------- | ---------------------------------------- | ---------------------- |
| `google/api/*`            | buf.build/googleapis/googleapis          | Google API definitions |
| `google/type/*`           | buf.build/googleapis/googleapis          | Google common types    |
| `google/rpc/*`            | buf.build/googleapis/googleapis          | Google RPC definitions |
| `buf/validate/*`          | buf.build/bufbuild/protovalidate         | Buf validation rules   |
| `validate/validate.proto` | buf.build/envoyproxy/protoc-gen-validate | Legacy PGV             |
| `grpc/*`                  | buf.build/grpc/grpc                      | gRPC definitions       |
| `envoy/*`                 | buf.build/envoyproxy/envoy               | Envoy Proxy APIs       |
| `xds/*`                   | buf.build/cncf/xds                       | xDS APIs               |
| `opentelemetry/*`         | buf.build/opentelemetry/opentelemetry    | OpenTelemetry protocol |
| `cosmos/*`                | buf.build/cosmos/cosmos-sdk              | Cosmos SDK             |
| `connectrpc/*`            | buf.build/connectrpc/connect             | Connect RPC            |

### Quick Fix Actions

When an unresolved import is detected, a code action (lightbulb) appears:

```proto
import "google/api/annotations.proto"; // Import cannot be resolved
```

Available actions:

- **Add 'buf.build/googleapis/googleapis' to buf.yaml dependencies** (preferred)
- **Run 'buf export' to download dependencies**
- **Remove unresolved import**

### Adding Dependencies

Selecting "Add to buf.yaml" will:

1. Add the module to your `buf.yaml` deps section
2. Run `buf dep update` to download the dependency
3. Update `buf.lock` with the resolved version

Example buf.yaml after adding dependency:

```yaml
version: v2
deps:
  - buf.build/googleapis/googleapis
lint:
  use:
    - STANDARD
```

### Creating buf.yaml

If no `buf.yaml` exists when you try to add a dependency, the extension offers to create one:

```text
buf.yaml not found. Create one with dependency 'buf.build/googleapis/googleapis'?
[Create] [Cancel]
```

## Settings

### Auto-Detection Settings

```json
{
  // Enable/disable automatic tool detection on startup
  "protobuf.autoDetection.enabled": true,

  // Set when you choose Don't Ask Again
  "protobuf.autoDetection.prompted": false
}
```

### Dependency Suggestion Settings

```json
{
  // Enable automatic dependency suggestions for unresolved imports
  "protobuf.dependencySuggestion.enabled": true
}
```

## Commands

| Command                                                     | Description                               |
| ----------------------------------------------------------- | ----------------------------------------- |
| `Protobuf: Detect and Configure Tools`                      | Manually trigger tool detection           |
| `Protobuf: Suggest Dependencies for Unresolved Imports`     | Check the active file for missing modules |
| `Protobuf: Add Buf Dependency`                              | Interactively add a BSR module            |
| `Protobuf: Export Buf Dependencies (for import resolution)` | Export dependencies for import resolution |

## Best Practices

1. **Use buf.yaml for dependencies** - The extension works best with a properly configured buf.yaml
2. **Run buf dep update regularly** - Keep dependencies up to date
3. **Add .buf-deps to .gitignore** - If using buf export, exclude generated files
4. **Configure protobuf.includes** - Point to your .buf-deps or vendor directory

## Troubleshooting

### Tools Not Detected

If tools aren't being detected:

1. Check the Output panel (View > Output > Protobuf Support)
2. Verify tools are installed: `which buf`, `which protolint`
3. Ensure tools are in a standard location or PATH
4. Manually configure paths in settings

### Dependencies Not Resolving

If dependencies aren't resolving after adding to buf.yaml:

1. Run `buf dep update` manually in terminal
2. Check buf.lock for resolved versions
3. Verify buf.build module names are correct
4. Check Output panel for error messages

### Permission Issues

On macOS/Linux, ensure tools have execute permission:

```bash
chmod +x /path/to/buf
chmod +x /path/to/protolint
```
