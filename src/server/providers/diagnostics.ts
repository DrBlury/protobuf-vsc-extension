/**
 * Diagnostics Provider for Protocol Buffers
 * Provides real-time validation and error checking
 */

import type { Diagnostic, Range } from 'vscode-languageserver/node';
import { DiagnosticSeverity } from 'vscode-languageserver/node';
import { URI } from 'vscode-uri';

import type {
  ProtoFile,
  MessageDefinition,
  MessageType,
  MapFieldDefinition,
  SymbolInfo,
  EnumDefinition,
  ExtendDefinition,
  ServiceDefinition,
  OneofDefinition,
  FieldDefinition,
  FieldOption,
  GroupFieldDefinition,
  OptionStatement,
} from '../core/ast';
import {
  BUILTIN_TYPES,
  MAP_KEY_TYPES,
  SymbolKind,
  MIN_FIELD_NUMBER,
  MAX_FIELD_NUMBER,
  RESERVED_RANGE_START,
  RESERVED_RANGE_END,
} from '../core/ast';
import type { SemanticAnalyzer } from '../core/analyzer';
import { ERROR_CODES, DIAGNOSTIC_SOURCE, isTextProtoUri } from '../utils/constants';
import { logger } from '../utils/logger';
import { bufConfigProvider } from '../services/bufConfig';
import type { ProviderRegistry } from '../utils';
import type { DiagnosticsSettings, TextDiagnostic } from './diagnostics/index';
import { DEFAULT_DIAGNOSTICS_SETTINGS, isExternalDependencyFile, Severity } from './diagnostics/index';
import { isPascalCase, isSnakeCase, isScreamingSnakeCase } from './diagnostics/index';
import { checkNumberRanges } from './diagnostics/numberRanges';
import { collectTypeReferences } from '../core/typeReferences';
import { missingSemicolonEdits } from './semicolons';

// Re-export for external consumers
export type { DiagnosticsSettings } from './diagnostics/index';
export { DEFAULT_DIAGNOSTICS_SETTINGS } from './diagnostics/index';

export class DiagnosticsProvider {
  private analyzer: SemanticAnalyzer;
  private settings: DiagnosticsSettings = DEFAULT_DIAGNOSTICS_SETTINGS;
  private currentDocumentText?: string;
  private currentFile?: ProtoFile;
  private readonly extensionNumbers = new Map<MessageType, Set<number>>();
  private candidateTypes: Map<string, SymbolInfo[]> | undefined;
  private currentFileHasUnresolvedBufImports = false;

  constructor(analyzer: SemanticAnalyzer) {
    this.analyzer = analyzer;
  }

  updateSettings(settings: Partial<DiagnosticsSettings>): void {
    const merged: DiagnosticsSettings = {
      ...this.settings,
      ...settings,
      severity: {
        ...this.settings.severity,
        ...(settings.severity || {}),
      },
    };
    this.settings = this.normalizeSettingsForDisabledSeverities(merged);
  }

  private normalizeSettingsForDisabledSeverities(settings: DiagnosticsSettings): DiagnosticsSettings {
    const normalized: DiagnosticsSettings = {
      ...settings,
      severity: { ...settings.severity },
    };

    if (normalized.severity.namingConventions === 'none') {
      normalized.namingConventions = false;
    }
    if (normalized.severity.referenceErrors === 'none') {
      normalized.referenceChecks = false;
    }
    if (normalized.severity.fieldTagIssues === 'none') {
      normalized.fieldTagChecks = false;
      normalized.duplicateFieldChecks = false;
    }
    if (normalized.severity.discouragedConstructs === 'none') {
      normalized.discouragedConstructs = false;
    }
    if (normalized.severity.breakingChanges === 'none') {
      normalized.breakingChanges = false;
    }

    return normalized;
  }

  /**
   * Check if the current file is proto3 syntax
   */
  private isProto3(): boolean {
    return this.currentFile?.syntax?.version === 'proto3';
  }

  async validate(
    uri: string,
    file: ProtoFile,
    providers: ProviderRegistry,
    documentText?: string
  ): Promise<TextDiagnostic[]> {
    // Skip validation for external dependency files (e.g., .buf-deps, vendor directories)
    // These are generated/exported files that should be validated by their source tools
    if (isExternalDependencyFile(uri)) {
      return [];
    }

    if (isTextProtoUri(uri)) {
      logger.verbose(`Skipping diagnostics for text-format proto file: ${uri}`);
      return [];
    }

    // Store document text and file for context-aware validation
    this.currentDocumentText = documentText;
    this.currentFile = file;
    this.candidateTypes = undefined;
    this.extensionNumbers.clear();
    const importsWithResolutions = this.analyzer.getImportsWithResolutions(uri);
    this.currentFileHasUnresolvedBufImports = importsWithResolutions.some(
      imp => !imp.resolvedUri && this.isBufRegistryImport(imp.importPath)
    );
    const diagnostics: TextDiagnostic[] = [];

    // Consume syntax errors from parser
    if (file.syntaxErrors) {
      for (const err of file.syntaxErrors) {
        diagnostics.push({
          severity: DiagnosticSeverity.Error,
          range: this.toRange(err.range),
          message: err.message,
          source: DIAGNOSTIC_SOURCE,
          code: ERROR_CODES.PARSE_ERROR,
        });
      }
    }

    const packageName = file.package?.name || '';

    this.validateSyntaxOrEdition(uri, file, diagnostics);

    if (this.settings.namingConventions) {
      this.validatePackagePathConsistency(uri, file, diagnostics);
    }

    logger.verbose(
      `Validating file ${uri}: ${file.messages.length} messages, ${file.enums.length} enums, ${file.services.length} services`
    );

    // Validate messages
    for (const message of file.messages) {
      this.validateMessage(uri, message, packageName, diagnostics);
    }

    this.validateExtensionFields(uri, file.extends, packageName, diagnostics);

    // Validate enums
    for (const enumDef of file.enums) {
      this.validateEnum(uri, enumDef, packageName, diagnostics);
    }

    // Validate services
    for (const service of file.services) {
      this.validateService(uri, service, packageName, diagnostics);
      this.validateOptionTypes(service.options, diagnostics);
    }

    this.candidateTypes = undefined;
    this.extensionNumbers.clear();

    // Validate imports
    if (this.settings.importChecks) {
      this.validateImports(uri, file, diagnostics);
    }

    // File-level options
    this.validateOptionTypes(file.options, diagnostics);

    // Heuristic: detect field-like lines missing semicolons to drive quick fixes
    if (documentText) {
      this.validateMissingSemicolons(documentText, diagnostics);
    }

    // Check for deprecated field/enum usage
    if (this.settings.deprecatedUsage) {
      this.validateDeprecatedUsage(uri, file, diagnostics);
    }

    // Check for unused symbols
    if (this.settings.unusedSymbols) {
      this.validateUnusedSymbols(uri, file, diagnostics);
    }

    // Check for circular import dependencies
    if (this.settings.circularDependencies) {
      this.validateCircularDependencies(uri, file, diagnostics);
    }

    // Validate proto3 field presence semantics
    this.validateProto3FieldPresence(uri, file, diagnostics);

    // Validate documentation comments
    if (this.settings.documentationComments) {
      this.validateDocumentationComments(uri, file, diagnostics);
    }

    // Check for breaking changes
    if (this.settings.breakingChanges) {
      await this.checkBreakingChanges(uri, file, providers, diagnostics);
    }

    return diagnostics;
  }

  private validateSyntaxOrEdition(_uri: string, file: ProtoFile, diagnostics: Diagnostic[]): void {
    const hasSyntax = !!file.syntax;
    const hasEdition = !!file.edition;

    if (this.settings.discouragedConstructs && !hasSyntax && !hasEdition) {
      diagnostics.push({
        severity: DiagnosticSeverity.Warning,
        range: this.toRange(file.range),
        message: 'Missing syntax or edition declaration',
        source: DIAGNOSTIC_SOURCE,
        code: ERROR_CODES.MISSING_SYNTAX,
      });
    }

    // If file uses features but doesn't have edition declaration
    if (this.settings.editionFeatures && !hasEdition) {
      const featureOptions = this.collectFeatureOptions(file);
      for (const opt of featureOptions) {
        diagnostics.push({
          severity: DiagnosticSeverity.Warning,
          range: this.toRange(opt.range),
          message: `Edition feature '${opt.name}' requires an edition declaration`,
          code: ERROR_CODES.FEATURES_WITHOUT_EDITION,
          source: DIAGNOSTIC_SOURCE,
        });
      }
    }
  }

  private validatePackagePathConsistency(uri: string, file: ProtoFile, diagnostics: Diagnostic[]): void {
    if (!file.package?.name) {
      return;
    }

    try {
      const fsPath = decodeURI(uri.replace('file://', ''));
      const segments = fsPath.split(/[\\/]+/);
      if (segments.length < 2) {
        return;
      }
      const dir = segments[segments.length - 2]!;
      // Normalize directory name: convert hyphens and other non-identifier chars to underscores
      // since protobuf package names cannot contain hyphens
      const normalizedDir = dir.replace(/[^a-zA-Z0-9_]/g, '_');
      const pkgSegments = file.package.name.split('.');
      if (!pkgSegments.includes(dir) && !pkgSegments.includes(normalizedDir)) {
        diagnostics.push({
          severity: DiagnosticSeverity.Hint,
          range: this.toRange(file.package.range),
          message: `Package '${file.package.name}' does not appear to match directory '${dir}'`,
          source: DIAGNOSTIC_SOURCE,
        });
      }
    } catch {
      // Ignore path issues
    }
  }

  private validateMissingSemicolons(text: string, diagnostics: Diagnostic[]): void {
    for (const { range } of missingSemicolonEdits(text).values()) {
      diagnostics.push({
        severity: DiagnosticSeverity.Warning,
        range,
        message: 'Missing semicolon',
        source: DIAGNOSTIC_SOURCE,
      });
    }
  }

  private validateMessage(uri: string, message: MessageType, prefix: string, diagnostics: Diagnostic[]): void {
    const fullName = prefix ? `${prefix}.${message.name}` : message.name;
    logger.verbose(
      `Validating message '${fullName}' with ${message.fields.length} fields, ${message.oneofs.length} oneofs`
    );

    // Check naming convention (PascalCase)
    if (message.type === 'message' && this.settings.namingConventions && !isPascalCase(message.name)) {
      diagnostics.push({
        severity: Severity[this.settings.severity.namingConventions],
        range: this.toRange(message.nameRange),
        message: `Message name '${message.name}' should be PascalCase`,
        source: DIAGNOSTIC_SOURCE,
        code: ERROR_CODES.INVALID_MESSAGE_NAME,
      });
    }

    this.validateOptionTypes(message.options, diagnostics);
    this.validateExtensionFields(uri, message.extends, fullName, diagnostics);
    const reserved = checkNumberRanges(message.reserved, 'Reserved', MIN_FIELD_NUMBER, MAX_FIELD_NUMBER, diagnostics);
    const reservedNames = new Set(message.reserved.flatMap(statement => statement.names));
    const extensions = checkNumberRanges(
      message.extensions,
      'Extension',
      MIN_FIELD_NUMBER,
      MAX_FIELD_NUMBER,
      diagnostics
    );
    for (const extension of message.extensions) {
      if (this.isProto3()) {
        diagnostics.push({
          severity: DiagnosticSeverity.Error,
          range: extension.range,
          message: 'Extension ranges are not allowed in proto3',
          source: DIAGNOSTIC_SOURCE,
        });
      }
      for (const range of extension.ranges) {
        const end = range.end === 'max' ? MAX_FIELD_NUMBER : range.end;
        const conflict = reserved(range.start, end);
        if (conflict) {
          diagnostics.push({
            severity: DiagnosticSeverity.Warning,
            range: extension.range,
            message:
              'Extension range ' +
              range.start +
              '-' +
              end +
              ' overlaps with reserved range ' +
              conflict.start +
              '-' +
              conflict.end,
            source: DIAGNOSTIC_SOURCE,
          });
        }
      }
    }

    // Ordinary fields, oneof members, maps and groups share the same tag and name space.
    const allFields = [...message.fields, ...message.oneofs.flatMap(o => o.fields), ...message.maps, ...message.groups];
    const fieldNumbers = new Map<number, typeof allFields>();
    const fieldNames = new Map<string, typeof allFields>();
    for (const field of allFields) {
      const name = field.type === 'group' ? field.name.toLowerCase() : field.name;
      if (field.type === 'map') {
        this.validateMapField(uri, field, fullName, diagnostics);
      } else if (field.type === 'group') {
        this.validateGroup(uri, field, fullName, diagnostics);
      } else {
        this.validateField(uri, field, fullName, diagnostics);
      }
      const conflict = extensions(field.number);
      if (conflict) {
        diagnostics.push({
          severity: DiagnosticSeverity.Warning,
          range: conflict.range,
          message:
            'Extension range ' + conflict.start + '-' + conflict.end + ' overlaps with field number ' + field.number,
          source: DIAGNOSTIC_SOURCE,
        });
      }
      if (this.settings.fieldTagChecks) {
        this.validateFieldTag(field, name, !!reserved(field.number), reservedNames.has(name), diagnostics);
        if (!fieldNumbers.has(field.number)) {
          fieldNumbers.set(field.number, []);
        }
        fieldNumbers.get(field.number)!.push(field);
      }
      if (this.settings.duplicateFieldChecks) {
        if (!fieldNames.has(name)) {
          fieldNames.set(name, []);
        }
        fieldNames.get(name)!.push(field);
      }
    }

    // Check for duplicate field numbers
    if (this.settings.fieldTagChecks) {
      logger.verbose(
        `Checking for duplicate field numbers in message '${fullName}': ${fieldNumbers.size} unique numbers, fieldTagChecks=${this.settings.fieldTagChecks}`
      );
      for (const [number, fields] of fieldNumbers) {
        if (fields.length > 1) {
          logger.verbose(`Found duplicate field number ${number} used by ${fields.length} fields in '${fullName}'`);
          for (const field of fields) {
            diagnostics.push({
              severity: Severity[this.settings.severity.fieldTagIssues],
              range: this.toRange(field.range),
              message: `Duplicate field number ${number}`,
              source: DIAGNOSTIC_SOURCE,
              code: ERROR_CODES.DUPLICATE_FIELD_NUMBER,
            });
          }
        }
      }
    }

    // Check for duplicate field names
    if (this.settings.duplicateFieldChecks) {
      for (const [name, fields] of fieldNames) {
        if (fields.length > 1) {
          for (const field of fields) {
            diagnostics.push({
              severity: Severity[this.settings.severity.fieldTagIssues],
              range: this.toRange(field.nameRange),
              message: `Duplicate field name '${name}'`,
              source: DIAGNOSTIC_SOURCE,
              code: ERROR_CODES.DUPLICATE_FIELD_NAME,
            });
          }
        }
      }
    }

    // Check numbering continuity (gaps/out-of-order) including oneof fields
    if (this.settings.discouragedConstructs) {
      this.checkFieldNumberContinuity(message, diagnostics, number => !!reserved(number));
    }

    // Validate nested messages
    for (const nested of message.nestedMessages) {
      this.validateMessage(uri, nested, fullName, diagnostics);
    }

    // Validate nested enums
    for (const nested of message.nestedEnums) {
      this.validateEnum(uri, nested, fullName, diagnostics);
    }

    // Validate oneofs
    for (const oneof of message.oneofs) {
      if (this.settings.namingConventions && !isSnakeCase(oneof.name)) {
        diagnostics.push({
          severity: Severity[this.settings.severity.namingConventions],
          range: this.toRange(oneof.nameRange),
          message: `Oneof name '${oneof.name}' should be snake_case`,
          source: DIAGNOSTIC_SOURCE,
        });
      }
      this.validateOneof(oneof, diagnostics);
    }
  }

  /** Extension names and value types belong to the declaration's lexical scope.
   * Tag eligibility and number uniqueness belong to the extended message. */
  private validateExtensionFields(
    uri: string,
    declarations: ExtendDefinition[] | undefined,
    scope: string,
    diagnostics: Diagnostic[]
  ): void {
    for (const ext of declarations ?? []) {
      const name = ext.extendType;
      const symbol = this.analyzer.resolveType(name, uri, scope);
      if (this.settings.referenceChecks) {
        if (symbol?.kind === SymbolKind.Enum || BUILTIN_TYPES.includes(name)) {
          diagnostics.push({
            severity: Severity[this.settings.severity.referenceErrors],
            range: ext.extendTypeRange,
            source: DIAGNOSTIC_SOURCE,
            message: "Extension target '" + name + "' is not a message",
          });
        } else if (!symbol) {
          this.validateTypeReference(uri, name, scope, ext.extendTypeRange, diagnostics);
        }
      }
      const target =
        symbol?.kind === SymbolKind.Message
          ? this.analyzer.getMessageDefinition(symbol.fullName, symbol.location.uri)
          : undefined;
      for (const field of [...ext.fields, ...ext.groups]) {
        if (field.type === 'group') {
          this.validateGroup(uri, field, scope, diagnostics);
        } else {
          this.validateField(uri, field, scope, diagnostics);
        }
        if (field.modifier === 'required') {
          diagnostics.push({
            severity: DiagnosticSeverity.Error,
            range: field.range,
            source: DIAGNOSTIC_SOURCE,
            code: ERROR_CODES.INVALID_FIELD_MODIFIER,
            message: "Extension '" + field.name + "' cannot be required",
          });
        }
        if (!this.settings.fieldTagChecks) {
          continue;
        }
        this.validateFieldTag(field, field.name, false, false, diagnostics);
        if (!target) {
          continue;
        }
        const { number } = field;
        const allowed = target.extensions.some(statement =>
          statement.ranges.some(span => span.start <= number && (span.end === 'max' || number <= span.end))
        );
        const used = this.extensionNumbers.get(target) ?? new Set<number>();
        this.extensionNumbers.set(target, used);
        if (!allowed || used.has(number)) {
          diagnostics.push({
            severity: Severity[this.settings.severity.fieldTagIssues],
            range: field.range,
            source: DIAGNOSTIC_SOURCE,
            message: !allowed
              ? "'" + name + "' does not declare " + number + ' as an extension number'
              : 'Duplicate extension number ' + number + " for '" + name + "'",
          });
        }
        used.add(number);
      }
    }
  }

  private validateFieldTag(
    field: FieldDefinition | MapFieldDefinition | GroupFieldDefinition,
    name: string,
    reservedNumber: boolean,
    reservedName: boolean,
    diagnostics: Diagnostic[]
  ): void {
    if (field.number < MIN_FIELD_NUMBER || field.number > MAX_FIELD_NUMBER) {
      diagnostics.push({
        severity: Severity[this.settings.severity.fieldTagIssues],
        range: this.toRange(field.range),
        message: `Field number ${field.number} is out of valid range (${MIN_FIELD_NUMBER}-${MAX_FIELD_NUMBER})`,
        source: DIAGNOSTIC_SOURCE,
        code: ERROR_CODES.FIELD_NUMBER_OUT_OF_RANGE,
      });
    } else if (field.number >= RESERVED_RANGE_START && field.number <= RESERVED_RANGE_END) {
      diagnostics.push({
        severity: Severity[this.settings.severity.fieldTagIssues],
        range: this.toRange(field.range),
        message: `Field number ${field.number} is in reserved range (${RESERVED_RANGE_START}-${RESERVED_RANGE_END})`,
        source: DIAGNOSTIC_SOURCE,
        code: ERROR_CODES.FIELD_NUMBER_IN_RESERVED_RANGE,
      });
    }

    // Check if using reserved number
    if (reservedNumber) {
      diagnostics.push({
        severity: Severity[this.settings.severity.fieldTagIssues],
        range: this.toRange(field.range),
        message: `Field number ${field.number} is reserved`,
        source: DIAGNOSTIC_SOURCE,
        code: ERROR_CODES.FIELD_NUMBER_RESERVED,
      });
    }

    // Check if using reserved name
    if (reservedName) {
      diagnostics.push({
        severity: Severity[this.settings.severity.fieldTagIssues],
        range: this.toRange(field.nameRange),
        message: `Field name '${name}' is reserved`,
        source: DIAGNOSTIC_SOURCE,
      });
    }
  }

  private validateField(uri: string, field: FieldDefinition, containerName: string, diagnostics: Diagnostic[]): void {
    // Check naming convention (snake_case)
    if (this.settings.namingConventions && !isSnakeCase(field.name)) {
      diagnostics.push({
        severity: Severity[this.settings.severity.namingConventions],
        range: this.toRange(field.nameRange),
        message: `Field name '${field.name}' should be snake_case`,
        source: DIAGNOSTIC_SOURCE,
        code: ERROR_CODES.INVALID_FIELD_NAME,
      });
    }

    this.validateTypeReference(uri, field.fieldType, containerName, field.fieldTypeRange, diagnostics);

    // Check for discouraged constructs
    if (this.settings.discouragedConstructs) {
      if (field.modifier === 'required' && this.currentFile?.syntax?.version === 'proto2') {
        diagnostics.push({
          severity: Severity[this.settings.severity.discouragedConstructs],
          range: this.toRange(field.range),
          message: `'required' fields are deprecated`,
          source: DIAGNOSTIC_SOURCE,
          code: ERROR_CODES.DISCOURAGED_CONSTRUCT,
        });
      }
    }

    // Check field options for syntax errors
    if (field.options) {
      for (const option of field.options) {
        if (typeof option.value === 'string' && option.value.startsWith('{')) {
          // Check for invalid aggregate option value syntax
          // Aggregate values should start with '{ identifier' not '{ ;' or '{ }'
          const trimmedValue = option.value.replace(/^\{\s*/, '');
          if (trimmedValue.startsWith(';')) {
            diagnostics.push({
              severity: DiagnosticSeverity.Error,
              range: this.toRange(field.range),
              message: `Invalid syntax in option '${option.name}': unexpected semicolon after opening brace`,
              source: DIAGNOSTIC_SOURCE,
              code: ERROR_CODES.PARSE_ERROR,
            });
          }
        }
      }
    }
  }

  private validateMapField(
    uri: string,
    mapField: MapFieldDefinition,
    containerName: string,
    diagnostics: Diagnostic[]
  ): void {
    // Check key type
    if (!MAP_KEY_TYPES.includes(mapField.keyType)) {
      diagnostics.push({
        severity: DiagnosticSeverity.Error,
        range: this.toRange(mapField.range),
        message: `Invalid map key type '${mapField.keyType}'. Map keys must be integral or string types`,
        source: DIAGNOSTIC_SOURCE,
      });
    }

    this.validateTypeReference(uri, mapField.valueType, containerName, mapField.valueTypeRange, diagnostics);

    // Check naming convention
    if (this.settings.namingConventions && !isSnakeCase(mapField.name)) {
      diagnostics.push({
        severity: Severity[this.settings.severity.namingConventions],
        range: this.toRange(mapField.nameRange),
        message: `Field name '${mapField.name}' should be snake_case`,
        source: DIAGNOSTIC_SOURCE,
      });
    }
  }

  private validateGroup(
    uri: string,
    group: GroupFieldDefinition,
    containerName: string,
    diagnostics: Diagnostic[]
  ): void {
    // Check naming convention (PascalCase for group names)
    if (this.settings.namingConventions && !isPascalCase(group.name)) {
      diagnostics.push({
        severity: Severity[this.settings.severity.namingConventions],
        range: this.toRange(group.nameRange),
        message: `Group name '${group.name}' should be PascalCase`,
        source: DIAGNOSTIC_SOURCE,
      });
    }

    // Groups are invalid in proto3/editions and deprecated in proto2.
    const isProto3 = this.currentFile?.syntax?.version === 'proto3';
    const isEdition = !!this.currentFile?.edition;

    if (isProto3 || isEdition) {
      diagnostics.push({
        severity: DiagnosticSeverity.Error,
        range: this.toRange(group.range),
        message: isProto3 ? 'Groups are not supported in proto3' : 'Groups are not supported in editions',
        source: DIAGNOSTIC_SOURCE,
        code: ERROR_CODES.DISCOURAGED_CONSTRUCT,
      });
    } else if (this.settings.discouragedConstructs) {
      // Proto2: valid but deprecated
      diagnostics.push({
        severity: Severity[this.settings.severity.discouragedConstructs],
        range: this.toRange(group.range),
        message: 'Groups are deprecated',
        source: DIAGNOSTIC_SOURCE,
        code: ERROR_CODES.DISCOURAGED_CONSTRUCT,
      });
    }

    this.validateMessage(uri, group, containerName, diagnostics);
  }

  private validateEnum(_uri: string, enumDef: EnumDefinition, _prefix: string, diagnostics: Diagnostic[]): void {
    // Check naming convention (PascalCase)
    if (this.settings.namingConventions && !isPascalCase(enumDef.name)) {
      diagnostics.push({
        severity: Severity[this.settings.severity.namingConventions],
        range: this.toRange(enumDef.nameRange),
        message: `Enum name '${enumDef.name}' should be PascalCase`,
        source: DIAGNOSTIC_SOURCE,
      });
    }

    this.validateOptionTypes(enumDef.options, diagnostics);
    const min = -2147483648;
    const max = 2147483647;
    const reserved = checkNumberRanges(enumDef.reserved, 'Reserved', min, max, diagnostics);
    const reservedNames = new Set(enumDef.reserved.flatMap(statement => statement.names));
    const valueNames = new Set<string>();
    const valueNumbers = new Map<number, string[]>();

    for (const value of enumDef.values) {
      // allow_alias relaxes number uniqueness only.
      if (valueNames.has(value.name)) {
        diagnostics.push({
          severity: DiagnosticSeverity.Error,
          range: value.nameRange,
          message: "Duplicate enum value name '" + value.name + "'",
          source: DIAGNOSTIC_SOURCE,
          code: ERROR_CODES.DUPLICATE_ENUM_VALUE,
        });
      }
      valueNames.add(value.name);
      if (value.number < min || value.number > max) {
        diagnostics.push({
          severity: DiagnosticSeverity.Error,
          range: value.range,
          message: 'Enum value ' + value.number + ' is outside the signed 32-bit range',
          source: DIAGNOSTIC_SOURCE,
          code: ERROR_CODES.ENUM_VALUE_OUT_OF_RANGE,
        });
      }
      if (reserved(value.number)) {
        diagnostics.push({
          severity: DiagnosticSeverity.Error,
          range: value.range,
          message: 'Enum value ' + value.number + ' is reserved',
          source: DIAGNOSTIC_SOURCE,
        });
      }
      if (reservedNames.has(value.name)) {
        diagnostics.push({
          severity: DiagnosticSeverity.Error,
          range: value.nameRange,
          message: "Enum value name '" + value.name + "' is reserved",
          source: DIAGNOSTIC_SOURCE,
        });
      }
      // Check naming convention (SCREAMING_SNAKE_CASE)
      if (this.settings.namingConventions && !isScreamingSnakeCase(value.name)) {
        diagnostics.push({
          severity: Severity[this.settings.severity.namingConventions],
          range: this.toRange(value.nameRange),
          message: `Enum value '${value.name}' should be SCREAMING_SNAKE_CASE`,
          source: DIAGNOSTIC_SOURCE,
        });
      }

      // Collect for duplicate checking
      if (!valueNumbers.has(value.number)) {
        valueNumbers.set(value.number, []);
      }
      valueNumbers.get(value.number)!.push(value.name);
    }

    // Check for first value being 0 (required for proto3 only)
    if (this.isProto3() && enumDef.values.length > 0 && enumDef.values[0]!.number !== 0) {
      diagnostics.push({
        severity: DiagnosticSeverity.Error,
        range: this.toRange(enumDef.values[0]!.range),
        message: `First enum value must be 0 in proto3`,
        source: DIAGNOSTIC_SOURCE,
        code: ERROR_CODES.DISCOURAGED_CONSTRUCT,
      });
    }

    // Check for duplicate values (allowed with allow_alias option)
    const hasAllowAlias = enumDef.options.some(o => o.name === 'allow_alias' && o.value === true);
    if (!hasAllowAlias) {
      for (const [number, names] of valueNumbers) {
        if (names.length > 1) {
          diagnostics.push({
            severity: DiagnosticSeverity.Error,
            range: this.toRange(enumDef.range),
            code: ERROR_CODES.DUPLICATE_ENUM_VALUE_NUMBER,
            message: `Duplicate enum value ${number} for ${names.join(', ')}`,
            source: DIAGNOSTIC_SOURCE,
          });
        }
      }
    }
  }

  private validateOptionTypes(options: OptionStatement[], diagnostics: Diagnostic[]): void {
    const boolOptions = new Set([
      'deprecated',
      'java_multiple_files',
      'cc_enable_arenas',
      'java_string_check_utf8',
      'allow_alias',
    ]);
    const stringOptions = new Set([
      'java_package',
      'java_outer_classname',
      'go_package',
      'objc_class_prefix',
      'csharp_namespace',
      'swift_prefix',
      'php_namespace',
      'ruby_package',
    ]);
    const enumOptions = new Map<string, Set<string>>([
      ['optimize_for', new Set(['SPEED', 'CODE_SIZE', 'LITE_RUNTIME'])],
    ]);

    for (const opt of options) {
      if (boolOptions.has(opt.name) && typeof opt.value !== 'boolean') {
        diagnostics.push({
          severity: DiagnosticSeverity.Warning,
          range: this.toRange(opt.range),
          message: `Option '${opt.name}' expects a boolean value`,
          source: DIAGNOSTIC_SOURCE,
        });
      }

      if (stringOptions.has(opt.name) && typeof opt.value !== 'string') {
        diagnostics.push({
          severity: DiagnosticSeverity.Warning,
          range: this.toRange(opt.range),
          message: `Option '${opt.name}' expects a string value`,
          source: DIAGNOSTIC_SOURCE,
        });
      }

      const enumSet = enumOptions.get(opt.name);
      if (enumSet && (typeof opt.value !== 'string' || !enumSet.has(String(opt.value)))) {
        diagnostics.push({
          severity: DiagnosticSeverity.Warning,
          range: this.toRange(opt.range),
          message: `Option '${opt.name}' expects one of: ${Array.from(enumSet).join(', ')}`,
          source: DIAGNOSTIC_SOURCE,
        });
      }
    }
  }

  private validateService(uri: string, service: ServiceDefinition, prefix: string, diagnostics: Diagnostic[]): void {
    // Check naming convention (PascalCase)
    if (this.settings.namingConventions && !isPascalCase(service.name)) {
      diagnostics.push({
        severity: Severity[this.settings.severity.namingConventions],
        range: this.toRange(service.nameRange),
        message: `Service name '${service.name}' should be PascalCase`,
        source: DIAGNOSTIC_SOURCE,
      });
    }

    const methodNames = new Set<string>();
    for (const rpc of service.rpcs) {
      if (methodNames.has(rpc.name)) {
        diagnostics.push({
          severity: DiagnosticSeverity.Error,
          range: this.toRange(rpc.nameRange),
          message: "Duplicate RPC name '" + rpc.name + "'",
          code: ERROR_CODES.DUPLICATE_RPC_NAME,
          source: DIAGNOSTIC_SOURCE,
        });
      }
      methodNames.add(rpc.name);
      // Check naming convention (PascalCase)
      if (this.settings.namingConventions && !isPascalCase(rpc.name)) {
        diagnostics.push({
          severity: Severity[this.settings.severity.namingConventions],
          range: this.toRange(rpc.nameRange),
          message: `RPC name '${rpc.name}' should be PascalCase`,
          source: DIAGNOSTIC_SOURCE,
        });
      }

      for (const [role, name, range] of [
        ['request', rpc.requestType || rpc.inputType, rpc.requestTypeRange ?? rpc.inputTypeRange],
        ['response', rpc.responseType || rpc.outputType, rpc.responseTypeRange ?? rpc.outputTypeRange],
      ] as const) {
        if (!name) {
          diagnostics.push({
            severity: DiagnosticSeverity.Error,
            range: this.toRange(rpc.range),
            message: "RPC '" + rpc.name + "' is missing " + role + ' type',
            source: DIAGNOSTIC_SOURCE,
          });
        } else {
          this.validateTypeReference(uri, name, prefix, range ?? rpc.range, diagnostics, role);
        }
      }
    }
  }

  private validateImports(uri: string, file: ProtoFile, diagnostics: Diagnostic[]): void {
    // Basic import validation - check for empty paths
    for (const imp of file.imports) {
      if (!imp.path || imp.path.trim() === '') {
        diagnostics.push({
          severity: DiagnosticSeverity.Error,
          range: this.toRange(imp.range),
          message: `Empty import path`,
          source: DIAGNOSTIC_SOURCE,
        });
      }
    }

    const importByPath = new Map<string, (typeof file.imports)[number]>();
    for (const imp of file.imports) {
      importByPath.set(imp.path, imp);
    }

    const importsWithResolutions = this.analyzer.getImportsWithResolutions(uri);

    // Unresolved imports
    for (const imp of importsWithResolutions) {
      if (!imp.resolvedUri) {
        const rangeInfo = importByPath.get(imp.importPath);
        // Check if this looks like a buf registry dependency
        const isBufDep = this.isBufRegistryImport(imp.importPath);
        const severity = isBufDep ? DiagnosticSeverity.Warning : DiagnosticSeverity.Error;
        diagnostics.push({
          severity,
          range: rangeInfo
            ? this.toRange(rangeInfo.range)
            : { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          message: `Import '${imp.importPath}' cannot be resolved`,
          source: DIAGNOSTIC_SOURCE,
        });
      }
    }

    // Check resolved BSR imports that aren't in buf.yaml deps
    // This warns users when they've exported deps locally but haven't added them to buf.yaml
    // Only check if there's actually a buf.yaml file - if not, user is not using buf CLI
    const bufConfig = bufConfigProvider.findBufConfig(uri);
    if (this.settings.discouragedConstructs && bufConfig) {
      const bufDeps = bufConfig.deps || [];

      for (const imp of importsWithResolutions) {
        if (imp.resolvedUri && this.isBufRegistryImport(imp.importPath)) {
          const suggestedModule = this.suggestBufModule(imp.importPath);
          if (suggestedModule && !bufDeps.some(dep => dep.includes(suggestedModule) || suggestedModule.includes(dep))) {
            const rangeInfo = importByPath.get(imp.importPath);
            diagnostics.push({
              severity: DiagnosticSeverity.Warning,
              range: rangeInfo
                ? this.toRange(rangeInfo.range)
                : { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
              message: `Import '${imp.importPath}' resolves but '${suggestedModule}' is not in buf.yaml dependencies`,
              source: DIAGNOSTIC_SOURCE,
              code: ERROR_CODES.MISSING_BUF_DEPENDENCY,
            });
          }
        }
      }
    }

    // Unused imports (resolved, not public, not referenced)
    if (this.settings.unusedSymbols) {
      const usedTypeUris = this.collectUsedTypeUris(file, uri);
      for (const imp of importsWithResolutions) {
        if (!imp.resolvedUri) {
          continue;
        }
        const rangeInfo = importByPath.get(imp.importPath);
        const modifier = rangeInfo?.modifier;
        if (modifier === 'public') {
          continue; // public imports are re-exported; skip
        }
        if (
          !this.analyzer.getVisibleFileUris(imp.resolvedUri, false).some(exportedUri => usedTypeUris.has(exportedUri))
        ) {
          diagnostics.push({
            severity: DiagnosticSeverity.Hint,
            range: rangeInfo
              ? this.toRange(rangeInfo.range)
              : { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            message: `Unused import '${imp.importPath}'`,
            source: DIAGNOSTIC_SOURCE,
          });
        }
      }
    }
  }

  private validateOneof(oneof: OneofDefinition, diagnostics: Diagnostic[]): void {
    for (const field of oneof.fields) {
      if (field.modifier) {
        diagnostics.push({
          severity: DiagnosticSeverity.Error,
          range: this.toRange(field.range),
          message: `Field '${field.name}' in oneof '${oneof.name}' cannot use modifier '${field.modifier}'`,
          source: DIAGNOSTIC_SOURCE,
        });
      }
    }
  }

  private ensureImported(
    currentUri: string,
    typeName: string,
    definitionUri: string,
    range: Range,
    diagnostics: Diagnostic[]
  ): void {
    if (definitionUri === currentUri) {
      return;
    }
    const imported = new Set(this.analyzer.getVisibleFileUris(currentUri));
    imported.add(currentUri);

    const importsWithResolution = this.analyzer.getImportsWithResolutions(currentUri);
    const importedVia = importsWithResolution.find(i => i.resolvedUri === definitionUri);
    const suggestedImport = this.getSuggestedImportPath(currentUri, definitionUri);

    // If the canonical path is already declared as an import (even if unresolved), don't flag it
    if (suggestedImport && importsWithResolution.some(i => i.importPath === suggestedImport)) {
      return;
    }

    if (importedVia) {
      // Already imported, but check if the path is meaningfully different. Allow extra directory prefixes
      // (common when proto_path points above the proto root) but flag imports that drop required segments.
      if (
        this.settings.severity.nonCanonicalImportPath !== 'none' &&
        suggestedImport &&
        !this.areImportPathsCompatible(importedVia.importPath, suggestedImport)
      ) {
        diagnostics.push({
          severity: Severity[this.settings.severity.nonCanonicalImportPath],
          range,
          message: `Type '${typeName}' should be imported via "${suggestedImport}" (found "${importedVia.importPath}")`,
          source: DIAGNOSTIC_SOURCE,
        });
        return;
      }

      // Import resolved successfully, no further action needed.
      return;
    }

    // Already imported correctly
    if (imported.has(definitionUri)) {
      return;
    }

    diagnostics.push({
      severity: Severity[this.settings.severity.referenceErrors],
      code: ERROR_CODES.MISSING_IMPORT,
      range,
      message: `Type '${typeName}' is not imported`,
      source: 'protobuf',
      data: {
        typeName,
        importPath: suggestedImport,
      },
    });
  }

  /** Share the lookup across all unresolved fields, map values and RPC types
   * in this validation. An already resolved schema never builds the index. */
  private candidatesFor(uri: string, name: string): SymbolInfo[] {
    if (!this.candidateTypes) {
      this.candidateTypes = new Map();
      for (const symbol of this.analyzer.getTypeCompletions(uri)) {
        const candidates = this.candidateTypes.get(symbol.name);
        if (candidates) {
          candidates.push(symbol);
        } else {
          this.candidateTypes.set(symbol.name, [symbol]);
        }
      }
    }
    const short = name.split('.').at(-1)!;
    const matches = this.candidateTypes.get(short) ?? [];
    if (name.startsWith('.')) {
      return matches.filter(symbol => symbol.fullName === name.slice(1));
    }
    if (name === short) {
      return matches;
    }
    return matches.filter(symbol => symbol.fullName === name || symbol.fullName.endsWith('.' + name));
  }

  private validateTypeReference(
    uri: string,
    name: string,
    scope: string,
    range: Range,
    diagnostics: Diagnostic[],
    rpcRole?: 'request' | 'response'
  ): void {
    if (!name || !this.settings.referenceChecks) {
      return;
    }
    const builtin = BUILTIN_TYPES.includes(name);
    if (builtin && !rpcRole) {
      return;
    }
    const symbol = this.analyzer.resolveType(name, uri, scope);
    const severity = Severity[this.settings.severity.referenceErrors];
    if (rpcRole && (builtin || symbol?.kind === SymbolKind.Enum)) {
      diagnostics.push({
        severity,
        range: this.toRange(range),
        message: 'RPC ' + rpcRole + " type '" + name + "' must be a message",
        code: ERROR_CODES.INVALID_RPC_TYPE,
        source: DIAGNOSTIC_SOURCE,
      });
      return;
    }
    if (symbol) {
      // Resolution already verifies visibility. Only an enabled path-style
      // rule needs to compute an import path for a visible declaration.
      if (this.settings.severity.nonCanonicalImportPath !== 'none') {
        this.ensureImported(uri, name, symbol.location.uri, this.toRange(range), diagnostics);
      }
      return;
    }

    const candidates = this.candidatesFor(uri, name);
    if (candidates.length) {
      const visible = new Set(this.analyzer.getVisibleFileUris(uri));
      const binds = (candidate: SymbolInfo, spelling: string): boolean => {
        const match = this.analyzer.resolveType(spelling, uri, scope, candidate.location.uri);
        return match?.fullName === candidate.fullName && match.location.uri === candidate.location.uri;
      };
      // A missing import alone can be sufficient for a relative reference.
      const direct = candidates.find(c => !visible.has(c.location.uri) && binds(c, name));
      if (direct) {
        this.ensureImported(uri, name, direct.location.uri, this.toRange(range), diagnostics);
        return;
      }

      // Prefer a visible type. Avoid choosing an arbitrary qualification when
      // several unrelated declarations have the same short name.
      const imported = candidates.filter(c => visible.has(c.location.uri));
      const choices = imported.length ? imported : candidates;
      if (choices.length === 1) {
        const candidate = choices[0]!;
        const qualified = binds(candidate, candidate.fullName) ? candidate.fullName : '.' + candidate.fullName;
        const suffix = imported.length ? '' : ' and requires import';
        diagnostics.push({
          severity,
          range: this.toRange(range),
          source: DIAGNOSTIC_SOURCE,
          code: ERROR_CODES.UNQUALIFIED_TYPE,
          message: "Type '" + name + "' must be fully qualified as '" + qualified + "'" + suffix,
          data: { typeName: name, fullName: qualified, symbolUri: candidate.location.uri },
        });
        return;
      }
    }

    if (!this.currentFileHasUnresolvedBufImports) {
      diagnostics.push({
        severity,
        range: this.toRange(range),
        message: "Unknown type '" + name + "'",
        source: DIAGNOSTIC_SOURCE,
        code: ERROR_CODES.UNDEFINED_TYPE,
      });
    }
  }

  private collectUsedTypeUris(file: ProtoFile, uri: string): Set<string> {
    const used = new Set<string>();
    for (const reference of collectTypeReferences(file)) {
      this.addResolvedTypeUri(reference.name, uri, reference.scope, used);
    }

    for (const { symbol } of this.analyzer.getOptionReferences(uri, file)) {
      if (symbol.isExtension) {
        used.add(symbol.location.uri);
      }
    }
    return used;
  }

  private addResolvedTypeUri(typeName: string, uri: string, containerName: string, bucket: Set<string>): void {
    if (!typeName || BUILTIN_TYPES.includes(typeName)) {
      return;
    }
    const symbol = this.analyzer.resolveType(typeName, uri, containerName);
    if (symbol) {
      bucket.add(symbol.location.uri);
    }
  }

  private checkFieldNumberContinuity(
    message: MessageType,
    diagnostics: Diagnostic[],
    isNumberReserved: (num: number) => boolean
  ): void {
    const fields = [...message.fields, ...message.maps, ...message.groups, ...message.oneofs.flatMap(o => o.fields)];

    if (fields.length === 0) {
      return;
    }

    const sorted = [...fields].sort((a, b) => a.number - b.number);
    let prev = sorted[0]!.number;

    for (let i = 1; i < sorted.length; i++) {
      const current = sorted[i]!.number;

      if (current <= prev) {
        diagnostics.push({
          severity: DiagnosticSeverity.Warning,
          range: this.toRange(sorted[i]!.range),
          message: `Field number ${current} is not strictly increasing (previous ${prev})`,
          source: DIAGNOSTIC_SOURCE,
        });
      }

      const gap = current - prev - 1;
      // Limit gap checking to avoid performance issues with very large field numbers
      // (e.g., 0x7FFFFFFF used for demonstration purposes)
      if (gap > 0 && gap <= 1000) {
        const missingNumbers = [] as number[];
        for (let n = prev + 1; n < current; n++) {
          if ((n >= RESERVED_RANGE_START && n <= RESERVED_RANGE_END) || isNumberReserved(n)) {
            continue;
          }
          missingNumbers.push(n);
        }

        if (missingNumbers.length > 0) {
          diagnostics.push({
            severity: DiagnosticSeverity.Hint,
            range: this.toRange(sorted[i]!.range),
            message: `Gap in field numbers between ${prev} and ${current}`,
            source: DIAGNOSTIC_SOURCE,
          });
        }
      }

      prev = current;
    }
  }

  private areImportPathsCompatible(actualImport: string, canonicalImport: string): boolean {
    const normalizedActual = actualImport.replace(/\\/g, '/');
    const normalizedCanonical = canonicalImport.replace(/\\/g, '/');

    if (normalizedActual === normalizedCanonical) {
      return true;
    }

    // If the canonical import contains parent traversal (../), we cannot do a simple suffix match.
    // Since the caller already verified that actualImport resolves to the correct definition file,
    // we should consider them compatible - the import is working correctly regardless of path style.
    if (normalizedCanonical.includes('../')) {
      return true;
    }

    if (normalizedActual.endsWith(`/${normalizedCanonical}`) || normalizedActual.endsWith(normalizedCanonical)) {
      return true;
    }

    return false;
  }

  private getSuggestedImportPath(currentUri: string, definitionUri: string): string | undefined {
    if (definitionUri.startsWith('builtin:///')) {
      return definitionUri.replace('builtin:///', '');
    }

    try {
      return this.analyzer.getImportPathForFile(currentUri, definitionUri);
    } catch {
      return undefined;
    }
  }

  private toRange(range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  }): Range {
    // Ensure all values are valid numbers (not NaN or undefined)
    const startLine = Number.isFinite(range.start.line) ? range.start.line : 0;
    const startChar = Number.isFinite(range.start.character) ? range.start.character : 0;
    const endLine = Number.isFinite(range.end.line) ? range.end.line : startLine;
    const endChar = Number.isFinite(range.end.character) ? range.end.character : startChar;

    return {
      start: { line: startLine, character: startChar },
      end: { line: endLine, character: endChar },
    };
  }

  /**
   * Collect all feature options from file (for edition feature warnings)
   */
  private collectFeatureOptions(file: ProtoFile): FieldOption[] {
    const features: FieldOption[] = [];
    for (const message of file.messages) {
      this.collectMessageFeatureOptions(message, features);
    }
    return features;
  }

  /**
   * Recursively collect feature options from message and nested messages
   */
  private collectMessageFeatureOptions(message: MessageDefinition, features: FieldOption[]): void {
    // Check field options for features
    for (const field of message.fields) {
      for (const opt of field.options || []) {
        if (opt.name.startsWith('features.')) {
          features.push(opt);
        }
      }
    }

    // Check nested messages
    for (const nested of message.nestedMessages) {
      this.collectMessageFeatureOptions(nested, features);
    }
  }

  /**
   * Check for usage of deprecated fields and enum values
   */
  private validateDeprecatedUsage(uri: string, file: ProtoFile, diagnostics: Diagnostic[]): void {
    for (const { symbol, range } of this.analyzer.getOptionReferences(uri, file)) {
      if (!symbol.deprecated) {
        continue;
      }
      const field = symbol.kind === SymbolKind.Field;
      diagnostics.push({
        severity: DiagnosticSeverity.Warning,
        range,
        message: (field ? "Field '" : "Enum value '") + symbol.name + "' is deprecated",
        source: DIAGNOSTIC_SOURCE,
        code: field ? 'deprecated-field' : 'deprecated-enum-value',
      });
    }
  }

  /**
   * Check for unused messages, enums, and services
   */
  private validateUnusedSymbols(uri: string, file: ProtoFile, diagnostics: Diagnostic[]): void {
    const referenced = this.analyzer.getReferencedTypeNames(uri);
    const prefix = file.package?.name ? file.package.name + '.' : '';
    for (const type of [...file.messages, ...file.enums]) {
      if (type.name && !referenced.has(prefix + type.name)) {
        const label = type.type === 'enum' ? 'Enum' : 'Message';
        diagnostics.push({
          severity: DiagnosticSeverity.Hint,
          range: this.toRange(type.nameRange),
          message: label + " '" + type.name + "' is defined but never used",
          source: DIAGNOSTIC_SOURCE,
          code: 'unused-symbol',
        });
      }
    }
  }

  /**
   * Check for circular import dependencies
   */
  private validateCircularDependencies(uri: string, file: ProtoFile, diagnostics: Diagnostic[]): void {
    const visited = new Set<string>();
    const visiting = new Set<string>();
    const cycle: string[] = [];

    const checkCycle = (currentUri: string): boolean => {
      if (visiting.has(currentUri)) {
        // Found a cycle
        cycle.push(currentUri);
        return true;
      }

      if (visited.has(currentUri)) {
        return false;
      }

      visiting.add(currentUri);
      const currentFile = this.analyzer.getFile(currentUri);
      if (!currentFile) {
        visiting.delete(currentUri);
        visited.add(currentUri);
        return false;
      }

      const importedUris = this.analyzer.getImportedFileUris(currentUri);
      for (const importedUri of importedUris) {
        if (checkCycle(importedUri)) {
          cycle.push(currentUri);
          return true;
        }
      }

      visiting.delete(currentUri);
      visited.add(currentUri);
      return false;
    };

    if (checkCycle(uri)) {
      // Report the cycle
      const cycleStr = cycle.reverse().join(' -> ');
      diagnostics.push({
        severity: DiagnosticSeverity.Warning,
        range: this.toRange(file.range),
        message: `Circular import dependency detected: ${cycleStr}`,
        source: DIAGNOSTIC_SOURCE,
        code: 'circular-dependency',
      });
    }
  }

  /**
   * Validate proto3 field presence semantics
   * In proto3, fields have implicit presence - warn about common mistakes
   * In editions, 'optional' and 'required' keywords are not allowed
   */
  private validateProto3FieldPresence(uri: string, file: ProtoFile, diagnostics: Diagnostic[]): void {
    const isProto3 = file.syntax?.version === 'proto3';
    const isEdition = !!file.edition;

    if (!isProto3 && !isEdition) {
      return; // Only validate proto3 and editions
    }

    for (const message of file.messages) {
      this.checkProto3MessageFields(uri, message, diagnostics, isEdition);
    }
  }

  private checkProto3MessageFields(
    uri: string,
    message: MessageDefinition,
    diagnostics: Diagnostic[],
    isEdition: boolean
  ): void {
    for (const field of message.fields) {
      if (isEdition) {
        // In editions, 'optional' and 'required' keywords are NOT allowed
        // Use features.field_presence = EXPLICIT instead
        if (field.modifier === 'optional') {
          diagnostics.push({
            severity: DiagnosticSeverity.Error,
            range: this.toRange(field.range),
            message: `'optional' label is not allowed in editions`,
            source: DIAGNOSTIC_SOURCE,
            code: ERROR_CODES.EDITIONS_OPTIONAL_NOT_ALLOWED,
          });
        } else if (field.modifier === 'required') {
          diagnostics.push({
            severity: DiagnosticSeverity.Error,
            range: this.toRange(field.range),
            message: `'required' label is not allowed in editions`,
            source: DIAGNOSTIC_SOURCE,
            code: ERROR_CODES.INVALID_FIELD_MODIFIER,
          });
        }
      } else {
        // Proto3: 'required' is not allowed
        if (field.modifier === 'required') {
          diagnostics.push({
            severity: DiagnosticSeverity.Error,
            range: this.toRange(field.range),
            message: `'required' fields are not allowed in proto3`,
            source: DIAGNOSTIC_SOURCE,
            code: 'proto3-required',
          });
        }
      }

      // Warn about implicit presence for scalar fields
      if (!field.modifier && !BUILTIN_TYPES.includes(field.fieldType)) {
        // This is fine, but could be a hint
      }
    }

    // Check nested messages
    for (const nested of message.nestedMessages) {
      this.checkProto3MessageFields(uri, nested, diagnostics, isEdition);
    }
  }

  /**
   * Validate documentation comments
   * Check for missing documentation on public APIs
   */
  private validateDocumentationComments(_uri: string, file: ProtoFile, diagnostics: Diagnostic[]): void {
    // Check top-level messages (public API)
    for (const message of file.messages) {
      if (!this.hasDocumentationComment(message.range, file)) {
        diagnostics.push({
          severity: DiagnosticSeverity.Hint,
          range: this.toRange(message.nameRange),
          message: `Missing documentation comment for message '${message.name}'`,
          source: DIAGNOSTIC_SOURCE,
          code: 'missing-documentation',
        });
      }
    }

    // Check top-level enums
    for (const enumDef of file.enums) {
      if (!this.hasDocumentationComment(enumDef.range, file)) {
        diagnostics.push({
          severity: DiagnosticSeverity.Hint,
          range: this.toRange(enumDef.nameRange),
          message: `Missing documentation comment for enum '${enumDef.name}'`,
          source: DIAGNOSTIC_SOURCE,
          code: 'missing-documentation',
        });
      }
    }

    // Check services (definitely need documentation)
    for (const service of file.services) {
      if (!this.hasDocumentationComment(service.range, file)) {
        diagnostics.push({
          severity: DiagnosticSeverity.Warning,
          range: this.toRange(service.nameRange),
          message: `Missing documentation comment for service '${service.name}'`,
          source: DIAGNOSTIC_SOURCE,
          code: 'missing-documentation',
        });
      }

      // Check RPCs
      for (const rpc of service.rpcs) {
        if (!this.hasDocumentationComment(rpc.range, file)) {
          diagnostics.push({
            severity: DiagnosticSeverity.Warning,
            range: this.toRange(rpc.nameRange),
            message: `Missing documentation comment for RPC '${rpc.name}'`,
            source: DIAGNOSTIC_SOURCE,
            code: 'missing-documentation',
          });
        }
      }
    }
  }

  private hasDocumentationComment(
    range: { start: { line: number; character: number }; end: { line: number; character: number } },
    _file: ProtoFile
  ): boolean {
    if (!this.currentDocumentText) {
      return false;
    }

    const lines = this.currentDocumentText.split('\n');
    const definitionLine = range.start.line;

    // Check the line before the definition
    if (definitionLine > 0) {
      const prevLine = lines[definitionLine - 1]!.trim();
      // Check for single-line comment
      if (prevLine.startsWith('//') || prevLine.startsWith('///')) {
        return true;
      }
      // Check for single-line block comment (e.g., /** comment */)
      if (prevLine.startsWith('/*') && prevLine.endsWith('*/')) {
        return true;
      }
      // Check for end of multiline block comment (e.g., " */")
      if (prevLine.endsWith('*/')) {
        // Search backwards for the opening "/*" or "/**"
        for (let i = definitionLine - 1; i >= 0; i--) {
          const line = lines[i]!;
          if (line.includes('/*')) {
            return true;
          }
        }
      }
    }

    // Check for inline comment on the same line (before the definition)
    const currentLine = lines[definitionLine] || '';
    const beforeDefinition = currentLine.substring(0, range.start.character);
    if (beforeDefinition.includes('//') || beforeDefinition.includes('/*')) {
      return true;
    }

    return false;
  }

  private async checkBreakingChanges(
    uri: string,
    file: ProtoFile,
    providers: ProviderRegistry,
    diagnostics: Diagnostic[]
  ) {
    if (this.settings.severity.breakingChanges === 'none') {
      return;
    }

    const filePath = URI.parse(uri).fsPath;

    // Get baseline content from git
    const baselineContent = await providers.breaking.getBaseline(filePath);
    let baselineFile: ProtoFile | null = null;

    if (baselineContent) {
      try {
        baselineFile = providers.parser.parse(baselineContent, uri);
      } catch {
        // Baseline file might not be valid proto
      }
    }

    const changes = providers.breaking.detectBreakingChanges(
      file,
      baselineFile,
      Severity[this.settings.severity.breakingChanges]
    );
    diagnostics.push(...changes);
  }

  /**
   * Check if an import path looks like it comes from the Buf Schema Registry
   * Common patterns:
   * - buf/validate/validate.proto (protovalidate)
   * - buf/... (any buf.build module)
   * - google/api/... (googleapis)
   * - google/type/... (googleapis)
   * - google/rpc/... (googleapis)
   * - grpc/... (grpc modules)
   * - envoy/... (envoy proxy)
   * - validate/validate.proto (protoc-gen-validate)
   */
  private isBufRegistryImport(importPath: string): boolean {
    const bufRegistryPatterns = [
      /^buf\//, // buf.build/bufbuild/* modules
      /^google\/api\//, // googleapis - google/api
      /^google\/type\//, // googleapis - google/type
      /^google\/rpc\//, // googleapis - google/rpc
      /^google\/cloud\//, // googleapis - google/cloud
      /^google\/logging\//, // googleapis - google/logging
      /^grpc\//, // grpc modules
      /^envoy\//, // envoy proxy
      /^validate\/validate\.proto$/, // protoc-gen-validate (PGV)
      /^xds\//, // xDS API
      /^opencensus\//, // OpenCensus
      /^opentelemetry\//, // OpenTelemetry
      /^cosmos\//, // Cosmos SDK
      /^tendermint\//, // Tendermint
    ];

    return bufRegistryPatterns.some(pattern => pattern.test(importPath));
  }

  /**
   * Suggest a Buf Schema Registry module for an import path
   */
  private suggestBufModule(importPath: string): string | null {
    // Map of import path patterns to BSR modules
    const moduleMap: { pattern: RegExp; module: string }[] = [
      // Google APIs
      { pattern: /^google\/api\//, module: 'buf.build/googleapis/googleapis' },
      { pattern: /^google\/type\//, module: 'buf.build/googleapis/googleapis' },
      { pattern: /^google\/rpc\//, module: 'buf.build/googleapis/googleapis' },
      { pattern: /^google\/cloud\//, module: 'buf.build/googleapis/googleapis' },
      { pattern: /^google\/logging\//, module: 'buf.build/googleapis/googleapis' },

      // Buf Validate (protovalidate)
      { pattern: /^buf\/validate\//, module: 'buf.build/bufbuild/protovalidate' },

      // Legacy protoc-gen-validate
      { pattern: /^validate\/validate\.proto$/, module: 'buf.build/envoyproxy/protoc-gen-validate' },

      // gRPC
      { pattern: /^grpc\//, module: 'buf.build/grpc/grpc' },

      // Envoy
      { pattern: /^envoy\//, module: 'buf.build/envoyproxy/envoy' },

      // xDS
      { pattern: /^xds\//, module: 'buf.build/cncf/xds' },

      // OpenCensus
      { pattern: /^opencensus\//, module: 'buf.build/opencensus/opencensus' },

      // OpenTelemetry
      { pattern: /^opentelemetry\//, module: 'buf.build/opentelemetry/opentelemetry' },

      // Cosmos SDK
      { pattern: /^cosmos\//, module: 'buf.build/cosmos/cosmos-sdk' },
      { pattern: /^tendermint\//, module: 'buf.build/cosmos/cosmos-sdk' },

      // Connect RPC
      { pattern: /^connectrpc\//, module: 'buf.build/connectrpc/connect' },
    ];

    for (const { pattern, module } of moduleMap) {
      if (pattern.test(importPath)) {
        return module;
      }
    }

    return null;
  }
}
