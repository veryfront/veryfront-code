/** Private native invocation capability context; never a public credential store. @internal */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  consumeVerifiedControlPlaneKnowledgeLookup,
  type VerifiedControlPlaneRequestClaims,
} from "#veryfront/internal-agents/control-plane-auth.ts";
import { chainPrivatePromise } from "#veryfront/security/private-promise.ts";
import { withResponseCleanup } from "#veryfront/server/handlers/request/response-cleanup.ts";
import {
  readResponseValue,
  ResponseBodyGet,
} from "#veryfront/server/handlers/request/native-response.ts";
import {
  bindHostedKnowledgeSelector,
  type HostedKnowledgeLookup,
} from "./hosted-runtime-lookup.ts";
import type { ProjectKnowledgeScopeSelector } from "./index.ts";

type Scope = { lookup: HostedKnowledgeLookup | null; revoke: () => void };
const storage = new AsyncLocalStorage<Scope>();
const NativePromise = Promise;
const nativeHasInstance = Function.prototype[Symbol.hasInstance];
const NativeAbortController = AbortController;
const abortAny = AbortSignal.any;
const abortController = AbortController.prototype.abort;
const signalGet = Object.getOwnPropertyDescriptor(AbortController.prototype, "signal")!.get!;
const apply = Reflect.apply;
const defineProperty = Object.defineProperty;
const prototype = AsyncLocalStorage.prototype;
const run = prototype.run;
const getStore = prototype.getStore;
for (const name of ["disable", "enterWith", "getStore", "run"] as const) {
  defineProperty(storage, name, { value: prototype[name], configurable: false, writable: false });
}

/** A verified object is consumed once; a clone, user credential or replay grants nothing. */
export function runWithVerifiedHostedKnowledge<T>(
  claims: VerifiedControlPlaneRequestClaims,
  fn: () => T,
  hostSelector: ProjectKnowledgeScopeSelector | undefined,
): T {
  const consumed = consumeVerifiedControlPlaneKnowledgeLookup(claims);
  const nativeLookup = consumed ? bindHostedKnowledgeSelector(consumed, hostSelector) : null;
  const lifetime = new NativeAbortController();
  const lifetimeSignal = apply(signalGet, lifetime, []) as AbortSignal;
  let active = true;
  const revoke = () => {
    if (!active) return;
    active = false;
    apply(abortController, lifetime, []);
  };
  const lookup: HostedKnowledgeLookup | null = nativeLookup
    ? async (input, selector, signal) => {
      if (!active) throw new Error("Verified hosted knowledge run has settled");
      const result = await nativeLookup(
        input,
        selector,
        signal ? abortAny([signal, lifetimeSignal]) : lifetimeSignal,
      );
      if (!active) throw new Error("Verified hosted knowledge run has settled");
      return result;
    }
    : null;
  const scope: Scope = { lookup, revoke };
  const finish = (value: unknown) => {
    // Native responses retain the run scope through their legitimate streaming callbacks.
    let isResponse = false;
    try {
      readResponseValue(value as Response, ResponseBodyGet);
      isResponse = true;
    } catch { /* not a native response */ }
    if (isResponse && active) {
      return withResponseCleanup(
        value as Response,
        revoke,
        // Capability settlement must not discard buffered terminal stream events.
        apply(signalGet, new NativeAbortController(), []) as AbortSignal,
        <U>(fn: () => U) => apply(run, storage, [scope, fn]) as U,
      );
    }
    revoke();
    return value;
  };
  return apply(run, storage, [scope, () => {
    try {
      const result = fn();
      if (apply(nativeHasInstance, NativePromise, [result])) {
        return chainPrivatePromise(result as Promise<unknown>, finish, (error) => {
          revoke();
          throw error;
        });
      }
      return finish(result);
    } catch (error) {
      revoke();
      throw error;
    }
  }]) as T;
}

/** Only framework-marked knowledge tools consult this private host scope. */
export function getHostedKnowledgeLookupScope(): HostedKnowledgeLookup | null | undefined {
  return (apply(getStore, storage, []) as Scope | undefined)?.lookup;
}

/** Capture only revocation, never transferable lookup authority, at native stream ingress. */
export function captureHostedKnowledgeRevocation(): () => void {
  return (apply(getStore, storage, []) as Scope | undefined)?.revoke ?? (() => {});
}
