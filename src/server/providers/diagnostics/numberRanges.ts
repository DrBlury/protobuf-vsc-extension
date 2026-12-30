import type { Diagnostic, Range } from 'vscode-languageserver/node';
import { DiagnosticSeverity } from 'vscode-languageserver/node';
import type { ReservedStatement, ExtensionsStatement } from '../../core/ast';
import { DIAGNOSTIC_SOURCE } from '../../utils/constants';

interface Span {
  start: number;
  end: number;
  range: Range;
}

/** Check inclusive tag ranges without expanding them or generating a diagnostic
 * for every pair of overlapping declarations. The surviving spans have strictly
 * increasing end points, so later field checks can use a binary search. */
export function checkNumberRanges(
  statements: readonly (ReservedStatement | ExtensionsStatement)[],
  kind: 'Reserved' | 'Extension',
  min: number,
  max: number,
  diagnostics: Diagnostic[]
): (start: number, end?: number) => Span | undefined {
  const spans: Span[] = [];
  function report(range: Range, message: string) {
    diagnostics.push({ severity: DiagnosticSeverity.Error, range, message, source: DIAGNOSTIC_SOURCE });
  }
  for (const statement of statements) {
    for (const entry of statement.ranges) {
      const start = entry.start;
      const end = entry.end === 'max' ? max : entry.end;
      const range = statement.range;
      if (start < min || start > max) {
        report(range, `${kind} range start ${start} is out of valid range (${min}-${max})`);
      }
      if (end !== start && (end < min || end > max)) {
        report(range, `${kind} range end ${end} is out of valid range (${min}-${max})`);
      }
      if (start > end) {
        report(range, `${kind} range start ${start} is greater than end ${end}`);
      } else {
        spans.push({ start, end, range });
      }
    }
  }
  spans.sort((a, b) => a.start - b.start);
  const index: Span[] = [];
  for (const span of spans) {
    const previous = index.at(-1);
    if (previous && span.start <= previous.end) {
      report(
        span.range,
        `${kind} ranges overlap (${previous.start}-${previous.end} overlaps ${span.start}-${span.end})`
      );
      if (previous.end >= span.end) {
        continue;
      }
    }
    index.push(span);
  }

  return (start, end = start) => {
    let low = 0;
    let high = index.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (index[mid]!.end < start) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    const candidate = index[low];
    return candidate && candidate.start <= end ? candidate : undefined;
  };
}
