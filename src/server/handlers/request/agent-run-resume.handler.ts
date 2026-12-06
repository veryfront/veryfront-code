import { CONTROL_PLANE_RUNS_PATH_PREFIX } from "#veryfront/channels/control-plane.ts";
import {
  ControlPlaneRequestError,
  verifyControlPlaneRequest,
} from "#veryfront/internal-agents/control-plane-auth.ts";
import {
  type AgentRunSessionManager,
  agentRunSessionManager,
  RunNotActiveError,
  ToolResultConflictError,
  ToolResultNotWaitingError,
} from "#veryfront/internal-agents/session-manager.ts";
import {
  INTERNAL_AGENT_CONTROL_PLANE_MAX_BODY_BYTES,
  InternalAgentRequestBodyTooLargeError,
  readInternalAgentRequestBody,
} from "#veryfront/internal-agents/request-body.ts";
import { getResumeSignalSchema } from "#veryfront/internal-agents/schema.ts";
import { setActiveSpanAttributes } from "#veryfront/observability/tracing/otlp-setup.ts";
import { BaseHandler } from "../response/base.ts";
import type { HandlerContext, HandlerMetadata, HandlerPriority, HandlerResult } from "../types.ts";
import {
  HTTP_INTERNAL_SERVER_ERROR,
  PRIORITY_MEDIUM_API,
} from "#veryfront/utils/constants/index.ts";
import { reportHandlerFailure } from "./report-handler-failure.ts";

const RESUME_PATH_REGEX = /^\/api\/control-plane\/runs\/([^/]+)\/resume$/;

function getRunId(pathname: string): string | null {
  return RESUME_PATH_REGEX.exec(pathname)?.[1] ?? null;
}

export class AgentRunResumeHandler extends BaseHandler {
  metadata: HandlerMetadata = {
    name: "AgentRunResumeHandler",
    priority: PRIORITY_MEDIUM_API as HandlerPriority,
    patterns: [
      { pattern: CONTROL_PLANE_RUNS_PATH_PREFIX, prefix: true, method: "POST" },
    ],
  };

  constructor(private readonly sessionManager: AgentRunSessionManager = agentRunSessionManager) {
    super();
  }

  async handle(req: Request, ctx: HandlerContext): Promise<HandlerResult> {
    if (!this.shouldHandle(req, ctx)) {
      return this.continue();
    }

    const runId = getRunId(new URL(req.url).pathname);
    if (!runId) {
      return this.continue();
    }

    // Run control acts only on this pod's in-memory sessions, so it never enters the
    // project filesystem context. The signature is verified before anything else, as
    // on the stream route; a project credential is neither needed nor consulted here.
    const builder = this.createResponseBuilder(ctx)
      .withCORS(req, ctx.securityConfig?.cors)
      .withSecurity(ctx.securityConfig ?? undefined, req);

    try {
      const rawBody = await readInternalAgentRequestBody(
        req,
        INTERNAL_AGENT_CONTROL_PLANE_MAX_BODY_BYTES,
      );
      await verifyControlPlaneRequest(req, ctx, rawBody, {
        expectedSubject: runId,
        expectedSurface: "studio",
      });

      // This request bypasses the proxy, so its own release headers are untrusted.
      // Only the pod running the run knows which release or branch served it. A pod
      // that does not own the run stamps nothing: platform-scoped.
      setActiveSpanAttributes(
        this.sessionManager.getServingSpanAttributes(runId, ctx.projectId) ?? {},
      );
      const signal = getResumeSignalSchema().parse(JSON.parse(rawBody));
      const outcome = this.sessionManager.submitToolResult(runId, {
        toolCallId: signal.toolCallId,
        result: signal.result,
        isError: signal.isError,
      });

      return this.respond(builder.json(outcome, 200));
    } catch (error) {
      if (error instanceof InternalAgentRequestBodyTooLargeError) {
        return this.respond(builder.json({ error: error.message }, error.status));
      }

      if (error instanceof ControlPlaneRequestError) {
        return this.respond(builder.json({ error: error.message }, error.status));
      }

      if (error instanceof SyntaxError || (error instanceof Error && error.name === "ZodError")) {
        return this.respond(builder.json({ error: "Invalid resume request" }, 400));
      }

      if (error instanceof ToolResultConflictError) {
        return this.respond(builder.json({ error: "TOOL_RESULT_CONFLICT" }, 409));
      }

      if (error instanceof ToolResultNotWaitingError) {
        return this.respond(builder.json({ error: "TOOL_RESULT_NOT_WAITING" }, 409));
      }

      if (error instanceof RunNotActiveError) {
        return this.respond(builder.json({ error: "RUN_NOT_ACTIVE" }, 410));
      }

      this.logWarn("Internal agent run resume failed", {
        error: error instanceof Error ? error.message : String(error),
        runId,
        projectId: ctx.projectId,
        projectSlug: ctx.projectSlug,
      });
      reportHandlerFailure(error, {
        boundary: "agent.run.resume",
        method: req.method,
        status: HTTP_INTERNAL_SERVER_ERROR,
        runId,
        projectId: ctx.projectId,
        projectSlug: ctx.projectSlug,
      });
      return this.respond(builder.json({ error: "Internal resume failed" }, 500));
    }
  }
}
