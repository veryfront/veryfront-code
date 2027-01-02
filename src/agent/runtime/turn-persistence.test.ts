import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertNotStrictEquals,
  assertRejects,
  assertStrictEquals,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { AgentContext, AgentResponse, Message } from "../types.ts";
import { registerTurnProviderRequestValidator } from "../middleware/turn-validation.ts";
import {
  createTurnPersistence,
  type PreparedTurn,
  type PrepareTurnMessages,
} from "./turn-persistence.ts";

function fixture(
  failure?: "prepare" | "addMessage" | "prepareTerminalDispatch" | "commit",
  slots?: PreparedTurn["slots"],
) {
  const input: Message[] = [{ id: "input", role: "user", parts: [] }];
  const context: AgentContext = { agentId: "fixture", input, platform: {} };
  const signal = new AbortController().signal;
  const events: string[] = [];
  const error = new Error("fixture failure");
  const prepared = {
    slots,
    messages: input,
    addMessage: (_message: Message) => step("addMessage"),
    prepareTerminalDispatch: () => step("prepareTerminalDispatch"),
    commit: () => step("commit"),
    rollback: () => step("rollback"),
    finalized: Promise.resolve(),
  };
  function step(name: string): Promise<void> {
    events.push(name);
    return name === failure ? Promise.reject(error) : Promise.resolve();
  }
  const calls: Parameters<PrepareTurnMessages>[] = [];
  const prepare: PrepareTurnMessages = (...args) => {
    calls.push(args);
    return failure === "prepare" ? Promise.reject(error) : Promise.resolve(prepared);
  };
  const persistence = createTurnPersistence(input, context, signal, true, prepare);
  return { input, context, signal, events, error, calls, persistence };
}

describe("turn persistence", () => {
  it("captures output and removes recalled projections only from the response", async () => {
    const recalled: Message = { id: "recalled", role: "user", parts: [] };
    let captured = "";
    const f = fixture(undefined, {
      message: recalled,
      capture: (output) => {
        captured = output;
        return Promise.resolve();
      },
    });
    const response: AgentResponse = {
      text: "answer",
      messages: [recalled, f.input[0]!],
      toolCalls: [],
      status: "completed",
    };
    assertStrictEquals(await fixture().persistence.captureSlots(response), response);
    await f.persistence.persist();
    const capturedResponse = await f.persistence.captureSlots(response);
    assertEquals(captured, "answer");
    assertEquals(capturedResponse.messages, f.input);
    assertEquals(response.messages, [recalled, f.input[0]!]);
  });

  it("keeps completed responses on capture failure and skips aborted capture", async () => {
    let captures = 0;
    const f = fixture(undefined, {
      message: undefined,
      capture: () => {
        captures++;
        return Promise.reject(new Error("capture failed"));
      },
    });
    const response: AgentResponse = {
      text: "answer",
      messages: [],
      toolCalls: [],
      status: "completed",
    };
    await f.persistence.persist();
    assertStrictEquals(await f.persistence.captureSlots(response), response);
    assertStrictEquals(await f.persistence.captureSlots(response, AbortSignal.abort()), response);
    assertEquals(captures, 1);
  });

  it("lazily snapshots middleware input once and commits an accepted turn once", async () => {
    const f = fixture();
    await f.persistence.commit();
    await f.persistence.finalize();
    assertEquals(f.persistence.persisted, false);
    assertEquals(f.calls.length, 0);
    const replacement: Message[] = [{ id: "replacement", role: "user", parts: [], timestamp: 7 }];
    f.context.input = replacement;
    assertStrictEquals(await f.persistence.persist(), f.input);
    await f.persistence.persist();
    assertEquals(f.calls.length, 1);
    assertEquals(f.calls[0]![0], replacement);
    assertNotStrictEquals(f.calls[0]![0][0], replacement[0]);
    assertStrictEquals(f.calls[0]![1], f.context);
    assertStrictEquals(f.calls[0]![2], f.signal);
    assertEquals(f.calls[0]![3], true);
    assertEquals(f.persistence.persisted, true);
    await assertRejects(() => f.persistence.prepareTerminalDispatch(), Error, "accepted turn");
    await f.persistence.validateProviderRequest("system", f.input);
    assertEquals(f.persistence.validationState(), "accepted");
    await f.persistence.prepareTerminalDispatch();
    await f.persistence.addMessage(f.input[0]!);
    await f.persistence.finalize();
    await f.persistence.commit();
    assertEquals(f.events, ["prepareTerminalDispatch", "addMessage", "commit"]);
  });

  it("rolls back a pending or deferred turn once without accepting a preview", async () => {
    for (
      const preparation of [undefined, { deferAcceptance: true }, {
        beforeAcceptance: () => Promise.resolve(false),
      }]
    ) {
      const f = fixture();
      await f.persistence.persist();
      if (preparation) {
        await f.persistence.validateProviderRequest("system", f.input, preparation);
      }
      assertEquals(f.persistence.validationState(), "pending");
      await f.persistence.finalize();
      await f.persistence.finalize();
      assertEquals(f.events, ["rollback"]);
    }
  });

  it("retains validation rejection across every later persistence operation", async () => {
    const f = fixture();
    registerTurnProviderRequestValidator(f.context, () => Promise.reject(f.error));
    await f.persistence.persist();
    const rejection = await assertRejects(() =>
      f.persistence.validateProviderRequest("system", f.input)
    );
    assertStrictEquals(rejection, f.error);
    for (
      const operation of [
        () => f.persistence.persist(),
        () => f.persistence.commit(),
        () => f.persistence.addMessage(f.input[0]!),
        () => f.persistence.prepareTerminalDispatch(),
        () => f.persistence.validateProviderRequest("system", f.input),
      ]
    ) {
      assertStrictEquals(await assertRejects(operation), f.error);
    }
    await f.persistence.finalize();
    assertEquals(f.persistence.validationState(), "rejected");
    assertEquals(f.calls.length, 1);
    assertEquals(f.events, ["rollback"]);
  });

  it("rolls back failed initial preparation but keeps an already accepted request", async () => {
    for (const accepted of [false, true]) {
      const f = fixture();
      await f.persistence.persist();
      if (accepted) await f.persistence.validateProviderRequest("system", f.input);
      assertStrictEquals(
        await assertRejects(() =>
          f.persistence.validateProviderRequest("system", f.input, {
            beforeAcceptance: () => Promise.reject(f.error),
          })
        ),
        f.error,
      );
      assertEquals(f.persistence.validationState(), accepted ? "accepted" : "rejected");
      await f.persistence.finalize();
      assertEquals(f.events, [accepted ? "commit" : "rollback"]);
    }
  });

  it("preserves non-Error validation rejections on subsequent persistence", async () => {
    for (
      const reason of [undefined, null, "validation failure", Object.freeze({ rejected: true })]
    ) {
      const f = fixture();
      registerTurnProviderRequestValidator(f.context, async () => {
        throw reason;
      });
      assertStrictEquals(
        await assertRejects(() => f.persistence.validateProviderRequest("system", f.input)),
        reason,
      );
      assertStrictEquals(await assertRejects(() => f.persistence.persist()), reason);
      assertEquals(f.persistence.validationState(), "rejected");
      assertEquals(f.calls.length, 0);
      await f.persistence.finalize();
    }
  });

  for (const failure of ["addMessage", "prepareTerminalDispatch", "commit"] as const) {
    it(`preserves ${failure} failure and finalizes without repeating the write`, async () => {
      const f = fixture(failure);
      await f.persistence.persist();
      await f.persistence.validateProviderRequest("system", f.input);
      const attempt = () =>
        failure === "addMessage" ? f.persistence.addMessage(f.input[0]!) : f.persistence[failure]();
      assertStrictEquals(await assertRejects(attempt), f.error);
      assertStrictEquals(await assertRejects(attempt), f.error);
      await f.persistence.finalize();
      assertEquals(f.persistence.validationState(), "rejected");
      assertEquals(f.events, failure === "commit" ? [failure] : [failure, "rollback"]);
    });
  }

  it("memoizes a failed transaction setup and allows cleanup to finish", async () => {
    const f = fixture("prepare");
    assertStrictEquals(await assertRejects(() => f.persistence.persist()), f.error);
    assertStrictEquals(await assertRejects(() => f.persistence.persist()), f.error);
    await f.persistence.finalize();
    assertEquals(f.calls.length, 1);
    assertEquals(f.events, []);
  });
});
