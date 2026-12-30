import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { defineSchema } from "#veryfront/schemas";
import { tool } from "#veryfront/tool";
import { createEphemeralAgent } from "#veryfront/agent/factory.ts";
import { AgentRuntime } from "#veryfront/agent/runtime/index.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import {
  agentAsTool,
  agentRegistry,
  getAgentsAsTools,
  registerAgent,
} from "#veryfront/agent/composition/composition.ts";
import { runInheritedLocalAgent } from "#veryfront/agent/composition/inherited-local-agent.ts";
import {
  hostedInheritedRunAdmitter,
  registerHostedTerminalCredential,
} from "#veryfront/agent/hosted/terminal-credential.ts";
import type { ParsedHostedChatRequest } from "#veryfront/agent/hosted/chat-request-parser.ts";

const project = "11111111-1111-4111-8111-111111111111";
function terminalToken(runId: string, canonicalRunId: string): string {
  return `header.${
    btoa(
      JSON.stringify({
        runId,
        canonicalRunId,
        tokenUse: "run_event_writer",
        writerPurpose: "current_run_terminal",
        dispatchNonce: "generation",
      }),
    )
  }.signature`;
}

for (const parentKind of ["runtime", "factory"] as const) {
  for (const kind of ["agentAsTool", "lazy registry"] as const) {
    it(`proxy discovery preserves ${kind} identity in a ${parentKind} parent through inherited child admission`, async () => {
      const suffix = `${parentKind}_${kind === "agentAsTool" ? "direct" : "lazy"}`;
      const childId = `research_case_${suffix}`;
      const parentId = `proxy_parent_${suffix}`;
      const markerId = `read_marker_${suffix}`;
      const childModel = scriptedModel([{ text: "Child evidence" }], {
        only: "stream",
        modelId: "custom/proxy-child",
      });
      const child = createEphemeralAgent({
        id: childId,
        model: childModel.modelId,
        system: "Find evidence",
        skills: false,
        tools: false,
        resolveModelTransport: () => ({ model: childModel }),
      });
      if (kind === "lazy registry") registerAgent(childId, child);
      try {
        const delegate = kind === "agentAsTool"
          ? agentAsTool(child, "Research", { toolName: childId })
          : getAgentsAsTools()[childId]!;
        const model = scriptedModel([
          {
            toolCalls: [{
              id: "discover",
              name: "veryfront__tool_search",
              input: { names: [childId, markerId] },
            }],
          },
          { toolCalls: [{ id: "delegate", name: childId, input: { input: "Find evidence" } }] },
          {
            toolCalls: [{
              id: "read",
              name: "veryfront__tool_call",
              input: { name: markerId, input: {} },
            }],
          },
          { text: "Evidence collected" },
        ], { only: "generate", modelId: "custom/proxy-parent" });
        let reads = 0;
        const config = {
          model: model.modelId,
          system: "Delegate and read",
          skills: false,
          toolLoading: "proxy" as const,
          maxSteps: 5,
          tools: {
            [childId]: delegate,
            [markerId]: tool({
              id: markerId,
              description: "Read marker",
              inputSchema: defineSchema((v) => v.object({}))(),
              execute: () => {
                reads++;
                return { marker: "present" };
              },
            }),
          },
          resolveModelTransport: () => ({ model }),
        };
        const runParent = parentKind === "runtime"
          ? () => new AgentRuntime(parentId, config).generate("Delegate then read")
          : () =>
            createEphemeralAgent({ ...config, id: parentId }).generate({
              input: "Delegate then read",
            });
        let admissions = 0;
        const cursors = new Map<string, number>();
        const finalizations: string[] = [];
        const transport: typeof fetch = async (input, init) => {
          const request = new Request(input, init);
          const path = new URL(request.url).pathname;
          if (path.endsWith("/finalize")) {
            const body = await request.json();
            finalizations.push(body.status);
            return Response.json({ id: path.split("/").at(-2), status: body.status });
          }
          if (path.includes("/events")) {
            const body = await request.json();
            const cursor = (cursors.get(path) ?? 0) + body.events.length;
            cursors.set(path, cursor);
            return Response.json({
              run_id: path.split("/").at(-2),
              appended_count: body.events.length,
              latest_event_id: cursor,
              latest_external_event_sequence: cursor,
            });
          }
          admissions++;
          const id = admissions === 1
            ? "22222222-2222-4222-8222-222222222222"
            : "33333333-3333-4333-8333-333333333333";
          return Response.json({
            id,
            conversation_id: project,
            output_message_id: id,
            status: "running",
          }, {
            headers: {
              "Cache-Control": "no-store",
              "X-Veryfront-Run-Lease-Expires-At": new Date(Date.now() + 60_000).toISOString(),
              "X-Veryfront-Inference-Token": "fixture-inference",
              "X-Veryfront-Run-Invocation-Token": "fixture-invocation",
              "X-Veryfront-Run-Terminal-Token": terminalToken(`child-${admissions}`, id),
              "X-Veryfront-Run-Renewal-Token": "fixture-renewal",
              "X-Veryfront-Run-Event-Token": "fixture-event",
              "X-Veryfront-Run-Event-Sequence": "0",
              "X-Veryfront-Run-External-Event-Sequence": "0",
            },
          });
        };
        const owner = {
          projectId: project,
          authToken: "fixture-owner",
          durableRootRun: { runId: "owner" },
        } as ParsedHostedChatRequest;
        registerHostedTerminalCredential(owner, terminalToken("owner", project));
        const api = { projectId: project, apiUrl: "https://api.example.test", fetch: transport };
        const admit = hostedInheritedRunAdmitter(owner, api)!;
        const run = await admit("parent", "Delegate")({
          authToken: "",
          apiUrl: api.apiUrl,
          parentRunId: "owner",
          projectId: project,
          agentId: parentId,
        });
        let catalogReads = 0;
        const unexpectedRequests: string[] = [];
        const result = await withMockFetch(async (input, init) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          if (
            request.method === "GET" && url.origin === api.apiUrl &&
            url.pathname === "/integration-tools" && !url.search
          ) {
            catalogReads++;
            return Response.json({ tools: [] });
          }
          unexpectedRequests.push(`${request.method} ${url.pathname}`);
          throw new Error("Unexpected request in inherited proxy fixture");
        }, () =>
          runInheritedLocalAgent(
            run,
            api,
            async () => ({
              success: true,
              output: await runParent(),
              executionTime: 0,
            }),
          ));
        assertEquals(unexpectedRequests, []);
        assertEquals(catalogReads, 1);
        assertEquals(result.success, true, result.error);
        assertEquals(admissions, 2);
        assertEquals(childModel.calls.length, 1);
        assertEquals(reads, 1);
        assertEquals(finalizations, ["completed", "completed"]);
        assert(model.toolNames(1).includes(childId));
        assert(!model.toolNames(1).includes(markerId));
        assert(model.toolNames(1).includes("veryfront__tool_call"));
      } finally {
        if (kind === "lazy registry") agentRegistry.delete(childId);
      }
    });
  }
}
