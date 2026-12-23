import { instrumentConversationRunFetch } from "#veryfront/agent/conversation/durable.ts";
import type { StepExecutorConfig } from "#veryfront/workflow/executor/step-executor.ts";
import {
  acceptWorkflowInheritedRunAdmission,
  runWithWorkflowChildInference,
} from "#veryfront/agent/hosted/terminal-credential.ts";
import { runInheritedLocalAgent } from "./inherited-local-agent.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { readProjectExecutionParent } from "./project-run-parent.ts";
import { ORCHESTRATION_ERROR } from "#veryfront/errors";
import { serverLogger } from "#veryfront/utils";
import { telemetryErrorType } from "#veryfront/observability/telemetry-error.ts";
import { sanitizeBoundedDiagnosticText } from "#veryfront/errors/diagnostic-policy.ts";

const hostFetch = globalThis.fetch;
const stringify = JSON.stringify;
const STEP_EVENT_TIMEOUT_MS = 15000;

/**
 * The `stepId` a workflow node's STEP_STARTED and STEP_FINISHED carry on its run.
 * A top-level node keeps its own id; a nested or oversized one is hashed with its
 * path, so two nodes with one id in different composites stay distinct.
 */
export async function workflowStepEventId(
  executionPath: readonly string[],
  nodeId: string,
): Promise<string> {
  return executionPath.length > 0 || nodeId.startsWith("workflow-node:") || nodeId.length > 128
    ? `workflow-node:${await computeHash(stringify([executionPath, nodeId]))}`
    : nodeId;
}

/** How a workflow step ended, as its STEP_FINISHED reports it. */
export type WorkflowStepOutcome =
  | { status: "completed" }
  | { status: "failed" | "cancelled"; errorMessage?: string };

/**
 * The STEP_FINISHED event for a workflow step; a failed step carries its error,
 * redacted and bounded on the same terms as a child run's terminal error.
 */
export function workflowStepFinishedEvent(
  step: { stepId: string; stepName: string },
  outcome: WorkflowStepOutcome,
): Record<string, unknown> {
  return {
    type: "STEP_FINISHED",
    stepId: step.stepId,
    stepName: step.stepName,
    status: outcome.status,
    ...(outcome.status !== "completed" && outcome.errorMessage
      ? { errorMessage: sanitizeBoundedDiagnosticText(outcome.errorMessage) }
      : {}),
  };
}
/** Trusted ingress owns these credentials; neither workflow context nor the local agent receives them. */
export function createWorkflowAgentNodeRunner(binding: {
  runId: string;
  projectId: string;
  apiUrl: string;
  eventToken?: string;
  authToken: string;
  fetch?: typeof globalThis.fetch;
}): NonNullable<StepExecutorConfig["runAgentNode"]> {
  const send = instrumentConversationRunFetch(binding.fetch ?? hostFetch);
  return async (invocation) => {
    const { canonicalRunId: parentId, attemptId } = readProjectExecutionParent(
      binding.eventToken ?? "",
      binding.runId,
      binding.projectId,
    );
    if (invocation.runId !== binding.runId || !invocation.nodeId || !binding.authToken) {
      throw ORCHESTRATION_ERROR.create({ detail: "Workflow child invocation binding mismatch" });
    }
    const nodeId = await workflowStepEventId(invocation.executionPath ?? [], invocation.nodeId);
    const step = { stepId: nodeId, stepName: invocation.nodeId };
    const key = await computeHash(`${parentId}:${nodeId}`);
    const startKey = await computeHash(`${parentId}:${attemptId}:${nodeId}`);
    const signal = invocation.signal
      ? AbortSignal.any([invocation.signal, AbortSignal.timeout(STEP_EVENT_TIMEOUT_MS)])
      : AbortSignal.timeout(STEP_EVENT_TIMEOUT_MS);
    const started = await send(`${binding.apiUrl}/runs/${parentId}/events`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${binding.eventToken}`,
        "Content-Type": "application/json",
        "Idempotency-Key": `workflow-node-start:${startKey}`,
      },
      body: stringify({ events: [{ type: "STEP_STARTED", ...step }] }),
      signal,
    });
    if (!started.ok) {
      throw ORCHESTRATION_ERROR.create({
        detail: `Workflow node start failed (${started.status})`,
      });
    }
    await started.body?.cancel();
    // The start is on the run from here, so every way out of the node records its end.
    // The end is evidence only: losing it must not change how the step itself settled.
    const finish = async (outcome: WorkflowStepOutcome) => {
      try {
        const finished = await send(`${binding.apiUrl}/runs/${parentId}/events`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${binding.eventToken}`,
            "Content-Type": "application/json",
            "Idempotency-Key": `workflow-node-finish:${startKey}`,
          },
          body: stringify({ events: [workflowStepFinishedEvent(step, outcome)] }),
          // Not the invocation's signal: a cancelled node still records that it ended.
          signal: AbortSignal.timeout(STEP_EVENT_TIMEOUT_MS),
        });
        await finished.body?.cancel();
        if (!finished.ok) {
          serverLogger.warn("[workflow-agent-child] Workflow node finish was not recorded", {
            runId: binding.runId,
            status: finished.status,
          });
        }
      } catch (error) {
        serverLogger.warn("[workflow-agent-child] Workflow node finish was not recorded", {
          runId: binding.runId,
          error: telemetryErrorType(error),
        });
      }
    };
    let result: Awaited<ReturnType<typeof runInheritedLocalAgent>>;
    try {
      const prompt = typeof invocation.input === "string"
        ? invocation.input
        : stringify(invocation.input);
      const admitted = await send(`${binding.apiUrl}/runs`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${binding.authToken}`,
          "Content-Type": "application/json",
          "Idempotency-Key": `workflow-child:${key}`,
          "X-Veryfront-Run-Execution-Mode": "inherited",
          Accept: "application/vnd.veryfront.inherited-run+json",
          "X-Veryfront-Run-Event-Token": binding.eventToken!,
        },
        body: stringify({
          project_id: binding.projectId,
          target: { type: "agent", id: invocation.agentId },
          parent_run_id: parentId,
          node_id: nodeId,
          input: { text: prompt },
        }),
        signal,
      });
      const child = await acceptWorkflowInheritedRunAdmission(admitted, {
        inheritedToken: binding.authToken,
        parentRunId: parentId,
        agentId: invocation.agentId,
        projectId: binding.projectId,
        apiUrl: binding.apiUrl,
        fetch: send,
      });
      result = await runInheritedLocalAgent(
        child,
        {
          projectId: binding.projectId,
          apiUrl: binding.apiUrl,
          fetch: send,
          restoreAgentResponse: true,
        },
        (signal) => runWithWorkflowChildInference(child, signal, invocation.execute),
        invocation.signal,
      );
    } catch (error) {
      await finish({
        status: invocation.signal?.aborted ? "cancelled" : "failed",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    await finish(
      result.success ? { status: "completed" } : {
        status: invocation.signal?.aborted ? "cancelled" : "failed",
        errorMessage: result.error,
      },
    );
    return result;
  };
}
