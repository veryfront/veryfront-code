import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/knowledge/knowledge.ts";
import { getRemoteIntegrationToolDiscovery } from "#veryfront/integrations/remote-tools.ts";
import { withMockHostTransport } from "#veryfront/testing/mock-fetch.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { claimWorkerHelperReader, runWithWorkerHelper } from "./worker-helper-credential.ts";

it("keeps the worker helper private and shadows it in a child with no helper", async () => {
  const parent = { baseUrl: "https://worker.test", runToken: "parent", token: "scoped-parent" };
  const discover = (authToken: string) =>
    getRemoteIntegrationToolDiscovery({ authToken, projectSlug: "sample" });
  const calls: Array<string | null> = [];
  await withMockHostTransport((input, init) => {
    calls.push(new Request(input, init).headers.get("authorization"));
    return Promise.resolve(Response.json({ tools: [] }));
  }, () =>
    runWithWorkerHelper(() => parent, async () => {
      assertThrows(() => claimWorkerHelperReader("knowledge"), Error, "already claimed");
      assertThrows(() => claimWorkerHelperReader("hostedKnowledge"), Error, "already claimed");
      assertThrows(() => claimWorkerHelperReader("integrations"), Error, "already claimed");
      await runWithWorkerHelper(() => undefined, () => discover("child"));
      await discover("parent");
    }));
  assertEquals(calls, ["Bearer child", "Bearer scoped-parent"]);
});
