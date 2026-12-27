import { isProxyWithoutHooks } from "#veryfront/platform/compat/error-introspection.ts";

/** Plain state labels shown to the people using a tool. Never include private data. */
export interface ToolDisplay {
  running?: string;
  done?: string;
  failed?: string;
  stopped?: string;
  waiting?: string;
}

/**
 * Index the declared labels of the tools a step actually exposes, by name.
 *
 * The registry answers by name alone, which is wrong for the two cases where a
 * name does not identify the tool being executed: a canonical remote-source
 * tool is never registered, and a request-scoped replacement shares its
 * original's name. Both are present in the step's own definitions, so index
 * those and let the registry be the fallback only.
 */
export function collectToolDisplays(
  definitions: readonly { name: string; display?: Readonly<ToolDisplay> }[] | undefined,
): Readonly<Record<string, Readonly<ToolDisplay>>> {
  const displays: Record<string, Readonly<ToolDisplay>> = Object.create(null);
  for (const definition of definitions ?? []) {
    const display = normalizeToolDisplay(definition?.display);
    if (display && typeof definition.name === "string" && definition.name) {
      displays[definition.name] = display;
    }
  }
  return Object.freeze(displays);
}

/** Copy bounded, own data labels; ignore malformed metadata. */
export function normalizeToolDisplay(value: unknown): Readonly<ToolDisplay> | undefined {
  if (!value || typeof value !== "object" || isProxyWithoutHooks(value)) return undefined;
  const result: ToolDisplay = {};
  for (const key of ["running", "done", "failed", "stopped", "waiting"] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) continue;
    const label = descriptor.value;
    if (typeof label === "string" && label.trim().length > 0 && label.length <= 512) {
      result[key] = label;
    }
  }
  return Object.keys(result).length ? Object.freeze(result) : undefined;
}
