import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { openThreadMemory } from "./thread-memory.ts";

describe("openThreadMemory", () => {
  it("tells memory in use from garbage", { ignore: !isDeno }, () => {
    const memory = openThreadMemory();
    assert(memory !== undefined);
    memory.collectGarbage();
    const before = memory.usedBytes();
    let values: unknown[] | undefined = Array.from({ length: 1_000_000 }, (_, i) => ({ i }));
    memory.collectGarbage();
    const held = memory.usedBytes() - before;
    assert(values.length > 0 && held > 10_000_000);
    values = undefined;
    memory.collectGarbage();
    assert(memory.usedBytes() - before < held / 2);
    assertEquals((globalThis as { gc?: unknown }).gc, undefined);
  });

  it("tries again when another thread cleared the flag", () => {
    let reads = 0;
    let exposed = 0;
    let collected = 0;
    const memory = openThreadMemory({
      expose: () => exposed++,
      read: () => ++reads < 3 ? undefined : () => collected++,
      hide: () => exposed--,
    });
    memory?.collectGarbage();
    assertEquals([reads, exposed, collected], [3, 0, 1]);
  });

  it("offers nothing when the runtime does not", () => {
    const memory = openThreadMemory({ expose: () => {}, read: () => undefined, hide: () => {} });
    assertEquals(memory, undefined);
    const unsupported = openThreadMemory({
      expose: () => {
        throw new Error("not supported");
      },
      read: () => undefined,
      hide: () => {},
    });
    assertEquals(unsupported, undefined);
  });
});
