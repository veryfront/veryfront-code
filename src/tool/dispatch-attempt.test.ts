import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { createToolDispatchAttempt, recordToolDispatchNotStarted } from "./dispatch-attempt.ts";

it("concurrent dispatch attempts do not inherit another call's preflight outcome", async () => {
  const context = { toolCallId: "call-1" };
  const stopped = createToolDispatchAttempt(context);
  const sent = createToolDispatchAttempt(context);
  const refusal = {};
  let release!: () => void;
  const pending = new Promise<void>((resolve) => release = resolve);
  await Promise.all([
    stopped.run(async () => {
      recordToolDispatchNotStarted(refusal, context);
      release();
      await Promise.resolve();
      assertEquals(stopped.didNotStart(refusal), true);
      assertEquals(stopped.didNotStart({}), false);
    }),
    sent.run(async () => {
      await pending;
      assertEquals(sent.didNotStart(refusal), false);
    }),
  ]);
});

it("a nested dispatch cannot mark its enclosing write as unsent", async () => {
  const context = { toolCallId: "call-1" };
  const sent = createToolDispatchAttempt(context);
  const stopped = createToolDispatchAttempt(context);
  const reason = "cancelled";
  await sent.run(async () => {
    await stopped.run(async () => {
      await Promise.resolve();
      recordToolDispatchNotStarted(reason, context);
    });
    assertEquals(stopped.didNotStart(reason), true);
    assertEquals(sent.didNotStart(reason), false);
  });
  const later = createToolDispatchAttempt(context);
  later.run(() => assertEquals(later.didNotStart(reason), false));
});
