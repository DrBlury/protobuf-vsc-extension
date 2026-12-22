/**
 * Tree-sitter grammar for Protocol Buffers
 * Supports proto2, proto3, and editions syntax
 */

module.exports = grammar({
  name: "proto",

  extras: ($) => [/\s/, $.comment],

  word: ($) => $.identifier,

  // "a." may continue a plain name or lead to a parenthesized extension part.
  conflicts: ($) => [[$.option_name, $.full_ident]],

  rules: {
    source_file: ($) =>
      seq(
        optional(choice($.syntax, $.edition)),
        repeat(
          choice(
            $.import,
            $.package,
            $.option,
            $.message,
            $.enum,
            $.service,
            $.extend,
            $.empty_statement
          )
        )
      ),

    // Syntax declaration
    syntax: ($) =>
      seq(
        "syntax",
        "=",
        field(
          "version",
          choice('"proto2"', '"proto3"', "'proto2'", "'proto3'")
        ),
        ";"
      ),

    // Edition declaration
    edition: ($) =>
      seq(
        "edition",
        "=",
        field("version", choice($.string, $.identifier)),
        ";"
      ),

    // Import statement
    import: ($) =>
      seq(
        "import",
        optional(field("modifier", choice("weak", "public"))),
        optional("option"),
        field("path", $.string),
        ";"
      ),

    // Package declaration
    package: ($) => seq("package", field("name", $.full_ident), ";"),

    // Option statement
    option: ($) =>
      seq(
        "option",
        field("name", $.option_name),
        "=",
        field("value", $.constant),
        ";"
      ),

    // Message definition
    message: ($) =>
      choice(
        seq(
          optional(field("visibility", $.visibility)),
          "message",
          field("name", $.identifier),
          field("body", $.message_body)
        ),
        seq(optional(field("visibility", $.visibility)), "message", field("body", $.message_body))
      ),

    message_body: ($) =>
      seq(
        "{",
        repeat(
          choice(
            $.field,
            $.map_field,
            $.oneof,
            $.option,
            $.reserved,
            $.extensions,
            $.message,
            $.enum,
            $.extend,
            $.group,
            $.empty_statement
          )
        ),
        "}"
      ),

    // Field definition
    field: ($) =>
      seq(
        optional(field("modifier", choice("optional", "required", "repeated"))),
        field("type", $.type),
        field("name", $.identifier),
        "=",
        field("number", $.int_lit),
        optional(field("options", $.field_options)),
        ";"
      ),

    // Map field
    map_field: ($) =>
      seq(
        "map",
        "<",
        field("key_type", $.key_type),
        ",",
        field("value_type", $.type),
        ">",
        field("name", $.identifier),
        "=",
        field("number", $.int_lit),
        optional(field("options", $.field_options)),
        ";"
      ),

    // Oneof definition
    oneof: ($) =>
      seq(
        "oneof",
        field("name", $.identifier),
        "{",
        repeat(choice($.oneof_field, $.group, $.option, $.empty_statement)),
        "}"
      ),

    oneof_field: ($) =>
      seq(
        field("type", $.type),
        field("name", $.identifier),
        "=",
        field("number", $.int_lit),
        optional(field("options", $.field_options)),
        ";"
      ),

    // Group (proto2 only)
    group: ($) =>
      seq(
        optional(field("modifier", choice("optional", "required", "repeated"))),
        "group",
        field("name", $.identifier),
        "=",
        field("number", $.int_lit),
        optional(field("options", $.field_options)),
        $.message_body
      ),

    // Enum definition
    enum: ($) =>
      choice(
        seq(
          optional(field("visibility", $.visibility)),
          "enum",
          field("name", $.identifier),
          field("body", $.enum_body)
        ),
        seq(optional(field("visibility", $.visibility)), "enum", field("body", $.enum_body))
      ),

    visibility: ($) => choice("export", "local"),

    enum_body: ($) =>
      seq(
        "{",
        repeat(
          choice(
            $.enum_field,
            $.option,
            alias($.enum_reserved, $.reserved),
            $.empty_statement
          )
        ),
        "}"
      ),

    enum_field: ($) =>
      seq(
        field("name", $.identifier),
        "=",
        field("number", choice($.int_lit, seq("-", $.int_lit))),
        optional(field("options", $.field_options)),
        ";"
      ),

    // Service definition
    service: ($) =>
      choice(
        seq(
          "service",
          field("name", $.identifier),
          "{",
          repeat(choice($.rpc, $.option, $.empty_statement)),
          "}"
        ),
        seq(
          "service",
          "{",
          repeat(choice($.rpc, $.option, $.empty_statement)),
          "}"
        )
      ),

    // RPC method
    rpc: ($) =>
      seq(
        "rpc",
        field("name", $.identifier),
        "(",
        optional("stream"),
        field("request_type", $.message_type),
        ")",
        "returns",
        "(",
        optional("stream"),
        field("response_type", $.message_type),
        ")",
        choice(seq("{", repeat(choice($.option, $.empty_statement)), "}"), ";")
      ),

    // Extend definition
    extend: ($) =>
      seq(
        "extend",
        field("type", $.message_type),
        "{",
        repeat(choice($.field, $.group, $.empty_statement)),
        "}"
      ),

    // Reserved statement
    reserved: ($) => seq("reserved", choice($.ranges, $.field_names), ";"),

    ranges: ($) => seq($.range, repeat(seq(",", $.range))),

    range: ($) =>
      choice($.int_lit, seq($.int_lit, "to", choice($.int_lit, "max"))),

    // Unlike field numbers, reserved enum values may be negative.
    enum_reserved: ($) =>
      seq("reserved", choice(alias($.enum_ranges, $.ranges), $.field_names), ";"),

    enum_ranges: ($) =>
      seq(
        alias($.enum_range, $.range),
        repeat(seq(",", alias($.enum_range, $.range)))
      ),

    enum_range: ($) =>
      seq(
        optional("-"),
        $.int_lit,
        optional(seq("to", choice(seq(optional("-"), $.int_lit), "max")))
      ),

    field_names: ($) =>
      seq(
        choice($.string, $.identifier),
        repeat(seq(",", choice($.string, $.identifier)))
      ),

    // Extensions statement - extensions 1000 to max [option = value];
    extensions: ($) =>
      seq(
        "extensions",
        $.ranges,
        optional(field("options", $.field_options)),
        ";"
      ),

    // Field options
    field_options: ($) =>
      seq("[", $.field_option, repeat(seq(",", $.field_option)), "]"),

    field_option: ($) =>
      seq(field("name", $.option_name), "=", field("value", $.constant)),

    // Option name. Extension parts may appear anywhere in the path, for example
    // (foo).bar, (.pkg.foo).(pkg.bar) or features.(pb.cpp).string_type
    option_name: ($) =>
      choice(
        $.full_ident,
        seq(
          repeat(seq($.identifier, ".")),
          $._extension_name,
          repeat(seq(".", choice($.identifier, $._extension_name)))
        )
      ),

    _extension_name: ($) => seq("(", optional("."), $.full_ident, ")"),

    // Types
    type: ($) => choice($.scalar_type, $.message_type),

    scalar_type: ($) =>
      choice(
        "double",
        "float",
        "int32",
        "int64",
        "uint32",
        "uint64",
        "sint32",
        "sint64",
        "fixed32",
        "fixed64",
        "sfixed32",
        "sfixed64",
        "bool",
        "string",
        "bytes"
      ),

    message_type: ($) => choice($.full_ident, seq(".", $.full_ident)),

    key_type: ($) =>
      choice(
        "int32",
        "int64",
        "uint32",
        "uint64",
        "sint32",
        "sint64",
        "fixed32",
        "fixed64",
        "sfixed32",
        "sfixed64",
        "bool",
        "string"
      ),

    // Constants
    constant: ($) =>
      choice(
        $.full_ident,
        seq(optional(choice("+", "-")), $.int_lit),
        seq(optional(choice("+", "-")), $.float_lit),
        $.string,
        $.bool_lit,
        $.message_value,
        $.array_value
      ),

    // Array value for options like: required: ['field1', 'field2']
    array_value: ($) =>
      seq("[", optional(seq($.constant, repeat(seq(",", $.constant)))), "]"),

    // Message value (for aggregate options)
    // Based on real-world usage from grpc-gateway and other projects
    // Handles flexible syntax: optional colons, optional separators, nested blocks
    message_value: ($) =>
      choice(
        seq("{", repeat($.message_field), "}"),
        seq("<", repeat($.message_field), ">")
      ),

    message_field: ($) =>
      seq(
        // Field name: an identifier, or an extension name or Any type URL in brackets
        choice(
          $.identifier,
          seq("[", $.full_ident, optional(seq("/", $.full_ident)), "]")
        ),
        // Colon is optional in text format
        optional(":"),
        // Value
        $.constant,
        // Separator is optional (comma, semicolon, or nothing)
        optional(choice(",", ";"))
      ),

    // Identifiers
    full_ident: ($) => seq($.identifier, repeat(seq(".", $.identifier))),

    identifier: ($) => /[a-zA-Z_][a-zA-Z0-9_]*/,

    // Literals
    int_lit: ($) =>
      choice(
        /[0-9]+/, // decimal
        /0[xX][0-9a-fA-F]+/, // hexadecimal
        /0[0-7]+/ // octal
      ),

    float_lit: ($) =>
      choice(
        /[0-9]+\.[0-9]*([eE][+-]?[0-9]+)?/,
        /[0-9]+[eE][+-]?[0-9]+/,
        /\.[0-9]+([eE][+-]?[0-9]+)?/,
        "inf",
        "nan"
      ),

    bool_lit: ($) => choice("true", "false"),

    // String literals may be concatenated: "foo" "bar" 'baz'
    string: ($) => seq($.string_literal, repeat($.string_literal)),

    string_literal: ($) =>
      token(
        choice(
          seq('"', repeat(choice(/\\./, /[^"\\\n]/)), '"'),
          seq("'", repeat(choice(/\\./, /[^'\\\n]/)), "'")
        )
      ),

    // Comments
    comment: ($) =>
      token(
        choice(seq("//", /.*/), seq("/*", /[^*]*\*+([^/*][^*]*\*+)*/, "/"))
      ),

    // Empty statement
    empty_statement: ($) => ";",
  },
});
