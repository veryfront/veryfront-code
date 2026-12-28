import type { RuntimeAgentConfig } from "#veryfront/agent/runtime-agent-config.ts";
import { snapshotRunSchemaPair } from "#veryfront/schemas/schema-identity.ts";
import { resolveAgentAvatarUrlForDelivery } from "#veryfront/agent/runtime/agent-avatar-url.ts";
import { SECURITY_VIOLATION } from "#veryfront/errors";
import { createPrivateTextDecoder, encodePrivateText } from "#veryfront/security/private-text.ts";
import type { Agent } from "#veryfront/agent/types.ts";
import { readAgentSharingSnapshot } from "#veryfront/agent/sharing-snapshot.ts";
import { discoveredAgentSources } from "#veryfront/discovery/agent-sources.ts";
import type { DiscoveryResult } from "#veryfront/discovery";
import type { HandlerContext } from "#veryfront/types/server.ts";
import { skillRegistry } from "#veryfront/skill/registry.ts";
import { promptRegistry } from "#veryfront/prompt/registry.ts";
import { agentLogger } from "#veryfront/utils/logger/index.ts";
import { privateJsonParse } from "#veryfront/security/private-json.ts";
import {
  privateByteLength,
  PrivateUint8Array,
  setPrivateBytes,
} from "#veryfront/security/private-bytes.ts";
import { defineSchema, lazySchema } from "#veryfront/schemas/index.ts";
import type { InferSchema, Schema, SchemaValidator } from "#veryfront/extensions/schema/index.ts";
import {
  CONTROL_PLANE_RUN_OPERATION_PATH,
  CONTROL_PLANE_RUN_PATH,
} from "#veryfront/channels/control-plane-routes.ts";

const SIGNATURE_SKEW_SECONDS = 5;
const MAX_SIGNATURE_JWS_CODE_UNITS = 16 * 1024;
const MAX_SIGNATURE_PUBLIC_KEY_CODE_UNITS = 8 * 1024;
const MAX_SIGNED_REQUEST_METHOD_CODE_UNITS = 32;
const MAX_SIGNED_REQUEST_PATH_CODE_UNITS = 4 * 1024;
const SIGNED_REQUEST_PATH_BASE = "https://control-plane.invalid";
const SIGNED_REQUEST_METHOD_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Z]+$/u;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const SafeURL = URL;
const apply = Reflect.apply;
const stringIndexOf = String.prototype.indexOf;
const stringSlice = String.prototype.slice;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringFromCharCode = String.fromCharCode;
const regexExec = RegExp.prototype.exec;
const arrayIsArray = Array.isArray;
const numberIsInteger = Number.isInteger;
const numberIsSafeInteger = Number.isSafeInteger;
const dateNow = Date.now;
const floor = Math.floor;
const nativeAtob = atob;
const nativeBtoa = btoa;
const NativeArrayBuffer = ArrayBuffer;
const urlOrigin = ObjectGetOwnPropertyDescriptor(SafeURL.prototype, "origin")!.get!;
const urlPathname = ObjectGetOwnPropertyDescriptor(SafeURL.prototype, "pathname")!.get!;
const urlSearch = ObjectGetOwnPropertyDescriptor(SafeURL.prototype, "search")!.get!;
const urlHash = ObjectGetOwnPropertyDescriptor(SafeURL.prototype, "hash")!.get!;
const pemWhitespace = /\s/u;
// Verification remains host-owned after project modules run in this process.
const hostSubtle = crypto.subtle;
const hostDigest = hostSubtle.digest.bind(hostSubtle);
const hostVerify = hostSubtle.verify.bind(hostSubtle);
const hostImportKey = hostSubtle.importKey.bind(hostSubtle);

/** Shared control plane agents list path value. */
export const CONTROL_PLANE_AGENTS_LIST_PATH = "/api/control-plane/agents/list";
/** Host-owned metadata; this operation never discovers or evaluates project code. */
export const CONTROL_PLANE_RUNTIME_CAPABILITIES_PATH = "/api/control-plane/runtime/capabilities";

export function isControlPlaneRuntimeCapabilitiesRequest(
  method: string,
  pathname: string | undefined,
): boolean {
  return method.toUpperCase() === "POST" && pathname === CONTROL_PLANE_RUNTIME_CAPABILITIES_PATH;
}
/** Shared control plane runs path prefix value. */
export const CONTROL_PLANE_RUNS_PATH_PREFIX = "/api/control-plane/runs/";
/** Shared control plane run stream path value. */
export const CONTROL_PLANE_RUN_STREAM_PATH = "/api/control-plane/runs/:runId/stream";

const CONTROL_PLANE_RUN_ID_PATH_SEGMENT = "[^/]+";
const CONTROL_PLANE_RUNS_REGEX_PREFIX = CONTROL_PLANE_RUNS_PATH_PREFIX.replaceAll("/", "\\/");

/** Request header the control plane carries its signed operation envelope in. */
export const CONTROL_PLANE_JWS_HEADER = "x-veryfront-control-plane-jws";

/** Request header a platform channel dispatch carries its signed envelope in. */
export const DISPATCH_JWS_HEADER = "x-veryfront-dispatch-jws";

/** The one route that accepts a signed channel dispatch envelope. */
export const CHANNEL_INVOKE_PATH = "/channels/invoke";

/**
 * True when a method and path pair addresses a registered control-plane handler.
 *
 * The reserved namespace is wider than the set of routes the runtime actually
 * serves. Only these shapes reach a handler that authenticates a signed
 * operation envelope through `verifyControlPlaneRequest`:
 *
 * - `POST /api/control-plane/agents/list`
 * - `POST /api/control-plane/runtime/capabilities`
 * - `POST /api/control-plane/runs/{runId}/execute`
 * - `POST /api/control-plane/runs/{runId}/stream`
 * - `POST /api/control-plane/runs/{runId}/resume`
 * - `DELETE /api/control-plane/runs/{runId}`
 *
 * Cancel and resume reach the owning pod directly, past the proxy. On a pod that
 * does not own the run they are platform-scoped, with no release.
 *
 * Any other path under the prefix falls through to project code, so treating
 * the prefix as proof of a control-plane request would hand a project's own
 * routes whatever exemption the caller grants.
 *
 * Match this against `URL.pathname`, which resolves dot segments, so a path
 * cannot be smuggled past the anchored patterns.
 */
export function isControlPlaneSurfaceRoute(
  method: string,
  pathname: string | undefined,
): boolean {
  const normalizedMethod = method.toUpperCase();
  const requestPath = pathname ?? "";

  if (normalizedMethod === "POST") {
    return requestPath === CONTROL_PLANE_AGENTS_LIST_PATH ||
      requestPath === "/api/control-plane/tools/run" ||
      isControlPlaneRuntimeCapabilitiesRequest(normalizedMethod, requestPath) ||
      CONTROL_PLANE_RUN_OPERATION_PATH.test(requestPath);
  }
  if (normalizedMethod === "DELETE") {
    return CONTROL_PLANE_RUN_PATH.test(requestPath);
  }
  return false;
}

/**
 * True for a request that is a control-plane dispatch rather than a browser one.
 *
 * Both conditions must hold. The method and path must address a registered
 * control-plane handler (see {@link isControlPlaneSurfaceRoute}), and the
 * request must carry a control-plane signature header. The receiving handler
 * verifies that envelope against the dispatch signing key, and the signature
 * covers the request method and path, so an envelope minted for one surface
 * cannot be replayed against another.
 *
 * Callers use this to keep gates that assume a browser client, such as CSRF
 * double-submit validation, from standing in front of platform dispatch.
 *
 * Do not read a true result as evidence that the caller is the platform, and do
 * not argue the exemption is safe because the header is hard to attach. It is
 * not hard to attach. A project can configure a permissive `security.cors`, and
 * on the default path `resolveNormalizedCORSPreflightPolicy` reflects whatever
 * `Access-Control-Request-Headers` asked for, so the runtime will advertise this
 * header to a cross-origin caller. The proxy likewise forwards an unverified
 * `x-veryfront-*-jws` from a public request rather than stripping it. Assume an
 * attacker can set this header at will.
 *
 * The exemption is safe for a narrower reason that does not depend on who can
 * set the header. Skipping the gate concedes only the browser-credential check;
 * authority still comes from the signature the receiving handler verifies, which
 * an attacker cannot forge. And every route this predicate admits is owned by a
 * handler registered ahead of `ApiHandlerWrapper` and instantiated
 * unconditionally, so an admitted request always terminates at that verification
 * and can never fall through to project code. A forged header buys a different
 * rejection, nothing more. That ordering is the load-bearing part; it is pinned
 * by `server/runtime-handler/dispatch-exemption-ordering.test.ts`, and the
 * behaviour it protects by `security/http/dispatch-exemption-matrix.test.ts`.
 *
 * A project route that merely sits at a look-alike path is not a registered
 * surface and does not satisfy this predicate at all.
 *
 * This is not authentication. It only reports that authority for the request
 * comes from a signature the handler checks, never from ambient credentials.
 */
export function isSignedControlPlaneDispatch(req: Request): boolean {
  const signature = req.headers.get(CONTROL_PLANE_JWS_HEADER);
  if (signature === null || signature.length === 0) return false;

  return isControlPlaneSurfaceRoute(req.method, new SafeURL(req.url).pathname);
}

/**
 * True when a method and path pair addresses the channel dispatch handler.
 *
 * `POST /channels/invoke` is the one route `ChannelInvokeHandler` registers,
 * and the only route that verifies a channel dispatch envelope. It is
 * deliberately not part of {@link isControlPlaneSurfaceRoute}: the control
 * plane's `channels` surface names a product surface inside a control-plane
 * envelope, not this HTTP route, and this route carries a different envelope.
 *
 * The `/channels/` namespace is reserved but not exclusively routed, so any
 * sibling or child path is matched exactly rather than by prefix. Match this
 * against `URL.pathname`, which resolves dot segments.
 */
export function isChannelDispatchRoute(
  method: string,
  pathname: string | undefined,
): boolean {
  return method.toUpperCase() === "POST" && pathname === CHANNEL_INVOKE_PATH;
}

/**
 * True for a request that is a platform channel dispatch rather than a browser one.
 *
 * Both conditions must hold. The method and path must be the one route the
 * channel invoke handler owns (see {@link isChannelDispatchRoute}), and the
 * request must carry a dispatch signature header. The handler then verifies
 * that envelope with `verifyDispatchJws`, which binds the Ed25519 signature to
 * the issuer, the project audience, the project id, the dispatch id, the
 * platform and a SHA-256 hash of the body, with expiry and skew bounds; the
 * handler additionally rejects an envelope whose claims do not match the
 * dispatch id, platform and project id in the payload it acts on.
 *
 * Callers use this to keep gates that assume a browser client, such as CSRF
 * double-submit validation, from standing in front of platform dispatch. The
 * channel dispatcher and the runtime-owner re-dispatch in
 * `resolveRuntimeOwnerInvokeUrl` hold no `__Host-vf_csrf` cookie to echo and
 * derive no authority from one.
 *
 * As with {@link isSignedControlPlaneDispatch}, assume an attacker can set this
 * header: a permissive project `security.cors` makes the runtime advertise it on
 * a preflight, and the proxy forwards an unverified one. The exemption is safe
 * because it concedes only the browser-credential check (authority still comes
 * from the envelope `ChannelInvokeHandler` verifies, which an attacker cannot
 * forge), and because `ChannelInvokeHandler` is registered ahead of
 * `ApiHandlerWrapper` and instantiated unconditionally, so an admitted request
 * always terminates at that verification rather than at project code.
 *
 * This is not authentication. It only reports that authority for the request
 * comes from a signature the handler checks, never from ambient credentials.
 */
export function isSignedChannelDispatch(req: Request): boolean {
  const signature = req.headers.get(DISPATCH_JWS_HEADER);
  if (signature === null || signature.length === 0) return false;

  return isChannelDispatchRoute(req.method, new SafeURL(req.url).pathname);
}

/**
 * True for control-plane run surfaces that can dispatch without project config.
 *
 * Stream/resume/cancel use signed request payload/session state and must not be
 * blocked by stale release config bootstraps. Execute deliberately remains
 * strict because it can consume project config for React/CSS build inputs.
 */
export function isConfigOptionalControlPlaneRunRequest(
  method: string,
  pathname: string | undefined,
): boolean {
  const normalizedMethod = method.toUpperCase();
  const requestPath = pathname ?? "";

  if (normalizedMethod === "DELETE") {
    return new RegExp(`^${CONTROL_PLANE_RUNS_REGEX_PREFIX}${CONTROL_PLANE_RUN_ID_PATH_SEGMENT}$`)
      .test(requestPath);
  }

  if (normalizedMethod !== "POST") {
    return false;
  }

  return new RegExp(
    `^${CONTROL_PLANE_RUNS_REGEX_PREFIX}${CONTROL_PLANE_RUN_ID_PATH_SEGMENT}\\/(?:stream|resume)$`,
  ).test(requestPath);
}

/** Host metadata and exact-source run handlers authenticate before loading tenant configuration. */
export function isConfigOptionalControlPlaneRequest(
  method: string,
  pathname: string | undefined,
): boolean {
  return isControlPlaneRuntimeCapabilitiesRequest(method, pathname) ||
    isConfigOptionalControlPlaneRunRequest(method, pathname);
}

const getCompactJwsHeaderSchema = defineSchema((v) =>
  v.object({
    alg: v.literal("EdDSA"),
    typ: v.string().optional(),
    kid: v.string().optional(),
  })
);
const compactJwsHeaderSchema = lazySchema(getCompactJwsHeaderSchema);

/** Allowed control-plane surfaces — source of truth for the schema and {@link ControlPlaneSurface}. */
export const CONTROL_PLANE_SURFACES = ["studio", "channels", "a2a", "mcp"] as const;

/** Zod schema for get control plane surface. */
export const getControlPlaneSurfaceSchema = defineSchema((v) => v.enum(CONTROL_PLANE_SURFACES));
/** Zod schema for control plane surface. */
export const ControlPlaneSurfaceSchema = lazySchema(getControlPlaneSurfaceSchema);

/** Zod schema for get control plane agents list request. */
export const getControlPlaneProjectMetadataRequestSchema = defineSchema((v) =>
  v.object({
    requestId: v.string().min(1),
    projectId: v.string().min(1),
    surface: getControlPlaneSurfaceSchema(),
  })
);
export const ControlPlaneProjectMetadataRequestSchema = lazySchema(
  getControlPlaneProjectMetadataRequestSchema,
);
/** Compatibility name for the agents-list metadata envelope. */
export const getControlPlaneAgentsListRequestSchema = getControlPlaneProjectMetadataRequestSchema;
/** Zod schema for control plane agents list request. */
export const ControlPlaneAgentsListRequestSchema = lazySchema(
  getControlPlaneAgentsListRequestSchema,
);

/** Zod schema for get runtime agent skill. */
export const getRuntimeAgentSkillSchema = defineSchema((v) =>
  v.object({
    id: v.string().min(1),
    name: v.string().min(1),
    description: v.string().optional(),
    tags: v.array(v.string()).optional(),
    examples: v.array(v.string()).optional(),
  })
);
/** Zod schema for runtime agent skill. */
export const RuntimeAgentSkillSchema = lazySchema(getRuntimeAgentSkillSchema);

/** Suggestion shape shared by the wire and configured schemas: inline prompt. */
const suggestionInlinePromptShape = (v: SchemaValidator) =>
  v.object({
    type: v.literal("prompt"),
    title: v.string().min(1),
    prompt: v.string().min(1),
  }).strict();

/** Suggestion shape shared by the wire and configured schemas: prompt reference. */
const suggestionPromptReferenceShape = (v: SchemaValidator) =>
  v.object({
    id: v.string().min(1),
    type: v.literal("prompt"),
  }).strict();

/** Suggestion shape shared by the wire and configured schemas: task reference. */
const suggestionTaskShape = (v: SchemaValidator) =>
  v.object({
    type: v.literal("task"),
    id: v.string().min(1),
  }).strict();

/**
 * Zod schema for get runtime suggestion. A prompt reference (`{ type: "prompt", id }`)
 * is served resolved, carrying the prompt's `title` and `prompt` text. The bare
 * reference stays valid for metadata from runtimes that do not resolve it.
 */
export const getRuntimeSuggestionSchema = defineSchema((v) =>
  v.union([
    suggestionInlinePromptShape(v),
    v.object({
      id: v.string().min(1),
      type: v.literal("prompt"),
      title: v.string().min(1),
      prompt: v.string().min(1),
    }).strict(),
    suggestionPromptReferenceShape(v),
    suggestionTaskShape(v),
  ])
);
/** Zod schema for runtime suggestion. */
export const RuntimeSuggestionSchema = lazySchema(getRuntimeSuggestionSchema);

/** Zod schema for get runtime suggestions. */
export const getRuntimeSuggestionsSchema = defineSchema((v) =>
  v.object({
    welcomeMessage: v.string().min(1).optional(),
    suggestions: v.array(getRuntimeSuggestionSchema()),
  })
);
/** Zod schema for runtime suggestions. */
export const RuntimeSuggestionsSchema = lazySchema(getRuntimeSuggestionsSchema);

/** Zod schema for get runtime agent. */
export const getRuntimeAgentSchema = defineSchema((v) =>
  v.object({
    id: v.string().min(1),
    name: v.string().min(1),
    description: v.string().nullable().optional(),
    avatar_url: v.string().url().nullable().optional(),
    /** @deprecated Ignored. The account publication controls availability. */
    visibility: v.union([v.literal("account"), v.literal("project")]).optional(),
    /** Authored `listed`; absent means `true`. `false` marks a sub-agent. */
    listed: v.boolean().optional(),
    model: v.string().nullable().optional(),
    version: v.string().nullable().optional(),
    skills: v.array(getRuntimeAgentSkillSchema()).optional(),
    suggestions: getRuntimeSuggestionsSchema().optional(),
    /**
     * The JSON Schema document of the agent's declared `outputSchema`, absent when it declares
     * none. The API hashes it into the run's `output_schema_sha256` when it admits the run.
     */
    output_schema: v.record(v.string(), v.unknown()).optional(),
    schema_snapshot: v.object({
      version: v.literal(1),
      state: v.literal("captured"),
      input: v.object({
        schema: v.union([v.boolean(), v.record(v.string(), v.unknown())]),
        sha256: v.string(),
      }).nullable(),
      output: v.object({
        schema: v.union([v.boolean(), v.record(v.string(), v.unknown())]),
        sha256: v.string(),
      }).nullable(),
    }).optional(),
  })
);
/** Zod schema for runtime agent. */
export const RuntimeAgentSchema = lazySchema(getRuntimeAgentSchema);

/** Zod schema for get runtime agent list response. */
export const getRuntimeAgentListResponseSchema = defineSchema((v) =>
  v.object({
    agents: v.array(getRuntimeAgentSchema()),
    agent_sharing_manifest: v.object({
      version: v.literal(1),
      project_id: v.string().min(1),
      release_id: v.string().min(1),
      agents: v.array(v.object({
        id: v.string().min(1),
        source_path: v.string(),
        // Null is an evaluated omission. A missing row has no sharing evidence.
        visibility: v.union([v.literal("account"), v.literal("project")]).nullable(),
        listed: v.boolean(),
      })),
    }).optional(),
  })
);
/** Zod schema for runtime agent list response. */
export const RuntimeAgentListResponseSchema = lazySchema(getRuntimeAgentListResponseSchema);

/** Zod schema for get dispatch claims. */
const getDispatchClaimsSchema = defineSchema((v) =>
  v.object({
    iss: v.string(),
    aud: v.string(),
    sub: v.string(),
    project_id: v.string(),
    platform: v.string(),
    body_sha256: v.string(),
    iat: v.number().int(),
    exp: v.number().int(),
  })
);
const dispatchClaimsSchema = lazySchema(getDispatchClaimsSchema);

/** Zod schema for get control plane claims. */
const getControlPlaneClaimsSchema = defineSchema((v) =>
  v.object({
    iss: v.string(),
    aud: v.string(),
    sub: v.string(),
    surface: getControlPlaneSurfaceSchema(),
    project_id: v.string(),
    request_hash: v.string(),
    request_method: v.string().min(1).max(MAX_SIGNED_REQUEST_METHOD_CODE_UNITS),
    request_path: v.string().min(1).max(MAX_SIGNED_REQUEST_PATH_CODE_UNITS),
    iat: v.number().int(),
    exp: v.number().int(),
  })
);
const controlPlaneClaimsSchema = lazySchema(getControlPlaneClaimsSchema);

/** Public API contract for control plane surface (literal union, not widened to `string`). */
export type ControlPlaneSurface = (typeof CONTROL_PLANE_SURFACES)[number];
/** Request payload for control plane agents list. */
export type ControlPlaneAgentsListRequest = InferSchema<
  ReturnType<typeof getControlPlaneAgentsListRequestSchema>
>;
/** Public API contract for runtime agent skill. */
export type RuntimeAgentSkill = InferSchema<ReturnType<typeof getRuntimeAgentSkillSchema>>;
/** Public API contract for runtime suggestion. */
export type RuntimeSuggestion = InferSchema<
  ReturnType<typeof getRuntimeSuggestionSchema>
>;
/** Public API contract for runtime suggestions. */
export type RuntimeSuggestions = InferSchema<
  ReturnType<typeof getRuntimeSuggestionsSchema>
>;
/** Public API contract for runtime agent. */
export type RuntimeAgent = InferSchema<ReturnType<typeof getRuntimeAgentSchema>>;
/** Public API contract for browser-safe runtime agent metadata. */
export type RuntimeAgentPublicMetadata = Pick<
  RuntimeAgent,
  "id" | "name" | "description" | "avatar_url" | "suggestions"
>;
/** Response payload for runtime agent list. */
export type RuntimeAgentListResponse = InferSchema<
  ReturnType<typeof getRuntimeAgentListResponseSchema>
>;
/** Public API contract for dispatch claims. */
export type DispatchClaims = InferSchema<ReturnType<typeof getDispatchClaimsSchema>>;
/** Public API contract for control plane claims. */
export type ControlPlaneClaims = InferSchema<ReturnType<typeof getControlPlaneClaimsSchema>>;

/** Public API contract for runtime agent discovery deps. */
export interface RuntimeAgentDiscoveryDeps {
  ensureProjectDiscovery: (
    ctx: HandlerContext,
    assertCurrent?: () => Promise<void>,
    options?: { agentEntrypoint?: { path: string } },
  ) => Promise<DiscoveryResult>;
  getAgent: (id: string) => Agent | undefined;
  getAllAgentIds: () => string[];
}

type SignedRequestClaims = {
  aud: string;
  exp: number;
  iat: number;
  project_id: string;
  sub: string;
} & Record<string, unknown>;

function replaceLiteral(input: string, search: string, replacement: string): string {
  let result = "";
  let after = 0;
  while (true) {
    const index: number = apply(stringIndexOf, input, [search, after]);
    if (index < 0) return result + apply(stringSlice, input, [after]);
    result += apply(stringSlice, input, [after, index]) + replacement;
    after = index + search.length;
  }
}

function removePemMarker(input: string, marker: string): string {
  const index: number = apply(stringIndexOf, input, [marker]);
  return index < 0
    ? input
    : apply(stringSlice, input, [0, index]) + apply(stringSlice, input, [index + marker.length]);
}

function splitCompactJws(jws: string): string[] {
  const first: number = apply(stringIndexOf, jws, ["."]);
  const second: number = apply(stringIndexOf, jws, [".", first + 1]);
  if (first < 0 || second < 0 || apply(stringIndexOf, jws, [".", second + 1]) >= 0) return [];
  return [
    apply(stringSlice, jws, [0, first]),
    apply(stringSlice, jws, [first + 1, second]),
    apply(stringSlice, jws, [second + 1]),
  ];
}

function decodeBase64(input: string): ArrayBuffer {
  const binary = nativeAtob(input);
  const buffer = new NativeArrayBuffer(binary.length);
  const bytes = new PrivateUint8Array(buffer);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = apply(stringCharCodeAt, binary, [index]);
  }
  return buffer;
}

function base64urlDecodeToBytes(input: string): ArrayBuffer {
  // Native atob accepts unpadded base64, including compact JWS segments.
  return decodeBase64(replaceLiteral(replaceLiteral(input, "-", "+"), "_", "/"));
}

function base64urlEncodeDigest(buffer: ArrayBuffer): string {
  const bytes = new PrivateUint8Array(buffer);
  let binary = "";
  for (let index = 0; index < privateByteLength(bytes); index++) {
    binary += stringFromCharCode(bytes[index]!);
  }
  return replaceLiteral(
    replaceLiteral(replaceLiteral(nativeBtoa(binary), "+", "-"), "/", "_"),
    "=",
    "",
  );
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new NativeArrayBuffer(privateByteLength(bytes));
  setPrivateBytes(new PrivateUint8Array(buffer), bytes);
  return buffer;
}

function parseCompactJwsPart<T>(encodedPart: string): T {
  return privateJsonParse(
    createPrivateTextDecoder().decode(base64urlDecodeToBytes(encodedPart)),
  ) as T;
}

function parseCompactJwsObject(
  encodedPart: string,
  label: string,
): Record<string, unknown> {
  const value = parseCompactJwsPart<unknown>(encodedPart);
  if (value === null || typeof value !== "object" || arrayIsArray(value)) {
    throw new TypeError(`Compact JWS ${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function readCompactJwsString(
  value: Record<string, unknown>,
  field: string,
): string {
  const descriptor = ObjectGetOwnPropertyDescriptor(value, field);
  const candidate = descriptor && "value" in descriptor ? descriptor.value : undefined;
  if (typeof candidate !== "string") {
    throw new TypeError(`Compact JWS field "${field}" must be a string`);
  }
  return candidate;
}

function readCompactJwsInteger(
  value: Record<string, unknown>,
  field: string,
): number {
  const descriptor = ObjectGetOwnPropertyDescriptor(value, field);
  const candidate = descriptor && "value" in descriptor ? descriptor.value : undefined;
  if (typeof candidate !== "number" || !numberIsInteger(candidate)) {
    throw new TypeError(`Compact JWS field "${field}" must be an integer`);
  }
  return candidate;
}

function requireCanonicalSignedRequestMethod(value: string): string {
  if (
    value.length === 0 ||
    value.length > MAX_SIGNED_REQUEST_METHOD_CODE_UNITS ||
    apply(regexExec, SIGNED_REQUEST_METHOD_PATTERN, [value]) === null
  ) {
    throw new TypeError('Compact JWS field "request_method" must be a canonical HTTP method');
  }
  return value;
}

function requireCanonicalSignedRequestPath(value: string): string {
  if (
    value.length === 0 ||
    value.length > MAX_SIGNED_REQUEST_PATH_CODE_UNITS ||
    value[0] !== "/"
  ) {
    throw new TypeError('Compact JWS field "request_path" must be a canonical URL pathname');
  }

  let parsed: URL;
  try {
    parsed = new SafeURL(value, SIGNED_REQUEST_PATH_BASE);
  } catch {
    throw new TypeError('Compact JWS field "request_path" must be a canonical URL pathname');
  }
  if (
    apply(urlOrigin, parsed, []) !== SIGNED_REQUEST_PATH_BASE ||
    apply(urlPathname, parsed, []) !== value ||
    apply(urlSearch, parsed, []) !== "" ||
    apply(urlHash, parsed, []) !== ""
  ) {
    throw new TypeError('Compact JWS field "request_path" must be a canonical URL pathname');
  }
  return value;
}

function requireSignedRequestBinding(
  claims: SignedRequestClaims,
  requestMethod: string,
  requestPath: string,
): void {
  const expectedMethod = requireCanonicalSignedRequestMethod(requestMethod);
  const expectedPath = requireCanonicalSignedRequestPath(requestPath);
  if (claims.request_method !== expectedMethod) {
    throw SECURITY_VIOLATION.create({ detail: "Control-plane request method mismatch" });
  }
  if (claims.request_path !== expectedPath) {
    throw SECURITY_VIOLATION.create({ detail: "Control-plane request path mismatch" });
  }
}

function readExpectedRequestBinding(options: { requestMethod: string; requestPath: string }): {
  method: string;
  path: string;
} {
  const methodDescriptor = ObjectGetOwnPropertyDescriptor(options, "requestMethod");
  const pathDescriptor = ObjectGetOwnPropertyDescriptor(options, "requestPath");
  if (
    !methodDescriptor ||
    !("value" in methodDescriptor) ||
    typeof methodDescriptor.value !== "string" ||
    !pathDescriptor ||
    !("value" in pathDescriptor) ||
    typeof pathDescriptor.value !== "string"
  ) {
    throw new TypeError("Control-plane request binding must use string data properties");
  }
  return {
    method: methodDescriptor.value,
    path: pathDescriptor.value,
  };
}

function parseSignatureProtectedHeader(encodedHeader: string): void {
  const header = parseCompactJwsObject(encodedHeader, "protected header");
  if (header.alg !== "EdDSA" || "crit" in header) {
    throw new TypeError("Compact JWS protected header is not supported");
  }
  if (header.typ !== undefined && typeof header.typ !== "string") {
    throw new TypeError('Compact JWS field "typ" must be a string');
  }
  if (header.kid !== undefined && typeof header.kid !== "string") {
    throw new TypeError('Compact JWS field "kid" must be a string');
  }
}

function parseSignatureBaseClaims(encodedPayload: string): {
  claims: Record<string, unknown>;
  base: SignedRequestClaims;
} {
  const claims = parseCompactJwsObject(encodedPayload, "payload");
  return {
    claims,
    base: {
      iss: readCompactJwsString(claims, "iss"),
      aud: readCompactJwsString(claims, "aud"),
      sub: readCompactJwsString(claims, "sub"),
      project_id: readCompactJwsString(claims, "project_id"),
      iat: readCompactJwsInteger(claims, "iat"),
      exp: readCompactJwsInteger(claims, "exp"),
    },
  };
}

function parseDispatchSignatureClaims(encodedPayload: string): SignedRequestClaims {
  const { claims, base } = parseSignatureBaseClaims(encodedPayload);
  return {
    ...base,
    platform: readCompactJwsString(claims, "platform"),
    body_sha256: readCompactJwsString(claims, "body_sha256"),
  };
}

function parseControlPlaneSignatureClaims(encodedPayload: string): SignedRequestClaims {
  const { claims, base } = parseSignatureBaseClaims(encodedPayload);
  const surface = readCompactJwsString(claims, "surface");
  if (surface !== "studio" && surface !== "channels" && surface !== "a2a" && surface !== "mcp") {
    throw new TypeError('Compact JWS field "surface" is not supported');
  }
  return {
    ...base,
    surface,
    request_hash: readCompactJwsString(claims, "request_hash"),
    request_method: requireCanonicalSignedRequestMethod(
      readCompactJwsString(claims, "request_method"),
    ),
    request_path: requireCanonicalSignedRequestPath(
      readCompactJwsString(claims, "request_path"),
    ),
  };
}

function pemToDer(pem: string, label: string): ArrayBuffer {
  const unwrapped = removePemMarker(
    removePemMarker(pem, `-----BEGIN ${label}-----`),
    `-----END ${label}-----`,
  );
  let body = "";
  for (let index = 0; index < unwrapped.length; index++) {
    const character = unwrapped[index]!;
    if (apply(regexExec, pemWhitespace, [character]) === null) body += character;
  }
  return decodeBase64(body);
}

let cachedEd25519PublicKey:
  | { pem: string; promise: Promise<CryptoKey> }
  | undefined;

function importEd25519PublicKey(pem: string): Promise<CryptoKey> {
  if (cachedEd25519PublicKey?.pem === pem) {
    return cachedEd25519PublicKey.promise;
  }

  const promise = hostImportKey(
    "spki",
    pemToDer(pem, "PUBLIC KEY"),
    "Ed25519",
    false,
    ["verify"],
  );
  cachedEd25519PublicKey = { pem, promise };
  void promise.catch(() => {
    if (cachedEd25519PublicKey?.promise === promise) {
      cachedEd25519PublicKey = undefined;
    }
  });
  return promise;
}

async function sha256Base64url(body: string): Promise<string> {
  const hash = await hostDigest("SHA-256", toArrayBuffer(encodePrivateText(body)));
  return base64urlEncodeDigest(hash);
}

async function verifySignedRequestJws<TClaims extends SignedRequestClaims>(
  jws: string,
  body: string,
  options: {
    audience: string;
    claimsSchema: Schema<TClaims>;
    expectedProjectId?: string;
    expectedSubject?: string;
    hashClaimKey: keyof TClaims & string;
    maxAgeSeconds: number;
    publicKeyPem: string;
    parseClaims: (encodedPayload: string) => SignedRequestClaims;
    requestBinding?: {
      method: string;
      path: string;
    };
    scopedClaim?: {
      key: keyof TClaims & string;
      label: string;
      value: string;
    };
  },
): Promise<TClaims> {
  const parts = splitCompactJws(jws);
  if (parts.length !== 3) {
    throw SECURITY_VIOLATION.create({ detail: "Control-plane signature must be a compact JWS" });
  }

  const encodedHeader = parts[0];
  const encodedPayload = parts[1];
  const encodedSignature = parts[2];
  if (!encodedHeader || !encodedPayload || !encodedSignature) {
    throw SECURITY_VIOLATION.create({
      detail: "Control-plane signature must include header, payload, and signature",
    });
  }

  compactJwsHeaderSchema.parse(parseCompactJwsPart(encodedHeader));
  const claims = options.claimsSchema.parse(parseCompactJwsPart(encodedPayload));
  const claimSnapshot = options.parseClaims(encodedPayload);

  const signingInput = toArrayBuffer(encodePrivateText(`${encodedHeader}.${encodedPayload}`));
  const signature = base64urlDecodeToBytes(encodedSignature);
  const publicKey = await importEd25519PublicKey(options.publicKeyPem);
  const verified = await hostVerify("Ed25519", publicKey, signature, signingInput);

  if (!verified) {
    throw SECURITY_VIOLATION.create({ detail: "Control-plane signature verification failed" });
  }

  if (claimSnapshot.iss !== "veryfront-api") {
    throw SECURITY_VIOLATION.create({ detail: "Control-plane issuer mismatch" });
  }

  if (claimSnapshot.aud !== options.audience) {
    throw SECURITY_VIOLATION.create({ detail: "Control-plane audience mismatch" });
  }

  if (options.expectedProjectId && claimSnapshot.project_id !== options.expectedProjectId) {
    throw SECURITY_VIOLATION.create({ detail: "Control-plane project mismatch" });
  }

  if (options.expectedSubject && claimSnapshot.sub !== options.expectedSubject) {
    throw SECURITY_VIOLATION.create({ detail: "Control-plane subject mismatch" });
  }

  if (
    options.scopedClaim &&
    claimSnapshot[options.scopedClaim.key] !== options.scopedClaim.value
  ) {
    throw SECURITY_VIOLATION.create({
      detail: `Control-plane ${options.scopedClaim.label} mismatch`,
    });
  }

  if (options.requestBinding) {
    requireSignedRequestBinding(
      claimSnapshot,
      options.requestBinding.method,
      options.requestBinding.path,
    );
  }

  const now = floor(dateNow() / 1000);
  if (claimSnapshot.exp <= now) {
    throw SECURITY_VIOLATION.create({ detail: "Control-plane signature expired" });
  }

  if (claimSnapshot.iat > now + SIGNATURE_SKEW_SECONDS) {
    throw SECURITY_VIOLATION.create({ detail: "Control-plane signature issued in the future" });
  }

  if (now - claimSnapshot.iat > options.maxAgeSeconds) {
    throw SECURITY_VIOLATION.create({ detail: "Control-plane signature is too old" });
  }

  const requestHash = claimSnapshot[options.hashClaimKey];
  if (typeof requestHash !== "string") {
    throw SECURITY_VIOLATION.create({ detail: "Control-plane request hash is missing" });
  }

  const bodyHash = await sha256Base64url(body);
  if (requestHash !== bodyHash) {
    throw SECURITY_VIOLATION.create({ detail: "Control-plane body hash mismatch" });
  }

  return claims;
}

export function resolveAgentSkills(agent: Agent): RuntimeAgentSkill[] {
  // Owner-aware: the agent's metadata advertises exactly what the agent can
  // resolve at runtime — unowned skills plus its own.
  const skillsConfig = agent.config.skills === false ? [] : agent.config.skills ?? true;
  return Array.from(
    skillRegistry.resolveForAgent(skillsConfig, { agentId: agent.id }).values(),
  )
    .map((skill) =>
      RuntimeAgentSkillSchema.parse({
        id: skill.id,
        name: skill.metadata.name || skill.id,
        ...(skill.metadata.description ? { description: skill.metadata.description } : {}),
      })
    )
    .sort((left, right) => left.name.localeCompare(right.name));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeConfiguredSuggestion(value: unknown): unknown {
  if (typeof value === "string") {
    return {
      type: "prompt",
      title: value,
      prompt: value,
    };
  }

  if (
    isRecord(value) &&
    value.type === undefined &&
    typeof value.title === "string" &&
    typeof value.prompt === "string"
  ) {
    return {
      type: "prompt",
      title: value.title,
      prompt: value.prompt,
    };
  }

  return value;
}

function normalizeConfiguredSuggestions(value: unknown): unknown {
  const wrapped = Array.isArray(value) ? { suggestions: value } : value;
  if (!isRecord(wrapped) || !Array.isArray(wrapped.suggestions)) {
    return wrapped;
  }

  return {
    ...wrapped,
    suggestions: wrapped.suggestions.map(normalizeConfiguredSuggestion),
  };
}

/**
 * What an agent may configure for one starter, after normalization. Unlike the
 * wire schema it has no `{ type: "prompt", id, title, prompt }` shape: that is
 * what the runtime serves for a resolved reference. Accepting it from config
 * would replace the configured title and text with the registered prompt's.
 */
const getConfiguredSuggestionSchema = defineSchema((v) =>
  v.union([
    suggestionInlinePromptShape(v),
    suggestionPromptReferenceShape(v),
    suggestionTaskShape(v),
  ])
);
const ConfiguredSuggestionSchema = lazySchema(getConfiguredSuggestionSchema);

const suggestionLogger = agentLogger.component("agent-suggestions");

/**
 * Skips already logged, per agent instance, as prompt id to reason. The public
 * metadata routes resolve starters on every request, so without this a skipped
 * starter would log on each one. Keyed by the agent object so entries go away
 * with it and a rediscovered project warns again.
 */
const loggedPromptSuggestionSkips = new WeakMap<Agent, Map<string, PromptSuggestionSkipReason>>();

type PromptSuggestionSkipReason =
  | "prompt-not-found"
  | "prompt-requires-arguments"
  | "prompt-no-suggestion";

function skipPromptSuggestion(
  agent: Agent,
  agentId: string,
  promptId: string,
  reason: PromptSuggestionSkipReason,
): undefined {
  let logged = loggedPromptSuggestionSkips.get(agent);
  if (logged?.get(promptId) === reason) return undefined;
  if (!logged) {
    logged = new Map();
    loggedPromptSuggestionSkips.set(agent, logged);
  }
  logged.set(promptId, reason);

  const detail = reason === "prompt-not-found"
    ? "no prompt with this id is registered"
    : reason === "prompt-requires-arguments"
    ? "the prompt has a required argument"
    : "the prompt has no suggestion";
  suggestionLogger.warn(
    `Agent "${agentId}" suggestion skipped: prompt "${promptId}" is not shown because ${detail}`,
    { agentId, promptId, reason },
  );
  return undefined;
}

function nonBlank(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/**
 * Resolve a `{ type: "prompt", id }` suggestion against the current project's
 * prompt registry. The chip sends the prompt's static `suggestion` text; the
 * label is `mcp.title`, else `description`, else the id. The prompt is never
 * rendered: the agent metadata routes are public, and a prompt's content can
 * run project code and depend on the request.
 */
function resolvePromptSuggestion(
  agent: Agent,
  agentId: string,
  promptId: string,
): RuntimeSuggestion | undefined {
  const registered = promptRegistry.get(promptId);
  if (!registered) return skipPromptSuggestion(agent, agentId, promptId, "prompt-not-found");
  if (registered.mcp?.arguments?.some((argument) => argument.required === true)) {
    return skipPromptSuggestion(agent, agentId, promptId, "prompt-requires-arguments");
  }
  const text = nonBlank(registered.suggestion);
  if (text === undefined) {
    return skipPromptSuggestion(agent, agentId, promptId, "prompt-no-suggestion");
  }
  // Resolved, so a later skip of this starter is new and logs again.
  loggedPromptSuggestionSkips.get(agent)?.delete(promptId);

  return {
    id: promptId,
    type: "prompt",
    title: nonBlank(registered.mcp?.title) ?? nonBlank(registered.description) ?? promptId,
    prompt: text,
  };
}

/**
 * The wire schema only requires non-empty strings, but the browser rejects a
 * whitespace-only id, title or prompt, and with it the whole agent response.
 */
function hasBlankField(suggestion: RuntimeSuggestion): boolean {
  return Object.values(suggestion).some((value) =>
    typeof value === "string" && value.trim().length === 0
  );
}

/**
 * Parse an agent's configured suggestions one entry at a time, so one bad
 * entry is left out instead of dropping every suggestion the agent has.
 */
function resolveRuntimeSuggestions(
  agent: Agent,
  agentId: string,
  configured: unknown,
): RuntimeSuggestions | undefined {
  const normalized = normalizeConfiguredSuggestions(configured);
  if (!isRecord(normalized) || !Array.isArray(normalized.suggestions)) return undefined;
  const envelope = RuntimeSuggestionsSchema.safeParse({ ...normalized, suggestions: [] });
  if (!envelope.success) return undefined;

  const entries = normalized.suggestions;
  const resolved = entries.map((entry) => {
    const parsed = ConfiguredSuggestionSchema.safeParse(entry);
    if (!parsed.success || hasBlankField(parsed.data)) return undefined;
    const suggestion = parsed.data;
    if (suggestion.type === "prompt" && "id" in suggestion && suggestion.id !== undefined) {
      return resolvePromptSuggestion(agent, agentId, suggestion.id);
    }
    return suggestion;
  });
  const suggestions = resolved.filter((entry): entry is RuntimeSuggestion => entry !== undefined);
  if (
    suggestions.length === 0 && entries.length > 0 && envelope.data.welcomeMessage === undefined
  ) {
    return undefined;
  }

  return { ...envelope.data, suggestions };
}

/**
 * Get browser-safe runtime metadata for an agent. Prompt-reference suggestions
 * resolve against the prompt registry of the current project scope, so call it
 * inside the request's project context after project discovery.
 */
export async function getRuntimeAgentPublicMetadata(
  id: string,
  agent: Agent,
): Promise<RuntimeAgentPublicMetadata> {
  const rawConfig: RuntimeAgentConfig = agent.config;
  const suggestions = rawConfig.suggestions === undefined
    ? undefined
    : resolveRuntimeSuggestions(agent, id, rawConfig.suggestions);
  const avatarUrl = typeof rawConfig.avatarUrl === "string" && rawConfig.avatarUrl.trim().length > 0
    ? rawConfig.avatarUrl
    : typeof rawConfig.avatar_url === "string" && rawConfig.avatar_url.trim().length > 0
    ? rawConfig.avatar_url
    : undefined;

  const deliveredAvatarUrl = await resolveAgentAvatarUrlForDelivery(avatarUrl);

  return {
    id,
    name: typeof rawConfig.name === "string" && rawConfig.name.trim().length > 0
      ? rawConfig.name
      : id,
    description: typeof rawConfig.description === "string" ? rawConfig.description : null,
    ...(deliveredAvatarUrl ? { avatar_url: deliveredAvatarUrl } : {}),
    ...(suggestions === undefined ? {} : { suggestions }),
  };
}

/**
 * The control-plane listing carries only an absolute avatar URL. A
 * root-relative one such as the starter's `/avatar.svg` is a file on the
 * project's own host: the browser-facing metadata routes keep it, while this
 * listing, whose schema needs a full URL, leaves it out.
 */
function withAbsoluteAvatarUrl(
  metadata: RuntimeAgentPublicMetadata,
): RuntimeAgentPublicMetadata {
  const avatarUrl = metadata.avatar_url;
  if (typeof avatarUrl !== "string" || URL.canParse(avatarUrl)) return metadata;
  const { avatar_url: _relative, ...rest } = metadata;
  return rest;
}

async function getRuntimeAgentMetadata(id: string, agent: Agent): Promise<RuntimeAgent> {
  const config: RuntimeAgentConfig = agent.config;
  const rawConfig = config as { version?: unknown };
  const publicMetadata = await getRuntimeAgentPublicMetadata(id, agent);
  // Detach each declaration before either hash awaits. A failed input conversion
  // must not remove the legacy output document from an otherwise usable listing.
  const inputCapture = snapshotRunSchemaPair({});
  const outputCapture = snapshotRunSchemaPair({ outputSchema: config.outputSchema });
  const inputPair = await inputCapture;
  const outputPair = await outputCapture;
  const pair = inputPair.state === "captured" && outputPair.state === "captured"
    ? { version: 1, state: "captured", input: inputPair.input, output: outputPair.output }
    : undefined;
  const outputSchema = outputPair.state === "captured" ? outputPair.output?.schema : undefined;
  return RuntimeAgentSchema.parse({
    ...withAbsoluteAvatarUrl(publicMetadata),
    ...(config.visibility === undefined ? {} : { visibility: config.visibility }),
    ...(config.listed === undefined ? {} : { listed: config.listed }),
    model: config.model ?? null,
    version: typeof rawConfig.version === "string" ? rawConfig.version : null,
    skills: resolveAgentSkills(agent),
    ...(outputSchema !== undefined && typeof outputSchema === "object"
      ? { output_schema: outputSchema }
      : {}),
    ...(pair === undefined ? {} : { schema_snapshot: pair }),
  });
}

// This is evaluated project metadata. The build consumer must match the
// release and its own inventory before accepting any (path, id) pair.
function buildAgentSharingManifest(
  projectId: string,
  releaseId: string,
  discovery: DiscoveryResult,
  entries: { id: string; agent: Agent }[],
): RuntimeAgentListResponse["agent_sharing_manifest"] {
  const sources = discoveredAgentSources(discovery);
  if (
    !sources || sources.size !== entries.length ||
    new Set(entries.map(({ id }) => id)).size !== sources.size
  ) return;
  const agents = [];
  for (const { id, agent } of entries) {
    const source = sources.get(id);
    if (!source || source.agent !== agent) return;
    const sharing = readAgentSharingSnapshot(agent);
    if (!sharing) return;
    agents.push({
      id,
      source_path: source.path,
      visibility: sharing.visibility ?? null,
      listed: sharing.listed ?? true,
    });
  }
  agents.sort((a, b) => {
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  });
  return { version: 1, project_id: projectId, release_id: releaseId, agents };
}

/** List runtime agents. */
export async function listRuntimeAgents(
  ctx: HandlerContext,
  deps: RuntimeAgentDiscoveryDeps,
): Promise<RuntimeAgentListResponse> {
  const { projectId, releaseId } = ctx;
  const preview = ctx.resolvedEnvironment === "preview" || ctx.enriched?.environment === "preview";
  const discovery = await deps.ensureProjectDiscovery(ctx);
  const ids = deps.getAllAgentIds();
  const entries = ids.map((id) => ({ id, agent: deps.getAgent(id) }))
    .filter((entry): entry is { id: string; agent: Agent } => Boolean(entry.agent));
  const manifest = projectId && releaseId && !preview && entries.length === ids.length
    ? buildAgentSharingManifest(projectId, releaseId, discovery, entries)
    : undefined;
  if (projectId && releaseId && !preview && !manifest) {
    agentLogger.component("agent-sharing").warn(
      "Release agent sharing manifest withheld: incomplete discovery, unsupported source layout, registry mismatch or missing factory snapshot",
    );
  }
  const agents = (await Promise.all(
    entries.map(({ id, agent }) => getRuntimeAgentMetadata(id, agent)),
  ))
    .sort((left, right) => left.name.localeCompare(right.name));

  return RuntimeAgentListResponseSchema.parse({
    __proto__: null,
    agents,
    ...(manifest ? { agent_sharing_manifest: manifest } : {}),
  });
}

/**
 * Verify the Ed25519 signature of a dispatch JWS and the recency of its
 * timestamps, without binding to a particular request body or audience.
 *
 * This is intentionally weaker than {@link verifyDispatchJws}: it answers
 * "was this JWS minted by a holder of the control-plane private key and is it
 * still fresh?" and is used as a trust signal in code paths (proxy-trust,
 * adapter selection) that don't yet have access to the authoritative request
 * body or project audience. Callers that consume request payloads MUST still
 * call {@link verifyDispatchJws} / {@link verifyControlPlaneJws} to bind the
 * signature to the body and project.
 *
 * Returns true iff the signature verifies and `iat`/`exp` are within the
 * allowed skew and max-age window. All other failures (including parsing
 * errors) resolve to false so callers can treat the signal as present-but-not-
 * proven without raising.
 */
export async function verifyDispatchJwsSignature(
  jws: string,
  options: {
    audience?: string;
    expectedProjectId?: string;
    publicKeyPem: string;
    maxAgeSeconds: number;
  },
): Promise<boolean> {
  return await verifySignedRequestJwsSignature(jws, parseDispatchSignatureClaims, options);
}

/**
 * Verify the signature, freshness, and exact HTTP operation binding of a
 * control-plane JWS without granting body or subject authorization.
 *
 * This is still not sufficient to authorize a request. Request handlers must
 * use {@link verifyControlPlaneJws} to bind the signature to the request body.
 */
export async function verifyControlPlaneJwsSignature(
  jws: string,
  options: {
    audience?: string;
    expectedProjectId?: string;
    publicKeyPem: string;
    maxAgeSeconds: number;
    requestMethod: string;
    requestPath: string;
  },
): Promise<boolean> {
  let requestBinding: { method: string; path: string };
  try {
    requestBinding = readExpectedRequestBinding(options);
  } catch {
    return false;
  }
  return await verifySignedRequestJwsSignature(
    jws,
    parseControlPlaneSignatureClaims,
    {
      audience: options.audience,
      expectedProjectId: options.expectedProjectId,
      maxAgeSeconds: options.maxAgeSeconds,
      publicKeyPem: options.publicKeyPem,
      requestBinding,
    },
  );
}

/**
 * Verify a control-plane JWS against its request body without depending on the
 * extension-backed schema registry.
 *
 * The split proxy uses this after it has resolved the project audience. It
 * needs the signed body binding before it may turn target metadata in the body
 * into trusted downstream headers, while the authoritative request handler
 * still performs the full schema-backed verification.
 */
export async function verifyControlPlaneJwsRequestSignature(
  jws: string,
  body: string,
  options: {
    audience: string;
    expectedProjectId?: string;
    publicKeyPem: string;
    maxAgeSeconds: number;
    requestMethod: string;
    requestPath: string;
  },
): Promise<boolean> {
  let requestBinding: { method: string; path: string };
  try {
    requestBinding = readExpectedRequestBinding(options);
  } catch {
    return false;
  }

  return await verifySignedRequestJwsSignature(
    jws,
    parseControlPlaneSignatureClaims,
    {
      audience: options.audience,
      expectedProjectId: options.expectedProjectId,
      maxAgeSeconds: options.maxAgeSeconds,
      publicKeyPem: options.publicKeyPem,
      requestBinding,
      expectedRequestHash: await sha256Base64url(body),
      requestHashClaimKey: "request_hash",
    },
  );
}

async function verifySignedRequestJwsSignature(
  jws: string,
  parseClaims: (encodedPayload: string) => SignedRequestClaims,
  options: {
    audience?: string;
    expectedProjectId?: string;
    publicKeyPem: string;
    maxAgeSeconds: number;
    expectedRequestHash?: string;
    requestHashClaimKey?: string;
    requestBinding?: {
      method: string;
      path: string;
    };
  },
): Promise<boolean> {
  try {
    if (
      jws.length > MAX_SIGNATURE_JWS_CODE_UNITS ||
      options.publicKeyPem.length > MAX_SIGNATURE_PUBLIC_KEY_CODE_UNITS ||
      !numberIsSafeInteger(options.maxAgeSeconds) ||
      options.maxAgeSeconds < 0
    ) {
      return false;
    }

    const parts = splitCompactJws(jws);
    if (parts.length !== 3) return false;
    const encodedHeader = parts[0];
    const encodedPayload = parts[1];
    const encodedSignature = parts[2];
    if (!encodedHeader || !encodedPayload || !encodedSignature) return false;

    // Proxy authenticity checks must remain available before extension-backed
    // schema registration. Authoritative request handlers still use the shared
    // schemas below for full body/audience/project authorization.
    parseSignatureProtectedHeader(encodedHeader);
    const claims = parseClaims(encodedPayload);

    const signingInput = toArrayBuffer(encodePrivateText(`${encodedHeader}.${encodedPayload}`));
    const signature = base64urlDecodeToBytes(encodedSignature);
    const publicKey = await importEd25519PublicKey(options.publicKeyPem);
    const verified = await hostVerify("Ed25519", publicKey, signature, signingInput);
    if (!verified) return false;

    if (claims.iss !== "veryfront-api") return false;
    if (options.audience !== undefined && claims.aud !== options.audience) return false;
    if (
      options.expectedProjectId !== undefined &&
      claims.project_id !== options.expectedProjectId
    ) {
      return false;
    }
    if (options.requestBinding) {
      requireSignedRequestBinding(
        claims,
        options.requestBinding.method,
        options.requestBinding.path,
      );
    }
    if (
      options.expectedRequestHash !== undefined &&
      (
        options.requestHashClaimKey === undefined ||
        claims[options.requestHashClaimKey] !== options.expectedRequestHash
      )
    ) {
      return false;
    }
    if (
      !numberIsSafeInteger(claims.iat) ||
      !numberIsSafeInteger(claims.exp) ||
      claims.exp <= claims.iat
    ) {
      return false;
    }

    const now = floor(dateNow() / 1000);
    if (claims.exp <= now) return false;
    if (claims.iat > now + SIGNATURE_SKEW_SECONDS) return false;
    if (now - claims.iat > options.maxAgeSeconds) return false;

    return true;
  } catch {
    return false;
  }
}

/** Verify dispatch JWS. */
export async function verifyDispatchJws(
  jws: string,
  body: string,
  options: {
    audience: string;
    expectedPlatform?: string;
    expectedProjectId?: string;
    expectedSubject?: string;
    maxAgeSeconds: number;
    publicKeyPem: string;
  },
): Promise<DispatchClaims> {
  return verifySignedRequestJws(jws, body, {
    audience: options.audience,
    claimsSchema: dispatchClaimsSchema,
    expectedProjectId: options.expectedProjectId,
    ...(options.expectedSubject ? { expectedSubject: options.expectedSubject } : {}),
    hashClaimKey: "body_sha256",
    maxAgeSeconds: options.maxAgeSeconds,
    parseClaims: parseDispatchSignatureClaims,
    publicKeyPem: options.publicKeyPem,
    ...(options.expectedPlatform
      ? {
        scopedClaim: {
          key: "platform" as const,
          label: "platform",
          value: options.expectedPlatform,
        },
      }
      : {}),
  });
}

/** Verify a control-plane JWS against its body and canonical HTTP operation. */
export async function verifyControlPlaneJws(
  jws: string,
  body: string,
  options: {
    audience: string;
    expectedProjectId?: string;
    expectedSubject?: string;
    expectedSurface?: ControlPlaneSurface;
    maxAgeSeconds: number;
    publicKeyPem: string;
    requestMethod: string;
    requestPath: string;
  },
): Promise<ControlPlaneClaims> {
  const requestBinding = readExpectedRequestBinding(options);
  return verifySignedRequestJws(jws, body, {
    audience: options.audience,
    claimsSchema: controlPlaneClaimsSchema,
    expectedProjectId: options.expectedProjectId,
    ...(options.expectedSubject ? { expectedSubject: options.expectedSubject } : {}),
    hashClaimKey: "request_hash",
    maxAgeSeconds: options.maxAgeSeconds,
    parseClaims: parseControlPlaneSignatureClaims,
    publicKeyPem: options.publicKeyPem,
    requestBinding,
    ...(options.expectedSurface
      ? {
        scopedClaim: {
          key: "surface" as const,
          label: "surface",
          value: options.expectedSurface,
        },
      }
      : {}),
  });
}
