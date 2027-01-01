import { RunResumeSessionManager } from "../runtime/resume-session.ts";
import {
  HOSTED_FORM_INPUT_POLL_TIMEOUT_MS,
  HOSTED_FORM_INPUT_RUNNING_TIMEOUT_MS,
  HOSTED_FORM_INPUT_TIMEOUT_MS,
} from "./form-input-timeout.ts";
import { readSignal } from "#veryfront/utils/legacy-signal.ts";
import { isActiveSkillContextId } from "#veryfront/skill/active-skill-context-id.ts";
import { readToolResultOwnDataProperty } from "#veryfront/tool/result.ts";
import { forEachPrivateArray } from "#veryfront/security/private-array.ts";
import {
  getActiveHostedRunEventWriterCapability,
  hostedRunCanonicalId,
  hostedRunIsInherited,
} from "./child-run-event-writer-token.ts";
import { tool, type ToolExecutionContext } from "#veryfront/tool";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import { requireSecureInferenceApiBaseUrl } from "#veryfront/provider/veryfront-cloud/shared.ts";
import { INVALID_ARGUMENT, NETWORK_ERROR } from "#veryfront/errors";
import { containsExactArtifactPathValue } from "../artifacts/slash-command-artifact-policy.ts";
import type { ChatUiMessage, ChatUiMessagePart } from "../../chat/types.ts";
import type { HostedSubmittedFormInputResult } from "./chat-runtime-contract.ts";
import {
  buildInputRequestLifecycleDataEvent,
  createInputRequest,
  type FormInputToolInput,
  getDurableFormInputToolInputSchema,
  getInputRequest,
  type InputRequestOutput,
} from "../input/request-protocol.ts";
import { executeDurableHumanInputFlow, type HumanInputResult } from "../input/human-input.ts";
import { CANONICAL_FORM_INPUT_TOOL_ID, FORM_INPUT_TOOL_ID } from "../platform-tool-names.ts";
import { markRuntimeLocalTool } from "../runtime/local-tool.ts";
import { waitForControlPlaneReplay } from "./control-plane-replay.ts";

import { createPrivateMap } from "#veryfront/security/private-map.ts";

const objectHasOwn = Object.hasOwn;
const apply = Reflect.apply;
const stringStartsWith = String.prototype.startsWith;
const stringSlice = String.prototype.slice;
const TRUSTED_PLATFORM_POLICY_TOOL_RESULT_METADATA_KEY =
  "__veryfrontTrustedPlatformPolicyToolResultIds";

const INPUT_REQUEST_POLL_INTERVAL_MS = 500;

type PersistedFormInputToolPart = ChatUiMessagePart & {
  toolCallId: string;
  output: unknown;
};

/** Context for hosted form input tool. */
export interface HostedFormInputToolContext {
  authToken: string;
  canonicalRunId?: string;
  conversationId?: string;
  parentRunId?: string;
  slashCommandArtifactPathSeen?: boolean;
  submittedFormInputResult?: HostedSubmittedFormInputResult;
}

/** Create hosted form input tool. */
export function createHostedFormInputTool(
  context: HostedFormInputToolContext,
  apiUrl: string,
  options: { controlPlaneReplay?: boolean; visitorAnswers?: boolean } = {},
) {
  const capability = getActiveHostedRunEventWriterCapability();
  const inheritedExecution = hostedRunIsInherited(capability, context.parentRunId ?? "");
  const canonicalRunId = context.canonicalRunId ??
    hostedRunCanonicalId(capability, context.parentRunId ?? "");
  const visitorAnswers = options.visitorAnswers === true;
  // A visitor tool belongs to a single live request. Never read or write the
  // hosted replay cache on a context the caller may use for another visitor.
  const boundContext = visitorAnswers
    ? { ...context, canonicalRunId, submittedFormInputResult: undefined }
    : Object.assign(context, { canonicalRunId });
  let visitorToolUsed = false;
  let pendingControlPlaneForm = false;
  const form = tool<FormInputToolInput, unknown>({
    description: visitorAnswers
      ? "Ask the visitor for non-secret information. Use a separate field for each question. Never request credentials or approvals."
      : `Ask each question in its own field, shown one at a time; waits for submission or expiry. Prefer choices: radio with 2-6 short options, one recommended: true; multiple: true for several answers, allowOther: true for unlisted answers. Use text/textarea for open answers. For API keys, passwords or tokens, use a password field. For yes/no approval use one confirm field; details lists exactly what is approved as { label, value } entries.
Example form_input call: {"title":"Support plan","fields":[{"type":"radio","name":"channels","label":"Channels?","multiple":true,"allowOther":true,"options":[{"value":"email","label":"Email","recommended":true},{"value":"chat","label":"Chat"}]},{"type":"radio","name":"handoff","label":"Handoff?","options":[{"value":"unsure","label":"When unsure","recommended":true},{"value":"always","label":"Always"}]}]}`,
    inputSchema: getDurableFormInputToolInputSchema(),
    execute: async (input, execOptions) => {
      if (inheritedExecution) {
        throw INVALID_ARGUMENT.create({
          detail: "Forms are not supported inside attached local child callbacks",
        });
      }
      if (visitorAnswers) {
        if (visitorToolUsed) {
          throw INVALID_ARGUMENT.create({
            detail: "Create a fresh visitor form tool for each request.",
          });
        }
        if (!execOptions?.publishDataEvent || options.controlPlaneReplay) {
          throw INVALID_ARGUMENT.create({ detail: "Visitor answers require a live form stream." });
        }
      }
      if (boundContext.submittedFormInputResult) {
        return executeDurableFormInputFlow(boundContext, apiUrl, input, execOptions);
      }
      if (!options.controlPlaneReplay) {
        if (input.fields.some((field) => field.type === "password" || field.secret)) {
          throw INVALID_ARGUMENT.create({ detail: "Secret forms require hosted durable replay" });
        }
        if (visitorAnswers) visitorToolUsed = true;
        return executeDurableFormInputFlow(
          boundContext,
          apiUrl,
          input,
          execOptions,
          visitorAnswers,
        );
      }
      if (pendingControlPlaneForm) {
        throw INVALID_ARGUMENT.create({
          detail: "Only one form_input may wait per execution turn",
        });
      }
      pendingControlPlaneForm = true;
      return waitForControlPlaneReplay(
        readSignal(execOptions),
        "Durable form suspension requires execution cancellation",
      );
    },
  });
  if (visitorAnswers) markRuntimeLocalTool(form);
  return form;
}

// Keep every request carrying the run credential on the configured origin.
// An upstream diagnostic must never become the tool result on a public stream.
function visitorFormTransport(apiUrl: string): typeof fetch {
  requireSecureInferenceApiBaseUrl(apiUrl);
  const send = createVeryfrontApiOriginBoundOutboundFetch(apiUrl);
  return async (input, init) => {
    try {
      const response = await send(input, { ...init, redirect: "error" });
      if (response.ok) return response;
      await response.body?.cancel();
    } catch {
      // Transport errors can also contain private request details.
    }
    throw NETWORK_ERROR.create({ detail: "Could not reach the visitor form service." });
  };
}

async function withdrawVisitorForm(
  send: typeof fetch,
  apiUrl: string,
  authToken: string,
  requestId: string,
) {
  try {
    const response = await send(apiUrl + "/input-requests/" + requestId + "/cancel", {
      method: "POST",
      headers: { Authorization: "Bearer " + authToken, "Idempotency-Key": crypto.randomUUID() },
      signal: AbortSignal.timeout(15000),
    });
    await response.body?.cancel();
  } catch {
    // Best effort. Keep the original error and never expose cancellation diagnostics.
  }
}

async function issueVisitorAnswer(
  send: typeof fetch,
  apiUrl: string,
  authToken: string,
  requestId: string,
): Promise<string> {
  try {
    const response = await send(apiUrl + "/input-requests/" + requestId + "/answer-token", {
      method: "POST",
      headers: { Authorization: "Bearer " + authToken },
      signal: AbortSignal.timeout(15000),
    });
    const token = (await response.json())?.answer_token;
    if (typeof token === "string" && token.length > 0 && token.length <= 8192) return token;
  } catch {
    // Keep issuance and response parsing failures private.
  }
  throw NETWORK_ERROR.create({ detail: "Could not enable visitor answers for this form." });
}

async function executeDurableFormInputFlow(
  context: HostedFormInputToolContext,
  apiUrl: string,
  input: FormInputToolInput,
  execContext?: ToolExecutionContext,
  visitorAnswers = false,
) {
  if (!context.conversationId) {
    throw INVALID_ARGUMENT.create({ detail: "form_input requires a durable conversation context" });
  }
  if (!context.parentRunId) {
    throw INVALID_ARGUMENT.create({ detail: "form_input requires a durable run context" });
  }

  const conversationId = context.conversationId;
  const parentRunId = context.parentRunId;
  if (context.submittedFormInputResult) {
    return {
      submitted: true,
      values: context.submittedFormInputResult.values,
      inputRequestId: context.submittedFormInputResult.inputRequestId,
      reused: true,
      reason: "A submitted form already exists for this run. These are its final values.",
    };
  }

  const toolCallId =
    typeof execContext?.toolCallId === "string" && execContext.toolCallId.length > 0
      ? execContext.toolCallId
      : `form_input-${crypto.randomUUID()}`;

  const send = visitorAnswers ? visitorFormTransport(apiUrl) : undefined;
  function checkVisitorRequest(request: InputRequestOutput, expectedId?: string) {
    if (
      request.conversationId !== conversationId ||
      request.runId !== (context.canonicalRunId ?? parentRunId) ||
      request.requestedResponderType !== "human" ||
      (expectedId !== undefined && request.id !== expectedId)
    ) {
      throw INVALID_ARGUMENT.create({
        detail: "Form does not belong to this conversation and run.",
      });
    }
  }

  let lastSnapshot: InputRequestOutput | undefined;
  let finalSnapshot: InputRequestOutput | undefined;
  let pollFailed = false;
  // The stream carries request state only; submitted values stay in the tool result.
  const publishUpdated = (inputRequest: InputRequestOutput) =>
    execContext?.publishDataEvent?.(buildInputRequestLifecycleDataEvent({
      action: "updated",
      inputRequest: { ...inputRequest, latestResponse: null },
    }));

  // Explicitly type the executeDurableHumanInputFlow generics so
  // `created`/`createdRequest`/`current` are correctly typed downstream.
  // (The contract DSL erases callback parameter types through .transform, so
  // we annotate at the boundary to keep inference flowing.)
  const flow = executeDurableHumanInputFlow<
    InputRequestOutput,
    InputRequestOutput
  >({
    runId: parentRunId,
    threadId: conversationId,
    toolCallId,
    // FormInputToolInput omits `metadata`; spread it explicitly as undefined to
    // satisfy the contract DSL's strict object shape (optional fields are
    // typed as required-key, undefined-or-T value).
    request: { ...input, metadata: undefined },
    sessionManager: new RunResumeSessionManager({
      waitingTtlMs: HOSTED_FORM_INPUT_RUNNING_TIMEOUT_MS,
    }),
    timeoutMs: HOSTED_FORM_INPUT_POLL_TIMEOUT_MS,
    pollIntervalMs: INPUT_REQUEST_POLL_INTERVAL_MS,
    onRequest: async (pendingRequest) => {
      const created = await createInputRequest({
        visitorAnswers,
        send,
        authToken: context.authToken,
        apiUrl,
        conversationId,
        runId: parentRunId,
        canonicalRunId: context.canonicalRunId,
        toolCallId,
        form: pendingRequest.request,
        expiresAt: new Date(Date.now() + HOSTED_FORM_INPUT_TIMEOUT_MS).toISOString(),
      });
      if (send) {
        if (created.status !== "open") {
          throw INVALID_ARGUMENT.create({ detail: "Visitor form is already closed." });
        }
        try {
          checkVisitorRequest(created);
          const answerToken = await issueVisitorAnswer(send, apiUrl, context.authToken, created.id);
          const name = "veryfront.input_request.lifecycle";
          const data = {
            action: "created",
            inputRequest: { ...created, latestResponse: null, answerToken },
          };
          await execContext?.publishDataEvent?.({ type: name, name, data, value: data });
        } catch (error) {
          await withdrawVisitorForm(send, apiUrl, context.authToken, created.id);
          throw error;
        }
      } else {
        await execContext?.publishDataEvent?.(buildInputRequestLifecycleDataEvent({
          action: "created",
          inputRequest: created,
        }));
      }
      lastSnapshot = created;
      return created;
    },
    getSnapshot: async (created) => {
      try {
        const current = await getInputRequest({
          send,
          authToken: context.authToken,
          apiUrl,
          conversationId,
          inputRequestId: created.id,
        });
        if (send) checkVisitorRequest(current, created.id);
        lastSnapshot = current;
        return current;
      } catch (error) {
        pollFailed = true;
        throw error;
      }
    },
    resolveSnapshot: (current) => {
      let resolved: HumanInputResult | undefined;
      try {
        resolved = resolveDurableInputRequestResult(context, current);
      } catch (error) {
        pollFailed = true;
        throw error;
      }
      if (resolved) finalSnapshot = current;
      return resolved;
    },
  });

  let flowResult: Awaited<typeof flow>;
  try {
    flowResult = await flow;
  } catch (error) {
    // The wait gave up (session TTL or poll deadline) before the server
    // reported a terminal state: tell the chat the request is no longer open.
    if (!pollFailed && lastSnapshot) {
      await publishUpdated(
        lastSnapshot.status === "open"
          ? { ...lastSnapshot, status: "expired", expiredAt: new Date().toISOString() }
          : lastSnapshot,
      );
    }
    throw error;
  }
  const { result, createdRequest } = flowResult;

  if (finalSnapshot) {
    await publishUpdated(finalSnapshot);
  }

  return {
    ...result,
    inputRequestId: createdRequest.id,
  };
}

function resolveDurableInputRequestResult(
  context: HostedFormInputToolContext,
  snapshot: InputRequestOutput,
): HumanInputResult | undefined {
  if (snapshot.status === "submitted") {
    // Secret values arrive through the owning durable replay, never through public polling.
    if (snapshot.latestResponse?.redactedFields?.length) {
      throw INVALID_ARGUMENT.create({
        detail: "Secret form submissions require hosted durable replay",
      });
    }
    const values = snapshot.latestResponse?.values ?? {};

    if (containsExactArtifactPathValue(values)) {
      context.slashCommandArtifactPathSeen = true;
    }
    context.submittedFormInputResult = {
      values,
      inputRequestId: snapshot.id,
    };

    return {
      submitted: true,
      values,
    };
  }

  if (snapshot.status === "cancelled" || snapshot.status === "expired") {
    return {
      submitted: false,
      values: {},
    };
  }

  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isFormInputToolPart(
  part: ChatUiMessagePart,
  options: { legacyFormInputReplayAllowed?: boolean } = {},
): part is PersistedFormInputToolPart {
  if (!isRecord(part)) {
    return false;
  }
  const record = part as Record<string, unknown>;
  if (typeof record.toolCallId !== "string" || !("output" in record)) {
    return false;
  }
  return (record.toolName === CANONICAL_FORM_INPUT_TOOL_ID) ||
    (options.legacyFormInputReplayAllowed === true && record.toolName === FORM_INPUT_TOOL_ID) ||
    isFormInputToolPartType(part.type, options);
}

function isFormInputToolPartType(
  type: unknown,
  options: { legacyFormInputReplayAllowed?: boolean },
): boolean {
  return typeof type === "string" && apply(stringStartsWith, type, ["tool-"]) &&
    (apply(stringSlice, type, ["tool-".length]) === CANONICAL_FORM_INPUT_TOOL_ID ||
      (options.legacyFormInputReplayAllowed === true &&
        apply(stringSlice, type, ["tool-".length]) === FORM_INPUT_TOOL_ID));
}

function extractSubmittedFormInputResult(
  part: ChatUiMessagePart,
  options: { legacyFormInputReplayAllowed?: boolean } = {},
): HostedSubmittedFormInputResult | undefined {
  if (!isFormInputToolPart(part, options)) return undefined;
  const output = readToolResultOwnDataProperty(part, "output");
  if (!isRecord(output)) return undefined;
  const submitted = readToolResultOwnDataProperty(output, "submitted");
  const values = readToolResultOwnDataProperty(output, "values");
  if (submitted !== true || !isRecord(values)) return undefined;

  const storedInputRequestId = readToolResultOwnDataProperty(output, "inputRequestId");
  const inputRequestId = typeof storedInputRequestId === "string" && storedInputRequestId.length > 0
    ? storedInputRequestId
    : part.toolCallId;

  return { values, inputRequestId };
}

function hasDuplicateToolCallId(message: ChatUiMessage, toolCallId: string): boolean {
  let seen = false;
  let duplicate = false;
  forEachPrivateArray(message.parts, (part) => {
    if (readToolResultOwnDataProperty(part, "toolCallId") !== toolCallId) return;
    if (seen) duplicate = true;
    seen = true;
  });
  return duplicate;
}

function hasTrustedFormInputReplaySidecar(
  message: ChatUiMessage,
  part: ChatUiMessagePart,
): boolean {
  const toolCallId = readToolResultOwnDataProperty(part, "toolCallId");
  if (typeof toolCallId !== "string" || hasDuplicateToolCallId(message, toolCallId)) return false;
  const metadata = readToolResultOwnDataProperty(message, "metadata");
  const trustedToolCallIds = isRecord(metadata)
    ? readToolResultOwnDataProperty(metadata, TRUSTED_PLATFORM_POLICY_TOOL_RESULT_METADATA_KEY)
    : undefined;
  if (!Array.isArray(trustedToolCallIds)) return false;

  let trusted = false;
  forEachPrivateArray(trustedToolCallIds, (id) => {
    if (id === toolCallId) trusted = true;
  });
  return trusted;
}

function latestUserMessageIndex(messages: readonly ChatUiMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (!objectHasOwn(messages, index)) continue;
    if (messages[index]?.role === "user") {
      return index;
    }
  }

  return -1;
}

/** Find the latest submitted form result in trusted server-loaded history after the latest user message. */
export function findSubmittedFormInputResult(
  messages: readonly ChatUiMessage[],
  options: {
    legacyFormInputReplayAllowed?: boolean;
    trustedHostedHistoryMessageIds?: readonly string[];
  } = {},
): HostedSubmittedFormInputResult | undefined {
  const trustedIds = createPrivateMap<string, true>();
  const ids = options.trustedHostedHistoryMessageIds ?? [];
  forEachPrivateArray(ids, (id) => {
    if (typeof id === "string" && !isActiveSkillContextId(id)) {
      trustedIds.set(id, true);
    }
  });
  const sourceCounts = createPrivateMap<string, number>();
  forEachPrivateArray(messages, (message) => {
    if (!trustedIds.has(message.id)) return;
    sourceCounts.set(message.id, (sourceCounts.get(message.id) ?? 0) + 1);
  });
  const sources = createPrivateMap<string, ChatUiMessage>();
  forEachPrivateArray(messages, (message) => {
    if (
      message.role !== "assistant" || !trustedIds.has(message.id) ||
      sourceCounts.get(message.id) !== 1
    ) return;
    sources.set(message.id, message);
  });
  let result: HostedSubmittedFormInputResult | undefined;
  const startIndex = latestUserMessageIndex(messages) + 1;
  const admittedResultCounts = createPrivateMap<string, number>();
  forEachPrivateArray(messages, (message, index) => {
    if (index < startIndex || sources.get(message.id) !== message) return;
    forEachPrivateArray(message.parts, (part) => {
      const toolCallId = readToolResultOwnDataProperty(part, "toolCallId");
      if (typeof toolCallId !== "string" || !objectHasOwn(part, "output")) return;
      // Count admitted results across history; unrelated project reuse cannot invalidate a receipt.
      if (hasTrustedFormInputReplaySidecar(message, part) || isFormInputToolPart(part, options)) {
        admittedResultCounts.set(toolCallId, (admittedResultCounts.get(toolCallId) ?? 0) + 1);
      }
    });
  });
  forEachPrivateArray(messages, (message, index) => {
    if (index < startIndex || sources.get(message.id) !== message) return;
    forEachPrivateArray(message.parts, (part) => {
      const toolCallId = readToolResultOwnDataProperty(part, "toolCallId");
      if (
        typeof toolCallId !== "string" || admittedResultCounts.get(toolCallId) !== 1 ||
        hasDuplicateToolCallId(message, toolCallId)
      ) return;
      result = extractSubmittedFormInputResult(part, {
        legacyFormInputReplayAllowed: options.legacyFormInputReplayAllowed === true ||
          hasTrustedFormInputReplaySidecar(message, part),
      }) ?? result;
    });
  });
  return result;
}
