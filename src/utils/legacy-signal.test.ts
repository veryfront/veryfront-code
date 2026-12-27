import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { definedSignals, readSignal, signalFields } from "./legacy-signal.ts";

const legacy = (abortSignal: AbortSignal) => ({ abortSignal }) as { signal?: AbortSignal };

describe("legacy signal names", () => {
  it("reads the current name and the earlier one", () => {
    const { signal } = new AbortController();
    assertStrictEquals(readSignal({ signal }), signal);
    assertStrictEquals(readSignal(legacy(signal)), signal);
    assertStrictEquals(readSignal(signalFields(signal)), signal);
    assertEquals(readSignal({}), undefined);
    assertEquals(readSignal({ signal: "application data" }), undefined);
    assertEquals(readSignal({ signal: { aborted: false } }), undefined);
    assertEquals(readSignal(undefined), undefined);
  });

  it("cancels on either name when they carry different signals", () => {
    for (const aborted of ["current", "earlier"] as const) {
      const current = new AbortController();
      const earlier = new AbortController();
      const joined = readSignal({ ...legacy(earlier.signal), signal: current.signal });
      assertEquals(joined?.aborted, false);
      (aborted === "current" ? current : earlier).abort("stop");
      assertEquals(joined?.aborted, true);
      assertEquals(joined?.reason, "stop");
    }
  });

  it("sets both names, or neither without a signal", () => {
    const { signal } = new AbortController();
    assertEquals(Object.keys(signalFields(signal)), ["signal", "abortSignal"]);
    assertEquals(signalFields(undefined), {});
    assertEquals(definedSignals(signal), [signal]);
    assertEquals(definedSignals(undefined), []);
  });
});
