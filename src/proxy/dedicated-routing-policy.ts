/** Host-private dedicated routing policy. Tenant source never selects this mode. */
export const REQUIRE_DEDICATED_ROUTING_ENV = "VERYFRONT_REQUIRE_DEDICATED_ROUTING";

/**
 * How a dedicated server assignment is applied.
 *
 * - `off`: the shared renderer serves a project whose dedicated server cannot be used.
 * - `assigned`: a project with a dedicated server is served by that server or refused.
 *   Until its first server has run once, the shared renderer serves it.
 *   Assignments are cached, and the last confirmed one is used while lookups fail.
 * - `strict`: every request looks up the current assignment, and a project whose first
 *   server is still starting is refused too.
 */
export type DedicatedRoutingMode = "off" | "assigned" | "strict";

export function parseDedicatedRoutingMode(value: string | undefined): DedicatedRoutingMode {
  if (value === undefined || value === "" || value === "false") return "off";
  if (value === "true") return "strict";
  if (value === "assigned") return "assigned";
  throw new TypeError(`${REQUIRE_DEDICATED_ROUTING_ENV} must be true, false or assigned`);
}

export function retryDedicatedTarget(
  assignedUrl: string | null,
  requireDedicatedRouting: boolean,
): { pinnedDedicatedUrl: string | null; skipDedicated: boolean } {
  if (!assignedUrl) return { pinnedDedicatedUrl: null, skipDedicated: false };
  return requireDedicatedRouting
    ? { pinnedDedicatedUrl: assignedUrl, skipDedicated: false }
    : { pinnedDedicatedUrl: null, skipDedicated: true };
}

/** A resolved project cannot silently lose its assignment lookup identity. */
export function hasDedicatedAssignmentContext(
  projectSlug: string | undefined,
  environmentId: string | undefined,
  requireDedicatedRouting: boolean,
): boolean {
  return !requireDedicatedRouting || !projectSlug || Boolean(environmentId);
}

/** When dedicated routing is required, a verified assignment selects the renderer WebSocket hop. */
export function websocketRendererOrigin(
  sharedOrigin: string,
  assignedOrigin: string | null,
  requireDedicatedRouting: boolean,
): string {
  return requireDedicatedRouting && assignedOrigin ? assignedOrigin : sharedOrigin;
}
