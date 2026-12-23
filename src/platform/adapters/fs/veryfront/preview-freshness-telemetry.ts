import { createHash, randomUUID } from "node:crypto";
import { getBaseLogger } from "#veryfront/utils/logger/logger.ts";

// A process identity complements Loki's pod label and distinguishes restarts.
const replicaId = randomUUID();
const logger = getBaseLogger("SERVER").component("preview-freshness");

export type PreviewFreshnessEvent =
  | "poke_received"
  | "poke_skipped"
  | "poke_accepted"
  | "invalidation_complete"
  | "snapshot_observed"
  | "response_served";

/** Digests are correlation keys only; never emit payloads, paths or credentials. */
export function previewPokeId(type: string, payload: Record<string, unknown>): string {
  const sorted = Object.fromEntries(
    Object.keys(payload).sort((a, b) => a.localeCompare(b)).map((key) => [key, payload[key]]),
  );
  return createHash("sha256").update(JSON.stringify([type, sorted])).digest("hex");
}

/** All event sites use the same normalized source scope and process identity. */
export function recordPreviewFreshness(
  event: PreviewFreshnessEvent,
  projectSlug: string | undefined,
  branch: string | null | undefined,
  state: {
    pokeId?: string;
    /** Why a received poke was not accepted, so a receipt never reads as a missed delivery. */
    reason?: "credential_unusable" | "other_branch" | "branch_id_on_default" | "unscoped_on_named";
    connectionId?: string | null;
    snapshotVersion?: number;
    sourceSnapshot?: string;
  } = {},
): void {
  if (!projectSlug) return;
  const sourceId = createHash("sha256")
    .update(JSON.stringify([projectSlug, branch === "" ? "main" : (branch ?? "main")]))
    .digest("hex");
  logger.info("Preview source freshness", {
    previewFreshnessEvent: event,
    replicaId,
    sourceId,
    ...state,
  });
}
