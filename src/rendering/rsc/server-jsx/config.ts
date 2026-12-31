import type { DependencyPinningSourceInput } from "#veryfront/transforms/esm/package-registry.ts";
import { isRSCEnabled } from "#veryfront/utils/feature-flags.ts";

export function usesServerClientBoundaries(source: DependencyPinningSourceInput): boolean {
  if (typeof source !== "object" || !source) return false;
  return source.serverClientBoundaries ?? isRSCEnabled(source.config ?? undefined);
}

/** Keep cached SSR modules compiled with different JSX runtimes separate. */
export function serverClientBoundaryCacheScope(
  scope: string | undefined,
  enabled: boolean,
): string | undefined {
  const suffix = ":rsc-boundaries-source-filenames-v1";
  if (!enabled) {
    if (!scope?.endsWith(suffix)) return scope;
    return scope.slice(0, -suffix.length) || undefined;
  }
  if (scope?.endsWith(suffix)) return scope;
  return `${scope ?? ""}${suffix}`;
}

/** The authored module reference belongs to this project and content snapshot. */
export function serverClientBoundaryScope(
  source: DependencyPinningSourceInput,
  projectId: string,
): string {
  const snapshot = typeof source === "object" ? source : undefined;
  return JSON.stringify([
    "source-filenames-v1",
    snapshot?.projectId ?? projectId,
    snapshot?.cacheNamespace ?? snapshot?.contentSourceId ?? snapshot?.releaseId ??
      snapshot?.branch ?? "main",
  ]);
}
