import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

const trustedShops = connectors.find((connector) => connector.name === "trusted-shops");
const origin = "https://api.etrusted.com";
const odd = "a/b?c";
const encoded = encodeURIComponent(odd);

type ReadCase = {
  name: string;
  args: Record<string, unknown>;
  path: string;
  query?: [key: string, value: string][];
  required?: string;
};

const reads: ReadCase[] = [
  {
    name: "list_channel_invites",
    args: { channelId: odd, count: 20, after: "inv-1", query: "order-42" },
    path: `/channels/${encoded}/invites`,
    query: [["count", "20"], ["after", "inv-1"], ["query", "order-42"]],
    required: "channelId",
  },
  {
    name: "get_review_veto",
    args: { reviewId: odd },
    path: `/reviews/${encoded}/vetos`,
    required: "reviewId",
  },
  {
    name: "list_event_types",
    args: { name: "checkout" },
    path: "/event-types",
    query: [["name", "checkout"]],
  },
  {
    name: "get_event_type",
    args: { eventTypeId: odd },
    path: `/event-types/${encoded}`,
    required: "eventTypeId",
  },
  { name: "get_event", args: { eventRef: odd }, path: `/events/${encoded}`, required: "eventRef" },
  {
    name: "list_invite_settings",
    args: { channelId: "chl-1", eventTypeId: "ety-1" },
    path: "/invite-settings",
    query: [["channel-id", "chl-1"], ["event-type-id", "ety-1"]],
  },
  {
    name: "get_invite_settings",
    args: { inviteSettingsId: odd },
    path: `/invite-settings/${encoded}`,
    required: "inviteSettingsId",
  },
  {
    name: "list_invite_reminder_settings",
    args: { channelId: "chl-1", eventTypeId: "ety-1" },
    path: "/invite-reminder-settings",
    query: [["channel-id", "chl-1"], ["event-type-id", "ety-1"]],
  },
  {
    name: "get_invite_reminder_settings",
    args: { reminderSettingsId: odd },
    path: `/invite-reminder-settings/${encoded}`,
    required: "reminderSettingsId",
  },
  {
    name: "list_templates",
    args: { type: "INVITE", transport: "EMAIL", isDefault: true },
    path: "/templates",
    query: [["type", "INVITE"], ["transport", "EMAIL"], ["isDefault", "true"]],
  },
];

function readTool(name: string) {
  const toolId = `trusted-shops__${name}`;
  const tool = trustedShops?.tools.find((candidate) => candidate.id === toolId);
  assert(tool?.endpoint, `Missing ${toolId}`);
  assertEquals(tool.kind, "read", toolId);
  assertEquals(tool.requiresWrite, false, toolId);
  assertEquals(tool.endpoint.method, "GET", toolId);
  assertEquals(toolDefinition({ ...tool, id: toolId }, tool.endpoint, []).annotations, {
    readOnlyHint: true,
    destructiveHint: false,
  });
  return { toolId, endpoint: tool.endpoint };
}

describe("Trusted Shops reads", () => {
  for (const { name, args, path, query = [], required } of reads) {
    it(`reads ${name} from ${path}`, async () => {
      const { toolId, endpoint } = readTool(name);
      let calls = 0;
      const invoke = (input: Record<string, unknown>) =>
        executeLocalIntegrationEndpoint({
          connectorName: "trusted-shops",
          toolId,
          endpoint,
          args: input,
          requiresWrite: false,
          authHeaders: { Authorization: "Bearer etrusted-token" },
          allowedOrigin: origin,
          transport: ({ url, init }) => {
            calls++;
            assertEquals(init.method, "GET");
            assertEquals(init.body, undefined);
            assertEquals(url.origin, origin);
            assertEquals(url.pathname, path);
            assertEquals([...url.searchParams].sort(), [...query].sort());
            assertEquals(new Headers(init.headers).get("Authorization"), "Bearer etrusted-token");
            return Promise.resolve(Response.json({ id: "record" }));
          },
        });
      assertEquals(await invoke(args), { id: "record" });
      assertEquals(calls, 1);
      if (required) {
        const { [required]: _omitted, ...rest } = args;
        await assertRejects(() => invoke(rest), Error, `"${required}" is required`);
        assertEquals(calls, 1);
      }
    });
  }
});
