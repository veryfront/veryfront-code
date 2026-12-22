/**
 * Audience (`aud`) and type (`typ` header) of the API-signed tokens this
 * runtime verifies, and which token uses each runtime entry point admits.
 *
 * Mirrors veryfront-api `src/lib/auth/first-party-token-binding.ts`. Tokens
 * without an audience or with the generic `JWT` type are accepted while
 * `TOKEN_BINDING_REQUIRED` is false; a present audience or type must match.
 */
import { readOwnDataProperty } from "#veryfront/agent/runtime/data-property-descriptor.ts";

const ArrayIsArray = Array.isArray;
const JsonParse = JSON.parse;
const StringToUpperCase = String.prototype.toUpperCase;
const StringSplit = String.prototype.split;
const ReflectApply = Reflect.apply;
const ObjectFreeze = Object.freeze;

export const TOKEN_BINDING_REQUIRED = false;

export const API_AUDIENCE = "veryfront-api";
export const RUN_EVENTS_AUDIENCE = "veryfront-api/run-events";
export const RUNTIME_AUDIENCE = "veryfront-runtime";

export const RUN_TOKEN_TYPE = "vf-run+jwt";
export const RUN_EVENTS_TOKEN_TYPE = "vf-run-events+jwt";
export const RUN_CONTROL_TOKEN_TYPE = "vf-run-control+jwt";

export type TokenBinding = Readonly<{ audience: string; type: string }>;

export const RUN_BINDING: TokenBinding = ObjectFreeze({
  audience: API_AUDIENCE,
  type: RUN_TOKEN_TYPE,
});
export const RUN_EVENTS_BINDING: TokenBinding = ObjectFreeze({
  audience: RUN_EVENTS_AUDIENCE,
  type: RUN_EVENTS_TOKEN_TYPE,
});
export const RUN_CONTROL_BINDING: TokenBinding = ObjectFreeze({
  audience: RUNTIME_AUDIENCE,
  type: RUN_CONTROL_TOKEN_TYPE,
});

/**
 * Token uses the base request authenticator admits. A user session carries no
 * `tokenUse`. The cancellation-only use is admitted only on a request the run
 * cancellation route registers.
 */
const REQUEST_TOKEN_USES: readonly (string | undefined)[] = ObjectFreeze([
  undefined,
  "project_scoped_service_account",
  "run_scoped_service_account",
  "projectless_run_user",
]);
export const RUN_CANCELLATION_TOKEN_USE = "projectless_run_cancellation";

function isGenericType(type: unknown): boolean {
  return type === undefined ||
    (typeof type === "string" && ReflectApply(StringToUpperCase, type, []) === "JWT");
}

function hasExactAudience(audience: unknown, expected: string): boolean {
  if (typeof audience === "string") return audience === expected;
  return ArrayIsArray(audience) &&
    readOwnDataProperty(audience, "length", "Token audience") === 1 &&
    readOwnDataProperty(audience, 0, "Token audience") === expected;
}

/** True when the token carries one of `bindings`, or (until required) neither an audience nor a purpose type. */
export function matchesTokenBinding(
  claims: { audience: unknown; type: unknown },
  bindings: readonly TokenBinding[],
  required = TOKEN_BINDING_REQUIRED,
): boolean {
  if (claims.audience === undefined && isGenericType(claims.type)) return !required;
  for (let index = 0; index < bindings.length; index++) {
    const binding = bindings[index]!;
    const audienceMatches = claims.audience === undefined
      ? !required
      : hasExactAudience(claims.audience, binding.audience);
    const typeMatches = isGenericType(claims.type) ? !required : claims.type === binding.type;
    if (audienceMatches && typeMatches) return true;
  }
  return false;
}

/**
 * Whether the base request authenticator admits a verified token.
 *
 * A session is admitted with no audience other than the API's and no purpose
 * type. A run credential is admitted with the run binding. The run control
 * binding and the cancellation-only use are admitted only when the run
 * cancellation route registered the request.
 */
export function isAdmittedRequestToken(
  claims: { tokenUse: unknown; audience: unknown; type: unknown },
  admitRunCancellation: boolean,
  required = TOKEN_BINDING_REQUIRED,
): boolean {
  const { tokenUse } = claims;
  if (tokenUse === RUN_CANCELLATION_TOKEN_USE) {
    return admitRunCancellation && matchesTokenBinding(claims, [RUN_CONTROL_BINDING], required);
  }
  let known = false;
  for (let index = 0; index < REQUEST_TOKEN_USES.length; index++) {
    if (REQUEST_TOKEN_USES[index] === tokenUse) known = true;
  }
  if (!known) return false;
  if (tokenUse === undefined) {
    if (
      claims.audience !== undefined && !hasExactAudience(claims.audience, API_AUDIENCE) &&
      !(admitRunCancellation && hasExactAudience(claims.audience, RUNTIME_AUDIENCE))
    ) return false;
    if (isGenericType(claims.type)) return true;
    return admitRunCancellation && claims.type === RUN_CONTROL_TOKEN_TYPE;
  }
  return matchesTokenBinding(
    claims,
    admitRunCancellation ? [RUN_BINDING, RUN_CONTROL_BINDING] : [RUN_BINDING],
    required,
  );
}

/** Read `typ` from a token's header. Call only after its signature has been verified. */
export function readTokenType(token: string, decodeBase64Url: (input: string) => string): unknown {
  try {
    const header = ReflectApply(StringSplit, token, ["."])[0];
    if (typeof header !== "string" || !header) return undefined;
    const parsed: unknown = JsonParse(decodeBase64Url(header));
    if (typeof parsed !== "object" || parsed === null || ArrayIsArray(parsed)) return undefined;
    return readOwnDataProperty(parsed, "typ", "Token header", false);
  } catch {
    return undefined;
  }
}
