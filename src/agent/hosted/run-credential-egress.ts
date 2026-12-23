import { defineSchema } from "#veryfront/schemas/index.ts";
import { encodeBase64Bytes } from "#veryfront/utils/base64url.ts";
import type { ExecutorOperationContext } from "../executor/channel.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import type { RunCredentialVault } from "./run-credential-vault.ts";

const hostFetch = globalThis.fetch;
const requestSchema = defineSchema((v) =>
  v.object({
    routeId: v.string().min(1).max(128),
    body: v.string().max(1_048_576).optional(),
  }).strict()
);
type Credential = "invocationToken" | "eventToken" | "inferenceToken" | "stopToken";
interface HostRoute {
  id: string;
  url: string;
  credential: Credential;
}
const unavailable = () => new Error("Run credential egress unavailable");

/**
 * Host-only reverse operation for fixed JSON POST destinations. The authenticated
 * executor chooses a logical route, never a URL, method or header. Route admission
 * belongs to the project-free broker, not to project configuration or channel data.
 * This component does not activate the hop or remove legacy context credentials.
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
    if (
      !/^[a-z][a-z0-9.-]{0,127}$/.test(route.id) || routes.has(route.id) ||
      !origins.has(url.origin) || url.username || url.password || url.hash ||
      !["invocationToken", "eventToken", "inferenceToken", "stopToken"].includes(route.credential)
    ) throw unavailable();
    routes.set(route.id, Object.freeze({ ...route, url: url.href }));
  }
  return Object.freeze({
    mode: "stream" as const,
    async *handle(value: JsonValue, context: ExecutorOperationContext): AsyncIterable<JsonValue> {
      const request = requestSchema().safeParse(value);
      const route = request.success ? routes.get(request.data.routeId) : undefined;
      if (!request.success || !route) throw unavailable();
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
        const outbound = vault.withCredentials(context, (credentials) => {
          const token = credentials[route.credential];
          if (!token) throw unavailable();
          return new Request(route.url, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: request.data.body ?? "{}",
            redirect: "error",
            credentials: "omit",
            signal,
          });
        });
        const response = await transport(outbound);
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
