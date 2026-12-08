/**
 * Fail-closed gate for isolated server rendering.
 *
 * `WORKER_ISOLATION_SSR` asks for project page modules to be rendered only in
 * the project's worker. Page rendering in a worker is not available yet, so
 * with the flag on no host path may render (and so evaluate) a project page:
 * every page render is refused with a typed 503 instead. Page data still runs,
 * isolated, in the project worker. Requesting SSR isolation therefore never
 * silently leaves project code on the host realm.
 *
 * @module rendering/ssr-isolation-gate
 */

import { PROJECT_EXECUTION_UNAVAILABLE } from "#veryfront/errors";
import { isSSRIsolationEnabled } from "#veryfront/security/sandbox/worker-pool.ts";

export const SSR_ISOLATION_UNAVAILABLE_DETAIL =
  "WORKER_ISOLATION_SSR is set but project pages cannot yet be rendered in a project worker, " +
  "so page rendering fails closed instead of running project code on the host";

let refusalOverrideForTests: boolean | undefined;

/** Whether a host-realm page render must be refused. */
export function isHostPageRenderingRefused(): boolean {
  return refusalOverrideForTests ?? isSSRIsolationEnabled();
}

/** Test seam: force the refusal on or off; `undefined` restores the flag. */
export function __setHostPageRenderingRefusedForTests(refused: boolean | undefined): void {
  refusalOverrideForTests = refused;
}

/** Throw the typed refusal when SSR isolation is requested. */
export function assertHostPageRenderingAllowed(): void {
  if (!isHostPageRenderingRefused()) return;
  throw PROJECT_EXECUTION_UNAVAILABLE.create({ detail: SSR_ISOLATION_UNAVAILABLE_DETAIL });
}
