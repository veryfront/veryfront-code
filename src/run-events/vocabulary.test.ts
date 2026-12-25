import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { NATIVE_RUN_EVENTS } from "#veryfront/agent/ag-ui/native-run-events.ts";
import {
  fromRunEventWireName,
  getRunEventClass,
  isRunEventType,
  NATIVE_RUN_EVENT_TYPES,
  RUN_EVENT_CLASS_BY_TYPE,
  RUN_EVENT_CLASSES,
  RUN_EVENT_TYPES,
  type RunEventType,
  toRunEventWireName,
} from "./vocabulary.ts";

/**
 * API task-input candidate based on 1a1de052 (2026-10-14), plus the retained UNKNOWN fallback.
 * Recompute from that API revision's RUN_EVENT_TYPES plus UNKNOWN:
 * SHA-256 of sorted type names joined with "\n", with no trailing newline.
 * For classes, hash sorted "type=class" lines from the API's getRunEventClass;
 * UNKNOWN remains fact. All four newly added API types are facts, and so is
 * AGENT_RUN_DELEGATION_UNAVAILABLE (step 4 of the delegated actions plan).
 * The display catalog is not an input to either digest.
 */
const API_RUN_EVENT_TYPE_COUNT = 60;
const API_RUN_EVENT_TYPES_SHA256 =
  "07eb9b105382ea7992cf303ccc1fbc576b7bdf6c7e8087f373e7e59529c0fe08";
const API_RUN_EVENT_CLASS_BY_TYPE_SHA256 =
  "5640f7afe5dde3f8c1c07092a4282a6ed78551f37a5ef4474f1bb980788ad438";

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

describe("run-events/vocabulary", () => {
  it("matches the API catalog's type list", async () => {
    assertEquals(RUN_EVENT_TYPES.length, API_RUN_EVENT_TYPE_COUNT);
    assertEquals(
      await sha256Hex([...RUN_EVENT_TYPES].sort().join("\n")),
      API_RUN_EVENT_TYPES_SHA256,
    );
  });

  it("lists every type exactly once", () => {
    assertEquals(new Set<string>(RUN_EVENT_TYPES).size, RUN_EVENT_TYPES.length);
  });

  it("agrees with the producer vocabulary on the types this runtime emits", () => {
    for (const entry of NATIVE_RUN_EVENTS) {
      assert(
        isRunEventType(entry.storedType),
        `${entry.storedType} is emitted here but is not catalogued`,
      );
      assertEquals(toRunEventWireName(entry.storedType), entry.wireName);
      assertEquals(fromRunEventWireName(entry.wireName), entry.storedType);
    }
  });

  it("exposes the produced types as catalogued types", () => {
    assertEquals(
      [...NATIVE_RUN_EVENT_TYPES],
      NATIVE_RUN_EVENTS.map((entry) => entry.storedType),
    );
  });

  it("round-trips every wire name", () => {
    for (const eventType of RUN_EVENT_TYPES) {
      assertEquals(fromRunEventWireName(toRunEventWireName(eventType)), eventType);
    }
  });

  it("returns null for a wire name it does not know", () => {
    assertEquals(fromRunEventWireName("SomethingTheApiAddedLater"), null);
    assertEquals(fromRunEventWireName("Custom"), null);
  });

  it("classes the seven delta types as delta and everything else as fact", () => {
    const deltas = RUN_EVENT_TYPES.filter((eventType) => getRunEventClass(eventType) === "delta");
    assertEquals(deltas, [
      "TEXT_MESSAGE_CONTENT",
      "TOOL_CALL_ARGS",
      "TOOL_CALL_CHUNK",
      "STATE_DELTA",
      "REASONING_MESSAGE_CONTENT",
      "REASONING_CONTENT",
      "ACTIVITY_DELTA",
    ] as RunEventType[]);
  });

  it("returns null for an uncatalogued type so the row's event_class decides", () => {
    assertEquals(getRunEventClass("SOMETHING_THE_API_ADDED_LATER"), null);
    assertEquals(getRunEventClass("CUSTOM"), null);
    assertEquals(RUN_EVENT_CLASSES, ["fact", "delta"]);
  });

  it("rejects a type outside the catalog, CUSTOM included", () => {
    assertEquals(isRunEventType("CUSTOM"), false);
    assertEquals(isRunEventType("tool-call-status"), false);
    assertEquals(isRunEventType("URL_CITED"), true);
  });

  it("carries exactly one class per catalogued type, agreeing with getRunEventClass", () => {
    assertEquals(Object.keys(RUN_EVENT_CLASS_BY_TYPE).length, RUN_EVENT_TYPES.length);
    for (const eventType of RUN_EVENT_TYPES) {
      assertEquals(RUN_EVENT_CLASS_BY_TYPE[eventType], getRunEventClass(eventType));
    }
  });

  it("matches the API catalog's per-type class derivation", async () => {
    const canonical = RUN_EVENT_TYPES
      .map((eventType) => `${eventType}=${RUN_EVENT_CLASS_BY_TYPE[eventType]}`)
      .sort()
      .join("\n");
    assertEquals(await sha256Hex(canonical), API_RUN_EVENT_CLASS_BY_TYPE_SHA256);
  });
});
