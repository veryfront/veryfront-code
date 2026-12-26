import { defineSchema } from "#veryfront/schemas/index.ts";
import { encodeBase64Bytes } from "#veryfront/utils/base64url.ts";
import type { ExecutorOperationContext } from "../executor/channel.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import type { RunCredentialVault } from "./run-credential-vault.ts";
import { EXECUTOR_MAX_FRAME_BYTES } from "../executor/protocol.ts";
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

const hostFetch = globalThis.fetch;
// Every UTF-16 unit encodes to at least one JSON byte, so the unit bound is only a cheap
// pre-check; the encoded byte budget below is the binding limit.
const requestSchema = defineSchema((v) =>
  v.object({
    routeId: v.string().min(1).max(128),
    body: v.string().max(RUN_CREDENTIAL_EGRESS_MAX_REQUEST_BYTES).optional(),
    observationDigest: v.string().regex(/^[a-f0-9]{64}$/).optional(),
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

// Schema snapshots share run.events but do not use an observation retry key.
function resolveObservationKey(
  route: HostRoute,
  request: { body?: string; observationDigest?: string },
): string | undefined {
  if (request.observationDigest === undefined) {
    if (route.id === "run.embedding-contexts") throw unavailable();
    return undefined;
  }
  if (
    route.method !== "POST" || route.credential !== "eventToken" ||
    (route.id !== "run.events" && route.id !== "run.embedding-contexts") ||
    request.body === undefined
  ) throw unavailable();
  return `project-runtime-observation:${request.observationDigest}`;
}

/**
 * Host-only reverse operation for fixed GET and JSON POST destinations. The authenticated
 * executor chooses a logical route, never a URL, method or header. Route admission
 * belongs to the project-free broker, not to project configuration or channel data.
 * Installed HTTPS runs use this operation for stop polling and acknowledgements.
 */
export function createRunCredentialEgressOperation(options: {
  vault: RunCredentialVault;
  signal: AbortSignal;
  allowedOrigins: readonly string[];
  routes: readonly HostRoute[];
  fetch?: typeof globalThis.fetch;
}): {
  mode: "stream";
  handle(value: JsonValue, context: ExecutorOperationContext): AsyncIterable<JsonValue>;
} {
  const vault = options.vault, owner = options.signal, transport = options.fetch ?? hostFetch;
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
      const observationKey = resolveObservationKey(route, request.data);
      const remaining = context.deadline - Date.now();
      if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 86_400_000) {
        throw unavailable();
      }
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
        // Some runtimes lose the credential mode on Request. Set it at the fetch boundary too.
        const policy = { credentials: "omit" } as const;
        const outbound = vault.withCredentials(context, (credentials) => {
          const token = credentials[route.credential];
          if (!token) throw unavailable();
          const headers = new Headers({ authorization: `Bearer ${token}` });
          if (route.method === "POST") headers.set("content-type", "application/json");
          if (observationKey !== undefined) headers.set("Idempotency-Key", observationKey);
          return new Request(route.url, {
            method: route.method,
            headers,
            body: route.method === "POST" ? request.data.body ?? "{}" : undefined,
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
