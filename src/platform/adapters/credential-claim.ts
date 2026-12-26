const MAX_CREDENTIAL_CLAIMS_LENGTH = 8_192;
const IntrinsicReflectApply = Reflect.apply;
const StringPrototypeSplit = String.prototype.split;
const StringPrototypeReplaceAll = String.prototype.replaceAll;
const IntrinsicAtob = atob;
const JsonParse = JSON.parse;
const IntrinsicArrayIsArray = Array.isArray;
const IntrinsicObjectHasOwn = Object.hasOwn;

/** Unverified routing and cache hints only. The API validates the credential on each read. */
export function readCredentialClaim(token: string, name: "exp" | "projectId"): unknown {
  const segments = IntrinsicReflectApply(StringPrototypeSplit, token, ["."]) as string[];
  const claimsSegment = segments.length === 3 ? segments[1]! : "";
  if (claimsSegment.length === 0 || claimsSegment.length > MAX_CREDENTIAL_CLAIMS_LENGTH) {
    return undefined;
  }
  let claims: unknown;
  try {
    const base64 = IntrinsicReflectApply(StringPrototypeReplaceAll, claimsSegment, ["-", "+"]);
    claims = JsonParse(
      IntrinsicAtob(IntrinsicReflectApply(StringPrototypeReplaceAll, base64, ["_", "/"])),
    );
  } catch {
    return undefined;
  }
  if (claims === null || typeof claims !== "object" || IntrinsicArrayIsArray(claims)) {
    return undefined;
  }
  return IntrinsicObjectHasOwn(claims, name)
    ? (claims as Record<string, unknown>)[name]
    : undefined;
}
