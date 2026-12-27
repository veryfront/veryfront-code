import type { IsolatedRenderSupportInput } from "./types.ts";

export function dependencyBlocker(input: IsolatedRenderSupportInput): string | undefined {
  const dependencyPinning = input.options.dependencyPinningCacheKey;
  return dependencyPinning !== undefined && dependencyPinning !== "off"
    ? "dependency-pinned React versions"
    : undefined;
}
