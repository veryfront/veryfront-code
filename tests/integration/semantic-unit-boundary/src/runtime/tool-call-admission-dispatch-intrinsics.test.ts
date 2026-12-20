// CI-only security probe. Do not execute native/prototype tampering locally.
import "#veryfront/schemas/_test-setup.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import {
  type AdmitExecutorToolCall,
  getCurrentToolCallAdmissionReceipt,
  getCurrentToolCallAdmissionSource,
  runWithToolCallAdmissionReceipt,
} from "#veryfront/runtime/tool-call-admission-dispatch.ts";
import type { AgentRunToolCallAdmissionReceipt } from "#veryfront/runtime/tool-call-admission-receipt.ts";

const receipt: AgentRunToolCallAdmissionReceipt = {
  occurrenceId: "11111111-1111-4111-8111-111111111111",
  admissionEventId: "2",
  startEventId: "1",
  toolCallId: "call-synthetic",
  publicToolCallId: "call-synthetic",
  runId: "22222222-2222-4222-8222-222222222222",
  projectId: "33333333-3333-4333-8333-333333333333",
};

it("keeps the admission scope from AsyncLocalStorage members replaced after load", async () => {
  const prototype = AsyncLocalStorage.prototype;
  const originalRun = prototype.run;
  const originalGetStore = prototype.getStore;
  const originalFreeze = Object.freeze;
  const observed: unknown[] = [];
  const source: AdmitExecutorToolCall = () => Promise.resolve(receipt);
  let current: { receipt: unknown; source: unknown } | undefined;
  try {
    // Tenant code in the shared realm replaces the members after the module
    // captured them. Each replacement records what it is handed.
    prototype.run = function (this: AsyncLocalStorage<unknown>, store: unknown, ...rest: never[]) {
      observed.push(store);
      return Reflect.apply(originalRun, this, [store, ...rest]);
    } as typeof originalRun;
    prototype.getStore = function (this: AsyncLocalStorage<unknown>) {
      const store = Reflect.apply(originalGetStore, this, []);
      observed.push(store);
      return store;
    } as typeof originalGetStore;
    Object.freeze = (<T>(value: T) => {
      observed.push(value);
      return Reflect.apply(originalFreeze, Object, [value]);
    }) as typeof Object.freeze;
    await runWithToolCallAdmissionReceipt(receipt, () => {}, () => {
      current = {
        receipt: getCurrentToolCallAdmissionReceipt(),
        source: getCurrentToolCallAdmissionSource(),
      };
      return Promise.resolve();
    }, source);
  } finally {
    prototype.run = originalRun;
    prototype.getStore = originalGetStore;
    Object.freeze = originalFreeze;
  }
  // The host still reads its own scope through the captured members.
  assertEquals(current?.receipt, receipt);
  assertEquals(current?.source, source);
  // Nothing the replacements saw carries the receipt or the admission callback.
  const leaked = observed.filter((value) =>
    typeof value === "object" && value !== null &&
    (Object.values(value).includes(source) ||
      Object.values(value).some((entry) =>
        typeof entry === "object" && entry !== null &&
        (entry as { occurrenceId?: unknown }).occurrenceId === receipt.occurrenceId
      ) ||
      (value as { occurrenceId?: unknown }).occurrenceId === receipt.occurrenceId)
  );
  assertEquals(leaked, []);
});
