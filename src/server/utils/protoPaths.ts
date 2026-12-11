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
