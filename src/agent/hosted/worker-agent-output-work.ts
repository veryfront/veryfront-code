/**
 * Checks an answer with the output schema of an agent, in the project worker.
 *
 * @module agent/hosted/worker-agent-output-work
 */

import {
  checkOutputSchemaValue,
  resolveAgentOutputSchema,
} from "#veryfront/agent/output-schema.ts";
import { NOT_SUPPORTED } from "#veryfront/errors";
import { NotJsonError, toJson } from "./worker-agent-json.ts";

/** Whether a run can use the schema. One that cannot be used ends a run before it starts. */
export function isUsableOutputSchema(outputSchema: unknown): boolean {
  try {
    return resolveAgentOutputSchema(outputSchema, "") !== undefined;
  } catch {
    return false;
  }
}

/** The value the schema returns for `value`, including its defaults and transforms. */
export async function checkWorkerAgentOutput(outputSchema: unknown, value: unknown) {
  const answer = await checkOutputSchemaValue(outputSchema, value);
  if (!answer.success || answer.data === undefined) return answer;
  try {
    return { success: true, data: toJson(answer.data) };
  } catch (error) {
    if (!(error instanceof NotJsonError)) throw error;
    throw NOT_SUPPORTED.create({
      detail: "The outputSchema returned a value that has no JSON form",
    });
  }
}
