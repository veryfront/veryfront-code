/**
 * DPoP (RFC 9449) proofs for the delegated user grant of a hosted run.
 *
 * Each run gets one ECDSA P-256 key pair. The private key is made with
 * `extractable: false`, so even its holder cannot export it, and only the
 * delegated user credential module holds it, next to the grant. A proof binds
 * one request (method and URL without query) to that key, and to the grant
 * through `ath`, so a grant bound to the key (`cnf.jkt`) is useless without it.
 *
 * Every intrinsic is captured when the module loads, so project code that
 * patches WebCrypto, `JSON` or the encoders later never sees a proof being made.
 *
 * @module agent/hosted/delegated-user-dpop
 */

const apply = Reflect.apply;
const ObjectFreeze = Object.freeze;
const ObjectHasOwn = Object.hasOwn;
const JSONStringify = JSON.stringify;
const NativeUint8Array = Uint8Array;
const NativeTextEncoder = TextEncoder;
const TextEncoderEncode = TextEncoder.prototype.encode;
const NativeBtoa = globalThis.btoa;
const StringFromCharCode = String.fromCharCode;
const StringReplaceAll = String.prototype.replaceAll;
const MathFloor = Math.floor;
const NativeURL = URL;
const URLOriginGetter = Object.getOwnPropertyDescriptor(URL.prototype, "origin")!.get!;
const URLPathnameGetter = Object.getOwnPropertyDescriptor(URL.prototype, "pathname")!.get!;
const NativeCrypto = globalThis.crypto;
const NativeSubtle = NativeCrypto?.subtle;
const CryptoRandomUUID = NativeCrypto?.randomUUID;
const SubtleGenerateKey = NativeSubtle?.generateKey;
const SubtleExportKey = NativeSubtle?.exportKey;
const SubtleSign = NativeSubtle?.sign;
const SubtleDigest = NativeSubtle?.digest;
const TypedArrayLengthGetter = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  "length",
)!.get!;

const encoder = new NativeTextEncoder();

const KEY_ALGORITHM = ObjectFreeze({ __proto__: null, name: "ECDSA", namedCurve: "P-256" });
const SIGN_ALGORITHM = ObjectFreeze({ __proto__: null, name: "ECDSA", hash: "SHA-256" });
const SIGN_USAGES: KeyUsage[] = ["sign"];

/**
 * A run's proof key. The private key cannot be exported; the public JWK and
 * its RFC 7638 thumbprint are made once, with it.
 */
export type DelegatedProofKey = Readonly<{
  privateKey: CryptoKey;
  /** The JOSE header of every proof, already base64url encoded. */
  encodedHeader: string;
  /** RFC 7638 SHA-256 thumbprint of the public JWK, base64url. */
  thumbprint: string;
}>;

/** What one proof covers. */
export type DelegatedProofClaims = {
  /** HTTP method of the request. */
  method: string;
  /** The request URL. Its query and fragment are dropped. */
  url: string;
  /** Unix milliseconds; written as `iat` in seconds. */
  nowMs: number;
  /** The grant the request presents, hashed into `ath`. Omitted for the run token. */
  accessToken?: string;
};

function encodeText(value: string): Uint8Array {
  return apply(TextEncoderEncode, encoder, [value]) as Uint8Array;
}

function base64UrlBytes(bytes: Uint8Array): string {
  const length = apply(TypedArrayLengthGetter, bytes, []) as number;
  let binary = "";
  for (let index = 0; index < length; index++) {
    binary += StringFromCharCode(bytes[index]!);
  }
  const base64 = NativeBtoa(binary);
  return apply(
    StringReplaceAll,
    apply(StringReplaceAll, apply(StringReplaceAll, base64, ["+", "-"]), ["/", "_"]),
    ["=", ""],
  ) as string;
}

function base64UrlJson(value: unknown): string {
  return base64UrlBytes(encodeText(JSONStringify(value)));
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest =
    await (apply(SubtleDigest, NativeSubtle, ["SHA-256", encodeText(value)]) as Promise<
      ArrayBuffer
    >);
  return base64UrlBytes(new NativeUint8Array(digest));
}

function ownString(source: unknown, key: string): string {
  if (typeof source !== "object" || source === null) throw new TypeError("Unusable proof key");
  const value = apply(ObjectHasOwn, undefined, [source, key])
    ? (source as Record<string, unknown>)[key]
    : undefined;
  if (typeof value !== "string" || value.length === 0) throw new TypeError("Unusable proof key");
  return value;
}

/**
 * Make a run's proof key, or undefined when this runtime has no WebCrypto
 * ECDSA. The caller keeps the result private: nothing here retains it.
 */
export async function createDelegatedProofKey(): Promise<DelegatedProofKey | undefined> {
  if (
    NativeSubtle === undefined || SubtleGenerateKey === undefined ||
    SubtleExportKey === undefined || SubtleSign === undefined || SubtleDigest === undefined
  ) {
    return undefined;
  }
  try {
    const pair = await (apply(SubtleGenerateKey, NativeSubtle, [
      KEY_ALGORITHM,
      // The private key can never be exported, by this module or anyone else.
      false,
      SIGN_USAGES,
    ]) as Promise<CryptoKeyPair>);
    // Read from the native pair before anything else can observe it.
    const privateKey = pair.privateKey;
    const publicKey = pair.publicKey;
    const exported: unknown = await (apply(SubtleExportKey, NativeSubtle, [
      "jwk",
      publicKey,
    ]) as Promise<unknown>);
    // Only the public members, in RFC 7638 order, so the header carries no
    // private member and the thumbprint input is canonical.
    const jwk = {
      __proto__: null,
      crv: ownString(exported, "crv"),
      kty: ownString(exported, "kty"),
      x: ownString(exported, "x"),
      y: ownString(exported, "y"),
    };
    const thumbprint = await sha256Base64Url(JSONStringify(jwk));
    const encodedHeader = base64UrlJson({
      __proto__: null,
      typ: "dpop+jwt",
      alg: "ES256",
      jwk,
    });
    return ObjectFreeze({ privateKey, encodedHeader, thumbprint });
  } catch {
    return undefined;
  }
}

/** The `htu` of a request: its URL without query or fragment. */
export function delegatedProofTarget(url: string): string {
  const parsed = new NativeURL(url);
  return `${apply(URLOriginGetter, parsed, [])}${apply(URLPathnameGetter, parsed, [])}`;
}

/**
 * Sign one DPoP proof with a fresh `jti`. Each request, the retry after a
 * renewal included, needs its own.
 */
export async function signDelegatedProof(
  key: DelegatedProofKey,
  claims: DelegatedProofClaims,
): Promise<string> {
  const payload: Record<string, unknown> = {
    __proto__: null,
    jti: apply(CryptoRandomUUID, NativeCrypto, []) as string,
    htm: claims.method,
    htu: delegatedProofTarget(claims.url),
    iat: MathFloor(claims.nowMs / 1000),
  };
  if (claims.accessToken !== undefined) {
    payload.ath = await sha256Base64Url(claims.accessToken);
  }
  const signingInput = `${key.encodedHeader}.${base64UrlJson(payload)}`;
  const signature = await (apply(SubtleSign, NativeSubtle, [
    SIGN_ALGORITHM,
    key.privateKey,
    encodeText(signingInput),
  ]) as Promise<ArrayBuffer>);
  // WebCrypto ECDSA signatures are already the JWS form (r || s).
  return `${signingInput}.${base64UrlBytes(new NativeUint8Array(signature))}`;
}
