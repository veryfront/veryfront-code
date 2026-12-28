/**
 * Test helpers that stamp API-signed fixture tokens with the audience (`aud`
 * claim) and type (`typ` header) veryfront-api puts on every purpose-limited
 * token, as `token-binding.ts` requires.
 */
import {
  RUN_BINDING,
  RUN_CONTROL_BINDING,
  RUN_EVENTS_BINDING,
  type TokenBinding,
} from "./token-binding.ts";

export { RUN_BINDING, RUN_CONTROL_BINDING, RUN_EVENTS_BINDING };
export type { TokenBinding };

/**
 * The source read binding veryfront-api stamps on `managed_source_read` and
 * `published_source_read` tokens, which `src/knowledge/hosted-runtime-lookup.ts`
 * verifies.
 */
export const SOURCE_READ_BINDING: TokenBinding = Object.freeze({
  audience: "veryfront-api/source-read",
  type: "vf-source-read+jwt",
});

function base64UrlJson(value: unknown): string {
  return btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * The binding veryfront-api stamps on a token by its `tokenUse`, for a fixture
 * that names a use this runtime verifies. A login session (no `tokenUse`) and
 * a use this runtime does not verify get none. The API binds every run
 * cancellation bearer to run control whatever its use, so a fixture for one
 * passes `RUN_CONTROL_BINDING` explicitly.
 */
export function apiTokenBinding(tokenUse: unknown): TokenBinding | undefined {
  switch (tokenUse) {
    case "project_scoped_service_account":
    case "run_scoped_service_account":
    case "projectless_run_user":
      return RUN_BINDING;
    case "run_event_writer":
      return RUN_EVENTS_BINDING;
    case "projectless_run_cancellation":
      return RUN_CONTROL_BINDING;
    case "managed_source_read":
    case "published_source_read":
      return SOURCE_READ_BINDING;
    default:
      return undefined;
  }
}

/** The JWT header the API signs a token for `binding` with. */
export function boundJwtHeader(binding: TokenBinding): { alg: "RS256"; typ: string } {
  return { alg: "RS256", typ: binding.type };
}

/** `boundJwtHeader(binding)`, base64url encoded as a token's first segment. */
export function encodedBoundJwtHeader(binding: TokenBinding): string {
  return base64UrlJson(boundJwtHeader(binding));
}

/** `claims` with the audience the API stamps for `binding`. */
export function withBindingAudience<T extends object>(
  claims: T,
  binding: TokenBinding,
): T & { aud: string } {
  return { ...claims, aud: binding.audience };
}

/**
 * A bearer whose header carries `binding`'s type, for a verifier whose
 * signature check is stubbed to return fixture claims. `label` keeps distinct
 * fixture bearers distinct strings.
 */
export function boundBearer(binding: TokenBinding, label = "signed"): string {
  return `${encodedBoundJwtHeader(binding)}.${base64UrlJson({ label })}.signature`;
}

/** A bearer with only the generic `JWT` type, as a token signed before binding. */
export function genericBearer(label = "signed"): string {
  return `${base64UrlJson({ alg: "RS256", typ: "JWT" })}.${base64UrlJson({ label })}.signature`;
}
