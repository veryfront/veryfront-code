import { CONTROL_PLANE_RUNS_PATH_PREFIX } from "#veryfront/channels/control-plane.ts";
import {
  RunNotActiveError,
  ToolResultConflictError,
  ToolResultNotWaitingError,
} from "#veryfront/internal-agents/session-manager.ts";
import { getResumeSignalSchema } from "#veryfront/internal-agents/schema.ts";
import type { HandlerMetadata, HandlerPriority } from "../types.ts";
import { PRIORITY_MEDIUM_API } from "#veryfront/utils/constants/index.ts";
import { RunControlHandler, type RunControlResponses } from "./run-control.handler.ts";

export class AgentRunResumeHandler extends RunControlHandler {
  metadata: HandlerMetadata = {
    name: "AgentRunResumeHandler",
    priority: PRIORITY_MEDIUM_API as HandlerPriority,
    patterns: [
      { pattern: CONTROL_PLANE_RUNS_PATH_PREFIX, prefix: true, method: "POST" },
    ],
  };
  protected readonly runPath = /^\/api\/control-plane\/runs\/([^/]+)\/resume$/;
  protected readonly failure = { boundary: "agent.run.resume", operation: "resume" };

  protected control(runId: string, rawBody: string, responses: RunControlResponses): Response {
    const signal = getResumeSignalSchema().parse(JSON.parse(rawBody));
    const outcome = this.sessionManager.submitToolResult(runId, {
      toolCallId: signal.toolCallId,
      result: signal.result,
      isError: signal.isError,
    });
    return responses.json(outcome, 200);
  }

  protected override rejection(error: unknown, responses: RunControlResponses) {
    if (error instanceof SyntaxError || (error instanceof Error && error.name === "ZodError")) {
      return responses.json({ error: "Invalid resume request" }, 400);
    }
    if (error instanceof ToolResultConflictError) {
      return responses.json({ error: "TOOL_RESULT_CONFLICT" }, 409);
    }
    if (error instanceof ToolResultNotWaitingError) {
      return responses.json({ error: "TOOL_RESULT_NOT_WAITING" }, 409);
    }
    if (error instanceof RunNotActiveError) return responses.json({ error: "RUN_NOT_ACTIVE" }, 410);
    return undefined;
  }
}
