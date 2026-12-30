import * as path from 'path';
import { expandWorkspaceVariables } from '../../shared/workspaceFileDiscovery';

/** Keep the language server and protoc in sync for both joined and split flags. */
export function splitProtoPathOptions(options: readonly string[] = []): { paths: string[]; other: string[] } {
  const paths: string[] = [];
  const other: string[] = [];
  for (let i = 0; i < options.length; i++) {
    const option = options[i];
    if (!option?.trim()) {
      continue;
    }
    const joined = option.match(/^(?:--proto[_-]path=|-I=?)(.+)$/);
    if (joined) {
      paths.push(joined[1]!);
    } else if (option === '--proto_path' || option === '--proto-path' || option === '-I') {
      const next = options[i + 1];
      if (next && !next.startsWith('-')) {
        paths.push(next);
        i++;
      }
    } else {
      other.push(option);
    }
  }
  return { paths, other };
}

export function parsePathMapping(rawPath: string): { virtual: string; actual: string } | null {
  const separator = rawPath.indexOf('=');
  if (separator <= 0 || rawPath.startsWith('/') || /^[a-z]:[\\/]/i.test(rawPath)) {
    return null;
  }
  const virtual = rawPath.slice(0, separator).trim();
  const actual = rawPath.slice(separator + 1).trim();
  return virtual && actual ? { virtual, actual } : null;
}

export function expandedIncludes(paths: readonly string[], workspaceFolders: readonly string[]): string[] {
  return paths.flatMap(rawPath => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
      return [];
    }
    const contexts = workspaceFolders.length ? workspaceFolders : [''];
    return contexts.flatMap(folder => {
      const expanded = expandWorkspaceVariables(rawPath.trim(), folder);
      if (!expanded) {
        return [];
      }
      const mapping = parsePathMapping(expanded);
      const actual = mapping?.actual ?? expanded;
      const resolved = folder && !path.isAbsolute(actual) ? path.resolve(folder, actual) : actual;
      return mapping ? `${mapping.virtual}=${resolved}` : resolved;
    });
  });
}

// Resolve both settings against the project that owns them. Preserve virtual
// prefixes for import resolution and use their actual paths for file events.
export function explicitImports(folder: string, includes: unknown, options: unknown): string[] {
  const flags = Array.isArray(options) ? options.filter(value => typeof value === 'string') : [];
  const paths = splitProtoPathOptions(flags).paths;
  return expandedIncludes(paths.concat(Array.isArray(includes) ? includes : []), [folder]);
}
