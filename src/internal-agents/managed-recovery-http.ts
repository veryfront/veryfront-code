import {
  readEmbeddingCallDescriptor,
  selectRunEventAppendEndpoint,
} from "#veryfront/runtime/embedding-model-call-context.ts";
import { readModelCallCaptureWireReceipt } from "#veryfront/runtime/model-call-capture-receipt.ts";
import { chainPrivatePromise } from "#veryfront/security/private-promise.ts";
import {
  bindHostedToolCallAdmissionWriter,
  createHostedRunEventWriterCapability,
} from "#veryfront/agent/hosted/child-run-event-writer-token.ts";
import {
  type AdmitExecutorToolCall,
  bindToolCallAdmissionOwner,
} from "#veryfront/runtime/tool-call-admission-dispatch.ts";
import {
  mapPrivateArray,
  pushPrivateArray,
  somePrivateArray,
} from "#veryfront/security/private-array.ts";
import {
  privateByteLength,
  PrivateUint8Array,
  setPrivateBytes,
} from "#veryfront/security/private-bytes.ts";
import { createPrivateTextDecoder } from "#veryfront/security/private-text.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import { isPrivateConversationRunEvent } from "#veryfront/agent/conversation/private-run-event.ts";
import { readRecoveryAppendAcknowledgement } from "./recovery-append-acknowledgement.ts";
import type { RecoveryEventAppend } from "./managed-recovery-writer.ts";
import { cancelPrivateStream, getPrivateStreamReader } from "#veryfront/security/private-stream.ts";
import {
  assertNativeRequestProcessing,
  createNativeRequestInit,
} from "#veryfront/platform/compat/http/native-request-init.ts";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import { privateSha256Hex } from "#veryfront/security/private-sha256.ts";
import { testPrivateRegExp } from "#veryfront/security/private-regexp.ts";
import { Buffer } from "node:buffer";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import {
  getVerifiedControlPlaneRecoveryAdmission,
  type VerifiedControlPlaneRequestClaims,
} from "./control-plane-auth.ts";
import {
  getRecoveryOwnershipReceiptSchema,
  type RecoveryAdmission,
} from "./recovery-admission-schema.ts";
import { MAX_RECOVERY_SUFFIX_SINGLE_ENTRY_PAGE_BYTES } from "./recovery-suffix.ts";
import {
  assertOwnRecoveryBinaryContentType,
  createRecoverySourceManifest,
  MAX_RECOVERY_SOURCE_RESPONSE_BYTES,
} from "./recovery-source-manifest.ts";

const hasOwn = Object.hasOwn;
const defineProperty = Object.defineProperty;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const isArray = Array.isArray;
const ceil = Math.ceil;
const byteLength = Buffer.byteLength;
const NativeURL = URL;
const parseJson = JSON.parse;
const apply = Reflect.apply;
const responseBody = Object.getOwnPropertyDescriptor(Response.prototype, "body")!.get!;
const responseOk = Object.getOwnPropertyDescriptor(Response.prototype, "ok")!.get!;
const timeout = AbortSignal.timeout.bind(AbortSignal);
const privateCredentials = createPrivateWeakStore<
  object,
  Readonly<{
    invocation: string;
    terminal: string;
    source: string;
    writer?: string;
    admission: RecoveryAdmission;
  }>
>();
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
  const admission = getVerifiedControlPlaneRecoveryAdmission(claims);
  if (!admission) return;
  const source = input.sourceAuthToken ?? input.authToken;
  if (
    !token(input.authToken) || !token(input.terminalToken) || !token(source) ||
    (admission.identity.projectId !== admission.sourceBinding.projectId && !input.sourceAuthToken)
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

const getLegacyManifestSchema = defineSchema((v) =>
  v.object({
    project_id: v.string().uuid(),
    release_id: v.string().uuid(),
    manifest_version: v.literal(1),
    manifest_hash: v.string().refine((value) => testPrivateRegExp(/^[a-f0-9]{64}$/, value)),
    file_count: v.number().int().min(0).max(10_000),
    total_bytes: v.number().int().min(0).max(64 * 1024 * 1024),
    files: v.array(
      v.object({
        version_id: v.string().uuid(),
        path: v.string().min(1).max(1_024),
        entity_type: v.enum(["page", "component", "function", "virtual_file"]),
        content_hash: v.string().refine((value) => testPrivateRegExp(/^[a-f0-9]{64}$/, value)),
        byte_size: v.number().int().min(0).max(8 * 1024 * 1024),
        content: v.string(),
      }).strict(),
    ).max(10_000),
  }).strict()
);

const getNativeManifestSchema = defineSchema((v) => {
  const identity = {
    version_id: v.string().uuid(),
    path: v.string().min(1).max(1_024),
    entity_type: v.enum(["page", "component", "function", "virtual_file"]),
    content_hash: v.string().refine((value) => testPrivateRegExp(/^[a-f0-9]{64}$/, value)),
    byte_size: v.number().int().min(0).max(8 * 1024 * 1024),
  };
  return v.object({
    project_id: v.string().uuid(),
    release_id: v.string().uuid(),
    manifest_version: v.literal(2),
    manifest_hash: v.string().refine((value) => testPrivateRegExp(/^[a-f0-9]{64}$/, value)),
    file_count: v.number().int().min(0).max(10_000),
    total_bytes: v.number().int().min(0).max(64 * 1024 * 1024),
    files: v.array(v.discriminatedUnion("kind", [
      v.object({ ...identity, kind: v.literal("text"), content: v.string() }).strict(),
      v.object({
        ...identity,
        kind: v.literal("binary"),
        content_base64: v.string().max(4 * ceil(8 * 1024 * 1024 / 3)),
        content_type: v.string().min(1).max(200).refine((value) =>
          testPrivateRegExp(/^[\x20-\x7e]+$/, value)
        ),
      }).strict(),
    ])).min(1).max(10_000).refine(
      (files) => somePrivateArray(files, (file) => file.kind === "binary"),
      "Native version two requires binary source membership",
    ),
  }).strict();
});
const getManifestSchema = defineSchema((v) =>
  v.union([getLegacyManifestSchema(), getNativeManifestSchema()])
);

async function readBoundedJson(response: Response, maximum: number): Promise<unknown> {
  const body: ReadableStream<Uint8Array> | null = apply(responseBody, response, []);
  if (!apply(responseOk, response, []) || !body) {
    if (body) await chainPrivatePromise(cancelPrivateStream(body), () => {}, () => {});
    throw new Error("Managed recovery authority request failed");
  }
  const reader = getPrivateStreamReader(body);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      size += privateByteLength(result.value);
      if (size > maximum) throw new Error("Managed recovery authority response exceeds its bound");
      pushPrivateArray(chunks, result.value);
    }
    const bytes = new PrivateUint8Array(size);
    let offset = 0;
    for (let index = 0; index < chunks.length; index++) {
      const chunk = chunks[index]!;
      setPrivateBytes(bytes, chunk, offset);
      offset += privateByteLength(chunk);
    }
    return parseJson(createPrivateTextDecoder("utf-8", { fatal: true }).decode(bytes));
  } finally {
    await chainPrivatePromise(reader.cancel(), () => {}, () => {});
    reader.releaseLock();
  }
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
          `/runs/${credentials.admission.identity.canonicalRunId}/runtime/recovery-events` +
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
      const initial = getRecoveryOwnershipReceiptSchema().parse(
        await readBoundedJson(
          await request(
            `/runs/${canonicalRunId}/runtime/recovery-ownership`,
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
          admission.generation.transportRecoveryAttempt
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
        const response = await fetchCaptured(
          new NativeURL(`/runs/${canonicalRunId}/${appendEndpoint}`, origin),
          init,
        );
        const acknowledgement = await readRecoveryAppendAcknowledgement(
          response,
          canonicalRunId,
          isPrivate ? externalCursor : undefined,
        );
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
        `/runs/${credentials.admission.identity.canonicalRunId}/runtime/recovery-ownership`,
        {
          authorization: `Bearer ${credentials.invocation}`,
          "x-veryfront-run-terminal-token": credentials.terminal,
        },
      );
      return getRecoveryOwnershipReceiptSchema().parse(await readBoundedJson(response, 65_536));
    },
    listImmutableReleaseFiles: async (claims: VerifiedControlPlaneRequestClaims) => {
      const credentials = credentialsFor(claims);
      const binding = credentials.admission.sourceBinding;
      const response = await request(
        `/projects/${binding.projectId}/releases/${binding.releaseId}/source-manifest?representation=native`,
        {
          authorization: `Bearer ${credentials.source}`,
        },
      );
      const rawManifest = await readBoundedJson(response, MAX_RECOVERY_SOURCE_RESPONSE_BYTES);
      if (typeof rawManifest !== "object" || rawManifest === null) {
        throw new Error("Managed recovery release manifest must be an object");
      }
      const versionDescriptor = getOwnPropertyDescriptor(rawManifest, "manifest_version");
      const filesDescriptor = getOwnPropertyDescriptor(rawManifest, "files");
      if (
        !versionDescriptor || !hasOwn(versionDescriptor, "value") ||
        !filesDescriptor || !hasOwn(filesDescriptor, "value")
      ) throw new Error("Managed recovery manifest requires its own version and files");
      const rawVersion: unknown = versionDescriptor.value;
      const rawFiles: unknown = filesDescriptor.value;
      if (!isArray(rawFiles)) throw new Error("Managed recovery release files must be an array");
      const rawContentTypes = mapPrivateArray(rawFiles, (file) => {
        if (
          rawVersion === 2 &&
          (typeof file !== "object" || file === null || !hasOwn(file, "kind"))
        ) throw new Error("Native recovery source requires its own discriminator");
        return assertOwnRecoveryBinaryContentType(file, "content_type");
      });
      const manifest = getManifestSchema().parse(rawManifest);
      defineProperty(manifest, "manifest_version", { value: rawVersion, enumerable: true });
      // These are strict, transform-free schemas over privately parsed JSON data.
      // Preserve the validated own collection if a prototype getter swallowed Zod's assignment.
      defineProperty(manifest, "files", { value: rawFiles, enumerable: true });
      if (manifest.manifest_version === 2) {
        mapPrivateArray(manifest.files, (file, index) => {
          if (file.kind === "binary") {
            defineProperty(file, "content_type", {
              value: rawContentTypes[index],
              enumerable: true,
            });
          }
        });
      }
      const verifyText = (file: { content: string; byte_size: number; content_hash: string }) => {
        if (
          byteLength(file.content, "utf8") !== file.byte_size ||
          privateSha256Hex(file.content) !== file.content_hash
        ) throw new Error("Managed recovery release file integrity failed");
      };
      const files = manifest.manifest_version === 1
        ? mapPrivateArray(manifest.files, (file) => {
          verifyText(file);
          return { path: file.path, entityType: file.entity_type, content: file.content };
        })
        : mapPrivateArray(manifest.files, (file) => {
          if (file.kind === "text") {
            verifyText(file);
            return {
              kind: file.kind,
              path: file.path,
              entityType: file.entity_type,
              content: file.content,
            };
          }
          return {
            kind: file.kind,
            path: file.path,
            entityType: file.entity_type,
            contentBase64: file.content_base64,
            contentType: file.content_type,
            contentHash: file.content_hash,
            byteSize: file.byte_size,
          };
        });
      const computed = createRecoverySourceManifest(files);
      if (
        manifest.project_id !== binding.projectId || manifest.release_id !== binding.releaseId ||
        manifest.manifest_version !== computed.version ||
        manifest.manifest_hash !== computed.hash || manifest.file_count !== computed.fileCount ||
        manifest.total_bytes !== computed.totalBytes ||
        computed.hash !== credentials.admission.identity.sourceHash
      ) {
        throw new Error("Managed recovery release manifest binding failed");
      }
      return { sourceBinding: binding, files };
    },
  });
}
