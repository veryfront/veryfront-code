/**
 * Server side of an agent's output schema that runs in the project worker.
 *
 * @module agent/hosted/worker-agent-output
 */

import { createExternalOutputSchema } from "#veryfront/agent/output-schema.ts";
import { INVALID_ARGUMENT } from "#veryfront/errors";
import { limitDiagnosticText } from "#veryfront/errors/diagnostic-policy.ts";
import type { JsonSchema } from "#veryfront/extensions/schema/index.ts";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import type { RunWorkerAgentWork } from "./worker-agent-stand-ins.ts";
import { getWorkerOutputCheckSchema } from "./worker-agent-work-protocol.ts";

/** An output schema whose document goes to the model and whose check runs in the project worker. */
export function createWorkerOutputSchema(
  document: JsonSchema,
  exportName: string,
  run: RunWorkerAgentWork,
): JsonSchema {
  return createExternalOutputSchema(document, async (value, signal) => {
    const output = snapshotBoundedJsonValue(
      await run({ op: "check-output", exportName, value }, { signal }),
    );
    const answer = output.success
      ? getWorkerOutputCheckSchema().safeParse(output.value)
      : undefined;
    if (!answer?.success) {
      throw INVALID_ARGUMENT.create({ detail: "Invalid result of the output schema" });
    }
    return answer.data.success
      ? { success: true, data: answer.data.data }
      : { success: false, message: limitDiagnosticText(answer.data.message) };
  });
}
