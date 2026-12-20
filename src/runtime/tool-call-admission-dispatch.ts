import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentRunToolCallAdmissionReceipt } from "./tool-call-admission-receipt.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";

// Captured before tenant code can replace them on the shared prototype. A
// replaced `run` or `getStore` would otherwise receive the admission scope,
// with its receipt and admission callback, on every call below.
const apply = Reflect.apply;
const asyncLocalStorageRun = AsyncLocalStorage.prototype.run;
const asyncLocalStorageGetStore = AsyncLocalStorage.prototype.getStore;
const objectFreeze = Object.freeze;

const storage = new AsyncLocalStorage<{
  active: boolean;
  readonly receipt: Readonly<AgentRunToolCallAdmissionReceipt>;
  readonly assertActive: () => void;
  readonly source?: AdmitExecutorToolCall;
}>();

type AdmissionScope = typeof storage extends AsyncLocalStorage<infer T> ? T : never;

function currentScope(): AdmissionScope | undefined {
  return apply(asyncLocalStorageGetStore, storage, []) as AdmissionScope | undefined;
}

export type AdmitExecutorToolCall = (
  call: { occurrenceId: string; toolCallId: string },
  signal: AbortSignal,
) => Promise<AgentRunToolCallAdmissionReceipt>;

const owners = createPrivateWeakStore<
  AdmitExecutorToolCall,
  Readonly<{
    runId: string;
    canonicalRunId: string;
    projectId: string;
  }>
>();

/** Bind the callback to its privately held writer; these routing selectors confer no authority. */
export function bindToolCallAdmissionOwner(
  callback: AdmitExecutorToolCall,
  owner: { runId: string; canonicalRunId: string; projectId: string },
): void {
  if (owners.get(callback)) throw new TypeError("Tool-call admission owner already bound");
  owners.set(callback, objectFreeze({ ...owner }));
}

export function getToolCallAdmissionOwner(callback: AdmitExecutorToolCall) {
  return owners.get(callback);
}

/** Internal broker scope. Correlation fields in caller context never install a receipt. */
export async function runWithToolCallAdmissionReceipt<T>(
  receipt: AgentRunToolCallAdmissionReceipt,
  assertActive: () => void,
  operation: () => Promise<T>,
  source?: AdmitExecutorToolCall,
): Promise<T> {
  assertActive();
  const scope = { active: true, receipt: objectFreeze({ ...receipt }), assertActive, source };
  try {
    return await (apply(asyncLocalStorageRun, storage, [scope, operation]) as Promise<T>);
  } finally {
    scope.active = false;
  }
}

export function getCurrentToolCallAdmissionReceipt():
  | Readonly<AgentRunToolCallAdmissionReceipt>
  | undefined {
  const scope = currentScope();
  if (!scope?.active) return undefined;
  scope.assertActive();
  return scope.receipt;
}

/** Internal opaque callback identity, never a credential or caller-selected proof. */
export function getCurrentToolCallAdmissionSource(): AdmitExecutorToolCall | undefined {
  const scope = currentScope();
  if (!scope?.active) return undefined;
  scope.assertActive();
  return scope.source;
}
