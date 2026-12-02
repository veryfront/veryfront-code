import { snapshotJsonValue } from "#veryfront/provider/runtime-loader/json-snapshot.ts";

/**
 * Whether captured native provider options fit the bounds exact capture enforces
 * when it records them: depth 64, 65,536 JSON nodes and 8 MiB of UTF-8 JSON.
 *
 * Event parsers accept a larger whole-event budget for model input, so they check
 * this nested record separately. Uses the producer's own snapshot defaults, so a
 * record the producer accepts is never refused on readback and none larger is read.
 */
export function withinCapturedProviderOptionsBounds(value: unknown): boolean {
  try {
    snapshotJsonValue(value, { sortObjectKeys: false });
    return true;
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
}
