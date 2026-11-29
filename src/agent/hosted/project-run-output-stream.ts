import type { JsonValue } from "#veryfront/schemas/index.ts";
import {
  JSON_VALUE_MAX_SERIALIZED_BYTES,
  snapshotBoundedJsonValue,
} from "#veryfront/schemas/json-value.ts";
import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";

// Even maximally escaped JSON strings fit comfortably inside the existing frame ceiling.
const CHUNK_CHARACTERS = 32 * 1024;
const slice = String.prototype.slice, apply = Reflect.apply;

/** Keep the supported output budget independent of per-frame protocol overhead. */
export async function* encodeProjectRunOutput(
  result: Promise<JsonValue>,
): AsyncIterableIterator<JsonValue> {
  const snapshot = snapshotBoundedJsonValue(await result);
  if (!snapshot.success) throw new TypeError("Invalid project run output");
  const raw = privateJsonStringify(snapshot.value);
  if (typeof raw !== "string" || raw.length > JSON_VALUE_MAX_SERIALIZED_BYTES) {
    throw new TypeError("Project run output exceeds its budget");
  }
  for (let offset = 0; offset < raw.length; offset += CHUNK_CHARACTERS) {
    yield apply(slice, raw, [offset, offset + CHUNK_CHARACTERS]) as string;
  }
}

/** Consume only a complete, bounded result; truncated or invalid streams never yield partial success. */
export async function decodeProjectRunOutput(stream: AsyncIterable<JsonValue>): Promise<JsonValue> {
  let raw = "", frames = 0;
  for await (const chunk of stream) {
    if (
      typeof chunk !== "string" || !chunk.length || chunk.length > CHUNK_CHARACTERS ||
      ++frames > Math.ceil(JSON_VALUE_MAX_SERIALIZED_BYTES / CHUNK_CHARACTERS) ||
      raw.length + chunk.length > JSON_VALUE_MAX_SERIALIZED_BYTES
    ) throw new TypeError("Invalid project run output stream");
    raw += chunk;
  }
  const snapshot = snapshotBoundedJsonValue(privateJsonParse(raw));
  if (!snapshot.success) throw new TypeError("Invalid project run output");
  return snapshot.value;
}
