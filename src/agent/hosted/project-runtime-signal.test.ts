import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { bindProjectRuntimeSignal } from "./project-runtime-signal.ts";

describe("project runtime cancellation", () => {
  it("delivers the exact reason inside the project scope", () => {
    const owner = new AbortController();
    const reason = new Error("run ended");
    const calls: string[] = [];
    const bound = bindProjectRuntimeSignal(owner.signal, (operation) => {
      calls.push("enter");
      const value = operation();
      calls.push("leave");
      return value;
    });
    bound.signal.addEventListener("abort", () => calls.push("cancel"));
    owner.abort(reason);
    assertEquals(calls, ["enter", "cancel", "leave"]);
    assertStrictEquals(bound.signal.reason, reason);
    bound.dispose();
  });
  it("forwards prior cancellation and detaches disposed listeners", () => {
    const owner = new AbortController();
    const run = <T>(fn: () => T) => fn();
    const first = bindProjectRuntimeSignal(owner.signal, run);
    first.dispose();
    owner.abort("ended");
    assertEquals(first.signal.aborted, false);
    const second = bindProjectRuntimeSignal(owner.signal, run);
    assertEquals(second.signal.reason, "ended");
    second.dispose();
  });
});
