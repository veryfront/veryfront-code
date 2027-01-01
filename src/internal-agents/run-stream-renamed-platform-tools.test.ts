import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import type { Agent } from "#veryfront/agent";
import { defineSchema } from "#veryfront/schemas";
import { tool } from "#veryfront/tool";
import { toolRegistry } from "#veryfront/tool/registry.ts";
import { markTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { markTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
import type { RemoteToolSource } from "#veryfront/tool/types.ts";
import { AgentRunSessionManager } from "./session-manager.ts";
import { buildMergedTools, createRuntimeAgentStreamResponse } from "./run-stream.ts";

type RunInput = Parameters<typeof createRuntimeAgentStreamResponse>[0];

const PREVIOUS = "read_sandbox_file";
const CURRENT = "get_sandbox_file";

function projectTool(id: string) {
  return tool({
    id,
    description: "Project tool",
    inputSchema: defineSchema((v) => v.object({}))(),
    execute: () => ({ ok: true }),
  });
}

function agentWith(config: Record<string, unknown>): Agent {
  return {
    id: "reader",
    config: { id: "reader", model: "anthropic/claude-opus-4-6", system: "test", ...config },
  } as unknown as Agent;
}

function runInput(overrides: Partial<RunInput> = {}): RunInput {
  return {
    agentId: "reader",
    runId: "run_1",
    threadId: crypto.randomUUID(),
    messages: [],
    tools: [],
    context: [],
    ...overrides,
  } as RunInput;
}

function remoteSource(toolNames: string[]): RemoteToolSource {
  return {
    id: "remote-source",
    listTools: () =>
      Promise.resolve(toolNames.map((name) => ({
        name,
        description: name,
        parameters: { type: "object", properties: {} },
      }))),
    executeTool: () => Promise.resolve({}),
  };
}

/** Run tool assembly under a run allowlist and report the merged and remote tool names. */
async function assembleWithAllowlist(
  agent: Agent,
  toolAllowlist: string[],
): Promise<{ merged: string[]; remote: string[] }> {
  let merged: string[] = [];
  let remote: string[] = [];
  await createRuntimeAgentStreamResponse(
    runInput({ forwardedProps: { runtimeOverrides: { toolAllowlist } } }),
    agent,
    {
      sessionManager: new AgentRunSessionManager(),
      createRuntime: (runtimeAgent, mergedTools) => {
        merged = Object.keys(mergedTools ?? {});
        remote = (runtimeAgent.config as Agent["config"] & { __vfAllowedRemoteTools?: string[] })
          .__vfAllowedRemoteTools ?? [];
        return {
          stream: async () =>
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            }),
        };
      },
    },
  );
  return { merged, remote };
}

describe("renamed platform tools in run tool assembly", () => {
  beforeEach(() => toolRegistry.clear());

  for (const [stored, listed] of [[PREVIOUS, CURRENT], [CURRENT, PREVIOUS]]) {
    it(`does not select a ${listed} tool outside the platform namespace for a stored ${stored}`, () => {
      const agent = agentWith({
        tools: { [stored!]: true },
        __vfAllowedRemoteTools: [listed],
      });
      assertEquals(
        Object.keys(buildMergedTools(agent, runInput(), new AgentRunSessionManager()) ?? {}),
        [],
      );
    });

    // The platform tool is served under whichever name the API lists.
    for (const served of [`veryfront__${CURRENT}`, `veryfront__${PREVIOUS}`]) {
      it(`does not admit a project tool named ${listed} for an allowlisted ${stored} when ${served} is served`, async () => {
        for (const allowed of [stored!, `veryfront__${stored}`]) {
          const agent = agentWith({
            tools: { [listed!]: projectTool(listed!) },
            __vfAllowedRemoteTools: [served],
          });
          // The reserved spelling still admits the platform tool it names, and
          // neither spelling admits the project tool.
          assertEquals(await assembleWithAllowlist(agent, [allowed]), {
            merged: [],
            remote: allowed === stored ? [] : [served],
          });
        }
      });

      it(`admits the platform tool for an allowlisted ${stored} and a stored ${listed} when ${served} is served`, async () => {
        const agent = agentWith({
          tools: { [listed!]: true },
          __vfAllowedRemoteTools: [served],
        });
        assertEquals(await assembleWithAllowlist(agent, [stored!]), {
          merged: [served],
          remote: [served],
        });
      });

      it(`admits nothing for an allowlisted ${stored} when ${served} is served and ${listed} is switched off`, async () => {
        for (const off of [listed!, `veryfront__${listed}`]) {
          const agent = agentWith({
            tools: { [`veryfront__${stored}`]: true, [off]: false },
            __vfAllowedRemoteTools: [served],
          });
          assertEquals(
            (await assembleWithAllowlist(agent, [`veryfront__${stored}`])).merged,
            [],
            off,
          );
        }
      });
    }

    // Without a remote tool grant, the allowlist narrows what the declared
    // sources list.
    for (const served of [`veryfront__${CURRENT}`, `veryfront__${PREVIOUS}`]) {
      it(`admits ${served} listed by a declared platform source for an allowlisted ${stored}`, async () => {
        for (const allowed of [`veryfront__${stored}`, stored!]) {
          const agent = agentWith({
            tools: { [allowed]: true },
            __vfRemoteToolSources: [markTrustedPlatformSource(remoteSource([served]))],
          });
          // A bare entry narrows the listed tools by exact name only.
          assertEquals(
            (await assembleWithAllowlist(agent, [allowed])).remote,
            allowed === stored ? [] : [served],
            allowed,
          );
        }
      });

      it(`admits nothing listed by a declared platform source for an allowlisted ${stored} when ${listed} is switched off`, async () => {
        for (const off of [listed!, `veryfront__${listed}`]) {
          const agent = agentWith({
            tools: { [`veryfront__${stored}`]: true, [off]: false },
            __vfRemoteToolSources: [markTrustedPlatformSource(remoteSource([served]))],
          });
          assertEquals(
            (await assembleWithAllowlist(agent, [`veryfront__${stored}`])).remote,
            [],
            off,
          );
        }
      });
    }

    it(`does not admit ${listed} listed by another declared source for an allowlisted ${stored}`, async () => {
      for (const allowed of [`veryfront__${stored}`, stored!]) {
        const agent = agentWith({
          tools: { [allowed]: true },
          __vfRemoteToolSources: [remoteSource([`veryfront__${listed}`, listed!])],
        });
        assertEquals((await assembleWithAllowlist(agent, [allowed])).remote, [], allowed);
      }
    });

    it(`denies the platform tool but not a caller tool named ${listed} for a false ${stored}`, () => {
      for (const denied of [stored!, `veryfront__${stored}`]) {
        const agent = agentWith({ tools: { [denied]: false } });
        const merged = buildMergedTools(
          agent,
          runInput({
            tools: [listed!, `veryfront__${listed}`, `veryfront__${stored}`].map((name) => ({
              name,
              description: name,
              parameters: { type: "object", properties: {} },
            })),
          }),
          new AgentRunSessionManager(),
        );
        assertEquals(Object.keys(merged ?? {}), [listed!]);
      }
    });
  }

  it("drops a trusted host binding that is switched off under either name", () => {
    for (const [bound, other] of [[CURRENT, PREVIOUS], [PREVIOUS, CURRENT]]) {
      const id = `veryfront__${bound}`;
      const binding = markTrustedHostToolProvenance({
        id,
        description: "Host binding",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: () => ({ ok: true }),
      });
      for (const off of [bound!, other!, `veryfront__${other}`]) {
        const agent = agentWith({ tools: { [id]: binding, [off]: false } });
        assertEquals(
          Object.keys(buildMergedTools(agent, runInput(), new AgentRunSessionManager()) ?? {}),
          [],
          `${id} without ${off}`,
        );
      }
      const kept = agentWith({ tools: { [id]: binding } });
      assertEquals(
        Object.keys(buildMergedTools(kept, runInput(), new AgentRunSessionManager()) ?? {}),
        [id],
      );
    }
  });

  it("still denies a caller tool that carries the exact name written", () => {
    const agent = agentWith({ tools: { [CURRENT]: false } });
    const merged = buildMergedTools(
      agent,
      runInput({
        tools: [{
          name: CURRENT,
          description: CURRENT,
          parameters: { type: "object", properties: {} },
        }],
      }),
      new AgentRunSessionManager(),
    );
    assertEquals(Object.keys(merged ?? {}), []);
  });
});
