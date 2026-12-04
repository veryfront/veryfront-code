/** Private native invocation capability context; never a public credential store. @internal */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  consumeVerifiedControlPlaneKnowledgeLookup,
  type VerifiedControlPlaneRequestClaims,
} from "#veryfront/internal-agents/control-plane-auth.ts";
import {
  bindHostedKnowledgeSelector,
  type HostedKnowledgeLookup,
} from "./hosted-runtime-lookup.ts";
import type { ProjectKnowledgeScopeSelector } from "./index.ts";

const storage = new AsyncLocalStorage<HostedKnowledgeLookup | null>();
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
  const lookup = consumeVerifiedControlPlaneKnowledgeLookup(claims);
  const bound = lookup ? bindHostedKnowledgeSelector(lookup, hostSelector) : null;
  return apply(run, storage, [bound, fn]) as T;
}

/** Only framework-marked knowledge tools consult this private host scope. */
export function getHostedKnowledgeLookupScope(): HostedKnowledgeLookup | null | undefined {
  return apply(getStore, storage, []) as HostedKnowledgeLookup | null | undefined;
}
