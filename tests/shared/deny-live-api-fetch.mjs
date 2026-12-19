/**
 * Node and Bun test lanes have no Deno permissions, so nothing stops a test
 * from reaching Veryfront's live APIs. Without a base URL the framework falls
 * back to production's, so a test with a fixture token (vf_test) would call it
 * and leave failed API key audits there. Deno lanes deny the same hosts with
 * --deny-net (PROVIDER_EGRESS_HOSTS in scripts/test/suites.ts).
 *
 * Two seams, because the framework has two ways out:
 * - global fetch, for plain requests;
 * - DNS, for the pinned transport (platform/compat/http/pinned-fetch.ts). It
 *   resolves each host through node:dns/promises when it sends, and connects
 *   with node:https. With no address it refuses to send. node:net, node:tls
 *   and node:http are left alone: that transport refuses to run when they are
 *   patched.
 */
import dns from "node:dns";
import nodeModule from "node:module";

export const LIVE_API_HOSTS = Object.freeze(["api.veryfront.com", "api.veryfront.org"]);

const denied = { count: 0 };
/** How many requests and lookups this process refused; tests read it. */
export function deniedLiveApiRequests() {
  return denied.count;
}
// Source tests run in Deno too, so they read the count without importing this file.
Object.defineProperty(globalThis, Symbol.for("veryfront.test.deniedLiveApiRequests"), {
  value: deniedLiveApiRequests,
  configurable: true,
});

function isLiveApiHost(hostname) {
  if (typeof hostname !== "string") return false;
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return LIVE_API_HOSTS.includes(host);
}

function requestHost(input) {
  try {
    const url = typeof input === "string" || input instanceof URL ? input : input?.url;
    return new URL(String(url)).hostname;
  } catch {
    return undefined;
  }
}

function notFound(syscall, hostname) {
  denied.count++;
  const error = new Error(`${syscall} ENOTFOUND ${hostname} (test processes may not reach it)`);
  error.code = "ENOTFOUND";
  error.syscall = syscall;
  error.hostname = hostname;
  return error;
}

/**
 * Make fetch to a live Veryfront API fail like a network error.
 * @param {{ fetch?: unknown }} [target]
 */
export function denyLiveApiFetch(target = globalThis) {
  const original = target.fetch;
  if (typeof original !== "function" || original.__vfDeniesLiveApi) return;
  const guarded = function fetch(input, init) {
    const host = requestHost(input);
    if (isLiveApiHost(host)) {
      denied.count++;
      return Promise.reject(new TypeError(`Test processes may not reach ${host}`));
    }
    return Reflect.apply(original, this, [input, init]);
  };
  Object.defineProperty(guarded, "__vfDeniesLiveApi", { value: true });
  target.fetch = guarded;
}

/**
 * Make DNS answer "not found" for the live Veryfront APIs.
 * @param {Record<string, unknown>} [callbackApi]
 * @param {Record<string, unknown>} [promiseApi]
 */
export function denyLiveApiDns(callbackApi = dns, promiseApi = dns.promises) {
  for (const name of ["resolve4", "resolve6", "resolve", "lookup"]) {
    const original = promiseApi?.[name];
    if (typeof original === "function" && !original.__vfDeniesLiveApi) {
      const guarded = function (hostname, ...rest) {
        if (isLiveApiHost(hostname)) return Promise.reject(notFound(name, hostname));
        return Reflect.apply(original, this, [hostname, ...rest]);
      };
      Object.defineProperty(guarded, "__vfDeniesLiveApi", { value: true });
      promiseApi[name] = guarded;
    }
    const originalCallback = callbackApi?.[name];
    if (typeof originalCallback === "function" && !originalCallback.__vfDeniesLiveApi) {
      const guarded = function (hostname, ...rest) {
        const callback = rest[rest.length - 1];
        if (isLiveApiHost(hostname) && typeof callback === "function") {
          const error = notFound(name, hostname);
          queueMicrotask(() => callback(error));
          return;
        }
        return Reflect.apply(originalCallback, this, [hostname, ...rest]);
      };
      Object.defineProperty(guarded, "__vfDeniesLiveApi", { value: true });
      callbackApi[name] = guarded;
    }
  }
  // ESM namespaces of built-ins (import("node:dns/promises")) copy their
  // exports; this pushes the guarded functions into them.
  if (typeof nodeModule.syncBuiltinESMExports === "function") nodeModule.syncBuiltinESMExports();
}

denyLiveApiFetch();
denyLiveApiDns();
