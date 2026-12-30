import { hasBufDependency, readBufDependencies } from '../registry/bufDependencies';
/**
 * Dependency Suggestion Provider
 * Suggests adding external packages to buf.yaml when imports cannot be resolved
 */

import * as vscode from 'vscode';
import * as path from 'path';
import { readFile } from '../utils/fsUtils';
import { findBufConfig, runBufCommand, writeBufDependencies } from '../registry/bufProject';

// Map of common import patterns to their Buf Schema Registry modules
export const KNOWN_BSR_MODULES: { [pattern: string]: { module: string; description: string } } = {
  // Google APIs
  'google/api/': { module: 'buf.build/googleapis/googleapis', description: 'Google API definitions' },
  'google/type/': { module: 'buf.build/googleapis/googleapis', description: 'Google common types' },
  'google/rpc/': { module: 'buf.build/googleapis/googleapis', description: 'Google RPC definitions' },
  'google/cloud/': { module: 'buf.build/googleapis/googleapis', description: 'Google Cloud APIs' },
  'google/logging/': { module: 'buf.build/googleapis/googleapis', description: 'Google Logging' },

  // Buf Validate (formerly protoc-gen-validate)
  'buf/validate/': { module: 'buf.build/bufbuild/protovalidate', description: 'Buf validation rules' },
  'validate/validate.proto': {
    module: 'buf.build/envoyproxy/protoc-gen-validate',
    description: 'Protoc-gen-validate (legacy)',
  },

  // gRPC
  'grpc/': { module: 'buf.build/grpc/grpc', description: 'gRPC definitions' },
  'grpc/health/': { module: 'buf.build/grpc/grpc', description: 'gRPC health checking' },
  'grpc/reflection/': { module: 'buf.build/grpc/grpc', description: 'gRPC reflection' },

  // Envoy
  'envoy/': { module: 'buf.build/envoyproxy/envoy', description: 'Envoy Proxy APIs' },

  // xDS
  'xds/': { module: 'buf.build/cncf/xds', description: 'xDS APIs' },

  // OpenTelemetry
  'opentelemetry/': { module: 'buf.build/opentelemetry/opentelemetry', description: 'OpenTelemetry protocol' },

  // Cosmos SDK
  'cosmos/': { module: 'buf.build/cosmos/cosmos-sdk', description: 'Cosmos SDK' },
  'tendermint/': { module: 'buf.build/cosmos/cosmos-sdk', description: 'Tendermint' },

  // Connect
  'connectrpc/': { module: 'buf.build/connectrpc/connect', description: 'Connect RPC' },
};

const modulePatterns = Object.entries(KNOWN_BSR_MODULES).sort(([a], [b]) => b.length - a.length);

export interface DependencySuggestion {
  importPath: string;
  module: string;
  description: string;
}

export class DependencySuggestionProvider {
  private outputChannel: vscode.OutputChannel;
  private pendingSuggestions: Map<string, DependencySuggestion[]> = new Map();

  constructor(outputChannel: vscode.OutputChannel) {
    this.outputChannel = outputChannel;
  }

  /**
   * Get suggestions for an unresolved import
   */
  public getSuggestion(importPath: string): DependencySuggestion | undefined {
    for (const [pattern, info] of modulePatterns) {
      if (pattern.endsWith('/') ? importPath.startsWith(pattern) : importPath === pattern) {
        return {
          importPath,
          module: info.module,
          description: info.description,
        };
      }
    }
    return undefined;
  }

  /**
   * Handle multiple unresolved imports and suggest adding dependencies
   */
  public async suggestDependencies(
    unresolvedImports: string[],
    documentUri: vscode.Uri,
    mode: 'automatic' | 'manual' = 'automatic'
  ): Promise<void> {
    const key = documentUri.toString();
    this.clearPendingSuggestions(key);
    if (
      mode === 'automatic' &&
      !vscode.workspace.getConfiguration('protobuf', documentUri).get<boolean>('dependencySuggestion.enabled', true)
    ) {
      return;
    }

    const suggestions: DependencySuggestion[] = [];
    const seenModules = new Set<string>();

    for (const importPath of unresolvedImports) {
      const suggestion = this.getSuggestion(importPath);
      if (suggestion && !seenModules.has(suggestion.module)) {
        suggestions.push(suggestion);
        seenModules.add(suggestion.module);
      }
    }

    if (suggestions.length === 0) {
      if (mode === 'manual') {
        vscode.window.showInformationMessage('No unresolved imports match known Buf modules.');
      }
      return;
    }

    // Find buf.yaml
    const bufYamlPath = await findBufConfig(
      path.dirname(documentUri.fsPath),
      vscode.workspace.getWorkspaceFolder(documentUri)?.uri.fsPath
    );

    if (!bufYamlPath) {
      // No buf.yaml, suggest creating one
      const create = await vscode.window.showInformationMessage(
        `Found ${suggestions.length} unresolved BSR import(s). Create buf.yaml to add dependencies?`,
        'Create buf.yaml',
        'Ignore'
      );

      if (create === 'Create buf.yaml') {
        await this.createBufYaml(documentUri, suggestions);
      }
      return;
    }

    // Check which dependencies are already present
    const existingDeps = await this.getExistingDeps(bufYamlPath);
    const newSuggestions = suggestions.filter(s => !hasBufDependency(existingDeps, s.module));

    if (newSuggestions.length === 0) {
      if (mode === 'manual') {
        vscode.window.showInformationMessage('All suggested dependencies are already in buf.yaml.');
      }
      return;
    }

    // Store pending suggestions for this document
    this.pendingSuggestions.set(key, newSuggestions);

    // Show suggestion
    const moduleNames = newSuggestions.map(s => s.module.split('/').pop()).join(', ');
    const message =
      newSuggestions.length === 1
        ? `Import requires "${newSuggestions[0]!.module}". Add to buf.yaml?`
        : `Imports require ${newSuggestions.length} dependencies (${moduleNames}). Add to buf.yaml?`;

    try {
      const action = await vscode.window.showInformationMessage(message, 'Add Dependencies', 'Show Details', 'Ignore');
      if (action === 'Add Dependencies') {
        await this.addDependencies(bufYamlPath, newSuggestions);
      } else if (action === 'Show Details') {
        await this.showDependencyDetails(newSuggestions, bufYamlPath);
      }
    } finally {
      if (this.pendingSuggestions.get(key) === newSuggestions) {
        this.clearPendingSuggestions(key);
      }
    }
  }

  /**
   * Show details about suggested dependencies
   */
  private async showDependencyDetails(suggestions: DependencySuggestion[], bufYamlPath: string): Promise<void> {
    const items = suggestions.map(s => ({
      label: s.module,
      description: s.description,
      detail: `Required for: ${s.importPath}`,
      module: s.module,
    }));

    const selected = await vscode.window.showQuickPick(items, {
      placeHolder: 'Select dependencies to add',
      canPickMany: true,
    });

    if (selected && selected.length > 0) {
      const selectedSuggestions = suggestions.filter(s => selected.some(sel => sel.module === s.module));
      await this.addDependencies(bufYamlPath, selectedSuggestions);
    }
  }

  /**
   * Get existing dependencies from buf.yaml
   */
  private async getExistingDeps(bufYamlPath: string): Promise<string[]> {
    try {
      const content = await readFile(bufYamlPath);
      return readBufDependencies(content);
    } catch {
      return [];
    }
  }

  /**
   * Add dependencies to buf.yaml
   */
  private async addDependencies(bufYamlPath: string, suggestions: DependencySuggestion[]): Promise<void> {
    try {
      const directory = path.dirname(bufYamlPath);
      const modulesToAdd = suggestions.map(s => s.module);
      const { changed } = await writeBufDependencies(directory, modulesToAdd);
      if (!changed) {
        return;
      }
      await runBufCommand(directory, ['dep', 'update'], this.outputChannel, { fixEditions: true });

      vscode.window.showInformationMessage(
        `Added ${modulesToAdd.length} dependency(ies) to buf.yaml and ran buf dep update`
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`Failed to add dependencies: ${message}`);
    }
  }

  /**
   * Create a new buf.yaml with dependencies
   */
  private async createBufYaml(documentUri: vscode.Uri, suggestions: DependencySuggestion[]): Promise<void> {
    // Find workspace folder
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(documentUri);
    if (!workspaceFolder) {
      vscode.window.showErrorMessage('Cannot create buf.yaml: no workspace folder found');
      return;
    }

    // Ask where to create buf.yaml
    const locations = [
      { label: 'Workspace Root', path: workspaceFolder.uri.fsPath },
      { label: 'Document Directory', path: path.dirname(documentUri.fsPath) },
    ];

    const location = await vscode.window.showQuickPick(locations, {
      placeHolder: 'Where should buf.yaml be created?',
    });

    if (!location) {
      return;
    }

    try {
      const { file: bufYamlPath, changed } = await writeBufDependencies(
        location.path,
        suggestions.map(s => s.module),
        true
      );
      if (!changed) {
        return;
      }
      await runBufCommand(location.path, ['dep', 'update'], this.outputChannel, { fixEditions: true });

      // Open the file
      const doc = await vscode.workspace.openTextDocument(bufYamlPath);
      await vscode.window.showTextDocument(doc);

      vscode.window.showInformationMessage('Saved dependencies and ran buf dep update');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`Failed to create buf.yaml: ${message}`);
    }
  }

  /**
   * Get pending suggestions for a document
   */
  public getPendingSuggestions(documentUri: string): DependencySuggestion[] {
    return this.pendingSuggestions.get(documentUri) || [];
  }

  /**
   * Clear pending suggestions for a document
   */
  public clearPendingSuggestions(documentUri: string): void {
    this.pendingSuggestions.delete(documentUri);
  }
}
