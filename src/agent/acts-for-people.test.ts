import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { dynamicTool, sealToolPlatformDependencies, tool } from "#veryfront/tool/factory.ts";
import { createToolsFromHostDefinitions } from "#veryfront/tool/host-tools.ts";
import { toolRegistry } from "#veryfront/tool/registry.ts";
import type { Tool } from "#veryfront/tool/types.ts";
import {
  ACTS_FOR_PEOPLE_FORBIDDEN_CAPABILITIES,
  ACTS_FOR_PEOPLE_READ_CAPABILITIES,
  ACTS_FOR_PEOPLE_SENSITIVE_CAPABILITIES,
  ACTS_FOR_PEOPLE_WRITE_CAPABILITIES,
} from "#veryfront/tool/acts-for-person.ts";
import { agent, createEphemeralAgent } from "./factory.ts";
import { applyAgUiRuntimeRestrictionsForModel } from "./ag-ui/runtime-restrictions.ts";
import { parseRuntimeAgentMarkdownDefinition } from "./runtime/agent-definition.ts";
import { createRuntimeAgentFromMarkdownDefinition } from "./runtime/agent-markdown-adapter.ts";
import { createRuntimeAgentDefinitionFromAgent } from "./project/agent-runtime.ts";

const inputSchema = defineSchema((v) => v.object({}))();

function personTool(id: string, actsForPerson?: unknown) {
  return tool({
    id,
    description: "Acts for the person.",
    inputSchema,
    ...(actsForPerson === undefined ? {} : { actsForPerson: actsForPerson as never }),
    execute: () => ({ ok: true }),
  });
}

function parseMarkdown(frontmatter: string) {
  return parseRuntimeAgentMarkdownDefinition({
    id: "helper",
    content: `---\nname: Helper\n${frontmatter}---\nHelp.\n`,
  });
}

describe("tool actsForPerson", () => {
  it("keeps a frozen copy of the declared capabilities, once each", () => {
    const declared = ["projects.search", "schedules.pause", "projects.search"];
    const created = personTool("afp-keeps", declared);
    declared.push("deployments.promote");
    assertEquals(created.actsForPerson, ["projects.search", "schedules.pause"]);
    assertEquals(Object.isFrozen(created.actsForPerson), true);
    const descriptor = Object.getOwnPropertyDescriptor(created, "actsForPerson");
    assertEquals(descriptor?.writable, false);
    assertEquals(descriptor?.configurable, false);
  });

  it("leaves the field off a tool that declares nothing", () => {
    const created = personTool("afp-none");
    assertEquals(created.actsForPerson, undefined);
    assertEquals(Object.keys(created).includes("actsForPerson"), false);
  });

  it("refuses input_requests.answer, admin capabilities, unknown names and non-lists", () => {
    assertThrows(
      () => personTool("afp-answer", ["input_requests.answer"]),
      Error,
      `Tool "afp-answer" "actsForPerson" cannot declare "input_requests.answer"`,
    );
    assertThrows(
      () => personTool("afp-admin", ["account.api_keys.create"]),
      Error,
      `cannot declare "account.api_keys.create": agents cannot act for people with account admin capabilities.`,
    );
    assertThrows(
      () => personTool("afp-evals", ["evals.run"]),
      Error,
      `cannot declare "evals.run": only the Veryfront Agent can run evals for people.`,
    );
    assertThrows(
      () => personTool("afp-admin-read", ["account.budgets.read"]),
      Error,
      "account admin capabilities",
    );
    assertThrows(
      () => personTool("afp-unknown", ["projects.delete"]),
      Error,
      `names an unknown delegated capability "projects.delete"`,
    );
    assertThrows(
      () => personTool("afp-string", "projects.search"),
      Error,
      `"actsForPerson" must be an array of delegated capability ids.`,
    );
  });

  it("keeps an empty list as an empty list", () => {
    assertEquals(personTool("afp-empty", []).actsForPerson, []);
  });

  it("carries the declaration through dynamicTool and hosted materialization", () => {
    const dynamic = dynamicTool({
      id: "afp-dynamic",
      description: "Dynamic.",
      inputSchema: { type: "object", properties: {} },
      actsForPerson: ["inbox.read"],
      execute: () => null,
    });
    assertEquals(dynamic.actsForPerson, ["inbox.read"]);
    assertThrows(
      () =>
        dynamicTool({
          id: "afp-dynamic-bad",
          description: "Dynamic.",
          inputSchema: { type: "object", properties: {} },
          actsForPerson: ["account.seats.update" as never],
          execute: () => null,
        }),
      Error,
      "account admin capabilities",
    );
    const hosted = createToolsFromHostDefinitions({
      json: {
        description: "From JSON Schema.",
        inputSchemaJson: { type: "object", properties: {} },
        actsForPerson: ["runs.list"],
        execute: () => Promise.resolve(null),
      },
      schema: {
        description: "From a schema.",
        inputSchema,
        actsForPerson: ["schedules.list"],
        execute: () => Promise.resolve(null),
      },
    });
    assertEquals(hosted.json?.actsForPerson, ["runs.list"]);
    assertEquals(hosted.schema?.actsForPerson, ["schedules.list"]);
  });

  it("checks a tool copy that did not come from tool() when it is sealed", () => {
    const copy = {
      ...personTool("afp-copy"),
      actsForPerson: ["account.members.remove"],
    } as unknown as Tool;
    assertThrows(() => sealToolPlatformDependencies(copy), Error, "account admin capabilities");
  });
});

describe("agent actsForPeople", () => {
  it("keeps a frozen declaration and accepts tools within it", () => {
    const search = personTool("afp-search", ["projects.search"]);
    const assistant = agent({
      id: "afp-agent",
      system: "Help.",
      actsForPeople: {
        read: ["projects.search", "runs.list"],
        write: ["schedules.pause"],
        sensitive: ["deployments.promote"],
      },
      tools: { search },
    });
    assertEquals(assistant.config.actsForPeople, {
      read: ["projects.search", "runs.list"],
      write: ["schedules.pause"],
      sensitive: ["deployments.promote"],
    });
    assertEquals(Object.isFrozen(assistant.config.actsForPeople), true);
    assertEquals(Object.isFrozen(assistant.config.actsForPeople?.read), true);
  });

  it("refuses a capability in the wrong group, an unknown group and forbidden capabilities", () => {
    assertThrows(
      () =>
        agent({
          id: "afp-wrong-group",
          system: "Help.",
          actsForPeople: { read: ["schedules.pause" as never] },
        }),
      Error,
      `"actsForPeople.read" cannot declare "schedules.pause"; it belongs in "actsForPeople.write".`,
    );
    assertThrows(
      () =>
        agent({
          id: "afp-unknown-group",
          system: "Help.",
          actsForPeople: { admin: ["account.seats.update"] } as never,
        }),
      Error,
      `"actsForPeople" has an unknown group "admin"`,
    );
    assertThrows(
      () =>
        agent({
          id: "afp-answer-agent",
          system: "Help.",
          actsForPeople: { write: ["input_requests.answer" as never] },
        }),
      Error,
      `cannot declare "input_requests.answer"`,
    );
    assertThrows(
      () =>
        agent({
          id: "afp-admin-agent",
          system: "Help.",
          actsForPeople: { sensitive: ["account.members.role.update" as never] },
        }),
      Error,
      "account admin capabilities",
    );
    assertThrows(
      () => agent({ id: "afp-list-agent", system: "Help.", actsForPeople: [] as never }),
      Error,
      `"actsForPeople" must be an object`,
    );
  });

  it("accepts an empty declaration and empty groups", () => {
    assertEquals(
      agent({ id: "afp-empty-agent", system: "Help.", actsForPeople: {} }).config
        .actsForPeople,
      {},
    );
    assertEquals(
      agent({ id: "afp-empty-groups", system: "Help.", actsForPeople: { read: [], write: [] } })
        .config.actsForPeople,
      { read: [], write: [] },
    );
  });

  it("checks a raw tool entry as tool() would, before registering any tool", () => {
    const raw = {
      ...personTool("afp-raw"),
      id: "afp-raw-entry",
      actsForPerson: "projects.search",
    } as unknown as Tool;
    assertThrows(
      () =>
        agent({
          id: "afp-raw-agent",
          system: "Help.",
          actsForPeople: { read: ["projects.search"] },
          tools: { "afp-raw-entry": raw },
        }),
      Error,
      `Tool "afp-raw-entry" "actsForPerson" must be an array of delegated capability ids.`,
    );
    assertEquals(toolRegistry.has("afp-raw-entry"), false);
  });

  it("survives a restricted AG-UI rebuild of the agent", () => {
    const assistant = agent({
      id: "afp-restricted",
      system: "Help.",
      actsForPeople: { read: ["projects.search"], write: ["schedules.pause"] },
      tools: {
        search: personTool("afp-restricted-search", ["projects.search"]),
        pause: personTool("afp-restricted-pause", ["schedules.pause"]),
      },
    });
    const restricted = applyAgUiRuntimeRestrictionsForModel(assistant.config, {
      allowedTools: ["search"],
    });
    const rebuilt = createEphemeralAgent(restricted);
    assertEquals(rebuilt.config.actsForPeople, {
      read: ["projects.search"],
      write: ["schedules.pause"],
    });
  });

  it("refuses a tool that declares more than its agent", () => {
    assertThrows(
      () =>
        agent({
          id: "afp-subset",
          system: "Help.",
          actsForPeople: { read: ["projects.search"] },
          tools: { pause: personTool("afp-pause", ["schedules.pause"]) },
        }),
      Error,
      `Agent "afp-subset" tool "pause" declares actsForPerson "schedules.pause", which the agent's "actsForPeople" does not declare.`,
    );
    assertThrows(
      () =>
        agent({
          id: "afp-undeclared",
          system: "Help.",
          tools: { search: personTool("afp-search-2", ["projects.search"]) },
        }),
      Error,
      `tool "search" declares actsForPerson "projects.search"`,
    );
  });

  it("serializes the declaration into the agent definition", async () => {
    const assistant = agent({
      id: "afp-serialized",
      system: "Help.",
      actsForPeople: { read: ["inbox.read"], sensitive: ["agents.share"] },
    });
    const definition = await createRuntimeAgentDefinitionFromAgent(assistant);
    assertEquals(definition.actsForPeople, { read: ["inbox.read"], sensitive: ["agents.share"] });

    const plain = agent({ id: "afp-plain", system: "Help." });
    assertEquals("actsForPeople" in (await createRuntimeAgentDefinitionFromAgent(plain)), false);
  });
});

describe("delegated audience scopes", () => {
  const audiences = {
    "https://orders.example.com": { read: ["orders:read"], write: ["orders:write"] },
  };

  it("keeps a tool's audience scopes in canonical form, once each", () => {
    const created = personTool("afp-audience", [
      "HTTPS://Orders.Example.com/#orders:read",
      "https://orders.example.com#orders:read",
      "projects.search",
    ]);
    assertEquals(created.actsForPerson, [
      "https://orders.example.com#orders:read",
      "projects.search",
    ]);
  });

  it("refuses a tool's audience scope that is not <https audience URI>#<scope>", () => {
    for (
      const name of [
        "http://orders.example.com#orders:read",
        "#orders:read",
        "https://orders.example.com#",
        "https://orders.example.com#orders read",
        `https://orders.example.com#${"r".repeat(129)}`,
        "https://user:pass@orders.example.com#orders:read",
      ]
    ) {
      assertThrows(
        () => personTool("afp-bad-audience", [name]),
        Error,
        "is not <https audience URI>#<scope>",
      );
    }
  });

  it("keeps an agent's audiences keyed by canonical URI and accepts tools within them", () => {
    const assistant = agent({
      id: "afp-audiences",
      system: "Help.",
      actsForPeople: {
        read: ["projects.search"],
        audiences: { "HTTPS://Orders.Example.com/": audiences["https://orders.example.com"] },
      },
      tools: {
        orders: personTool("afp-orders", ["https://orders.example.com#orders:write"]),
      },
    });
    assertEquals(assistant.config.actsForPeople, {
      read: ["projects.search"],
      audiences: {
        "https://orders.example.com": { read: ["orders:read"], write: ["orders:write"] },
      },
    });
    assertEquals(Object.isFrozen(assistant.config.actsForPeople?.audiences), true);
  });

  it("refuses a tool's audience scope its agent does not declare", () => {
    assertThrows(
      () =>
        agent({
          id: "afp-audience-subset",
          system: "Help.",
          actsForPeople: { audiences },
          tools: {
            orders: personTool("afp-orders-admin", ["https://orders.example.com#orders:admin"]),
          },
        }),
      Error,
      `declares actsForPerson "https://orders.example.com#orders:admin"`,
    );
  });

  it("refuses malformed audience declarations", () => {
    const declare = (value: unknown) => () =>
      agent({
        id: "afp-bad-audiences",
        system: "Help.",
        actsForPeople: { audiences: value as never },
      });
    assertThrows(declare([]), Error, "must be an object keyed by audience URI");
    assertThrows(
      declare({ "http://orders.example.com": { read: ["orders:read"] } }),
      Error,
      "is not an https audience URI",
    );
    assertThrows(
      declare({
        "https://orders.example.com": { read: ["orders:read"] },
        "https://ORDERS.example.com/": { read: ["orders:list"] },
      }),
      Error,
      "the same audience",
    );
    assertThrows(
      declare({ "https://orders.example.com": { admin: ["orders:read"] } }),
      Error,
      `unknown group "admin"`,
    );
    assertThrows(
      declare({ "https://orders.example.com": { read: ["orders read"] } }),
      Error,
      "must be OAuth scope tokens",
    );
    assertThrows(
      declare({ "https://orders.example.com": { read: ["orders"], write: ["orders"] } }),
      Error,
      `names "orders" in both "read" and "write"`,
    );
    assertThrows(
      () =>
        agent({
          id: "afp-audience-in-group",
          system: "Help.",
          actsForPeople: { read: ["https://orders.example.com#orders:read" as never] },
        }),
      Error,
      `declare it under "actsForPeople.audiences"`,
    );
  });

  it("serializes audiences into the agent definition and reads them from frontmatter", async () => {
    const assistant = agent({
      id: "afp-audiences-serialized",
      system: "Help.",
      actsForPeople: { audiences },
    });
    const definition = await createRuntimeAgentDefinitionFromAgent(assistant);
    assertEquals(definition.actsForPeople, { audiences });
    const parsed = parseMarkdown(
      "actsForPeople:\n  audiences:\n    https://orders.example.com:\n      read: [orders:read]\n",
    );
    assertEquals(parsed.actsForPeople, {
      audiences: { "https://orders.example.com": { read: ["orders:read"] } },
    });
  });
});

describe("agent.md actsForPeople", () => {
  it("reads the declaration from frontmatter under either name", () => {
    const camel = parseMarkdown(
      "actsForPeople:\n  read: [projects.search]\n  write: [projects.create]\n",
    );
    assertEquals(camel.actsForPeople, { read: ["projects.search"], write: ["projects.create"] });
    const kebab = parseMarkdown("acts-for-people:\n  sensitive: [agents.create]\n");
    assertEquals(kebab.actsForPeople, { sensitive: ["agents.create"] });
    assertEquals("actsForPeople" in parseMarkdown(""), false);
  });

  it("carries the declaration onto the runtime agent", () => {
    const runtimeAgent = createRuntimeAgentFromMarkdownDefinition(
      parseMarkdown("actsForPeople:\n  read: [billing.read]\n"),
    );
    assertEquals(runtimeAgent.config.actsForPeople, { read: ["billing.read"] });
  });

  it("refuses a frontmatter value that is not an object", () => {
    assertThrows(
      () => parseMarkdown("actsForPeople: [projects.search]\n"),
      Error,
      `Agent "helper" "actsForPeople" must be an object`,
    );
  });

  it("refuses forbidden capabilities and both names at once", () => {
    assertThrows(
      () => parseMarkdown("actsForPeople:\n  write: [input_requests.answer]\n"),
      Error,
      `Agent "helper" "actsForPeople.write" cannot declare "input_requests.answer"`,
    );
    assertThrows(
      () =>
        parseMarkdown(
          "actsForPeople:\n  read: [runs.list]\nacts-for-people:\n  read: [runs.list]\n",
        ),
      Error,
      `use only one of "acts-for-people" or "actsForPeople"`,
    );
  });
});

describe("capability lists", () => {
  // A copy of DELEGATED_USER_CAPABILITY_TIERS in veryfront-api's
  // src/lib/auth/delegated-user-contract.ts. Update both together.
  const API_CAPABILITY_TIERS: Record<string, "read" | "write" | "approval"> = {
    "projects.search": "read",
    "projects.open": "read",
    "runs.list": "read",
    "conversations.list": "read",
    "inbox.read": "read",
    "billing.read": "read",
    "account.members.read": "read",
    "projects.create": "write",
    "agents.create": "approval",
    "schedules.activate": "write",
    "schedules.pause": "write",
    "schedules.list": "read",
    "input_requests.answer": "write",
    "approvals.read": "read",
    "agents.share": "approval",
    "agents.audience.update": "approval",
    "agents.unshare": "approval",
    "agents.sharing.read": "read",
    "account.invitations.create": "approval",
    "deployments.promote": "approval",
    "account.members.role.update": "approval",
    "account.members.remove": "approval",
    "account.seats.update": "approval",
    "account.budgets.read": "read",
    "account.budgets.update": "approval",
    "account.api_keys.read": "read",
    "account.api_keys.create": "approval",
    "account.api_keys.revoke": "approval",
    "evals.run": "approval",
  };

  it("classify every API capability exactly once, each group holding its own tier", () => {
    const groups: Array<[readonly string[], string | undefined]> = [
      [ACTS_FOR_PEOPLE_READ_CAPABILITIES, "read"],
      [ACTS_FOR_PEOPLE_WRITE_CAPABILITIES, "write"],
      [ACTS_FOR_PEOPLE_SENSITIVE_CAPABILITIES, "approval"],
      [ACTS_FOR_PEOPLE_FORBIDDEN_CAPABILITIES, undefined],
    ];
    const all = groups.flatMap(([list]) => [...list]);
    assertEquals(new Set(all).size, all.length);
    assertEquals([...all].sort(), Object.keys(API_CAPABILITY_TIERS).sort());
    for (const [list, tier] of groups) {
      if (tier === undefined) continue;
      for (const capability of list) {
        assertEquals(API_CAPABILITY_TIERS[capability], tier, capability);
      }
    }
  });
});
