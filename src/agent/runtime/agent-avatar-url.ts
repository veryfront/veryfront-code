/**
 * Agent avatar URLs for surfaces whose readers cannot sign a project upload.
 *
 * A generated agent avatar is stored as a project upload, and its plain URL
 * only loads for someone who may read that project. Run events, the public
 * agent metadata routes and channel metadata reach readers who may not, so
 * before such a URL is sent it is exchanged for a short-lived signed URL
 * through the API's `GET /projects/{project}/uploads/{upload}/url`.
 *
 * - Only generated avatars (`assets/agents/{agent}/avatar-*.svg`) are signed.
 *   An uploaded picture, or any other URL, is sent unchanged.
 * - Only an avatar of the project the current credential belongs to is
 *   signed, and the credential is only ever sent to the configured API.
 * - When the exchange fails the avatar is left out, so the reader shows the
 *   agent's initials; the event or response itself never fails.
 * - Signed URLs are reused for a few minutes at most, well inside their
 *   lifetime.
 *
 * @module agent/runtime/agent-avatar-url
 */

import { getApiBaseUrlEnv, getApiTokenEnv } from "#veryfront/config/env.ts";
import { getEnvironmentConfig } from "#veryfront/config/environment-config.ts";
import {
  requireHostPrivateApiHttps,
  resolveHostOwnedApiBaseUrl,
} from "#veryfront/config/host-api-base.ts";
import { getHostSecret } from "#veryfront/platform/compat/process/env.ts";
import { getRuntimeRequestContext } from "#veryfront/platform/runtime-request-context.ts";
import { isValidIntegrationApiToken } from "#veryfront/integrations/integration-transport.ts";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import { getRuntimeUploadUrl, type RuntimeUploadUrlFetch } from "./upload-url-client.ts";

/** Lifetime asked of the API for a signed avatar URL. */
export const AGENT_AVATAR_SIGNED_URL_TTL_SECONDS = 30 * 60;
/** How long one signed URL is reused: a sixth of its lifetime. */
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 500;
/** A slow exchange must not hold up the start of a stream for long. */
const SIGN_TIMEOUT_MS = 2_000;

const GENERATED_AVATAR_PATH = /^assets\/agents\/[^/]+\/avatar-[^/]+\.svg$/;
const UPLOAD_PATH = /\/projects\/([^/]+)\/uploads\/([^/]+)$/;

/** A credential the runtime may use to ask the API to sign an upload. */
export interface AgentAvatarSigningCredential {
  apiUrl: string;
  authToken: string;
  /** References (slug and/or id) of the one project this credential may sign for. */
  projectReferences: readonly string[];
}

/** Options for {@link resolveAgentAvatarUrlForDelivery}. */
export interface ResolveAgentAvatarUrlOptions {
  /** Use this credential instead of the one of the current request or process. */
  credential?: AgentAvatarSigningCredential | null;
  fetch?: RuntimeUploadUrlFetch;
  now?: () => number;
}

type CacheEntry = { expiresAt: number; url: Promise<string | undefined> };
const cache = new Map<string, CacheEntry>();

let fetchForTests: RuntimeUploadUrlFetch | undefined;

/** Replace the signing transport, or restore it with `undefined`. For tests. */
export function __setAgentAvatarUrlFetchForTests(fetch: RuntimeUploadUrlFetch | undefined): void {
  fetchForTests = fetch;
}

/** Forget every cached signed URL. For tests. */
export function clearAgentAvatarUrlCache(): void {
  cache.clear();
}

/** The upload a generated avatar URL names, when it is one: its project reference and upload path. */
export function parseGeneratedAgentAvatarUrl(
  avatarUrl: string,
): { projectReference: string; uploadPath: string; origin: string } | null {
  let url: URL;
  try {
    url = new URL(avatarUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password || url.search || url.hash) return null;
  const match = UPLOAD_PATH.exec(url.pathname);
  if (!match) return null;
  let projectReference: string;
  let uploadPath: string;
  try {
    projectReference = decodeURIComponent(match[1]!);
    uploadPath = decodeURIComponent(match[2]!);
  } catch {
    return null;
  }
  if (!GENERATED_AVATAR_PATH.test(uploadPath)) return null;
  return { projectReference, uploadPath, origin: url.origin };
}

function originOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/**
 * The credential of the current request, or of a single-project process. A
 * multi-project process without a request credential has none.
 */
function resolveAmbientCredential(): AgentAvatarSigningCredential | null {
  const requestContext = getRuntimeRequestContext();
  if (requestContext) {
    const token = requestContext.token;
    if (!isValidIntegrationApiToken(token)) return null;
    const apiUrl = token === getHostSecret("VERYFRONT_API_TOKEN")
      ? requireHostPrivateApiHttps(resolveHostOwnedApiBaseUrl())
      : getApiBaseUrlEnv();
    return {
      apiUrl,
      authToken: token,
      projectReferences: [requestContext.projectSlug, requestContext.projectId].filter(
        (reference): reference is string => typeof reference === "string" && reference !== "",
      ),
    };
  }
  const config = getEnvironmentConfig();
  if (config.proxyMode) return null;
  const token = getApiTokenEnv();
  if (!isValidIntegrationApiToken(token) || !config.projectSlug) return null;
  return { apiUrl: getApiBaseUrlEnv(), authToken: token, projectReferences: [config.projectSlug] };
}

/** Whether the avatar URL is served by the API this runtime talks to. */
function isApiOrigin(origin: string, credential: AgentAvatarSigningCredential): boolean {
  const origins = [
    originOf(credential.apiUrl),
    originOf(getApiBaseUrlEnv()),
    originOf(getEnvironmentConfig().publicApiBaseUrl),
  ];
  return origins.includes(origin);
}

/**
 * The credential that may sign this avatar: one of the avatar's own project,
 * for the API the avatar is served by. None otherwise.
 */
function signingCredentialFor(
  avatar: { projectReference: string; origin: string },
  explicit: AgentAvatarSigningCredential | null | undefined,
): AgentAvatarSigningCredential | null {
  // `null` means "no credential", never "use the ambient one".
  if (explicit === null) return null;
  let credential: AgentAvatarSigningCredential | null;
  try {
    credential = explicit ?? resolveAmbientCredential();
  } catch {
    // No usable credential, for example a host API that is not HTTPS.
    return null;
  }
  if (!credential || !isApiOrigin(avatar.origin, credential)) return null;
  const reference = avatar.projectReference.toLowerCase();
  return credential.projectReferences.some((candidate) => candidate.toLowerCase() === reference)
    ? credential
    : null;
}

function rememberSignedUrl(key: string, entry: CacheEntry, now: number): void {
  if (cache.size >= CACHE_MAX_ENTRIES) {
    for (const [entryKey, cached] of cache) if (cached.expiresAt <= now) cache.delete(entryKey);
    // Still full: drop the oldest entry. Map iteration is in insertion order.
    if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  }
  cache.set(key, entry);
}

/**
 * The avatar URL to send to a reader who may not be able to read the agent's
 * project. See the module documentation for the rules.
 */
export async function resolveAgentAvatarUrlForDelivery(
  avatarUrl: string | undefined,
  options: ResolveAgentAvatarUrlOptions = {},
): Promise<string | undefined> {
  if (!avatarUrl) return undefined;
  const avatar = parseGeneratedAgentAvatarUrl(avatarUrl);
  if (!avatar) return avatarUrl;
  const credential = signingCredentialFor(avatar, options.credential);
  if (!credential) return avatarUrl;

  const now = (options.now ?? Date.now)();
  // Not keyed by credential: the entry is only served to a credential of the
  // project the avatar belongs to, and any such credential may read it. The
  // credential itself is never kept.
  const key = JSON.stringify([
    credential.apiUrl,
    avatar.projectReference.toLowerCase(),
    avatar.uploadPath,
  ]);
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) return await cached.url;

  const url = getRuntimeUploadUrl({
    apiUrl: credential.apiUrl,
    authToken: credential.authToken,
    projectId: avatar.projectReference,
    uploadId: avatar.uploadPath,
    ttlSeconds: AGENT_AVATAR_SIGNED_URL_TTL_SECONDS,
    timeoutMs: SIGN_TIMEOUT_MS,
    // The credential can be the host's own login, so it goes through the host
    // transport bound to the API origin, never a global `fetch` project code
    // could replace.
    fetch: options.fetch ?? fetchForTests ??
      createVeryfrontApiOriginBoundOutboundFetch(credential.apiUrl),
  }).then(
    (signed) => (/^https?:\/\//.test(signed) ? signed : undefined),
    () => undefined,
  );
  rememberSignedUrl(key, { expiresAt: now + CACHE_TTL_MS, url }, now);
  const signed = await url;
  // A failed exchange is not reused: the next event asks again.
  if (signed === undefined && cache.get(key)?.url === url) cache.delete(key);
  return signed;
}

/**
 * {@link resolveAgentAvatarUrlForDelivery} for a run event, whose wire
 * contract carries only an absolute web URL. Any other value is left out
 * rather than failing the event.
 */
export async function resolveAgentAvatarUrlForRunEvent(
  avatarUrl: string | undefined,
  options: ResolveAgentAvatarUrlOptions = {},
): Promise<string | undefined> {
  const delivered = await resolveAgentAvatarUrlForDelivery(avatarUrl, options);
  if (delivered === undefined) return undefined;
  try {
    const { protocol } = new URL(delivered);
    return protocol === "https:" || protocol === "http:" ? delivered : undefined;
  } catch {
    return undefined;
  }
}
