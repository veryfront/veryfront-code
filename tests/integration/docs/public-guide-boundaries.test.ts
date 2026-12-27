import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { LoopNodeConfig, WorkflowContext, WorkflowNode } from "../../../src/workflow/types.ts";

const root = new URL("../../../docs/guides/", import.meta.url);

describe("public guide boundaries", () => {
  it("keeps hosted authority and release coordination out of project guides", async () => {
    const internalDetails = [
      "serverResolvedTrustedHostedHistoryMessageIds",
      "withHostedChildTaskInputResolver",
      "x-veryfront-inference-token",
      "createHostedRunEventWriterCapability",
      "claimPlatformRemoteMCPToolSourceFactory",
      "MANAGED_EXECUTOR_BROKER_TRUST",
      "/api/control-plane/runs/{runId}",
      "/channels/invoke",
      "/_dev/api/",
      "/_veryfront/log",
      "VERYFRONT_FILE_CACHE_L1_TTL_MS",
      "actsForPeople",
      "context.asPerson",
      "pending_acceptance",
      "until Phase F",
      "pre-cutover",
      "Sunset: 2026-12-31",
      "These tests do not prove deployed parity",
      "Keep the release blocked",
      "Qualification record",
      "legacy-router hydration incident",
    ];
    const issues: string[] = [];
    async function scan(directory: URL): Promise<void> {
      for await (const entry of Deno.readDir(directory)) {
        const path = new URL(entry.name, directory);
        if (entry.isDirectory) {
          await scan(new URL(`${entry.name}/`, directory));
        } else if (entry.isFile && entry.name !== "README.md" && /\.mdx?$/.test(entry.name)) {
          const text = await Deno.readTextFile(path);
          for (const detail of internalDetails) {
            if (text.includes(detail)) issues.push(`${entry.name}: ${detail}`);
          }
        }
      }
    }
    await scan(root);
    assertEquals(issues, []);
  });

  it("stops the guide loops when their nested steps return the requested result", async () => {
    const guide = await Deno.readTextFile(new URL("workflow-loops.md", root));
    const code = /```ts\n([\s\S]*?)```/.exec(guide)![1]!;
    const source = code.replace(
      '"veryfront/workflow"',
      JSON.stringify(
        new URL("../../../src/workflow/index.ts", import.meta.url).href,
      ),
    ).replace('loop("refine",', 'export const refine = loop("refine",')
      .replace('doWhile("poll",', 'export const poll = doWhile("poll",');
    const { refine, poll } = await import(
      `data:application/typescript,${encodeURIComponent(source)}`
    ) as { refine: WorkflowNode; poll: WorkflowNode };
    const context: WorkflowContext = { input: {} };
    const iteration = {
      iteration: 1,
      totalIterations: 10,
      previousResults: [],
      isFirstIteration: false,
      isLastAllowedIteration: false,
    };
    const refineConfig = refine.config as LoopNodeConfig;
    const pollConfig = poll.config as LoopNodeConfig;
    assertEquals(await refineConfig.while(context, iteration), true);
    assertEquals(await pollConfig.while(context, iteration), true);
    const reviewId = (refineConfig.steps as WorkflowNode[])[1]!.id;
    const checkId = (pollConfig.steps as WorkflowNode[])[0]!.id;
    context[reviewId] = { data: { score: 0.95 }, text: "Ready" };
    context[checkId] = { done: true };
    assertEquals(await refineConfig.while(context, iteration), false);
    assertEquals(await pollConfig.while(context, iteration), false);
  });
});
