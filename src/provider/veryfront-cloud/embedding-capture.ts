import { DurableRunEventPersistenceError } from "#veryfront/agent/conversation/private-run-event.ts";
import { MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES } from "#veryfront/agent/conversation/run-event-limits.ts";
import {
  createNativeRequest,
  createNativeRequestInit,
} from "#veryfront/platform/compat/http/native-request-init.ts";
import { throwIfAbortSignalAborted } from "#veryfront/platform/compat/abort-signal.ts";
import {
  getGoogleEmbeddingUrl,
  getOpenAIEmbeddingUrl,
} from "#veryfront/provider/runtime-loader/provider-endpoints.ts";
import { buildEmbeddingCallDescriptor } from "#veryfront/runtime/embedding-model-call-context.ts";
import type { AgentRunEmbeddingCallContextEvent } from "#veryfront/runtime/model-call-context.ts";
import { readModelCallCaptureReceipt } from "#veryfront/runtime/model-call-capture-receipt.ts";
import { getActiveRunEventSinks } from "#veryfront/runtime/run-event-sink-context.ts";
import { getRuntimeObservationWriterBinding } from "#veryfront/runtime/runtime-observation-carrier.ts";
import { privateByteLength } from "#veryfront/security/private-bytes.ts";
import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";
import { encodePrivateText, privateTextToLowerCase } from "#veryfront/security/private-text.ts";
import { captureInheritedGetter } from "#veryfront/platform/compat/primordials/accessor.ts";
import { runWithVeryfrontCloudModelCallCapture } from "./context.ts";

const apply = Reflect.apply;
const nativeCrypto = crypto;
const randomUUID = nativeCrypto.randomUUID;
const text = Request.prototype.text;
// Resolved along the prototype chain, not read as own properties: a host
// that installs `class extends Request {}` as the global (what
// @hono/node-server's serve() does) leaves the native accessors one hop up.
const readMethod = captureInheritedGetter<string>(Request.prototype, "method", "Request");
const readUrl = captureInheritedGetter<string>(Request.prototype, "url", "Request");
const readSignal = captureInheritedGetter<AbortSignal>(Request.prototype, "signal", "Request");

/** Private transport boundary: one durable capture for each native embedding send. */
export function createVeryfrontCloudEmbeddingCaptureFetch(input: {
  provider: "google" | "openai";
  model: string;
  baseURL: string;
  captureRequired: boolean;
  /**
   * Record each send before dispatch. When false, sends go out without a
   * capture or a receipt, as for a send with no active writer. Defaults to true.
   */
  capture?: boolean;
  assertInferenceCredentialActive?: () => void;
  transport: typeof fetch;
}): typeof fetch {
  const { provider, model, baseURL, captureRequired, transport, assertInferenceCredentialActive } =
    input;
  const capture = input.capture !== false;
  const expectedURL = provider === "google"
    ? getGoogleEmbeddingUrl(baseURL, model)
    : getOpenAIEmbeddingUrl(baseURL);
  return async (requestInput, init) => {
    assertInferenceCredentialActive?.();
    const sinks = getActiveRunEventSinks();
    const mandatory = sinks.mandatory;
    const writer = getRuntimeObservationWriterBinding(mandatory);
    if (!capture || !writer || !mandatory) {
      if (capture && captureRequired) {
        throw new DurableRunEventPersistenceError(
          "Managed embedding capture requires an active writer",
        );
      }
      return runWithVeryfrontCloudModelCallCapture(
        { receipt: undefined, assertActive: () => assertInferenceCredentialActive?.() },
        () => transport(requestInput, init),
      );
    }
    writer.assertActive();
    // Copy the real native request before any asynchronous persistence can run.
    const request = createNativeRequest(requestInput, createNativeRequestInit(init));
    const abortSignal = readSignal(request);
    const assertActive = () => {
      throwIfAbortSignalAborted(abortSignal);
      writer.assertActive();
      assertInferenceCredentialActive?.();
    };
    assertActive();
    if (readMethod(request) !== "POST" || readUrl(request) !== expectedURL) {
      throw new DurableRunEventPersistenceError("Managed embedding capture route differs");
    }
    const body = await apply(text, request, []) as string;
    assertActive();
    const embedding = buildEmbeddingCallDescriptor(provider, model, body);
    const modelCallId = apply(randomUUID, nativeCrypto, []) as string;
    const event: AgentRunEmbeddingCallContextEvent = {
      type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
      kind: "embedding",
      modelCallId,
      model: { id: model, modelProvider: provider },
      embedding,
    };
    const serialized = privateJsonStringify(event);
    if (
      privateByteLength(encodePrivateText(serialized)) > MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES
    ) {
      throw new DurableRunEventPersistenceError(
        "Embedding capture exceeds its event payload limit",
      );
    }
    // Neither a sink mutation nor a caller mutation can alter the dispatched body.
    const acknowledgement = await runWithVeryfrontCloudModelCallCapture(
      { receipt: undefined, assertActive },
      () => mandatory(privateJsonParse(serialized)),
    );
    assertActive();
    const receipt = readModelCallCaptureReceipt(acknowledgement);
    if (
      !receipt || !("kind" in receipt) || receipt.kind !== "embedding" ||
      receipt.requestSha256 !== embedding.requestSha256 ||
      privateTextToLowerCase(receipt.modelCallId) !== privateTextToLowerCase(modelCallId) ||
      privateTextToLowerCase(receipt.runId) !==
        privateTextToLowerCase(writer.scope.canonicalRunId) ||
      privateTextToLowerCase(receipt.projectId) !== privateTextToLowerCase(writer.scope.projectId)
    ) {
      throw new DurableRunEventPersistenceError("Embedding capture receipt is missing or invalid");
    }
    if (sinks.public && sinks.public !== sinks.mandatory) {
      await sinks.public({
        type: "RUNTIME_EVENT_RECORDED",
        runtime: "veryfront",
        kind: "embedding_call_context",
        value: { provider, model, modelCallId, requestSha256: embedding.requestSha256 },
      });
    }
    assertActive();
    const outbound = createNativeRequest(request, createNativeRequestInit(undefined, { body }));
    return runWithVeryfrontCloudModelCallCapture(
      { receipt, assertActive },
      () => transport(outbound),
    );
  };
}
