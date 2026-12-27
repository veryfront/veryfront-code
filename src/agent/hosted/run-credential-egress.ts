import { defineSchema } from "#veryfront/schemas/index.ts";
import { encodeBase64Bytes } from "#veryfront/utils/base64url.ts";
import { MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES } from "../conversation/run-event-limits.ts";
import type { ExecutorChannel, ExecutorOperationContext } from "../executor/channel.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import type { RunCredentialVault } from "./run-credential-vault.ts";
import { PermitSemaphore } from "#veryfront/utils/permit-semaphore.ts";
import { EXECUTOR_MAX_CONCURRENT_CALLS, EXECUTOR_MAX_FRAME_BYTES } from "../executor/protocol.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import { utf8ByteLength } from "#veryfront/utils/utf8-byte-length.ts";

/**
 * Largest request value, in encoded JSON bytes, that fits one executor request frame.
 * Reserves the worst-case protocol envelope the same way as the other executor payload
 * budgets: two 128-character binding strings at six JSON bytes per character, numeric
 * identities, request metadata and the four-byte frame prefix. Bodies are JSON-escaped
 * inside the frame, so a UTF-16 length limit is not a wire limit.
 */
export const RUN_CREDENTIAL_EGRESS_MAX_REQUEST_BYTES = EXECUTOR_MAX_FRAME_BYTES - 2048;

const BODY_CHUNK_CHARS = 32 * 1024;
const hostFetch = globalThis.fetch;
// Every UTF-16 unit encodes to at least one JSON byte, so the unit bound is only a cheap
// pre-check; the encoded byte budget below is the binding limit.
const requestSchema = defineSchema((v) =>
  v.object({
    routeId: v.string().min(1).max(128),
    body: v.string().max(RUN_CREDENTIAL_EGRESS_MAX_REQUEST_BYTES).optional(),
    bodyRef: v.object({
      id: v.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      bytes: v.number().int().positive().max(MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES),
    }).strict().optional(),
    stepKind: v.enum(["task-child-start", "workflow-node-start", "workflow-node-finish"] as const)
      .optional(),
    observationDigest: v.string().regex(/^[a-f0-9]{64}$/).optional(),
  }).strict()
);
const taskChildSchema = defineSchema((v) =>
  v.object({
    target: v.object({
      type: v.enum(["agent", "task", "workflow"] as const),
      id: v.string().min(1).max(512).regex(/^\S+$/),
    }).strict(),
    input: v.unknown(),
  }).strict()
);
const exceedsFrameBudget = (request: JsonValue) =>
  utf8ByteLength(privateJsonStringify(request), RUN_CREDENTIAL_EGRESS_MAX_REQUEST_BYTES) >
    RUN_CREDENTIAL_EGRESS_MAX_REQUEST_BYTES;
type Credential = "invocationToken" | "eventToken" | "inferenceToken" | "stopToken";
interface HostRoute {
  id: string;
  url: string;
  credential: Credential;
  method?: "GET" | "POST";
}
const unavailable = () => new Error("Run credential egress unavailable");

interface WriteRequest {
  body?: string;
  bodyRef?: { id: number; bytes: number };
  observationDigest?: string;
  stepKind?: string;
}

function taskChildRetryKey(request: WriteRequest): string {
  if (!request.observationDigest || request.stepKind || (!request.body && !request.bodyRef)) {
    throw unavailable();
  }
  return `task-child:${request.observationDigest}`;
}

// Schema snapshots share run.events but do not use an observation retry key.
function resolveRetryKey(route: HostRoute, request: WriteRequest): string | undefined {
  const append = route.method === "POST" && route.credential === "eventToken" &&
    (route.id === "run.events" || route.id === "run.embedding-contexts");
  if (request.bodyRef && request.body !== undefined) throw unavailable();
  if (route.id === "run.task-child") return taskChildRetryKey(request);
  if (request.bodyRef && !append) throw unavailable();
  if (request.stepKind !== undefined && (route.id !== "run.events" || !request.observationDigest)) {
    throw unavailable();
  }
  if (request.observationDigest === undefined) {
    if (route.id === "run.embedding-contexts") throw unavailable();
    return undefined;
  }
  if (!append || (request.body === undefined && !request.bodyRef)) throw unavailable();
  return `${request.stepKind ?? "project-runtime-observation"}:${request.observationDigest}`;
}

/** The channel enforces sequence and credit. Refuse truncated and oversized bodies before fetch. */
async function readAppendBody(
  stream: ExecutorChannel["stream"],
  ref: { id: number; bytes: number },
  signal: AbortSignal,
  timeoutMs: number,
) {
  let text = "";
  for await (const chunk of stream("project.run.event-body", ref.id, { signal, timeoutMs })) {
    signal.throwIfAborted();
    if (
      typeof chunk !== "string" || !chunk.length || chunk.length > BODY_CHUNK_CHARS ||
      text.length % BODY_CHUNK_CHARS !== 0 || text.length + chunk.length > ref.bytes
    ) throw unavailable();
    text += chunk;
  }
  signal.throwIfAborted();
  if (utf8ByteLength(text, ref.bytes) !== ref.bytes) throw unavailable();
  return text;
}

/**
 * Host-only reverse operation for fixed GET and JSON POST destinations. The authenticated
 * executor chooses a logical route, never a URL, method or header. Route admission
 * belongs to the project-free broker, not to project configuration or channel data.
 * Installed HTTPS runs use this operation for observations, child steps, schema capture and stop calls.
 */
export function createRunCredentialEgressOperation(options: {
  vault: RunCredentialVault;
  /** Only the broker can supply the signed task parent. */
  taskParent?: { projectId: string; canonicalRunId: string };
  stream?: ExecutorChannel["stream"];
  signal: AbortSignal;
  allowedOrigins: readonly string[];
  routes: readonly HostRoute[];
  fetch?: typeof globalThis.fetch;
}): {
  mode: "stream";
  handle(value: JsonValue, context: ExecutorOperationContext): AsyncIterable<JsonValue>;
} {
  const vault = options.vault, owner = options.signal, transport = options.fetch ?? hostFetch;
  const stream = options.stream;
  const taskParent = options.taskParent && { ...options.taskParent };
  // Serialize only reverse transfers. Waiting behind an upstream response would
  // block independent child admissions and mandatory parent observations.
  const readerPermit = new PermitSemaphore(1, { maxQueueSize: EXECUTOR_MAX_CONCURRENT_CALLS });
  async function pullBody(
    ref: { id: number; bytes: number },
    signal: AbortSignal,
    deadline: number,
  ) {
    if (!stream || !await readerPermit.tryAcquire(Infinity, { signal })) throw unavailable();
    try {
      signal.throwIfAborted();
      const remaining = Math.ceil(deadline - Date.now());
      if (remaining <= 0) throw unavailable();
      return await readAppendBody(stream, ref, signal, remaining);
    } finally {
      readerPermit.release();
    }
  }
  const origins = new Set(options.allowedOrigins.map((value) => {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.origin !== value) throw unavailable();
    return value;
  }));
  const routes = new Map<string, Readonly<HostRoute>>();
  if (!origins.size || options.routes.length > 64) throw unavailable();
  for (const route of options.routes) {
    const url = new URL(route.url);
    const { method = "POST" } = route;
    if (
      !/^[a-z][a-z0-9.-]{0,127}$/.test(route.id) || routes.has(route.id) ||
      (method !== "POST" && method !== "GET") ||
      (route.id === "run.task-child" && (!taskParent || method !== "POST" ||
        route.credential !== "invocationToken" || !url.pathname.endsWith("/runs") || url.search)) ||
      !origins.has(url.origin) || url.username || url.password || url.hash ||
      !["invocationToken", "eventToken", "inferenceToken", "stopToken"].includes(route.credential)
    ) throw unavailable();
    routes.set(route.id, Object.freeze({ ...route, url: url.href, method }));
  }
  return Object.freeze({
    mode: "stream" as const,
    async *handle(value: JsonValue, context: ExecutorOperationContext): AsyncIterable<JsonValue> {
      const request = requestSchema().safeParse(value);
      const route = request.success ? routes.get(request.data.routeId) : undefined;
      if (!request.success || !route || exceedsFrameBudget(request.data)) throw unavailable();
      if (route.method === "GET" && request.data.body !== undefined) throw unavailable();
      const retryKey = resolveRetryKey(route, request.data);
      const remaining = context.deadline - Date.now();
      if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 86_400_000) {
        throw unavailable();
      }
      const ref = request.data.bodyRef;
      const lifetime = new AbortController();
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      const cancelRead = () => {
        void reader?.cancel().catch(() => {});
      };
      let detachAbort = () => {};
      try {
        const signal = AbortSignal.any([
          owner,
          context.signal,
          lifetime.signal,
          vault.signalFor(context),
          AbortSignal.timeout(Math.ceil(remaining)),
        ]);
        signal.addEventListener("abort", cancelRead, { once: true });
        detachAbort = () => signal.removeEventListener("abort", cancelRead);
        signal.throwIfAborted();
        let body = ref ? await pullBody(ref, signal, context.deadline) : request.data.body;
        const taskChild = route.id === "run.task-child";
        if (taskChild) {
          if (!taskParent || !body) throw unavailable();
          const child = taskChildSchema().safeParse(JSON.parse(body));
          if (!child.success || child.data.input === undefined) throw unavailable();
          body = JSON.stringify({
            project_id: taskParent.projectId,
            parent_run_id: taskParent.canonicalRunId,
            target: child.data.target,
            input: child.data.input,
          });
        }
        // Some runtimes lose the credential mode on Request. Set it at the fetch boundary too.
        const policy = { credentials: "omit" } as const;
        const outbound = vault.withCredentials(context, (credentials) => {
          const token = credentials[route.credential];
          if (!token) throw unavailable();
          const headers = new Headers({ authorization: `Bearer ${token}` });
          if (route.method === "POST") headers.set("content-type", "application/json");
          if (retryKey !== undefined) headers.set("Idempotency-Key", retryKey);
          if (taskChild) headers.set("X-Veryfront-Run-Event-Token", credentials.eventToken);
          return new Request(route.url, {
            method: route.method,
            headers,
            body: route.method === "POST" ? body ?? "{}" : undefined,
            redirect: "error",
            ...policy,
            signal,
          });
        });
        const response = await transport(outbound, policy);
        // Enforce redirect refusal even for a host-supplied transport adapter.
        if (response.status >= 300 && response.status < 400 || response.redirected) {
          await response.body?.cancel();
          throw unavailable();
        }
        reader = response.body?.getReader();
        const assertActive = () => {
          signal.throwIfAborted();
          vault.withCredentials(context, () => {});
        };
        assertActive();
        yield {
          type: "head",
          status: response.status,
          contentType: response.headers.get("content-type"),
        };
        let bytes = 0;
        while (reader) {
          assertActive();
          const part = await reader.read();
          assertActive();
          if (part.done) break;
          bytes += part.value.byteLength;
          if (bytes > 32 * 1024 * 1024) throw unavailable();
          for (let offset = 0; offset < part.value.length; offset += 16 * 1024) {
            assertActive();
            yield {
              type: "data",
              base64: encodeBase64Bytes(part.value.subarray(offset, offset + 16 * 1024)),
            };
          }
        }
      } catch {
        throw unavailable();
      } finally {
        lifetime.abort();
        detachAbort();
        try {
          await reader?.cancel();
        } catch { /* Do not forward upstream errors or credential-bearing request objects. */ }
        reader?.releaseLock();
      }
    },
  });
}
