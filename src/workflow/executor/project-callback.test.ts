import "#veryfront/schemas/_test-setup.ts";
import {
  assert,
  assertEquals,
  assertExists,
  assertRejects,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import {
  captureRunSchemaValidation,
  schemaIdentitySha256,
} from "#veryfront/schemas/schema-identity.ts";
import { createWorkflowClient, type WorkflowClient } from "../api/workflow-client.ts";
import { MemoryBackend } from "../backends/memory.ts";
import { dependsOn, parallel, step, waitForApproval } from "../dsl/index.ts";
import {
  approvalDataMismatchReason,
  publishedApprovalResponseSchema,
} from "../runtime/approval-manager.ts";
import type { WorkflowDefinition, WorkflowNode } from "../types.ts";
import {
  callProjectFunction,
  createRemoteProjectFunction,
  createRemoteProjectSchema,
  type InvokeProjectFunction,
  isInterruptedProjectCall,
  PendingProjectCall,
  type ProjectFunctionReply,
  startProjectCall,
  wrapProjectFunction,
} from "./project-callback.ts";
import { isRetryableWorkflowError, mayRetryWorkflowError } from "./retry-policy.ts";

const DOCUMENT = { type: "object" as const, properties: { choice: { type: "string" as const } } };
const lost = () => Promise.reject(new Error("connection closed"));

/** Never answers. Ends when the caller no longer waits. */
const untilAborted: InvokeProjectFunction = (_args, { signal }) =>
  new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("closed"))));

async function caught(run: () => unknown): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected an error");
}

describe("calling a project function", () => {
  it("keeps the receiver, value, promise and error of an ordinary function", () => {
    const receiver = { name: "config" };
    function read(this: unknown, value: number) {
      return [this, value];
    }
    assertEquals(startProjectCall(read, receiver, [1]), [receiver, 1]);

    const promise = Promise.resolve(1);
    assert(callProjectFunction(() => promise, undefined, []) === promise);

    const error = new Error("thrown at once");
    assertThrows(
      () =>
        startProjectCall(
          () => {
            throw error;
          },
          undefined,
          [],
        ),
      Error,
      "thrown at once",
    );
  });

  it("returns what a remote function answered, including its error", async () => {
    const double = createRemoteProjectFunction<(value: number) => number>(([value]) =>
      Promise.resolve({ ok: true, value: (value as number) * 2 })
    );
    const call = startProjectCall(double, undefined, [2]);
    assert(call instanceof PendingProjectCall);
    assertEquals(await call.answer, 4);

    const thrown = new Error("project error");
    const fails = createRemoteProjectFunction(() => Promise.resolve({ ok: false, error: thrown }));
    const error = await caught(() => callProjectFunction(fails, undefined, []));
    assert(error === thrown);
    assertEquals(isInterruptedProjectCall(error), false);
  });

  it("keeps an error that arrives after the caller aborted", async () => {
    const controller = new AbortController();
    const refusal = new Error("refused");
    const fn = createRemoteProjectFunction(() => {
      controller.abort(new Error("timeout"));
      return Promise.resolve({ ok: false, error: refusal });
    });
    const { signal } = controller;
    assert(await caught(() => callProjectFunction(fn, undefined, [], { signal })) === refusal);
  });

  it("cannot call a remote function directly", () => {
    assertThrows(() => createRemoteProjectFunction(lost)(), TypeError, "another process");
  });

  it("reports a missing answer as an interrupted call", async () => {
    const error = await caught(() =>
      callProjectFunction(createRemoteProjectFunction(lost), undefined, [])
    );
    assert(isInterruptedProjectCall(error));
    assertEquals((error as { status?: number }).status, 503);
  });

  it("reports the reason of an abort instead of the lost answer", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const remote = createRemoteProjectFunction((_args, { signal }) =>
      new Promise((_, reject) =>
        signal?.addEventListener("abort", () => reject(new Error("closed")))
      )
    );
    const call = caught(() =>
      callProjectFunction(remote, undefined, [], { signal: controller.signal })
    );
    controller.abort(reason);
    assert(await call === reason);
  });

  it("keeps a wrapped remote function remote and reports an error of the wrapper as such", async () => {
    const remote = createRemoteProjectFunction<(value: number) => number>(([value]) =>
      Promise.resolve({ ok: true, value })
    );
    const added = wrapProjectFunction(remote, {
      args: (value): [number] => [value + 1],
      result: (value) => value * 10,
    });
    assertEquals(await callProjectFunction(added, undefined, [1]), 20);

    const refused = wrapProjectFunction(remote, {
      result: () => {
        throw new TypeError("refused");
      },
    });
    const error = await caught(() => callProjectFunction(refused, undefined, [1]));
    assert(error instanceof TypeError);
    assertEquals(isInterruptedProjectCall(error), false);
  });
});

describe("retry decisions of project functions", () => {
  const failure = new Error("ordinary failure");

  it("waits for a remote retryIf", async () => {
    const retryIf = createRemoteProjectFunction<(error: Error) => boolean>(([error]) =>
      Promise.resolve({ ok: true, value: error === failure })
    );
    assertEquals(await mayRetryWorkflowError(failure, { retryIf }), true);
    assertEquals(isRetryableWorkflowError(failure, { retryIf }), false);
  });

  it("does not retry when retryIf gives no answer", async () => {
    const retryIf = createRemoteProjectFunction<(error: Error) => boolean>(lost);
    assertEquals(await mayRetryWorkflowError(failure, { retryIf }), false);
  });

  it("never repeats an interrupted call, whatever retryIf says", async () => {
    const error = await caught(() =>
      callProjectFunction(createRemoteProjectFunction(lost), undefined, [])
    ) as Error;
    assertEquals(await mayRetryWorkflowError(error, { retryIf: () => true }), false);
    assertEquals(await mayRetryWorkflowError(error, undefined), false);
  });
});

describe("schemas that validate somewhere else", () => {
  it("are described by their documents", async () => {
    const schema = createRemoteProjectSchema({
      document: DOCUMENT,
      inputDocument: DOCUMENT,
      optional: false,
      safeParse: lost,
    });
    assertEquals(await schemaIdentitySha256(schema), await schemaIdentitySha256(DOCUMENT));
    assertEquals(publishedApprovalResponseSchema(schema), DOCUMENT);
    assert(captureRunSchemaValidation(schema)(null) === schema);

    const optional = createRemoteProjectSchema({
      document: DOCUMENT,
      inputDocument: DOCUMENT,
      optional: true,
      safeParse: lost,
    });
    assertEquals(publishedApprovalResponseSchema(optional), undefined);

    const undescribed = createRemoteProjectSchema({ optional: false, safeParse: lost });
    assertEquals(await schemaIdentitySha256(undescribed), null);
  });
});

describe("a run whose project code answers from somewhere else", () => {
  let backend: MemoryBackend;
  let client: WorkflowClient;

  beforeEach(() => {
    backend = new MemoryBackend();
    client = createWorkflowClient({ backend });
  });
  afterEach(() => client.destroy());

  const tool = (execute: () => Promise<ProjectFunctionReply>) => ({
    id: "remote-tool",
    type: "function" as const,
    description: "Remote tool",
    inputSchema: createRemoteProjectSchema({
      document: DOCUMENT,
      optional: false,
      safeParse: lost,
    }),
    execute: createRemoteProjectFunction<() => Promise<unknown>>(execute),
  });
  const done = () => Promise.resolve({ ok: true as const, value: {} });

  async function run(definition: Omit<WorkflowDefinition, "id">): Promise<string> {
    client.register({ id: "remote", ...definition });
    const handle = await client.start("remote", {});
    await handle.settled();
    return handle.runId;
  }

  async function parkOnApproval(safeParse: () => Promise<ProjectFunctionReply>) {
    const runId = await run({
      steps: [
        waitForApproval("approve", {
          responseSchema: createRemoteProjectSchema({
            document: DOCUMENT,
            inputDocument: DOCUMENT,
            optional: false,
            safeParse,
          }),
        }),
      ],
    });
    const [approval] = await backend.getPendingApprovals(runId);
    assertExists(approval);
    const approve = () =>
      client.approve(runId, approval.id, "approver", undefined, { choice: "yes" });
    return { runId, approval, approve };
  }

  it("keeps an approval open when no answer about the decision arrives", async () => {
    let available = false;
    const { runId, approve } = await parkOnApproval(() =>
      available
        ? Promise.resolve({ ok: true, value: { success: true, data: { choice: "yes" } } })
        : lost()
    );

    const error = await caught(approve);
    assert(isInterruptedProjectCall(error));
    assertEquals(approvalDataMismatchReason(error), undefined);
    assertEquals((await backend.getRun(runId))?.status, "waiting");
    assertEquals((await backend.getPendingApprovals(runId)).length, 1);

    available = true;
    await approve();
    assertEquals((await backend.getRun(runId))?.status, "completed");
  });

  it("still refuses a decision when the project's own check throws", async () => {
    const { approve } = await parkOnApproval(() =>
      Promise.resolve({ ok: false, error: new Error("check failed") })
    );
    assert(approvalDataMismatchReason(await caught(approve)) !== undefined);
  });

  it("refuses a decision when the approval is resolved while its data is checked", async () => {
    const answer = Promise.withResolvers<ProjectFunctionReply>();
    const asked = Promise.withResolvers<void>();
    const { runId, approval, approve } = await parkOnApproval(() => {
      asked.resolve();
      return answer.promise;
    });
    const approving = caught(approve);
    await asked.promise;
    await client.reject(runId, approval.id, "other");
    answer.resolve({ ok: true, value: { success: true, data: { choice: "yes" } } });
    const error = await approving;
    assert(error instanceof Error && error.message.includes("already processed"));
  });

  it("does not repeat an interrupted step, also not through an enclosing node", async () => {
    let calls = 0;
    const retry = { maxAttempts: 3, initialDelay: 0, retryIf: () => true };
    const runId = await run({
      steps: [
        parallel("group", [
          dependsOn(step("ordinary", {
            tool: tool(() => Promise.resolve({ ok: false, error: new Error("ordinary failure") })),
          })),
          dependsOn(step("interrupted", {
            tool: tool(() => {
              calls++;
              return lost();
            }),
            retry,
          })),
        ], { retry }),
      ],
    });
    assertEquals(calls, 1);
    const failed = await backend.getRun(runId);
    assertEquals(failed?.status, "failed");
    assert(failed?.error?.message.includes('Node "group" failed'));
  });

  it("fails a run with an interrupted step instead of parking it on a wait beside it", async () => {
    const runId = await run({
      steps: [
        dependsOn(waitForApproval("approve")),
        dependsOn(step("interrupted", { tool: tool(lost) })),
      ],
    });
    const failed = await backend.getRun(runId);
    assertEquals(failed?.status, "failed");
    assert(failed?.error?.message.includes('Node "interrupted" failed'));
  });

  it("does not complete a run that is cancelled while its output is selected", async () => {
    const asked = Promise.withResolvers<void>();
    client.register({
      id: "remote",
      steps: [step("work", { tool: tool(done) })],
      output: createRemoteProjectFunction((_args, { signal }) => {
        asked.resolve();
        return new Promise((_, reject) =>
          signal?.addEventListener("abort", () => reject(new Error("closed")))
        );
      }),
    });
    const handle = await client.start("remote", {});
    await asked.promise;
    await client.cancel(handle.runId);
    await handle.settled();
    assertEquals((await backend.getRun(handle.runId))?.status, "cancelled");
  });

  it("ends a call that does not answer within the workflow timeout", async () => {
    const stalled = createRemoteProjectFunction<() => never>(untilAborted);
    const work = [step("work", { tool: tool(done) })];
    const outputSchema = createRemoteProjectSchema({ optional: false, safeParse: untilAborted });
    const definitions: Array<Omit<WorkflowDefinition, "id">> = [
      { steps: stalled },
      { steps: work, output: stalled },
      { steps: work, outputSchema },
    ];
    for (const definition of definitions) {
      const failed = await backend.getRun(await run({ ...definition, timeout: 50 }));
      assertEquals(failed?.status, "failed");
      assert(failed?.error?.message.includes("Workflow timed out"), failed?.error?.message);
    }
  });

  it("ends a stalled step builder when a run resumes, by timeout or cancellation", async () => {
    let stalled = Promise.withResolvers<void>();
    let isStalled = false;
    const steps = createRemoteProjectFunction<() => WorkflowNode[]>((args, options) => {
      if (!isStalled) return Promise.resolve({ ok: true, value: [waitForApproval("gate")] });
      stalled.resolve();
      return untilAborted(args, options);
    });
    const park = async (timeout?: number) => {
      isStalled = false;
      const runId = await run({ steps, timeout });
      const [approval] = await backend.getPendingApprovals(runId);
      assertExists(approval);
      isStalled = true;
      stalled = Promise.withResolvers<void>();
      return { runId, approve: () => client.approve(runId, approval.id, "approver") };
    };

    const timed = await park(50);
    assert(String(await caught(timed.approve)).includes("Workflow timed out"));

    const cancelled = await park();
    const approving = caught(cancelled.approve);
    await stalled.promise;
    await client.cancel(cancelled.runId);
    assert(String(await approving).includes("was cancelled"));
    assertEquals((await backend.getRun(cancelled.runId))?.status, "cancelled");
  });

  it("refuses an asynchronous step builder of this process as before", async () => {
    const steps = (() => Promise.resolve([step("work", { tool: tool(done) })])) as unknown as () =>
      WorkflowNode[];
    const runId = await run({ steps });
    const failed = await backend.getRun(runId);
    assertEquals(failed?.status, "failed");
    assert(failed?.error?.message.includes("must resolve to an array"));
  });

  it("rejects a start when no answer about the input arrives", async () => {
    client.register({
      id: "remote",
      inputSchema: createRemoteProjectSchema({
        document: DOCUMENT,
        optional: false,
        safeParse: lost,
      }),
      steps: [step("work", { tool: tool(done) })],
    });
    const error = await assertRejects(() => client.start("remote", {}));
    assert(isInterruptedProjectCall(error));
  });
});
