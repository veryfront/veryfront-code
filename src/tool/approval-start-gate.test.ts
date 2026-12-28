import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { VeryfrontError } from "#veryfront/errors";
import {
  introduceToolCallOccurrence,
  runWithToolCallOccurrenceDispatch,
  runWithToolCallOccurrences,
} from "#veryfront/runtime/tool-call-occurrence.ts";
import {
  requireToolApproval,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
} from "./approval.ts";
import {
  type ApprovedToolStart,
  type ConfirmApprovedToolStart,
  confirmApprovedToolStart,
  createApprovedToolStarts,
} from "./approval-start-gate.ts";

const REQUEST: ToolApprovalRequest = {
  toolName: "pay",
  toolCallId: "call-1",
  input: {},
  policy: {},
};
const CALL = {
  toolName: "pay",
  approved: false,
  gated: true,
  context: { toolCallId: "call-1" },
};
const approval = (approvalId?: string): ToolApprovalDecision => ({
  approved: true,
  outcome: "approved",
  approvalId,
});

/** Runs `operation` as the runtime runs one dispatched call. */
function inCall<T>(operation: () => T, call = { id: "call-1" }): T {
  return runWithToolCallOccurrences(() => runWithToolCallOccurrenceDispatch(call, operation));
}

/** One attempt that is given `decisions` for the call, and then starts it. */
async function attempt(
  confirm: ConfirmApprovedToolStart,
  decisions: ToolApprovalDecision[],
  { timeoutMs, signal, signalName = "signal" }: {
    timeoutMs?: number;
    signal?: AbortSignal;
    signalName?: string;
  } = {},
) {
  const starts = createApprovedToolStarts(confirm, { timeoutMs });
  await inCall(() =>
    starts.run(async () => {
      for (const decision of decisions) {
        await starts.gate(() => Promise.resolve(decision))(REQUEST, signal);
      }
      await confirmApprovedToolStart({
        ...CALL,
        context: { ...CALL.context, [signalName]: signal },
      });
    })
  );
}

describe("createApprovedToolStarts", () => {
  it("names every approval of the call in one confirmation", async () => {
    const seen: ApprovedToolStart[] = [];
    const confirm: ConfirmApprovedToolStart = (start) => {
      seen.push(start);
      return Promise.resolve("confirmed");
    };
    await attempt(confirm, [approval("a"), approval("b"), approval("a")]);
    await attempt(confirm, [approval("a")]);
    assertEquals(seen.map(({ approvalIds }) => approvalIds), [["a", "b"], ["a"]]);
    assertEquals([seen[0]!.toolName, seen[0]!.toolCallId], ["pay", "call-1"]);
    assertEquals(seen[0]!.attemptId === seen[1]!.attemptId, false);
  });

  it("does not let an approval that started one dispatch start another", async () => {
    // As the platform answers: an approval belongs to the first attempt that names it.
    const startedBy = new Map<string, string>();
    const starts = createApprovedToolStarts(({ approvalIds, attemptId }) => {
      const taken = approvalIds.some((id) => (startedBy.get(id) ?? attemptId) !== attemptId);
      if (!taken) { for (const id of approvalIds) startedBy.set(id, attemptId); }
      return Promise.resolve(taken ? "refused" : "confirmed");
    });
    const dispatch = () =>
      inCall(() =>
        starts.run(async () => {
          await starts.gate(() => Promise.resolve(approval("a")))(REQUEST);
          await confirmApprovedToolStart(CALL);
        })
      );
    await dispatch();
    await assertRejects(dispatch, VeryfrontError, "was not confirmed");
  });

  it("keeps the call from starting on any other answer", async () => {
    const answers = [
      () => Promise.resolve("refused"),
      () => Promise.resolve(undefined),
      () => Promise.resolve({ confirmed: true }),
      () => Promise.reject(new TypeError("connection lost")),
      () => new Promise(() => {}),
    ];
    // The deadline does not keep the process alive by itself.
    const alive = setTimeout(() => {}, 10_000);
    for (const answer of answers) {
      await assertRejects(
        () => attempt(answer as never, [approval("a")], { timeoutMs: 20 }),
        VeryfrontError,
        "was not confirmed",
      );
    }
    clearTimeout(alive);
  });

  it("refuses an approval that the start could not name", async () => {
    const confirm = () => Promise.resolve("confirmed" as const);
    await assertRejects(
      () => attempt(confirm, [approval()]),
      VeryfrontError,
      "was not confirmed",
    );
    // Outside the attempt the start would not find the approval.
    const gate = createApprovedToolStarts(confirm).gate(() => Promise.resolve(approval("a")));
    await assertRejects(() => inCall(() => gate(REQUEST)), VeryfrontError, "was not confirmed");
    // So would it when the runtime did not dispatch the call.
    const starts = createApprovedToolStarts(confirm);
    const direct = starts.gate(() => Promise.resolve(approval("a")));
    await assertRejects(
      () => starts.run(() => direct(REQUEST)),
      VeryfrontError,
      "was not confirmed",
    );
  });

  for (const signalName of ["signal", "abortSignal"]) {
    it(`ends with the run's own reason when the run is cancelled, read from ${signalName}`, async () => {
      const run = new AbortController();
      const confirm = () => {
        run.abort(new Error("cancelled"));
        return new Promise<never>(() => {});
      };
      await assertRejects(
        () => attempt(confirm, [approval("a")], { signal: run.signal, signalName }),
        Error,
        "cancelled",
      );
    });
  }

  it("asks nothing about a call that used no approval", async () => {
    const confirm = () => {
      throw new Error("must not be asked");
    };
    await attempt(confirm, []);
    await attempt(confirm, [approval("a"), { approved: false, outcome: "denied" }]);
    await confirmApprovedToolStart({ ...CALL, gated: false });
  });

  it("keeps the approvals of a reused call id apart by its occurrence", async () => {
    const seen: unknown[] = [];
    const starts = createApprovedToolStarts(({ approvalIds, toolName }) => {
      seen.push([toolName, approvalIds]);
      return Promise.resolve("confirmed");
    });
    const inTurn = <T>(call: { id: string }, operation: () => Promise<T>) => {
      runWithToolCallOccurrences(() => introduceToolCallOccurrence(call));
      return inCall(() => starts.run(operation), call);
    };
    const approve = (id: string, toolName: string) =>
      starts.gate(() => Promise.resolve(approval(id)))({ ...REQUEST, toolName });
    const start = () => confirmApprovedToolStart(CALL);
    const [first, second] = [{ id: "call-1" }, { id: "call-1" }];
    await inTurn(first, () => approve("a", "pay"));
    await inTurn(second, () => approve("b", "refund"));
    await inTurn(second, start);
    assertEquals(seen, [["refund", ["b"]]]);
    await inTurn(first, start);
    assertEquals(seen, [["refund", ["b"]], ["pay", ["a"]]]);
  });

  it("gives parallel starts of one call the same answer", async () => {
    let asked = 0;
    const starts = createApprovedToolStarts(async () => {
      asked++;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return "refused";
    });
    await inCall(() =>
      starts.run(async () => {
        await starts.gate(() => Promise.resolve(approval("a")))(REQUEST);
        const start = () => confirmApprovedToolStart(CALL).then(() => "ran", () => "refused");
        assertEquals(await Promise.all([start(), start()]), ["refused", "refused"]);
        // Being given the same approval again does not ask for the start again.
        await starts.gate(() => Promise.resolve(approval("a")))(REQUEST);
        assertEquals(await start(), "refused");
      })
    );
    assertEquals(asked, 1);
  });

  it("refuses a call whose given approval is not at hand", async () => {
    const starts = createApprovedToolStarts(() => Promise.resolve("confirmed"));
    await inCall(() =>
      starts.run(async () => {
        await assertRejects(
          () => confirmApprovedToolStart({ ...CALL, approved: true }),
          VeryfrontError,
          "cannot tell whether it was approved",
        );
      })
    );
  });

  it("forgets an approval when a later one of the call is interrupted", async () => {
    const seen: unknown[] = [];
    const starts = createApprovedToolStarts(({ approvalIds }) => {
      seen.push(approvalIds);
      return Promise.resolve("confirmed");
    });
    await inCall(() =>
      starts.run(async () => {
        await starts.gate(() => Promise.resolve(approval("a")))(REQUEST);
        await assertRejects(
          () => starts.gate(() => Promise.reject(new Error("interrupted")))(REQUEST),
          Error,
          "interrupted",
        );
        await confirmApprovedToolStart(CALL);
        assertEquals(seen, []);
        await starts.gate(() => Promise.resolve(approval("b")))(REQUEST);
        await confirmApprovedToolStart(CALL);
        assertEquals(seen, [["b"]]);
      })
    );
  });

  it("keeps parallel calls with one id and no occurrence apart", async () => {
    const seen: unknown[] = [];
    const starts = createApprovedToolStarts(({ approvalIds }) => {
      seen.push(approvalIds);
      return Promise.resolve("confirmed");
    });
    const approvedAs = (id: string) => starts.gate(() => Promise.resolve(approval(id)))(REQUEST);
    const waiting = Promise.withResolvers<void>();
    const first = inCall(() =>
      starts.run(async () => {
        await approvedAs("a");
        await waiting.promise;
        await confirmApprovedToolStart(CALL);
      })
    );
    await inCall(() =>
      starts.run(async () => {
        await approvedAs("b");
        await confirmApprovedToolStart(CALL);
      })
    );
    assertEquals(seen, [["b"]]);
    waiting.resolve();
    await first;
    assertEquals(seen, [["b"], ["a"]]);
  });

  it("does not start a call whose context was lost after its approval", async () => {
    const asked: unknown[] = [];
    const starts = createApprovedToolStarts((start) => {
      asked.push(start);
      return Promise.resolve("confirmed");
    });
    const outside = AsyncLocalStorage.snapshot();
    const lose = {
      "the whole context": (start: () => Promise<void>) => outside(start),
      "the identity of the call": (start: () => Promise<void>) => outside(() => starts.run(start)),
      "the identity, back to an outer call": (start: () => Promise<void>) =>
        outside(() =>
          inCall(() =>
            starts.run(async () => {
              await starts.gate(() => Promise.resolve(approval("outer")))({
                ...REQUEST,
                toolCallId: "outer",
              });
              await start();
            }), { id: "outer" })
        ),
    };
    for (const [name, lost] of Object.entries(lose)) {
      await inCall(() =>
        starts.run(async () => {
          await starts.gate(() => Promise.resolve(approval("a")))(REQUEST);
          await assertRejects(
            () => lost(() => confirmApprovedToolStart(CALL)),
            VeryfrontError,
            "cannot tell whether it was approved",
            name,
          );
          await confirmApprovedToolStart(CALL);
        })
      );
    }
    assertEquals(asked.length, 3);
    // Without a gate nobody could have approved the call, so it starts.
    await outside(() => confirmApprovedToolStart({ ...CALL, gated: false }));
  });

  it("does not hold an approved call that never confirms against a reused call id", async () => {
    const asked: unknown[] = [];
    const starts = createApprovedToolStarts((start) => {
      asked.push(start);
      return Promise.resolve("confirmed");
    });
    // Tools outside the worker are approved, but do not ask to start.
    await inCall(() =>
      starts.run(() => starts.gate(() => Promise.resolve(approval("a")))(REQUEST))
    );
    await inCall(() => starts.run(() => confirmApprovedToolStart(CALL)));
    assertEquals(asked, []);
  });

  it("does not start an approved call in the dispatch of another with its id", async () => {
    const starts = createApprovedToolStarts(() => Promise.resolve("confirmed"));
    const context = {
      toolCallId: "call-1",
      requestToolApproval: starts.gate(() => Promise.resolve(approval("a"))),
    };
    await inCall(() => starts.run(() => requireToolApproval("pay", {}, {}, context)));
    await assertRejects(
      () => inCall(() => starts.run(() => confirmApprovedToolStart({ ...CALL, context }))),
      VeryfrontError,
      "cannot tell whether it was approved",
    );
  });
});
