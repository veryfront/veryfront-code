import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { join } from "node:path";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import {
  createNodeVeryfrontCloudAgentServiceContext,
  getProjectAgentRuntime,
  initializeNodeVeryfrontCloudAgentServiceContext,
} from "#veryfront/agent/hosted/cloud-agent-config.ts";

describe("cloud agent service startup discovery", () => {
  it("starts without importing the project's evals", async () => {
    await withTempDir(async (projectDir) => {
      try {
        Deno.mkdirSync(join(projectDir, "agents"));
        Deno.writeTextFileSync(
          join(projectDir, "agents", "writer.md"),
          "---\nname: Writer\ndescription: Writes copy\n---\n\nDraft concise copy.\n",
        );
        Deno.mkdirSync(join(projectDir, "evals"));
        Deno.writeTextFileSync(
          join(projectDir, "evals", "imported.eval.ts"),
          'throw new Error("agent service startup imported an eval");\n',
        );
        const context = createNodeVeryfrontCloudAgentServiceContext({
          serviceName: "test-agent-service",
          createBashTool: () => Promise.resolve({ tools: {} }),
          projectDir,
          agentId: "writer",
          env: {
            VERYFRONT_API_URL: "https://api.example.test",
            NODE_ENV: "test",
            PORT: "3180",
            ALLOWED_ORIGINS: "https://studio.example.test",
          },
        });

        await initializeNodeVeryfrontCloudAgentServiceContext(context);

        assertEquals(getProjectAgentRuntime(context).errors, []);
        assertEquals(getProjectAgentRuntime(context).agents.has("writer"), true);
      } finally {
        await stopEsbuild();
      }
    });
  });
});
