/**
 * Runs the agent of a workflow step that declares an `outputSchema`, and checks the reply.
 *
 * The step ends with a value its own schema accepted, or it fails. The failure names the step and
 * never repeats the reply, because a run stores it and shows it to everyone who can read the run.
 *
 * @module
 */
import { isPartialStructuredOutput } from "#veryfront/agent/ag-ui/encoder.ts";
import {
  createExternalOutputSchema,
  isResponseCheckedBy,
  type OutputSchemaRejection,
  outputSchemaRejectionOf,
  readStructuredAgentOutput,
  resolveAgentOutputSchema,
} from "#veryfront/agent/output-schema.ts";
import { runProjectAgentCode } from "#veryfront/agent/runtime/project-console.ts";
import type { AgentOutputSchema, AgentResponse } from "#veryfront/agent/types.ts";
import { AGENT_ERROR, INVALID_ARGUMENT, ORCHESTRATION_ERROR } from "#veryfront/errors";
import type { Schema } from "#veryfront/extensions/schema/index.ts";
import { UncompilableOutputSchemaValidationError } from "#veryfront/schemas/validation-errors.ts";
import { remoteSchemaDocuments } from "#veryfront/schemas/schema-identity.ts";
import { callProjectFunction, isInterruptedProjectCall } from "./project-callback.ts";

export interface StepSchema {
  nodeId: string;
  agentId: string;
  outputSchema: AgentOutputSchema;
  signal?: AbortSignal;
}

const REJECTION_REASONS: Readonly<Record<OutputSchemaRejection, string>> = {
  "invalid-json": "the reply is not valid JSON",
  mismatch: "the reply failed validation",
};

/** The same kind of error an agent raises for its own schema, so a step's `retry` treats both alike. */
function replyError({ nodeId, agentId }: StepSchema, reason: string): Error {
  return AGENT_ERROR.create({
    detail:
      `The reply of agent "${agentId}" did not match the outputSchema of step "${nodeId}": ${reason}`,
  });
}

/** Checks replies for one step. */
class StepReplyChecker {
  /** The schema to send along with the request. */
  readonly requested: AgentOutputSchema;
  // The agent runtime can record a failed check instead of throwing it, as it does at its step
  // limit. A check that got no answer must still end the step as an interrupted call.
  #unanswered?: { error: unknown };

  constructor(private readonly step: StepSchema) {
    this.requested = this.#remote() ?? step.outputSchema;
  }

  #remote(): AgentOutputSchema | undefined {
    const { nodeId, outputSchema, signal } = this.step;
    const remote = remoteSchemaDocuments(outputSchema);
    if (!remote) return undefined;
    if (!remote.document) {
      throw INVALID_ARGUMENT.create({
        detail: `The outputSchema of step "${nodeId}" has no JSON Schema form`,
      });
    }
    const schema = outputSchema as Schema<unknown>;
    return createExternalOutputSchema(remote.document, async (value) => {
      try {
        const answer = await callProjectFunction(schema.safeParse, schema, [value], { signal });
        if (answer.success) return { success: true, data: answer.data };
      } catch (error) {
        if (signal?.aborted || isInterruptedProjectCall(error)) {
          this.#unanswered = { error };
          throw error;
        }
        // The schema itself threw, which refuses the value as it does in this process.
      }
      return { success: false, message: "the value does not match" };
    }, schema);
  }

  /** Run `work`, and report a reply it refuses without repeating the reply. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    try {
      const result = await work();
      if (!this.#unanswered) return result;
    } catch (error) {
      if (error instanceof UncompilableOutputSchemaValidationError) {
        throw new UncompilableOutputSchemaValidationError(
          `Agent "${this.step.agentId}" outputSchema compilation failed for step "${this.step.nodeId}"`,
          { cause: error },
        );
      }
      const rejection = outputSchemaRejectionOf(error);
      if (!this.#unanswered) {
        throw rejection ? replyError(this.step, REJECTION_REASONS[rejection]) : error;
      }
    }
    throw this.#unanswered.error;
  }

  parse(text: string): Promise<unknown> {
    return this.run(async () =>
      await resolveAgentOutputSchema(this.requested, this.step.agentId, runProjectAgentCode)
        ?.parseOutput(text)
    );
  }
}

/** Ask the agent with the step's schema, and return its reply with the value the schema accepted. */
export async function generateWithStepSchema(
  step: StepSchema,
  generate: (outputSchema: AgentOutputSchema) => Promise<AgentResponse>,
): Promise<{ response: AgentResponse; structured: { data: unknown; object: unknown } }> {
  const checker = new StepReplyChecker(step);
  const response = await checker.run(() => generate(checker.requested));
  // Middleware can answer from a cache that was filled for another schema, and an agent object can
  // ignore the schema. Neither value was checked by this step's schema.
  const object = isResponseCheckedBy(response, checker.requested)
    ? readStructuredAgentOutput(response)?.object
    : await checker.parse(response.text);
  if (object === undefined) {
    throw replyError(
      step,
      response.metadata?.outputSchemaError === undefined
        ? "the schema returned no value"
        : "the agent reached its step limit before it gave a matching reply",
    );
  }
  return { response, structured: { data: object, object } };
}

/**
 * Refuse a stored excerpt or a missing value required by a step's own schema.
 *
 * The schema does not run again here. It is project code, and a transform can give another value
 * each time, so the step would silently get a value that differs from the one it accepted.
 */
export function assertStoredStepValue(
  nodeId: string,
  output: unknown,
  { required }: { required: boolean },
): void {
  const structured = readStructuredAgentOutput(output);
  if (!structured && !required) return;
  if (structured?.object !== undefined && !isPartialStructuredOutput(structured.object)) return;
  throw ORCHESTRATION_ERROR.create({
    detail:
      `The agent of step "${nodeId}" finished before this run resumed, but the value its outputSchema accepted was not stored in full. Start a new run`,
  });
}
