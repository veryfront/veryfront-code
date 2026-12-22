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
    ctx.requestContext?.branch ?? ctx.parsedDomain?.branch,
    { sourceSnapshot, snapshotVersion: ctx.adapter.fs.getSourceSnapshotVersion?.() },
  );
}
