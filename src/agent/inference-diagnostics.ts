import { getVeryfrontCloudBootstrap } from "#veryfront/platform/cloud/resolver.ts";
import { MISSING_CLOUD_PROJECT_MESSAGE } from "./inference-setup.ts";

const apply = Reflect.apply;
const stringTrim = String.prototype.trim;

/** Sanitized, best-effort setup guidance for server diagnostics. */
export function missingCloudProjectHint(): string | undefined {
  try {
    const cloud = getVeryfrontCloudBootstrap();
    if (cloud.serviceLayer === "local") return undefined;
    const hasToken = cloud.apiToken !== undefined && apply(stringTrim, cloud.apiToken, []) !== "";
    const hasProject = cloud.projectSlug !== undefined &&
      apply(stringTrim, cloud.projectSlug, []) !== "";
    return hasToken && !hasProject ? MISSING_CLOUD_PROJECT_MESSAGE : undefined;
  } catch {
    // Diagnostics must not replace the original failure or stop a ready server
    // when a renewable credential file becomes unreadable.
    return undefined;
  }
}
