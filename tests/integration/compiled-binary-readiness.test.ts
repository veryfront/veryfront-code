import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { waitForServer } from "./compiled-binary-e2e.test-helpers.ts";

describe("compiled binary readiness ownership", () => {
  it("rejects when the child exits while a readiness probe succeeds", async () => {
    const exited = Promise.withResolvers<Deno.CommandStatus>();
    const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, () => {
      exited.resolve({ success: false, code: 1, signal: null });
      return new Response("ready");
    });
    try {
      await assertRejects(
        () =>
          waitForServer(server.addr.port, {
            status: exited.promise,
            logs: ["Production server listening"],
          }, 1_000),
        Error,
        "Server process exited",
      );
    } finally {
      await server.shutdown();
    }
  });

  it("rejects a foreign ready server when the spawned child cannot bind", async () => {
    let requests = 0;
    const foreign = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, () => {
      requests++;
      return new Response("ready");
    });
    try {
      const child = new Deno.Command("deno", {
        args: ["eval", `Deno.listen({ hostname: "127.0.0.1", port: ${foreign.addr.port} });`],
        stdout: "null",
        stderr: "null",
      }).spawn();
      const status = child.status;
      assertEquals((await status).success, false);
      await assertRejects(
        () => waitForServer(foreign.addr.port, { status, logs: [] }, 1_000),
        Error,
        "Server process exited",
      );
      assertEquals(requests, 0, "A foreign listener must not satisfy child readiness");
    } finally {
      await foreign.shutdown();
    }
  });

  it("accepts readiness after the live child announces its own listener", async () => {
    const child = new Deno.Command("deno", {
      args: [
        "eval",
        `Deno.serve({ hostname: "127.0.0.1", port: 0, onListen({ port }) {
        console.log("Production server listening " + port);
      } }, () => new Response("ready"));`,
      ],
      stdout: "piped",
      stderr: "null",
    }).spawn();
    const status = child.status;
    const reader = child.stdout.getReader();
    const logs: string[] = [];
    const decoder = new TextDecoder();
    try {
      while (!/Production server listening \d+/.test(logs.join(""))) {
        const { done, value } = await reader.read();
        assertEquals(done, false, "Child exited before announcing its listener");
        logs.push(decoder.decode(value, { stream: true }));
      }
      const port = Number(/Production server listening (\d+)/.exec(logs.join(""))![1]);
      await waitForServer(port, { status, logs }, 1_000);
    } finally {
      child.kill("SIGTERM");
      await status;
      await reader.cancel();
      reader.releaseLock();
    }
  });
});
