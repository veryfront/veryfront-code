const MAX_EXPIRY_PAYLOAD_LENGTH = 8_192;
// Match the proxy's service-token-project limits for project routing.
const MAX_PROJECT_PAYLOAD_LENGTH = 64 * 1024;
const MAX_PROJECT_ID_LENGTH = 512;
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
  const limit = name === "projectId" ? MAX_PROJECT_PAYLOAD_LENGTH : MAX_EXPIRY_PAYLOAD_LENGTH;
  if (claimsSegment.length === 0 || claimsSegment.length > limit) {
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
  if (!IntrinsicObjectHasOwn(claims, name)) return undefined;
  const value = (claims as Record<string, unknown>)[name];
  if (name === "exp") return value;
  return typeof value === "string" && value.length > 0 && value.length <= MAX_PROJECT_ID_LENGTH
    ? value
    : undefined;
}
