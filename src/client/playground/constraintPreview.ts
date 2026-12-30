import { maskComments } from '../../shared/sourceTokens';

type Preview = { valid: true } | { valid: false; error: string } | { valid: null; info: string };
type Constraint = { type: string; key: string; value: string };

const passed = { valid: true } as const;
const failed = (error: string): Preview => ({ valid: false, error });
const skipped = (why: string): Preview => ({ valid: null, info: `Not evaluated. ${why}` });
const unsupported = () => skipped('This rule needs a full Protovalidate runtime.');

/** Read dotted options and flat aggregate blocks as emitted by the CodeLens.
 * Never interpret a nested item constraint as a check on the whole array. */
function constraints(source: string): Constraint[] | undefined {
  const result: Constraint[] = [];
  for (const option of source.split(/,\s*(?=\((?:buf\.validate\.field|validate\.rules)\))/)) {
    const match = option
      .trim()
      .match(/^\((?:buf\.validate\.field|validate\.rules)\)(?:\.(\w+))?(?:\.(\w+))?\s*=\s*([\s\S]*)$/);
    if (!match) {
      return undefined;
    }
    const [, type, key, value] = match;
    if (type && key) {
      result.push({ type, key, value: value! });
      continue;
    }
    let body = maskComments(value!).trim();
    let group = type;
    if (!group) {
      const wrapped = body.match(/^\{\s*(\w+)\s*:?\s*(\{[\s\S]*\})\s*[,;]?\s*\}$/);
      if (!wrapped) {
        return undefined;
      }
      group = wrapped[1]!;
      body = wrapped[2]!;
    }
    if (!body.startsWith('{') || !body.endsWith('}')) {
      return undefined;
    }
    body = body.slice(1, -1).trim();
    const item = /(\w+)\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[\w.+-]+)\s*[,;]?\s*/y;
    while (item.lastIndex < body.length) {
      const pair = item.exec(body);
      if (!pair) {
        return undefined;
      }
      result.push({ type: group, key: pair[1]!, value: pair[2]! });
    }
  }
  return result.length ? result : undefined;
}

function checkLength(name: string, size: number, key: string, raw: string): Preview {
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 0) {
    return unsupported();
  }
  const ok = key.startsWith('min_') ? size >= limit : key.startsWith('max_') ? size <= limit : size === limit;
  return ok ? passed : failed(`${name} is ${size}. Expected ${key} = ${limit}.`);
}

function checkString(value: string, key: string, raw: string): Preview {
  if (['len', 'min_len', 'max_len'].includes(key)) {
    return checkLength('String length', Array.from(value).length, key, raw);
  }
  if (['len_bytes', 'min_bytes', 'max_bytes'].includes(key)) {
    return checkLength('UTF-8 byte length', Buffer.byteLength(value), key, raw);
  }
  if (key === 'pattern') {
    // Scalar string options lose their enclosing quotes in the CodeLens,
    // whereas a pattern inside an aggregate retains its proto literal.
    const pattern = raw.replace(/^(["'])([\s\S]*)\1$/, '$2').replace(/\\([\\'"])/g, '$1');
    try {
      return new RegExp(pattern, 'u').test(value) ? passed : failed(`String does not match pattern ${pattern}`);
    } catch {
      return skipped('This pattern cannot be evaluated by the JavaScript regex engine.');
    }
  }
  if ((key === 'email' || key === 'uuid') && (raw === 'true' || raw === 'false')) {
    if (raw === 'false') {
      return passed;
    }
    if (key === 'email') {
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? passed : failed('String is not a valid email address');
    }
    return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value) ? passed : failed('String is not a valid UUID');
  }
  return unsupported();
}

function checkNumber(value: unknown, { type, key, value: raw }: Constraint): Preview {
  const integer = type !== 'float' && type !== 'double';
  const number = typeof value === 'string' && type.endsWith('64') && /^-?\d+$/.test(value) ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isFinite(number) || (integer && !Number.isInteger(number))) {
    return failed(`Expected a ${type} value.`);
  }
  const bound = Number(raw);
  if (!raw || !Number.isFinite(bound)) {
    return unsupported();
  }
  if (integer && (!Number.isSafeInteger(bound) || !Number.isSafeInteger(number))) {
    return skipped('The integer or bound cannot be represented exactly in the playground.');
  }
  const unsigned = type.startsWith('uint') || type.startsWith('fixed');
  if (
    (unsigned && number < 0) ||
    (type.endsWith('32') && (number < -2147483648 || number > (unsigned ? 4294967295 : 2147483647)))
  ) {
    return failed(`Value is outside the range of ${type}.`);
  }
  const tests = new Map([
    ['gt', number > bound],
    ['gte', number >= bound],
    ['lt', number < bound],
    ['lte', number <= bound],
    ['const', number === bound],
  ]);
  if (!tests.has(key)) {
    return unsupported();
  }
  return tests.get(key) ? passed : failed(`Value ${number} violates ${key} = ${bound}.`);
}

function check(value: unknown, rule: Constraint): Preview {
  const { type, key, value: raw } = rule;
  if (type === 'string') {
    return typeof value === 'string' ? checkString(value, key, raw) : failed('Expected a JSON string.');
  }
  if (/^(?:float|double|(?:[su]?int|s?fixed)(?:32|64))$/.test(type)) {
    return checkNumber(value, rule);
  }
  if (type === 'bool' && key === 'const' && (raw === 'true' || raw === 'false')) {
    return value === (raw === 'true') ? passed : failed(`Expected the boolean ${raw}.`);
  }
  if (type === 'repeated') {
    if (!Array.isArray(value)) {
      return failed('Expected a JSON array.');
    }
    if (key === 'min_items' || key === 'max_items') {
      return checkLength('Array length', value.length, key, raw);
    }
    if (key === 'unique' && (raw === 'true' || raw === 'false')) {
      if (raw === 'false') {
        return passed;
      }
      if (value.some(element => typeof element === 'object')) {
        return unsupported();
      }
      // JSON.parse can round distinct integer literals to the same number.
      if (
        value.some(
          item =>
            typeof item === 'number' &&
            (!Number.isFinite(item) || (Number.isInteger(item) && !Number.isSafeInteger(item)))
        )
      ) {
        return skipped('Array values cannot be compared exactly in the playground.');
      }
      return new Set(value).size === value.length ? passed : failed('Array contains duplicate items');
    }
  }
  if (type === 'map' && (key === 'min_pairs' || key === 'max_pairs')) {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? checkLength('Map size', Object.keys(value).length, key, raw)
      : failed('Expected a JSON object.');
  }
  return unsupported();
}

export function previewConstraints(ruleText: string, value: unknown): Preview {
  if (/\)\.cel\b/.test(ruleText)) {
    return skipped('CEL expressions require a runtime. Use the CEL Playground link to test your expression.');
  }
  const rules = constraints(ruleText);
  if (!rules) {
    return unsupported();
  }
  const lower = rules.find(rule => rule.key === 'gt' || rule.key === 'gte');
  const upper = rules.find(rule => rule.key === 'lt' || rule.key === 'lte');
  if (lower && upper && Number(lower.value) > Number(upper.value)) {
    return skipped('Inverted ranges need a full Protovalidate runtime.');
  }
  for (const rule of rules) {
    const result = check(value, rule);
    if (!result.valid) {
      return result;
    }
  }
  return passed;
}
