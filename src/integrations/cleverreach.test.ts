import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import {
  executeLocalIntegrationEndpoint,
  type LocalIntegrationEndpointTransport,
} from "./local-endpoint-executor.ts";

const connector = connectors.find((candidate) => candidate.name === "cleverreach")!;
const origin = "https://rest.cleverreach.com";

function execute(
  id: string,
  args: Record<string, unknown>,
  transport: LocalIntegrationEndpointTransport,
) {
  const tool = connector.tools.find((candidate) => candidate.id === "cleverreach__" + id);
  assertExists(tool?.endpoint, id);
  return executeLocalIntegrationEndpoint({
    connectorName: connector.name,
    toolId: tool.id!,
    endpoint: tool.endpoint,
    args,
    authHeaders: {},
    allowedOrigin: origin,
    transport,
  });
}

const recipient = { groupId: "42", receiverId: "a+b@example.com" };
const receiverPath = "/groups/42/receivers/a%2Bb%40example.com";
const changes = { attributes: { city: "Berlin" }, tags: ["customer"] };
const batch = [
  { email: recipient.receiverId, registered: 1700000000, ...changes },
  { email: "b@example.com", registered: 1700000001, global_attributes: { firstname: "Sam" } },
];
const draft = { subject: "News", content: { type: "text", text: "Hello" } };

describe("CleverReach v3", () => {
  it("classifies every tool and keeps the existing grant", () => {
    assertEquals(connector.auth.additionalAuthParams, { grant: "basic" });
    assertEquals(connector.tools.length, 15);
    const writes = [
      "add_receiver",
      "deactivate_receiver",
      "create_mailing",
      "update_receiver",
      "upsert_receivers",
      "update_mailing",
    ];
    for (const tool of connector.tools) {
      const write = writes.includes(tool.id!.replace("cleverreach__", ""));
      assertEquals(tool.kind, write ? "write" : "read", tool.id);
      assertEquals(tool.requiresWrite, write, tool.id);
    }
  });

  for (
    const [id, args, method, path, body] of [
      ["get_receiver", recipient, "GET", receiverPath, undefined],
      ["update_receiver", { ...recipient, changes }, "PUT", receiverPath, changes],
      [
        "upsert_receivers",
        { groupId: "42", receivers: batch },
        "POST",
        "/groups/42/receivers/upsert",
        batch,
      ],
      ["update_mailing", { mailingId: "97", changes: draft }, "PUT", "/mailings/97", draft],
      [
        "list_reports",
        { pagesize: 5, page: 0, group_id: "42", mode: "basic" },
        "GET",
        "/reports?pagesize=5&page=0&group_id=42&mode=basic",
        undefined,
      ],
      ["get_report", { reportId: "97" }, "GET", "/reports/97", undefined],
      [
        "get_report_stats",
        { reportId: "97", mode: "daily", start: "100", end: "200" },
        "GET",
        "/reports/97/stats/daily?start=100&end=200",
        undefined,
      ],
    ] as const
  ) {
    it("sends the provider request for " + id, async () => {
      const response = { id: 97, count: 2 };
      const result = await execute(id, args, ({ url, init }) => {
        assertEquals(String(url), origin + "/v3" + path);
        assertEquals(init.method, method);
        if (body === undefined) assertEquals(init.body, undefined);
        else assertEquals(JSON.parse(String(init.body)), body);
        return Promise.resolve(Response.json(response));
      });
      assertEquals(result, response);
    });
  }

  it("rejects empty or unsafe edits before transport", async () => {
    const unexpected = () => {
      throw new Error("Unexpected request");
    };
    for (
      const invalid of [{}, { email: "other@example.com" }, { deactivated: 0 }, { activated: 1 }]
    ) {
      await assertRejects(
        () => execute("update_receiver", { ...recipient, changes: invalid }, unexpected),
        Error,
        "does not match its input schema",
      );
    }
    for (
      const receivers of [[], [{ email: recipient.receiverId }], [{ ...batch[0], registered: 0 }], [
        ...batch,
        { ...batch[0], activated: 1 },
      ]]
    ) {
      await assertRejects(
        () => execute("upsert_receivers", { groupId: "42", receivers }, unexpected),
        Error,
        "does not match its input schema",
      );
    }
    for (
      const invalid of [{}, { ...draft, receivers: { groups: ["42"] } }, {
        content: { type: "html/text", html: "Hi" },
      }]
    ) {
      await assertRejects(
        () => execute("update_mailing", { mailingId: "97", changes: invalid }, unexpected),
        Error,
        "does not match its input schema",
      );
    }
  });

  it("rejects an unknown stats mode before transport", async () => {
    await assertRejects(
      () =>
        execute("get_report_stats", { reportId: "97", mode: "unknown" }, () => {
          throw new Error("Unexpected request");
        }),
      Error,
      "pattern",
    );
  });
});
