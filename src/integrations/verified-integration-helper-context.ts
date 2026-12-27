/**
 * Private run scope for the scoped integration helper credential; never a public
 * credential store. Framework-owned integration calls swap the run credential
 * for the narrower helper only inside the exact verified run that carried it.
 * @internal
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  consumeVerifiedControlPlaneIntegrationHelper,
  type VerifiedControlPlaneRequestClaims,
} from "#veryfront/internal-agents/control-plane-auth.ts";
import type { VerifiedIntegrationHelper } from "#veryfront/knowledge/hosted-runtime-lookup.ts";
import { chainPrivatePromise } from "#veryfront/security/private-promise.ts";
import { withResponseCleanup } from "#veryfront/server/handlers/request/response-cleanup.ts";
import {
  readResponseValue,
  ResponseBodyGet,
} from "#veryfront/server/handlers/request/native-response.ts";

type Scope = { helper: VerifiedIntegrationHelper | null; active: boolean };
const storage = new AsyncLocalStorage<Scope>();
const NativePromise = Promise;
const nativeHasInstance = Function.prototype[Symbol.hasInstance];
const NativeAbortController = AbortController;
const signalGet = Object.getOwnPropertyDescriptor(AbortController.prototype, "signal")!.get!;
const apply = Reflect.apply;
const defineProperty = Object.defineProperty;
const dateNow = Date.now;
const prototype = AsyncLocalStorage.prototype;
const run = prototype.run;
const getStore = prototype.getStore;
for (const name of ["disable", "enterWith", "getStore", "run"] as const) {
  defineProperty(storage, name, { value: prototype[name], configurable: false, writable: false });
}

/** A verified object is consumed once; a clone, user credential or replay grants nothing. */
export function runWithVerifiedIntegrationHelper<T>(
  claims: VerifiedControlPlaneRequestClaims,
  fn: () => T,
): T {
  const scope: Scope = {
    helper: consumeVerifiedControlPlaneIntegrationHelper(claims),
    active: true,
  };
  const revoke = () => {
    scope.active = false;
  };
  const finish = (value: unknown) => {
    // Native responses retain the run scope through their legitimate streaming callbacks.
    let isResponse = false;
    try {
      readResponseValue(value as Response, ResponseBodyGet);
      isResponse = true;
    } catch { /* not a native response */ }
    if (isResponse && scope.active && scope.helper) {
      return withResponseCleanup(
        value as Response,
        revoke,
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

/**
 * The scoped helper that replaces `runToken` for a framework integration call, or
 * `runToken` itself when no live helper narrows that exact credential.
 */
export function resolveIntegrationCallToken(runToken: string): string {
  const scope = apply(getStore, storage, []) as Scope | undefined;
  const helper = scope?.active ? scope.helper : null;
  if (!helper || helper.runToken !== runToken || helper.expiresAt <= dateNow() / 1000) {
    return runToken;
  }
  return helper.helperToken;
}
