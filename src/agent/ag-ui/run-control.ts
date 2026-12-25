import { captureInheritedGetter } from "#veryfront/platform/compat/primordials/accessor.ts";
import { readRunStopConfirmation } from "../runtime/run-stop-request.ts";
import { readBodyBytesWithLimit } from "#veryfront/security/input-validation/limits.ts";
import { defineSchema, lazySchema } from "#veryfront/schemas/index.ts";
import type { InferSchema } from "#veryfront/extensions/schema/index.ts";
import {
  AG_UI_MAX_REQUEST_BODY_BYTES,
  boundAgUiRequestBody,
  createAgUiBodyLimitErrorResponse,
  createAgUiSchemaValidationErrorResponse,
  extractRequest,
  parseAgUiJsonBody,
} from "./request-shared.ts";
import {
  RunNotActiveError,
  RunResumeSessionManager,
  WaitConflictError,
  WaitNotPendingError,
} from "../runtime/resume-session.ts";
import {
  cancelUnusedRequestBody,
  createApplicationRequest,
} from "#veryfront/security/http/application-request.ts";
import {
  authorizeRunControl,
  type RunControlAuthorizer,
} from "../runtime/run-control-authority.ts";

// Optional stop receipts must preserve opaque-body cancellation compatibility.
const decodeStopBody = TextDecoder.prototype.decode.bind(new TextDecoder());
// Resolved along the prototype chain, not read as own properties: a host
// that installs `class extends Request {}` as the global (what
// @hono/node-server's serve() does) leaves the native accessors one hop up.
const readRequestBody = captureInheritedGetter<ReadableStream | null>(
  Request.prototype,
  "body",
  "Request",
);

const RESUME_PATH_REGEX = /^\/api\/runs\/([^/]+)\/resume$/;
const CANCEL_PATH_REGEX = /^\/api\/runs\/([^/]+)$/;

export const getAgUiResumeSignalSchema = defineSchema((v) =>
  v.discriminatedUnion("type", [
    v.object({
      type: v.literal("tool_result"),
      toolCallId: v.string().min(1).max(256),
      result: v.unknown(),
      isError: v.boolean().optional().default(false),
    }),
  ])
);

/** Schema for AG-UI resume signal.
 * @deprecated Use getAgUiResumeSignalSchema()
 */
export const AgUiResumeSignalSchema = lazySchema(getAgUiResumeSignalSchema);

/** Public API contract for AG-UI resume signal. */
export type AgUiResumeSignal = InferSchema<ReturnType<typeof getAgUiResumeSignalSchema>>;

type ResumeValue = {
  result: unknown;
  isError: boolean;
};

function getRunId(pathname: string, regex: RegExp): string | null {
  return regex.exec(pathname)?.[1] ?? null;
}

export interface AgUiRunControlHandlerOptions {
  resolveRunId?:
    | ((input: { request: Request; requestOrCtx: unknown }) => string | null)
    | ((input: { request: Request; requestOrCtx: unknown }) => Promise<string | null>);
  /**
   * Decide whether this request may control this exact run. Required: these
   * handlers reach a run registry keyed by run id alone, so a surface that
   * mounts one without an authority decision would let any authenticated
   * caller control another caller's run. Return `true` only for a caller whose
   * permission for this run and operation has been verified.
   */
  authorizeRunControl: RunControlAuthorizer;
}

/** Options accepted by AG-UI resume handler. */
export interface AgUiResumeHandlerOptions extends AgUiRunControlHandlerOptions {
  sessionManager: RunResumeSessionManager<ResumeValue>;
}

/** Options accepted by AG-UI cancel handler. */
export interface AgUiCancelHandlerOptions<T = unknown> extends AgUiRunControlHandlerOptions {
  sessionManager: RunResumeSessionManager<T>;
  hasSettledExecution?: (runId: string) => boolean;
  hasPendingExecution?: (runId: string) => boolean;
}

async function resolveRunId(
  request: Request,
  options: AgUiRunControlHandlerOptions | undefined,
  regex: RegExp,
): Promise<string | null> {
  const applicationRequest = options?.resolveRunId ? createApplicationRequest(request) : request;
  try {
    const explicit = await options?.resolveRunId?.({
      request: applicationRequest,
      requestOrCtx: applicationRequest,
    });
    if (explicit) return explicit;
    return getRunId(new URL(request.url).pathname, regex);
  } finally {
    if (applicationRequest !== request) cancelUnusedRequestBody(applicationRequest);
  }
}

/** Handler for create AG-UI resume. */
export function createAgUiResumeHandler(
  options: AgUiResumeHandlerOptions,
): (requestOrCtx: unknown) => Promise<Response> {
  return async function POST(requestOrCtx: unknown): Promise<Response> {
    const request = await boundAgUiRequestBody(
      extractRequest(requestOrCtx),
      "Invalid AG-UI run control request",
      true,
    );
    if (request instanceof Response) return request;
    const runId = await resolveRunId(request, options, RESUME_PATH_REGEX);

    if (!runId) {
      return Response.json({ error: "Run not found" }, { status: 404 });
    }

    const authorizationRequest = createApplicationRequest(request);
    const authority = await authorizeRunControl(options.authorizeRunControl, {
      request: authorizationRequest,
      runId,
      operation: "resume",
    }).finally(() => cancelUnusedRequestBody(authorizationRequest));
    if (!authority) {
      return Response.json({ errorCode: "FORBIDDEN" }, { status: 403 });
    }

    try {
      const parsed = getAgUiResumeSignalSchema().parse(await parseAgUiJsonBody(request));
      const outcome = options.sessionManager.submitSignalWithAuthority(authority, {
        waitKey: parsed.toolCallId,
        value: {
          result: parsed.result,
          isError: parsed.isError,
        },
      });

      return Response.json(outcome, { status: 200 });
    } catch (error) {
      const bodyLimitError = createAgUiBodyLimitErrorResponse(
        error,
        "Invalid AG-UI resume request",
      );
      if (bodyLimitError) return bodyLimitError;
      const validationError = createAgUiSchemaValidationErrorResponse(
        error,
        "Invalid AG-UI resume request",
      );
      if (validationError) return validationError;

      if (error instanceof WaitConflictError) {
        return Response.json({ error: "TOOL_RESULT_CONFLICT" }, { status: 409 });
      }

      if (error instanceof WaitNotPendingError) {
        return Response.json({ error: "TOOL_RESULT_NOT_WAITING" }, { status: 409 });
      }

      if (error instanceof RunNotActiveError) {
        return Response.json({ error: "RUN_NOT_ACTIVE" }, { status: 410 });
      }

      return Response.json(
        {
          error: error instanceof Error ? error.message : "Internal resume failed",
        },
        { status: 500 },
      );
    }
  };
}

/**
 * Cancel reason sent by the control plane when it parks a run on an integration
 * auth wall. The turn is stopped, but the run stays startable so the resume that
 * follows once the integration is connected is not refused.
 */
const INTEGRATION_AUTH_PARK_CANCEL_REASON = "integration_auth_park";

/**
 * Cancel reason sent by the control plane when it parks an unattended run on
 * the person's delegated approval card. Like a form park, the run resumes
 * later from the tool result the control plane delivers once the card settles.
 */
const DELEGATED_APPROVAL_PARK_CANCEL_REASON = "delegated_approval_park";

function parsePositiveEventId(value: string | null): number | undefined {
  if (value === null || !/^[1-9][0-9]*$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/** Handler for create AG-UI cancel. */
export function createAgUiCancelHandler<T = unknown>(
  options: AgUiCancelHandlerOptions<T>,
): (requestOrCtx: unknown) => Promise<Response> {
  return async function DELETE(requestOrCtx: unknown): Promise<Response> {
    const request = await boundAgUiRequestBody(
      extractRequest(requestOrCtx),
      "Invalid AG-UI run control request",
      true,
    );
    if (request instanceof Response) return request;
    const runId = await resolveRunId(request, options, CANCEL_PATH_REGEX);

    if (!runId) {
      return Response.json({ error: "Run not found" }, { status: 404 });
    }

    const authorizationRequest = createApplicationRequest(request);
    const authority = await authorizeRunControl(options.authorizeRunControl, {
      request: authorizationRequest,
      runId,
      operation: "cancel",
    }).finally(() => cancelUnusedRequestBody(authorizationRequest));
    if (!authority) {
      return Response.json({ errorCode: "FORBIDDEN" }, { status: 403 });
    }

    const confirmStopped = new URL(request.url).searchParams.get("confirm_stopped") === "true" ||
      (readRequestBody(request) !== null && readRunStopConfirmation(
        decodeStopBody(await readBodyBytesWithLimit(request, AG_UI_MAX_REQUEST_BODY_BYTES)),
      ));

    // A park stops the turn so a waiting run cannot finish, then resumes the same
    // run later. Remembering that cancellation outright would refuse the resume
    // start as a delayed start of a cancelled run, so a park cancellation only
    // refuses delayed starts dispatched from before the parked event.
    // The authority check above already limits this to a verified caller.
    const parkCancellation = [
      INTEGRATION_AUTH_PARK_CANCEL_REASON,
      "form_input_park",
      DELEGATED_APPROVAL_PARK_CANCEL_REASON,
    ].includes(
      new URL(request.url).searchParams.get("reason") ?? "",
    );
    const parkedAfterEventId = parkCancellation
      ? parsePositiveEventId(new URL(request.url).searchParams.get("parked_after_event_id"))
      : undefined;
    // An ordinary cancel can name the generation it means. A newer start that
    // reused the run id is then neither stopped nor refused. A fence that is
    // present but unreadable is rejected: treating it as absent would cancel
    // and refuse every generation, which is what the caller asked to avoid.
    const startedBeforeParam = parkCancellation
      ? null
      : new URL(request.url).searchParams.get("started_before_event_id");
    const startedBeforeEventId = parsePositiveEventId(startedBeforeParam);
    if (startedBeforeParam !== null && startedBeforeEventId === undefined) {
      return Response.json({ error: "Invalid started_before_event_id" }, { status: 400 });
    }
    const fenceEventId = parkedAfterEventId ?? startedBeforeEventId;
    const accepted = options.sessionManager.cancelRunWithAuthority(authority, {
      rememberCancellation: !parkCancellation,
      ...(fenceEventId !== undefined ? { onlyIfStartedBeforeEventId: fenceEventId } : {}),
      // A park keeps stopping a session without generation metadata. An
      // ordinary fenced cancel cannot tell such a session from a newer start.
      ...(startedBeforeEventId !== undefined ? { cancelUnknownGeneration: false } : {}),
    });
    if (!parkCancellation && confirmStopped) {
      // Run-id-only receipts cannot confirm a newer execution against an older fence.
      if (
        !accepted && startedBeforeEventId !== undefined &&
        !options.sessionManager.wasLatestStartBefore(runId, startedBeforeEventId)
      ) {
        return new Response(null, { status: 204 });
      }

      const stopped = options.hasSettledExecution?.(runId) === true;
      const owned = accepted || options.hasPendingExecution?.(runId) === true || stopped;
      if (owned) {
        return Response.json({ accepted: true, stopped }, { status: stopped ? 200 : 202 });
      }
      // A stale owner stays distinguishable so the caller can try the Service.
      return new Response(null, { status: 204 });
    }
    if (accepted) {
      return Response.json({ accepted: true }, { status: 202 });
    }

    return new Response(null, { status: 204 });
  };
}
