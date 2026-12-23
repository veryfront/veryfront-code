import { recordPreviewFreshness } from "#veryfront/platform/adapters/fs/veryfront/preview-freshness-telemetry.ts";
import { formatSourceSnapshotHeaderValue } from "#veryfront/platform/adapters/fs/veryfront/source-snapshot-header.ts";
import type { HandlerContext } from "../../types.ts";
import { isProductionMode } from "../route-visibility-policy.ts";

const HEX_FINGERPRINT = /^[0-9a-f]{1,128}$/i;

/**
 * The `x-veryfront-source-snapshot` value for a non-production page response.
 *
 * Read while the render still holds its source generation, so the post-render
 * check proves this is the snapshot the page came from. The proxy strips the
 * header unless the request passed a protected Preview environment's access
 * gate. A missing fingerprint, or a failure to compute one, yields no value:
 * the header is evidence for `veryfront up`, never a reason to fail a page.
 */
export async function readServedSourceSnapshot(
  ctx: HandlerContext,
): Promise<string | undefined> {
  if (isProductionMode(ctx)) return undefined;
  let fingerprint: string | undefined;
  try {
    fingerprint = await ctx.adapter.fs.getSourceSnapshotFingerprint?.();
  } catch {
    return undefined;
  }
  // Any adapter may supply the fingerprint; only a bounded hex digest is a safe header value.
  const value = typeof fingerprint === "string" && HEX_FINGERPRINT.test(fingerprint)
    ? formatSourceSnapshotHeaderValue(fingerprint)
    : undefined;
  recordServedPreviewSnapshot(ctx, value, "snapshot_observed");
  return value;
}

/** Call after the post-render generation check and response construction. */
export function recordServedPreviewSnapshot(
  ctx: HandlerContext,
  sourceSnapshot: string | undefined,
  event: "snapshot_observed" | "response_served" = "response_served",
): void {
  if (isProductionMode(ctx) || !sourceSnapshot) return;
  recordPreviewFreshness(
    event,
    ctx.projectSlug,
    effectiveSourceBranch(ctx),
    { sourceSnapshot },
  );
}

/**
 * The branch the adapter actually serves, so response events share the source
 * scope of the poke events (which use the adapter's effective content context,
 * including a configured `contentSource.branch` when the request names none).
 */
function effectiveSourceBranch(ctx: HandlerContext): string | undefined {
  const fallback = ctx.requestContext?.branch ?? ctx.parsedDomain?.branch ?? undefined;
  let identity: unknown;
  try {
    const read = ctx.adapter.fs.getSourceSnapshotIdentity;
    identity = typeof read === "function" ? read.call(ctx.adapter.fs) : undefined;
  } catch {
    return fallback;
  }
  const prefix = `branch:${ctx.projectSlug}:`;
  if (typeof identity !== "string" || !identity.startsWith(prefix)) return fallback;
  return identity.slice(prefix.length) || fallback;
}
