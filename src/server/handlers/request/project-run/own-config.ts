/**
 * Reads own data properties of request bodies and run configuration, never inherited ones.
 *
 * @module server/handlers/request/project-run/own-config
 */

// Captured before project code runs, which shares these globals.
const ReflectApply = Reflect.apply;
const ArrayIsArray = Array.isArray;
const NumberIsFinite = Number.isFinite;
const NumberParseInt = Number.parseInt;
const MathTrunc = Math.trunc;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectHasOwn = Object.hasOwn;
const StringPrototypeTrim = String.prototype.trim;

export function getOwnDataProperty(value: Record<string, unknown>, key: string): unknown {
  const descriptor = ObjectGetOwnPropertyDescriptor(value, key);
  return descriptor && ObjectHasOwn(descriptor, "value") ? descriptor.value : undefined;
}

export function readOwnRecordProperty(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || ArrayIsArray(value)) return undefined;
  return getOwnDataProperty(value as Record<string, unknown>, key);
}

export function getStringConfig(
  config: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
    const key = keys[keyIndex];
    if (key === undefined) continue;
    const value = getOwnDataProperty(config, key);
    if (typeof value === "string" && value.length > 0) return value;
  }

  return undefined;
}

export function getNumberConfig(
  config: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
    const key = keys[keyIndex];
    if (key === undefined) continue;
    const value = getOwnDataProperty(config, key);
    if (typeof value === "number" && NumberIsFinite(value)) return value;
    if (
      typeof value === "string" &&
      ReflectApply(StringPrototypeTrim, value, []) !== ""
    ) {
      const parsed = NumberParseInt(value, 10);
      if (NumberIsFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

export function getPositiveIntConfig(
  config: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  const value = getNumberConfig(config, keys);
  if (value === undefined) return undefined;
  const normalized = MathTrunc(value);
  return normalized > 0 ? normalized : undefined;
}
