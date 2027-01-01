import * as agent from "#veryfront/agent";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";

it("exports AG-UI encoders under their transport-independent names", () => {
  assertEquals(typeof agent.createAgUiChunkEncoder, "function");
  assertEquals(typeof agent.createAgUiChatUiChunkEncoder, "function");
  assertEquals(typeof agent.createAgUiResponseStream, "function");
  assertEquals(Object.keys(agent).filter((name) => /AgUi.*Browser/.test(name)), []);
});
