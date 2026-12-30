/**
 * Semantic Analyzer for Protocol Buffers
 * Provides symbol resolution and cross-file analysis
 * Supports both standard protobuf and buf-style imports
 */

import type {
  ProtoFile,
  ExtendDefinition,
  FieldDefinition,
  MapFieldDefinition,
  MessageType,
  EnumDefinition,
  Position,
  ServiceDefinition,
  SymbolInfo,
  Location,
} from '../core/ast';
import { SymbolKind, BUILTIN_TYPES, messageTypesIn } from '../core/ast';
import * as path from 'path';
import { URI } from 'vscode-uri';
import { bufConfigProvider } from '../services/bufConfig';
import { parsePathMapping } from '../utils/protoPaths';
import { logger } from '../utils/logger';
import { isPositionInRange } from '../utils/utils';
import { collectTypeReferences, typeIdentifierRanges, type TypeReference } from './typeReferences';

export function collectAncestorDirectories(
  directory: string,
  dirname: (value: string) => string = path.dirname
): string[] {
  const ancestors: string[] = [];
  let current = directory;
  while (current && current !== '.') {
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    ancestors.push(current);
    current = parent;
  }
  return ancestors;
}

function withinScope(name: string, scope: string): boolean {
  return name === scope || name.startsWith(scope + '.');
}

interface ResolvedReference {
  symbol: SymbolInfo;
  range: Location['range'];
}

type Candidate =
  { uri: string; use: TypeReference; parts?: ResolvedReference[] } | { uri: string; parts: ResolvedReference[] };

export interface WorkspaceSymbols {
  // URI -> ProtoFile
  files: Map<string, ProtoFile>;
  // Full name -> SymbolInfo
  symbols: Map<string, SymbolInfo>;
  // URI -> import paths
  imports: Map<string, string[]>;
  // Import path -> resolved URI
  importResolutions: Map<string, string>;
}

type ImportMapping = { virtual: string; actual: string };

function normalizeMappings(mappings: ImportMapping[]): ImportMapping[] {
  return mappings
    .map(mapping => ({
      virtual: mapping.virtual.replace(/\\/g, '/').replace(/\/+$/, ''),
      actual: mapping.actual.replace(/\\/g, '/').replace(/\/+$/, ''),
    }))
    .filter(mapping => mapping.virtual.length > 0 && mapping.actual.length > 0)
    .sort((a, b) => b.virtual.length - a.virtual.length);
}

function containsPath(root: string, file: string): boolean {
  return file === root || file.startsWith(root + '/');
}

export class SemanticAnalyzer {
  private workspace: WorkspaceSymbols = {
    files: new Map(),
    symbols: new Map(),
    imports: new Map(),
    importResolutions: new Map(),
  };

  private candidates?: Map<string, Candidate[]>;
  private readonly optionResolutions = new Map<string, { file: ProtoFile; references: ResolvedReference[] }>();
  private referencedNames?: Map<string, Set<string>>;
  private readonly typeReferences = new Map<string, TypeReference[]>();
  // Keep alternative declarations only for full names shared by several files.
  private readonly shadowedSymbols = new Map<string, SymbolInfo[]>();
  private readonly fileSymbols = new Map<string, Map<string, SymbolInfo>>();
  private readonly missingImportResolutions = new Set<string>();
  private readonly visibleFileUrisCache = new Map<string, string[]>();
  private readonly normalizedUris = new Map<string, string>();
  // Several editor URIs can refer to the same decoded path. Preserve workspace order.
  private readonly filesByNormalizedUri = new Map<string, Set<string>>();

  // Configured import paths to search for proto files (e.g., from protobuf.includes setting)
  private importPaths: string[] = [];
  private readonly folderImports = new Map<string, { roots: string[]; mappings: ImportMapping[] }>();
  private readonly scopedRoots = new Set<string>();
  // Virtual path mappings (e.g., example.com/org=./) for Go-style imports
  private importPathMappings: ImportMapping[] = [];

  // Workspace roots (from VS Code workspace folders)
  private workspaceRoots: string[] = [];

  // Detected proto roots (directories containing buf.yaml, buf.work.yaml, or being common ancestors)
  private protoRoots: Set<string> = new Set();
  private rootsDirty = false;
  private explicitProtoRoots = new Set<string>();
  private fileProtoRoots = new Map<string, string[]>();

  setImportPaths(paths: string[], importsByFolder: ReadonlyMap<string, string[]> = new Map()): void {
    this.importPaths = paths;
    this.folderImports.clear();
    this.scopedRoots.clear();
    for (const [folder, includes] of importsByFolder) {
      const mappings: ImportMapping[] = [];
      const roots = includes.map(spec => {
        const mapping = parsePathMapping(spec);
        if (mapping) {
          mappings.push(mapping);
        }
        const root = path
          .normalize(mapping?.actual ?? spec)
          .replace(/\\/g, '/')
          .replace(/\/+$/, '');
        this.scopedRoots.add(root);
        return root;
      });
      this.folderImports.set(folder.replace(/\\/g, '/'), {
        roots: [...new Set(roots)],
        mappings: normalizeMappings(mappings),
      });
    }
    this.detectProtoRoots();
    // Clear import resolution cache when paths change to force re-resolution
    // This ensures diagnostics are updated when protobuf.includes or --proto_path changes
    this.clearImportResolutionCache();
  }

  setImportPathMappings(mappings: ImportMapping[]): void {
    this.importPathMappings = normalizeMappings(mappings);
    this.clearImportResolutionCache();
  }

  /** Import resolution always depends on the importing file and its roots. */
  private getImportCacheKey(sourceUri: string, importPath: string): string {
    return `${sourceUri}|||${importPath}`;
  }

  setWorkspaceRoots(roots: string[]): void {
    this.workspaceRoots = roots.map(r => r.replace(/\\/g, '/'));
    this.resetProtoRoots();
  }

  /** Discard root hints after workspace changes; retain current file/include roots. */
  resetProtoRoots(): void {
    this.explicitProtoRoots.clear();
    this.detectProtoRoots();
    this.clearImportResolutionCache();
  }

  /**
   * Get configured import paths (from protobuf.includes, --proto_path, etc.)
   */
  getImportPaths(uri?: string): string[] {
    const owner = uri && this.ownerForUri(uri);
    return owner
      ? this.importPaths
          .filter(root => this.isAllowedImport(owner, root))
          .sort((a, b) => this.importRank(owner, a) - this.importRank(owner, b))
      : [...this.importPaths];
  }

  /**
   * Get detected proto roots (directories that serve as base paths for imports)
   */
  getProtoRoots(uri?: string): string[] {
    this.ensureProtoRoots();
    const owner = uri && this.ownerForUri(uri);
    return Array.from(this.protoRoots).filter(root => this.isAllowedImport(owner, root));
  }

  /**
   * Get workspace root directories
   */
  getWorkspaceRoots(): string[] {
    return [...this.workspaceRoots];
  }

  /**
   * Add a directory as a proto root for import path resolution.
   * Proto roots are directories that serve as base paths for proto imports.
   */
  addProtoRoot(root: string): void {
    const normalizedRoot = root.replace(/\\/g, '/');
    if (!this.explicitProtoRoots.has(normalizedRoot)) {
      this.explicitProtoRoots.add(normalizedRoot);
      this.rootsDirty = true;
      this.clearImportResolutionCache();
    }
    logger.verbose(`Added proto root: ${normalizedRoot}`);
  }

  updateFile(uri: string, file: ProtoFile): void {
    const previous = this.workspace.files.get(uri);
    const previousRoots = this.fileProtoRoots.get(uri) ?? [];
    // Remove old symbols for this file
    this.removeFileSymbols(uri);

    // Store file
    this.workspace.files.set(uri, file);
    this.typeReferences.set(uri, collectTypeReferences(file));
    this.invalidateReferences();
    const normalized = this.normalizeUri(uri);
    const aliases = this.filesByNormalizedUri.get(normalized) ?? new Set<string>();
    aliases.add(uri);
    this.filesByNormalizedUri.set(normalized, aliases);

    // Extract and store imports
    const importPaths = file.imports.map(i => i.path);
    this.workspace.imports.set(uri, importPaths);

    let roots: string[] = [];
    try {
      const filePath = normalized.replace('file://', '');
      roots = [...bufConfigProvider.getProtoRoots(filePath), ...bufConfigProvider.getWorkDirectories(filePath)];
    } catch {
      // A file can be indexed without a Buf configuration.
    }
    const rootsChanged =
      !previous || previousRoots.length !== roots.length || roots.some((root, i) => previousRoots[i] !== root);
    if (rootsChanged) {
      this.fileProtoRoots.set(uri, roots);
      this.rootsDirty = true;
    }

    // Name lookup reads the current fileSymbols. A field-only change does not
    // change import paths or which other files are visible to an importer.
    if (
      rootsChanged ||
      !previous ||
      previous.imports.length !== file.imports.length ||
      file.imports.some(
        (entry, i) => entry.path !== previous.imports[i]?.path || entry.modifier !== previous.imports[i]?.modifier
      )
    ) {
      this.clearImportResolutionCache();
    }

    // Resolve imports on demand, once the other files and their roots are indexed.
    // Extract symbols
    const packageName = file.package?.name || '';

    this.extractExtensionFields(uri, file.extends, packageName);
    for (const message of messageTypesIn(file)) {
      this.extractMessageSymbols(uri, message, packageName);
    }

    for (const enumDef of file.enums) {
      this.extractEnumSymbols(uri, enumDef, packageName);
    }

    for (const service of file.services) {
      this.extractServiceSymbols(uri, service, packageName);
    }
  }

  /**
   * Normalize a URI for consistent comparison
   */
  private normalizeUri(uri: string): string {
    const cached = this.normalizedUris.get(uri);
    if (cached !== undefined) {
      return cached;
    }
    const normalized = uri.startsWith('file://')
      ? `file://${URI.parse(uri).fsPath.replace(/\\/g, '/')}`
      : uri.replace(/\\/g, '/');
    this.normalizedUris.set(uri, normalized);
    return normalized;
  }

  /** Nested workspaces belong to the closest containing folder. */
  private owningWorkspace(file: string): string | undefined {
    const normalized = file.replace(/\\/g, '/');
    let owner: string | undefined;
    for (const root of this.workspaceRoots) {
      if (
        (!owner || root.length > owner.length) &&
        (normalized === root || normalized.startsWith(root.replace(/\/$/, '') + '/'))
      ) {
        owner = root;
      }
    }
    // External dependency files can also import other files from their
    // project's include directories. Prefer the closest configured root.
    if (!owner) {
      let best = -1;
      for (const [project, { roots }] of this.folderImports) {
        for (const root of roots) {
          if (root.length > best && containsPath(root, normalized)) {
            best = root.length;
            owner = project;
          }
        }
      }
    }
    return owner;
  }

  private ownerForUri(uri: string): string | undefined {
    return this.workspaceRoots.length > 1
      ? this.owningWorkspace(this.normalizeUri(uri).replace('file://', ''))
      : undefined;
  }

  // Include roots configured only by another project must not reappear via
  // inferred roots, suffix matching, or auto-import when a local file disappears.
  private isAllowedImport(owner: string | undefined, file: string): boolean {
    const scoped = owner && this.folderImports.get(owner);
    if (!scoped || !this.scopedRoots.size) {
      return true;
    }
    const normalized = file.replace(/\\/g, '/');
    if (scoped.roots.some(root => containsPath(root, normalized))) {
      return true;
    }
    for (const root of this.scopedRoots) {
      if (containsPath(root, normalized)) {
        return false;
      }
    }
    return true;
  }

  private importRank(owner: string, file: string): number {
    const roots = this.folderImports.get(owner)?.roots;
    if (roots?.length) {
      const normalized = file.replace(/\\/g, '/');
      const index = roots.findIndex(root => containsPath(root, normalized));
      if (index >= 0) {
        return index - roots.length;
      }
    }
    const project = this.owningWorkspace(file);
    return project && project !== owner ? 1 : 0;
  }

  private mappingsFor(owner: string | undefined): ImportMapping[] {
    if (!owner) {
      return this.importPathMappings;
    }
    return (
      this.folderImports.get(owner)?.mappings ??
      [...this.importPathMappings].sort(
        (a, b) =>
          b.virtual.length - a.virtual.length || this.importRank(owner, a.actual) - this.importRank(owner, b.actual)
      )
    );
  }

  /**
   * Resolve an import path to a workspace file URI
   * Handles multiple import conventions:
   * 1. Relative imports: "./file.proto", "../dir/file.proto"
   * 2. Absolute imports from proto root: "domain/v1/file.proto" (buf style)
   * 3. Package-based imports: "google/protobuf/timestamp.proto"
   * 4. Simple filename imports: "file.proto"
   */
  private resolveImportPath(currentUri: string, importPath: string): string | undefined {
    // Check if already resolved using the appropriate cache key
    const cacheKey = this.getImportCacheKey(currentUri, importPath);
    const existing = this.workspace.importResolutions.get(cacheKey);
    if (existing) {
      return existing;
    }
    if (this.missingImportResolutions.has(cacheKey)) {
      return undefined;
    }

    const normalizedImport = importPath.replace(/\\/g, '/');

    const owner = this.ownerForUri(currentUri);
    const resolveCandidate = (candidate: string): string | undefined => {
      const normalized = candidate.replace(/\\/g, '/');
      const aliases = this.filesByNormalizedUri.get('file://' + normalized);
      let match = aliases?.values().next().value;
      // Relative include roots may occur anywhere below a workspace folder.
      if (!match && !path.isAbsolute(normalized)) {
        const suffix = '/' + normalized;
        for (const [file, uris] of this.filesByNormalizedUri) {
          if (file.endsWith(suffix)) {
            match = uris.values().next().value;
            break;
          }
        }
      }
      if (match && !this.isAllowedImport(owner, this.normalizeUri(match).replace('file://', ''))) {
        return undefined;
      }
      if (match) {
        this.workspace.importResolutions.set(cacheKey, match);
      }
      return match;
    };

    const currentPath = this.normalizeUri(currentUri).replace('file://', '');
    const mappings = this.mappingsFor(owner);
    for (const { virtual, actual } of mappings) {
      if (normalizedImport === virtual || normalizedImport.startsWith(virtual + '/')) {
        const mapped = resolveCandidate(path.posix.join(actual, normalizedImport.slice(virtual.length)));
        if (mapped) {
          return mapped;
        }
      }
    }

    const currentDir = path.posix.dirname(currentPath);
    const relative = resolveCandidate(path.posix.resolve(currentDir, normalizedImport));
    if (relative) {
      return relative;
    }

    // Preserve precedence: configured includes, the current workspace, other
    // workspaces, then inferred proto roots. Many of these roots coincide.
    const workspaceRoots = owner ? [owner, ...this.workspaceRoots] : this.workspaceRoots;
    const includes = owner ? this.getImportPaths(currentUri) : this.importPaths;
    this.ensureProtoRoots();
    const roots = new Set([...includes, ...workspaceRoots, ...this.protoRoots]);
    for (const root of roots) {
      const resolved = resolveCandidate(path.join(root, normalizedImport));
      if (resolved) {
        return resolved;
      }
    }

    // Strategy 6: Try to find by matching the import path as a suffix at any directory level
    // This handles cases where the proto root isn't at the workspace root
    for (const [fileUri] of this.workspace.files) {
      const normalizedUri = this.normalizeUri(fileUri);
      const uriPath = normalizedUri.replace('file://', '');

      // Match the complete import path at a directory boundary. A substring
      // match would accept names such as "common.proto.generated.proto".
      const importPathWithSlash = '/' + normalizedImport;
      if (uriPath.endsWith(importPathWithSlash) && this.isAllowedImport(owner, uriPath)) {
        this.workspace.importResolutions.set(cacheKey, fileUri);
        return fileUri;
      }
    }

    this.missingImportResolutions.add(cacheKey);
    return undefined;
  }

  // Workspace scans can add or remove thousands of files before the next
  // lookup. Compute the ordered list once when the first caller needs it.
  private ensureProtoRoots(): void {
    if (this.rootsDirty) {
      this.detectProtoRoots();
    }
  }

  /**
   * Detect proto roots from workspace files
   * Proto roots are directories that serve as the base for absolute imports
   */
  detectProtoRoots(): void {
    this.rootsDirty = false;
    const previousRoots = this.protoRoots;
    this.protoRoots = new Set([
      ...this.importPaths,
      ...this.explicitProtoRoots,
      ...Array.from(this.fileProtoRoots.values()).flat(),
    ]);
    const directories = new Set<string>();
    for (const uri of this.workspace.files.keys()) {
      directories.add(path.posix.dirname(this.normalizeUri(uri).replace('file://', '')));
    }
    for (const directory of directories) {
      for (const parent of collectAncestorDirectories(directory)) {
        this.protoRoots.add(parent);
      }
    }
    if (previousRoots.size !== this.protoRoots.size || [...previousRoots].some(root => !this.protoRoots.has(root))) {
      this.clearImportResolutionCache();
    }
  }

  removeFile(uri: string): void {
    this.removeFileSymbols(uri);
    this.workspace.files.delete(uri);
    this.typeReferences.delete(uri);
    this.workspace.imports.delete(uri);
    this.fileProtoRoots.delete(uri);
    const normalized = this.normalizeUri(uri);
    const aliases = this.filesByNormalizedUri.get(normalized);
    aliases?.delete(uri);
    if (!aliases?.size) {
      this.filesByNormalizedUri.delete(normalized);
    }
    this.normalizedUris.delete(uri);
    this.clearImportResolutionCache();
    this.rootsDirty = true;
  }

  private invalidateReferences(): void {
    this.candidates = undefined;
    this.optionResolutions.clear();
    this.referencedNames = undefined;
  }

  /**
   * Clear all cached import resolutions.
   * Call this when files are renamed or deleted to force re-resolution.
   */
  clearImportResolutionCache(): void {
    this.invalidateReferences();
    this.workspace.importResolutions.clear();
    this.missingImportResolutions.clear();
    this.visibleFileUrisCache.clear();
  }

  private registerSymbol(symbol: SymbolInfo): void {
    const {
      fullName,
      location: { uri },
    } = symbol;
    const previous = this.workspace.symbols.get(fullName);
    if (previous && previous.location.uri !== uri) {
      const alternatives = this.shadowedSymbols.get(fullName) ?? [];
      alternatives.push(previous);
      this.shadowedSymbols.set(fullName, alternatives);
    }
    this.workspace.symbols.set(fullName, symbol);
    let symbols = this.fileSymbols.get(uri);
    if (!symbols) {
      symbols = new Map();
      this.fileSymbols.set(uri, symbols);
    }
    symbols.set(fullName, symbol);
  }

  private removeFileSymbols(uri: string): void {
    const symbols = this.fileSymbols.get(uri);
    if (!symbols) {
      return;
    }
    this.fileSymbols.delete(uri);
    for (const [name, symbol] of symbols) {
      const alternatives = this.shadowedSymbols.get(name);
      if (this.workspace.symbols.get(name) === symbol) {
        const previous = alternatives?.pop();
        if (previous) {
          this.workspace.symbols.set(name, previous);
        } else {
          this.workspace.symbols.delete(name);
        }
      } else if (alternatives) {
        const index = alternatives.indexOf(symbol);
        if (index >= 0) {
          alternatives.splice(index, 1);
        }
      }
      if (alternatives?.length === 0) {
        this.shadowedSymbols.delete(name);
      }
    }
  }

  private registerField(
    uri: string,
    scope: string,
    field: FieldDefinition | MapFieldDefinition,
    isExtension = false
  ): void {
    this.registerSymbol({
      name: field.name,
      fullName: scope ? scope + '.' + field.name : field.name,
      kind: SymbolKind.Field,
      ...('fieldType' in field && { fieldType: field.fieldType }),
      ...(field.options?.some(o => o.name === 'deprecated' && o.value === true) && { deprecated: true }),
      ...(isExtension && { isExtension: true }),
      location: { uri, range: field.nameRange },
      containerName: scope || undefined,
    });
  }

  private extractMessageSymbols(uri: string, message: MessageType, prefix: string): void {
    const fullName = prefix ? `${prefix}.${message.name}` : message.name;

    this.registerSymbol({
      name: message.name,
      fullName,
      kind: SymbolKind.Message,
      location: { uri, range: message.nameRange },
      containerName: prefix || undefined,
    });

    for (const field of [...message.fields, ...message.maps]) {
      this.registerField(uri, fullName, field);
    }

    // Extract oneofs
    for (const oneof of message.oneofs) {
      this.registerSymbol({
        name: oneof.name,
        fullName: `${fullName}.${oneof.name}`,
        kind: SymbolKind.Oneof,
        location: { uri, range: oneof.nameRange },
        containerName: fullName,
      });

      for (const field of oneof.fields) {
        this.registerField(uri, fullName, field);
      }
    }

    this.extractExtensionFields(uri, message.extends, fullName);
    // Extract nested messages
    for (const nested of messageTypesIn(message)) {
      this.extractMessageSymbols(uri, nested, fullName);
    }

    // Extract nested enums
    for (const nested of message.nestedEnums) {
      this.extractEnumSymbols(uri, nested, fullName);
    }
  }

  // Extensions are named in the scope of the declaration, not the extended type.
  private extractExtensionFields(uri: string, extensions: ExtendDefinition[] | undefined, scope: string): void {
    for (const extension of extensions ?? []) {
      for (const field of extension.fields) {
        this.registerField(uri, scope, field, true);
      }
    }
  }

  private extractEnumSymbols(uri: string, enumDef: EnumDefinition, prefix: string): void {
    const fullName = prefix ? `${prefix}.${enumDef.name}` : enumDef.name;

    this.registerSymbol({
      name: enumDef.name,
      fullName,
      kind: SymbolKind.Enum,
      location: { uri, range: enumDef.nameRange },
      containerName: prefix || undefined,
    });

    // Extract enum values
    for (const value of enumDef.values) {
      this.registerSymbol({
        name: value.name,
        fullName: `${fullName}.${value.name}`,
        kind: SymbolKind.EnumValue,
        ...(value.options?.some(o => o.name === 'deprecated' && o.value === true) && { deprecated: true }),
        location: { uri, range: value.nameRange },
        containerName: fullName,
      });
    }
  }

  private extractServiceSymbols(uri: string, service: ServiceDefinition, prefix: string): void {
    const fullName = prefix ? `${prefix}.${service.name}` : service.name;

    this.registerSymbol({
      name: service.name,
      fullName,
      kind: SymbolKind.Service,
      location: { uri, range: service.nameRange },
      containerName: prefix || undefined,
    });

    // Extract RPCs
    for (const rpc of service.rpcs) {
      this.registerSymbol({
        name: rpc.name,
        fullName: `${fullName}.${rpc.name}`,
        kind: SymbolKind.Rpc,
        location: { uri, range: rpc.nameRange },
        containerName: fullName,
      });
    }
  }

  getFile(uri: string): ProtoFile | undefined {
    return this.workspace.files.get(uri);
  }

  getAllFiles(): Map<string, ProtoFile> {
    return this.workspace.files;
  }

  getSymbol(fullName: string): SymbolInfo | undefined {
    const symbol = this.workspace.symbols.get(fullName);
    if (symbol || fullName.includes('.')) {
      return symbol;
    }
    // A short name is a fallback lookup, not an additional declaration.
    for (const candidate of this.workspace.symbols.values()) {
      if (
        candidate.name === fullName &&
        (candidate.kind === SymbolKind.Message || candidate.kind === SymbolKind.Enum)
      ) {
        return candidate;
      }
    }
    return undefined;
  }

  getAllSymbols(): SymbolInfo[] {
    return Array.from(this.fileSymbols.values()).flatMap(symbols => Array.from(symbols.values()));
  }

  /**
   * Returns imports for a file along with their resolution status.
   */
  getImportsWithResolutions(uri: string): { importPath: string; resolvedUri?: string; isResolved: boolean }[] {
    const imports = this.workspace.imports.get(uri) || [];
    return imports.map(importPath => {
      const cacheKey = this.getImportCacheKey(uri, importPath);
      const resolvedUri = this.workspace.importResolutions.get(cacheKey) ?? this.resolveImportPath(uri, importPath);
      return { importPath, resolvedUri, isResolved: !!resolvedUri };
    });
  }

  private filesForLookup(uri?: string): Iterable<ProtoFile> {
    if (!uri) {
      return this.workspace.files.values();
    }
    const file = this.workspace.files.get(uri);
    return file ? [file] : [];
  }

  /**
   * Get the message or group definition for a fully qualified symbol name (package + nested names)
   */
  getMessageDefinition(fullName: string, uri?: string): MessageType | undefined {
    for (const file of this.filesForLookup(uri)) {
      const pkg = file.package?.name || '';
      const found = this.findMessageDefinition(messageTypesIn(file), pkg, fullName);
      if (found) {
        return found;
      }
    }
    return undefined;
  }

  /**
   * Get the EnumDefinition for a fully qualified symbol name (package + nested names)
   */
  getEnumDefinition(fullName: string, uri?: string): EnumDefinition | undefined {
    for (const file of this.filesForLookup(uri)) {
      const pkg = file.package?.name || '';
      const foundTop = this.findEnumDefinition(file.enums, pkg, fullName);
      if (foundTop) {
        return foundTop;
      }

      // Enums nested under messages
      const nestedFound = this.findEnumInMessages(messageTypesIn(file), pkg, fullName);
      if (nestedFound) {
        return nestedFound;
      }
    }
    return undefined;
  }

  getSymbolsInFile(uri: string): SymbolInfo[] {
    return Array.from(this.fileSymbols.get(uri)?.values() ?? []);
  }

  /**
   * Get the imported file URIs for a given file
   */
  getImportedFileUris(uri: string): string[] {
    const imports = this.workspace.imports.get(uri) || [];
    const resolvedUris: string[] = [];

    for (const importPath of imports) {
      const cacheKey = this.getImportCacheKey(uri, importPath);
      const resolvedUri = this.workspace.importResolutions.get(cacheKey) ?? this.resolveImportPath(uri, importPath);
      if (resolvedUri) {
        resolvedUris.push(resolvedUri);
      } else {
        logger.verbose(`Import not resolved: "${importPath}" from ${uri}`);
      }
    }

    logger.verbose(
      `getImportedFileUris for ${uri}: imports=${JSON.stringify(imports)}, resolved=${resolvedUris.length}`
    );
    return resolvedUris;
  }

  /**
   * Get symbols accessible from a file (including imports)
   */
  getAccessibleSymbols(uri: string): SymbolInfo[] {
    return this.getVisibleFileUris(uri).flatMap(visibleUri => this.getSymbolsInFile(visibleUri));
  }

  /** Files visible through direct imports and chains of public re-exports. */
  getVisibleFileUris(uri: string, includePrivateDirectImports = true): string[] {
    const cacheKey = `${includePrivateDirectImports ? 'all' : 'public'}|||${uri}`;
    const cached = this.visibleFileUrisCache.get(cacheKey);
    if (cached) {
      return [...cached];
    }
    const visible = new Set<string>([uri]);
    const visit = (importedUri: string): void => {
      if (visible.has(importedUri)) {
        return;
      }
      visible.add(importedUri);
      const file = this.workspace.files.get(importedUri);
      for (const statement of file?.imports ?? []) {
        if (statement.modifier === 'public') {
          const reexported = this.resolveImportToUri(importedUri, statement.path);
          if (reexported) {
            visit(reexported);
          }
        }
      }
    };
    for (const statement of this.workspace.files.get(uri)?.imports ?? []) {
      if (includePrivateDirectImports || statement.modifier === 'public') {
        const importedUri = this.resolveImportToUri(uri, statement.path);
        if (importedUri) {
          visit(importedUri);
        }
      }
    }
    const result = Array.from(visible);
    this.visibleFileUrisCache.set(cacheKey, result);
    return [...result];
  }

  /** Resolve types from the innermost lexical scope through the root scope. */
  resolveType(
    typeName: string,
    currentUri: string,
    currentPackage?: string,
    proposedImport?: string
  ): SymbolInfo | undefined {
    return this.resolveName(typeName, currentUri, currentPackage, proposedImport, false);
  }

  private resolveName(
    typeName: string,
    currentUri: string,
    currentPackage: string | undefined,
    proposedImport: string | undefined,
    extension: boolean,
    rename?: { uri: string; from: string; to: string }
  ): SymbolInfo | undefined {
    if (!extension && BUILTIN_TYPES.includes(typeName)) {
      return undefined;
    }
    const visibleUris = this.getVisibleFileUris(currentUri);
    // Test a proposed auto-import against the existing scope without mutating the index.
    if (proposedImport) {
      visibleUris.push(proposedImport);
    }
    const findType = (name: string, option = false): SymbolInfo | undefined => {
      for (const uri of visibleUris) {
        let lookup = name;
        if (rename?.uri === uri) {
          if (withinScope(name, rename.from)) {
            continue;
          }
          if (withinScope(name, rename.to)) {
            lookup = rename.from + name.slice(rename.to.length);
          }
        }
        const symbol = this.fileSymbols.get(uri)?.get(lookup);
        if (option ? symbol?.isExtension : symbol?.kind === SymbolKind.Message || symbol?.kind === SymbolKind.Enum) {
          return symbol;
        }
      }
      return undefined;
    };
    if (typeName.startsWith('.')) {
      return findType(typeName.slice(1), extension);
    }

    let scope = currentPackage ?? this.workspace.files.get(currentUri)?.package?.name ?? '';
    const firstPart = typeName.split('.')[0]!;
    while (true) {
      const candidate = scope ? `${scope}.${typeName}` : typeName;
      const symbol = findType(candidate, extension);
      if (symbol) {
        return symbol;
      }
      // A compound name cannot escape a closer type or package of the same name.
      const firstCandidate = scope ? `${scope}.${firstPart}` : firstPart;
      if (
        (firstPart !== typeName && findType(firstCandidate)) ||
        visibleUris.some(uri => {
          const pkg = this.workspace.files.get(uri)?.package?.name;
          return pkg === firstCandidate || pkg?.startsWith(`${firstCandidate}.`);
        })
      ) {
        return undefined;
      }
      if (!scope) {
        return undefined;
      }
      scope = scope.includes('.') ? scope.slice(0, scope.lastIndexOf('.')) : '';
    }
  }

  /** Resolve uses once per revision when unused-symbol diagnostics are enabled.
   * Keep declaration URIs distinct for workspaces with duplicate type names. */
  getReferencedTypeNames(definitionUri: string): ReadonlySet<string> {
    if (!this.referencedNames) {
      const byFile = new Map<string, Set<string>>();
      const mark = (symbol: SymbolInfo | undefined) => {
        if (!symbol) {
          return;
        }
        const target = symbol.location.uri;
        const names = byFile.get(target) ?? new Set<string>();
        byFile.set(target, names);
        names.add(symbol.fullName);
        // Referencing Outer.Inner uses the containing declaration as well.
        let parent = symbol.containerName;
        while (parent && !names.has(parent)) {
          const enclosing = this.fileSymbols.get(target)?.get(parent);
          if (enclosing?.kind !== SymbolKind.Message) {
            break;
          }
          names.add(parent);
          parent = enclosing.containerName;
        }
      };
      for (const [uri, uses] of this.typeReferences) {
        for (const use of uses) {
          mark(this.resolveType(use.name, uri, use.scope));
        }
        for (const { symbol } of this.getOptionReferences(uri)) {
          if (symbol.kind === SymbolKind.Message || symbol.isExtension) {
            mark(symbol);
          }
        }
      }
      this.referencedNames = byFile;
    }
    return this.referencedNames.get(definitionUri) ?? new Set<string>();
  }

  getTypeReferenceAt(uri: string, position: Position): TypeReference | undefined {
    return this.typeReferences
      .get(uri)
      ?.find(
        ({ range }) =>
          isPositionInRange(position, range) &&
          (!range.identifiers || range.identifiers.some(identifier => isPositionInRange(position, identifier)))
      );
  }

  renameConflict(target: SymbolInfo, newName: string): string | undefined {
    const owner = target.location.uri;
    const fullName = target.containerName ? target.containerName + '.' + newName : newName;
    // Enum values share the scope of the enum itself for name conflicts,
    // even though we display them under the enum in the symbol tree.
    const namespace = (symbol: SymbolInfo) =>
      symbol.kind === SymbolKind.EnumValue
        ? this.fileSymbols.get(symbol.location.uri)?.get(symbol.containerName!)?.containerName
        : symbol.containerName;
    const enclosingScope = namespace(target);
    for (const uri of this.getVisibleFileUris(owner)) {
      for (const other of this.fileSymbols.get(uri)?.values() ?? []) {
        if (other.name === newName && namespace(other) === enclosingScope) {
          return 'A declaration named ' + newName + ' already exists in this scope.';
        }
      }
    }
    const container = target.containerName;
    if (container && (target.kind === SymbolKind.EnumValue || target.kind === SymbolKind.Field)) {
      const declaration =
        target.kind === SymbolKind.EnumValue
          ? this.getEnumDefinition(container, owner)
          : this.getMessageDefinition(container, owner);
      if (declaration?.reserved.some(entry => entry.names.includes(newName))) {
        return 'The name ' + newName + ' is reserved in ' + container + '.';
      }
    }
    if (
      target.kind === SymbolKind.Message &&
      !/^[A-Z]/.test(newName) &&
      this.getMessageDefinition(target.fullName, owner)?.type === 'group'
    ) {
      return 'Group names must start with an uppercase letter.';
    }
    if (target.kind !== SymbolKind.Message && target.kind !== SymbolKind.Enum) {
      return undefined;
    }

    // Test how existing references would bind after the rename. Return the
    // original symbol objects so comparisons also distinguish workspace roots.
    const renamed = { uri: owner, from: target.fullName, to: fullName };
    for (const key of [target.name, newName]) {
      for (const candidate of this.getCandidates(key)) {
        if (!('use' in candidate)) {
          continue;
        }
        const { uri, use } = candidate;
        if (!this.getVisibleFileUris(uri).includes(owner)) {
          continue;
        }
        const original = this.resolveType(use.name, uri, use.scope);
        if (!original) {
          continue;
        }
        const parts = use.name.split('.');
        if (original.location.uri === owner && withinScope(original.fullName, target.fullName)) {
          const index = parts.length - 1 - (original.fullName.split('.').length - target.fullName.split('.').length);
          if (index >= 0 && parts[index] === target.name) {
            parts[index] = newName;
          }
        }
        const scope =
          uri === owner && withinScope(use.scope, target.fullName)
            ? fullName + use.scope.slice(target.fullName.length)
            : use.scope;
        if (this.resolveName(parts.join('.'), uri, scope, undefined, false, renamed) !== original) {
          return 'Renaming to ' + newName + ' would change which type "' + use.name + '" refers to.';
        }
      }
    }
    return undefined;
  }

  /** Resolve option suffixes and values from their declared types, including
   * dependencies visible only to the file which declares the extension. */
  getOptionReferences(uri: string, file = this.workspace.files.get(uri)): readonly ResolvedReference[] {
    if (!file?.optionReferences?.length) {
      return [];
    }
    const cached = this.optionResolutions.get(uri);
    if (cached?.file === file) {
      return cached.references;
    }
    const result: ResolvedReference[] = [];
    const owners: (SymbolInfo | undefined)[] = [];
    for (const use of file.optionReferences) {
      let target: SymbolInfo | undefined;
      if (use.kind === 'extension') {
        target = this.resolveName(use.name, uri, use.scope, undefined, true);
      } else {
        let type: SymbolInfo | undefined;
        if (use.kind === 'default') {
          type = this.resolveType(use.fieldType, uri, use.scope);
        } else {
          const field = owners[use.parent];
          if (field?.fieldType) {
            type = this.resolveType(field.fieldType, field.location.uri, field.containerName);
          }
        }
        const fieldKey = use.kind === 'field';
        if (type?.kind === (fieldKey ? SymbolKind.Message : SymbolKind.Enum)) {
          const member = this.fileSymbols.get(type.location.uri)?.get(type.fullName + '.' + use.name);
          if (member?.kind === (fieldKey ? SymbolKind.Field : SymbolKind.EnumValue) && !member.isExtension) {
            target = member;
          }
        }
      }
      owners.push(target);
      if (target) {
        this.addIdentifierReferences(result, target, use);
      }
    }
    this.optionResolutions.set(uri, { file, references: result });
    return result;
  }

  /** Match identifiers from the right. Implicit containers and package names
   * have no navigable span, even when a package and a type share a name. */
  private addIdentifierReferences(
    result: ResolvedReference[],
    target: SymbolInfo,
    use: Pick<TypeReference, 'name' | 'range'>
  ): void {
    const parts = typeIdentifierRanges(use);
    let symbol: SymbolInfo | undefined = target;
    for (let i = parts.length - 1; i >= 0 && symbol; i--) {
      result.push({ symbol, range: parts[i]! });
      const parent: SymbolInfo | undefined =
        i > 0 && symbol.containerName
          ? this.fileSymbols.get(symbol.location.uri)?.get(symbol.containerName)
          : undefined;
      symbol = parent?.kind === SymbolKind.Message ? parent : undefined;
    }
  }

  /** Use the same exact declaration or reference for hover, navigation, and rename. */
  getSymbolAt(uri: string, position: Position, allowPackage = true): SymbolInfo | undefined {
    const use = this.getTypeReferenceAt(uri, position);
    if (use) {
      const resolved = this.resolveType(use.name, uri, use.scope);
      if (!resolved) {
        return undefined;
      }
      const parts: ResolvedReference[] = [];
      this.addIdentifierReferences(parts, resolved, use);
      return (
        parts.find(part => isPositionInRange(position, part.range))?.symbol ?? (allowPackage ? resolved : undefined)
      );
    }
    const option = this.getOptionReferences(uri).find(ref => isPositionInRange(position, ref.range));
    if (option) {
      return option.symbol;
    }
    for (const symbol of this.fileSymbols.get(uri)?.values() ?? []) {
      if (isPositionInRange(position, symbol.location.range)) {
        return symbol;
      }
    }
    return undefined;
  }

  /** Group candidates once per revision. Code lenses for a large file should
   * not scan the workspace again for every message and enum in the file. */
  private getCandidates(name: string): Candidate[] {
    if (!this.candidates) {
      const index = new Map<string, Candidate[]>();
      const add = (name: string, candidate: Candidate) => {
        const list = index.get(name);
        if (list) {
          list.push(candidate);
        } else {
          index.set(name, [candidate]);
        }
      };
      for (const [uri, uses] of this.typeReferences) {
        for (const use of uses) {
          if (!BUILTIN_TYPES.includes(use.name)) {
            const candidate = { uri, use };
            if (use.name.includes('.')) {
              for (const part of new Set(use.name.split('.'))) {
                if (part) {
                  add(part, candidate);
                }
              }
            } else {
              add(use.name, candidate);
            }
          }
        }
        for (const part of this.getOptionReferences(uri)) {
          add(part.symbol.name, { uri, parts: [part] });
        }
      }
      this.candidates = index;
    }
    return this.candidates.get(name) ?? [];
  }

  private resolveCandidate(candidate: Candidate): ResolvedReference[] {
    if (!('use' in candidate)) {
      return candidate.parts;
    }
    if (candidate.parts) {
      return candidate.parts;
    }
    const { use, uri } = candidate;
    const resolved = this.resolveType(use.name, uri, use.scope);
    candidate.parts = [];
    if (resolved) {
      this.addIdentifierReferences(candidate.parts, resolved, use);
    }
    return candidate.parts;
  }

  findReferences(symbolName: string, fullyQualifiedName?: string, definitionUri?: string): Location[] {
    const references: Location[] = [];
    if (!fullyQualifiedName) {
      // Retain the textual lookup for callers searching unresolved types.
      for (const [uri, uses] of this.typeReferences) {
        for (const { name, range } of uses) {
          if (name === symbolName || name.endsWith('.' + symbolName) || symbolName.endsWith('.' + name)) {
            references.push({ uri, range: { start: range.start, end: range.end } });
          }
        }
      }
      return references;
    }

    const key = fullyQualifiedName.split('.').at(-1)!;
    for (const candidate of this.getCandidates(key)) {
      const { uri } = candidate;
      for (const { symbol, range } of this.resolveCandidate(candidate)) {
        if (symbol.fullName === fullyQualifiedName && (!definitionUri || symbol.location.uri === definitionUri)) {
          references.push({ uri, range });
        }
      }
    }
    return references;
  }

  /**
   * Get completion items for the current context
   */
  getTypeCompletions(currentUri: string, _currentPackage?: string): SymbolInfo[] {
    const completions: SymbolInfo[] = [];
    const seenNames = new Set<string>();

    // First add symbols from current file and imports
    const accessibleSymbols = this.getAccessibleSymbols(currentUri);
    for (const symbol of accessibleSymbols) {
      if ((symbol.kind === SymbolKind.Message || symbol.kind === SymbolKind.Enum) && !seenNames.has(symbol.fullName)) {
        completions.push(symbol);
        seenNames.add(symbol.fullName);
      }
    }

    // A type can have independent copies in different projects. Picking the
    // last indexed copy can make the suggested import point into a sibling.
    const owner = this.ownerForUri(currentUri);
    const ranks = new Map<string, number>();
    const rank = (symbol: SymbolInfo) => {
      const uri = symbol.location.uri;
      if (!owner) {
        return 0;
      }
      let value = ranks.get(uri);
      if (value === undefined) {
        const file = this.normalizeUri(uri).replace('file://', '');
        value = this.isAllowedImport(owner, file) ? this.importRank(owner, file) : Infinity;
        ranks.set(uri, value);
      }
      return value;
    };
    for (const symbol of this.workspace.symbols.values()) {
      if ((symbol.kind === SymbolKind.Message || symbol.kind === SymbolKind.Enum) && !seenNames.has(symbol.fullName)) {
        let best = symbol;
        const alternatives = owner && this.shadowedSymbols.get(symbol.fullName);
        if (alternatives) {
          for (const candidate of alternatives) {
            if (
              (candidate.kind === SymbolKind.Message || candidate.kind === SymbolKind.Enum) &&
              rank(candidate) < rank(best)
            ) {
              best = candidate;
            }
          }
        }
        if (rank(best) !== Infinity) {
          completions.push(best);
          seenNames.add(best.fullName);
        }
      }
    }

    return completions;
  }

  /**
   * Get message symbols for RPC type completions
   */
  getMessageCompletions(): SymbolInfo[] {
    return Array.from(this.workspace.symbols.values()).filter(s => s.kind === SymbolKind.Message);
  }

  /**
   * Resolve an import path to a file URI
   */
  resolveImportToUri(currentUri: string, importPath: string): string | undefined {
    return this.resolveImportPath(currentUri, importPath);
  }

  /**
   * Compute a reasonable import path for targetUri from currentUri.
   *
   * The algorithm prefers shorter, simpler paths that are still valid:
   * 1. Same directory -> just filename
   * 2. Forward-only relative path (e.g., "nested/file.proto") - simplest when target is a descendant
   * 3. Short import path relative paths (when shorter than forward-only)
   * 4. Workspace root relative paths
   * 5. Relative path with parent traversal (e.g., "../other/file.proto")
   * 6. Fallback to basename (only if target is at a root level)
   */
  getImportPathForFile(currentUri: string, targetUri: string): string {
    // Built-in virtual files (e.g., google well-known stubs)
    if (targetUri.startsWith('builtin:///')) {
      return targetUri.replace('builtin:///', '');
    }

    const currentPath = this.normalizeUri(currentUri).replace('file://', '');
    const targetPath = this.normalizeUri(targetUri).replace('file://', '');

    // If the target sits under a google/* well-known path, prefer the canonical import
    const googleIndex = targetPath.lastIndexOf('/google/');
    if (googleIndex >= 0) {
      return targetPath.substring(googleIndex + 1); // drop leading slash
    }

    if (currentPath === targetPath) {
      return path.basename(targetPath);
    }

    const currentDir = path.posix.dirname(currentPath);
    const targetDir = path.posix.dirname(targetPath);
    const targetBasename = path.basename(targetPath);

    // If both files are in the same directory, use just the filename
    if (currentDir === targetDir) {
      return targetBasename;
    }

    // Collect all valid candidate paths
    const candidates: Array<{ path: string; source: string }> = [];

    // Forward-only relative path from current file (no parent traversal)
    const relativeToCurrent = path.posix.relative(currentDir, targetPath);
    if (relativeToCurrent && !relativeToCurrent.startsWith('..')) {
      // This is the most intuitive path when target is a descendant of current dir
      candidates.push({ path: relativeToCurrent, source: 'forward-relative' });
    }

    // Path mappings (virtual import prefix -> local directory)
    for (const mapping of this.mappingsFor(this.ownerForUri(currentUri))) {
      const actual = mapping.actual.replace(/\\/g, '/');
      if (targetPath.startsWith(`${actual}/`)) {
        const relPath = path.posix.relative(actual, targetPath);
        const virtual = mapping.virtual.replace(/\\/g, '/').replace(/\/+$/, '');
        const mappedPath = relPath ? `${virtual}/${relPath}` : virtual;
        candidates.push({ path: mappedPath, source: 'path-mapping' });
      }
    }

    // Check explicitly configured import paths
    for (const importPath of this.importPaths) {
      const normalizedImportPath = importPath.replace(/\\/g, '/');
      if (targetPath.startsWith(`${normalizedImportPath}/`)) {
        const relPath = path.posix.relative(normalizedImportPath, targetPath);
        candidates.push({ path: relPath, source: 'import-path' });
      }
    }

    // Check workspace roots
    for (const root of this.workspaceRoots) {
      if (currentPath.startsWith(`${root}/`) && targetPath.startsWith(`${root}/`)) {
        const relPath = path.posix.relative(root, targetPath);
        candidates.push({ path: relPath, source: 'workspace-root' });
      }
    }

    // Relative path with parent traversal (lower priority - only if no forward path)
    if (relativeToCurrent && relativeToCurrent.startsWith('..')) {
      candidates.push({ path: relativeToCurrent, source: 'parent-relative' });
    }

    // Only add basename as a candidate if the file is at an explicitly configured root level
    for (const root of [...this.importPaths.map(p => p.replace(/\\/g, '/')), ...this.workspaceRoots]) {
      if (targetDir === root) {
        candidates.push({ path: targetBasename, source: 'basename' });
        break;
      }
    }

    // Clean and deduplicate candidates
    const cleaned = candidates.map(c => ({ ...c, path: c.path.replace(/\\/g, '/') })).filter(c => c.path);

    // Remove duplicates, keeping the first occurrence
    const seen = new Set<string>();
    const unique = cleaned.filter(c => {
      if (seen.has(c.path)) {
        return false;
      }
      seen.add(c.path);
      return true;
    });

    // Sort by priority: path-mapping > import-path > forward-relative > workspace-root > others
    // Secondary sort by path length (shorter is better)
    const sorted = unique.sort((a, b) => {
      // Define priority order
      const priorityOrder = [
        'path-mapping',
        'import-path',
        'forward-relative',
        'basename',
        'workspace-root',
        'parent-relative',
      ];
      const aPriority = priorityOrder.indexOf(a.source);
      const bPriority = priorityOrder.indexOf(b.source);

      // Primary sort by priority (lower index = higher priority)
      if (aPriority !== bPriority) {
        return aPriority - bPriority;
      }

      // Secondary sort by path length (shorter is better)
      return a.path.length - b.path.length;
    });

    // Fallback to relative path if no candidates found
    return sorted[0]?.path ?? relativeToCurrent ?? targetBasename;
  }

  private findMessageDefinition(messages: MessageType[], prefix: string, target: string): MessageType | undefined {
    for (const message of messages) {
      const current = prefix ? `${prefix}.${message.name}` : message.name;
      if (current === target) {
        return message;
      }

      const nested = this.findMessageDefinition(messageTypesIn(message), current, target);
      if (nested) {
        return nested;
      }
    }
    return undefined;
  }

  private findEnumDefinition(enums: EnumDefinition[], prefix: string, target: string): EnumDefinition | undefined {
    for (const e of enums) {
      const current = prefix ? `${prefix}.${e.name}` : e.name;
      if (current === target) {
        return e;
      }
    }
    return undefined;
  }

  private findEnumInMessages(messages: MessageType[], prefix: string, target: string): EnumDefinition | undefined {
    for (const message of messages) {
      const current = prefix ? `${prefix}.${message.name}` : message.name;

      const enumMatch = this.findEnumDefinition(message.nestedEnums, current, target);
      if (enumMatch) {
        return enumMatch;
      }

      const nestedMessageMatch = this.findEnumInMessages(messageTypesIn(message), current, target);
      if (nestedMessageMatch) {
        return nestedMessageMatch;
      }
    }
    return undefined;
  }
}

export const analyzer = new SemanticAnalyzer();
