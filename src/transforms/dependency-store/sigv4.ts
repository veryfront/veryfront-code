/**
 * AWS Signature Version 4 for one request with a known body, as S3-compatible
 * object stores accept it. Uses Web Crypto only.
 *
 * @module transforms/dependency-store/sigv4
 */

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

// The secret key passes through these. They are taken when this module loads,
// so a later replacement of the globals is never handed the key.
const ReflectApply = Reflect.apply;
const subtle = crypto.subtle;
const SubtleDigest = subtle.digest;
const SubtleImportKey = subtle.importKey;
const SubtleSign = subtle.sign;
const TextEncoderEncode = TextEncoder.prototype.encode;
const encoder = new TextEncoder();

function utf8(text: string): Uint8Array {
  return ReflectApply(TextEncoderEncode, encoder, [text]) as Uint8Array;
}

function toHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(data: Uint8Array): Promise<string> {
  return toHex(await ReflectApply(SubtleDigest, subtle, ["SHA-256", data]) as ArrayBuffer);
}

async function hmac(key: ArrayBuffer | Uint8Array, message: string): Promise<ArrayBuffer> {
  const cryptoKey = await ReflectApply(SubtleImportKey, subtle, [
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  ]) as CryptoKey;
  return await ReflectApply(SubtleSign, subtle, ["HMAC", cryptoKey, utf8(message)]) as ArrayBuffer;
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
export async function signRequest(
  request: SignableRequest,
  credentials: SigningCredentials,
  now: Date = new Date(),
): Promise<Record<string, string>> {
  const timestamp = now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const date = timestamp.slice(0, 8);
  const payloadHash = await sha256Hex(request.body);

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
    await sha256Hex(utf8(canonicalRequest)),
  ].join("\n");

  let key: ArrayBuffer = await hmac(utf8(`AWS4${credentials.secretAccessKey}`), date);
  for (const part of [credentials.region, SERVICE, "aws4_request"]) key = await hmac(key, part);
  const signature = toHex(await hmac(key, stringToSign));

  return {
    ...headers,
    authorization:
      `${ALGORITHM} Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}
