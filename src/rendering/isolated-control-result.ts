/**
 * Read back a `notFound()` or `redirect()` a component threw while it rendered
 * in the project worker.
 *
 * @module rendering/isolated-control-result
 */

import { notFound, redirect } from "#veryfront/data/helpers.ts";
import type { DataResponseMetadata, DataResult } from "#veryfront/data/types.ts";

/** What the worker's renderer puts before a control result it answers as output. */
export const ISOLATED_CONTROL_PREFIX = "<!--veryfront-control-result-->";

/**
 * The control result `output` carries, for the caller to throw as the host's
 * render would. `undefined` when `output` is markup. Headers and cookies are
 * checked where the response is built, as for a result thrown on the host.
 */
export function readIsolatedControlResult(output: string): DataResult | undefined {
  if (!output.startsWith(ISOLATED_CONTROL_PREFIX)) return undefined;
  const result = JSON.parse(output.slice(ISOLATED_CONTROL_PREFIX.length)) as
    & DataResponseMetadata
    & { redirect?: { destination?: unknown; permanent?: unknown } };
  const metadata = { headers: result.headers, cookies: result.cookies };
  if (result.redirect === undefined) return notFound(metadata);
  const { destination, permanent } = result.redirect;
  if (typeof destination !== "string") {
    throw new TypeError("A page redirected without a destination");
  }
  return redirect(destination, permanent === true, metadata);
}
