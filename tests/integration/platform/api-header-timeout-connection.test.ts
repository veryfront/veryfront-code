import "#veryfront/schemas/_test-setup.ts";
import { createServer, type Socket } from "node:net";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createVeryfrontApiTransport } from "#veryfront/platform/adapters/veryfront-api-transport.ts";

describe("API header timeout recovery", () => {
  // HTTP/1 control: caller-owned decoders retain their existing connection handling.
  it("retries a stalled header read on a new TCP connection", async () => {
    const sockets = new Set<Socket>();
    const requests: Socket[] = [];
    let stalled: Socket | undefined;
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => sockets.delete(socket));
      socket.on("data", () => {
        requests.push(socket);
        if (!stalled) stalled = socket;
        // Model a path that accepts the request but never returns headers.
        // Only a different connection can recover.
        if (socket === stalled) return;
        const body = JSON.stringify({ recovered: true });
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
        );
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing fixture address");
      const transport = createVeryfrontApiTransport({
        baseUrl: `http://127.0.0.1:${address.port}`,
        getToken: () => "fixture-token",
        retry: { maxRetries: 1, initialDelay: 1, maxDelay: 1 },
        timeoutMs: 250,
        onResponse: (response) => response.json(),
      });
      assertEquals(await transport.request("/projects/fixture"), { recovered: true });
      assertEquals(requests.length, 2);
      assertEquals(requests[0] === requests[1], false);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error instanceof Error ? reject(error) : resolve());
      });
    }
  });
});
