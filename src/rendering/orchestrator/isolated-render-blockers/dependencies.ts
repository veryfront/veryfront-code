import { unsupportedDependencySnapshot } from "../../isolated-dependencies.ts";
import type { IsolatedRenderSupportInput } from "./types.ts";

export function dependencyBlocker(
  { options }: IsolatedRenderSupportInput,
): Promise<string | undefined> {
  return unsupportedDependencySnapshot({
    cacheKey: options.dependencyPinningCacheKey,
    dependencies: options.dependencyPinningDependencies,
    configuredVersions: options.dependencyPinningConfiguredVersions,
  });
}
