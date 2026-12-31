import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { DEFAULT_DEV_PORT } from "../../../../cli/shared/constants.ts";
import { StandaloneMCPServer } from "../../../../cli/mcp/standalone.ts";

describe("Standalone connection settings", () => {
  it("uses the development port for runtime requests", async () => {
    const requests: string[] = [];
    await withMockFetch((input) => {
      requests.push(String(input));
      return Promise.resolve(Response.json({}));
    }, async () => {
      for (const port of [undefined, 4567]) {
        await (new StandaloneMCPServer({ port }) as unknown as {
          handleRequest: (request: unknown) => Promise<unknown>;
        }).handleRequest({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "vf_get_status",
            arguments: {},
          },
        });
      }
      assertEquals(requests, [
        `http://localhost:${DEFAULT_DEV_PORT}/_dev/api/stats`,
        "http://localhost:4567/_dev/api/stats",
      ]);
    });
  });
});
