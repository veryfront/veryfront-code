const UNSAFE_PROP_NAME_CHARACTERS = "\"'`=<>/";
const EVENT_HANDLER_PROP = /^on[a-z]/i;

export function isSafeSerializedPropName(name: string): boolean {
  if (name.length === 0 || name === "__proto__" || EVENT_HANDLER_PROP.test(name)) return false;

  for (const character of name) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x20 || UNSAFE_PROP_NAME_CHARACTERS.includes(character)) {
      return false;
    }
  }

  return true;
}

export function serializeProps(
  props: Record<string, unknown>,
  warn?: (message: string) => void,
  validate: (value: unknown) => boolean = isSerializable,
): Record<string, unknown> {
  const serializable: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(props)) {
    if (key === "children") continue;
    if (!isSafeSerializedPropName(key)) {
      warn?.("Skipping prop with an unsafe name");
      continue;
    }

    if (!validate(value)) {
      warn?.(`Skipping non-serializable prop: ${key}`);
      continue;
    }

    serializable[key] = value;
  }

  return serializable;
}

export function stringifyProps(props: Record<string, unknown>): string {
  const ancestors: object[] = [];
  return JSON.stringify(props, function (_key, value) {
    if (value === null || typeof value !== "object") return value;
    while (ancestors.length && ancestors.at(-1) !== this) ancestors.pop();
    if (ancestors.includes(value)) return undefined;
    ancestors.push(value);
    return value;
  });
}

function isSerializable(value: unknown, seen: WeakSet<object> = new WeakSet()): boolean {
  if (value == null) return true;

  switch (typeof value) {
    case "string":
    case "number":
    case "boolean":
      return true;
    case "function":
    case "symbol":
    case "bigint":
      return false;
    case "object":
      break;
    default:
      return false;
  }

  const obj = value as object;
  if (seen.has(obj)) return false;
  seen.add(obj);

  try {
    if (Array.isArray(value)) return value.every((item) => isSerializable(item, seen));
    return Object.values(value as Record<string, unknown>).every((item) =>
      isSerializable(item, seen)
    );
  } catch {
    return false;
  } finally {
    seen.delete(obj);
  }
}

/** A normal SSR boundary may render its server HTML without hydration when
 * it cannot reproduce every authored prop. Do not silently coerce data types. */
export function isJsonBoundaryValue(value: unknown, ancestors = new WeakSet<object>()): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value !== "object" || ancestors.has(value)) return false;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.keys(value).length !== value.length) return false;
      return Array.from(value).every((item) => isJsonBoundaryValue(item, ancestors));
    }
    if (Object.getPrototypeOf(value) !== Object.prototype) return false;
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string" || key === "__proto__") return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (
        !descriptor?.enumerable || !("value" in descriptor) ||
        !isJsonBoundaryValue(descriptor.value, ancestors)
      ) return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    ancestors.delete(value);
  }
}
