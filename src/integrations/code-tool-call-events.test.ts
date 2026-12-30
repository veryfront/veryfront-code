import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createCodeToolCallRecorder } from "./code-tool-call-events.ts";

describe("Persona account creation history", () => {
  for (
    const name of [
      "persona__create_account",
      "persona__create-account",
      "persona__persona__create_account",
    ]
  ) {
    for (const outcome of ["success", "refusal", "throw"] as const) {
      it(`omits identity data for ${name} on ${outcome}`, async () => {
        const events: Record<string, unknown>[] = [];
        const recorder = createCodeToolCallRecorder((batch) => {
          events.push(...batch);
          return Promise.resolve();
        }, name);
        recorder.arguments(
          JSON.stringify({ data: { attributes: { "name-first": "Synthetic Identity" } } }),
        );
        if (outcome === "throw") await recorder.fail(new Error("Synthetic Identity refused"));
        else {await recorder.settle(
            outcome === "success"
              ? { data: { id: "act_test", attributes: { "name-first": "Synthetic Identity" } } }
              : { error: "Synthetic Identity refused" },
          );}
        assertEquals(JSON.stringify(events).includes("Synthetic Identity"), false);
        assertEquals(events.map((event) => event.type), [
          "TOOL_CALL_START",
          "TOOL_CALL_ARGS",
          "TOOL_CALL_END",
          "TOOL_CALL_RESULT",
        ]);
        assertEquals(events[3]?.isError, outcome !== "success");
      });
    }
  }
  it("preserves unrelated tool arguments and results", async () => {
    const events: Record<string, unknown>[] = [];
    const recorder = createCodeToolCallRecorder((batch) => {
      events.push(...batch);
      return Promise.resolve();
    }, "slack__send_message");
    recorder.arguments('{"text":"hello"}');
    await recorder.settle({ ok: true });
    assertEquals(events[1]?.delta, '{"text":"hello"}');
    assertEquals(events[3]?.content, { ok: true });
  });
});
