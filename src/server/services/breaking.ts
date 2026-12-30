/**
 * Breaking Change Detection for Protocol Buffers
 * Compares proto files against a baseline to detect breaking API changes
 */

import type { IProtoParser } from '../core/parserFactory';
import { readGitSchema, validGitRevision, type BreakingReview } from '../../shared/breaking';
import { URI } from 'vscode-uri';
import type { Range } from 'vscode-languageserver/node';
import { DiagnosticSeverity } from 'vscode-languageserver/node';
import type { TextDiagnostic } from '../providers/diagnostics/types';
import { BUILTIN_TYPES, MAX_FIELD_NUMBER, messageTypesIn } from '../core/ast';
import type {
  ProtoFile,
  MessageType,
  ExtendDefinition,
  ReservedRange,
  GroupFieldDefinition,
  EnumDefinition,
  ServiceDefinition,
  FieldDefinition,
  RpcDefinition,
} from '../core/ast';
import * as path from 'path';
import * as fs from 'fs/promises';

export interface BreakingChangeSettings {
  enabled: boolean;
  againstStrategy: 'git' | 'file' | 'none';
  againstGitRef: string;
  againstFilePath: string;
  rules: BreakingChangeRule[];
}

export type BreakingChangeRule =
  | 'FIELD_NO_DELETE'
  | 'FIELD_NO_DELETE_UNLESS_NUMBER_RESERVED'
  | 'FIELD_NO_DELETE_UNLESS_NAME_RESERVED'
  | 'FIELD_SAME_TYPE'
  | 'FIELD_SAME_NAME'
  | 'FIELD_SAME_NUMBER'
  | 'FIELD_NO_REQUIRED_ADD'
  | 'FIELD_SAME_JSON_NAME'
  | 'FIELD_SAME_LABEL'
  | 'FIELD_SAME_ONEOF'
  | 'MESSAGE_NO_DELETE'
  | 'MESSAGE_NO_REMOVE_STANDARD_DESCRIPTOR_ACCESSOR'
  | 'MESSAGE_SAME_MESSAGE_SET_WIRE_FORMAT'
  | 'EXTENSION_MESSAGE_NO_DELETE'
  | 'EXTENSION_NO_DELETE'
  | 'EXTENSION_SAME_EXTENDEE'
  | 'ENUM_NO_DELETE'
  | 'ENUM_SAME_DEFAULT'
  | 'ENUM_SAME_FIRST_ALIAS'
  | 'ENUM_VALUE_NO_DELETE'
  | 'ENUM_VALUE_NO_DELETE_UNLESS_NUMBER_RESERVED'
  | 'ENUM_VALUE_NO_DELETE_UNLESS_NAME_RESERVED'
  | 'ENUM_VALUE_SAME_NAME'
  | 'ENUM_VALUE_SAME_NUMBER'
  | 'SERVICE_NO_DELETE'
  | 'RPC_NO_DELETE'
  | 'RPC_SAME_CLIENT_STREAMING'
  | 'RPC_SAME_SERVER_STREAMING'
  | 'RPC_SAME_REQUEST_TYPE'
  | 'RPC_SAME_RESPONSE_TYPE'
  | 'PACKAGE_NO_DELETE'
  | 'PACKAGE_SAME_NAME'
  | 'RESERVED_ENUM_NO_DELETE'
  | 'RESERVED_MESSAGE_NO_DELETE';

type ContractField = Pick<
  FieldDefinition,
  'name' | 'nameRange' | 'number' | 'fieldType' | 'fieldTypeRange' | 'modifier' | 'options'
> & {
  oneof?: string;
  group?: GroupFieldDefinition;
};

export interface BreakingChange {
  rule: BreakingChangeRule;
  severity: 'error' | 'warning';
  message: string;
  range: Range;
  oldValue?: string;
  newValue?: string;
}

const DEFAULT_SETTINGS: BreakingChangeSettings = {
  enabled: true,
  againstStrategy: 'git',
  againstGitRef: 'HEAD~1',
  againstFilePath: '',
  rules: [
    'FIELD_NO_DELETE',
    'FIELD_SAME_TYPE',
    'FIELD_SAME_NAME',
    'FIELD_SAME_NUMBER',
    'FIELD_SAME_JSON_NAME',
    'FIELD_SAME_LABEL',
    'FIELD_SAME_ONEOF',
    'FIELD_NO_REQUIRED_ADD',
    'MESSAGE_NO_DELETE',
    'MESSAGE_NO_REMOVE_STANDARD_DESCRIPTOR_ACCESSOR',
    'MESSAGE_SAME_MESSAGE_SET_WIRE_FORMAT',
    'EXTENSION_MESSAGE_NO_DELETE',
    'EXTENSION_NO_DELETE',
    'EXTENSION_SAME_EXTENDEE',
    'ENUM_NO_DELETE',
    'ENUM_SAME_DEFAULT',
    'ENUM_SAME_FIRST_ALIAS',
    'ENUM_VALUE_NO_DELETE',
    'ENUM_VALUE_SAME_NAME',
    'ENUM_VALUE_SAME_NUMBER',
    'SERVICE_NO_DELETE',
    'RPC_NO_DELETE',
    'RPC_SAME_REQUEST_TYPE',
    'RPC_SAME_RESPONSE_TYPE',
    'RPC_SAME_CLIENT_STREAMING',
    'RPC_SAME_SERVER_STREAMING',
    'PACKAGE_NO_DELETE',
    'PACKAGE_SAME_NAME',
    'RESERVED_MESSAGE_NO_DELETE',
    'RESERVED_ENUM_NO_DELETE',
  ],
};

type ResolveType = (name: string, message?: MessageType) => string;
type SchemaTypes = { current: ResolveType; baseline: ResolveType };
const FILE_START: Range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };

// Each side has its own declarations. Looking up the baseline against the
// editor's live workspace would hide a type shadowed by a new nested message.
function localTypeResolver(file: ProtoFile): ResolveType {
  const root = file.package?.name ?? '';
  const names = new Set<string>();
  const scopes = new Map<MessageType, string>();
  const qualify = (scope: string, name: string) => (scope ? `${scope}.${name}` : name);
  const visit = (scope: string, messages: MessageType[], enums: EnumDefinition[]) => {
    for (const item of enums) {
      names.add(qualify(scope, item.name));
    }
    for (const message of messages) {
      const fullName = qualify(scope, message.name);
      names.add(fullName);
      scopes.set(message, fullName);
      visit(fullName, messageTypesIn(message), message.nestedEnums);
    }
  };
  visit(root, messageTypesIn(file), file.enums);
  return (name, message) => {
    if (name.startsWith('.') || BUILTIN_TYPES.includes(name)) {
      return name;
    }
    let scope = (message && scopes.get(message)) ?? root;
    const first = name.split('.')[0]!;
    while (true) {
      const candidate = qualify(scope, name);
      if (names.has(candidate)) {
        return `.${candidate}`;
      }
      if (!scope || (first !== name && names.has(qualify(scope, first)))) {
        // Keep the original spelling for references outside this file.
        return name;
      }
      scope = scope.slice(0, Math.max(0, scope.lastIndexOf('.')));
    }
  };
}

export class BreakingChangeDetector {
  private settings: BreakingChangeSettings = DEFAULT_SETTINGS;
  private workspaceRoot: string = '';

  updateSettings(settings: Partial<BreakingChangeSettings>): void {
    this.settings = { ...this.settings, ...settings };
  }

  setWorkspaceRoot(root: string): void {
    this.workspaceRoot = root;
  }

  /**
   * Check for breaking changes between current and baseline proto files
   */
  detectBreakingChanges(
    currentFile: ProtoFile,
    baselineFile: ProtoFile | null,
    severityOverride?: DiagnosticSeverity
  ): TextDiagnostic[] {
    if (
      !this.settings.enabled ||
      !baselineFile ||
      currentFile.syntaxErrors?.length ||
      baselineFile.syntaxErrors?.length
    ) {
      return [];
    }

    const diagnostics: TextDiagnostic[] = [];
    const changes = this.compareFiles(currentFile, baselineFile);

    for (const change of changes) {
      if (this.settings.rules.includes(change.rule)) {
        diagnostics.push({
          severity:
            change.severity === 'error' ? (severityOverride ?? DiagnosticSeverity.Error) : DiagnosticSeverity.Warning,
          range: change.range,
          message: `Breaking change: ${change.message}`,
          source: 'protobuf-breaking',
          code: change.rule,
        });
      }
    }

    return diagnostics;
  }

  /**
   * An explicit editor command is independent of background linting. Snapshot
   * the settings before I/O so one review never mixes two different baselines.
   */
  async review(uri: string, text: string, parser: IProtoParser): Promise<BreakingReview> {
    const currentURI = URI.parse(uri);
    const filePath = currentURI.fsPath;
    if (currentURI.scheme !== 'file' || !path.isAbsolute(filePath)) {
      return { status: 'unavailable', reason: 'Save the current schema to a local file before comparing.' };
    }
    const settings = { ...this.settings, enabled: true };
    const snapshot = new BreakingChangeDetector();
    snapshot.setWorkspaceRoot(this.workspaceRoot);
    snapshot.updateSettings(settings);
    let baseline: string;
    if (settings.againstStrategy === 'git') {
      baseline = settings.againstGitRef || 'HEAD~1';
      if (!validGitRevision(baseline)) {
        return { status: 'unavailable', reason: 'Choose a Git revision such as HEAD, main or a commit ID.' };
      }
    } else if (settings.againstStrategy === 'file') {
      if (!settings.againstFilePath.trim()) {
        return { status: 'unavailable', reason: 'Set protobuf.breaking.againstFilePath to an earlier .proto file.' };
      }
      const target = path.resolve(this.workspaceRoot, settings.againstFilePath);
      if (path.relative(filePath, target) === '') {
        return { status: 'unavailable', reason: 'Choose a baseline file different from the active schema.' };
      }
      baseline = path.basename(target);
    } else {
      return { status: 'unavailable', reason: 'Choose git or file for protobuf.breaking.againstStrategy.' };
    }
    const source = await snapshot.getBaseline(filePath);
    if (!source?.trim()) {
      return {
        status: 'unavailable',
        reason:
          settings.againstStrategy === 'git'
            ? `Could not read this file at ${baseline}. Check the revision and the file’s path in Git.`
            : `Choose a readable, nonempty file different from the active schema. Check protobuf.breaking.againstFilePath (${baseline}).`,
      };
    }
    const read = (content: string): ProtoFile | undefined => {
      try {
        const file = parser.parse(content, uri);
        if (
          !file.syntaxErrors?.length &&
          (file.syntax ||
            file.edition ||
            file.package ||
            file.messages.length ||
            file.enums.length ||
            file.services.length ||
            file.extends.length ||
            file.imports.length ||
            file.options.length)
        ) {
          return file;
        }
      } catch {
        // Report a failed comparison without embedding source or parser errors.
      }
      return undefined;
    };
    const before = read(source);
    if (!before) {
      return {
        status: 'unavailable',
        reason: `Could not parse a schema from ${baseline}. Check the baseline for syntax errors.`,
      };
    }
    const after = read(text);
    if (!after) {
      return { status: 'unavailable', reason: 'Check the active schema for syntax errors or missing declarations.' };
    }
    const changes = snapshot.detectBreakingChanges(after, before).map(change => ({
      code: String(change.code),
      message: change.message,
      location: change.range.start,
      level: change.severity === DiagnosticSeverity.Warning ? ('warning' as const) : ('error' as const),
    }));
    return { status: 'checked', baseline, changes };
  }

  async getBaseline(filePath: string): Promise<string | null> {
    if (this.settings.againstStrategy === 'git') {
      return readGitSchema(filePath, this.settings.againstGitRef || 'HEAD~1').catch(() => null);
    } else if (this.settings.againstStrategy === 'file') {
      return this.getBaselineFromFile(filePath);
    } else {
      return null;
    }
  }

  private async getBaselineFromFile(activePath: string): Promise<string | null> {
    const baselinePath = this.settings.againstFilePath;
    if (!baselinePath.trim()) {
      return null;
    }

    const fullPath = path.isAbsolute(baselinePath) ? baselinePath : path.join(this.workspaceRoot, baselinePath);

    if (path.relative(activePath, fullPath) === '') {
      return null;
    }
    try {
      // Links and case aliases can point back to the editor. Compare file
      // identities so independent, byte-identical snapshots still work.
      const [baseline, active] = await Promise.all([
        fs.stat(fullPath, { bigint: true }),
        fs.stat(activePath, { bigint: true }).catch(() => undefined),
      ]);
      if (
        !baseline.isFile() ||
        (active && baseline.ino !== 0n && baseline.dev === active.dev && baseline.ino === active.ino)
      ) {
        return null;
      }
      const content = await fs.readFile(fullPath, 'utf-8');
      return content;
    } catch {
      return null;
    }
  }

  private compareFiles(current: ProtoFile, baseline: ProtoFile): BreakingChange[] {
    const changes: BreakingChange[] = [];
    const types = { current: localTypeResolver(current), baseline: localTypeResolver(baseline) };

    // Compare packages
    if (baseline.package && !current.package) {
      changes.push({
        rule: 'PACKAGE_NO_DELETE',
        severity: 'error',
        message: `Package '${baseline.package.name}' was deleted`,
        range: FILE_START,
        oldValue: baseline.package.name,
      });
    } else if (
      current.package &&
      current.package.name !== baseline.package?.name &&
      (baseline.package ||
        baseline.messages.length ||
        baseline.enums.length ||
        baseline.services.length ||
        baseline.extends.length)
    ) {
      const oldName = baseline.package?.name ?? '(no package)';
      changes.push({
        rule: 'PACKAGE_SAME_NAME',
        severity: 'error',
        message: `Package changed from '${oldName}' to '${current.package.name}'`,
        range: current.package.range,
        oldValue: oldName,
        newValue: current.package.name,
      });
    }

    changes.push(...this.compareExtensions(current, baseline, types, current.package?.name ?? ''));

    // Compare messages
    const baselineMessages = this.indexByName(baseline.messages);
    const currentMessages = this.indexByName(current.messages);

    for (const [name, baselineMsg] of baselineMessages) {
      const currentMsg = currentMessages.get(name);

      if (!currentMsg) {
        changes.push({
          rule: 'MESSAGE_NO_DELETE',
          severity: 'error',
          message: `Message '${name}' was deleted`,
          range: FILE_START,
        });
      } else {
        changes.push(...this.compareMessages(currentMsg, baselineMsg, types));
      }
    }

    // Compare enums
    const baselineEnums = this.indexByName(baseline.enums);
    const currentEnums = this.indexByName(current.enums);

    for (const [name, baselineEnum] of baselineEnums) {
      const currentEnum = currentEnums.get(name);

      if (!currentEnum) {
        changes.push({
          rule: 'ENUM_NO_DELETE',
          severity: 'error',
          message: `Enum '${name}' was deleted`,
          range: FILE_START,
        });
      } else {
        changes.push(...this.compareEnums(currentEnum, baselineEnum));
      }
    }

    // Compare services
    const baselineServices = this.indexByName(baseline.services);
    const currentServices = this.indexByName(current.services);

    for (const [name, baselineService] of baselineServices) {
      const currentService = currentServices.get(name);

      if (!currentService) {
        changes.push({
          rule: 'SERVICE_NO_DELETE',
          severity: 'error',
          message: `Service '${name}' was deleted`,
          range: FILE_START,
        });
      } else {
        changes.push(...this.compareServices(currentService, baselineService, types));
      }
    }

    return changes;
  }

  // Ordinary fields, maps, oneof members and proto2 groups share one tag space.
  // Never synthesize a map-entry message or a proto3 optional oneof here.
  private contractFields(
    message: MessageType | ExtendDefinition,
    resolve: ResolveType,
    scope?: MessageType
  ): ContractField[] {
    const fieldType = (field: FieldDefinition) => resolve(field.fieldType, message.type === 'extend' ? scope : message);
    const fields: ContractField[] = message.fields.map(field => ({ ...field, fieldType: fieldType(field) }));
    for (const group of message.groups) {
      fields.push({
        group,
        name: group.name,
        nameRange: group.nameRange,
        number: group.number,
        modifier: group.modifier,
        options: group.fieldOptions,
        fieldType: 'group',
        fieldTypeRange: group.nameRange,
      });
    }
    if (message.type === 'extend') {
      return fields;
    }
    for (const map of message.maps) {
      fields.push({
        ...map,
        fieldType: `map<${map.keyType}, ${resolve(map.valueType, message)}>`,
        fieldTypeRange: map.range,
      });
    }
    for (const oneof of message.oneofs) {
      for (const field of oneof.fields) {
        fields.push({ ...field, fieldType: fieldType(field), oneof: oneof.name });
      }
    }
    return fields;
  }

  private compareExtensions(
    current: ProtoFile | MessageType,
    baseline: ProtoFile | MessageType,
    types: SchemaTypes,
    owner: string
  ): BreakingChange[] {
    if (!baseline.extends?.length) {
      return [];
    }
    // Names belong to the enclosing scope. Numbers belong to the extended
    // message, even when one target is extended by multiple separate blocks.
    const collect = (source: ProtoFile | MessageType, resolve: ResolveType) => {
      const scope = source.type === 'file' ? undefined : source;
      return (source.extends ?? []).flatMap(block => {
        const target = resolve(block.extendType, scope);
        return this.contractFields(block, resolve, scope).map(field => ({
          ...field,
          target,
          targetRange: block.extendTypeRange,
          key: `${target}:${field.number}`,
        }));
      });
    };
    const previous = collect(baseline, types.baseline);
    const next = collect(current, types.current);
    const previousNames = new Set(previous.map(field => field.name));
    const byName = this.indexByName(next);
    const byTag = new Map(next.map(field => [field.key, field]));
    const changes: BreakingChange[] = [];
    for (const field of previous) {
      const onTag = byTag.get(field.key);
      const replacement = byName.get(field.name) ?? (onTag && !previousNames.has(onTag.name) ? onTag : undefined);
      const name = owner ? `${owner}.${field.name}` : field.name;
      if (!replacement) {
        changes.push({
          rule: 'EXTENSION_NO_DELETE',
          severity: 'error',
          message: `Extension '${name}' (number ${field.number}) on '${field.target}' was deleted`,
          range: current.type === 'file' ? (current.package?.range ?? FILE_START) : current.nameRange,
        });
        continue;
      }
      if (field.target !== replacement.target) {
        changes.push({
          rule: 'EXTENSION_SAME_EXTENDEE',
          severity: 'error',
          message: `Extension '${name}' changed its target from '${field.target}' to '${replacement.target}'`,
          range: replacement.targetRange,
        });
      }
      changes.push(...this.compareField(replacement, field, owner, replacement.target));
      if (replacement.group && field.group) {
        changes.push(...this.compareMessages(replacement.group, field.group, types, name));
      }
    }
    return changes;
  }

  private jsonName(field: ContractField): string {
    const explicit = field.options?.find(option => option.name === 'json_name')?.value;
    if (typeof explicit === 'string') {
      return explicit;
    }
    // Protobuf removes underscores and capitalizes the next character. It
    // preserves existing capitals instead of lowercasing the first segment.
    const name = field.group ? field.name.toLowerCase() : field.name;
    return name.replace(/_+([^_])?/g, (_, next?: string) => next?.toUpperCase() ?? '');
  }

  private compareField(
    current: ContractField,
    baseline: ContractField,
    owner: string,
    target?: string
  ): BreakingChange[] {
    const changes: BreakingChange[] = [];
    const name = owner ? `${owner}.${current.name}` : current.name;
    const label = target ? `Extension '${name}' on '${target}'` : `Field '${name}'`;
    const change = (
      rule: BreakingChangeRule,
      property: string,
      oldValue: string,
      newValue: string,
      severity: BreakingChange['severity'],
      range = current.nameRange
    ) => {
      if (oldValue !== newValue) {
        changes.push({
          rule,
          severity,
          oldValue,
          newValue,
          range,
          message: `${label} ${property} changed from '${oldValue}' to '${newValue}'`,
        });
      }
    };

    change('FIELD_SAME_NUMBER', 'number', String(baseline.number), String(current.number), 'error');
    change('FIELD_SAME_TYPE', 'type', baseline.fieldType, current.fieldType, 'error', current.fieldTypeRange);
    if (baseline.name !== current.name) {
      changes.push({
        rule: 'FIELD_SAME_NAME',
        severity: 'warning',
        message: `${target ? 'Extension' : 'Field'} ${current.number} in '${target ?? owner}' name changed from '${baseline.name}' to '${current.name}'`,
        range: current.nameRange,
        oldValue: baseline.name,
        newValue: current.name,
      });
    }
    if (!target && (baseline.name === current.name || !this.settings.rules.includes('FIELD_SAME_NAME'))) {
      change('FIELD_SAME_JSON_NAME', 'JSON name', this.jsonName(baseline), this.jsonName(current), 'warning');
    }
    const cardinality = [baseline.modifier, current.modifier].some(
      label => label === 'required' || label === 'repeated'
    );
    change(
      'FIELD_SAME_LABEL',
      'label',
      baseline.modifier ?? 'singular',
      current.modifier ?? 'singular',
      cardinality ? 'error' : 'warning'
    );
    change('FIELD_SAME_ONEOF', 'oneof membership', baseline.oneof ?? '(none)', current.oneof ?? '(none)', 'warning');
    return changes;
  }

  private compareMessages(
    current: MessageType,
    baseline: MessageType,
    types: SchemaTypes,
    owner = current.name
  ): BreakingChange[] {
    const changes = this.compareReservations(current, baseline, owner);
    changes.push(...this.compareExtensions(current, baseline, types, owner));
    this.compareRanges(current.extensions, baseline.extensions, MAX_FIELD_NUMBER, item => {
      changes.push({
        rule: 'EXTENSION_MESSAGE_NO_DELETE',
        severity: 'error',
        message: `Message '${owner}' no longer allows extensions at ${item}`,
        range: current.nameRange,
      });
    });
    const optionEnabled = (message: MessageType, name: string) =>
      message.options.some(option => option.name === name && option.value === true);
    if (optionEnabled(current, 'message_set_wire_format') !== optionEnabled(baseline, 'message_set_wire_format')) {
      changes.push({
        rule: 'MESSAGE_SAME_MESSAGE_SET_WIRE_FORMAT',
        severity: 'error',
        message: `Message '${owner}' changed its message_set_wire_format option`,
        range: current.nameRange,
      });
    }
    if (
      optionEnabled(current, 'no_standard_descriptor_accessor') &&
      !optionEnabled(baseline, 'no_standard_descriptor_accessor')
    ) {
      changes.push({
        rule: 'MESSAGE_NO_REMOVE_STANDARD_DESCRIPTOR_ACCESSOR',
        severity: 'warning',
        message: `Message '${owner}' disabled its standard descriptor accessor`,
        range: current.nameRange,
      });
    }
    const previous = this.contractFields(baseline, types.baseline);
    const previousNames = new Set(previous.map(field => field.name));
    const next = this.contractFields(current, types.current);
    const currentByName = this.indexByName(next);
    const currentByNumber = new Map(next.map(field => [field.number, field]));
    const matched = new Set<ContractField>();

    for (const field of previous) {
      // Prefer the same name when a tag has moved. Checking the old number
      // alone would mistake a swap for two renames, or miss a reserved tag.
      const byTag = currentByNumber.get(field.number);
      const replacement =
        currentByName.get(field.name) ?? (byTag && !previousNames.has(byTag.name) ? byTag : undefined);
      if (replacement) {
        matched.add(replacement);
        changes.push(...this.compareField(replacement, field, owner));
        if (replacement.group && field.group) {
          changes.push(...this.compareMessages(replacement.group, field.group, types, `${owner}.${replacement.name}`));
        }
        continue;
      }

      const required = field.modifier === 'required';
      const reserved = this.reservesNumber(current, field.number);
      changes.push(...this.checkDeletionReservations(current, owner, field, !!byTag));
      if (required || !reserved) {
        changes.push({
          rule: 'FIELD_NO_DELETE',
          severity: 'error',
          message: required
            ? `Required field '${owner}.${field.name}' (number ${field.number}) was deleted`
            : `Field '${owner}.${field.name}' (number ${field.number}) was deleted without reserving the field number`,
          range: current.nameRange,
        });
      }
    }
    for (const field of next) {
      if (field.modifier === 'required' && !matched.has(field)) {
        changes.push({
          rule: 'FIELD_NO_REQUIRED_ADD',
          severity: 'error',
          message: `Required field '${owner}.${field.name}' (number ${field.number}) was added to an existing message`,
          range: field.nameRange,
        });
      }
    }

    const messages = this.indexByName(current.nestedMessages);
    for (const nested of baseline.nestedMessages) {
      const replacement = messages.get(nested.name);
      const name = `${owner}.${nested.name}`;
      if (replacement) {
        changes.push(...this.compareMessages(replacement, nested, types, name));
      } else {
        changes.push({
          rule: 'MESSAGE_NO_DELETE',
          severity: 'error',
          message: `Nested message '${name}' was deleted`,
          range: current.nameRange,
        });
      }
    }

    const enums = this.indexByName(current.nestedEnums);
    for (const nested of baseline.nestedEnums) {
      const replacement = enums.get(nested.name);
      const name = `${owner}.${nested.name}`;
      if (replacement) {
        changes.push(...this.compareEnums(replacement, nested, name));
      } else {
        changes.push({
          rule: 'ENUM_NO_DELETE',
          severity: 'error',
          message: `Nested enum '${name}' was deleted`,
          range: current.nameRange,
        });
      }
    }
    return changes;
  }

  private compareEnums(current: EnumDefinition, baseline: EnumDefinition, owner = current.name): BreakingChange[] {
    const changes = this.compareReservations(current, baseline, owner);
    const byName = this.indexByName(current.values);
    const oldNames = new Set(baseline.values.map(value => value.name));
    const byNumber = new Map<number, EnumDefinition['values']>();
    const oldCounts = new Map<number, number>();
    for (const value of current.values) {
      const bucket = byNumber.get(value.number) ?? [];
      bucket.push(value);
      byNumber.set(value.number, bucket);
    }
    for (const value of baseline.values) {
      // Text and JSON serializers prefer the first declared alias of each
      // number. Removed and renumbered names have their own diagnostics below.
      const first = byNumber.get(value.number)?.[0];
      if (
        !oldCounts.has(value.number) &&
        first &&
        first.name !== value.name &&
        byName.get(value.name)?.number === value.number
      ) {
        changes.push({
          rule: 'ENUM_SAME_FIRST_ALIAS',
          severity: 'warning',
          message: `Enum '${owner}' changed the preferred name of number ${value.number} from '${value.name}' to '${first.name}'`,
          range: first.nameRange,
        });
      }
      oldCounts.set(value.number, (oldCounts.get(value.number) ?? 0) + 1);
    }

    const before = baseline.values[0];
    const after = current.values[0];
    if (before && after && before.number !== after.number && byName.get(before.name)?.number === before.number) {
      changes.push({
        rule: 'ENUM_SAME_DEFAULT',
        severity: 'warning',
        message: `Enum '${owner}' changed its implicit default from '${before.name}' (${before.number}) to '${after.name}' (${after.number})`,
        range: after.nameRange,
      });
    }

    for (const value of baseline.values) {
      const sameName = byName.get(value.name);
      if (sameName) {
        if (sameName.number !== value.number) {
          changes.push({
            rule: 'ENUM_VALUE_SAME_NUMBER',
            severity: 'error',
            message: `Enum value '${owner}.${value.name}' number changed from ${value.number} to ${sameName.number}`,
            oldValue: String(value.number),
            newValue: String(sameName.number),
            range: sameName.nameRange,
          });
        }
        continue;
      }
      const remaining = byNumber.get(value.number) ?? [];
      const successor = remaining[0];
      // A replacement is unambiguous only for a one-to-one name change.
      // An existing alias is not a new spelling of a removed sibling.
      if (successor && remaining.length === 1 && oldCounts.get(value.number) === 1 && !oldNames.has(successor.name)) {
        changes.push({
          rule: 'ENUM_VALUE_SAME_NAME',
          severity: 'warning',
          message: `Enum value ${value.number} in '${owner}' renamed from '${value.name}' to '${successor.name}'`,
          oldValue: value.name,
          newValue: successor.name,
          range: successor.nameRange,
        });
      } else {
        changes.push(...this.checkDeletionReservations(current, owner, value, !!successor));
        changes.push({
          rule: 'ENUM_VALUE_NO_DELETE',
          severity: successor ? 'warning' : 'error',
          message: successor
            ? `Enum name '${owner}.${value.name}' was removed while number ${value.number} is still declared`
            : `Enum value '${value.name}' (number ${value.number}) was deleted from '${owner}'`,
          oldValue: value.name,
          range: current.nameRange,
        });
      }
    }
    return changes;
  }

  private reservesNumber(current: MessageType | EnumDefinition, number: number): boolean {
    return current.reserved.some(statement =>
      statement.ranges.some(({ start, end }) => number >= start && (end === 'max' || number <= end))
    );
  }

  private checkDeletionReservations(
    current: MessageType | EnumDefinition,
    owner: string,
    removed: { name: string; number: number },
    numberInUse: boolean
  ): BreakingChange[] {
    const changes: BreakingChange[] = [];
    const kind = current.type === 'enum' ? 'ENUM_VALUE' : 'FIELD';
    const label = `${current.type === 'enum' ? 'Enum value' : 'Field'} '${owner}.${removed.name}'`;
    const numberRule = `${kind}_NO_DELETE_UNLESS_NUMBER_RESERVED` as const;
    const nameRule = `${kind}_NO_DELETE_UNLESS_NAME_RESERVED` as const;
    if (!numberInUse && this.settings.rules.includes(numberRule) && !this.reservesNumber(current, removed.number)) {
      changes.push({
        rule: numberRule,
        severity: 'error',
        message: `${label} was deleted without reserving number ${removed.number}`,
        range: current.nameRange,
      });
    }
    if (this.settings.rules.includes(nameRule) && !current.reserved.some(item => item.names.includes(removed.name))) {
      changes.push({
        rule: nameRule,
        severity: 'warning',
        message: `${label} was deleted without reserving its name`,
        range: current.nameRange,
      });
    }
    return changes;
  }

  private compareReservations(
    current: MessageType | EnumDefinition,
    baseline: MessageType | EnumDefinition,
    owner: string
  ): BreakingChange[] {
    const changes: BreakingChange[] = [];
    if (!baseline.reserved.length) {
      return changes;
    }
    const isEnum = current.type === 'enum';
    const removed = (item: string) =>
      changes.push({
        rule: isEnum ? 'RESERVED_ENUM_NO_DELETE' : 'RESERVED_MESSAGE_NO_DELETE',
        severity: 'warning',
        message: `${isEnum ? 'Enum' : 'Message'} '${owner}' no longer reserves ${item}`,
        range: current.nameRange,
      });
    const names = new Set(current.reserved.flatMap(statement => statement.names));
    for (const name of new Set(baseline.reserved.flatMap(statement => statement.names))) {
      if (!names.has(name)) {
        removed(`name '${name}'`);
      }
    }

    this.compareRanges(current.reserved, baseline.reserved, isEnum ? 2147483647 : MAX_FIELD_NUMBER, removed);
    return changes;
  }

  private compareRanges(
    current: { ranges: ReservedRange[] }[],
    baseline: { ranges: ReservedRange[] }[],
    max: number,
    removed: (item: string) => void
  ): void {
    if (!baseline.length) {
      return;
    }
    // Treat equivalent split, reordered and merged ranges identically. A
    // "to max" interval can span billions of tags, so never enumerate them.
    const normalize = (statements: typeof current) => {
      const ranges = statements
        .flatMap(statement => statement.ranges)
        .map(({ start, end }) => ({ start, end: end === 'max' ? max : end }))
        .sort((a, b) => a.start - b.start);
      const merged: typeof ranges = [];
      for (const range of ranges) {
        const last = merged.at(-1);
        if (last && last.end + 1 >= range.start) {
          last.end = Math.max(last.end, range.end);
        } else {
          merged.push(range);
        }
      }
      return merged;
    };
    const gap = (start: number, end: number) =>
      removed(start === end ? `number ${start}` : `numbers ${start} to ${end}`);
    const now = normalize(current);
    let index = 0;
    for (const range of normalize(baseline)) {
      let tag = range.start;
      while (tag <= range.end) {
        const covering = now[index];
        if (!covering || covering.start > range.end) {
          gap(tag, range.end);
          break;
        }
        if (covering.start > tag) {
          gap(tag, covering.start - 1);
        }
        tag = Math.max(tag, covering.end + 1);
        if (covering.end <= range.end) {
          index++;
        }
      }
    }
  }

  private compareServices(
    current: ServiceDefinition,
    baseline: ServiceDefinition,
    types: SchemaTypes
  ): BreakingChange[] {
    const changes: BreakingChange[] = [];

    // Index baseline RPCs by name
    const baselineRpcs = new Map<string, RpcDefinition>();
    for (const rpc of baseline.rpcs) {
      baselineRpcs.set(rpc.name, rpc);
    }

    const currentRpcs = this.indexByName(current.rpcs);
    for (const [name, baselineRpc] of baselineRpcs) {
      const currentRpc = currentRpcs.get(name);

      if (!currentRpc) {
        changes.push({
          rule: 'RPC_NO_DELETE',
          severity: 'error',
          message: `RPC '${name}' was deleted from service '${current.name}'`,
          range: current.nameRange,
        });
      } else {
        // Check request type
        const currentRequestType = types.current(currentRpc.requestType ?? currentRpc.inputType);
        const baselineRequestType = types.baseline(baselineRpc.requestType ?? baselineRpc.inputType);
        const currentResponseType = types.current(currentRpc.responseType ?? currentRpc.outputType);
        const baselineResponseType = types.baseline(baselineRpc.responseType ?? baselineRpc.outputType);
        const currentRequestStreaming = currentRpc.requestStreaming ?? currentRpc.inputStream ?? false;
        const baselineRequestStreaming = baselineRpc.requestStreaming ?? baselineRpc.inputStream ?? false;
        const currentResponseStreaming = currentRpc.responseStreaming ?? currentRpc.outputStream ?? false;
        const baselineResponseStreaming = baselineRpc.responseStreaming ?? baselineRpc.outputStream ?? false;
        const requestTypeRange = currentRpc.requestTypeRange ?? currentRpc.inputTypeRange ?? currentRpc.nameRange;
        const responseTypeRange = currentRpc.responseTypeRange ?? currentRpc.outputTypeRange ?? currentRpc.nameRange;

        if (currentRequestType !== baselineRequestType) {
          changes.push({
            rule: 'RPC_SAME_REQUEST_TYPE',
            severity: 'error',
            message: `RPC '${current.name}.${name}' request type changed from '${baselineRequestType}' to '${currentRequestType}'`,
            range: requestTypeRange,
          });
        }

        // Check response type
        if (currentResponseType !== baselineResponseType) {
          changes.push({
            rule: 'RPC_SAME_RESPONSE_TYPE',
            severity: 'error',
            message: `RPC '${current.name}.${name}' response type changed from '${baselineResponseType}' to '${currentResponseType}'`,
            range: responseTypeRange,
          });
        }

        // Check streaming changes
        if (currentRequestStreaming !== baselineRequestStreaming) {
          changes.push({
            rule: 'RPC_SAME_CLIENT_STREAMING',
            severity: 'error',
            message: `RPC '${current.name}.${name}' client streaming changed from ${baselineRequestStreaming} to ${currentRequestStreaming}`,
            range: currentRpc.nameRange,
          });
        }

        if (currentResponseStreaming !== baselineResponseStreaming) {
          changes.push({
            rule: 'RPC_SAME_SERVER_STREAMING',
            severity: 'error',
            message: `RPC '${current.name}.${name}' server streaming changed from ${baselineResponseStreaming} to ${currentResponseStreaming}`,
            range: currentRpc.nameRange,
          });
        }
      }
    }

    return changes;
  }

  private indexByName<T extends { name: string }>(items: T[]): Map<string, T> {
    const map = new Map<string, T>();
    for (const item of items) {
      map.set(item.name, item);
    }
    return map;
  }
}

export const breakingChangeDetector = new BreakingChangeDetector();
