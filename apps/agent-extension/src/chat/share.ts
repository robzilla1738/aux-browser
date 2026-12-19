
/** `next`, with every part that equals the same part of `previous` replaced by that part of `previous`. */
export function shared<Value>(previous: unknown, next: Value): Value {
  if (Object.is(previous, next)) return next;
  if (typeof previous !== 'object' || typeof next !== 'object' || previous === null || next === null || Array.isArray(previous) !== Array.isArray(next)) return next;
  const before = previous as Record<string, unknown>;
  const after = next as Record<string, unknown>;
  const keys = Object.keys(after);
  let isEqual = keys.length === Object.keys(before).length;
  const result: Record<string, unknown> = Array.isArray(next) ? ([] as unknown as Record<string, unknown>) : {};
  for (const key of keys) {
    result[key] = shared(before[key], after[key]);
    if (!(key in before) || result[key] !== before[key]) isEqual = false;
  }
  return (isEqual ? previous : result) as Value;
}
