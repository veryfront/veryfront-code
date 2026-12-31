import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { dirname, join } from "#veryfront/compat/path";
import { mkdir, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { installDevApprovalGate } from "#veryfront/tool/approval-dev-gate.ts";
import { getTemplate } from "../../../templates/index.ts";
import { withTestContext } from "../../_helpers/context.ts";
import { createTestDenoConfig } from "../../_helpers/import-maps.ts";

describe("starter runtime policies", { sanitizeOps: false, sanitizeResources: false }, () => {
  it("serves document routes with the local command lifecycle", async () => {
    await withTestContext("starter-runtime", async (context) => {
      await writeTextFile(join(context.projectDir, "deno.json"), createTestDenoConfig());
      for (const file of (await getTemplate("docs-agent"))!) {
        const path = join(context.projectDir, file.path);
        await mkdir(dirname(path), { recursive: true });
        await writeTextFile(path, file.content);
      }
      const server = await context.startDevServer({
        enableHMR: false,
        readinessCheckPath: "/readyz",
      });
      const url = `http://127.0.0.1:${server.port}/api/uploads`;
      const inactive = await fetch(url);
      await inactive.body?.cancel();
      assertEquals(inactive.status, 403);
      const dispose = installDevApprovalGate();
      try {
        const active = await fetch(url);
        assertEquals(active.status, 200);
        const body = await active.json();
        assertEquals(body.items, []);
      } finally {
        dispose();
      }
      const stopped = await fetch(url);
      await stopped.body?.cancel();
      assertEquals(stopped.status, 403);
    });
  });
});
