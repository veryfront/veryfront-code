import "#veryfront/schemas/_test-setup.ts";
import { createServer } from "node:http";
import type { ProxyContext } from "#veryfront/proxy/handler.ts";
import {
  closeRunDispatchClient,
  fetchSplitForwardRequest,
} from "#veryfront/proxy/split-forward-request.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";

const context: ProxyContext = {
  environment: "preview",
  contentSourceId: "preview-main",
  host: "project.preview.veryfront.test",
  parsedDomain: {
    slug: "project",
    isVeryfrontDomain: true,
    environment: "preview",
    branch: null,
    isDraft: true,
    allowIframeEmbed: true,
  },
  isLocalProject: false,
};

describe("split proxy run dispatch", () => {
  for (const action of ["execute", "stream"]) {
    it(`sends each ${action} POST once on a fresh connection`, async () => {
      const ports = new Set<number>();
      const bodies: string[] = [];
      const server = createServer(async (req, res) => {
        const body = await new Response(ReadableStream.from(req)).text();
        bodies.push(body);
        const port = req.socket.remotePort;
        if (port === undefined) throw new Error("Missing peer port");
        // Model an idle close racing reuse without depending on timer precision.
        // Even a fully delivered POST can lose its response this way.
        if (ports.has(port)) {
          req.socket.destroy();
          return;
        }
        ports.add(port);
        res.end("accepted");
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing test address");
        for (const id of ["first", "second"]) {
          const path = `/api/control-plane/runs/${id}/${action}`;
          const request = new Request(`https://proxy.test${path}`, {
            method: "POST",
            body: ReadableStream.from([new TextEncoder().encode(id)]),
          });
          const response = await fetchSplitForwardRequest(
            new URL(`http://127.0.0.1:${address.port}${path}`),
            request,
            context,
            request.body,
            AbortSignal.timeout(5000),
          );
          assertEquals(await response.text(), "accepted");
        }
        assertEquals(bodies, ["first", "second"]);
        assertEquals(ports.size, 2);
      } finally {
        closeRunDispatchClient();
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => {
          server.close((error) =>
            error ? reject(new Error("Failed to close test server", { cause: error })) : resolve()
          );
        });
      }
    });
  }
});
