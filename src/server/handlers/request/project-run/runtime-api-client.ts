import { API_CLIENT_ERROR, INVALID_ARGUMENT } from "#veryfront/errors";
import { createNativeRequestInit } from "#veryfront/platform/compat/http/native-request-init.ts";
import {
  createVeryfrontApiDownloadOutboundFetch,
  createVeryfrontApiOriginBoundOutboundFetch,
} from "#veryfront/security/http/outbound-fetch.ts";
import type { HandlerContext } from "../../types.ts";
import {
  classifyRuntimeOwnershipProbeApiResponse,
  type RuntimeOwnershipProbeAuthoritySurface,
} from "../project-run-runtime-ownership-probe.ts";
import { isRuntimeFileMutationRequest } from "../runtime-file-mutation-authority.ts";
import { getOwnDataProperty } from "./own-config.ts";
import { getRuntimeApiToken, resolveRunApiBaseUrl } from "./run-credentials.ts";

const ReflectApply = Reflect.apply;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ResponsePrototypeJson = Response.prototype.json;
const ResponseStatusGetter = ObjectGetOwnPropertyDescriptor(Response.prototype, "status")!.get!;
const ResponseOkGetter = ObjectGetOwnPropertyDescriptor(Response.prototype, "ok")!.get!;
const StringPrototypeTrim = String.prototype.trim;
const StringPrototypeIndexOf = String.prototype.indexOf;
const StringPrototypeSlice = String.prototype.slice;
const StringPrototypeToLowerCase = String.prototype.toLowerCase;
// Capture before project code can replace the process-wide serializer.
const capturedArtifactJsonStringify = JSON.stringify.bind(JSON);

export interface RuntimeApiClient {
  putBytes<T>(
    path: string,
    bytes: Uint8Array,
    headers: Record<string, string>,
    options?: { signal?: AbortSignal },
  ): Promise<T>;
  postRaw<T>(
    path: string,
    body: string,
    options?: { signal?: AbortSignal; idempotencyKey?: string },
  ): Promise<T>;
  getStream(path: string, options?: { signal?: AbortSignal }): Promise<ReadableStream<Uint8Array>>;
  get<T>(
    path: string,
    params?: Record<string, string>,
    options?: { signal?: AbortSignal },
  ): Promise<T>;
  post<T>(path: string, body?: unknown, options?: { signal?: AbortSignal }): Promise<T>;
  put<T>(
    path: string,
    body?: unknown,
    options?: {
      signal?: AbortSignal;
      params?: Record<string, string>;
      retryPolicy?: "default" | "none";
    },
  ): Promise<T>;
  patch<T>(path: string, body?: unknown): Promise<T>;
  delete<T>(path: string): Promise<T>;
}

function requireCanonicalWriterHttps(apiUrl: string): string {
  const scheme = ReflectApply(StringPrototypeSlice, apiUrl, [0, 8]) as string;
  if (ReflectApply(StringPrototypeToLowerCase, scheme, []) !== "https://") {
    throw new TypeError("The knowledge writer credential requires an HTTPS API endpoint");
  }
  return apiUrl;
}

const KNOWLEDGE_ASSET_ROUTE = "/knowledge/assets/";

/**
 * A binary write targets one knowledge asset, and its path reaches the API as
 * written. A path that URL parsing would rewrite is not sent.
 */
function isKnowledgeAssetWritePath(apiUrl: string, path: string): boolean {
  if (!isRuntimeFileMutationRequest("PUT", path)) return false;
  const projectEnd = ReflectApply(StringPrototypeIndexOf, path, [
    "/",
    "/projects/".length,
  ]) as number;
  const route = ReflectApply(StringPrototypeSlice, path, [
    projectEnd,
    projectEnd + KNOWLEDGE_ASSET_ROUTE.length,
  ]) as string;
  if (projectEnd < 0 || route !== KNOWLEDGE_ASSET_ROUTE) return false;
  const queryStart = ReflectApply(StringPrototypeIndexOf, path, ["?"]) as number;
  const pathname = queryStart < 0
    ? path
    : ReflectApply(StringPrototypeSlice, path, [0, queryStart]) as string;
  let sentPathname: string;
  try {
    sentPathname = new URL(`${apiUrl}${path}`).pathname;
  } catch {
    return false;
  }
  return ReflectApply(StringPrototypeSlice, sentPathname, [-pathname.length]) === pathname;
}

/** How far a runtime API client's credentials reach. */
export interface RuntimeApiClientAuthority {
  /** The client may carry the current-attempt writer credential. */
  canonicalWriterAuthority?: boolean;
  retainedWriterToken?: string;
  retainedBearerToken?: string;
  /** The writer credential also admits a child run (`POST /runs`). */
  retainedChildWriterAuthority?: boolean;
  authoritySurface?: RuntimeOwnershipProbeAuthoritySurface;
}

interface RuntimeApiRequest {
  body?: unknown;
  params?: Record<string, string>;
  signal?: AbortSignal;
  retainedWireBody?: string;
  retainedIdempotencyKey?: string;
  raw?: { bytes: Uint8Array; headers: Record<string, string> };
}

function ownOption(record: object, key: string): unknown {
  return getOwnDataProperty(record as Record<string, unknown>, key);
}

export function createRuntimeApiClient(
  req: Request,
  ctx: HandlerContext,
  defaultSignal?: AbortSignal,
  authority: RuntimeApiClientAuthority = {},
): RuntimeApiClient {
  // Project code shares this process and can define these names on
  // Object.prototype, so only the caller's own data properties count.
  const canonicalWriterAuthority = ownOption(authority, "canonicalWriterAuthority") === true;
  const retainedWriterToken = ownOption(authority, "retainedWriterToken") as string | undefined;
  const retainedBearerToken = ownOption(authority, "retainedBearerToken") as string | undefined;
  const retainedChildWriterAuthority =
    ownOption(authority, "retainedChildWriterAuthority") === true;
  const authoritySurface = (ownOption(authority, "authoritySurface") as
    | RuntimeOwnershipProbeAuthoritySurface
    | undefined) ??
    "current-generation";
  // Every client uses the host-owned API origin; project env files cannot
  // select it. A client that may carry the current-attempt writer credential
  // also requires HTTPS: a boot-configured HTTP API origin does not extend to
  // that credential.
  const apiUrl = canonicalWriterAuthority
    ? requireCanonicalWriterHttps(resolveRunApiBaseUrl())
    : resolveRunApiBaseUrl();
  const token = retainedBearerToken ?? getRuntimeApiToken(req, ctx);
  // The execution request no longer carries the event token; it is retained
  // by the handler and passed in explicitly.
  const writerToken = canonicalWriterAuthority ? retainedWriterToken ?? null : null;
  if (!token) {
    throw INVALID_ARGUMENT.create({ detail: "Missing project runtime API token" });
  }
  // Not the global fetch, which project code loaded for the run can replace.
  const send = createVeryfrontApiOriginBoundOutboundFetch(apiUrl);
  const download = createVeryfrontApiDownloadOutboundFetch(apiUrl);

  function requestBody(request: RuntimeApiRequest): BodyInit | undefined {
    const body = ownOption(request, "body");
    const retainedWireBody = ownOption(request, "retainedWireBody") as string | undefined;
    const raw = ownOption(request, "raw") as RuntimeApiRequest["raw"];
    if (raw) return new Uint8Array(raw.bytes);
    if (retainedWireBody !== undefined) return retainedWireBody;
    return body === undefined ? undefined : capturedArtifactJsonStringify(body);
  }

  async function requestJson<T>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    request: RuntimeApiRequest = {},
  ): Promise<T> {
    const params = ownOption(request, "params") as Record<string, string> | undefined;
    const retainedIdempotencyKey = ownOption(request, "retainedIdempotencyKey") as
      | string
      | undefined;
    const raw = ownOption(request, "raw") as RuntimeApiRequest["raw"];
    const signal = (ownOption(request, "signal") as AbortSignal | undefined) ?? defaultSignal;
    const url = new URL(`${apiUrl}${path}`);
    for (const [key, value] of Object.entries(params ?? {})) {
      url.searchParams.set(key, value);
    }

    const canonicalMutation = isRuntimeFileMutationRequest(method, path);
    const response = await send(
      url.toString(),
      createNativeRequestInit(undefined, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          ...raw?.headers,
          "Content-Type": raw ? "application/octet-stream" : "application/json",
          ...(retainedIdempotencyKey ? { "Idempotency-Key": retainedIdempotencyKey } : {}),
          ...(writerToken &&
              (canonicalMutation ||
                (retainedChildWriterAuthority && method === "POST" && path === "/runs"))
            ? { "X-Veryfront-Run-Event-Token": writerToken }
            : {}),
        },
        body: requestBody(request),
        ...(raw ? { redirect: "error" } : {}),
        signal,
      }),
    );

    if (!ReflectApply(ResponseOkGetter, response, [])) {
      const status = ReflectApply(ResponseStatusGetter, response, []) as number;
      const error = API_CLIENT_ERROR.create({
        detail: `Veryfront API request failed: ${status} ${response.statusText}`,
        status,
      });
      throw await classifyRuntimeOwnershipProbeApiResponse(response, error, authoritySurface);
    }

    if (ReflectApply(ResponseStatusGetter, response, []) === 204) return undefined as T;

    // Project code shares this process and can replace Response.prototype.json; probe
    // readbacks and other API results are parsed with the reader captured at load.
    return await ReflectApply(ResponsePrototypeJson, response, []) as T;
  }

  return {
    putBytes<T>(
      path: string,
      bytes: Uint8Array,
      headers: Record<string, string>,
      options?: { signal?: AbortSignal },
    ): Promise<T> {
      if (!isKnowledgeAssetWritePath(apiUrl, path)) {
        throw INVALID_ARGUMENT.create({
          detail: "Binary writes require a scoped knowledge asset endpoint",
        });
      }
      return requestJson<T>("PUT", path, { signal: options?.signal, raw: { bytes, headers } });
    },
    postRaw<T>(
      path: string,
      body: string,
      options?: { signal?: AbortSignal; idempotencyKey?: string },
    ): Promise<T> {
      return requestJson<T>("POST", path, {
        signal: options?.signal,
        retainedWireBody: body,
        retainedIdempotencyKey: options?.idempotencyKey,
      });
    },
    async getStream(
      path: string,
      options?: { signal?: AbortSignal },
    ): Promise<ReadableStream<Uint8Array>> {
      const response = await download(
        `${apiUrl}${path}`,
        createNativeRequestInit(undefined, {
          method: "GET",
          redirect: "error",
          signal: options?.signal ?? defaultSignal,
          headers: { Authorization: `Bearer ${token}`, Accept: "application/octet-stream" },
        }),
      );
      const contentType = response.headers.get("content-type");
      let mimeType: string | undefined;
      if (contentType !== null) {
        const separator = ReflectApply(StringPrototypeIndexOf, contentType, [";"]) as number;
        const bareType = separator < 0
          ? contentType
          : ReflectApply(StringPrototypeSlice, contentType, [0, separator]) as string;
        const trimmedType = ReflectApply(StringPrototypeTrim, bareType, []) as string;
        mimeType = ReflectApply(StringPrototypeToLowerCase, trimmedType, []) as string;
      }
      if (!response.ok || !response.body || mimeType !== "application/octet-stream") {
        await response.body?.cancel();
        throw API_CLIENT_ERROR.create({
          detail: `Veryfront API upload download failed: ${response.status}`,
        });
      }
      return response.body;
    },
    get<T>(
      path: string,
      params?: Record<string, string>,
      options?: { signal?: AbortSignal },
    ): Promise<T> {
      return requestJson<T>("GET", path, { params, signal: options?.signal });
    },
    post<T>(path: string, body?: unknown, options?: { signal?: AbortSignal }): Promise<T> {
      return requestJson<T>("POST", path, { body, signal: options?.signal });
    },
    put<T>(
      path: string,
      body?: unknown,
      options?: { signal?: AbortSignal; params?: Record<string, string> },
    ): Promise<T> {
      return requestJson<T>("PUT", path, {
        body,
        params: options?.params,
        signal: options?.signal,
      });
    },
    patch<T>(path: string, body?: unknown): Promise<T> {
      return requestJson<T>("PATCH", path, { body });
    },
    delete<T>(path: string): Promise<T> {
      return requestJson<T>("DELETE", path);
    },
  };
}
