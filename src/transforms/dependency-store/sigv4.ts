/**
 * AWS Signature Version 4 for one request with a known body, as S3-compatible
 * object stores accept it. Synchronous, so key material never crosses a promise.
 *
 * @module transforms/dependency-store/sigv4
 */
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

// The secret key and the keys derived from it are hashed here, in plain
// arithmetic on arrays this module creates. Nothing below calls a method that
// can be replaced after this module loads, and nothing is asynchronous.
const apply = Reflect.apply;
const Bytes = Uint8Array;
const Words = Uint32Array;
const encoder = new TextEncoder();
const encode = TextEncoder.prototype.encode;
const HEX = "0123456789abcdef";
// An array's own length, whatever a `length` property says later.
const typedArrayLength = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  "length",
)!.get!;

function lengthOf(bytes: Uint8Array): number {
  return apply(typedArrayLength, bytes, []);
}
const BLOCK_BYTES = 64;

const ROUND_CONSTANTS = new Words([
  0x428a2f98,
  0x71374491,
  0xb5c0fbcf,
  0xe9b5dba5,
  0x3956c25b,
  0x59f111f1,
  0x923f82a4,
  0xab1c5ed5,
  0xd807aa98,
  0x12835b01,
  0x243185be,
  0x550c7dc3,
  0x72be5d74,
  0x80deb1fe,
  0x9bdc06a7,
  0xc19bf174,
  0xe49b69c1,
  0xefbe4786,
  0x0fc19dc6,
  0x240ca1cc,
  0x2de92c6f,
  0x4a7484aa,
  0x5cb0a9dc,
  0x76f988da,
  0x983e5152,
  0xa831c66d,
  0xb00327c8,
  0xbf597fc7,
  0xc6e00bf3,
  0xd5a79147,
  0x06ca6351,
  0x14292967,
  0x27b70a85,
  0x2e1b2138,
  0x4d2c6dfc,
  0x53380d13,
  0x650a7354,
  0x766a0abb,
  0x81c2c92e,
  0x92722c85,
  0xa2bfe8a1,
  0xa81a664b,
  0xc24b8b70,
  0xc76c51a3,
  0xd192e819,
  0xd6990624,
  0xf40e3585,
  0x106aa070,
  0x19a4c116,
  0x1e376c08,
  0x2748774c,
  0x34b0bcb5,
  0x391c0cb3,
  0x4ed8aa4a,
  0x5b9cca4f,
  0x682e6ff3,
  0x748f82ee,
  0x78a5636f,
  0x84c87814,
  0x8cc70208,
  0x90befffa,
  0xa4506ceb,
  0xbef9a3f7,
  0xc67178f2,
]);

function rotate(word: number, bits: number): number {
  return (word >>> bits) | (word << (32 - bits));
}

function utf8(text: string): Uint8Array {
  return apply(encode, encoder, [text]);
}

/** SHA-256 (FIPS 180-4) of `data`. */
function sha256(data: Uint8Array): Uint8Array {
  const length = lengthOf(data);
  const padded = new Bytes(((length + 9 + BLOCK_BYTES - 1) >> 6) << 6);
  for (let i = 0; i < length; i += 1) padded[i] = data[i]!;
  padded[length] = 0x80;
  // The message length in bits, big-endian, in the last eight bytes.
  const high = (length / 0x20000000) | 0;
  const low = (length << 3) >>> 0;
  for (let i = 0; i < 4; i += 1) {
    padded[lengthOf(padded) - 8 + i] = (high >>> (24 - 8 * i)) & 0xff;
    padded[lengthOf(padded) - 4 + i] = (low >>> (24 - 8 * i)) & 0xff;
  }

  const state = new Words([
    0x6a09e667,
    0xbb67ae85,
    0x3c6ef372,
    0xa54ff53a,
    0x510e527f,
    0x9b05688c,
    0x1f83d9ab,
    0x5be0cd19,
  ]);
  const w = new Words(BLOCK_BYTES);
  for (let offset = 0; offset < lengthOf(padded); offset += BLOCK_BYTES) {
    for (let t = 0; t < 16; t += 1) {
      const at = offset + 4 * t;
      w[t] = (padded[at]! << 24) | (padded[at + 1]! << 16) | (padded[at + 2]! << 8) |
        padded[at + 3]!;
    }
    for (let t = 16; t < BLOCK_BYTES; t += 1) {
      const x = w[t - 15]!;
      const y = w[t - 2]!;
      const s0 = rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3);
      const s1 = rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10);
      w[t] = w[t - 16]! + s0 + w[t - 7]! + s1;
    }
    let a = state[0]!, b = state[1]!, c = state[2]!, d = state[3]!;
    let e = state[4]!, f = state[5]!, g = state[6]!, h = state[7]!;
    for (let t = 0; t < BLOCK_BYTES; t += 1) {
      const s1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25);
      const choose = (e & f) ^ (~e & g);
      const t1 = (h + s1 + choose + ROUND_CONSTANTS[t]! + w[t]!) >>> 0;
      const s0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    state[0] = state[0]! + a;
    state[1] = state[1]! + b;
    state[2] = state[2]! + c;
    state[3] = state[3]! + d;
    state[4] = state[4]! + e;
    state[5] = state[5]! + f;
    state[6] = state[6]! + g;
    state[7] = state[7]! + h;
  }

  const digest = new Bytes(32);
  for (let i = 0; i < 32; i += 1) digest[i] = (state[i >> 2]! >>> (24 - 8 * (i & 3))) & 0xff;
  return digest;
}

/** HMAC-SHA256 (RFC 2104). */
function hmac(key: Uint8Array, message: string): Uint8Array {
  const text = utf8(message);
  const blockKey = lengthOf(key) > BLOCK_BYTES ? sha256(key) : key;
  const inner = new Bytes(BLOCK_BYTES + lengthOf(text));
  const outer = new Bytes(BLOCK_BYTES + 32);
  for (let i = 0; i < BLOCK_BYTES; i += 1) {
    const byte = i < lengthOf(blockKey) ? blockKey[i]! : 0;
    inner[i] = byte ^ 0x36;
    outer[i] = byte ^ 0x5c;
  }
  for (let i = 0; i < lengthOf(text); i += 1) inner[BLOCK_BYTES + i] = text[i]!;
  const innerDigest = sha256(inner);
  for (let i = 0; i < 32; i += 1) outer[BLOCK_BYTES + i] = innerDigest[i]!;
  return sha256(outer);
}

/** @internal Exported for testing only. */
export const __hmacSha256ForTests = hmac;

function hex(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < lengthOf(bytes); i += 1) text += HEX[bytes[i]! >> 4]! + HEX[bytes[i]! & 15]!;
  return text;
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

  let key = hmac(utf8(`AWS4${credentials.secretAccessKey}`), date);
  for (const part of [credentials.region, SERVICE, "aws4_request"]) key = hmac(key, part);
  const signature = hex(hmac(key, stringToSign));

  return {
    ...headers,
    authorization:
      `${ALGORITHM} Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}
