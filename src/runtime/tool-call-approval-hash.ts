import { createPrivateMap } from "#veryfront/security/private-map.ts";

/** Approved calls kept at once; past it the record starts over and later platform calls need a new approval. */
const MAX_APPROVED_CALLS = 4096;

const approved = createPrivateMap<string, string>();
const toLowerCase = String.prototype.toLowerCase;
const apply = Reflect.apply;

/**
 * Remember the canonical request hash a gated call's occurrence was approved with, so the platform calls it makes
 * can name it beside their tool-call admission. Internal: only the host's approval channel records one.
 */
export function recordApprovedToolCallArguments(occurrenceId: string, sha256: string): void {
  if (approved.size >= MAX_APPROVED_CALLS) approved.clear();
  approved.set(apply(toLowerCase, occurrenceId, []) as string, sha256);
}

/** The approved canonical request hash of an occurrence, when its call was approved in this process. */
export function getApprovedToolCallArguments(occurrenceId: string): string | undefined {
  return approved.get(apply(toLowerCase, occurrenceId, []) as string);
}
