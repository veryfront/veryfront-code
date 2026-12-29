import {
  readEmbeddingCallDescriptor,
  selectRunEventAppendEndpoint,
} from "#veryfront/runtime/embedding-model-call-context.ts";
import { readModelCallCaptureWireReceipt } from "#veryfront/runtime/model-call-capture-receipt.ts";
import { createNativeExecutionSourceReader } from "./native-execution-source-http.ts";
import { isDeepStrictEqual } from "node:util";
import {
  getNativeRecoveryOwnershipReceiptSchema,
  type NativeRecoveryAdmission,
} from "./native-recovery-admission-schema.ts";
import { readBoundedJson } from "./recovery-http-response.ts";
import {
  bindHostedToolCallAdmissionWriter,
  createHostedRunEventWriterCapability,
} from "#veryfront/agent/hosted/child-run-event-writer-token.ts";
import {
  type AdmitExecutorToolCall,
  bindToolCallAdmissionOwner,
} from "#veryfront/runtime/tool-call-admission-dispatch.ts";
import { mapPrivateArray } from "#veryfront/security/private-array.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import { isPrivateConversationRunEvent } from "#veryfront/agent/conversation/private-run-event.ts";
import {
  isRecoveryAppendAcknowledgementLoss,
  readRecoveryAppendAcknowledgement,
} from "./recovery-append-acknowledgement.ts";
import type { RecoveryEventAppend } from "./managed-recovery-writer.ts";
import {
  assertNativeRequestProcessing,
  createNativeRequestInit,
} from "#veryfront/platform/compat/http/native-request-init.ts";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import { verifyNativeReleaseFiles } from "./verify-native-release-files.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import {
  getVerifiedControlPlaneNativeRecoveryAdmission,
  getVerifiedControlPlaneRecoveryAdmission,
  type VerifiedControlPlaneRequestClaims,
} from "./control-plane-auth.ts";
import {
  getRecoveryOwnershipReceiptSchema,
  type RecoveryAdmission,
} from "./recovery-admission-schema.ts";
import { MAX_RECOVERY_SUFFIX_SINGLE_ENTRY_PAGE_BYTES } from "./recovery-suffix.ts";
import { MAX_RECOVERY_SOURCE_RESPONSE_BYTES } from "./recovery-source-manifest.ts";

const NativeURL = URL;
const timeout = AbortSignal.timeout.bind(AbortSignal);
const privateCredentials = createPrivateWeakStore<
  object,
  Readonly<{
    invocation: string;
    terminal: string;
    source: string;
    writer?: string;
    admission: RecoveryAdmission | NativeRecoveryAdmission;
  }>
>();
function recoveryPath(
  admission: RecoveryAdmission | NativeRecoveryAdmission,
  resource: "ownership" | "events",
): string {
  const prefix = admission.version === 2 ? "native-recovery" : "recovery";
  return `/runs/${admission.identity.canonicalRunId}/runtime/${prefix}-${resource}`;
}

const readOwnershipReceipt = (
  admission: RecoveryAdmission | NativeRecoveryAdmission,
  value: unknown,
) =>
  admission.version === 2
    ? getNativeRecoveryOwnershipReceiptSchema().parse(value)
    : getRecoveryOwnershipReceiptSchema().parse(value);

const token = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 16_384 &&
  /^[\x21-\x7e]+$/.test(value);

/** Original signed-body credentials and original header only; no credential getter is exported. */
export function bindManagedRecoveryCredentials(
  claims: VerifiedControlPlaneRequestClaims,
  input: {
    authToken?: string;
    sourceAuthToken?: string;
    terminalToken: string | null;
    writerToken?: string | null;
  },
): void {
  const admission = getVerifiedControlPlaneNativeRecoveryAdmission(claims) ??
    getVerifiedControlPlaneRecoveryAdmission(claims);
  if (!admission) return;
  const source = input.sourceAuthToken ?? input.authToken;
  if (
    !token(input.authToken) || !token(input.terminalToken) || !token(source) ||
    (admission.version === 1 &&
      admission.identity.projectId !== admission.sourceBinding.projectId && !input.sourceAuthToken)
  ) {
    throw new Error("Managed recovery requires original paired and source credentials");
  }
  if (privateCredentials.get(claims)) throw new Error("Managed recovery credentials already bound");
  privateCredentials.set(
    claims,
    Object.freeze({
      invocation: input.authToken,
      terminal: input.terminalToken,
      source,
      ...(input.writerToken == null ? {} : { writer: input.writerToken }),
      admission,
    }),
  );
}

/** Capture a host-configured origin and transport once, before project evaluation. */
export function createManagedRecoveryHttpTransport(
  apiOrigin: string,
  fetcher?: typeof fetch,
) {
  const origin = new NativeURL(apiOrigin);
  if (
    origin.protocol !== "https:" || origin.username || origin.password || origin.search ||
    origin.hash || (origin.pathname !== "/" && origin.pathname !== "")
  ) {
    throw new Error("Managed recovery requires a trusted HTTPS API origin");
  }
  const nativeSourceReader = createNativeExecutionSourceReader(apiOrigin);
  const fetchCaptured = fetcher ?? createVeryfrontApiOriginBoundOutboundFetch(apiOrigin);
  const request = (path: string, headers: Record<string, string>) => {
    const init = createNativeRequestInit(undefined, {
      method: "GET",
      redirect: "error",
      signal: timeout(10_000),
      headers,
      cache: "no-store",
    });
    assertNativeRequestProcessing();
    return fetchCaptured(new NativeURL(path, origin), init);
  };
  const credentialsFor = (claims: VerifiedControlPlaneRequestClaims) => {
    const credentials = privateCredentials.get(claims);
    if (!credentials) throw new Error("Managed recovery credentials unavailable");
    return credentials;
  };
  return Object.freeze({
    async readNativeSource(
      claims: VerifiedControlPlaneRequestClaims,
      assertCurrent: () => Promise<void>,
    ) {
      const credentials = credentialsFor(claims);
      if (credentials.admission.version !== 2) {
        throw new Error("Native source requires native admission");
      }
      return await nativeSourceReader({
        claims,
        authToken: credentials.invocation,
        terminalToken: credentials.terminal,
        assertCurrent,
      });
    },
    async readRecoverySuffixPage(
      claims: VerifiedControlPlaneRequestClaims,
      input: {
        afterEventId: number;
        throughEventId: number;
        throughExternalSequence: number;
        limit: number;
      },
    ): Promise<unknown> {
      const credentials = credentialsFor(claims);
      for (
        const cursor of [input.afterEventId, input.throughEventId, input.throughExternalSequence]
      ) {
        if (!Number.isSafeInteger(cursor) || cursor < 0) {
          throw new Error("Managed recovery suffix cursor is invalid");
        }
      }
      if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100) {
        throw new Error("Managed recovery suffix page bound is invalid");
      }
      return await readBoundedJson(
        await request(
          recoveryPath(credentials.admission, "events") +
            `?after_event_id=${input.afterEventId}&through_event_id=${input.throughEventId}&through_external_sequence=${input.throughExternalSequence}&limit=${input.limit}`,
          {
            authorization: `Bearer ${credentials.invocation}`,
            "x-veryfront-run-terminal-token": credentials.terminal,
          },
        ),
        MAX_RECOVERY_SUFFIX_SINGLE_ENTRY_PAGE_BYTES,
      );
    },
    createToolAdmissionBinder(claims: VerifiedControlPlaneRequestClaims) {
      const credentials = credentialsFor(claims);
      if (!token(credentials.writer)) {
        throw new Error("Managed recovery original event writer is unavailable");
      }
      const identity = credentials.admission.identity;
      const capability = createHostedRunEventWriterCapability({
        apiUrl: apiOrigin,
        runId: identity.publicRunId,
        canonicalRunId: identity.canonicalRunId,
        runEventAppendToken: credentials.writer,
        fetch: fetchCaptured,
      });
      return (callback: AdmitExecutorToolCall) => {
        bindHostedToolCallAdmissionWriter(callback, {
          capability,
          expectedRunId: identity.publicRunId,
          projectId: identity.projectId,
        });
        bindToolCallAdmissionOwner(callback, {
          runId: identity.publicRunId,
          canonicalRunId: identity.canonicalRunId,
          projectId: identity.projectId,
        });
      };
    },
    async createEventAppender(
      claims: VerifiedControlPlaneRequestClaims,
    ): Promise<RecoveryEventAppend> {
      const credentials = credentialsFor(claims);
      const writer = credentials.writer;
      if (!token(writer)) throw new Error("Managed recovery original event writer is unavailable");
      const canonicalRunId = credentials.admission.identity.canonicalRunId;
      const initial = readOwnershipReceipt(
        credentials.admission,
        await readBoundedJson(
          await request(
            recoveryPath(credentials.admission, "ownership"),
            {
              authorization: `Bearer ${credentials.invocation}`,
              "x-veryfront-run-terminal-token": credentials.terminal,
            },
          ),
          65_536,
        ),
      );
      const admission = credentials.admission;
      if (
        initial.identity.projectId !== admission.identity.projectId ||
        initial.identity.canonicalRunId !== admission.identity.canonicalRunId ||
        initial.identity.publicRunId !== admission.identity.publicRunId ||
        initial.identity.agentId !== admission.identity.agentId ||
        initial.identity.threadId !== admission.identity.threadId ||
        initial.generation.workerId !== admission.generation.workerId ||
        initial.generation.dispatchNonce !== admission.generation.dispatchNonce ||
        initial.generation.transportRecoveryAttempt !==
          admission.generation.transportRecoveryAttempt ||
        (admission.version === 2 && (
          initial.version !== 2 || !isDeepStrictEqual(initial.source, admission.source) ||
          !isDeepStrictEqual(initial.physicalBinding, admission.physicalBinding)
        ))
      ) {
        throw new Error("Recovery event writer ownership receipt is foreign");
      }
      let eventCursor = initial.acknowledgedEventId;
      let externalCursor = initial.acknowledgedExternalSequence;
      let appendOutcomeUnknown = false;
      return async (event, occurrenceId, recoveryCheckpoint) => {
        if (appendOutcomeUnknown) {
          throw new Error("Recovery append outcome is unknown; original cursor remains unverified");
        }
        const appendEndpoint = selectRunEventAppendEndpoint([event]);
        const isPrivate = isPrivateConversationRunEvent(event);
        if (occurrenceId && event.type !== "TOOL_CALL_START") {
          throw new Error("Recovery occurrence lacks its original tool start");
        }
        const body = privateJsonStringify(
          {
            ...(isPrivate
              ? { expected_previous_event_id: eventCursor }
              : { expected_previous_external_event_sequence: externalCursor }),
            ...(occurrenceId
              ? { tool_call_starts: [{ occurrence_id: occurrenceId, event_index: 0 }] }
              : {}),
            events: [event],
            ...(recoveryCheckpoint ? { recovery_checkpoint: recoveryCheckpoint } : {}),
          },
          null,
          undefined,
          1_048_576,
        );
        const readAcknowledgement = async () => {
          for (let attempt = 0;; attempt++) {
            let response: Response;
            try {
              const init = createNativeRequestInit(undefined, {
                method: "POST",
                redirect: "error",
                signal: timeout(10_000),
                cache: "no-store",
                headers: {
                  authorization: `Bearer ${writer}`,
                  "content-type": "application/json",
                  "cache-control": "no-store",
                },
                body,
              });
              assertNativeRequestProcessing();
              appendOutcomeUnknown = true;
              response = await fetchCaptured(
                new NativeURL(`/runs/${canonicalRunId}/${appendEndpoint}`, origin),
                init,
              );
            } catch (error) {
              if (!occurrenceId || attempt !== 0) throw error;
              continue;
            }
            try {
              return await readRecoveryAppendAcknowledgement(
                response,
                canonicalRunId,
                isPrivate ? externalCursor : undefined,
              );
            } catch (error) {
              // Only an occurrence-bound tool start can replay the original
              // immutable append after an ambiguous acknowledgement loss.
              if (
                !occurrenceId || attempt !== 0 ||
                !isRecoveryAppendAcknowledgementLoss(error)
              ) throw error;
            }
          }
        };
        const acknowledgement = await readAcknowledgement();
        for (const capture of acknowledgement.model_call_captures ?? []) {
          if ((appendEndpoint === "embedding-contexts") !== ("kind" in capture)) {
            throw new Error("Recovery capture kind differs from its append endpoint");
          }
        }
        if (acknowledgement.acknowledged_event_ids?.length !== 1) {
          throw new Error("Recovery append lacks the exact accepted event row");
        }
        if (
          acknowledgement.latest_event_id < eventCursor ||
          acknowledgement.latest_external_event_sequence < externalCursor
        ) {
          throw new Error("Recovery append cursor regressed");
        }
        if (appendEndpoint === "embedding-contexts") {
          const captures = acknowledgement.model_call_captures;
          const capture = captures?.length === 1
            ? readModelCallCaptureWireReceipt(captures[0])
            : undefined;
          const embedding = readEmbeddingCallDescriptor(event.embedding);
          if (
            event.type !== "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" || event.kind !== "embedding" ||
            !capture || !("kind" in capture) || capture.kind !== "embedding" ||
            capture.projectId !== admission.identity.projectId ||
            capture.runId !== canonicalRunId || capture.modelCallId !== event.modelCallId ||
            !("requestSha256" in capture) || !embedding ||
            capture.requestSha256 !== embedding.requestSha256 ||
            capture.eventId !== String(acknowledgement.acknowledged_event_ids[0]) ||
            acknowledgement.latest_external_event_sequence !== externalCursor
          ) {
            throw new Error(
              "Recovery embedding capture acknowledgement differs; outcome is unknown",
            );
          }
        }
        eventCursor = acknowledgement.latest_event_id;
        externalCursor = acknowledgement.latest_external_event_sequence;
        appendOutcomeUnknown = false;
        return {
          eventId: acknowledgement.acknowledged_event_ids[0]!,
          ...(acknowledgement.recovery_checkpoint
            ? { recoveryCheckpoint: acknowledgement.recovery_checkpoint }
            : {}),
          externalSequence: externalCursor,
          toolAdmissions: acknowledgement.tool_call_admissions ?? [],
          modelCaptures: acknowledgement.model_call_captures
            ? mapPrivateArray(acknowledgement.model_call_captures, (capture) => ({
              eventId: capture.event_id,
              projectId: capture.project_id,
              runId: capture.run_id,
              modelCallId: capture.model_call_id,
              ...("kind" in capture
                ? { kind: capture.kind, requestSha256: capture.request_sha256 }
                : {}),
            }))
            : undefined,
        };
      };
    },
    readOwnership: async (claims: VerifiedControlPlaneRequestClaims) => {
      const credentials = credentialsFor(claims);
      const response = await request(
        recoveryPath(credentials.admission, "ownership"),
        {
          authorization: `Bearer ${credentials.invocation}`,
          "x-veryfront-run-terminal-token": credentials.terminal,
        },
      );
      return readOwnershipReceipt(credentials.admission, await readBoundedJson(response, 65_536));
    },
    listImmutableReleaseFiles: async (claims: VerifiedControlPlaneRequestClaims) => {
      const credentials = credentialsFor(claims);
      if (credentials.admission.version !== 1) {
        throw new Error("Native recovery cannot use release source routing");
      }
      const binding = credentials.admission.sourceBinding;
      const response = await request(
        `/projects/${binding.projectId}/releases/${binding.releaseId}/source-manifest?representation=native`,
        {
          authorization: `Bearer ${credentials.source}`,
        },
      );
      const rawManifest = await readBoundedJson(response, MAX_RECOVERY_SOURCE_RESPONSE_BYTES);
      const files = verifyNativeReleaseFiles(
        rawManifest,
        binding,
        credentials.admission.identity.sourceHash,
      );
      return { sourceBinding: binding, files };
    },
  });
}
