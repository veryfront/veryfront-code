import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { agent } from "#veryfront/agent/factory.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { tool } from "#veryfront/tool";
import type { ToolExecutionContext } from "#veryfront/tool/types.ts";
import { getWorkerAgentModuleDescriptionSchema } from "./worker-agent-work-protocol.ts";
import { runWorkerAgentWork } from "./worker-agent-work.ts";

const getInputSchema = defineSchema((v) => v.object({ query: v.string() }));
const lookup = tool({
  id: "lookup",
  description: "Looks up",
  inputSchema: getInputSchema(),
  execute: ({ query }) => `found ${query}`,
});
const transfer = tool({
  id: "transfer",
  description: "Transfers",
  inputSchema: getInputSchema(),
  approval: { approvers: [{ kind: "role", role: "admin" }] },
  execute: ({ query }) => `sent ${query}`,
});

function run(module: Record<string, unknown>, input: Record<string, unknown>) {
  return runWorkerAgentWork(
    { module, input, signal: new AbortController().signal } as never,
  );
}

async function describeModule(module: Record<string, unknown>) {
  const described = await run(module, { op: "describe-module" });
  // What the server parses is what crossed as JSON.
  return getWorkerAgentModuleDescriptionSchema().parse(JSON.parse(JSON.stringify(described))).items;
}

const callTool = (module: Record<string, unknown>, call: Record<string, unknown>) =>
  run(module, { op: "call-tool", input: { query: "a" }, approved: false, context: {}, ...call });

describe("agent/hosted/worker-agent-work", () => {
  it("describes a tool once, under each name it is exported as", async () => {
    const items = await describeModule({
      default: transfer,
      transfer,
      helper: { load: () => 1 },
    });
    assertEquals(items.length, 1);
    const [item] = items;
    if (item?.kind !== "tool") throw new Error("expected a tool");
    assertEquals(item.exportNames, ["default", "transfer"]);
    assertEquals(item.tool.id, "transfer");
    assertEquals(item.tool.approval, { approvers: [{ kind: "role", role: "admin" }] });
    assertEquals(item.tool.unsupported, []);
  });

  it("preserves integration dependencies as metadata without admitting execution", async () => {
    const connected = tool({
      id: "connected",
      description: "Look up connected records.",
      inputSchema: getInputSchema(),
      delegatedIntegrationTools: ["github__list_issues", "slack__search_messages"],
      execute: ({ query }) => `found ${query}`,
    });
    const [item] = await describeModule({ connected });
    if (item?.kind !== "tool") throw new Error("expected a tool");
    assertEquals(
      item.tool.delegatedIntegrationTools,
      ["github__list_issues", "slack__search_messages"],
    );
    assertEquals(item.tool.unsupported, ["delegatedIntegrationTools"]);
  });

  it("describes an agent with its inline tools and the settings that cannot cross", async () => {
    const helper = agent({
      id: "helper",
      model: "test/model",
      system: () => "Help.",
      tools: { find: lookup, other: true },
      onToolResult: () => undefined,
      middleware: [(_context, next) => next()],
    });
    const [item] = await describeModule({ helper });
    if (item?.kind !== "agent") throw new Error("expected an agent");
    assertEquals([item.config.id, item.systemFunction], ["helper", true]);
    assertEquals(item.config.tools, { other: true });
    assertEquals(Object.keys(item.inlineTools), ["find"]);
    assertEquals([item.hooks, item.unsupported], [["onToolResult"], ["middleware"]]);
    assertEquals(await run({ helper }, { op: "resolve-system", exportName: "helper" }), {
      system: "Help.",
    });
    assertEquals(await callTool({ helper }, { exportName: "helper", inlineName: "find" }), {
      result: "found a",
    });
    await assertRejects(() => callTool({ helper }, { exportName: "helper", inlineName: "other" }));
  });

  it("names a tool's field that has no JSON form and still describes the others", async () => {
    class Policy {
      approvers = [{ kind: "role", role: "admin" }];
    }
    const odd = { ...lookup, id: "odd", approval: new Policy() };
    const items = await describeModule({ odd, lookup });
    assertEquals(
      items.map((item) => item.kind === "tool" && [item.tool.id, item.tool.unsupported]),
      [["odd", ["approval"]], ["lookup", []]],
    );
  });

  it("uses the server's approval for one ask of the call", async () => {
    const call = { exportName: "transfer" };
    assertEquals(await callTool({ transfer }, { ...call, approved: true }), { result: "sent a" });
    await assertRejects(() => callTool({ transfer }, call), Error, "did not declare");
    const asksTwice = {
      ...lookup,
      execute: async (_input: unknown, context: ToolExecutionContext) => {
        const ask = () => context.requestToolApproval!({ toolName: "x", input: {}, policy: {} });
        const { approved } = await ask();
        return [approved, await ask().then(() => "approved", () => "refused")];
      },
    };
    assertEquals(await callTool({ asksTwice }, { exportName: "asksTwice", approved: true }), {
      result: [true, "refused"],
    });
  });
});
