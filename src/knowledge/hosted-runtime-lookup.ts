import { claimWorkerHelperReader } from "#veryfront/agent/runtime/worker-helper-credential.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
/** Host-only bounded retrieval for authenticated native project and shared-source invocations. @internal */
import { readOwnDataProperty } from "#veryfront/agent/runtime/data-property-descriptor.ts";
import { matchesTokenBinding, RUN_BINDING } from "#veryfront/agent/service/token-binding.ts";
import { ensureBuiltinSchemaValidator } from "#veryfront/extensions/builtin-extensions.ts";
import {
  privateByteLength,
  PrivateUint8Array,
  setPrivateBytes,
} from "#veryfront/security/private-bytes.ts";
import {
  createPrivateTextDecoder,
  encodePrivateText,
  privateTextCharCodeAt,
  privateTextIndexOf,
  privateTextSlice,
  privateTextTrim,
} from "#veryfront/security/private-text.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { getHostBootEnv } from "#veryfront/platform/compat/process/env.ts";
import { resolveVeryfrontInferenceApiBaseUrlFromHostEnv } from "#veryfront/platform/cloud/resolver.ts";
import {
  createVeryfrontApiOriginBoundOutboundFetch,
  parseOperatorVeryfrontApiOrigin,
} from "#veryfront/security/http/outbound-fetch.ts";
import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";
import { PermanentToolError } from "#veryfront/tool/permanent-tool-error.ts";
import { logger } from "#veryfront/utils/logger/index.ts";
import type {
  ProjectKnowledgeLookupInput,
  ProjectKnowledgeLookupOutput,
  ProjectKnowledgeScopeSelector,
} from "./index.ts";

ensureBuiltinSchemaValidator();
const resolveWorkerHelper = claimWorkerHelperReader("hostedKnowledge");
const apply = Reflect.apply;
const encodeComponent = encodeURIComponent;
const safeInteger = Number.isSafeInteger;
const subtle = crypto.subtle;
const importPublicKey = subtle.importKey;
const verifySignature = subtle.verify;
// Read the host constructor directly: DNT's crypto shim supplies crypto but not CryptoKey.
const hostCryptoKey: unknown = Reflect.get(globalThis, "CryptoKey");
if (typeof hostCryptoKey !== "function") {
  throw new Error("Host Web Crypto key metadata is unavailable");
}
const hostCryptoKeyPrototype: unknown = Reflect.get(hostCryptoKey, "prototype");
if (typeof hostCryptoKeyPrototype !== "object" || hostCryptoKeyPrototype === null) {
  throw new Error("Host Web Crypto key metadata is unavailable");
}
const hostKeyAlgorithm = Object.getOwnPropertyDescriptor(hostCryptoKeyPrototype, "algorithm")?.get;
if (!hostKeyAlgorithm) throw new Error("Host Web Crypto key metadata is unavailable");
const keyAlgorithm = hostKeyAlgorithm;
const abortTimeout = AbortSignal.timeout;
const abortAny = AbortSignal.any;
const throwIfAborted = AbortSignal.prototype.throwIfAborted;
const addListener = EventTarget.prototype.addEventListener;
const removeListener = EventTarget.prototype.removeEventListener;
const streamGetReader = ReadableStream.prototype.getReader;
const readerRead = ReadableStreamDefaultReader.prototype.read;
const readerCancel = ReadableStreamDefaultReader.prototype.cancel;
const readerRelease = ReadableStreamDefaultReader.prototype.releaseLock;
const arrayPush = Array.prototype.push;
const read = (object: unknown, key: string): unknown =>
  readOwnDataProperty(object, key, "Hosted knowledge binding", false);
const tokenDecoder = createPrivateTextDecoder("utf-8", { fatal: true });

// Secret-bearing primitives must not delegate to mutable regex/string symbols,
// array iterators or Buffer prototype codecs from previously evaluated source.
function decodeTokenSegment(text: string, standard = false): Uint8Array | undefined {
  if (!text.length || text.length % 4 === 1) return undefined;
  const bytes = new PrivateUint8Array((text.length * 3) >>> 2);
  let bits = 0;
  let accumulator = 0;
  let offset = 0;
  for (let index = 0; index < text.length; index++) {
    const alphabet = standard
      ? "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
      : "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const value = privateTextIndexOf(alphabet, text[index]!);
    if (value < 0) return undefined;
    accumulator = (accumulator << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[offset++] = (accumulator >>> bits) & 255;
      accumulator &= bits === 0 ? 0 : (1 << bits) - 1;
    }
  }
  return accumulator === 0 ? bytes : undefined;
}
// Accept the RSA public PEM encodings emitted by native service-key tooling.
// Public key bytes also use captured operations so hooks cannot substitute them.
function decodeOperatorPublicKey(pem: string): Uint8Array | undefined {
  const text = privateTextTrim(pem);
  const pkcs1 = privateTextIndexOf(text, "-----BEGIN RSA PUBLIC KEY-----") === 0;
  const begin = pkcs1 ? "-----BEGIN RSA PUBLIC KEY-----" : "-----BEGIN PUBLIC KEY-----";
  const end = pkcs1 ? "-----END RSA PUBLIC KEY-----" : "-----END PUBLIC KEY-----";
  if (text.length > 65_536 || privateTextIndexOf(text, begin) !== 0) return undefined;
  const closing = privateTextIndexOf(text, end, begin.length);
  if (closing < begin.length || closing + end.length !== text.length) return undefined;
  let encoded = "";
  for (let index = begin.length; index < closing; index++) {
    const code = privateTextCharCodeAt(text, index);
    if (code !== 9 && code !== 10 && code !== 13 && code !== 32) encoded += text[index];
  }
  let padding = 0;
  while (privateTextCharCodeAt(encoded, encoded.length - 1) === 61) {
    padding++;
    encoded = privateTextSlice(encoded, 0, -1);
  }
  if (padding > 2 || (padding > 0 && (encoded.length + padding) % 4 !== 0)) return undefined;
  const bytes = decodeTokenSegment(encoded, true);
  if (!bytes || !pkcs1) return bytes;
  const lengthBytes = (value: number): number => value < 128 ? 1 : value < 256 ? 2 : 3;
  const keyLength = privateByteLength(bytes);
  const bitLength = keyLength + 1;
  const sequenceLength = 15 + 1 + lengthBytes(bitLength) + bitLength;
  const result = new PrivateUint8Array(1 + lengthBytes(sequenceLength) + sequenceLength);
  let offset = 0;
  const length = (value: number) => {
    if (value >= 256) {
      result[offset++] = 0x82;
      result[offset++] = value >>> 8;
    } else if (value >= 128) result[offset++] = 0x81;
    result[offset++] = value & 255;
  };
  result[offset++] = 0x30;
  length(sequenceLength);
  // rsaEncryption AlgorithmIdentifier, followed by a zero-unused-bits BIT STRING.
  const algorithm = "300d06092a864886f70d0101010500";
  for (let index = 0; index < algorithm.length; index += 2) {
    const digit = (position: number) => {
      const code = privateTextCharCodeAt(algorithm, position);
      return code <= 57 ? code - 48 : code - 87;
    };
    result[offset++] = digit(index) * 16 + digit(index + 1);
  }
  result[offset++] = 0x03;
  length(bitLength);
  result[offset++] = 0;
  setPrivateBytes(result, bytes, offset);
  return result;
}
const MAX_BYTES = 262_144;
const MAX_CURSOR = 13_334;
// A passage window carried on to the end of its sentence, as the framework's own search cuts it.
const MAX_PASSAGE_LENGTH = 600;
const MAX_PASSAGES = 3;
const dateNow = Date.now;
const arrayIsArray = Array.isArray;
const outputSchema = defineSchema((z) => {
  const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
  const cursor = z.string().min(1).max(MAX_CURSOR).nullable();
  return z.object({
    query: z.string().max(500),
    mode: z.enum(["search", "browse"]),
    limit: z.number().int().min(1).max(12),
    data: z.array(
      z.object({
        path: z.string().min(1),
        matched_fields: z.array(z.string()),
        frontmatter: z.array(z.object({ key: z.string(), value: z.string().max(160) }).strict())
          .max(6),
        // Document text around the best match, sent when the query matched the body. A paged
        // document (an ingested PDF) also sends the page the passage starts on, which a citation names,
        // and every passage its start_offset in the file, for a bounded read around it.
        passages: z.array(
          z.object({
            text: z.string().max(MAX_PASSAGE_LENGTH),
            page: integer.optional(),
            start_offset: integer.optional(),
          }).strict(),
        )
          .max(MAX_PASSAGES).optional(),
      }).strict(),
    ).max(12),
    returned: integer,
    total_matches: integer,
    page_info: z.object({ self: cursor, first: z.null(), next: cursor, prev: z.null() }).strict(),
    shard: z.object({
      shard_index: integer,
      shard_count: integer.min(1).max(8),
      total_items: integer,
    }).strict(),
  }).strict();
});
const inputSchema = defineSchema((z) =>
  z.object({
    query: z.string().max(500).optional(),
    cursor: z.string().min(1).max(MAX_CURSOR).optional(),
    limit: z.number().int().min(1).max(12).optional(),
    shard_count: z.number().int().min(1).max(8).optional(),
    shard_index: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  }).strict()
);

// Exact-document output preserves the SDK path lookup envelope. This requires
// the separately reviewed authorized API companion; a missing endpoint fails closed.
const documentOutputSchema = defineSchema((z) => {
  const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
  return z.object({
    query: z.string().min(1).max(4096),
    mode: z.literal("search"),
    data: z.array(
      z.object({
        path: z.string().min(1).max(4096),
        matched_fields: z.array(z.literal("path")).min(1).max(1),
        frontmatter: z.array(z.object({ key: z.string(), value: z.string().max(160) }).strict())
          .max(6),
        content: z.string().optional(),
      }).strict(),
    ).max(1),
    returned: integer.max(1),
    total_matches: integer.max(1),
    page_info: z.object({ self: z.null(), first: z.null(), next: z.null(), prev: z.null() })
      .strict(),
    shard: z.object({
      shard_index: integer,
      shard_count: integer.min(1).max(8),
      total_items: integer,
    }).strict(),
  }).strict();
});
function normalizeHostedDocumentPath(path: string): string {
  const trimmed = privateTextTrim(path);
  return privateTextIndexOf(trimmed, "./") === 0 ? privateTextSlice(trimmed, 2) : trimmed;
}
const documentInputSchema = defineSchema((z) =>
  z.object({
    path: z.string().min(1).max(4096).refine((path) => {
      const normalized = normalizeHostedDocumentPath(path);
      if (
        !normalized || normalized.startsWith("/") || normalized.includes("\\") ||
        normalized.split("/").includes("..")
      ) {
        return false;
      }
      for (let i = 0; i < path.length; i++) {
        const code = privateTextCharCodeAt(path, i);
        if (code <= 31 || (code >= 127 && code <= 159)) return false;
      }
      return true;
    }),
    query: z.string().max(4096).optional(),
    shard_count: z.number().int().min(1).max(8).optional(),
    shard_index: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  }).strict()
);
const callerSelectorSchema = defineSchema((z) => {
  const path = z.string().min(1).max(4096).refine((value) =>
    !value.startsWith("/") && !value.startsWith("!") && !value.startsWith("collection:") &&
    !value.includes("\\") && !/^[A-Za-z]:/.test(value) && !value.split("/").includes("..")
  );
  return z.union([
    z.boolean(),
    path,
    z.array(path).max(1024),
    z.record(path, z.boolean()).refine((value) => Object.keys(value).length <= 1024),
  ])
    .refine((value) => privateJsonStringify(value).length <= 65536);
});

/** Snapshot host-resolved selectors without retaining authored mutable objects. */
export function snapshotHostedKnowledgeSelector(
  scope: ProjectKnowledgeScopeSelector | undefined,
): ProjectKnowledgeScopeSelector {
  // API bounds belong to native grant activation, not legacy local/shared tool creation.
  const snapshot = privateJsonParse(privateJsonStringify(scope)) as ProjectKnowledgeScopeSelector;
  selectorFreeze(snapshot);
  return snapshot;
}
const selectorSort = Array.prototype.sort;
const selectorFreeze = Object.freeze;
const selectorKeys = Object.keys;
function selectorIdentity(scope: ProjectKnowledgeScopeSelector): string {
  if (typeof scope === "boolean" || typeof scope === "string") return privateJsonStringify(scope);
  if (arrayIsArray(scope)) {
    const values: string[] = [];
    for (let i = 0; i < scope.length; i++) values[i] = scope[i]!;
    apply(selectorSort, values, []);
    const unique: string[] = [];
    for (let i = 0; i < values.length; i++) {
      if (i === 0 || values[i] !== values[i - 1]) unique[unique.length] = values[i]!;
    }
    return privateJsonStringify(unique);
  }
  const keys = selectorKeys(scope);
  apply(selectorSort, keys, []);
  const entries: [string, boolean][] = [];
  for (let i = 0; i < keys.length; i++) entries[i] = [keys[i]!, scope[keys[i]!]!];
  return privateJsonStringify(entries);
}
/** Only the genuine single-use host grant reaches this binding in the private ALS. */
export function bindHostedKnowledgeSelector(
  lookup: HostedKnowledgeLookup,
  scope: ProjectKnowledgeScopeSelector | undefined,
): HostedKnowledgeLookup {
  const parsed = callerSelectorSchema().safeParse(snapshotHostedKnowledgeSelector(scope));
  if (!parsed.success) throw new Error("Invalid host-resolved knowledge selector");
  const bound = snapshotHostedKnowledgeSelector(parsed.data), identity = selectorIdentity(bound);
  return (input, toolScope, signal) => {
    const selected = snapshotHostedKnowledgeSelector(toolScope);
    if (selectorIdentity(selected) !== identity) {
      throw new Error("Framework knowledge selector does not match the host binding");
    }
    return lookup(input, bound, signal);
  };
}

export type HostedKnowledgeLookup = (
  input: ProjectKnowledgeLookupInput,
  scope: ProjectKnowledgeScopeSelector | undefined,
  signal?: AbortSignal,
) => Promise<ProjectKnowledgeLookupOutput>;

/** Verify the original compact JWT without exposing it to authored hooks. */
async function verifiedTokenPayload(token: string, binding: typeof RUN_BINDING) {
  try {
    const publicKey = getHostBootEnv("OAUTH_PUBLIC_KEY");
    if (!publicKey || token.length > 65_536) return undefined;
    const first = privateTextIndexOf(token, ".");
    const second = privateTextIndexOf(token, ".", first + 1);
    if (first < 1 || second <= first + 1 || privateTextIndexOf(token, ".", second + 1) !== -1) {
      return undefined;
    }
    const headerText = privateTextSlice(token, 0, first);
    const payloadText = privateTextSlice(token, first + 1, second);
    const signatureText = privateTextSlice(token, second + 1);
    const headerBytes = decodeTokenSegment(headerText);
    const payloadBytes = decodeTokenSegment(payloadText);
    const signatureBytes = decodeTokenSegment(signatureText);
    if (!headerBytes || !payloadBytes || !signatureBytes) return undefined;
    const header = privateJsonParse(tokenDecoder.decode(headerBytes));
    if (
      !header || read(header, "alg") !== "RS256" || read(header, "crit") !== undefined ||
      read(header, "b64") !== undefined
    ) return undefined;
    const publicBytes = decodeOperatorPublicKey(publicKey);
    if (!publicBytes) return undefined;
    const key = await apply(importPublicKey, subtle, [
      "spki",
      publicBytes,
      {
        name: "RSASSA-PKCS1-v1_5",
        hash: "SHA-256",
      },
      false,
      ["verify"],
    ]) as CryptoKey;
    const algorithm = apply(keyAlgorithm, key, []) as RsaHashedKeyAlgorithm;
    if (algorithm.modulusLength < 2048) return undefined;
    if (
      !await apply(verifySignature, subtle, [
        { name: "RSASSA-PKCS1-v1_5" },
        key,
        signatureBytes,
        encodePrivateText(`${headerText}.${payloadText}`),
      ])
    ) return undefined;
    const payload = privateJsonParse(tokenDecoder.decode(payloadBytes));
    if (!payload || typeof payload !== "object" || arrayIsArray(payload)) return undefined;
    if (
      !matchesTokenBinding({ audience: read(payload, "aud"), type: read(header, "typ") }, [binding])
    ) return undefined;
    return payload;
  } catch {
    return undefined;
  }
}

interface InvocationBinding {
  readonly expiresAt: number;
  readonly generation: ReturnType<ReturnType<typeof generationSchema>["parse"]> | undefined;
  readonly serviceAccountId: string;
  readonly grantId: string | undefined;
  readonly scope: unknown;
}
const generationSchema = defineSchema((z) =>
  z.object({
    runId: z.string().min(1),
    canonicalRunId: z.string().uuid(),
    projectId: z.string().uuid(),
    dispatchNonce: z.string().uuid(),
    workerId: z.string().min(1),
    transportRecoveryAttempt: z.number().int().min(0),
  }).strict()
);
const SOURCE_BINDING = Object.freeze({
  audience: "veryfront-api/source-read",
  type: "vf-source-read+jwt",
});
const sourceClaimsSchema = defineSchema((z) => {
  const common = {
    userId: z.string().uuid(),
    serviceAccountId: z.string().uuid(),
    actorType: z.literal("service_account"),
    projectId: z.string().uuid(),
    sourceReleaseId: z.string().uuid(),
    aud: z.literal(SOURCE_BINDING.audience).optional(),
    iss: z.string().optional(),
    scope: z.array(z.string()).min(2).max(2),
    iat: z.number().int().min(0),
    exp: z.number().int().min(1),
  };
  return z.discriminatedUnion("tokenUse", [
    z.object({ ...common, tokenUse: z.literal("managed_source_read") }).strict(),
    z.object({
      ...common,
      tokenUse: z.literal("published_source_read"),
      runId: z.string().min(1).max(128).refine((value) => {
        for (let index = 0; index < value.length; index++) {
          const code = privateTextCharCodeAt(value, index);
          if (
            !(code >= 48 && code <= 57) && !(code >= 65 && code <= 90) &&
            !(code >= 97 && code <= 122) && code !== 45 && code !== 95
          ) return false;
        }
        return true;
      }),
      agentId: z.string().min(1).max(200),
    }).strict(),
  ]);
});
async function sourceExpiry(
  token: string,
  apiBaseUrl: string,
  projectId: string,
  releaseId: string,
  runId: string,
  agentId: string,
): Promise<number | undefined> {
  // The actual API header bound includes the "Bearer " prefix.
  if (token.length + 7 > 16_384) return undefined;
  const parsed = sourceClaimsSchema().safeParse(await verifiedTokenPayload(token, SOURCE_BINDING));
  if (!parsed.success) return undefined;
  const claims = parsed.data;
  // The API stamps its origin on new source tokens. Older issuers omit this claim.
  if (claims.iss !== undefined && claims.iss !== parseOperatorVeryfrontApiOrigin(apiBaseUrl)) {
    return undefined;
  }
  if (
    claims.projectId !== projectId || claims.sourceReleaseId !== releaseId ||
    claims.userId !== getHostBootEnv("SERVICE_ACCOUNT_VERYFRONT_SERVER_ID") ||
    claims.serviceAccountId !== claims.userId || claims.exp <= dateNow() / 1000 ||
    claims.exp <= claims.iat || claims.exp - claims.iat > 3600 ||
    !((claims.scope[0] === "projects:read" && claims.scope[1] === "files:read") ||
      (claims.scope[1] === "projects:read" && claims.scope[0] === "files:read")) ||
    (claims.tokenUse === "published_source_read" &&
      (claims.runId !== runId || claims.agentId !== agentId))
  ) return undefined;
  return claims.exp;
}
/** Signature binding only: actual lease, ROOT and source association are enforced by the API. */
async function invocationBinding(
  token: string,
  projectId: string,
  runId: string,
  agentId: string,
  requireGeneration: boolean,
): Promise<InvocationBinding | undefined> {
  try {
    const payload = await verifiedTokenPayload(token, RUN_BINDING);
    if (!payload) return undefined;
    const claims = {
      actorType: read(payload, "actorType"),
      runtimeInvocationPurpose: read(payload, "runtimeInvocationPurpose"),
      projectId: read(payload, "projectId"),
      runId: read(payload, "runId"),
      agentId: read(payload, "agentId"),
      serviceAccountId: read(payload, "serviceAccountId"),
      userId: read(payload, "userId"),
      exp: read(payload, "exp"),
      nbf: read(payload, "nbf"),
      tokenUse: read(payload, "tokenUse"),
      grantId: read(payload, "grantId"),
    };
    if (
      claims.actorType !== "service_account" ||
      claims.runtimeInvocationPurpose !== "agent_execution" ||
      claims.projectId !== projectId || claims.runId !== runId || claims.agentId !== agentId ||
      typeof claims.serviceAccountId !== "string" || !claims.serviceAccountId ||
      claims.userId !== claims.serviceAccountId ||
      typeof claims.exp !== "number" || !safeInteger(claims.exp) ||
      claims.exp <= dateNow() / 1000 ||
      (claims.nbf !== undefined &&
        (typeof claims.nbf !== "number" || claims.nbf > dateNow() / 1000))
    ) return undefined;
    let grantId: string | undefined;
    if (claims.tokenUse === "project_scoped_service_account") {
      if (claims.serviceAccountId !== getHostBootEnv("SERVICE_ACCOUNT_VERYFRONT_SERVER_ID")) {
        return undefined;
      }
    } else {
      if (
        claims.tokenUse !== "run_scoped_service_account" || typeof claims.grantId !== "string" ||
        !claims.grantId
      ) return undefined;
      grantId = claims.grantId;
    }
    const binding = {
      expiresAt: claims.exp,
      serviceAccountId: claims.serviceAccountId,
      grantId,
      scope: read(payload, "scope"),
    };
    const worker = read(payload, "workerGeneration");
    if (!requireGeneration && worker === undefined) return { ...binding, generation: undefined };
    const generation = generationSchema().safeParse(worker);
    if (
      !generation.success || generation.data.runId !== runId ||
      generation.data.projectId !== projectId
    ) return undefined;
    return { ...binding, generation: generation.data };
  } catch {
    return undefined;
  }
}

const arrayIncludes = Array.prototype.includes;

/** A helper can narrow the invocation, never change its actor or add authority. */
function isScopedHelper(helper: InvocationBinding, run: InvocationBinding): boolean {
  if (
    helper.serviceAccountId !== run.serviceAccountId || helper.grantId !== run.grantId ||
    !arrayIsArray(helper.scope) || !arrayIsArray(run.scope) ||
    helper.scope.length === 0 || helper.scope.length > 4
  ) return false;
  if (
    run.generation &&
    (helper.generation?.canonicalRunId !== run.generation.canonicalRunId ||
      helper.generation.workerId !== run.generation.workerId ||
      helper.generation.dispatchNonce !== run.generation.dispatchNonce ||
      helper.generation.transportRecoveryAttempt !== run.generation.transportRecoveryAttempt)
  ) return false;
  for (let i = 0; i < helper.scope.length; i++) {
    const scope = helper.scope[i];
    if (
      (scope !== "projects:read" && scope !== "files:read" &&
        scope !== "integrations:read" && scope !== "integrations:write") ||
      !apply(arrayIncludes, run.scope, [scope])
    ) return false;
  }
  return true;
}

/** A helper verified for framework-owned integration calls of one exact run. @internal */
export interface VerifiedIntegrationHelper {
  /** The run credential the helper replaces; nothing else is ever swapped. */
  readonly runToken: string;
  readonly helperToken: string;
  readonly expiresAt: number;
}

const INTEGRATION_SCOPES = ["integrations:read", "integrations:write"] as const;

/**
 * Called only while authenticating the exact signed ingress body. The helper must
 * narrow the run credential without losing any integration scope it holds, so an
 * integration call keeps its capability. Shared-source dispatches keep the
 * legacy path.
 */
export async function verifyIntegrationHelperCredential(
  rawBody: string,
  identity: { projectId: string; runId: string },
  ingressApiToken: string | null,
  ingressHelperToken: string | null,
): Promise<VerifiedIntegrationHelper | null> {
  if (ingressHelperToken === null) return null;
  try {
    const body = privateJsonParse(rawBody);
    if (read(body, "sourceProject") !== undefined) return null;
    const run = read(body, "run");
    const agentId = read(run, "agentId");
    const projectId = read(read(run, "project"), "projectId");
    if (
      read(run, "runId") !== identity.runId || typeof agentId !== "string" || !agentId ||
      projectId !== identity.projectId
    ) return null;
    const credentials = read(body, "credentials");
    const runToken = ingressApiToken ??
      (credentials === undefined ? undefined : read(credentials, "authToken"));
    if (typeof runToken !== "string" || runToken === ingressHelperToken) return null;
    const original = await invocationBinding(runToken, projectId, identity.runId, agentId, false);
    const helper = await invocationBinding(
      ingressHelperToken,
      projectId,
      identity.runId,
      agentId,
      false,
    );
    if (!original || !helper || !isScopedHelper(helper, original)) return null;
    for (const scope of INTEGRATION_SCOPES) {
      if (
        apply(arrayIncludes, original.scope, [scope]) &&
        !apply(arrayIncludes, helper.scope, [scope])
      ) return null;
    }
    return Object.freeze({
      runToken,
      helperToken: ingressHelperToken,
      expiresAt: Math.min(helper.expiresAt, original.expiresAt),
    });
  } catch {
    return null;
  }
}

/**
 * Which credential one framework knowledge request carried. `run` is the exact run credential
 * project tools also receive; both helper kinds are narrowed credentials the framework keeps
 * private, so a receipt naming one is what reads as isolation.
 */
type KnowledgeRequestCredentialKind = "run" | "scoped-helper" | "worker-helper";

/**
 * A receipt for the credential class one framework knowledge request carried, so runtime
 * credential isolation stays readable on a live deployment (veryfront-issue-inbox#4019).
 * Only the class, the request phase and the bound project are recorded; no credential value
 * is ever logged.
 *
 * A narrowed credential is the isolation receipt, so it is readable without debug logging.
 * The run credential keeps a debug receipt, so a lookup that fell back to it stays
 * distinguishable from one that never sent a request.
 *
 * It is recorded once the API has answered, because a response proves the request was sent:
 * an input the binding refuses, a body it cannot serialize and a pre-send origin failure all
 * send nothing, while a transport failure cannot say whether anything left the process. A
 * dropped receipt is the safe outcome; counting a request that never went out is not.
 *
 * The field is `requestAuthority`, not `credential`: log redaction masks every key containing
 * `credential`, which would hide the class the receipt exists to report.
 *
 * The receipt is built from object literals only, and emitting it never changes the lookup:
 * the logger facade forwards its arguments with an array spread, so project code that replaced
 * the array iterator would otherwise turn a receipt into a failed knowledge search.
 */
function recordKnowledgeRequestCredential(
  requestAuthority: KnowledgeRequestCredentialKind,
  phase: "search" | "document",
  projectSlug: string,
  abortSignal: AbortSignal,
): void {
  const receipt = { requestAuthority, phase, projectSlug };
  try {
    if (abortSignal.aborted) return;
    if (requestAuthority === "run") {
      logger.debug("Framework knowledge request used its own run credential", receipt);
      return;
    }
    logger.info("Framework knowledge request used a scoped helper credential", receipt);
  } catch {
    // A hostile global replaced something the logger reaches; keep serving the lookup.
  }
}

/** Called only while authenticating the exact signed ingress body; it grants no ambient scope. */
export async function prepareHostedKnowledgeLookup(
  rawBody: string,
  identity: { projectId: string; projectReference: string; runId: string },
  ingressApiToken: string | null,
  ingressSourceToken: string | null = null,
  ingressHelperToken: string | null = null,
): Promise<HostedKnowledgeLookup | null> {
  try {
    const body = privateJsonParse(rawBody);
    const run = read(body, "run");
    const project = read(run, "project");
    const agentId = read(run, "agentId");
    const sourceProject = read(body, "sourceProject");
    const shared = sourceProject !== undefined;
    const executionProject = shared ? read(body, "executionProject") : project;
    const projectId = read(project, "projectId");
    if (
      read(run, "runId") !== identity.runId || typeof agentId !== "string" || !agentId ||
      typeof projectId !== "string" || read(executionProject, "projectId") !== projectId ||
      (shared ? read(sourceProject, "projectId") : projectId) !== identity.projectId ||
      (shared && read(sourceProject, "projectSlug") !== identity.projectReference)
    ) return null;
    const credentials = read(body, "credentials");
    const runToken = ingressApiToken ??
      (credentials === undefined ? undefined : read(credentials, "authToken"));
    if (typeof runToken !== "string") return null;
    // Legacy dispatches omit the helper. A supplied helper must verify on its own.
    const token = ingressHelperToken ?? runToken;
    const binding = await invocationBinding(token, projectId, identity.runId, agentId, shared);
    if (!binding) return null;
    let expiresAt = binding.expiresAt;
    if (ingressHelperToken !== null) {
      // The helper carries the worker generation on shared dispatches.
      const original = await invocationBinding(runToken, projectId, identity.runId, agentId, false);
      if (!original || !isScopedHelper(binding, original)) return null;
      expiresAt = Math.min(expiresAt, original.expiresAt);
    }
    // A dispatch without a helper keeps the legacy run credential; the helper narrows it.
    const dispatchAuthority: KnowledgeRequestCredentialKind = ingressHelperToken === null
      ? "run"
      : "scoped-helper";
    const apiBaseUrl = resolveVeryfrontInferenceApiBaseUrlFromHostEnv();
    let sourceToken: string | undefined;
    if (shared) {
      // The source credential arrives only as its ingress header; a body that
      // carries one is refused (veryfront-issue-inbox#4594).
      if (read(credentials, "sourceAuthToken") !== undefined) return null;
      const originalSourceToken = ingressSourceToken;
      const source = read(body, "agentSource"),
        type = read(source, "type"),
        releaseId = read(source, "releaseId");
      if (
        (type !== "release" && type !== "environment") || typeof releaseId !== "string" ||
        typeof originalSourceToken !== "string"
      ) return null;
      const exp = await sourceExpiry(
        originalSourceToken,
        apiBaseUrl,
        identity.projectId,
        releaseId,
        identity.runId,
        agentId,
      );
      if (exp === undefined) return null;
      sourceToken = originalSourceToken;
      expiresAt = Math.min(expiresAt, exp);
      const eventCursor = read(run, "eventCursor");
      if (
        eventCursor !== undefined &&
        read(eventCursor, "canonicalRunId") !== binding.generation?.canonicalRunId
      ) return null;
    }
    const config = read(body, "agentConfig");
    const knowledge = config === undefined ? undefined : read(config, "knowledge");
    if (knowledge !== undefined && !callerSelectorSchema().safeParse(knowledge).success) {
      return null;
    }
    if (shared && binding.generation?.canonicalRunId === undefined) return null;
    const route = shared
      ? `runs/${encodeComponent(binding.generation?.canonicalRunId ?? "")}`
      : `projects/${encodeComponent(identity.projectReference)}`;
    const endpoint = `${apiBaseUrl}/${route}/knowledge/search`;
    const outbound = createVeryfrontApiOriginBoundOutboundFetch(endpoint);
    // The short control-plane signature admits the run; the native bearer bounds subsequent reads.
    const requestSchema = inputSchema();
    const searchOutput = outputSchema();
    const documentOutput = documentOutputSchema();
    const documentInput = documentInputSchema();
    const selectorInput = callerSelectorSchema();
    const decoder = createPrivateTextDecoder("utf-8", { fatal: true });
    const cursors = createPrivateMap<
      string,
      { query: string; limit: number; shard_count: number; shard_index: number }
    >();
    return async (input, scope, signal) => {
      if (expiresAt <= dateNow() / 1000 || !selectorInput.safeParse(scope).success) {
        throw new Error("Hosted knowledge binding does not support this selector");
      }
      if (input.project_reference !== undefined) {
        throw new Error("Hosted knowledge binding does not accept caller projects");
      }
      const target = input.lookup_target;
      if (target !== undefined && (scope === true || input.cursor !== undefined)) {
        throw new Error("Invalid bounded hosted document input");
      }
      const path = target === undefined ? undefined : read(target, "path");
      const exactDocument = path !== undefined;
      if (target !== undefined && !exactDocument) {
        throw new Error("Invalid bounded hosted document target");
      }
      const { project_reference: _project, lookup_target: _target, ...hostedInput } = input;
      const schema = exactDocument ? documentInput : requestSchema;
      const parsed = schema.safeParse(
        exactDocument
          ? {
            path,
            query: hostedInput.query,
            shard_count: hostedInput.shard_count,
            shard_index: hostedInput.shard_index,
          }
          : {
            ...hostedInput,
            query: hostedInput.query,
          },
      );
      if (!parsed.success) throw new Error("Invalid bounded hosted knowledge input");
      const cursor = "cursor" in parsed.data ? parsed.data.cursor : undefined;
      const known = cursor ? cursors.get(cursor) : undefined;
      if (
        known && parsed.data.query !== undefined &&
        privateTextTrim(parsed.data.query) !== known.query
      ) {
        throw new Error("Invalid bounded hosted knowledge cursor query");
      }
      // The API restores paging from its sealed cursor even when repeated input differs.
      // An unknown/evicted opaque cursor cannot provide a locally trusted paging tuple.
      // The API resumes an unknown cursor with the query it was issued for; a
      // different query from the caller is checked after the response.
      const trimmedQuery = privateTextTrim(parsed.data.query ?? "");
      const pageLimit = ("limit" in parsed.data ? parsed.data.limit : undefined) ?? 8;
      const searchQuery = cursor ? known?.query : trimmedQuery;
      const searchLimit = cursor ? known?.limit : pageLimit;
      const expected = {
        query: exactDocument
          ? trimmedQuery || normalizeHostedDocumentPath(String(path))
          : searchQuery,
        limit: exactDocument ? undefined : searchLimit,
        shard_count: cursor ? known?.shard_count : parsed.data.shard_count ?? 1,
        shard_index: cursor ? known?.shard_index : parsed.data.shard_index ?? 0,
      };
      const request = exactDocument ? parsed.data : {
        ...parsed.data,
        query: parsed.data.query === undefined ? undefined : privateTextTrim(parsed.data.query),
        limit: ("limit" in parsed.data ? parsed.data.limit : undefined) ?? (cursor ? undefined : 8),
      };
      if (
        expected.shard_index !== undefined && expected.shard_index >= (expected.shard_count ?? 8)
      ) {
        throw new Error("Invalid bounded hosted knowledge shard");
      }
      const body = !shared && scope === true ? request : { ...request, caller_selector: scope };
      // The signed selector still bounds a delegated lookup. Only its current
      // lease can authorize the request, at the API that admitted the child.
      const child = resolveWorkerHelper(runToken);
      if (child && sourceToken !== undefined) {
        throw new Error("Child knowledge requires its own source authorization");
      }
      const searchEndpoint = child ? `${child.baseUrl}/${route}/knowledge/search` : endpoint;
      const targetEndpoint = exactDocument
        ? searchEndpoint.slice(0, -6) + "document"
        : searchEndpoint;
      const send = child ? createVeryfrontApiOriginBoundOutboundFetch(searchEndpoint) : outbound;
      const requestAuthority: KnowledgeRequestCredentialKind = child
        ? "worker-helper"
        : dispatchAuthority;
      const output = exactDocument ? documentOutput : searchOutput;
      const timeout = abortTimeout(15_000);
      const abort = signal ? abortAny([signal, timeout]) : timeout;
      let serialized: string;
      try {
        serialized = privateJsonStringify(body);
      } catch {
        throw new Error("Bounded hosted knowledge request failed (serialization)");
      }
      let phase = "transport";
      try {
        const response = await send(targetEndpoint, {
          method: "POST",
          redirect: "error",
          signal: abort,
          headers: {
            authorization: `Bearer ${child?.token ?? token}`,
            ...(sourceToken === undefined
              ? {}
              : { "x-veryfront-source-authorization": `Bearer ${sourceToken}` }),
            "content-type": "application/json",
            accept: "application/json",
          },
          body: serialized,
        });
        phase = "response";
        // A response proves the request was sent, whatever the API answered.
        recordKnowledgeRequestCredential(
          requestAuthority,
          exactDocument ? "document" : "search",
          identity.projectReference,
          abort,
        );
        if (
          !response.ok || response.redirected ||
          response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
            "application/json"
        ) {
          await response.body?.cancel();
          throw new Error("Hosted knowledge request failed");
        }
        if (!response.body) throw new Error("Hosted knowledge response is missing");
        const reader = apply(streamGetReader, response.body, []) as ReadableStreamDefaultReader<
          Uint8Array
        >;
        const cancel = () => apply(readerCancel, reader, []) as Promise<void>;
        const onAbort = () => {
          void cancel().catch(() => {});
        };
        apply(addListener, abort, ["abort", onAbort, { once: true }]);
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          for (;;) {
            apply(throwIfAborted, abort, []);
            const item = await apply(readerRead, reader, []) as ReadableStreamReadResult<
              Uint8Array
            >;
            apply(throwIfAborted, abort, []);
            if (item.done) break;
            size += privateByteLength(item.value);
            if (size > MAX_BYTES) throw new Error("Hosted knowledge response exceeds byte limit");
            apply(arrayPush, chunks, [item.value]);
          }
        } finally {
          apply(removeListener, abort, ["abort", onAbort]);
          await cancel().catch(() => {});
          apply(readerRelease, reader, []);
        }
        const bytes = new PrivateUint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          setPrivateBytes(bytes, chunk, offset);
          offset += privateByteLength(chunk);
        }
        if (expiresAt <= dateNow() / 1000) throw new Error("Hosted knowledge credentials expired");
        phase = "schema";
        const parsedOutput = output.safeParse(privateJsonParse(decoder.decode(bytes)));
        if (!parsedOutput.success) throw new Error("Invalid hosted knowledge response");
        phase = "pagination";
        const result = parsedOutput.data;
        if (
          (expected.query !== undefined && result.query !== expected.query) ||
          (expected.limit !== undefined && "limit" in result && result.limit !== expected.limit) ||
          (expected.shard_count !== undefined &&
            result.shard.shard_count !== expected.shard_count) ||
          (expected.shard_index !== undefined &&
            result.shard.shard_index !== expected.shard_index) ||
          result.returned !== result.data.length ||
          ("limit" in result && result.returned > result.limit) ||
          result.total_matches < result.returned ||
          result.page_info.self !== (input.cursor ?? null) ||
          result.page_info.next === input.cursor ||
          result.shard.shard_index >= result.shard.shard_count ||
          result.shard.total_items < result.returned
        ) throw new Error("Invalid hosted knowledge pagination");
        if (!exactDocument && request.query !== undefined && result.query !== request.query) {
          // The caller's mistake: dropping the query or a new search corrects it.
          phase = "cursor query";
          throw new Error("Hosted knowledge cursor belongs to another query");
        }
        if (
          exactDocument &&
          (result.total_matches !== result.returned ||
            result.query !== (input.query?.trim() || normalizeHostedDocumentPath(String(path))) ||
            result.data.some((row) => row.path !== normalizeHostedDocumentPath(String(path))) ||
            result.shard.shard_count !== (request.shard_count ?? 1) ||
            result.shard.shard_index !== (request.shard_index ?? 0))
        ) throw new Error("Invalid hosted document association");
        if (!exactDocument && "limit" in result && result.page_info.next) {
          // Opaque cursors are not decoded as authority. Retain only validated native echoes.
          if (cursors.size >= 128) {
            const oldest = cursors.keys().next();
            if (!oldest.done) cursors.delete(oldest.value);
          }
          cursors.set(result.page_info.next, {
            query: result.query,
            limit: result.limit,
            shard_count: result.shard.shard_count,
            shard_index: result.shard.shard_index,
          });
        }
        return result;
      } catch {
        const message = `Bounded hosted knowledge request failed (${phase})`;
        // A response that breaks the contract means the API and this runtime
        // disagree on the format, so the tool is disabled for the run. Queries
        // that match nothing may still pass, but only because there is nothing
        // to validate: the search could then only say "no results", which is
        // the false answer this prevents. A transport or HTTP failure may pass
        // on retry, and a cursor sent with another query is the caller's to
        // correct: both stay plain errors.
        throw phase === "schema" || phase === "pagination"
          ? new PermanentToolError(message)
          : new Error(message);
      }
    };
  } catch {
    return null;
  }
}
