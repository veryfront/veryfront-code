/**
 * Unverified JWT claim readers.
 *
 * These readers decide which credential this process offers for a control-plane
 * call. They grant nothing: the API verifies every token it receives, so a
 * forged claim can only narrow what this process attempts.
 *
 * @module
 */

const applyIntrinsic = Reflect.apply;
const stringReplace = String.prototype.replace;
const stringSplit = String.prototype.split;
const stringCharCodeAt = String.prototype.charCodeAt;
const nativeAtob = globalThis.atob;
const nativeJsonParse = JSON.parse;
const NativeTextDecoder = TextDecoder;
const NativeUint8Array = Uint8Array;
const isArray = Array.isArray;

function readUnverifiedTokenClaims(token: string): Record<string, unknown> | undefined {
  const parts = applyIntrinsic(stringSplit, token, ["."]) as string[];
  const payload = parts[1];
  if (parts.length !== 3 || !payload) return undefined;
  try {
    const normalized = applyIntrinsic(stringReplace, payload, [/-/g, "+"]) as string;
    const base64 = applyIntrinsic(stringReplace, normalized, [/_/g, "/"]) as string;
    const binary = applyIntrinsic(nativeAtob, globalThis, [
      base64 + "=".repeat((4 - (base64.length % 4)) % 4),
    ]) as string;
    const bytes = new NativeUint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) {
      bytes[index] = applyIntrinsic(stringCharCodeAt, binary, [index]) as number;
    }
    const claims: unknown = applyIntrinsic(nativeJsonParse, JSON, [
      new NativeTextDecoder().decode(bytes),
    ]);
    return claims && typeof claims === "object" ? claims as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads `tokenUse` from a JWT without verifying it. It only decides that a
 * credential minted for one use is not offered for another.
 */
export function readUnverifiedTokenUse(token: string): unknown {
  return readUnverifiedTokenClaims(token)?.tokenUse;
}

/**
 * Reads the `scope` claim of a JWT as a string list, without verifying it.
 *
 * Returns `undefined` when the token carries no readable scope list. A caller
 * must not read that as an empty scope list: an opaque credential states its
 * scopes nowhere, so only a present list proves which scopes are absent.
 */
export function readUnverifiedTokenScopes(token: string): readonly string[] | undefined {
  const scope = readUnverifiedTokenClaims(token)?.scope;
  if (!isArray(scope)) return undefined;
  const scopes: string[] = [];
  for (let index = 0; index < scope.length; index++) {
    const entry: unknown = scope[index];
    if (typeof entry === "string") scopes[scopes.length] = entry;
  }
  return scopes;
}
