import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import "#veryfront/schemas/_test-setup.ts";
import { connectors } from "#veryfront/integrations/_data.ts";
import { executeLocalIntegrationEndpoint } from "../../../src/integrations/local-endpoint-executor.ts";

const TEAM_ID = "fbe2bf47-16c8-47cf-b4a5-4b9b187c508b";
// Channel ids carry a colon and an @, so they only survive as one encoded segment.
const CHANNEL_ID = "19:4a95f7d8db4c4e7fae857bcebe0623e6@thread.tacv2";
const ENCODED_CHANNEL_ID = "19%3A4a95f7d8db4c4e7fae857bcebe0623e6%40thread.tacv2";
const MESSAGE_ID = "1616990032035";

function teamsConnector() {
  const teams = connectors.find((connector) => connector.name === "teams");
  assert(teams, "the teams connector is missing from the generated catalog");
  return teams;
}

function teamsTool(toolId: string) {
  return teamsConnector().tools.find((tool) => tool.id === toolId);
}

async function send(toolId: string, args: Record<string, unknown>, reply: unknown) {
  const endpoint = teamsTool(toolId)?.endpoint;
  assert(endpoint, `${toolId} is missing from the generated Teams catalog`);
  const requests: Array<{ url: URL; method: string | undefined; headers: Headers; body: string }> =
    [];
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "teams",
    toolId,
    endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://graph.microsoft.com",
    transport: ({ url, init }) => {
      requests.push({
        url,
        method: init.method,
        headers: new Headers(init.headers),
        body: String(init.body ?? ""),
      });
      return Promise.resolve(Response.json(reply));
    },
  });
  return { requests, result };
}

describe("Teams channel reading, threaded replies and user lookup", () => {
  it("reads a channel's root posts without the replies the agent did not ask for", async () => {
    const tool = teamsTool("teams__get_channel_messages");
    assert(tool, "teams__get_channel_messages is missing");
    assertEquals(tool.requiresWrite, false);

    const { requests, result } = await send(
      "teams__get_channel_messages",
      { teamId: TEAM_ID, channelId: CHANNEL_ID, $top: 3 },
      { value: [{ id: MESSAGE_ID, body: { contentType: "text", content: "Hello" } }] },
    );
    assertEquals(requests.length, 1);
    assertEquals(requests[0]!.method, "GET");
    assertEquals(
      requests[0]!.url.pathname,
      `/v1.0/teams/${TEAM_ID}/channels/${ENCODED_CHANNEL_ID}/messages`,
    );
    assertEquals(requests[0]!.url.searchParams.get("$top"), "3");
    assertEquals(requests[0]!.url.searchParams.get("$expand"), null);
    assert(JSON.stringify(result).includes(MESSAGE_ID));
  });

  it("expands replies onto the root posts when the agent asks for the whole thread", async () => {
    const { requests } = await send(
      "teams__get_channel_messages",
      { teamId: TEAM_ID, channelId: CHANNEL_ID, $expand: "replies" },
      { value: [] },
    );
    assertEquals(requests[0]!.url.searchParams.get("$expand"), "replies");
  });

  it("reads one channel message and the replies under it", async () => {
    const message = teamsTool("teams__get_channel_message");
    const replies = teamsTool("teams__get_channel_message_replies");
    assert(message, "teams__get_channel_message is missing");
    assert(replies, "teams__get_channel_message_replies is missing");
    assertEquals(message.requiresWrite, false);
    assertEquals(replies.requiresWrite, false);

    const one = await send(
      "teams__get_channel_message",
      { teamId: TEAM_ID, channelId: CHANNEL_ID, messageId: MESSAGE_ID },
      { id: MESSAGE_ID, replyToId: null },
    );
    assertEquals(one.requests[0]!.method, "GET");
    assertEquals(
      one.requests[0]!.url.pathname,
      `/v1.0/teams/${TEAM_ID}/channels/${ENCODED_CHANNEL_ID}/messages/${MESSAGE_ID}`,
    );

    const thread = await send(
      "teams__get_channel_message_replies",
      { teamId: TEAM_ID, channelId: CHANNEL_ID, messageId: MESSAGE_ID, $top: 50 },
      { value: [{ id: "1616990171266", replyToId: MESSAGE_ID }] },
    );
    assertEquals(thread.requests[0]!.method, "GET");
    assertEquals(
      thread.requests[0]!.url.pathname,
      `/v1.0/teams/${TEAM_ID}/channels/${ENCODED_CHANNEL_ID}/messages/${MESSAGE_ID}/replies`,
    );
    assertEquals(thread.requests[0]!.url.searchParams.get("$top"), "50");
    assert(JSON.stringify(thread.result).includes("1616990171266"));
  });

  it("answers in the thread instead of opening a new post, as a write tool", async () => {
    const tool = teamsTool("teams__reply_to_channel_message");
    assert(tool, "teams__reply_to_channel_message is missing");
    assertEquals(tool.requiresWrite, true);
    assertEquals(tool.endpoint?.body?.body?.required, true);

    const { requests } = await send(
      "teams__reply_to_channel_message",
      {
        teamId: TEAM_ID,
        channelId: CHANNEL_ID,
        messageId: MESSAGE_ID,
        body: { contentType: "text", content: "On it" },
      },
      { id: "1616990171266", replyToId: MESSAGE_ID },
    );
    assertEquals(requests.length, 1);
    assertEquals(requests[0]!.method, "POST");
    assertEquals(
      requests[0]!.url.pathname,
      `/v1.0/teams/${TEAM_ID}/channels/${ENCODED_CHANNEL_ID}/messages/${MESSAGE_ID}/replies`,
    );
    const body = JSON.parse(requests[0]!.body) as Record<string, unknown>;
    assertEquals(body.body, { contentType: "text", content: "On it" });
  });

  it("finds users by name with the header and count Graph requires for $search", async () => {
    const tool = teamsTool("teams__find_users");
    assert(tool, "teams__find_users is missing");
    assertEquals(tool.requiresWrite, false);

    const { requests, result } = await send(
      "teams__find_users",
      { query: "displayName:jane" },
      { value: [{ id: "8ea0e38b", displayName: "Jane Smith", mail: "jane@contoso.com" }] },
    );
    assertEquals(requests.length, 1);
    assertEquals(requests[0]!.method, "GET");
    assertEquals(requests[0]!.url.pathname, "/v1.0/users");
    // Graph rejects $search on directory objects without both of these.
    assertEquals(requests[0]!.url.searchParams.get("$count"), "true");
    assertEquals(requests[0]!.headers.get("ConsistencyLevel"), "eventual");
    assertEquals(requests[0]!.url.searchParams.get("$search"), '"displayName:jane"');
    // The basic profile is all User.ReadBasic.All covers, so the default $select stays inside it.
    assertEquals(
      requests[0]!.url.searchParams.get("$select"),
      "id,displayName,userPrincipalName,mail",
    );
    assert(JSON.stringify(result).includes("jane@contoso.com"));
  });

  it("refuses a query Graph's one-clause $search cannot express", async () => {
    const endpoint = teamsTool("teams__find_users")?.endpoint;
    assert(endpoint);
    // The formatter quotes the whole value once, so a bare name and two joined
    // clauses both reach Graph as a single malformed clause. Refuse them here.
    for (const query of ["jane", "displayName:jane OR mail:jane@contoso.com"]) {
      let reached = false;
      await executeLocalIntegrationEndpoint({
        connectorName: "teams",
        toolId: "teams__find_users",
        endpoint,
        args: { query },
        authHeaders: {},
        allowedOrigin: "https://graph.microsoft.com",
        transport: () => {
          reached = true;
          return Promise.resolve(Response.json({ value: [] }));
        },
      }).then(
        () => assert(false, `${query} should be refused`),
        (error: Error) => assert(error.message.includes("query"), error.message),
      );
      assertEquals(reached, false);
    }
  });

  it("asks for the scopes the channel reads and the user lookup need", () => {
    const scopes = teamsConnector().auth.scopes ?? [];
    // Channel reads and /users are the two surfaces the old scope set could not reach.
    assert(scopes.includes("ChannelMessage.Read.All"), scopes.join(" "));
    assert(scopes.includes("User.ReadBasic.All"), scopes.join(" "));
    // The reply tool sends on a scope the connector already held.
    assert(scopes.includes("ChannelMessage.Send"), scopes.join(" "));
  });
});
