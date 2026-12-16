/** The client must never treat an unavailable baseline as a passing review. */
export type BreakingReview =
  | { status: 'unavailable'; reason: string }
  | {
      status: 'checked';
      baseline: string;
      changes: {
        code: string;
        message: string;
        level: 'warning' | 'error';
        location: { line: number; character: number };
      }[];
    };
