/**
 * djb2 — used only to keep keys short (share keys, storage keys). The serialized
 * form stays the source of truth; a collision would merge two unrelated
 * subscriptions, which the full string comparison in `deriveShareKey` prevents.
 */
export function hashKey(input: string): string {
  let hash = 5381;
  for (let index = 0; index < input.length; index += 1) {
    hash = ((hash << 5) + hash) ^ input.charCodeAt(index);
  }
  return (hash >>> 0).toString(36);
}

/** Deterministic serialization: object keys sorted, optional array sorting, cycle-safe. */
export function stringifyForKey(
  value: unknown,
  sortArrays = true,
  seen = new WeakSet<object>(),
): string {
  if (value === null || value === undefined) {
    return String(value);
  }
  if (typeof value !== "object") {
    return JSON.stringify(value) ?? String(value);
  }
  if (seen.has(value)) {
    return '"[Circular]"';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const parts = value.map((item) => stringifyForKey(item, sortArrays, seen));
      if (sortArrays) {
        parts.sort();
      }
      return `[${parts.join(",")}]`;
    }
    const record = value as Record<string, unknown>;
    const fields = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stringifyForKey(record[key], sortArrays, seen)}`);
    return `{${fields.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}
