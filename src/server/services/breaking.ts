/**
 * Breaking Change Detection for Protocol Buffers
 * Compares proto files against a baseline to detect breaking API changes
 */

import type { IProtoParser } from '../core/parserFactory';
import type { BreakingReview } from '../../shared/breaking';
import { URI } from 'vscode-uri';
import type { Range } from 'vscode-languageserver/node';
import { DiagnosticSeverity } from 'vscode-languageserver/node';
import type { TextDiagnostic } from '../providers/diagnostics/types';
import type {
  ProtoFile,
  MessageDefinition,
  EnumDefinition,
  ServiceDefinition,
  FieldDefinition,
  RpcDefinition,
} from '../core/ast';
import { spawn } from 'child_process';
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
  | 'ENUM_NO_DELETE'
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

type MessageScope = MessageDefinition | MessageDefinition['groups'][number];
type ContractField = Pick<
  FieldDefinition,
  'name' | 'nameRange' | 'number' | 'fieldType' | 'fieldTypeRange' | 'modifier' | 'options'
> & {
  oneof?: string;
  group?: MessageDefinition['groups'][number];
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
    'ENUM_NO_DELETE',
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

// A revision belongs before the path in Git's revision:path expression.
function validRevision(value: string): boolean {
  return value.length > 0 && !value.startsWith('-') && !/[:\s\p{Cc}]/u.test(value);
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
    if (!this.settings.enabled || !baselineFile) {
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
      if (!validRevision(baseline)) {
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
      return this.getBaselineFromGit(filePath);
    } else if (this.settings.againstStrategy === 'file') {
      return this.getBaselineFromFile(filePath);
    } else {
      return null;
    }
  }

  /**
   * Get baseline file content from git
   */
  private async getBaselineFromGit(filePath: string): Promise<string | null> {
    return new Promise(resolve => {
      // Resolve Git paths from the active file, including nested repositories
      // and the second or later folder in a multi-root workspace.
      const relativePath = path.basename(filePath);
      const cwd = path.dirname(filePath);
      const ref = this.settings.againstGitRef || 'HEAD~1';

      if (!validRevision(ref)) {
        resolve(null);
        return;
      }

      const proc = spawn('git', ['show', `${ref}:./${relativePath}`, '--'], {
        cwd,
        timeout: 15_000,
        shell: false,
      });

      const chunks: Buffer[] = [];

      proc.stdout?.on('data', (data: Buffer) => {
        chunks.push(data);
      });

      proc.stderr?.on('data', (data: Buffer) => {
        // Capture stderr for debugging purposes (not currently used)
        data.toString('utf8');
      });

      proc.on('close', (code: number | null) => {
        if (code === 0) {
          resolve(Buffer.concat(chunks).toString('utf8'));
        } else {
          // File might not exist in baseline
          resolve(null);
        }
      });

      proc.on('error', () => {
        resolve(null);
      });
    });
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

    // Compare packages
    if (baseline.package && !current.package) {
      changes.push({
        rule: 'PACKAGE_NO_DELETE',
        severity: 'error',
        message: `Package '${baseline.package.name}' was deleted`,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        oldValue: baseline.package.name,
      });
    } else if (
      current.package &&
      current.package.name !== baseline.package?.name &&
      (baseline.package || baseline.messages.length || baseline.enums.length || baseline.services.length)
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
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        });
      } else {
        changes.push(...this.compareMessages(currentMsg, baselineMsg));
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
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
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
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        });
      } else {
        changes.push(...this.compareServices(currentService, baselineService));
      }
    }

    return changes;
  }

  // Ordinary fields, maps, oneof members and proto2 groups share one tag space.
  // Never synthesize a map-entry message or a proto3 optional oneof here.
  private contractFields(message: MessageScope): ContractField[] {
    const fields: ContractField[] = [...message.fields];
    for (const map of message.maps) {
      fields.push({ ...map, fieldType: `map<${map.keyType}, ${map.valueType}>`, fieldTypeRange: map.range });
    }
    for (const oneof of message.oneofs) {
      for (const field of oneof.fields) {
        fields.push({ ...field, oneof: oneof.name });
      }
    }
    for (const group of message.groups) {
      fields.push({
        group,
        name: group.name,
        nameRange: group.nameRange,
        number: group.number,
        modifier: group.modifier,
        fieldType: 'group',
        fieldTypeRange: group.nameRange,
      });
    }
    return fields;
  }

  private jsonName(field: ContractField): string {
    const explicit = field.options?.find(option => option.name === 'json_name')?.value;
    if (typeof explicit === 'string') {
      return explicit;
    }
    // Protobuf removes underscores and capitalizes the next character. It
    // preserves existing capitals instead of lowercasing the first segment.
    return field.name.replace(/_+([^_])?/g, (_, next?: string) => next?.toUpperCase() ?? '');
  }

  private compareField(current: ContractField, baseline: ContractField, owner: string): BreakingChange[] {
    const changes: BreakingChange[] = [];
    const name = `${owner}.${current.name}`;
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
          message: `Field '${name}' ${property} changed from '${oldValue}' to '${newValue}'`,
        });
      }
    };

    change('FIELD_SAME_NUMBER', 'number', String(baseline.number), String(current.number), 'error');
    change('FIELD_SAME_TYPE', 'type', baseline.fieldType, current.fieldType, 'error', current.fieldTypeRange);
    if (baseline.name !== current.name) {
      changes.push({
        rule: 'FIELD_SAME_NAME',
        severity: 'warning',
        message: `Field ${current.number} in '${owner}' name changed from '${baseline.name}' to '${current.name}'`,
        range: current.nameRange,
        oldValue: baseline.name,
        newValue: current.name,
      });
    } else {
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
    if (baseline.group && current.group) {
      changes.push(...this.compareMessages(current.group, baseline.group, name));
    }
    return changes;
  }

  private compareMessages(current: MessageScope, baseline: MessageScope, owner = current.name): BreakingChange[] {
    const changes = this.compareReservations(current, baseline, owner);
    const previous = this.contractFields(baseline);
    const previousNames = new Set(previous.map(field => field.name));
    const next = this.contractFields(current);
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
        continue;
      }

      const required = field.modifier === 'required';
      const reserved = current.reserved.some(statement =>
        statement.ranges.some(({ start, end }) => field.number >= start && (end === 'max' || field.number <= end))
      );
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
        changes.push(...this.compareMessages(replacement, nested, name));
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
      oldCounts.set(value.number, (oldCounts.get(value.number) ?? 0) + 1);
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

  private compareReservations(
    current: MessageScope | EnumDefinition,
    baseline: MessageScope | EnumDefinition,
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

    // Treat equivalent split, reordered and merged ranges identically. A
    // "to max" interval can span billions of tags, so never enumerate them.
    const normalize = (statements: MessageDefinition['reserved']) => {
      const max = isEnum ? 2147483647 : 536870911;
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
    const now = normalize(current.reserved);
    let index = 0;
    for (const range of normalize(baseline.reserved)) {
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
    return changes;
  }

  private compareServices(current: ServiceDefinition, baseline: ServiceDefinition): BreakingChange[] {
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
        const currentRequestType = currentRpc.requestType ?? currentRpc.inputType;
        const baselineRequestType = baselineRpc.requestType ?? baselineRpc.inputType;
        const currentResponseType = currentRpc.responseType ?? currentRpc.outputType;
        const baselineResponseType = baselineRpc.responseType ?? baselineRpc.outputType;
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
