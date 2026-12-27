import { once } from "node:events";
import { createServer } from "node:http";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

// The server needs its own event loop. The validating thread cannot drive
// connection setup or the server while it is doing synchronous catalog work.
if (!isMainThread) {
  const state: Int32Array = workerData;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { id, params } = JSON.parse(body);
    if (params.name !== "veryfront__get_tool_access_profile") throw new Error("Unexpected tool");
    Atomics.store(state, 0, 1);
    Atomics.notify(state, 0);
    // Keep the response pending until validation has finished.
    const validated = Atomics.wait(state, 1, 0, 5000) !== "timed-out";
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify({ jsonrpc: "2.0", id, result: { structuredContent: { validated } } }),
    );
  });
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing server address");
    parentPort!.postMessage(address.port);
  });
} else {
  const { __runWithOutboundFetchTransportForTests } = await import(
    "#veryfront/security/http/outbound-fetch.ts"
  );
  const { prepareDuringRemoteMcpRequest } = await import("#veryfront/tool/remote-mcp-dispatch.ts");
  const { createPlatformRemoteMCPToolSource } = await import("#veryfront/tool/remote-mcp.ts");
  const state = new Int32Array(new SharedArrayBuffer(8));
  const worker = new Worker(new URL(import.meta.url), { workerData: state });
  try {
    const [port] = await once(worker, "message");
    const source = createPlatformRemoteMCPToolSource({
      endpoint: `http://profile.test:${port}/mcp`,
    });
    const context = { projectId: "test" };
    const fetchProfile = () =>
      source.executeTool(
        "veryfront__get_tool_access_profile",
        { project_reference: context.projectId },
        context,
      );
    const validate = () => {
      // The deadline only bounds a failed handshake. The assertion depends on
      // receipt of the full request, independent of CPU speed.
      const received = Atomics.wait(state, 0, 0, 5000) !== "timed-out";
      Atomics.store(state, 1, 1);
      Atomics.notify(state, 1);
      console.log(received ? "received during validation" : "request blocked by validation");
    };
    const result = await __runWithOutboundFetchTransportForTests(
      {
        fetch: () => {
          throw new Error("Expected the pinned HTTP transport");
        },
        resolveHost: () => Promise.resolve(["127.0.0.1"]),
      },
      () => prepareDuringRemoteMcpRequest(context, fetchProfile, validate),
      {
        allowedResolvedAddresses: ["127.0.0.1"],
      },
    );
    if (!result || typeof result !== "object" || !("validated" in result) || !result.validated) {
      throw new Error("Validation did not run before the profile response");
    }
  } finally {
    await worker.terminate();
  }
}
