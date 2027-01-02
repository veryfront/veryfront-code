/**
 * JSON copies of values that project code made, for the project worker.
 *
 * @module agent/hosted/worker-agent-json
 */

import type { JsonValue } from "#veryfront/schemas/index.ts";

// Captured before project code runs, which shares these globals.
const { defineProperty, entries: objectEntries, getPrototypeOf } = Object;
const { isArray } = Array;
const { isFinite: isFiniteNumber } = Number;

const MAX_JSON_DEPTH = 64;

/** Thrown for a value that has no JSON form, such as a function or a class instance. */
export class NotJsonError extends Error {}

/** A JSON copy of a value. Undefined fields are left out, as in `JSON.stringify`. */
export function toJson(value: unknown, depth = 0): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && isFiniteNumber(value)) return value;
  if (typeof value !== "object" || depth > MAX_JSON_DEPTH) {
    throw new NotJsonError();
  }
  if (isArray(value)) return value.map((entry) => toJson(entry, depth + 1));
  const prototype = getPrototypeOf(value);
  if (prototype !== null && getPrototypeOf(prototype) !== null) throw new NotJsonError();
  const copy: Record<string, JsonValue> = {};
  for (const [key, entry] of objectEntries(value)) {
    if (entry === undefined) continue;
    // Plain assignment would drop a field named `__proto__`.
    defineProperty(copy, key, {
      value: toJson(entry, depth + 1),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return copy;
}
