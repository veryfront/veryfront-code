import { INVALID_ARGUMENT } from "#veryfront/errors";
import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";
import { MAX_PROJECT_WORK_JSON_BYTES } from "#veryfront/security/sandbox/worker-types.ts";
import { assert, assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createAgentHostService, describeError } from "./worker-agent-host-service.ts";

describe("worker agent host service", () => {
  it("runs in the creating tool scope with the caller's cancellation signal", async () => {
    const scope = new AsyncLocalStorage<string>();
    const signal = new AbortController().signal;
    let received: AbortSignal | undefined;
    const service = scope.run("tool", () =>
      createAgentHostService((input, s) => {
        received = s;
        return Promise.resolve({ input, scope: scope.getStore() });
      }));
    const answer = await scope.run("caller", () => service('{"id":1}', { signal }));
    assertStrictEquals(received, signal);
    assertEquals(answer, JSON.stringify({ result: { input: { id: 1 }, scope: "tool" } }));
  });

  it("rejects malformed or oversized input before the handler, counting encoded bytes", async () => {
    let calls = 0;
    const service = createAgentHostService(() => Promise.resolve(++calls));
    const signal = new AbortController().signal;
    for (const input of ["{", null, JSON.stringify("é".repeat(MAX_PROJECT_WORK_JSON_BYTES / 2))]) {
      const answer = await service(input, { signal });
      assert(typeof answer === "string");
      const { error } = JSON.parse(answer);
      assertEquals(error.name, input === "{" ? "Error" : "VeryfrontError");
      if (input !== "{") assertEquals(error.problem.slug, INVALID_ARGUMENT.slug);
    }
    assertEquals(calls, 0);
  });

  it("includes the result envelope in the response budget", async () => {
    const service = createAgentHostService(() =>
      Promise.resolve("a".repeat(MAX_PROJECT_WORK_JSON_BYTES - 2))
    );
    const answer = await service("null", { signal: new AbortController().signal });
    assert(typeof answer === "string");
    const { error } = JSON.parse(answer);
    assertEquals(error.problem.slug, INVALID_ARGUMENT.slug);
    assert(error.problem.detail.includes("result"));
  });

  it("sends public problem details without the cause or stack", () => {
    const error = INVALID_ARGUMENT.create({
      detail: "invalid lookup",
      cause: new Error("internal"),
    });
    const result = describeError(error);
    assertEquals(result.problem, {
      slug: error.slug,
      category: error.category,
      status: error.status,
      title: error.title,
      suggestion: error.suggestion,
      detail: "invalid lookup",
    });
    assert(!("stack" in result));
    assert(!("cause" in result));
    assertEquals(describeError({ message: "private" }), {
      name: "Error",
      message: "The call failed",
    });
  });
});
