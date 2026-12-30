/**
 * Buf Configuration Parser
 * Parses buf.yaml and buf.work.yaml files to improve import resolution
 */

import * as fs from 'fs';
import * as path from 'path';
import { URI } from 'vscode-uri';

export interface BufConfig {
  version: string;
  name?: string;
  deps?: string[];
  modules?: Array<{
    path: string;
    excludes?: string[];
  }>;
  build?: {
    roots?: string[];
    excludes?: string[];
  };
  lint?: {
    use?: string[];
    except?: string[];
    ignore?: string[];
    ignore_only?: { [key: string]: string[] };
  };
  breaking?: {
    use?: string[];
    except?: string[];
    ignore?: string[];
    ignore_only?: { [key: string]: string[] };
  };
}

export interface BufWorkConfig {
  version: string;
  directories?: string[];
}

export class BufConfigProvider {
  private readonly configPaths = new Map<string, string | null>();
  private readonly workConfigPaths = new Map<string, string | null>();
  private configCache = new Map<string, BufConfig | null>();
  private workConfigCache = new Map<string, BufWorkConfig | null>();

  /**
   * Convert a URI or file path to a normalized file path
   */
  private toFilePath(uriOrPath: string): string {
    if (uriOrPath.startsWith('file://')) {
      return URI.parse(uriOrPath).fsPath;
    }
    return uriOrPath;
  }

  /**
   * Find and parse buf.yaml in the directory hierarchy
   */
  findBufConfig(filePath: string): BufConfig | null {
    return this.readConfig(this.findBufConfigPath(filePath), this.configCache, text => this.parseBufYaml(text));
  }

  findBufWorkConfig(filePath: string): BufWorkConfig | null {
    return this.readConfig(this.findBufWorkConfigPath(filePath), this.workConfigCache, text =>
      this.parseBufWorkYaml(text)
    );
  }

  private readConfig<T>(filename: string | null, cache: Map<string, T | null>, parse: (text: string) => T): T | null {
    if (!filename) {
      return null;
    }
    if (!cache.has(filename)) {
      try {
        cache.set(filename, parse(fs.readFileSync(filename, 'utf8')));
      } catch {
        cache.set(filename, null);
      }
    }
    return cache.get(filename) ?? null;
  }

  /**
   * Get proto roots from buf.yaml configuration
   */
  getProtoRoots(filePath: string): string[] {
    const normalizedPath = this.toFilePath(filePath);
    const config = this.findBufConfig(normalizedPath);
    const configPath = this.findBufConfigPath(normalizedPath);
    const roots: string[] = [];

    if (!config || !configPath) {
      return roots;
    }

    const configDir = path.dirname(configPath);
    const addExistingRoot = (root: string) => {
      const rootPath = path.resolve(configDir, root || '.');
      if (fs.existsSync(rootPath)) {
        roots.push(path.normalize(rootPath));
      }
    };

    if (config.modules?.length) {
      for (const module of config.modules) {
        addExistingRoot(module.path || '.');
      }
    }

    if (roots.length === 0 && config.build?.roots) {
      for (const root of config.build.roots) {
        addExistingRoot(root);
      }
    }

    // If no roots specified, use the directory containing buf.yaml
    if (roots.length === 0) {
      roots.push(path.normalize(configDir));
    }

    return Array.from(new Set(roots));
  }

  /**
   * Get workspace directories from buf.work.yaml
   */
  getWorkDirectories(filePath: string): string[] {
    const workConfig = this.findBufWorkConfig(filePath);
    const dirs: string[] = [];

    if (workConfig?.directories) {
      const workConfigPath = this.findBufWorkConfigPath(filePath);
      if (workConfigPath) {
        const workDir = path.dirname(workConfigPath);
        for (const dir of workConfig.directories) {
          const dirPath = path.resolve(workDir, dir);
          if (fs.existsSync(dirPath)) {
            dirs.push(dirPath);
          }
        }
      }
    }

    return dirs;
  }

  getBufConfigDir(filePath: string): string | null {
    const configPath = this.findBufConfigPath(filePath);
    return configPath ? path.dirname(configPath) : null;
  }

  findBufConfigPath(filePath: string): string | null {
    return this.findNearestConfig(filePath, ['buf.yaml', 'buf.yml'], this.configPaths);
  }

  private findBufWorkConfigPath(filePath: string): string | null {
    return this.findNearestConfig(filePath, ['buf.work.yaml', 'buf.work.yml'], this.workConfigPaths);
  }

  /** Share ancestor lookups between files. Watcher events invalidate both hits and misses. */
  private findNearestConfig(filePath: string, names: string[], cache: Map<string, string | null>): string | null {
    let directory = path.normalize(path.dirname(this.toFilePath(filePath)));
    const visited: string[] = [];
    let found: string | null = null;
    while (true) {
      if (cache.has(directory)) {
        found = cache.get(directory) ?? null;
        break;
      }
      visited.push(directory);
      for (const name of names) {
        const candidate = path.join(directory, name);
        if (fs.existsSync(candidate)) {
          found = candidate;
          break;
        }
      }
      const parent = path.dirname(directory);
      if (found || parent === directory) {
        break;
      }
      directory = parent;
    }
    for (const dir of visited) {
      cache.set(dir, found);
    }
    return found;
  }

  private parseBufYaml(content: string): BufConfig {
    // Simple YAML parser for buf.yaml
    // This is a basic implementation - for production, consider using a proper YAML parser
    const config: BufConfig = {
      version: 'v1',
    };

    const lines = content.split('\n');
    let currentSection: string | null = null;
    let currentBuildList: 'roots' | 'excludes' | null = null;
    let currentModule: NonNullable<BufConfig['modules']>[number] | null = null;
    let currentModuleList: 'excludes' | null = null;

    const cleanScalar = (value: string): string =>
      value
        .trim()
        .replace(/^["']|["']$/g, '')
        .trim();

    const parseInlineList = (value: string): string[] | null => {
      const trimmed = value.trim();
      if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
        return null;
      }

      return trimmed
        .slice(1, -1)
        .split(',')
        .map(item => cleanScalar(item))
        .filter(Boolean);
    };

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        continue;
      }

      const indent = line.match(/^\s*/)?.[0].length ?? 0;

      // Check for top-level section headers (not indented)
      const isTopLevel = !line.startsWith(' ') && !line.startsWith('\t');
      const match = trimmed.match(/^([\w-]+):\s*(.*)$/);

      if (match && isTopLevel) {
        const key = match[1]!;
        const value = match[2]!;
        currentBuildList = null;
        currentModule = null;
        currentModuleList = null;

        if (key === 'version') {
          config.version = cleanScalar(value);
          currentSection = null;
        } else if (key === 'name') {
          config.name = cleanScalar(value);
          currentSection = null;
        } else if (key === 'deps') {
          // Handle array format
          config.deps = parseInlineList(value) || [];
          currentSection = 'deps';
        } else if (key === 'modules') {
          config.modules = [];
          currentSection = 'modules';
        } else if (key === 'build') {
          config.build = { roots: [] };
          currentSection = 'build';
        } else if (key === 'lint') {
          config.lint = {};
          currentSection = 'lint';
        } else if (key === 'breaking') {
          config.breaking = {};
          currentSection = 'breaking';
        }
      } else if (match && currentSection === 'build') {
        const key = match[1];
        const value = match[2] ?? '';
        if (key === 'roots' || key === 'excludes') {
          if (!config.build) {
            config.build = { roots: [] };
          }
          currentBuildList = key;
          const parsed = parseInlineList(value);
          const items = parsed ?? (value ? [cleanScalar(value)] : []);
          if (value) {
            config.build[key] = items;
          }
        }
      } else if (currentSection === 'modules') {
        if (trimmed.startsWith('-') && currentModule && currentModuleList === 'excludes' && indent > 2) {
          currentModule.excludes ??= [];
          currentModule.excludes.push(cleanScalar(trimmed.substring(1)));
        } else if (trimmed.startsWith('-') && indent <= 2) {
          const item = trimmed.substring(1).trim();
          currentModule = { path: '' };
          currentModuleList = null;
          config.modules ??= [];
          config.modules.push(currentModule);

          const itemMatch = item.match(/^([\w-]+):\s*(.*)$/);
          if (itemMatch) {
            const key = itemMatch[1]!;
            const value = itemMatch[2]!;
            if (key === 'path') {
              currentModule.path = cleanScalar(value);
            } else if (key === 'excludes') {
              currentModule.excludes = parseInlineList(value) || [];
              currentModuleList = 'excludes';
            }
          } else if (item) {
            currentModule.path = cleanScalar(item);
          }
        } else if (match && currentModule) {
          const key = match[1]!;
          const value = match[2]!;
          if (key === 'path') {
            currentModule.path = cleanScalar(value);
            currentModuleList = null;
          } else if (key === 'excludes') {
            currentModule.excludes = parseInlineList(value) || [];
            currentModuleList = 'excludes';
          } else {
            currentModuleList = null;
          }
        }
      } else if (trimmed.startsWith('-')) {
        // Array item - only process for relevant sections
        const item = cleanScalar(trimmed.substring(1));

        if (currentSection === 'deps') {
          if (!config.deps) {
            config.deps = [];
          }
          config.deps.push(item);
        } else if (currentSection === 'build' && config.build) {
          if (currentBuildList === 'roots') {
            config.build.roots ??= [];
            config.build.roots.push(item);
          } else if (currentBuildList === 'excludes') {
            config.build.excludes ??= [];
            config.build.excludes.push(item);
          }
        } else if (currentSection === 'modules' && currentModule && currentModuleList === 'excludes') {
          currentModule.excludes ??= [];
          currentModule.excludes.push(item);
        }
        // Ignore array items in 'lint' and 'breaking' sections for deps
      }
    }

    return config;
  }

  private parseBufWorkYaml(content: string): BufWorkConfig {
    const config: BufWorkConfig = {
      version: 'v1',
    };

    const lines = content.split('\n');
    let inDirectories = false;
    config.directories = [];

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        continue;
      }

      if (trimmed === 'directories:') {
        inDirectories = true;
        continue;
      }

      if (inDirectories && trimmed.startsWith('-')) {
        const dir = trimmed
          .substring(1)
          .trim()
          .replace(/^["']|["']$/g, '');
        if (!config.directories) {
          config.directories = [];
        }
        config.directories.push(dir);
      } else if (trimmed.match(/^\w+:/)) {
        inDirectories = false;
        const match = trimmed.match(/^version:\s*(.+)$/);
        if (match) {
          config.version = match[1]!.trim();
        }
      }
    }

    return config;
  }

  /**
   * Clear cache (useful for testing or when files change)
   */
  clearCache(): void {
    this.configPaths.clear();
    this.workConfigPaths.clear();
    this.configCache.clear();
    this.workConfigCache.clear();
  }
}

export const bufConfigProvider = new BufConfigProvider();
