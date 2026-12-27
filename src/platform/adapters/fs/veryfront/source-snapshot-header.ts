/**
 * The response header that names the source snapshot a Preview response was
 * rendered from. The renderer sets it on page responses outside production;
 * the proxy keeps it only for a request that passed a protected Preview
 * environment's access gate and strips it from every other response.
 *
 * `veryfront up` compares it with the value it computes from the pushed
 * branch's file list to tell whether Preview serves the source just pushed.
 */
export const SOURCE_SNAPSHOT_HEADER = "x-veryfront-source-snapshot";

/** The fingerprint algorithm the header value is prefixed with. */
export const SOURCE_SNAPSHOT_ALGORITHM = "veryfront-source-snapshot-multiset-v1";

/** `<algorithm>:<hex>`, the header value for a complete source snapshot fingerprint. */
export function formatSourceSnapshotHeaderValue(fingerprint: string): string {
  return `${SOURCE_SNAPSHOT_ALGORITHM}:${fingerprint}`;
}
