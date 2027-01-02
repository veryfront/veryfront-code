import "#veryfront/schemas/_test-setup.ts";
import { FakeTime } from "#std/testing/time";
import { assert, assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { MemoryBackend } from "../backends/memory.ts";
import { createWorkflowClient, type WorkflowClient } from "../api/workflow-client.ts";
import { childRunWaitBoundary } from "../child-run-wait-boundary.ts";
import type {
  BranchNodeConfig,
  LoopExecutionContext,
  LoopNodeConfig,
  MapNodeConfig,
  ParallelNodeConfig,
  RetryConfig,
  StepNodeConfig,
  SubWorkflowNodeConfig,
  WaitNodeConfig,
  WorkflowContext,
  WorkflowDefinition,
  WorkflowNodeConfig,
  WorkflowRun,
} from "../types.ts";
import {
  dynamicStepsWorkflow,
  everyCallbackWorkflow,
  FIXTURE_CHILD_RUN_IDS,
  FIXTURE_EVENT_NAME,
} from "./every-callback-workflow.test-helpers.ts";
import { messageDefinition } from "../isolation/message-definition.test-helpers.ts";
import { remoteDefinition } from "./remote-definition.test-helpers.ts";

/** What a run calls in the project's code: a function, a schema, a tool or an agent. */
type ProjectCode =
  // deno-lint-ignore no-explicit-any -- matches a function with any signature
  | ((...args: any[]) => unknown)
  | { safeParse: unknown }
  | { execute: unknown }
  | { generate: unknown };

/** The fields of `T` that can hold project code. A field typed `unknown` can hold a function. */
type ProjectCodeField<T> = {
  [K in keyof T]-?: unknown extends T[K] ? K
    : [Extract<T[K], ProjectCode>] extends [never] ? never
    : K;
}[keyof T];

type FieldCoverage<T> = Record<ProjectCodeField<T>, readonly string[]>;

/**
 * The calls the fixtures record for each field that can hold project code.
 *
 * The type check fails when such a field is added to a definition or node type and is missing
 * here. Extend the fixture together with this table.
 */
const FIXTURE_COVERAGE = {
  definition: {
    inputSchema: ["inputSchema", "each.inputSchema", "inner.inputSchema"],
    outputSchema: ["outputSchema", "each.outputSchema", "inner.outputSchema"],
    output: ["output", "each.output", "inner.output"],
    steps: ["steps", "each.steps", "inner.steps"],
    onComplete: ["onComplete"],
    onError: ["onError"],
  } satisfies FieldCoverage<WorkflowDefinition>,
  retry: { retryIf: ["flaky.retryIf", "together.retryIf"] } satisfies FieldCoverage<RetryConfig>,
  nodes: {
    step: {
      skip: ["flaky.skip", "skipped.skip"],
      input: ["flaky.input"],
      tool: ["flaky.tool", "each.tool", "inner.tool", "finish.tool"],
      agent: ["ask.agent"],
      outputSchema: ["ask.outputSchema"],
    } satisfies FieldCoverage<StepNodeConfig>,
    parallel: { skip: ["together.skip"] } satisfies FieldCoverage<ParallelNodeConfig>,
    branch: {
      skip: ["choose.skip"],
      condition: ["choose.condition"],
    } satisfies FieldCoverage<BranchNodeConfig>,
    map: {
      skip: ["each.skip"],
      items: ["each.items"],
    } satisfies FieldCoverage<MapNodeConfig>,
    subWorkflow: {
      skip: ["nested.skip"],
      input: ["nested.input"],
      output: ["nested.output"],
    } satisfies FieldCoverage<SubWorkflowNodeConfig>,
    loop: {
      skip: ["repeat.skip"],
      while: ["repeat.while", "exhaust.while"],
      steps: ["repeat.steps"],
      onMaxIterations: ["exhaust.onMaxIterations"],
      onComplete: ["repeat.onComplete"],
    } satisfies FieldCoverage<LoopNodeConfig>,
    wait: {
      skip: ["approve.skip", "event.skip", "children.skip"],
      payload: ["approve.payload"],
      runIds: ["children.runIds"],
      responseSchema: ["approve.responseSchema"],
    } satisfies FieldCoverage<WaitNodeConfig>,
  } satisfies Record<WorkflowNodeConfig["type"], unknown>,
};

const NESTED_CALLS = ["inputSchema", "steps", "tool", "output", "outputSchema"];

/** Every call before the approval, in order. */
const CALLS_UNTIL_APPROVAL = [
  "inputSchema",
  "flaky.skip",
  "flaky.input",
  "flaky.tool",
  "flaky.retryIf",
  "flaky.input",
  "flaky.tool",
  "skipped.skip",
  "ask.agent",
  "ask.outputSchema",
  "together.skip",
  "together.tool",
  "together.retryIf",
  "together.tool",
  "choose.skip",
  "choose.condition",
  "choose.then.tool",
  "each.skip",
  "each.items",
  ...NESTED_CALLS.map((name) => `each.${name}`),
  ...NESTED_CALLS.map((name) => `each.${name}`),
  "nested.skip",
  "nested.input",
  ...NESTED_CALLS.map((name) => `inner.${name}`),
  "nested.output",
  "repeat.skip",
  "repeat.while",
  "repeat.steps",
  "repeat.tool",
  "repeat.while",
  "repeat.onComplete",
  "exhaust.while",
  "exhaust.tool",
  "exhaust.onMaxIterations",
  "approve.skip",
  "approve.payload",
];
const CALLS_UNTIL_EVENT = ["approve.responseSchema", "event.skip"];
const CALLS_UNTIL_CHILD_RUNS = ["children.skip", "children.runIds"];
const CALLS_UNTIL_COMPLETION = ["finish.tool", "output", "outputSchema", "onComplete"];

interface ProjectCall {
  name: string;
  args: readonly unknown[];
}

function coveredCalls(value: unknown): string[] {
  if (Array.isArray(value)) {
    assert(value.length > 0, "a field needs at least one call that covers it");
    return value;
  }
  return Object.values(value as Record<string, unknown>).flatMap(coveredCalls);
}

/** The contract is the same wherever the project's functions run. */
const PLACES: ReadonlyArray<
  [
    name: string,
    place: (definition: WorkflowDefinition) => WorkflowDefinition | Promise<WorkflowDefinition>,
  ]
> = [
  ["in this process", (definition) => definition],
  ["in another process", remoteDefinition],
  ["described and called with messages", messageDefinition],
];

for (const [placeName, place] of PLACES) {
  describe(`project functions of a workflow ${placeName}`, () => {
    let backend: MemoryBackend;
    let clients: WorkflowClient[];
    let calls: ProjectCall[];

    beforeEach(() => {
      backend = new MemoryBackend();
      clients = [];
      calls = [];
    });

    afterEach(async () => {
      await Promise.all(clients.map((client) => client.destroy()));
    });

    /** A client as another server instance would build it: new definitions, same stored runs. */
    async function nextClient(): Promise<WorkflowClient> {
      // The parked run must continue from the store alone, not from the previous client's timers.
      clients.at(-1)?.getEventWaitManager().stop();
      const client = createWorkflowClient({ backend });
      const record = (name: string, args: readonly unknown[]) =>
        void calls.push({ name, args: args.map(snapshot) });
      client.register(await place(everyCallbackWorkflow(record)));
      client.register(await place(dynamicStepsWorkflow(record)));
      clients.push(client);
      return client;
    }

    /** Copy an argument at the time of the call; errors keep their type. */
    function snapshot(value: unknown): unknown {
      return value instanceof Error ? value : structuredClone(value);
    }

    /** The names of the calls since the last time this was read. */
    let reported = 0;
    beforeEach(() => {
      reported = 0;
    });
    function newCalls(): string[] {
      const names = calls.slice(reported).map(({ name }) => name);
      reported = calls.length;
      return names;
    }

    function argsOf(name: string, occurrence = 0): readonly unknown[] {
      const call = calls.filter((candidate) => candidate.name === name)[occurrence];
      assertExists(call, `${name} was not called ${occurrence + 1} time(s)`);
      return call.args;
    }

    async function storedRun(runId: string): Promise<WorkflowRun> {
      const run = await backend.getRun(runId);
      assertExists(run);
      return run;
    }

    async function assertParkedOn(runId: string, nodeId: string): Promise<WorkflowRun> {
      const run = await storedRun(runId);
      assertEquals([run.status, run.currentNodes], ["waiting", [nodeId]]);
      return run;
    }

    async function runUntilApproval(): Promise<string> {
      const handle = await (await nextClient()).start("every-callback", { items: ["a", "b"] });
      await handle.settled();
      await assertParkedOn(handle.runId, "approve");
      return handle.runId;
    }

    async function answerApproval(runId: string, data: unknown): Promise<void> {
      const client = await nextClient();
      const [approval] = await client.getPendingApprovals(runId);
      assertExists(approval);
      await client.approve(runId, approval.id, "approver", undefined, data);
    }

    /** Let another client find the delay after it has passed. */
    async function endDelay(runId: string): Promise<void> {
      const client = await nextClient();
      const time = new FakeTime(Date.now() + 2 * 60 * 60 * 1000);
      try {
        await client.getEventWaitManager().checkExpiredEventWaits(runId);
      } finally {
        time.restore();
      }
    }

    it("calls each one in order and resumes every kind of wait from another client", async () => {
      const runId = await runUntilApproval();
      assertEquals(newCalls(), CALLS_UNTIL_APPROVAL);

      await answerApproval(runId, { choice: "yes" });
      assertEquals(newCalls(), CALLS_UNTIL_EVENT);
      await assertParkedOn(runId, "event");

      assertEquals(
        await (await nextClient()).publishEvent(runId, FIXTURE_EVENT_NAME, { ok: true }),
        "delivered",
      );
      assertEquals(newCalls(), [], "a delay calls no project function");
      await assertParkedOn(runId, "pause");

      await endDelay(runId);
      assertEquals(newCalls(), CALLS_UNTIL_CHILD_RUNS);
      const boundary = childRunWaitBoundary(await assertParkedOn(runId, "children"));
      assertEquals(boundary.map(({ runIds }) => runIds), [FIXTURE_CHILD_RUN_IDS]);

      assertEquals(
        await (await nextClient()).resumeChildRuns(runId, boundary),
        true,
      );
      assertEquals(newCalls(), CALLS_UNTIL_COMPLETION);
      const completed = await storedRun(runId);
      assertEquals(completed.status, "completed");
      const output = { total: 2, answer: "yes" };
      assertEquals(completed.output, output);

      assertEquals(argsOf("approve.responseSchema"), [{ choice: "yes" }]);
      const [childRunsContext] = argsOf("children.runIds") as [WorkflowContext];
      assertEquals(
        (childRunsContext.approve as { data: unknown }).data,
        { choice: "yes" },
        "a resumed run passes what earlier waits received",
      );
      assertEquals(argsOf("outputSchema"), [output]);
      const [result, finalContext] = argsOf("onComplete") as [unknown, WorkflowContext];
      assertEquals([result, finalContext.finish], [output, { total: 2 }]);
    });

    it("covers every field that can hold project code", async () => {
      const runId = await runUntilApproval();
      await answerApproval(runId, { choice: "yes" });
      await (await nextClient()).publishEvent(runId, FIXTURE_EVENT_NAME);
      await endDelay(runId);
      const parked = await assertParkedOn(runId, "children");
      await (await nextClient()).resumeChildRuns(runId, childRunWaitBoundary(parked));
      await runDynamicSteps();

      const called = new Set(calls.map(({ name }) => name));
      assertEquals(coveredCalls(FIXTURE_COVERAGE).filter((name) => !called.has(name)), []);
    });

    it("passes the current context and the documented arguments", async () => {
      const runId = await runUntilApproval();
      const input = { items: ["a", "b"], label: "defaulted" };

      assertEquals(argsOf("inputSchema"), [input], "a custom check sees the parsed input");
      const step = { agentId: "workflow", abortable: true };
      assertEquals(argsOf("flaky.tool"), [{ label: "defaulted" }, step]);
      const [retryError] = argsOf("flaky.retryIf");
      assert(retryError instanceof Error);
      assertEquals(retryError.message, "first attempt fails");
      const [groupError] = argsOf("together.retryIf");
      assert(groupError instanceof Error);
      assert(groupError.message.includes("first group attempt fails"));
      const [question, agentContext, agentCall] = argsOf("ask.agent");
      assertEquals([question, agentCall], ["question", { abortable: true }]);
      assertEquals((agentContext as WorkflowContext).input, input);
      assertEquals((agentContext as WorkflowContext).flaky, { label: "defaulted" });
      assertEquals(argsOf("each.inputSchema", 1), [{ value: "b" }]);
      const [mappedInput, mappedContext] = argsOf("each.steps", 1);
      assertEquals(mappedInput, { value: "b" });
      assertEquals((mappedContext as WorkflowContext).input, input, "steps see the parent context");
      for (const name of ["each.items", "nested.input"]) {
        const [context] = argsOf(name) as [WorkflowContext];
        assertEquals([context.input, context.flaky], [input, { label: "defaulted" }], name);
      }
      assertEquals(
        argsOf("each.output", 1),
        [{ input: { value: "b" }, "each-work": { value: "b!" } }],
        "a mapped workflow selects its output by the step names it declares",
      );
      assertEquals(argsOf("inner.output"), [{
        input: { value: "nested" },
        "inner-work": { value: "nested!" },
      }]);
      assertEquals(argsOf("nested.output"), [{ value: "nested!" }]);

      const firstIteration: LoopExecutionContext = {
        iteration: 0,
        totalIterations: 0,
        previousResults: [],
        isFirstIteration: true,
        isLastAllowedIteration: false,
      };
      assertEquals(argsOf("repeat.while")[1], firstIteration);
      assertEquals(argsOf("repeat.steps")[1], firstIteration);
      const completedLoop = argsOf("repeat.onComplete")[1] as LoopExecutionContext;
      assertEquals([completedLoop.iteration, completedLoop.previousResults.length], [1, 1]);
      const exhaustedLoop = argsOf("exhaust.onMaxIterations")[1] as LoopExecutionContext;
      assertEquals([exhaustedLoop.iteration, exhaustedLoop.isLastAllowedIteration], [1, true]);

      const approval = (await backend.getPendingApprovals(runId))[0];
      assertEquals(approval?.payload, { label: "defaulted" });
    });

    it("keeps what a function writes to the context for later functions and the stored run", async () => {
      const runId = await runUntilApproval();

      const [secondInputContext] = argsOf("flaky.input", 1) as [WorkflowContext];
      assertEquals(secondInputContext.writtenByInput, "input", "a retry sees the first write");
      const [conditionContext] = argsOf("choose.condition") as [WorkflowContext];
      assertEquals(conditionContext.writtenBySkip, "skip");
      const [loopStepsContext] = argsOf("repeat.steps") as [WorkflowContext];
      assertEquals(loopStepsContext.writtenByWhile, 0, "steps see what the condition wrote");

      const { context } = await storedRun(runId);
      assertEquals(
        [context.writtenBySkip, context.writtenByInput, context.writtenByWhile],
        ["skip", "input", 1],
      );
      assertEquals([context.repeatCompleted, context.exhausted], [1, 1]);
    });

    it("refuses an answer its schema rejects and keeps the approval open", async () => {
      const runId = await runUntilApproval();
      newCalls();

      let refusal: unknown;
      try {
        await answerApproval(runId, { choice: "n" });
      } catch (error) {
        refusal = error;
      }

      assert(refusal instanceof Error);
      assertEquals((refusal as Error & { slug?: string }).slug, "invalid-argument");
      assertEquals(newCalls(), ["approve.responseSchema"]);
      await assertParkedOn(runId, "approve");
      assertEquals((await backend.getPendingApprovals(runId)).length, 1);
    });

    async function runDynamicSteps(): Promise<string> {
      const handle = await (await nextClient()).start("dynamic-steps", { names: ["x", "y"] });
      await handle.settled();
      await assertParkedOn(handle.runId, "gate");
      await answerApproval(handle.runId, undefined);
      return handle.runId;
    }

    it("builds a dynamic step list again for each execution and reports a failed run", async () => {
      const runId = await runDynamicSteps();

      // A resume builds the list twice: once to check the resume, once to execute.
      assertEquals(newCalls(), [
        "steps",
        "x.tool",
        "y.tool",
        "steps",
        "steps",
        "last.tool",
        "onError",
      ]);
      const [input, startContext, provided] = argsOf("steps");
      assertEquals(input, { names: ["x", "y"] });
      assertEquals(provided, ["blob", "blobStorage", "context", "input"]);
      assertEquals(startContext, { input: { names: ["x", "y"] } });
      const [, resumeContext] = argsOf("steps", 2) as [unknown, WorkflowContext];
      assertEquals([resumeContext.x, resumeContext.y], [{ name: "x" }, { name: "y" }]);

      const [error, failedContext] = argsOf("onError") as [Error, WorkflowContext];
      assertEquals(error.message, 'Node "last" failed: last step fails');
      assertEquals(failedContext.x, { name: "x" });
      assertEquals((await storedRun(runId)).status, "failed");
    });
  });
}
