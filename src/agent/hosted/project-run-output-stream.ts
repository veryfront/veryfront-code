import type { JsonValue } from "#veryfront/schemas/index.ts";
import {
  JSON_VALUE_MAX_SERIALIZED_BYTES,
  snapshotByteBoundedJsonValue,
} from "#veryfront/schemas/json-value.ts";
import { privateJsonParse } from "#veryfront/security/private-json.ts";

// Even maximally escaped JSON strings fit comfortably inside the existing frame ceiling.
const CHUNK_CHARACTERS = 32 * 1024;
const slice = String.prototype.slice, apply = Reflect.apply, stringify = JSON.stringify;

/** Serialize detached own data without inherited hooks or request-only ceilings. */
export function serializeProjectRunOutput(value: unknown): string {
  const snapshot = snapshotByteBoundedJsonValue(
    value,
    JSON_VALUE_MAX_SERIALIZED_BYTES,
    true,
  );
  if (!snapshot.success) throw new TypeError("Invalid project run output");
  const raw = stringify(snapshot.value);
  if (typeof raw !== "string" || raw.length > JSON_VALUE_MAX_SERIALIZED_BYTES) {
    throw new TypeError("Project run output exceeds its budget");
  }
  return raw;
}

/** Keep the supported output budget independent of per-frame protocol overhead. */
export async function* encodeProjectRunOutput(
  result: Promise<JsonValue>,
): AsyncIterableIterator<JsonValue> {
  const raw = serializeProjectRunOutput(await result);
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
  const snapshot = snapshotByteBoundedJsonValue(
    privateJsonParse(raw),
    JSON_VALUE_MAX_SERIALIZED_BYTES,
  );
  if (!snapshot.success) throw new TypeError("Invalid project run output");
  return snapshot.value;
}
