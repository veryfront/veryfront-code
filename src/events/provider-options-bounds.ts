import {
  type JsonSnapshotValue,
  snapshotJsonValue,
} from "#veryfront/provider/runtime-loader/json-snapshot.ts";

/**
 * Whether captured native provider options fit the bounds exact capture enforces
 * when it records them: depth 64, 65,536 JSON nodes and 8 MiB of UTF-8 JSON.
 *
 * Event parsers accept a larger whole-event budget for model input, so they check
 * this nested record separately. Uses the producer's own snapshot defaults, so a
 * record the producer accepts is never refused on readback and none larger is read.
 */
export function withinCapturedProviderOptionsBounds(value: unknown): boolean {
  let snapshot: JsonSnapshotValue;
  try {
    snapshot = snapshotJsonValue(value, { sortObjectKeys: false });
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
  return keysWithinBound(snapshot);
}

const MAX_KEY_BYTES = 16 * 1024;
const utf8 = new TextEncoder();

/** The schema adapter's own key limit is implementation-specific; this one is the producer's. */
function keysWithinBound(value: JsonSnapshotValue): boolean {
  if (value === null || typeof value !== "object") return true;
  if (Array.isArray(value)) return value.every(keysWithinBound);
  for (const [key, child] of Object.entries(value)) {
    if (utf8.encode(key).byteLength > MAX_KEY_BYTES || !keysWithinBound(child)) return false;
  }
  return true;
}
