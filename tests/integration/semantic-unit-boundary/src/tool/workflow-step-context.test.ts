/**
 * The workflow tool step marker against replaced reflection globals.
 *
 * These cases replace `Object.defineProperty` and `Reflect` methods on the shared
 * realm, so they belong in the semantic integration suite.
 */
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ToolExecutionContext } from "#veryfront/tool";
import {
  clearWorkflowToolStepContext,
  isWorkflowToolStepContext,
  markWorkflowToolStepContext,
} from "#veryfront/tool/workflow-step-context.ts";

type Patch = readonly [target: object, key: string, replacement: unknown];

/** Replace each method for one synchronous callback, then put the originals back. */
function withReplacedGlobals<T>(patches: readonly Patch[], callback: () => T): T {
  const originals = patches.map(([target, key]) =>
    [target, key, Reflect.getOwnPropertyDescriptor(target, key)!] as const
  );
  for (const [target, key, replacement] of patches) {
    Reflect.defineProperty(target, key, {
      value: replacement,
      configurable: true,
      writable: true,
    });
  }
  try {
    return callback();
  } finally {
    for (const [target, key, descriptor] of originals) {
      Reflect.defineProperty(target, key, descriptor);
    }
  }
}

describe("workflow tool step marker with replaced globals", () => {
  it("keeps marking, reading and clearing when the reflection globals are no-ops", () => {
    const context: ToolExecutionContext = { agentId: "workflow" };
    const observed = withReplacedGlobals(
      [
        [Object, "defineProperty", (target: object) => target],
        [Reflect, "getOwnPropertyDescriptor", () => undefined],
        [Reflect, "deleteProperty", () => true],
        [Object, "hasOwn", () => false],
      ],
      () => {
        markWorkflowToolStepContext(context);
        const marked = isWorkflowToolStepContext(context);
        clearWorkflowToolStepContext(context);
        return { marked, cleared: !isWorkflowToolStepContext(context) };
      },
    );

    assertEquals(observed, { marked: true, cleared: true });
  });

  it("still marks a step context when the reflection globals throw", () => {
    const context: ToolExecutionContext = { agentId: "workflow" };
    const thrower = () => {
      throw new Error("replaced global");
    };
    const marked = withReplacedGlobals(
      [
        [Object, "defineProperty", thrower],
        [Reflect, "getOwnPropertyDescriptor", thrower],
        [Object, "hasOwn", thrower],
      ],
      () => isWorkflowToolStepContext(markWorkflowToolStepContext(context)),
    );

    assertEquals(marked, true);
  });
});
