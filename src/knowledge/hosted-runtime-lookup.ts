import { createPrivateMap } from "#veryfront/security/private-map.ts";
/** Host-only bounded retrieval for an authenticated native project invocation. @internal */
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
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";
import { PermanentToolError } from "#veryfront/tool/permanent-tool-error.ts";
import type {
  ProjectKnowledgeLookupInput,
  ProjectKnowledgeLookupOutput,
  ProjectKnowledgeScopeSelector,
} from "./index.ts";

ensureBuiltinSchemaValidator();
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

export type HostedKnowledgeLookup = (
  input: ProjectKnowledgeLookupInput,
  scope: ProjectKnowledgeScopeSelector | undefined,
  signal?: AbortSignal,
) => Promise<ProjectKnowledgeLookupOutput>;

/** This verifies the actual native token, not authority inferred from caller context. */
async function invocationExpiry(
  token: string,
  projectId: string,
  runId: string,
  agentId: string,
): Promise<number | undefined> {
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
      audience: read(payload, "aud"),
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
        (typeof claims.nbf !== "number" || claims.nbf > dateNow() / 1000)) ||
      !matchesTokenBinding({ audience: claims.audience, type: read(header, "typ") }, [RUN_BINDING])
    ) return undefined;
    if (claims.tokenUse === "project_scoped_service_account") {
      if (claims.serviceAccountId !== getHostBootEnv("SERVICE_ACCOUNT_VERYFRONT_SERVER_ID")) {
        return undefined;
      }
    } else if (
      claims.tokenUse !== "run_scoped_service_account" || typeof claims.grantId !== "string" ||
      !claims.grantId
    ) return undefined;
    return claims.exp;
  } catch {
    return undefined;
  }
}

/** Called only while authenticating the exact signed ingress body; it grants no ambient scope. */
export async function prepareHostedKnowledgeLookup(
  rawBody: string,
  identity: { projectId: string; projectReference: string; runId: string },
  ingressApiToken: string | null,
): Promise<HostedKnowledgeLookup | null> {
  try {
    const body = privateJsonParse(rawBody);
    const run = read(body, "run");
    const project = read(run, "project");
    const agentId = read(run, "agentId");
    if (
      read(body, "sourceProject") !== undefined || read(run, "runId") !== identity.runId ||
      typeof agentId !== "string" || !agentId || read(project, "projectId") !== identity.projectId
    ) return null;
    const credentials = read(body, "credentials");
    const token = ingressApiToken ??
      (credentials === undefined ? undefined : read(credentials, "authToken"));
    if (typeof token !== "string") return null;
    const exp = await invocationExpiry(token, identity.projectId, identity.runId, agentId);
    if (exp === undefined) return null;
    const config = read(body, "agentConfig");
    const knowledge = config === undefined ? undefined : read(config, "knowledge");
    // Custom selectors keep their existing manifest semantics until the API can
    // bind their intersection and counts to the persisted native ROOT selector.
    if (knowledge !== undefined && knowledge !== true) return null;
    const endpoint = `${resolveVeryfrontInferenceApiBaseUrlFromHostEnv()}/projects/${
      encodeComponent(identity.projectReference)
    }/knowledge/search`;
    const outbound = createVeryfrontApiOriginBoundOutboundFetch(endpoint);
    // The short control-plane signature admits the run; the native bearer bounds subsequent reads.
    const expiresAt = exp;
    const requestSchema = inputSchema();
    const output = outputSchema();
    const parseInput = requestSchema.safeParse;
    const parseOutput = output.safeParse;
    const decoder = createPrivateTextDecoder("utf-8", { fatal: true });
    const cursors = createPrivateMap<
      string,
      { query: string; limit: number; shard_count: number; shard_index: number }
    >();
    return async (input, scope, signal) => {
      if (expiresAt <= dateNow() / 1000 || scope !== true) {
        throw new Error("Hosted knowledge binding does not support this selector");
      }
      if (input.project_reference !== undefined || input.lookup_target !== undefined) {
        throw new Error("Hosted knowledge binding does not accept caller targets");
      }
      const { project_reference: _project, lookup_target: _target, ...hostedInput } = input;
      const parsed = apply(parseInput, requestSchema, [hostedInput]) as ReturnType<
        typeof parseInput
      >;
      if (!parsed.success) throw new Error("Invalid bounded hosted knowledge input");
      const known = parsed.data.cursor ? cursors.get(parsed.data.cursor) : undefined;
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
      const expected = {
        query: parsed.data.cursor ? known?.query : privateTextTrim(parsed.data.query ?? ""),
        limit: parsed.data.cursor ? known?.limit : parsed.data.limit ?? 8,
        shard_count: parsed.data.cursor ? known?.shard_count : parsed.data.shard_count ?? 1,
        shard_index: parsed.data.cursor ? known?.shard_index : parsed.data.shard_index ?? 0,
      };
      const request = {
        ...parsed.data,
        query: parsed.data.query === undefined ? undefined : privateTextTrim(parsed.data.query),
        limit: parsed.data.limit ?? (parsed.data.cursor ? undefined : 8),
      };
      if (
        expected.shard_index !== undefined && expected.shard_index >= (expected.shard_count ?? 8)
      ) {
        throw new Error("Invalid bounded hosted knowledge shard");
      }
      const timeout = abortTimeout(15_000);
      const abort = signal ? abortAny([signal, timeout]) : timeout;
      let phase = "transport";
      try {
        const response = await outbound(endpoint, {
          method: "POST",
          redirect: "error",
          signal: abort,
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            accept: "application/json",
          },
          body: privateJsonStringify(request),
        });
        phase = "response";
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
        phase = "schema";
        const parsedOutput = apply(parseOutput, output, [
          privateJsonParse(decoder.decode(bytes)),
        ]) as ReturnType<typeof parseOutput>;
        if (!parsedOutput.success) throw new Error("Invalid hosted knowledge response");
        phase = "pagination";
        const result = parsedOutput.data;
        if (
          (expected.query !== undefined && result.query !== expected.query) ||
          (expected.limit !== undefined && result.limit !== expected.limit) ||
          (expected.shard_count !== undefined &&
            result.shard.shard_count !== expected.shard_count) ||
          (expected.shard_index !== undefined &&
            result.shard.shard_index !== expected.shard_index) ||
          result.returned !== result.data.length || result.returned > result.limit ||
          result.total_matches < result.returned ||
          result.page_info.self !== (request.cursor ?? null) ||
          result.page_info.next === request.cursor ||
          result.shard.shard_index >= result.shard.shard_count ||
          result.shard.total_items < result.returned
        ) throw new Error("Invalid hosted knowledge pagination");
        if (request.query !== undefined && result.query !== request.query) {
          // The caller's mistake: dropping the query or a new search corrects it.
          phase = "cursor query";
          throw new Error("Hosted knowledge cursor belongs to another query");
        }
        if (result.page_info.next) {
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
