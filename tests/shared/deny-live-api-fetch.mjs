/**
 * Node and Bun test lanes have no Deno permissions, so nothing stops a test
 * from reaching Veryfront's live APIs. Without a base URL the framework falls
 * back to production's, so a test with a fixture token (vf_test) would call it
 * and leave failed API key audits there. Deno lanes deny the same hosts with
 * --deny-net (PROVIDER_EGRESS_HOSTS in scripts/test/suites.ts).
 */
export const LIVE_API_HOSTS = Object.freeze(["api.veryfront.com", "api.veryfront.org"]);

function requestHost(input) {
  try {
    const url = typeof input === "string" || input instanceof URL ? input : input?.url;
    return new URL(String(url)).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Make fetch to a live Veryfront API fail like a network error. */
export function denyLiveApiFetch(target = globalThis) {
  const original = target.fetch;
  if (typeof original !== "function" || original.__vfDeniesLiveApi) return;
  const guarded = function fetch(input, init) {
    const host = requestHost(input);
    if (host && LIVE_API_HOSTS.includes(host)) {
      return Promise.reject(new TypeError(`Test processes may not reach ${host}`));
    }
    return Reflect.apply(original, this, [input, init]);
  };
  Object.defineProperty(guarded, "__vfDeniesLiveApi", { value: true });
  target.fetch = guarded;
}

denyLiveApiFetch();
