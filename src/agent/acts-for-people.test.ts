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
  it("classify each capability once, and cover every one the hosted delegated tools use", async () => {
    const lists = [
      ACTS_FOR_PEOPLE_READ_CAPABILITIES,
      ACTS_FOR_PEOPLE_WRITE_CAPABILITIES,
      ACTS_FOR_PEOPLE_SENSITIVE_CAPABILITIES,
      ACTS_FOR_PEOPLE_FORBIDDEN_CAPABILITIES,
    ];
    const all: string[] = lists.flatMap((list) => [...list]);
    // The API's contract has 28 delegated capabilities; every one is classified exactly once.
    assertEquals(all.length, 28);
    assertEquals(new Set(all).size, all.length);

    const source = await Deno.readTextFile(
      new URL("./hosted/delegated-user-tools.ts", import.meta.url),
    );
    const used = new Set(
      source.match(
        /"(?:projects|runs|conversations|inbox|billing|account|schedules|input_requests|approvals|agents|deployments)\.[a-z_.]+"/g,
      )?.map((literal) => literal.slice(1, -1)) ?? [],
    );
    for (const capability of used) {
      assertEquals(all.includes(capability), true, `unclassified capability ${capability}`);
    }
  });
});
