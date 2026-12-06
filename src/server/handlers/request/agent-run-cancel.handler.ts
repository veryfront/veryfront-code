import { CONTROL_PLANE_RUNS_PATH_PREFIX } from "#veryfront/channels/control-plane.ts";
import { readRunStopConfirmation } from "#veryfront/agent/runtime/run-stop-request.ts";
import type { HandlerMetadata, HandlerPriority } from "../types.ts";
import { PRIORITY_MEDIUM_API } from "#veryfront/utils/constants/index.ts";
import { RunControlHandler, type RunControlResponses } from "./run-control.handler.ts";

export class AgentRunCancelHandler extends RunControlHandler {
  metadata: HandlerMetadata = {
    name: "AgentRunCancelHandler",
    priority: PRIORITY_MEDIUM_API as HandlerPriority,
    patterns: [
      { pattern: CONTROL_PLANE_RUNS_PATH_PREFIX, prefix: true, method: "DELETE" },
    ],
  };
  protected readonly runPath = /^\/api\/control-plane\/runs\/([^/]+)$/;
  protected readonly failure = { boundary: "agent.run.cancel", operation: "cancel" };

  protected control(runId: string, rawBody: string, responses: RunControlResponses): Response {
    const stop = readRunStopConfirmation(rawBody)
      ? this.sessionManager.stopRegistry.requestStop(runId)
      : undefined;
    const accepted = this.sessionManager.cancelRun(runId);
    if (stop) {
      if (!accepted && !stop.accepted) return responses.build(null, 204);
      return responses.json(
        { accepted: accepted || stop.accepted, stopped: stop.stopped },
        stop.stopped ? 200 : 202,
      );
    }
    return accepted ? responses.json({ accepted: true }, 202) : responses.build(null, 204);
  }
}
