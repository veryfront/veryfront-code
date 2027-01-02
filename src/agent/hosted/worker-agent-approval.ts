/**
 * Server side of the approval functions of tools that run in the project worker.
 *
 * @module agent/hosted/worker-agent-approval
 */

import { INVALID_ARGUMENT, isVeryfrontError } from "#veryfront/errors";
import { SERVICE_OVERLOADED } from "#veryfront/errors/error-registry/server.ts";
import { sanitizeBoundedDiagnosticText } from "#veryfront/errors/diagnostic-policy.ts";
import {
  markApprovalNotAsked,
  markInvalidToolCall,
  readToolApprovalCallContext,
  type ToolApprovalFunction,
  type ToolApprovalStatus,
} from "#veryfront/tool/approval.ts";
import type { ToolExecutionContext } from "#veryfront/tool/types.ts";
import { agentLogger } from "#veryfront/utils";
import { readSignal } from "#veryfront/utils/legacy-signal.ts";
import { createProjectApiServices } from "./worker-agent-project-services.ts";
import type { RunWorkerAgentWork } from "./worker-agent-stand-ins.ts";
import {
  getWorkerApprovalDecisionSchema,
  type WorkerAgentWorkInput,
} from "./worker-agent-work-protocol.ts";

type ApprovalWork = Extract<WorkerAgentWorkInput, { op: "decide-approval" }>;

/** The model reads the reason of a denial, which is shortened after this. */
function maskReason(answer: unknown): unknown {
  const { reason } = (answer ?? {}) as { reason?: unknown };
  return typeof reason === "string"
    ? { ...answer as object, reason: sanitizeBoundedDiagnosticText(reason) }
    : answer;
}

/**
 * An approval function that asks the project's own in the project worker. Whoever calls it checks
 * the answer, and refuses the call when this throws.
 */
export function createWorkerToolApproval(
  source: Pick<ApprovalWork, "exportName" | "inlineName">,
  run: RunWorkerAgentWork,
  isOffline: (context: ToolExecutionContext | undefined) => boolean,
): ToolApprovalFunction {
  return async (received) => {
    const { toolName, input, userId, agentId, environmentName } = received;
    const context = readToolApprovalCallContext(received);
    const signal = readSignal(received);
    const offline = isOffline(context);
    let output: unknown;
    try {
      output = await run({
        op: "decide-approval",
        ...source,
        request: {
          toolName,
          input: input as ApprovalWork["request"]["input"],
          userId,
          agentId,
          environmentName,
        },
      }, {
        signal,
        offline,
        hostServices: offline ? {} : createProjectApiServices(context),
      });
    } catch (error) {
      // The refusal does not say why. The message could repeat arguments of the call.
      if (!signal?.aborted) {
        agentLogger.warn("The approval function of a tool gave no answer, so the call is refused", {
          toolName,
          reason: isVeryfrontError(error) ? error.slug : "error",
        });
      }
      if (isVeryfrontError(error) && error.slug === SERVICE_OVERLOADED.slug) {
        throw markApprovalNotAsked(
          error,
          "the server is overloaded and could not ask its approval policy.",
        );
      }
      throw error;
    }
    const decision = getWorkerApprovalDecisionSchema().safeParse(output);
    if (!decision.success) throw INVALID_ARGUMENT.create({ detail: "Invalid approval answer" });
    if ("invalidInput" in decision.data) {
      const message = sanitizeBoundedDiagnosticText(decision.data.invalidInput);
      throw markInvalidToolCall(new Error(message));
    }
    return maskReason(decision.data.answer) as ToolApprovalStatus;
  };
}
