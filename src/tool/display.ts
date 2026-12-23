import { isProxyWithoutHooks } from "#veryfront/platform/compat/error-introspection.ts";

/** Plain state labels shown to the people using a tool. Never include private data. */
export interface ToolDisplay {
  running?: string;
  done?: string;
  failed?: string;
  stopped?: string;
  waiting?: string;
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
