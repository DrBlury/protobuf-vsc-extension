# Documentation preview

Open a `.proto` file and run **Protobuf: Show Documentation Preview**. The preview follows the active schema and updates as you edit it. Use **Contents** to jump to a section.

Select a declaration name, field, enum value or RPC to return to its source. Fields appear in tag order. Each oneof member shows its group name, and a proto2 group appears as both a lowercase field and a nested type.

The preview shows reserved names and numbers beside the declaring message or enum. Messages also list any extension ranges. File-level `extend` blocks appear under **Extensions**. Nested blocks appear under their enclosing message. The preview can show these declarations even when the extended message is defined in another file. Use the [schema graph](./schema-graph.md) to follow resolved relationships across files.

Choose **Export** and select a separate `.html` or `.htm` file. The standalone page keeps the field tables, comments, options and streaming signatures. Its contents links work offline. Editor navigation is available in the live preview. If the schema changes while the save dialog is open, export again to save the updated preview.
