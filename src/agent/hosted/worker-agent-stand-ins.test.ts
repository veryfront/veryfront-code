import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { Tool, ToolExecutionDataEvent } from "#veryfront/tool/types.ts";
import { loadWorkerAgentModule } from "./worker-agent-stand-ins.ts";
import { AGENT_TOOL_DATA_EVENT_SERVICE } from "./worker-agent-work-protocol.ts";

async function publishFromWorker(
  event: ToolExecutionDataEvent,
  received: ToolExecutionDataEvent[],
) {
  const module = await loadWorkerAgentModule(async (work, options) => {
    if (work.op === "describe-module") {
      return {
        items: [{
          kind: "tool",
          exportNames: ["lookup"],
          tool: {
            id: "lookup",
            description: "Look up a project",
            parameters: { type: "object", properties: {} },
            parsesInput: true,
            unsupported: [],
          },
        }],
      };
    }
    const publish = options?.hostServices?.[AGENT_TOOL_DATA_EVENT_SERVICE];
    if (!publish) throw new Error("Missing tool event publisher");
    await publish(JSON.stringify(event), { signal: new AbortController().signal });
    return { result: "done" };
  });
  await (module.lookup as Tool).execute({}, {
    publishDataEvent: (published) => {
      received.push(published);
    },
  });
}

describe("project worker tool data events", () => {
  it("passes ordinary progress and named project data through unchanged", async () => {
    const received: ToolExecutionDataEvent[] = [];
    const events = [
      { type: "started" },
      { type: "progress", name: "lookup.progress", value: { count: 2 } },
    ];
    for (const event of events) await publishFromWorker(event, received);
    assertEquals(received, events);
  });

  for (
    const event of [
      {
        type: "progress",
        name: "veryfront.input_request.lifecycle",
        value: { action: "created", inputRequest: { id: "form" } },
      },
      { type: "veryfront.tool-approval.request.v1", name: "lookup.progress" },
      { type: "progress", name: "tool-call-status" },
      { type: "progress", name: "veryfront.manual_pause" },
      { type: "RunFinished" },
      { type: "progress", name: "RUN_ERROR" },
      { type: "progress", model: "fixture/model" },
    ]
  ) {
    it(`refuses reserved data for ${event.type} / ${event.name ?? "unnamed"}`, async () => {
      const received: ToolExecutionDataEvent[] = [];
      await assertRejects(
        () => publishFromWorker(event, received),
        Error,
        "Invalid tool data event",
      );
      assertEquals(received, []);
    });
  }
});
