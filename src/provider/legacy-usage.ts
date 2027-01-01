/** Recognize retired customer charges only at legacy data boundaries. */
export function isLegacyCharge(key: string): boolean {
  return /^veryfront(?:(?:Input|Output)?Charge|Billed)Usd$/.test(key);
}

export function hasLegacyCharge<T extends object>(usage: T): boolean {
  return Object.keys(usage).some((key) =>
    isLegacyCharge(key) && Reflect.get(usage, key) !== undefined
  );
}

export function removeLegacyCharges<T extends object>(usage: T): void {
  for (const key of Object.keys(usage)) {
    if (isLegacyCharge(key)) Reflect.deleteProperty(usage, key);
  }
}

/** Strip only retired keys before strict validation of persisted usage. */
export function withoutLegacyCharges(value: unknown, dropCostUsd = false): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const keep = (key: string) => !isLegacyCharge(key) && !(dropCostUsd && key === "costUsd");
  if (Object.keys(value).every(keep)) return value;
  const copy = { ...value };
  removeLegacyCharges(copy);
  if (dropCostUsd) Reflect.deleteProperty(copy, "costUsd");
  return copy;
}
