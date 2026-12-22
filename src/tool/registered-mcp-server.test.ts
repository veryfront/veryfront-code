import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { readRegisteredMcpServer } from "./registered-mcp-server.ts";

it("snapshots registration identity and both approval states", () => {
  for (const approvalRequired of [true, false]) {
    const metadata = { id: "44444444-4444-4444-8444-444444444444", approvalRequired };
    const snapshot = readRegisteredMcpServer({ registeredMcpServer: metadata });
    metadata.approvalRequired = !approvalRequired;
    assertEquals(snapshot, { id: metadata.id, approvalRequired });
  }
  assertEquals(readRegisteredMcpServer({}), undefined);
});

it("refuses malformed approval metadata rather than treating it as ungated", () => {
  for (
    const metadata of [null, [], {}, { id: "tracker", approvalRequired: true }, {
      id: "44444444-4444-4444-8444-444444444444",
      approvalRequired: "true",
    }]
  ) {
    assertThrows(() => readRegisteredMcpServer({ registeredMcpServer: metadata }), TypeError);
  }
});

it("refuses accessor metadata without evaluating it", () => {
  let reads = 0;
  assertThrows(() =>
    readRegisteredMcpServer({
      get registeredMcpServer() {
        reads++;
        return {};
      },
    }), TypeError);
  assertEquals(reads, 0);
});
