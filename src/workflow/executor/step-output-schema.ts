/**
 * Runs the agent of a workflow step that declares an `outputSchema`, and checks the reply.
 *
 * The step ends with a value its own schema accepted, or it fails. The failure names the step and
 * never repeats the reply, because a run stores it and shows it to everyone who can read the run.
 *
 * @module
 */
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
import { AGENT_ERROR, INVALID_ARGUMENT } from "#veryfront/errors";
import type { Schema } from "#veryfront/extensions/schema/index.ts";
import { remoteSchemaDocuments } from "#veryfront/schemas/schema-identity.ts";
import { callProjectFunction } from "./project-callback.ts";

export interface StepSchemaRequest {
  nodeId: string;
  agentId: string;
  outputSchema: AgentOutputSchema;
  signal?: AbortSignal;
  /** Ask the agent, with the schema to send along. */
  generate: (outputSchema: AgentOutputSchema) => Promise<AgentResponse>;
}

const REJECTION_REASONS: Readonly<Record<OutputSchemaRejection, string>> = {
  "invalid-json": "the reply is not valid JSON",
  mismatch: "the reply failed validation",
};

/** The same kind of error an agent raises for its own schema, so a step's `retry` treats both alike. */
function replyError({ nodeId, agentId }: StepSchemaRequest, reason: string): Error {
  return AGENT_ERROR.create({
    detail:
      `The reply of agent "${agentId}" did not match the outputSchema of step "${nodeId}": ${reason}`,
  });
}

export async function generateWithStepSchema(
  step: StepSchemaRequest,
): Promise<{ response: AgentResponse; structured: { data: unknown; object: unknown } }> {
  const { nodeId, agentId, outputSchema, signal } = step;
  // The agent runtime can record a failed check instead of throwing it, as it does at its step
  // limit. A check that got no answer must still end the step as an interrupted call.
  const unanswered: { error: unknown }[] = [];

  const remoteSchema = (): AgentOutputSchema | undefined => {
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
        return answer.success
          ? { success: true, data: answer.data }
          : { success: false, message: "the value does not match" };
      } catch (error) {
        unanswered.push({ error });
        throw error;
      }
    });
  };

  const checked = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (unanswered[0]) throw unanswered[0].error;
      const rejection = outputSchemaRejectionOf(error);
      throw rejection ? replyError(step, REJECTION_REASONS[rejection]) : error;
    }
  };

  const requested = remoteSchema() ?? outputSchema;
  const response = await checked(() => step.generate(requested));
  if (unanswered[0]) throw unanswered[0].error;

  // Middleware can answer from a cache that was filled for another schema, and an agent object can
  // ignore the schema. Neither value was checked by this step's schema.
  const object = isResponseCheckedBy(response, requested)
    ? readStructuredAgentOutput(response)?.object
    : await checked(async () =>
      await resolveAgentOutputSchema(requested, agentId, runProjectAgentCode)
        ?.parseOutput(response.text)
    );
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
