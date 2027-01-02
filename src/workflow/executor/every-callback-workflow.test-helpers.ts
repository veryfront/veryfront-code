/**
 * Two workflows that use every function, schema, tool and agent a workflow definition can hold.
 *
 * Each one reports its name before it does anything else, so a test can compare which functions
 * ran, in which order and with which arguments, whatever runs them.
 */
import type { Agent, AgentGenerateInput, AgentResponse } from "#veryfront/agent/types.ts";
import type { Schema } from "#veryfront/extensions/schema/index.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import type { Tool } from "#veryfront/tool";
import {
  branch,
  delay,
  loop,
  map,
  parallel,
  step,
  subWorkflow,
  waitForApproval,
  waitForEvent,
  waitForRuns,
} from "../dsl/index.ts";
import type { WorkflowContext, WorkflowDefinition } from "../types.ts";

/** One call of a project function: its name in the definition and the arguments it received. */
export type RecordProjectCall = (name: string, args: readonly unknown[]) => void;

/** Release event of the `event` wait in {@link everyCallbackWorkflow}. */
export const FIXTURE_EVENT_NAME = "fixture.released";
/** Child runs the `children` wait in {@link everyCallbackWorkflow} names. */
export const FIXTURE_CHILD_RUN_IDS = ["run_fixture_child_1", "run_fixture_child_2"];

const getInputSchema = defineSchema((v) =>
  v.object({ items: v.array(v.string()), label: v.string().default("defaulted") })
);
const getOutputSchema = defineSchema((v) => v.object({ total: v.number(), answer: v.string() }));
const getAnswerSchema = defineSchema((v) => v.object({ choice: v.string().min(2) }));
const getAskSchema = defineSchema((v) => v.object({ answer: v.string() }));
const getNestedInputSchema = defineSchema((v) => v.object({ value: v.string() }));
const getNestedOutputSchema = defineSchema((v) => v.object({ value: v.string() }));
const getAnySchema = defineSchema((v) => v.object({}).passthrough());

/** Add a custom check that reports each value the schema validates. */
function recordingSchema<T>(
  record: RecordProjectCall,
  name: string,
  schema: Schema<T>,
): Schema<T> {
  return schema.superRefine((value) => record(name, [value]));
}

function recordingTool(
  record: RecordProjectCall,
  name: string,
  execute: (input: Record<string, unknown>) => unknown,
): Tool {
  return {
    id: name,
    type: "function",
    description: `Fixture tool ${name}`,
    inputSchema: getAnySchema(),
    execute: (input, context) => {
      record(name, [input, {
        agentId: context?.agentId,
        abortable: context?.abortSignal instanceof AbortSignal,
      }]);
      return Promise.resolve(execute(input as Record<string, unknown>));
    },
  };
}

/** Only `generate` runs in a workflow step; the rest of the interface is never read. */
function recordingAgent(record: RecordProjectCall, name: string): Agent {
  const agent: Pick<Agent, "id" | "generate"> = {
    id: name,
    generate: ({ input, context, signal }: AgentGenerateInput): Promise<AgentResponse> => {
      record(name, [input, context, { abortable: signal instanceof AbortSignal }]);
      return Promise.resolve({
        text: JSON.stringify({ answer: String(input) }),
        messages: [],
        toolCalls: [],
        status: "completed",
      });
    },
  };
  return agent as Agent;
}

/** A nested workflow whose own functions run once for each parent that contains it. */
function nestedWorkflow(record: RecordProjectCall, name: string): WorkflowDefinition {
  return {
    id: `${name}-workflow`,
    inputSchema: recordingSchema(record, `${name}.inputSchema`, getNestedInputSchema()),
    outputSchema: recordingSchema(record, `${name}.outputSchema`, getNestedOutputSchema()),
    steps: ({ input, context }) => {
      record(`${name}.steps`, [input, context]);
      return [
        step(`${name}-work`, {
          tool: recordingTool(
            record,
            `${name}.tool`,
            (value) => ({ value: `${String(value.value)}!` }),
          ),
          input: () => input as Record<string, unknown>,
        }),
      ];
    },
    output: (context) => {
      record(`${name}.output`, [context]);
      return context[`${name}-work`];
    },
  };
}

/**
 * A workflow with a static step list. It waits for an approval, an event, a delay and two child
 * runs, in that order.
 */
export function everyCallbackWorkflow(record: RecordProjectCall): WorkflowDefinition {
  let attempts = 0;
  let groupAttempts = 0;
  const skip = (name: string) => (context: WorkflowContext): boolean => {
    record(`${name}.skip`, [context]);
    return false;
  };

  return {
    id: "every-callback",
    version: "1",
    inputSchema: recordingSchema(record, "inputSchema", getInputSchema()),
    outputSchema: recordingSchema(record, "outputSchema", getOutputSchema()),
    steps: [
      step("flaky", {
        skip: (context) => {
          record("flaky.skip", [context]);
          context.writtenBySkip = "skip";
          return false;
        },
        input: (context) => {
          record("flaky.input", [context]);
          context.writtenByInput = "input";
          return { label: (context.input as { label: string }).label };
        },
        tool: recordingTool(record, "flaky.tool", (input) => {
          if (++attempts === 1) throw new Error("first attempt fails");
          return { label: input.label };
        }),
        retry: {
          maxAttempts: 2,
          initialDelay: 0,
          retryIf: (error) => {
            record("flaky.retryIf", [error]);
            return error.message === "first attempt fails";
          },
        },
      }),
      step("skipped", {
        skip: (context) => {
          record("skipped.skip", [context]);
          return Promise.resolve(true);
        },
        tool: recordingTool(record, "skipped.tool", () => ({})),
      }),
      step("ask", {
        agent: recordingAgent(record, "ask.agent"),
        input: "question",
        outputSchema: recordingSchema(record, "ask.outputSchema", getAskSchema()),
        checkpoint: false,
      }),
      parallel("together", [
        step("together-only", {
          tool: recordingTool(record, "together.tool", () => {
            if (++groupAttempts === 1) throw new Error("first group attempt fails");
            return {};
          }),
        }),
      ], {
        skip: skip("together"),
        retry: {
          maxAttempts: 2,
          initialDelay: 0,
          retryIf: (error) => {
            record("together.retryIf", [error]);
            return error.message.includes("first group attempt fails");
          },
        },
      }),
      branch("choose", {
        skip: skip("choose"),
        condition: (context) => {
          record("choose.condition", [context]);
          return Promise.resolve(context.writtenBySkip === "skip");
        },
        // oxlint-disable-next-line unicorn/no-thenable -- `then` holds the nodes of a branch
        then: [step("chosen", { tool: recordingTool(record, "choose.then.tool", () => ({})) })],
        else: [step("other", { tool: recordingTool(record, "choose.else.tool", () => ({})) })],
      }),
      map("each", {
        skip: skip("each"),
        items: (context) => {
          record("each.items", [context]);
          return (context.input as { items: string[] }).items.map((value) => ({ value }));
        },
        processor: nestedWorkflow(record, "each"),
        concurrency: 1,
      }),
      subWorkflow("nested", {
        skip: skip("nested"),
        workflow: nestedWorkflow(record, "inner"),
        input: (context: WorkflowContext) => {
          record("nested.input", [context]);
          return { value: "nested" };
        },
        output: (result) => {
          record("nested.output", [result]);
          return { wrapped: result };
        },
      }),
      loop("repeat", {
        skip: skip("repeat"),
        maxIterations: 3,
        while: (context, iteration) => {
          record("repeat.while", [context, iteration]);
          context.writtenByWhile = iteration.iteration;
          return iteration.iteration < 1;
        },
        steps: (context, iteration) => {
          record("repeat.steps", [context, iteration]);
          return [step("again", { tool: recordingTool(record, "repeat.tool", () => ({})) })];
        },
        onComplete: (context, iteration) => {
          record("repeat.onComplete", [context, iteration]);
          return { repeatCompleted: iteration.iteration };
        },
      }),
      loop("exhaust", {
        maxIterations: 1,
        while: (context, iteration) => {
          record("exhaust.while", [context, iteration]);
          return true;
        },
        steps: [step("once", { tool: recordingTool(record, "exhaust.tool", () => ({})) })],
        onMaxIterations: (context, iteration) => {
          record("exhaust.onMaxIterations", [context, iteration]);
          return Promise.resolve({ exhausted: iteration.iteration });
        },
      }),
      waitForApproval("approve", {
        skip: skip("approve"),
        payload: (context: WorkflowContext) => {
          record("approve.payload", [context]);
          return { label: (context.input as { label: string }).label };
        },
        responseSchema: recordingSchema(record, "approve.responseSchema", getAnswerSchema()),
      }),
      waitForEvent("event", { eventName: FIXTURE_EVENT_NAME, skip: skip("event") }),
      delay("pause", "1h"),
      waitForRuns("children", {
        skip: skip("children"),
        runIds: (context) => {
          record("children.runIds", [context]);
          return FIXTURE_CHILD_RUN_IDS;
        },
      }),
      step("finish", { tool: recordingTool(record, "finish.tool", () => ({ total: 2 })) }),
    ],
    output: (context) => {
      record("output", [context]);
      return {
        total: (context.finish as { total: number }).total,
        answer: (context.approve as { data: { choice: string } }).data.choice,
      };
    },
    onComplete: (result, context) => {
      record("onComplete", [result, context]);
    },
    onError: (error, context) => {
      record("onError", [error, context]);
    },
  };
}

/**
 * A workflow whose step list is built from its input. It waits for an approval, then its last step
 * fails.
 */
export function dynamicStepsWorkflow(record: RecordProjectCall): WorkflowDefinition {
  return {
    id: "dynamic-steps",
    version: "1",
    steps: (builder) => {
      const { input, context } = builder;
      record("steps", [input, context, Object.keys(builder).sort()]);
      const { names } = input as { names: string[] };
      return [
        ...names.map((name) =>
          step(name, { tool: recordingTool(record, `${name}.tool`, () => ({ name })) })
        ),
        waitForApproval("gate"),
        step("last", {
          tool: recordingTool(record, "last.tool", () => {
            throw new Error("last step fails");
          }),
        }),
      ];
    },
    onComplete: (result, context) => {
      record("onComplete", [result, context]);
    },
    onError: (error, context) => {
      record("onError", [error, context]);
    },
  };
}
