import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { AgentRuntime } from "#veryfront/agent/runtime/index.ts";
import {
  enterSerializedTurn,
  isStatefulTurnCycleError,
  withRuntimeTurnLineage,
} from "./stateful-turn-lineage.ts";

const runtime = () => ({}) as AgentRuntime;

function catchError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** Root one holds A, root two holds B, then root two delegates to A. */
async function crossDelegate(rootOneDelegatesToB: boolean): Promise<unknown> {
  const a = runtime(), b = runtime();
  const rootTwoHoldsB = Promise.withResolvers<void>();
  const rootOneReady = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const rootOne = withRuntimeTurnLineage(a, async () => {
    const releaseA = enterSerializedTurn(a);
    await rootTwoHoldsB.promise;
    const releaseB = rootOneDelegatesToB
      ? withRuntimeTurnLineage(b, () => enterSerializedTurn(b))
      : () => {};
    rootOneReady.resolve();
    await finished.promise;
    releaseB();
    releaseA();
  });
  const rootTwo = withRuntimeTurnLineage(b, async () => {
    const releaseB = enterSerializedTurn(b);
    rootTwoHoldsB.resolve();
    await rootOneReady.promise;
    try {
      return catchError(() => withRuntimeTurnLineage(a, () => enterSerializedTurn(a))?.());
    } finally {
      finished.resolve();
      releaseB();
    }
  });
  const [, error] = await Promise.all([rootOne, rootTwo]);
  return error;
}

describe("agent/runtime/stateful-turn-lineage", () => {
  it("does nothing outside a turn or for another runtime", () => {
    const a = runtime(), b = runtime();
    enterSerializedTurn(a)();
    withRuntimeTurnLineage(a, () => enterSerializedTurn(b)());
  });

  it("lets independent turns on one runtime queue behind each other", () => {
    const a = runtime();
    const releases = [1, 2, 3].map(() => withRuntimeTurnLineage(a, () => enterSerializedTurn(a)));
    for (const release of releases) release();
  });

  it("refuses a delegated turn that waits on its own active ancestor", () => {
    const a = runtime();
    withRuntimeTurnLineage(a, () => {
      const release = enterSerializedTurn(a);
      const error = catchError(() => withRuntimeTurnLineage(a, () => enterSerializedTurn(a)));
      assert(error instanceof Error);
      assertEquals(isStatefulTurnCycleError(error), true);
      release();
    });
  });

  it("allows the delegation once the ancestor's turn has been released", () => {
    const a = runtime();
    withRuntimeTurnLineage(a, () => {
      const release = enterSerializedTurn(a);
      release();
      release();
      withRuntimeTurnLineage(a, () => enterSerializedTurn(a))();
    });
  });

  it("refuses two roots that each delegate to the runtime the other holds", async () => {
    assertEquals(isStatefulTurnCycleError(await crossDelegate(true)), true);
  });

  it("queues a cross delegation that cannot deadlock", async () => {
    assertEquals(await crossDelegate(false), undefined);
  });

  it("identifies only its own cycle errors", () => {
    assertEquals(isStatefulTurnCycleError(new Error("cycle")), false);
    assertEquals(isStatefulTurnCycleError(null), false);
    assertEquals(isStatefulTurnCycleError("cycle"), false);
  });
});
