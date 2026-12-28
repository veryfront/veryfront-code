/**
 * Route patterns for the control-plane surface.
 *
 * These live outside `control-plane.ts` because that module is a published
 * entrypoint (`./channels/control-plane` in deno.json). Keeping the patterns
 * here lets the dispatch-ordering guard read the run operation verbs without
 * widening the public API.
 *
 * @internal
 */

/**
 * Matches the signed run operation routes (`execute`, `stream`, `resume`) of a
 * control-plane run. Group 1 is the run id.
 */
export const CONTROL_PLANE_RUN_OPERATION_PATH =
  /^\/api\/control-plane\/runs\/([^/]+)\/(?:execute|stream|resume)$/u;

/** Matches the bare run route, which only DELETE addresses. Group 1 is the run id. */
export const CONTROL_PLANE_RUN_PATH = /^\/api\/control-plane\/runs\/([^/]+)$/u;

/**
 * The run id a control-plane run route addresses, or `undefined` when the
 * method and path pair is not one a run handler serves.
 */
export function controlPlaneRunIdFromPath(method: string, pathname: string): string | undefined {
  const normalizedMethod = method.toUpperCase();
  const route = normalizedMethod === "POST"
    ? CONTROL_PLANE_RUN_OPERATION_PATH
    : normalizedMethod === "DELETE"
    ? CONTROL_PLANE_RUN_PATH
    : undefined;
  return route?.exec(pathname)?.[1];
}

/** Matches the route that executes one project run. Group 1 is the run id. */
export const CONTROL_PLANE_RUN_EXECUTE_PATH = /^\/api\/control-plane\/runs\/([^/]+)\/execute$/u;

/**
 * True for the route that executes one project run. The control plane issues a
 * credential for each of these requests, so nothing stored for that credential
 * can serve a later one. This is not authentication.
 */
export function isProjectRunExecutionRoute(method: string, pathname: string): boolean {
  return method.toUpperCase() === "POST" && CONTROL_PLANE_RUN_EXECUTE_PATH.test(pathname);
}

/** The run id placeholder a templated control-plane run path carries. */
export const CONTROL_PLANE_RUN_ID_PLACEHOLDER = ":runId";

/** The anchor both run patterns above start with, up to and including the id separator. */
const RUN_PATH_PREFIX = "/api/control-plane/runs/";

/**
 * The route template of a control-plane run path, for a span name or any other
 * label that must stay bounded.
 *
 * A resolved run path puts a run id in the span name, so every run becomes its
 * own metric series and the span metrics for these routes have unbounded
 * cardinality. The template collapses them onto one series per route.
 *
 * The method is not read: a path addresses the same route whichever method
 * reaches it, and a name must be bounded even for a method no handler serves.
 * Returns the path unchanged when it is not a control-plane run path.
 */
export function controlPlaneRunRouteTemplate(pathname: string): string {
  for (const route of [CONTROL_PLANE_RUN_OPERATION_PATH, CONTROL_PLANE_RUN_PATH]) {
    const runId = route.exec(pathname)?.[1];
    if (runId === undefined) continue;
    return RUN_PATH_PREFIX + CONTROL_PLANE_RUN_ID_PLACEHOLDER +
      pathname.slice(RUN_PATH_PREFIX.length + runId.length);
  }
  return pathname;
}

/**
 * True for the run routes the platform sends straight to the owning pod, past the proxy:
 * cancel (`DELETE /runs/{runId}`) and `POST /runs/{runId}/resume`. Their release headers
 * are unverified. On a pod that does not own the run, the call is platform-scoped, with no
 * release.
 */
export function isDirectToPodRunRoute(method: string, pathname: string): boolean {
  const normalizedMethod = method.toUpperCase();
  if (normalizedMethod === "DELETE") return CONTROL_PLANE_RUN_PATH.test(pathname);
  return normalizedMethod === "POST" && pathname.endsWith("/resume") &&
    CONTROL_PLANE_RUN_OPERATION_PATH.test(pathname);
}
