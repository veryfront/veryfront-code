import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { getConnector } from "./index.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";

const origin = "https://gmail.googleapis.com";
const gmail = getConnector("gmail");

for (
  const [toolId, collection, query] of [
    ["gmail__list_emails", "messages", "maxResults=20&q=in%3Atrash"],
    ["gmail__search_emails", "messages", "q=in%3Atrash&maxResults=10"],
    ["gmail__list_threads", "threads", "maxResults=20&q=in%3Atrash"],
    ["gmail__list_drafts", "drafts", "maxResults=20&q=in%3Atrash"],
  ] as const
) {
  describe(toolId, () => {
    const expectedUrl = `${origin}/gmail/v1/users/me/${collection}?${query}`;

    async function requestsFor(options: { includeSpamTrash?: boolean }) {
      const endpoint = gmail?.tools.find((tool) => tool.id === toolId)?.endpoint;
      assertExists(endpoint);
      const requests: string[] = [];
      await executeLocalIntegrationEndpoint({
        connectorName: "gmail",
        toolId,
        endpoint,
        args: { q: "in:trash", ...options },
        authHeaders: {},
        allowedOrigin: origin,
        transport: ({ url, init }) => {
          requests.push(`${init.method} ${url.href}`);
          return Promise.resolve(Response.json({ [collection]: [] }));
        },
      });
      return requests;
    }

    it("preserves the original request when includeSpamTrash is omitted", async () => {
      assertEquals(await requestsFor({}), [`GET ${expectedUrl}`]);
    });

    for (const includeSpamTrash of [true, false]) {
      it(`sends includeSpamTrash=${includeSpamTrash} when supplied`, async () => {
        assertEquals(await requestsFor({ includeSpamTrash }), [
          `GET ${expectedUrl}&includeSpamTrash=${includeSpamTrash}`,
        ]);
      });
    }
  });
}
