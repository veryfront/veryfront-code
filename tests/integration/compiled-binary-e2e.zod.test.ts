import "../_helpers/contract-init.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import {
  cleanupBinaryTestCache,
  COMPILED_BINARY_E2E_OPTIONS,
  createTestProject,
  ensureBinaryCompiled,
  withServer,
} from "./compiled-binary-e2e.test-helpers.ts";

describe("compiled project-process zod imports", COMPILED_BINARY_E2E_OPTIONS, () => {
  beforeAll(ensureBinaryCompiled);
  afterAll(cleanupBinaryTestCache);

  for (
    const { declared, mapped } of [
      { declared: true, mapped: false },
      { declared: true, mapped: true },
      { declared: false, mapped: false },
    ]
  ) {
    it(`handles zod in a compiled project process (declared=${declared}, mapped=${mapped})`, async () => {
      const projectDir = await createTestProject(
        `isolation-runner-zod-${declared}-${mapped}`,
        `export default function Home() { return <div>Home Page</div>; }`,
        {
          "package.json": JSON.stringify({
            type: "module",
            dependencies: declared ? { zod: "4.1.12" } : {},
          }),
          ...(mapped
            ? { "deno.json": JSON.stringify({ imports: { zod: "npm:zod@4.1.12" } }) }
            : {}),
          "pages/api/schema.ts": `
import { z } from "zod";
export function GET() {
  return Response.json({
    pid: Deno.pid,
    ok: z.object({ a: z.number() }).safeParse({ a: 1 }).success,
  });
}
`,
        },
      );
      assertEquals(
        Array.from(Deno.readDirSync(projectDir)).some((entry) => entry.name === "node_modules"),
        false,
      );
      await withServer(
        projectDir,
        async (server) => {
          const response = await fetch(`http://127.0.0.1:${server.port}/api/schema`);
          const body = await response.text();
          const diagnostics = `${body}\n${server.logs.join("").slice(-16000)}`;
          if (!declared) {
            assertEquals(response.status, 500, diagnostics);
            assertStringIncludes(diagnostics, 'Declare "zod" in package.json dependencies');
            return;
          }
          assertEquals(response.status, 200, diagnostics);
          const result = JSON.parse(body) as { pid: number; ok: boolean };
          assertEquals(result.ok, true);
          assert(Number.isInteger(result.pid), `Route did not report a pid: ${result.pid}`);
          assert(result.pid !== server.process.pid, "The route ran in the server's process");
        },
        "production",
        {
          WORKER_ISOLATION_ENABLED: "1",
          WORKER_ISOLATION_API: "1",
          WORKER_ISOLATION_PROCESS: "1",
        },
      );
    });
  }
});
