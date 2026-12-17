/** Give each YAML alias its own editor value and reject recursive aliases. */
export function expandYamlAliases(value: unknown): unknown {
  const ancestors = new Set<object>();
  let remaining = 100_000;

  function copy(item: unknown, depth: number): unknown {
    if (--remaining < 0 || depth > 128) throw new Error('YAML exceeds the editor size or nesting limit.');
    if (!item || typeof item !== 'object') return item;
    if (ancestors.has(item)) throw new Error('Recursive YAML aliases are not supported.');
    const array = Array.isArray(item);
    const prototype = Object.getPrototypeOf(item);
    if (!array && prototype !== Object.prototype && prototype !== null) return item;

    ancestors.add(item);
    const next = array
      ? item.map((entry: unknown) => copy(entry, depth + 1))
      : Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, copy(entry, depth + 1)]));
    ancestors.delete(item);
    return next;
  }

  return copy(value, 0);
}
