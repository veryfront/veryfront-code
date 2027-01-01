import {
  invalidateHostedAgentPauseSettlement,
  settleHostedAgentPause,
} from "./manual-pause-settlement.ts";
import { parseProviderError } from "../../chat/provider-errors.ts";
import { CURATED_PROVIDER_FAILURE_CODES } from "#veryfront/chat/provider-error-registry.ts";
import { ERROR_REGISTRY, INPUT_VALIDATION_FAILED, INVALID_ARGUMENT } from "#veryfront/errors";
import { snapshotVeryfrontError } from "#veryfront/errors/types.ts";
import { sanitizeBoundedDiagnosticText } from "#veryfront/errors/diagnostic-policy.ts";
import { EXECUTOR_AGENT_FAILURE_CODES } from "#veryfront/agent/hosted/executor-agent-schema.ts";
import {
  compactHistoricalUiMessageToolInputs,
  type HistoricalToolInputCompactionDiagnostic,
  type HistoricalToolInputRetentionOptions,
} from "../../chat/message-prep.ts";
import type { ChatUiMessage } from "../../chat/types.ts";
import {
  buildDetachedAgUiStartRequest,
  executeAgUiDetachedStart,
  getAgUiDetachedStartAcceptedSchema,
} from "../ag-ui/detached-start.ts";
import type { AgUiResumeValue } from "../ag-ui/tool-shared.ts";
import type { DetachedRunTracker } from "../service/detached-run-tracker.ts";
import type { ParsedHostedChatRequest } from "./chat-request-parser.ts";

/** Public API contract for hosted durable run setup error status code. */
export type HostedDurableRunSetupErrorStatusCode =
  | 400
  | 401
  | 402
  | 403
  | 404
  | 408
  | 409
  | 413
  | 429
  | 499
  | 500
  | 501
  | 502
  | 503;

/** Public API contract for hosted durable run accepted. */
export type HostedDurableRunAccepted = {
  accepted: boolean;
  duplicate: boolean;
};

/** Response payload for hosted durable run auth error. */
export type HostedDurableRunAuthErrorResponse = {
  errorCode: string;
  statusCode: number;
  metadata?: Record<string, unknown>;
};

/** Public API contract for hosted durable run logger. */
export type HostedDurableRunLogger = {
  debug?: (message: string, metadata?: Record<string, unknown>) => void;
  warn?: (message: string, metadata?: Record<string, unknown>) => void;
  error(message: string, metadata?: Record<string, unknown>): void;
};

/** Input delivered to a hosted durable-run starter after request isolation. */
export type HostedDurableRunStartExecutionInput<TExecution> = {
  execution: TExecution;
  abortSignal: AbortSignal;
  /** Required application-facing request clone with internal control headers removed. */
  rawRequest: Request;
};

/** Input payload for hosted durable run start cleanup. */
export type HostedDurableRunStartCleanupInput<TExecution> = {
  execution: TExecution;
  runId: string;
  conversationId: string;
};

/** Input payload for execute hosted durable chat run. */
export type ExecuteHostedDurableChatRunInput<TExecution> = {
  req: ParsedHostedChatRequest;
  rawRequest: Request;
  requestOrCtx?: unknown;
  tracker: DetachedRunTracker<AgUiResumeValue>;
  prepareExecution: (req: ParsedHostedChatRequest) => Promise<TExecution>;
  startDetachedExecution: (
    input: HostedDurableRunStartExecutionInput<TExecution>,
  ) => Promise<void>;
  cleanupExecution?: (input: HostedDurableRunStartCleanupInput<TExecution>) => Promise<void>;
  resolveAuthError?: (error: unknown) => HostedDurableRunAuthErrorResponse | null | undefined;
  logger?: HostedDurableRunLogger;
};

function isDurableRunSetupErrorStatusCode(
  status: number | undefined,
): status is HostedDurableRunSetupErrorStatusCode {
  return status === 400 || status === 401 || status === 402 || status === 403 || status === 404 ||
    status === 408 || status === 409 || status === 413 || status === 429 || status === 499 ||
    status === 500 ||
    status === 501 || status === 502 || status === 503;
}

/**
 * Classify a setup failure into an error code and status.
 *
 * Veryfront platform errors (for example PERMISSION_DENIED thrown when an
 * untrusted client requests an explicit Studio MCP server) carry their own
 * code and status, so they must not fall through to the provider-error
 * parser's EXTERNAL_SERVICE_ERROR default. The error is snapshotted once
 * because proxied errors can pass the guard yet throw from field getters.
 */
export function classifyHostedChatSetupError(
  error: unknown,
): { code: string; status?: number; message: string } {
  const snapshot = snapshotVeryfrontError(error);
  if (snapshot) {
    const code = Object.hasOwn(ERROR_REGISTRY, snapshot.slug)
      ? snapshot.slug.toUpperCase().replaceAll("-", "_")
      : [...CURATED_PROVIDER_FAILURE_CODES, ...EXECUTOR_AGENT_FAILURE_CODES].find((value) =>
        value.toLowerCase().replaceAll("_", "-") === snapshot.slug
      ) ?? "EXTERNAL_SERVICE_ERROR";
    return {
      code,
      status: snapshot.status,
      // Error titles can be customized after registration.
      message: sanitizeBoundedDiagnosticText(snapshot.title),
    };
  }

  return parseProviderError(error);
}

function fallbackDurableRunSetupErrorStatusCode(
  code: string,
): HostedDurableRunSetupErrorStatusCode {
  if (code === "OVERLOADED_ERROR") return 503;
  if (code === "CONTEXT_LENGTH_EXCEEDED") return 413;

  return 500;
}

/** Response payload for resolve hosted durable run setup error. */
export function resolveHostedDurableRunSetupErrorResponse(input: {
  code: string;
  status?: number;
  originalError: unknown;
}): {
  errorCode: string;
  statusCode: HostedDurableRunSetupErrorStatusCode;
} {
  if (
    input.originalError instanceof Error &&
    input.originalError.message === "DURABLE_CHAT_ROOT_REQUIRES_CONVERSATION"
  ) {
    return {
      errorCode: "DURABLE_CHAT_ROOT_REQUIRES_CONVERSATION",
      statusCode: 400,
    };
  }

  return {
    errorCode: input.code,
    statusCode: isDurableRunSetupErrorStatusCode(input.status)
      ? input.status
      : fallbackDurableRunSetupErrorStatusCode(input.code),
  };
}

async function parseAcceptedDetachedStartResponse(
  response: Response,
): Promise<HostedDurableRunAccepted> {
  if (response.status !== 202) {
    return { accepted: false, duplicate: false };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    throw INPUT_VALIDATION_FAILED.create({
      detail: "Invalid detached start accepted response: malformed JSON",
      cause: error,
    });
  }

  const parsed = getAgUiDetachedStartAcceptedSchema().safeParse(payload);
  if (!parsed.success) {
    throw INPUT_VALIDATION_FAILED.create({
      detail: "Invalid detached start accepted response: invalid payload",
    });
  }

  return {
    accepted: parsed.data.accepted,
    duplicate: parsed.data.duplicate,
  };
}

/** Prepare durable detached-start messages without carrying completed large historical tool inputs. */
export function prepareDetachedStartMessages(
  messages: ChatUiMessage[],
  options: {
    historicalToolInputRetention?: HistoricalToolInputRetentionOptions;
  } = {},
): ChatUiMessage[] {
  return compactHistoricalUiMessageToolInputs(messages, options.historicalToolInputRetention);
}

async function executeHostedDurableChatRunStart<TExecution>(
  input: ExecuteHostedDurableChatRunInput<TExecution>,
): Promise<Response | HostedDurableRunAccepted> {
  const { durableRootRun, conversationId } = input.req;
  if (!durableRootRun || !conversationId) {
    throw INVALID_ARGUMENT.create({ detail: "DURABLE_CHAT_ROOT_REQUIRES_CONVERSATION" });
  }

  const execution = await input.prepareExecution(input.req);
  let executionDisposition: "prepared" | "transferred" | "released" = "prepared";
  const releasePreparedExecution = async (): Promise<void> => {
    if (executionDisposition !== "prepared") return;
    executionDisposition = "released";
    await input.cleanupExecution?.({
      execution,
      runId: durableRootRun.runId,
      conversationId,
    });
  };
  const historicalToolInputCompactions: HistoricalToolInputCompactionDiagnostic[] = [];
  const detachedStartRequest = buildDetachedAgUiStartRequest({
    runId: durableRootRun.runId,
    threadId: conversationId,
    messages: prepareDetachedStartMessages(input.req.messages, {
      historicalToolInputRetention: {
        diagnostics: historicalToolInputCompactions,
      },
    }),
    model: input.req.model,
    forwardedProps: input.req.forwardedProps,
  });
  if (historicalToolInputCompactions.length > 0) {
    input.logger?.debug?.("Detached durable start historical tool inputs compacted", {
      runId: durableRootRun.runId,
      conversationId,
      toolInputCompactions: historicalToolInputCompactions,
    });
  }
  try {
    const detachedStartResponse = await executeAgUiDetachedStart(
      {
        sessionManager: input.tracker.sessionManager,
        ...(typeof durableRootRun.latestEventId === "number"
          ? { startedFromEventId: durableRootRun.latestEventId }
          : {}),
        startDetachedExecution: async ({ abortSignal, rawRequest }) => {
          const detachedExecution = input.startDetachedExecution({
            execution,
            abortSignal,
            rawRequest,
          });
          input.tracker.registerExecution(durableRootRun.runId, detachedExecution);
          await detachedExecution;
        },
        onDuplicate: releasePreparedExecution,
        onAccepted: async () => {
          executionDisposition = "transferred";
          input.tracker.trackRun(durableRootRun.runId);
        },
        onFinish: async () => {
          const settlement = settleHostedAgentPause(input.req);
          input.tracker.registerExecution(durableRootRun.runId, settlement);
          await settlement;
        },
        onError: async ({ error }) => {
          invalidateHostedAgentPauseSettlement(input.req, error);
          input.tracker.untrackRun(durableRootRun.runId);
          input.logger?.error("Detached durable run execution failed", {
            runId: durableRootRun.runId,
            conversationId,
            error: error instanceof Error ? error.message : String(error),
          });
        },
      },
      {
        request: detachedStartRequest,
        rawRequest: input.rawRequest,
        requestOrCtx: input.requestOrCtx ?? input.rawRequest,
      },
    );

    if (detachedStartResponse.status !== 202) {
      await releasePreparedExecution();
      if (detachedStartResponse.status === 410) {
        return Response.json({ errorCode: "RUN_CANCELLED" }, { status: 410 });
      }
      return detachedStartResponse;
    }

    return await parseAcceptedDetachedStartResponse(detachedStartResponse);
  } catch (error) {
    await releasePreparedExecution();
    throw error;
  }
}

/** Test-only internals for durable chat run start behavior. */
export const durableChatRunStartInternals = {
  parseAcceptedDetachedStartResponse,
};

/** Execute hosted durable chat run. */
export async function executeHostedDurableChatRun<TExecution>(
  input: ExecuteHostedDurableChatRunInput<TExecution>,
): Promise<Response> {
  const { durableRootRun, conversationId, projectId, userId } = input.req;
  if (!durableRootRun || !conversationId) {
    return Response.json(
      { errorCode: "DURABLE_CHAT_ROOT_REQUIRES_CONVERSATION" },
      { status: 400 },
    );
  }

  const existingRunStatus = input.tracker.sessionManager.getRunStatus(durableRootRun.runId);
  if (existingRunStatus === "running" || existingRunStatus === "waiting") {
    return Response.json({ accepted: true, duplicate: true }, { status: 202 });
  }

  try {
    const startResult = await executeHostedDurableChatRunStart(input);

    if (startResult instanceof Response) {
      return startResult;
    }

    return Response.json(startResult, { status: 202 });
  } catch (error) {
    const authError = input.resolveAuthError?.(error);
    if (authError) {
      input.logger?.error("Durable chat auth error from API", {
        errorCode: authError.errorCode,
        statusCode: authError.statusCode,
        projectId,
        userId,
        runId: durableRootRun.runId,
        ...authError.metadata,
      });
      return Response.json(
        { errorCode: authError.errorCode },
        { status: authError.statusCode },
      );
    }

    const { code, status } = classifyHostedChatSetupError(error);
    const response = resolveHostedDurableRunSetupErrorResponse({
      code,
      status,
      originalError: error,
    });
    const logSetupFailure = response.statusCode < 500
      ? (input.logger?.warn?.bind(input.logger) ?? input.logger?.error.bind(input.logger))
      : input.logger?.error.bind(input.logger);
    logSetupFailure?.("Durable chat execute failed during setup", {
      errorCode: code,
      statusCode: response.statusCode,
      originalError: error instanceof Error ? error.message : String(error),
      projectId,
      userId,
      runId: durableRootRun.runId,
    });

    return Response.json(
      { errorCode: response.errorCode },
      { status: response.statusCode },
    );
  }
}
