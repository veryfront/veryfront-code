// Private provenance for deadlines enforced by the provider transport.
// This module is internal and is not re-exported by the provider barrel.
export type ProviderDeadline = "json-response" | "response-headers" | "stream-chunk";

const apply = Reflect.apply;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const deadlines = new WeakMap<object, ProviderDeadline>();

export function recordProviderDeadline(error: Error, deadline: ProviderDeadline): void {
  // Validate at runtime too: only fixed tokens may reach telemetry.
  if (
    deadline !== "json-response" && deadline !== "response-headers" && deadline !== "stream-chunk"
  ) {
    return;
  }
  apply(weakMapSet, deadlines, [error, deadline]);
}

export function readProviderDeadline(error: unknown): ProviderDeadline | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  return apply(weakMapGet, deadlines, [error]) as ProviderDeadline | undefined;
}
