import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createExecutorConfigurationOperation,
  readExecutorConfiguration,
} from "./executor-configuration-transport.ts";

const binding = { allocationId: "allocation", invocationId: "invocation", generation: 1 };
const context = {
  binding,
  signal: new AbortController().signal,
  deadline: Number.MAX_SAFE_INTEGER,
};
const request = { configurationId: "config" };

describe("executor configuration streams", () => {
  it("binds the snapshot to every part of the original allocation and the configuration id", async () => {
    const owner = { ...binding };
    const config = { text: "a".repeat(32768) };
    const operation = createExecutorConfigurationOperation(owner, "config", config);
    assert(operation.mode === "stream");
    owner.generation++;
    config.text = "changed";
    const read = (current: typeof binding, id = "config") =>
      readExecutorConfiguration(
        {
          async *stream(_name, input) {
            yield* operation.handle(input, { ...context, binding: current });
          },
        },
        "project.configuration",
        id,
        context.signal,
        1000,
      );
    assertEquals(await read(binding), { text: "a".repeat(32768) });
    for (
      const other of [owner, { ...binding, allocationId: "other" }, {
        ...binding,
        invocationId: "other",
      }]
    ) {
      await assertRejects(() => read(other), TypeError, "unavailable");
    }
    await assertRejects(() => read(binding, "other"), TypeError, "unavailable");
  });

  it("checks expiry and cancellation between chunks", async () => {
    const operation = createExecutorConfigurationOperation(
      binding,
      request.configurationId,
      "x".repeat(32768),
    );
    assert(operation.mode === "stream");
    for (const cause of ["cancel", "expire"]) {
      const controller = new AbortController();
      const session = { ...context, signal: controller.signal };
      const chunks = operation.handle(request, session)[Symbol.asyncIterator]();
      assertEquals((await chunks.next()).done, false);
      if (cause === "cancel") controller.abort(new Error("cancelled"));
      else session.deadline = 0;
      await assertRejects(() => chunks.next(), Error, cause === "cancel" ? "cancelled" : "expired");
    }
    assertThrows(
      () => createExecutorConfigurationOperation(binding, "config", "x".repeat(4 * 1024 * 1024)),
      TypeError,
      "too large",
    );
  });

  it("refuses gaps, repeats, oversized chunks and truncated JSON", async () => {
    for (
      const chunks of [
        [{ index: 1, text: "{}" }],
        [{ index: 0, text: "{" }, { index: 0, text: "}" }],
        [{ index: 0, text: "{}" + " ".repeat(32767) }],
        [{ index: 0, text: "{" }],
      ]
    ) {
      await assertRejects(
        () =>
          readExecutorConfiguration(
            {
              async *stream() {
                yield* chunks;
              },
            },
            "project.configuration",
            "config",
            context.signal,
            1000,
          ),
        TypeError,
        "Invalid application configuration stream",
      );
    }
  });
});
