# Schema graph

Open a `.proto` file and run **Protobuf: Show Schema Graph** from the Command Palette. The graph opens beside the editor. Use **Workspace** to explore the files the language server has indexed, or **File + imports** to follow imports from the file you opened. To change the starting file, run the command again with that file active.

## Follow an RPC to a field

1. Open [the shipping example](../examples/schema-graph/fulfillment.proto) and choose **File + imports**. You should see one service, six messages, one enum and ten links.
2. Select **ShippingService**. The inspector shows the two methods, including the streaming response from `TrackShipment`. Select a method to open its declaration in the editor.
3. Choose **Trace path**, then select **ShippingService** followed by **Parcel**. The diagram highlights a shortest directed path with two links. Multiple paths can have the same length.
4. Press **Escape**. Inspect **Shipment** to see its four fields, the types it references and the RPC that returns it. Select **destination** to open that field, or select **Address** under **References** to inspect the message it uses.

## Read the diagram

| Card          | What it shows                                                                                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **S** Service | Methods with their **IN** request and **OUT** response types. `stream` marks a streaming side. Both arrows point from the service toward its type dependencies.                             |
| **M** Message | Field numbers, names and types. `[]` marks repeated fields, `?` marks optional fields and `!` marks required fields. Oneof members include their group name. Maps link to their value type. |
| **E** Enum    | Value names and numbers, including aliases.                                                                                                                                                 |

A dashed line connects a parent message to a nested declaration. The subtitle identifies the enclosing type or package. Each card previews up to eight members. Select the card to inspect the full list and follow incoming or outgoing references in the current view.

**Trace path** follows arrows between visible symbols, including nested declarations. It reports when no directed path exists. Right-click a symbol to choose **Trace from here** or **Trace to here**, copy a name or open its definition.

## Find and narrow

- Search by name, qualified name, field, enum value or method. Matching is case-insensitive. A symbol with several matching fields counts once. Search highlights matches and keeps their context visible.
- **Filters** combines package, file, enum visibility and **Only unreferenced types**. Files with the same basename show distinct paths. Choose **Reset** to clear filters.
- Extension fields appear on the message they extend. Select the file containing the `extend` block to see its fields on that message, even if the message lives in another file. Select a field in the inspector to open its declaration.
- An unreferenced type has no incoming reference from another symbol in the loaded scope. Nesting alone and self-references do not count. A type may still have callers outside this scope. Check consumers before removing it.
- **Group by package** draws a frame around symbols that share a declared package. Nested types retain that package.
- Switch between horizontal, vertical and compact layouts. Compact cards show member counts. Narrow panes open a searchable symbol list with the same inspection, navigation and tracing actions. Choose a diagram layout to switch back.
- Drag the canvas to pan. Use the wheel or zoom controls to scale. Click the percentage to return to actual size.

The webview follows VS Code's light, dark and high-contrast modes. Reduced motion disables animated trace lines and transitions.

## Keyboard

| Shortcut with the graph focused       | Action                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------- |
| `/` or `Ctrl/Cmd+F`                   | Focus search                                                                                |
| `Enter` / `Shift+Enter` in search     | Center the next or previous matching symbol                                                 |
| `Ctrl/Cmd+Enter` in search            | Open the current match, using the first matching member when the symbol name does not match |
| `Tab` / `Shift+Tab`                   | Move between controls, the diagram and inspector                                            |
| Arrow keys, `Home`, `End` on a symbol | Move through the visible symbols                                                            |
| `Space` on a symbol                   | Inspect it, or select a trace endpoint                                                      |
| `Enter` on a symbol                   | Open its definition, or select a trace endpoint                                             |
| `Shift+F10` on a symbol               | Open symbol actions                                                                         |
| `+`, `-`, `0` on the diagram          | Zoom in, zoom out, fit                                                                      |
| `Escape`                              | Close an open menu, otherwise clear search, inspection and tracing                          |
| `F5`                                  | Request a fresh graph                                                                       |

Double-click a diagram card to open its declaration. Some editor or operating system keybindings can intercept shortcuts. The corresponding toolbar and inspector buttons also work with the mouse.

## Export and refresh

**Export** opens a save dialog for the entire filtered diagram, including off-screen cards. The export keeps the current layout, theme and highlights. From the symbol list, it saves the underlying diagram. Filters change which symbols are included. Search alone leaves other symbols visible.

- **SVG** keeps text and lines as vectors.
- **PNG** renders at up to twice the diagram dimensions, capped at 8,192 pixels per side and 16 megapixels.
- **PDF** places that raster image on one page.

The extension uses bundled drawing libraries and saves via VS Code. Exports above 32 MiB are rejected. Narrow the scope or filter by package before retrying. Review visible schema names and fields before sharing.

Edits and workspace `.proto` file events trigger a refresh after a short pause. Use **Refresh** if a newly indexed import is missing. Unresolved references have no link. If the editor text has moved, the extension refreshes its location. Select the declaration again once the graph updates.
