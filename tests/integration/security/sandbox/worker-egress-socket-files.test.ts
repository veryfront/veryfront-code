import "#veryfront/schemas/_test-setup.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it as bddIt } from "#veryfront/testing/bdd.ts";
import { makeTempDirWithOptions } from "#veryfront/testing/deno-compat.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import {
  guardedEgressFetch,
  guardedWorkerConnect,
  guardedWorkerConnectTls,
  startWorkerEgressBroker,
  WorkerEgressBlockedError,
} from "#veryfront/security/sandbox/worker-egress-guard.ts";

function it(name: string, fn: () => void | Promise<void>): void {
  // The broker's socket files and its HTTP client transport are Deno APIs.
  bddIt(name, { ignore: !isDeno }, fn);
}

describe("worker egress broker on socket files", () => {
  async function withTarget(
    run: (port: number) => Promise<void>,
  ): Promise<void> {
    const target = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      async (request) => new Response(`${request.method} ${(await request.text()).length}`),
    );
    try {
      await run(target.addr.port);
    } finally {
      await target.shutdown();
    }
  }

  it("serves fetch through the HTTP socket file and removes its directory", async () => {
    await withTarget(async (port) => {
      const broker = startWorkerEgressBroker({ allowInternalEgress: true }, undefined, "unix");
      const { httpBroker, socksProxy, netAllowlist, socketPaths } = broker.config;
      try {
        assertEquals(socketPaths, [httpBroker.path, socksProxy.path]);
        assertEquals(netAllowlist, [
          `unix:${socksProxy.path}`,
          `unix:${httpBroker.path}`,
          "egress-broker.invalid:80",
        ]);
        const response = await guardedEgressFetch(
          `http://127.0.0.1:${port}/`,
          { method: "POST", body: "12345" },
          { options: { httpBroker } },
        );
        assertEquals(await response.text(), "POST 5");
      } finally {
        broker.close();
        await broker.closed;
      }
      await assertRejects(() => Deno.stat(socketPaths[0]!), Deno.errors.NotFound);
    });
  });

  it("serves its socket files in a directory it was given and leaves that directory", async () => {
    await withTarget(async (port) => {
      const directory = await makeTempDirWithOptions({ prefix: "vf-runner-test-" });
      const broker = startWorkerEgressBroker(
        { allowInternalEgress: true },
        undefined,
        "unix",
        directory,
      );
      const { httpBroker, socketPaths } = broker.config;
      try {
        assertEquals(socketPaths, [`${directory}/http.sock`, `${directory}/socks.sock`]);
        const response = await guardedEgressFetch(
          `http://127.0.0.1:${port}/`,
          undefined,
          { options: { httpBroker } },
        );
        assertEquals(await response.text(), "GET 0");
      } finally {
        broker.close();
        await broker.closed;
      }
      // The directory belongs to the runner, which removes it; the sockets go.
      assert((await Deno.stat(directory)).isDirectory);
      await assertRejects(() => Deno.stat(socketPaths[0]!), Deno.errors.NotFound);
      await Deno.remove(directory, { recursive: true });
    });
  });

  it("refuses a request to the HTTP socket file without the broker token", async () => {
    await withTarget(async (port) => {
      const broker = startWorkerEgressBroker({ allowInternalEgress: true }, undefined, "unix");
      const client = Deno.createHttpClient(
        {
          proxy: { transport: "unix", path: broker.config.httpBroker.path },
        } as Deno.CreateHttpClientOptions,
      );
      try {
        const response = await fetch(broker.config.httpBroker.url, {
          client,
          headers: { "x-veryfront-egress-target": `http://127.0.0.1:${port}/` },
        } as RequestInit);
        await response.body?.cancel();
        assertEquals(response.status, 403);
      } finally {
        client.close();
        broker.close();
        await broker.closed;
      }
    });
  });

  it("relays a raw connection through the SOCKS socket file", async () => {
    await withTarget(async (port) => {
      const broker = startWorkerEgressBroker({ allowInternalEgress: true }, undefined, "unix");
      try {
        const connection = await guardedWorkerConnect(
          { hostname: "127.0.0.1", port },
          { socksProxy: broker.config.socksProxy },
        );
        connection.setNoDelay(true);
        connection.setKeepAlive(true);
        await connection.write(
          new TextEncoder().encode("GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"),
        );
        const buffer = new Uint8Array(64);
        const read = await connection.read(buffer);
        connection.close();
        assertStringIncludes(new TextDecoder().decode(buffer.subarray(0, read ?? 0)), "200 OK");
      } finally {
        broker.close();
        await broker.closed;
      }
    });
  });

  it("relays a raw connection after the guard has replaced Deno.connect", async () => {
    await withTarget(async (port) => {
      const broker = startWorkerEgressBroker({ allowInternalEgress: true }, undefined, "unix");
      const guardUrl = import.meta.resolve("#veryfront/security/sandbox/worker-egress-guard.ts");
      const source = `
        import { installWorkerEgressGuard } from ${JSON.stringify(guardUrl)};
        self.onmessage = async (event) => {
          try {
            installWorkerEgressGuard(event.data.options);
            const connection = await Deno.connect({ hostname: "127.0.0.1", port: event.data.port });
            connection.close();
            self.postMessage("connected");
          } catch (error) {
            self.postMessage(String(error && error.message));
          }
        };
      `;
      const url = URL.createObjectURL(new Blob([source], { type: "text/typescript" }));
      const worker = new Worker(url, { type: "module" });
      try {
        const answer = Promise.withResolvers<unknown>();
        worker.onmessage = (event) => answer.resolve(event.data);
        worker.onerror = (event) => answer.reject(event.error ?? new Error(event.message));
        worker.postMessage({
          port,
          options: { allowInternalEgress: true, socksProxy: broker.config.socksProxy },
        });
        assertEquals(await answer.promise, "connected");
      } finally {
        worker.terminate();
        URL.revokeObjectURL(url);
        broker.close();
        await broker.closed;
      }
    });
  });

  it("opens no raw connection for a request that was already cancelled", async () => {
    let accepted = 0;
    const target = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const accepting = (async () => {
      for await (const connection of target) {
        accepted++;
        connection.close();
      }
    })();
    const broker = startWorkerEgressBroker({ allowInternalEgress: true }, undefined, "unix");
    try {
      const reason = new Error("request ended");
      await assertRejects(
        () =>
          guardedWorkerConnect(
            { hostname: "127.0.0.1", port: target.addr.port, signal: AbortSignal.abort(reason) },
            { socksProxy: broker.config.socksProxy },
          ),
        Error,
        "request ended",
      );
    } finally {
      broker.close();
      await broker.closed;
      target.close();
      await accepting;
    }
    assertEquals(accepted, 0);
  });

  it("refuses a raw TLS connection before it opens anything", async () => {
    const broker = startWorkerEgressBroker({ allowInternalEgress: true }, undefined, "unix");
    try {
      await assertRejects(
        () =>
          guardedWorkerConnectTls(
            { hostname: "example.com", port: 443 },
            { socksProxy: broker.config.socksProxy },
            {
              connect: () => {
                throw new Error("must not connect");
              },
            },
          ),
        WorkerEgressBlockedError,
        "raw TLS connections are unavailable in this runner",
      );
    } finally {
      broker.close();
      await broker.closed;
    }
  });
});
