/**
 * AWS Signature Version 4 for one request with a known body, as S3-compatible
 * object stores accept it. Synchronous, so key material never crosses a promise.
 *
 * @module transforms/dependency-store/sigv4
 */
import { createHmac, Hmac } from "node:crypto";
import { privateSha256Hex } from "#veryfront/security/private-sha256.ts";

export interface SigningCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region: string;
}

export interface SignableRequest {
  readonly method: string;
  readonly url: URL;
  /** Headers to send and sign. `host` and the `x-amz-*` headers are added. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

const SERVICE = "s3";
const ALGORITHM = "AWS4-HMAC-SHA256";

// The secret key and the keys derived from it pass through these only. They
// are taken when this module loads and run synchronously, so key material is
// never a value some later-installed hook is handed.
const apply = Reflect.apply;
const nativeCreateHmac = createHmac;
const hmacUpdate = Hmac.prototype.update;
const hmacDigest = Hmac.prototype.digest;

const encoder = new TextEncoder();
const encode = TextEncoder.prototype.encode;

/** Keys go in as bytes, so the runtime converts no key text itself. */
function hmac(key: Uint8Array, message: string): Uint8Array {
  const mac = nativeCreateHmac("sha256", key);
  apply(hmacUpdate, mac, [message, "utf8"]);
  return apply(hmacDigest, mac, []) as Uint8Array;
}

function hmacHex(key: Uint8Array, message: string): string {
  const mac = nativeCreateHmac("sha256", key);
  apply(hmacUpdate, mac, [message, "utf8"]);
  return apply(hmacDigest, mac, ["hex"]) as string;
}

/** RFC 3986 encoding of one path segment or query component. */
function encodeComponent(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * The order the signature is defined over: by code unit, never by locale.
 */
function byCodeUnit(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function canonicalPath(url: URL): string {
  return url.pathname.split("/").map((segment) => encodeComponent(decodeURIComponent(segment)))
    .join("/") || "/";
}

function canonicalQuery(url: URL): string {
  return [...url.searchParams.entries()]
    .map(([name, value]) => [encodeComponent(name), encodeComponent(value)] as const)
    .sort(([a, x], [b, y]) => byCodeUnit(a, b) || byCodeUnit(x, y))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
}

/** The headers to send, including `authorization`. */
export function signRequest(
  request: SignableRequest,
  credentials: SigningCredentials,
  now: Date = new Date(),
): Record<string, string> {
  const timestamp = now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const date = timestamp.slice(0, 8);
  const payloadHash = privateSha256Hex(request.body);

  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    headers[name.toLowerCase()] = value.trim().replace(/\s+/g, " ");
  }
  headers.host = request.url.host;
  headers["x-amz-content-sha256"] = payloadHash;
  headers["x-amz-date"] = timestamp;

  const names = Object.keys(headers).sort(byCodeUnit);
  const signedHeaders = names.join(";");
  const canonicalRequest = [
    request.method.toUpperCase(),
    canonicalPath(request.url),
    canonicalQuery(request.url),
    ...names.map((name) => `${name}:${headers[name]}`),
    "",
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${date}/${credentials.region}/${SERVICE}/aws4_request`;
  const stringToSign = [
    ALGORITHM,
    timestamp,
    scope,
    privateSha256Hex(canonicalRequest),
  ].join("\n");

  let key = hmac(apply(encode, encoder, [`AWS4${credentials.secretAccessKey}`]), date);
  for (const part of [credentials.region, SERVICE, "aws4_request"]) key = hmac(key, part);
  const signature = hmacHex(key, stringToSign);

  return {
    ...headers,
    authorization:
      `${ALGORITHM} Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}
