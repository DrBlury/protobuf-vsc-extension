/**
 * Tree-sitter Parser Adapter for Protocol Buffers
 *
 * This adapter uses Tree-sitter for parsing .proto files into our AST format.
 * It provides better error recovery and more robust parsing than the custom parser.
 */

import * as fs from 'fs';
import * as path from 'path';

let TreeSitter: unknown = null;
let TreeSitterParser: unknown = null;
type Parser = { parse(input: string): Tree | null; setLanguage(lang: unknown): void };
type Tree = { rootNode: Node; delete?(): void };
type Language = unknown;
interface Point {
  row: number;
  column: number;
}
interface Node {
  type: string;
  text: string;
  startPosition: Point;
  endPosition: Point;
  childCount: number;
  child(index: number): Node | null;
  childForFieldName(name: string): Node | null;
  isMissing: boolean;
  parent: Node | null;
}

interface DeclarationName {
  name: string;
  range: Range;
}

import type {
  ProtoFile,
  SyntaxStatement,
  EditionStatement,
  PackageStatement,
  ImportStatement,
  OptionStatement,
  MessageDefinition,
  EnumDefinition,
  ServiceDefinition,
  ExtendDefinition,
  FieldDefinition,
  FieldOption,
  MapFieldDefinition,
  GroupFieldDefinition,
  OneofDefinition,
  EnumValue,
  RpcDefinition,
  ReservedStatement,
  ExtensionsStatement,
  Range,
  TypeNameRange,
  Position,
} from './ast';
import { parseFloatLiteral } from './parser';

import { MAX_FIELD_NUMBER } from './ast';
import { logger } from '../utils/logger';
import { recordOptionReferences } from './optionReferences';

let parserInstance: Parser | null = null;
let initPromise: Promise<void> | null = null;
let initializationError: Error | null = null;
let lastWasmPath: string | null = null;

/**
 * Error types for tree-sitter initialization failures
 */
export enum TreeSitterErrorType {
  MODULE_LOAD_FAILED = 'MODULE_LOAD_FAILED',
  WASM_PATH_INVALID = 'WASM_PATH_INVALID',
  WASM_FILE_NOT_FOUND = 'WASM_FILE_NOT_FOUND',
  WASM_FILE_NOT_READABLE = 'WASM_FILE_NOT_READABLE',
  TREESITTER_INIT_FAILED = 'TREESITTER_INIT_FAILED',
  LANGUAGE_LOAD_FAILED = 'LANGUAGE_LOAD_FAILED',
  PARSER_CREATION_FAILED = 'PARSER_CREATION_FAILED',
  SET_LANGUAGE_FAILED = 'SET_LANGUAGE_FAILED',
  UNKNOWN = 'UNKNOWN',
}

/**
 * Custom error class for tree-sitter initialization failures
 */
export class TreeSitterInitError extends Error {
  public readonly errorType: TreeSitterErrorType;
  public readonly originalCause?: Error;

  constructor(errorType: TreeSitterErrorType, message: string, cause?: Error) {
    super(message, cause ? { cause } : undefined);
    this.name = 'TreeSitterInitError';
    this.errorType = errorType;
    this.originalCause = cause;
  }
}

/**
 * Load the web-tree-sitter module with error handling
 */
function loadTreeSitterModule(): void {
  if (TreeSitter !== null) {
    return;
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    TreeSitter = require('web-tree-sitter');
    TreeSitterParser = (TreeSitter as { Parser: unknown }).Parser;
    logger.debug('web-tree-sitter module loaded successfully');
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    throw new TreeSitterInitError(
      TreeSitterErrorType.MODULE_LOAD_FAILED,
      `Failed to load web-tree-sitter module: ${err.message}. ` +
        'Ensure web-tree-sitter is installed: npm install web-tree-sitter',
      err
    );
  }
}

/**
 * Validate WASM file path and check existence
 */
function validateWasmPath(wasmPath: string): void {
  // Check if path is provided
  if (!wasmPath || typeof wasmPath !== 'string') {
    throw new TreeSitterInitError(
      TreeSitterErrorType.WASM_PATH_INVALID,
      `WASM path is invalid: ${wasmPath === '' ? '(empty string)' : String(wasmPath)}`
    );
  }

  // Normalize the path
  const normalizedPath = path.normalize(wasmPath);

  // Check if file exists
  try {
    if (!fs.existsSync(normalizedPath)) {
      throw new TreeSitterInitError(
        TreeSitterErrorType.WASM_FILE_NOT_FOUND,
        `WASM file not found at path: ${normalizedPath}. ` +
          'Ensure the tree-sitter grammar was built with: npm run build:tree-sitter'
      );
    }
  } catch (error) {
    if (error instanceof TreeSitterInitError) {
      throw error;
    }
    const err = error instanceof Error ? error : new Error(String(error));
    throw new TreeSitterInitError(
      TreeSitterErrorType.WASM_FILE_NOT_FOUND,
      `Failed to check WASM file existence at ${normalizedPath}: ${err.message}`,
      err
    );
  }

  // Check if file is readable
  try {
    fs.accessSync(normalizedPath, fs.constants.R_OK);
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    throw new TreeSitterInitError(
      TreeSitterErrorType.WASM_FILE_NOT_READABLE,
      `WASM file exists but is not readable at ${normalizedPath}: ${err.message}`,
      err
    );
  }

  // Validate file extension
  if (!normalizedPath.endsWith('.wasm')) {
    logger.warn(`WASM path does not have .wasm extension: ${normalizedPath}`);
  }

  logger.debug(`WASM path validated: ${normalizedPath}`);
}

/**
 * Reset the parser state (useful for testing or re-initialization)
 */
export function resetTreeSitterParser(): void {
  parserInstance = null;
  initPromise = null;
  initializationError = null;
  lastWasmPath = null;
  logger.debug('Tree-sitter parser state reset');
}

/**
 * Get the last initialization error if any
 */
export function getTreeSitterInitError(): Error | null {
  return initializationError;
}

/**
 * Initialize the Tree-sitter parser
 * This should be called once at extension activation
 *
 * @param wasmPath - Path to the tree-sitter-proto.wasm file
 * @param options - Optional configuration
 * @returns Promise that resolves when initialization is complete
 * @throws TreeSitterInitError if initialization fails
 */
export async function initTreeSitterParser(
  wasmPath: string,
  options: { retryCount?: number; retryDelayMs?: number } = {}
): Promise<void> {
  const { retryCount = 2, retryDelayMs = 100 } = options;

  // If already initialized with the same path, return immediately
  if (initPromise && lastWasmPath === wasmPath && !initializationError) {
    return initPromise;
  }

  // If there was a previous error, allow re-initialization
  if (initializationError) {
    logger.info('Re-attempting tree-sitter initialization after previous failure');
    resetTreeSitterParser();
  }

  lastWasmPath = wasmPath;

  initPromise = (async () => {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= retryCount; attempt++) {
      try {
        if (attempt > 0) {
          logger.info(`Tree-sitter initialization retry attempt ${attempt}/${retryCount}`);
          await new Promise(resolve => setTimeout(resolve, retryDelayMs * attempt));
        }

        // Step 1: Load the web-tree-sitter module
        loadTreeSitterModule();

        // Step 2: Validate the WASM path
        validateWasmPath(wasmPath);

        // Step 3: Initialize TreeSitter
        try {
          await (TreeSitterParser as { init(): Promise<void> }).init();
          logger.debug('TreeSitter.init() completed successfully');
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          throw new TreeSitterInitError(
            TreeSitterErrorType.TREESITTER_INIT_FAILED,
            `TreeSitter.init() failed: ${err.message}. ` +
              'This may indicate a problem with the web-tree-sitter installation or WASM support.',
            err
          );
        }

        // Step 4: Create parser instance
        try {
          parserInstance = new (TreeSitterParser as new () => Parser)();
          if (!parserInstance) {
            throw new Error('Parser constructor returned null/undefined');
          }
          logger.debug('Parser instance created successfully');
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          throw new TreeSitterInitError(
            TreeSitterErrorType.PARSER_CREATION_FAILED,
            `Failed to create Parser instance: ${err.message}`,
            err
          );
        }

        // Step 5: Load the language
        let Proto: Language;
        try {
          Proto = await (TreeSitter as { Language: { load(path: string): Promise<Language> } }).Language.load(wasmPath);
          if (!Proto) {
            throw new Error('Language.load returned null/undefined');
          }
          logger.debug('Proto language loaded successfully');
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          throw new TreeSitterInitError(
            TreeSitterErrorType.LANGUAGE_LOAD_FAILED,
            `Failed to load Proto language from ${wasmPath}: ${err.message}. ` +
              'The WASM file may be corrupted or incompatible. Try rebuilding with: npm run build:tree-sitter',
            err
          );
        }

        // Step 6: Set the language on the parser
        try {
          parserInstance.setLanguage(Proto);
          logger.debug('Parser language set successfully');
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          throw new TreeSitterInitError(
            TreeSitterErrorType.SET_LANGUAGE_FAILED,
            `Failed to set parser language: ${err.message}`,
            err
          );
        }

        // Success!
        initializationError = null;
        logger.info(`Tree-sitter parser initialized successfully with WASM from: ${wasmPath}`);
        return;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));

        // Log the error with full details
        if (error instanceof TreeSitterInitError) {
          logger.error(
            `Tree-sitter initialization failed (${error.errorType}): ${error.message}`,
            error.originalCause || error
          );
        } else {
          logger.error('Tree-sitter initialization failed with unexpected error:', error);
        }

        // Don't retry on validation errors (they won't succeed)
        if (error instanceof TreeSitterInitError) {
          const nonRetryableErrors = [
            TreeSitterErrorType.WASM_PATH_INVALID,
            TreeSitterErrorType.WASM_FILE_NOT_FOUND,
            TreeSitterErrorType.WASM_FILE_NOT_READABLE,
            TreeSitterErrorType.MODULE_LOAD_FAILED,
          ];
          if (nonRetryableErrors.includes(error.errorType)) {
            break;
          }
        }
      }
    }

    // All attempts failed
    initializationError = lastError;
    parserInstance = null;
    throw lastError;
  })();

  return initPromise;
}

/**
 * Check if Tree-sitter parser is initialized
 */
export function isTreeSitterInitialized(): boolean {
  return parserInstance !== null;
}

/**
 * Get the singleton parser instance
 */
function getParser(): Parser {
  if (!parserInstance) {
    throw new Error('Tree-sitter parser not initialized. Call initTreeSitterParser() first.');
  }
  return parserInstance;
}

/**
 * Convert Tree-sitter Point to our Position format
 */
function pointToPosition(point: Point): Position {
  return {
    line: point.row,
    character: point.column,
  };
}

/**
 * Convert Tree-sitter node to our Range format
 */
function nodeToRange(node: Node): Range {
  return {
    start: pointToPosition(node.startPosition),
    end: pointToPosition(node.endPosition),
  };
}

/**
 * Extract text content from a node
 */
function getText(node: Node): string {
  return node.text;
}

/**
 * Get child node by field name
 */
function getField(node: Node, fieldName: string): Node | null {
  return node.childForFieldName(fieldName);
}

/**
 * Get all children of a specific type
 */
function getChildren(node: Node, type?: string): Node[] {
  const children: Node[] = [];
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child && (!type || child.type === type)) {
      children.push(child);
    }
  }
  return children;
}

/**
 * Parse a proto file using Tree-sitter
 */
export class TreeSitterProtoParser {
  parse(content: string, _uri: string): ProtoFile {
    const parser = getParser();
    const tree = parser.parse(content);
    if (!tree) {
      throw new Error('Failed to parse proto file');
    }
    try {
      const file = this.convertToAST(tree.rootNode);
      recordOptionReferences(file, content);
      return file;
    } finally {
      // The AST contains only copied values. Release the WASM tree after each edit.
      tree.delete?.();
    }
  }

  private convertToAST(root: Node): ProtoFile {
    const file: ProtoFile = {
      type: 'file',
      range: nodeToRange(root),
      imports: [],
      options: [],
      messages: [],
      enums: [],
      services: [],
      extends: [],
      syntaxErrors: [],
    };

    this.collectSyntaxErrors(root, file);
    this.collectDeclarationNameErrors(root, file);

    for (let i = 0; i < root.childCount; i++) {
      const child = root.child(i);
      if (!child) {
        continue;
      }

      try {
        switch (child.type) {
          case 'syntax':
            file.syntax = this.parseSyntax(child);
            break;
          case 'edition':
            file.edition = this.parseEdition(child);
            break;
          case 'package':
            file.package = this.parsePackage(child);
            break;
          case 'import':
            file.imports.push(this.parseImport(child));
            break;
          case 'option':
            file.options.push(this.parseOption(child));
            break;
          case 'message':
            this.pushIfNamed(file.messages, this.parseMessage(child));
            break;
          case 'enum':
            this.pushIfNamed(file.enums, this.parseEnum(child));
            break;
          case 'service':
            this.pushIfNamed(file.services, this.parseService(child));
            break;
          case 'extend':
            file.extends.push(this.parseExtend(child));
            break;
        }
      } catch (error) {
        // Log but continue parsing - Tree-sitter provides error recovery
        logger.error(`Error parsing ${child.type} at line ${child.startPosition.row}:`, error);
      }
    }

    return file;
  }

  private findErrorNodes(node: Node, errors: Node[] = []): Node[] {
    if (node.type === 'ERROR' || node.isMissing) {
      errors.push(node);
    }
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child) {
        this.findErrorNodes(child, errors);
      }
    }
    return errors;
  }

  private collectSyntaxErrors(root: Node, file: ProtoFile): void {
    const errorNodes = this.findErrorNodes(root);
    for (const errorNode of errorNodes) {
      if (errorNode.isMissing) {
        const parent = errorNode.parent;
        const message = parent
          ? `Syntax error: missing '${errorNode.type}' in ${parent.type}`
          : `Syntax error: missing '${errorNode.type}'`;
        file.syntaxErrors?.push({
          range: nodeToRange(errorNode),
          message,
        });
      } else {
        file.syntaxErrors?.push({
          range: nodeToRange(errorNode),
          message: `Syntax error: unexpected "${errorNode.text}"`,
        });
      }
    }
  }

  private collectDeclarationNameErrors(root: Node, file: ProtoFile): void {
    const visit = (node: Node): void => {
      if ((node.type === 'message' || node.type === 'enum' || node.type === 'service') && node.childCount > 0) {
        if (!this.getDeclarationName(node, node.type)) {
          file.syntaxErrors?.push({
            range: this.rangeFromOffsets(node, getText(node), 0, node.type.length),
            message: `Syntax error: missing ${node.type} name`,
          });
        }
      }

      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child) {
          visit(child);
        }
      }
    };

    visit(root);
  }

  private pushIfNamed<T extends { name: string }>(collection: T[], node: T): void {
    if (node.name) {
      collection.push(node);
    }
  }

  private getDeclarationName(node: Node, keyword: 'message' | 'enum' | 'service'): DeclarationName | null {
    const text = getText(node);
    const headerWithoutComments = this.stripDeclarationComments(text).split('{', 1)[0]!;
    const match = headerWithoutComments.match(
      new RegExp(`^\\s*(?:(?:export|local)\\s+)?${keyword}\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*$`)
    );
    const name = match?.[1];

    if (!name) {
      return null;
    }

    const nameNode = getField(node, 'name');
    if (nameNode && getText(nameNode) === name) {
      return {
        name,
        range: nodeToRange(nameNode),
      };
    }

    const keywordOffset = text.indexOf(keyword);
    const nameOffset = text.indexOf(name, keywordOffset >= 0 ? keywordOffset + keyword.length : 0);
    return {
      name,
      range: nameOffset >= 0 ? this.rangeFromOffsets(node, text, nameOffset, name.length) : nodeToRange(node),
    };
  }

  private stripDeclarationComments(text: string): string {
    return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\r\n]*/g, ' ');
  }

  /** Type name as referenced, without the whitespace and comments allowed around its dots. */
  private getTypeName(node: Node): string {
    return this.stripDeclarationComments(getText(node)).replace(/\s+/g, '');
  }

  private getTypeRange(node: Node): TypeNameRange {
    const range: TypeNameRange = nodeToRange(node);
    if (/\s|\//.test(node.text)) {
      // Capture the grammar's identifier tokens, excluding dots and comments.
      // Tree-sitter nodes cannot be retained after the parse tree is released.
      const identifiers: Range[] = [];
      const visit = (part: Node): void => {
        if (part.type === 'identifier') {
          identifiers.push(nodeToRange(part));
        } else {
          getChildren(part).forEach(visit);
        }
      };
      visit(node);
      range.identifiers = identifiers;
    }
    return range;
  }

  private parseSyntax(node: Node): SyntaxStatement {
    const text = getText(node);
    const version = text.includes('proto2') ? 'proto2' : 'proto3';

    return {
      type: 'syntax',
      version,
      range: nodeToRange(node),
    };
  }

  private parseEdition(node: Node): EditionStatement {
    const text = getText(node);
    const match = text.match(/edition\s*=\s*["']?([^"';]+)["']?/);
    const edition = match?.[1] ?? '2023';

    return {
      type: 'edition',
      edition,
      range: nodeToRange(node),
    };
  }

  private parsePackage(node: Node): PackageStatement {
    const nameNode = getField(node, 'name');
    const name = nameNode ? this.getTypeName(nameNode) : '';

    return {
      type: 'package',
      name,
      range: nodeToRange(node),
    };
  }

  private parseImport(node: Node): ImportStatement {
    const pathNode = getField(node, 'path');
    const fallback = pathNode
      ? null
      : getText(node).match(/^import\s+(?:(weak|public)\s+)?(?:option\s+)?["']([^"']*)["']/);
    const path = pathNode ? getText(pathNode).slice(1, -1) : (fallback?.[2] ?? '');
    const modifier = getField(node, 'modifier')?.text ?? fallback?.[1];

    return {
      type: 'import',
      path,
      modifier: modifier === 'weak' || modifier === 'public' ? modifier : undefined,
      range: nodeToRange(node),
    };
  }

  private parseOption(node: Node): OptionStatement {
    const nameNode = getField(node, 'name');
    const valueNode = getField(node, 'value');
    const fallback = nameNode && valueNode ? null : getText(node).match(/^option\b\s*([^=]+)=([\s\S]*);$/);
    const name = this.stripDeclarationComments(nameNode?.text ?? fallback?.[1] ?? '').replace(/\s+/g, '');
    const valueText = (valueNode?.text ?? fallback?.[2] ?? '').trim();

    const value = this.parseOptionValue(valueText);

    return {
      type: 'option',
      name,
      value,
      range: nodeToRange(node),
    };
  }

  private parseMessage(node: Node): MessageDefinition {
    const declarationName = this.getDeclarationName(node, 'message');
    const name = declarationName?.name ?? '';
    const bodyNode = getField(node, 'body');

    const message: MessageDefinition = {
      type: 'message',
      name,
      nameRange: declarationName?.range ?? nodeToRange(node),
      range: nodeToRange(node),
      fields: [],
      nestedMessages: [],
      nestedEnums: [],
      oneofs: [],
      options: [],
      reserved: [],
      extensions: [],
      maps: [],
      groups: [],
    };

    this.parseMessageBody(bodyNode, message);
    return message;
  }

  private parseMessageBody(bodyNode: Node | null, message: MessageDefinition | GroupFieldDefinition): void {
    if (bodyNode) {
      for (let i = 0; i < bodyNode.childCount; i++) {
        const child = bodyNode.child(i);
        if (!child) {
          continue;
        }

        try {
          switch (child.type) {
            case 'field':
              // parseField may return multiple fields if Tree-sitter over-captured
              message.fields.push(...this.parseFields(child));
              break;
            case 'map_field':
              message.maps.push(this.parseMapField(child));
              break;
            case 'oneof':
              message.oneofs.push(this.parseOneof(child));
              // A group also declares a message type, which belongs to the
              // scope that encloses the oneof.
              message.groups.push(...getChildren(child, 'group').map(group => this.parseGroup(group)));
              break;
            case 'option':
              message.options.push(this.parseOption(child));
              break;
            case 'reserved':
              message.reserved.push(this.parseReserved(child));
              break;
            case 'extensions':
              message.extensions.push(this.parseExtensions(child));
              break;
            case 'message':
              this.pushIfNamed(message.nestedMessages, this.parseMessage(child));
              break;
            case 'enum':
              this.pushIfNamed(message.nestedEnums, this.parseEnum(child));
              break;
            case 'group':
              message.groups.push(this.parseGroup(child));
              break;
            case 'extend':
              (message.extends ??= []).push(this.parseExtend(child));
              break;
          }
        } catch (error) {
          logger.error(`Error parsing message child ${child.type}:`, error);
        }
      }
    }
  }

  /**
   * Parse field(s) from a Tree-sitter node.
   * Tree-sitter sometimes over-captures multiple fields into one node,
   * so this method extracts all fields from the text.
   */
  private parseFields(node: Node): FieldDefinition[] {
    if (getField(node, 'name') && getField(node, 'type') && getField(node, 'number')) {
      return [this.parseField(node)];
    }
    const text = getText(node);
    const fields: FieldDefinition[] = [];

    // Global regex to find all field definitions in the text
    // Pattern: [modifier] type name = number (without options - we extract those separately)
    // NOTE: Modifier group uses word boundary (\b) to prevent "RepeatedRules" from matching as modifier "Repeated" + type "Rules"
    const fieldRegex =
      /(?:(optional|required|repeated)\s+)?(\.?\w+(?:\.\w+)*)\s+(\w+)\s*=\s*(?:\/\/[^\r\n]*)?\s*(0x[0-9a-fA-F]+|\d+)/gi;

    let match;
    while ((match = fieldRegex.exec(text)) !== null) {
      const modifier = match[1] as 'optional' | 'required' | 'repeated' | undefined;
      const fieldType = match[2] || 'string';
      const name = match[3] || '';
      const numberStr = match[4] || '0';
      const number = numberStr.toLowerCase().startsWith('0x') ? parseInt(numberStr, 16) : parseInt(numberStr, 10);

      // Extract options using bracket matching
      const matchEnd = match.index + match[0].length;
      const restOfText = text.slice(matchEnd);
      const optionsStr = this.extractFieldOptions(restOfText);

      // Calculate base range for options - find where options start in the text
      let optionsBaseRange: Range | undefined;
      if (optionsStr) {
        const optionsOffset = matchEnd + restOfText.indexOf(optionsStr);
        const textBeforeOptions = text.slice(0, optionsOffset);
        const newlinesBefore = (textBeforeOptions.match(/\n/g) || []).length;
        const lastNewlineBefore = textBeforeOptions.lastIndexOf('\n');
        const startChar =
          lastNewlineBefore === -1 ? node.startPosition.column + optionsOffset : optionsOffset - lastNewlineBefore - 1;
        optionsBaseRange = {
          start: { line: node.startPosition.row + newlinesBefore, character: startChar },
          end: { line: node.startPosition.row + newlinesBefore, character: startChar },
        };
      }

      // Parse field options if present
      let options = optionsStr ? this.parseFieldOptionsFromString(optionsStr, optionsBaseRange) : undefined;
      // Convert empty array to undefined for consistency
      if (options && options.length === 0) {
        options = undefined;
      }

      // Update regex lastIndex to skip past the options we just parsed
      if (optionsStr) {
        fieldRegex.lastIndex = matchEnd + text.slice(matchEnd).indexOf(optionsStr) + optionsStr.length;
      }

      const matchText = match[0] ?? '';
      const matchIndex = match.index ?? 0;
      const typeOffsetInMatch = matchText.indexOf(fieldType);
      const nameOffsetInMatch = matchText.indexOf(name, typeOffsetInMatch + fieldType.length);
      const typeOffset = typeOffsetInMatch >= 0 ? matchIndex + typeOffsetInMatch : matchIndex;
      const nameOffset = nameOffsetInMatch >= 0 ? matchIndex + nameOffsetInMatch : matchIndex;

      const fieldTypeRange = this.rangeFromOffsets(node, text, typeOffset, fieldType.length);
      const nameRange = this.rangeFromOffsets(node, text, nameOffset, name.length);

      fields.push({
        type: 'field',
        modifier,
        fieldType,
        fieldTypeRange,
        name,
        nameRange,
        number,
        options,
        range: nodeToRange(node),
      });
    }

    // Fallback to single field parsing if regex didn't match
    if (fields.length === 0) {
      fields.push(this.parseField(node));
    }

    return fields;
  }

  private parseField(node: Node): FieldDefinition {
    const nameNode = getField(node, 'name');
    const typeNode = getField(node, 'type');
    const numberNode = getField(node, 'number');
    if (nameNode && typeNode && numberNode) {
      const modifierNode = getField(node, 'modifier');
      const optionsNode = getField(node, 'options');
      const options = optionsNode
        ? this.parseFieldOptionsFromString(getText(optionsNode), nodeToRange(optionsNode))
        : undefined;
      return {
        type: 'field',
        modifier: modifierNode ? (getText(modifierNode) as FieldDefinition['modifier']) : undefined,
        fieldType: this.getTypeName(typeNode),
        fieldTypeRange: this.getTypeRange(typeNode),
        name: getText(nameNode),
        nameRange: nodeToRange(nameNode),
        number: this.parseIntegerLiteral(getText(numberNode)),
        options: options?.length ? options : undefined,
        range: nodeToRange(node),
      };
    }
    const text = getText(node);
    // Multi-line aware regex to capture field definitions
    // Handles: [modifier] type name = [// comment] number [// comment] [options];
    // Type can be: simple (int32), qualified (foo.bar), or absolute (.foo.bar)
    // IMPORTANT: hex pattern must come FIRST in alternation to match before decimal captures the leading 0
    // Note: /i flag needed for case-insensitive hex matching (0x vs 0X)
    // Allows optional comment after = and before number (handles multi-line fields with comments)
    // NOTE: Modifier group requires whitespace after to prevent "RepeatedRules" from matching as modifier "Repeated" + type "Rules"
    const match = text.match(
      /(?:(optional|required|repeated)\s+)?(\.?\w+(?:\.\w+)*)\s+(\w+)\s*=\s*(?:\/\/[^\r\n]*)?\s*(0x[0-9a-fA-F]+|\d+)/i
    );

    if (!match) {
      return {
        type: 'field',
        fieldType: 'string',
        fieldTypeRange: nodeToRange(node),
        name: '',
        nameRange: nodeToRange(node),
        number: 0,
        range: nodeToRange(node),
      };
    }

    const modifier = match[1] as 'optional' | 'required' | 'repeated' | undefined;
    const fieldType = match[2] || 'string';
    const name = match[3] || '';
    const numberStr = match[4] || '0';
    const number =
      numberStr.startsWith('0x') || numberStr.startsWith('0X') ? parseInt(numberStr, 16) : parseInt(numberStr, 10);

    // Extract options using bracket matching instead of regex
    // Find where the field number match ends
    const matchEnd = (match.index || 0) + match[0].length;
    const restOfText = text.slice(matchEnd);
    const optionsStr = this.extractFieldOptions(restOfText);

    // Calculate base range for options
    let optionsBaseRange: Range | undefined;
    if (optionsStr) {
      const optionsOffset = matchEnd + restOfText.indexOf(optionsStr);
      const textBeforeOptions = text.slice(0, optionsOffset);
      const newlinesBefore = (textBeforeOptions.match(/\n/g) || []).length;
      const lastNewlineBefore = textBeforeOptions.lastIndexOf('\n');
      const startChar =
        lastNewlineBefore === -1 ? node.startPosition.column + optionsOffset : optionsOffset - lastNewlineBefore - 1;
      optionsBaseRange = {
        start: { line: node.startPosition.row + newlinesBefore, character: startChar },
        end: { line: node.startPosition.row + newlinesBefore, character: startChar },
      };
    }

    // Parse field options if present
    const options = optionsStr ? this.parseFieldOptionsFromString(optionsStr, optionsBaseRange) : undefined;

    const matchText = match[0] ?? '';
    const matchIndex = match.index ?? 0;
    const typeOffsetInMatch = matchText.indexOf(fieldType);
    const nameOffsetInMatch = matchText.indexOf(name, typeOffsetInMatch + fieldType.length);
    const typeOffset = typeOffsetInMatch >= 0 ? matchIndex + typeOffsetInMatch : matchIndex;
    const nameOffset = nameOffsetInMatch >= 0 ? matchIndex + nameOffsetInMatch : matchIndex;

    return {
      type: 'field',
      modifier,
      fieldType,
      fieldTypeRange: this.rangeFromOffsets(node, text, typeOffset, fieldType.length),
      name,
      nameRange: this.rangeFromOffsets(node, text, nameOffset, name.length),
      number,
      options,
      range: nodeToRange(node),
    };
  }

  private rangeFromOffsets(node: Node, text: string, startOffset: number, length: number): Range {
    const start = this.offsetToPosition(node, text, startOffset);
    const end = this.offsetToPosition(node, text, startOffset + length);
    return { start, end };
  }

  private offsetToPosition(node: Node, text: string, offset: number): Position {
    const clampedOffset = Math.max(0, Math.min(offset, text.length));
    const before = text.slice(0, clampedOffset);
    const newlineMatches = before.match(/\n/g);
    const lineDelta = newlineMatches ? newlineMatches.length : 0;
    const lastNewline = before.lastIndexOf('\n');
    const character = lineDelta === 0 ? node.startPosition.column + clampedOffset : clampedOffset - (lastNewline + 1);

    return {
      line: node.startPosition.row + lineDelta,
      character,
    };
  }

  /**
   * Extract field options from text using bracket matching.
   * Finds the first [...] block, properly handling nested brackets, strings, and braces.
   */
  private extractFieldOptions(text: string): string | null {
    // Skip whitespace and comments to find the opening bracket
    let i = 0;
    while (i < text.length) {
      // Skip whitespace
      if (/\s/.test(text[i]!)) {
        i++;
        continue;
      }
      // Skip single-line comments
      if (text[i] === '/' && text[i + 1] === '/') {
        while (i < text.length && text[i] !== '\n') {
          i++;
        }
        continue;
      }
      // Found the start
      break;
    }

    // If we hit a semicolon or end before finding '[', no options
    if (i >= text.length || text[i] === ';') {
      return null;
    }

    // Must start with '['
    if (text[i] !== '[') {
      return null;
    }

    const start = i;
    let depth = 0;
    let inString = false;
    let stringChar = '';

    while (i < text.length) {
      const char = text[i]!;

      if (inString) {
        if (char === '\\') {
          i++; // Skip the escaped character
        } else if (char === stringChar) {
          inString = false;
        }
        i++;
        continue;
      }

      if (char === '"' || char === "'") {
        inString = true;
        stringChar = char;
        i++;
        continue;
      }

      if (char === '[' || char === '(' || char === '{') {
        depth++;
      } else if (char === ']' || char === ')' || char === '}') {
        depth--;
        if (depth === 0 && char === ']') {
          // Found the closing bracket
          return text.slice(start, i + 1);
        }
      }

      i++;
    }

    return null;
  }

  /**
   * Parse field options from a string like "[deprecated = true, json_name = \"foo\"]"
   * @param optionsStr The options string including brackets
   * @param baseRange Optional base range to calculate option positions from
   */
  private parseFieldOptionsFromString(optionsStr: string, baseRange?: Range): FieldOption[] {
    const options: FieldOption[] = [];

    // Remove surrounding brackets
    const inner = optionsStr.slice(1, -1).trim();
    if (!inner) {
      return options;
    }

    // Split by comma, but be careful with nested structures
    const parts = this.splitFieldOptions(inner);

    let nextOffset = 1;
    for (const part of parts) {
      // Repeated options may be identical, or even appear inside an earlier string.
      const optionIdx = optionsStr.indexOf(part.trim(), nextOffset);
      nextOffset = optionIdx + part.trim().length;
      // Strip comments from the part before parsing
      const strippedPart = this.stripComments(part);
      const trimmed = strippedPart.trim();
      if (!trimmed) {
        continue;
      }

      // Match option patterns: name = value or (name).path = value
      // Pattern breakdown:
      // - \([^()]+\) : extension part like (custom.option)
      // - \w+ : simple part like deprecated or json_name
      // Parts are joined by dots in any order, like features.(pb.cpp).string_type
      // Use [\s\S] instead of . to match newlines in multi-line values
      const optMatch = trimmed.match(/^((?:\([^()]+\)|\w+)(?:\s*\.\s*(?:\([^()]+\)|\w+))*)\s*=\s*([\s\S]+)$/);
      if (optMatch) {
        const name = optMatch[1]!.replace(/\s+/g, '');
        const value = this.parseOptionValue(optMatch[2]!);

        // Calculate proper range for this option if baseRange is provided
        let optRange: Range = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
        if (baseRange) {
          // Find the position of this option in the original optionsStr
          if (optionIdx !== -1) {
            // Calculate offset from the base range
            // Count newlines and chars to get the start position
            const beforeOption = optionsStr.slice(0, optionIdx);
            const newlines = (beforeOption.match(/\n/g) || []).length;
            const lastNewline = beforeOption.lastIndexOf('\n');
            const startChar = lastNewline === -1 ? baseRange.start.character + optionIdx : optionIdx - lastNewline - 1;
            const startLine = baseRange.start.line + newlines;

            // Calculate end position
            const optionText = part.trim();
            const optNewlines = (optionText.match(/\n/g) || []).length;
            const optLastNewline = optionText.lastIndexOf('\n');
            const endChar = optNewlines > 0 ? optionText.length - optLastNewline - 1 : startChar + optionText.length;
            const endLine = startLine + optNewlines;

            optRange = {
              start: { line: startLine, character: startChar },
              end: { line: endLine, character: endChar },
            };
          }
        }

        options.push({
          type: 'field_option',
          name,
          value,
          range: optRange,
        });
      }
    }

    return options;
  }

  private parseOptionValue(source: string): string | number | boolean {
    const text = source.trim();
    if (text === 'true' || text === 'false') {
      return text === 'true';
    }
    if (/^[+-]?\s*(?:\.?\d[\w.+-]*|inf|nan)$/.test(text)) {
      return parseFloatLiteral(text.replace(/\s+/g, ''));
    }
    if (text.startsWith('"') || text.startsWith("'")) {
      return this.parseStringConcatenation(this.stripComments(text));
    }
    // Keep identifiers, enum values and aggregates as written
    return text;
  }

  /**
   * Parse and concatenate adjacent string literals per protobuf spec
   * Handles: "foo" "bar" 'baz' -> "foobarbaz"
   */
  private parseStringConcatenation(valueStr: string): string {
    const result: string[] = [];
    let remaining = valueStr;

    while (remaining.length > 0) {
      remaining = remaining.trim();
      if (remaining.length === 0) {
        break;
      }

      // Match a single-quoted or double-quoted string
      const match = remaining.match(/^(["'])((?:[^\\]|\\.)*?)\1/s);
      if (match) {
        // Extract the string content (without quotes)
        result.push(match[2]!);
        remaining = remaining.slice(match[0].length);
      } else {
        // No more string literals - shouldn't happen for valid input
        break;
      }
    }

    return result.join('');
  }

  /**
   * Strip comments from a string while preserving string literals
   */
  private stripComments(str: string): string {
    let result = '';
    let inString = false;
    let stringChar = '';
    let inBlockComment = false;
    let inLineComment = false;

    for (let i = 0; i < str.length; i++) {
      const char = str[i]!;
      const nextChar = i + 1 < str.length ? str[i + 1] : '';

      // Handle block comment
      if (inBlockComment) {
        if (char === '*' && nextChar === '/') {
          inBlockComment = false;
          i++; // Skip the '/'
        }
        continue;
      }

      // Handle line comment
      if (inLineComment) {
        if (char === '\n') {
          inLineComment = false;
          result += char;
        }
        continue;
      }

      // Handle string content
      if (inString) {
        result += char;
        if (char === '\\' && nextChar) {
          result += nextChar;
          i++; // Skip the escaped character
        } else if (char === stringChar) {
          inString = false;
        }
        continue;
      }

      // Check for comment start
      if (char === '/') {
        if (nextChar === '*') {
          inBlockComment = true;
          i++; // Skip the '*'
          continue;
        } else if (nextChar === '/') {
          inLineComment = true;
          i++; // Skip the second '/'
          continue;
        }
      }

      // Check for string start
      if (char === '"' || char === "'") {
        inString = true;
        stringChar = char;
      }

      result += char;
    }

    return result;
  }

  /**
   * Split field options by comma, handling nested brackets and comments
   */
  private splitFieldOptions(str: string): string[] {
    const parts: string[] = [];
    let current = '';
    let depth = 0;
    let inString = false;
    let stringChar = '';
    let inBlockComment = false;
    let inLineComment = false;

    for (let i = 0; i < str.length; i++) {
      const char = str[i]!;
      const nextChar = i + 1 < str.length ? str[i + 1] : '';

      // Handle block comment end
      if (inBlockComment) {
        current += char;
        if (char === '*' && nextChar === '/') {
          current += nextChar;
          i++; // Skip the '/'
          inBlockComment = false;
        }
        continue;
      }

      // Handle line comment end
      if (inLineComment) {
        current += char;
        if (char === '\n') {
          inLineComment = false;
        }
        continue;
      }

      // Handle string content
      if (inString) {
        current += char;
        if (char === '\\' && nextChar) {
          current += nextChar;
          i++; // Skip the escaped character
        } else if (char === stringChar) {
          inString = false;
        }
        continue;
      }

      // Check for comment start
      if (char === '/') {
        if (nextChar === '*') {
          inBlockComment = true;
          current += char + nextChar;
          i++; // Skip the '*'
          continue;
        } else if (nextChar === '/') {
          inLineComment = true;
          current += char + nextChar;
          i++; // Skip the second '/'
          continue;
        }
      }

      // Check for string start
      if (char === '"' || char === "'") {
        inString = true;
        stringChar = char;
        current += char;
      } else if (char === '[' || char === '(' || char === '{') {
        depth++;
        current += char;
      } else if (char === ']' || char === ')' || char === '}') {
        depth--;
        current += char;
      } else if (char === ',' && depth === 0) {
        parts.push(current);
        current = '';
      } else {
        current += char;
      }
    }

    if (current) {
      parts.push(current);
    }

    return parts;
  }

  private parseIntegerLiteral(value: string): number {
    const sign = value.trim().startsWith('-') ? -1 : 1;
    const unsigned = value.trim().replace(/^[+-]\s*/, '');
    const radix = /^0x/i.test(unsigned) ? 16 : /^0[0-7]+$/.test(unsigned) ? 8 : 10;
    return sign * parseInt(unsigned, radix);
  }

  private parseMapField(node: Node): MapFieldDefinition {
    const nameNode = getField(node, 'name');
    const keyNode = getField(node, 'key_type');
    const valueNode = getField(node, 'value_type');
    const numberNode = getField(node, 'number');
    if (nameNode && keyNode && valueNode && numberNode) {
      const optionsNode = getField(node, 'options');
      return {
        type: 'map',
        options: optionsNode
          ? this.parseFieldOptionsFromString(getText(optionsNode), nodeToRange(optionsNode))
          : undefined,
        keyType: getText(keyNode),
        valueType: this.getTypeName(valueNode),
        valueTypeRange: this.getTypeRange(valueNode),
        name: getText(nameNode),
        nameRange: nodeToRange(nameNode),
        number: this.parseIntegerLiteral(getText(numberNode)),
        range: nodeToRange(node),
      };
    }
    const text = getText(node);
    // Handle both decimal and hex field numbers in map fields
    // IMPORTANT: hex pattern must come FIRST in alternation to match before decimal captures the leading 0
    const match = text.match(/map<\s*(\w+)\s*,\s*(\w+(?:\.\w+)*)\s*>\s+(\w+)\s*=\s*(0x[0-9a-fA-F]+|\d+)/i);

    if (!match) {
      return {
        type: 'map',
        keyType: 'string',
        valueType: 'string',
        valueTypeRange: nodeToRange(node),
        name: '',
        nameRange: nodeToRange(node),
        number: 0,
        range: nodeToRange(node),
      };
    }

    const keyType = match[1] || 'string';
    const valueType = match[2] || 'string';
    const name = match[3] || '';
    const numberStr = match[4] || '0';
    const number = numberStr.toLowerCase().startsWith('0x') ? parseInt(numberStr, 16) : parseInt(numberStr, 10);

    return {
      type: 'map',
      keyType,
      valueType,
      valueTypeRange: this.rangeFromOffsets(node, text, text.indexOf(valueType, text.indexOf(',')), valueType.length),
      name,
      nameRange: this.rangeFromOffsets(node, text, text.indexOf(name, text.indexOf('>')), name.length),
      number,
      range: nodeToRange(node),
    };
  }

  private parseOneof(node: Node): OneofDefinition {
    const nameNode = getField(node, 'name');
    const name = nameNode ? getText(nameNode) : '';

    const oneof: OneofDefinition = {
      type: 'oneof',
      options: getChildren(node, 'option').map(option => this.parseOption(option)),
      name,
      nameRange: nameNode ? nodeToRange(nameNode) : nodeToRange(node),
      fields: [],
      range: nodeToRange(node),
    };

    const fields = getChildren(node, 'oneof_field');
    for (const fieldNode of fields) {
      oneof.fields.push(this.parseField(fieldNode));
    }

    return oneof;
  }

  private parseGroup(node: Node): GroupFieldDefinition {
    const text = getText(node);
    const match = text.match(/(?:(optional|required|repeated)\s+)?group\s+(\w+)\s*=\s*(0[xX][\da-fA-F]+|\d+)/);
    const nameNode = getField(node, 'name');
    const name = nameNode?.text ?? match?.[2] ?? '';
    const optionsNode = getField(node, 'options');
    const fieldOptions = optionsNode
      ? this.parseFieldOptionsFromString(getText(optionsNode), nodeToRange(optionsNode))
      : [];
    const group: GroupFieldDefinition = {
      type: 'group',
      modifier: (getField(node, 'modifier')?.text ?? match?.[1]) as GroupFieldDefinition['modifier'],
      name,
      nameRange: nameNode
        ? nodeToRange(nameNode)
        : this.rangeFromOffsets(node, text, text.indexOf(name, text.indexOf('group') + 5), name.length),
      number: this.parseIntegerLiteral(getField(node, 'number')?.text ?? match?.[3] ?? '0'),
      ...(fieldOptions.length && { fieldOptions }),
      fields: [],
      nestedMessages: [],
      nestedEnums: [],
      oneofs: [],
      options: [],
      reserved: [],
      extensions: [],
      maps: [],
      groups: [],
      range: nodeToRange(node),
    };
    this.parseMessageBody(getChildren(node, 'message_body')[0] ?? null, group);
    return group;
  }

  private parseEnum(node: Node): EnumDefinition {
    const declarationName = this.getDeclarationName(node, 'enum');
    const name = declarationName?.name ?? '';
    const bodyNode = getField(node, 'body');

    const enumDef: EnumDefinition = {
      type: 'enum',
      name,
      nameRange: declarationName?.range ?? nodeToRange(node),
      values: [],
      options: [],
      reserved: [],
      range: nodeToRange(node),
    };

    if (bodyNode) {
      for (let i = 0; i < bodyNode.childCount; i++) {
        const child = bodyNode.child(i);
        if (!child) {
          continue;
        }

        try {
          switch (child.type) {
            case 'enum_field':
              enumDef.values.push(this.parseEnumValue(child));
              break;
            case 'option':
              enumDef.options.push(this.parseOption(child));
              break;
            case 'reserved':
              enumDef.reserved.push(this.parseReserved(child, 2147483647));
              break;
          }
        } catch (error) {
          logger.error(`Error parsing enum child ${child.type}:`, error);
        }
      }
    }

    return enumDef;
  }

  private parseEnumValue(node: Node): EnumValue {
    const nameNode = getField(node, 'name');
    const children = getChildren(node);
    // For negative values the grammar puts the sign and magnitude in two
    // separate children. The first "number" field alone would just be "-".
    const magnitude = children.find(child => child.type === 'int_lit');
    if (nameNode && magnitude) {
      const options = getField(node, 'options');
      const sign = children.some(child => child.type === '-') ? -1 : 1;
      return {
        type: 'enum_value',
        name: nameNode.text,
        nameRange: nodeToRange(nameNode),
        number: sign * this.parseIntegerLiteral(magnitude.text),
        options: options ? this.parseFieldOptionsFromString(options.text, nodeToRange(options)) : undefined,
        range: nodeToRange(node),
      };
    }

    // Fallback when the parser only recovered the declaration text.
    const text = getText(node);
    // Match enum value with optional hex number and options
    // Pattern: NAME = [-]number [options];
    const match = text.match(/(\w+)\s*=\s*(-?(?:0x[0-9a-fA-F]+|\d+))(?:\s*(\[[\s\S]*?\]))?/i);

    if (!match) {
      return {
        type: 'enum_value',
        name: '',
        nameRange: nodeToRange(node),
        number: 0,
        range: nodeToRange(node),
      };
    }

    const name = match[1] ?? '';
    const numberStr = match[2] ?? '0';
    const number = this.parseIntegerLiteral(numberStr);

    // Parse options if present
    const optionsStr = match[3];
    let optionsBaseRange: Range | undefined;
    if (optionsStr) {
      const optionsIdx = text.indexOf(optionsStr);
      const textBeforeOptions = text.slice(0, optionsIdx);
      const newlinesBefore = (textBeforeOptions.match(/\n/g) || []).length;
      const lastNewlineBefore = textBeforeOptions.lastIndexOf('\n');
      const startChar =
        lastNewlineBefore === -1 ? node.startPosition.column + optionsIdx : optionsIdx - lastNewlineBefore - 1;
      optionsBaseRange = {
        start: { line: node.startPosition.row + newlinesBefore, character: startChar },
        end: { line: node.startPosition.row + newlinesBefore, character: startChar },
      };
    }
    const options = optionsStr ? this.parseFieldOptionsFromString(optionsStr, optionsBaseRange) : undefined;

    return {
      type: 'enum_value',
      name,
      nameRange: nameNode ? nodeToRange(nameNode) : this.rangeFromOffsets(node, text, text.indexOf(name), name.length),
      number,
      options,
      range: nodeToRange(node),
    };
  }

  private parseService(node: Node): ServiceDefinition {
    const declarationName = this.getDeclarationName(node, 'service');
    const name = declarationName?.name ?? '';

    const service: ServiceDefinition = {
      type: 'service',
      name,
      nameRange: declarationName?.range ?? nodeToRange(node),
      rpcs: [],
      options: getChildren(node, 'option').map(option => this.parseOption(option)),
      range: nodeToRange(node),
    };

    const rpcNodes = getChildren(node, 'rpc');
    for (const rpcNode of rpcNodes) {
      try {
        service.rpcs.push(this.parseRpc(rpcNode));
      } catch (error) {
        logger.error('Error parsing RPC:', error);
      }
    }

    return service;
  }

  private parseRpc(node: Node): RpcDefinition {
    const nameNode = getField(node, 'name');
    const requestNode = getField(node, 'request_type');
    const responseNode = getField(node, 'response_type');
    const children = getChildren(node);
    const nodeRange = nodeToRange(node);
    const text = getText(node);
    // Fallback for incomplete trees without named fields.
    const match =
      nameNode && requestNode && responseNode
        ? null
        : text.match(
            /rpc\s+([A-Za-z_]\w*)\s*\(\s*(stream\s+)?(\.?[\w.]+)\s*\)\s*returns\s*\(\s*(stream\s+)?(\.?[\w.]+)\s*\)/
          );
    const name = nameNode?.text ?? match?.[1] ?? '';
    const requestType = requestNode ? this.getTypeName(requestNode) : (match?.[3] ?? '');
    const responseType = responseNode ? this.getTypeName(responseNode) : (match?.[5] ?? '');
    const returnsIndex = children.findIndex(child => child.type === 'returns');
    const requestStreaming =
      returnsIndex < 0 ? !!match?.[2] : children.slice(0, returnsIndex).some(child => child.type === 'stream');
    const responseStreaming =
      returnsIndex < 0 ? !!match?.[4] : children.slice(returnsIndex).some(child => child.type === 'stream');
    const tokenRange = (value: string, from: number): Range => {
      const offset = value ? text.indexOf(value, from) : -1;
      return offset < 0 ? nodeRange : this.rangeFromOffsets(node, text, offset, value.length);
    };
    const nameRange = nameNode ? nodeToRange(nameNode) : tokenRange(name, 3);
    const requestTypeRange = requestNode
      ? this.getTypeRange(requestNode)
      : tokenRange(requestType, text.indexOf('(') + 1);
    const responseTypeRange = responseNode
      ? this.getTypeRange(responseNode)
      : tokenRange(responseType, text.indexOf('(', text.indexOf('returns')) + 1);

    return {
      type: 'rpc',
      name,
      nameRange,
      requestType,
      requestTypeRange,
      responseType,
      responseTypeRange,
      requestStreaming,
      responseStreaming,
      options: children.filter(child => child.type === 'option').map(option => this.parseOption(option)),
      // Backward compatibility
      inputType: requestType,
      inputTypeRange: requestTypeRange,
      outputType: responseType,
      outputTypeRange: responseTypeRange,
      inputStream: requestStreaming,
      outputStream: responseStreaming,
      range: nodeRange,
    };
  }

  private parseExtend(node: Node): ExtendDefinition {
    const text = getText(node);
    const typeNode = getField(node, 'type');
    const match = text.match(/extend\s+(\.?\w+(?:\.\w+)*)/);
    const extendType = (typeNode ? this.getTypeName(typeNode) : match?.[1]) ?? '';
    const extendTypeRange = typeNode ? this.getTypeRange(typeNode) : nodeToRange(node);

    const extendDef: ExtendDefinition = {
      type: 'extend',
      extendType,
      extendTypeRange,
      fields: [],
      groups: [],
      // Backward compatibility
      messageName: extendType,
      messageNameRange: extendTypeRange,
      range: nodeToRange(node),
    };

    for (const child of getChildren(node)) {
      if (child.type === 'field') {
        extendDef.fields.push(...this.parseFields(child));
      } else if (child.type === 'group') {
        extendDef.groups.push(this.parseGroup(child));
      }
    }

    return extendDef;
  }

  private parseRanges(text: string, max: number): ReservedStatement['ranges'] {
    const ranges: ReservedStatement['ranges'] = [];
    for (const part of text.split(',')) {
      const match = part
        .trim()
        .match(/^(-?\s*(?:0[xX][\da-fA-F]+|\d+))(?:\s+to\s+(-?\s*(?:0[xX][\da-fA-F]+|\d+)|max))?$/);
      if (match) {
        const start = this.parseIntegerLiteral(match[1]!);
        const end = match[2] === 'max' ? max : match[2] ? this.parseIntegerLiteral(match[2]) : start;
        ranges.push({ start, end });
      }
    }
    return ranges;
  }

  private parseReserved(node: Node, max: number = MAX_FIELD_NUMBER): ReservedStatement {
    const text = this.stripDeclarationComments(getText(node)).replace(/^reserved\s*|;$/g, '');
    const ranges = this.parseRanges(text, max);
    const names = ranges.length
      ? []
      : text
          .split(',')
          .map(name => name.trim().replace(/^["']|["']$/g, ''))
          .filter(Boolean);
    return { type: 'reserved', names, ranges, range: nodeToRange(node) };
  }

  private parseExtensions(node: Node): ExtensionsStatement {
    // Numbers in extension declaration options and comments aren't tag ranges.
    const text = this.stripDeclarationComments(getText(node))
      .replace(/^extensions\s*/, '')
      .split(/[;[]/, 1)[0]!;
    return { type: 'extensions', ranges: this.parseRanges(text, MAX_FIELD_NUMBER), range: nodeToRange(node) };
  }
}

// Export a singleton instance
export const treeSitterParser = new TreeSitterProtoParser();
