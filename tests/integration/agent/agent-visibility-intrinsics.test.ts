import "#veryfront/schemas/_test-setup.ts";
import { lockAgentSharing, readOwnAgentVisibility } from "#veryfront/agent/agent-visibility.ts";
import { agent } from "#veryfront/agent/factory.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";

function withPrototypeFields<T>(fields: Record<string, unknown>, run: () => T): T {
  const originals = Object.keys(fields).map((key) =>
    [key, Object.getOwnPropertyDescriptor(Object.prototype, key)] as const
  );
  try {
    Object.assign(Object.prototype, fields);
    return run();
  } finally {
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(Object.prototype, key, original);
      else Reflect.deleteProperty(Object.prototype, key);
    }
  }
}

describe("agent sharing with a polluted Object.prototype", () => {
  it("ignores enumerable inherited fields when taking the snapshot", () => {
    const snapshot = withPrototypeFields(
      { visibility: "project", listed: false },
      () => readOwnAgentVisibility({}, undefined),
    );
    assertEquals(snapshot.visibility, undefined);
    assertEquals(snapshot.listed, undefined);
    assertEquals(Object.isFrozen(snapshot), true);
  });

  it("keeps omitted fields hidden and ignores inherited values", () => {
    const config = withPrototypeFields({ visibility: "project", listed: false }, () => {
      // Keep tool schema construction out of this prototype mutation.
      const polluted = agent({ id: "vis-polluted-agent", system: "Help.", tools: false });
      assertEquals((polluted.config as { visibility?: string }).visibility, undefined);
      assertEquals(polluted.config.listed, undefined);
      return polluted.config;
    });
    for (const key of ["visibility", "listed"] as const) {
      assertEquals(Object.getOwnPropertyDescriptor(config, key), {
        value: undefined,
        enumerable: false,
        writable: false,
        configurable: false,
      });
      assertEquals(Object.keys(config).includes(key), false);
    }
  });

  it("ignores inherited descriptor flags when locking an existing or omitted field", () => {
    const config = withPrototypeFields(
      { writable: true, configurable: true },
      () => lockAgentSharing({ listed: true }, { visibility: undefined, listed: false }),
    );
    for (const key of ["visibility", "listed"] as const) {
      assertEquals(Object.getOwnPropertyDescriptor(config, key)?.writable, false);
      assertEquals(Object.getOwnPropertyDescriptor(config, key)?.configurable, false);
    }
    assertEquals(config.listed, false);
  });
});
