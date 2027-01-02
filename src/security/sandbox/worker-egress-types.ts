/**
 * Egress types that public modules refer to. They live apart from
 * `worker-egress-guard.ts` because its `Deno` types do not exist in the
 * published declarations.
 */

/** Resolves a host name to its addresses. */
export type ResolveWorkerHost = (hostname: string) => Promise<string[]>;

/** Fetch shape consumed by the worker egress guard. */
export type WorkerEgressFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

/** DNS-pinned transport seam used after the guard validates every address. */
export type WorkerEgressPinnedFetch = (
  url: URL,
  addresses: readonly string[],
  init: RequestInit,
  tls?: import("#veryfront/platform/compat/http/pinned-fetch.ts").PinnedFetchTlsOptions,
  onRequestDispatched?: () => void,
  assertBeforeSend?: () => void,
) => Promise<Response>;

/** Redirect hop whose guarded destination request returned a response. */
export interface WorkerEgressRedirect {
  status: number;
  fromUrl: URL;
  toUrl: URL;
}

/**
 * Names the approved tool call that a request to `target` is made inside, as the
 * value of its request header. Undefined when there is none to name.
 */
export type NameToolCall = (target: URL) => string | undefined;
