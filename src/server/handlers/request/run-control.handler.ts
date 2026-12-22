import {
  ControlPlaneRequestError,
  verifyControlPlaneRequest,
} from "#veryfront/internal-agents/control-plane-auth.ts";
import {
  type AgentRunSessionManager,
  agentRunSessionManager,
} from "#veryfront/internal-agents/session-manager.ts";
import {
  INTERNAL_AGENT_CONTROL_PLANE_MAX_BODY_BYTES,
  InternalAgentRequestBodyTooLargeError,
  readInternalAgentRequestBody,
} from "#veryfront/internal-agents/request-body.ts";
import { setActiveSpanAttributes } from "#veryfront/observability/tracing/otlp-setup.ts";
import { BaseHandler } from "../response/base.ts";
import type { HandlerContext, HandlerResult } from "../types.ts";
import { HTTP_INTERNAL_SERVER_ERROR } from "#veryfront/utils/constants/index.ts";
import { reportHandlerFailure } from "./report-handler-failure.ts";

/** The response surface a run-control action needs. */
export interface RunControlResponses {
  json(body: unknown, status: number): Response;
  build(body: null, status: number): Response;
}

/**
 * A signed control-plane command for one run this pod may own (cancel, resume).
 *
 * Run control acts only on this pod's in-memory sessions, so it never enters the
 * project filesystem context and never needs a project credential. The signature
 * is verified before the run is touched, as on the stream route.
 */
export abstract class RunControlHandler extends BaseHandler {
  protected abstract readonly runPath: RegExp;
  protected abstract readonly failure: { boundary: string; operation: string };

  constructor(protected readonly sessionManager: AgentRunSessionManager = agentRunSessionManager) {
    super();
  }

  /** Applies the verified command to the run. */
  protected abstract control(
    runId: string,
    rawBody: string,
    responses: RunControlResponses,
  ): Response;

  /** Maps an expected domain error to its response; anything else is an internal failure. */
  protected rejection(_error: unknown, _responses: RunControlResponses): Response | undefined {
    return undefined;
  }

  async handle(req: Request, ctx: HandlerContext): Promise<HandlerResult> {
    if (!this.shouldHandle(req, ctx)) return this.continue();
    const runId = this.runPath.exec(new URL(req.url).pathname)?.[1];
    if (!runId) return this.continue();

    const responses = this.createResponseBuilder(ctx)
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
      return this.respond(this.control(runId, rawBody, responses));
    } catch (error) {
      if (
        error instanceof InternalAgentRequestBodyTooLargeError ||
        error instanceof ControlPlaneRequestError
      ) {
        return this.respond(responses.json({ error: error.message }, error.status));
      }
      const rejected = this.rejection(error, responses);
      if (rejected) return this.respond(rejected);
      return this.respond(this.internalFailure(error, req, ctx, runId, responses));
    }
  }

  private internalFailure(
    error: unknown,
    req: Request,
    ctx: HandlerContext,
    runId: string,
    responses: RunControlResponses,
  ): Response {
    const { boundary, operation } = this.failure;
    this.logWarn(`Internal agent run ${operation} failed`, {
      error: error instanceof Error ? error.message : String(error),
      runId,
      projectId: ctx.projectId,
      projectSlug: ctx.projectSlug,
    });
    reportHandlerFailure(error, {
      boundary,
      method: req.method,
      status: HTTP_INTERNAL_SERVER_ERROR,
      runId,
      projectId: ctx.projectId,
      projectSlug: ctx.projectSlug,
    });
    return responses.json({ error: `Internal ${operation} failed` }, 500);
  }
}
