import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertObjectMatch, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createProjectRunObserver } from "./observation-events.ts";

describe("nested project run observations", () => {
  it("keeps child failures nonterminal and scoped to each child's message", async () => {
    const events: Record<string, unknown>[] = [];
    const mirror: Parameters<typeof createProjectRunObserver>[0] = {
      appendEvents(batch) {
        events.push(...batch);
        return Promise.resolve();
      },
      dispose() {},
    };
    const first = createProjectRunObserver(mirror);
    const second = createProjectRunObserver(mirror);
    await first({ type: "message-start", messageId: "first" });
    await second({ type: "message-start", messageId: "second" });
    await first({ type: "error", code: "OVERLOADED_ERROR", error: "private details" });
    await second({ type: "error", code: "UNKNOWN", error: "private details" });

    assertEquals(events.length, 2);
    for (const event of events) {
      assertObjectMatch(event, { type: "RUNTIME_EVENT_RECORDED", kind: "agent_error" });
    }
    assertEquals(events.map((event) => event.value), [{
      code: "OVERLOADED_ERROR",
      message: "The LLM provider is currently overloaded",
      messageId: "first",
    }, { message: "Provider stream failed", messageId: "second" }]);
  });

  it("leaves the parent runtime context to the host", async () => {
    let writes = 0;
    const observe = createProjectRunObserver({
      appendEvents() {
        writes++;
        return Promise.resolve();
      },
      dispose() {},
    });
    await observe({ type: "data-veryfront.runtime_context", data: {} });
    assertEquals(writes, 0);
  });

  it("disposes the mirror and propagates a failed mandatory write", async () => {
    const failure = new Error("Write failed");
    let disposed = false;
    const observe = createProjectRunObserver({
      appendEvents() {
        return Promise.reject(failure);
      },
      dispose() {
        disposed = true;
      },
    });
    const error = await assertRejects(() => observe({ type: "text-start", id: "child" }));
    assertEquals(error, failure);
    assertEquals(disposed, true);
  });
});
