import "#veryfront/schemas/_test-setup.ts";
import { join } from "#veryfront/compat/path";
import type { VeryfrontConfig } from "#veryfront/config";
import { isApiImportRejection } from "#veryfront/errors/api-import-rejection.ts";
import { denoAdapter } from "#veryfront/platform/adapters/deno.ts";
import { loadHandlerModule } from "#veryfront/routing/api/module-loader/loader.ts";
import {
  assertEquals,
  assertInstanceOf,
  assertMatch,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withTempDir } from "#veryfront/testing/deno-compat.ts";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { __subscribeLogRecordEmitter } from "#veryfront/utils/logger/logger.ts";

describe("local API route Zod imports", () => {
  afterAll(async () => {
    const { stop } = await import("veryfront/extensions/bundler");
    await stop();
  });

  async function rejectedImport(
    specifier: string,
    remoteHosts = ["https://esm.sh"],
    imports?: Record<string, string>,
  ) {
    const projectDir = await Deno.realPath(await makeTempDir());
    const modulePath = join(projectDir, "route.ts");
    let requests = 0;
    try {
      if (imports) {
        await Deno.writeTextFile(join(projectDir, "deno.json"), JSON.stringify({ imports }));
      }
      installMockFetch(
        (() => {
          requests++;
          return Promise.resolve(new Response("export function read(r, i) { return r[i]; }"));
        }) as typeof fetch,
      );
      await Deno.writeTextFile(
        modulePath,
        `import { z } from ${JSON.stringify(specifier)};
        export function GET() {
          return Response.json(z.object({ a: z.string() }).parse({ a: "x" }));
        }`,
      );
      const error = await assertRejects(() =>
        loadHandlerModule({
          projectDir,
          modulePath,
          adapter: denoAdapter,
          config: { security: { remoteHosts } } as VeryfrontConfig,
          allowHostProjectCodeExecution: true,
        })
      );
      assertInstanceOf(error, Error);
      assertEquals(isApiImportRejection(error), true);
      return { requests, message: error.message };
    } finally {
      restoreMockFetch();
      await Deno.remove(projectDir, { recursive: true });
    }
  }

  for (const major of [3, 4]) {
    it(`explains how to install Zod ${major} before fetching its esm.sh bundle`, async () => {
      for (const suffix of ["", "?token=private#hidden"]) {
        const { requests, message } = await rejectedImport(`https://esm.sh/zod@${major}${suffix}`);
        assertEquals(requests, 0);
        assertStringIncludes(message, `esm.sh/zod@${major}`);
        assertStringIncludes(message, `npm install zod@${major}`);
        assertStringIncludes(message, 'import { z } from "zod"');
        assertEquals(/token|private|hidden/.test(message), false);
      }
    });
  }

  it("explains how to stop an import map from overriding the installed package", async () => {
    const { requests, message } = await rejectedImport("zod", undefined, {
      zod: "https://esm.sh/zod@3?token=private#hidden",
    });
    assertEquals(requests, 0);
    assertStringIncludes(message, "esm.sh/zod@3");
    assertStringIncludes(message, "npm install zod@3");
    assertStringIncludes(message, "Remove any import map entry that maps `zod` to esm.sh");
    assertEquals(/token|private|hidden/.test(message), false);
  });

  it("keeps other esm.sh versions subject to source analysis", async () => {
    const { requests, message } = await rejectedImport("https://esm.sh/zod@3.23.8");
    assertEquals(requests, 1);
    assertStringIncludes(message, "dynamic code generation cannot be checked");
  });

  it("reports host warning locations without echoing URL queries or project paths", async () => {
    await withTempDir(async (dir) => {
      const projectDir = await Deno.realPath(dir);
      const modulePath = join(projectDir, "route.ts");
      await Deno.writeTextFile(
        modulePath,
        `import "server-only";
        export function GET() {
          return Response.json({"https://example.org/?private": 1, "https://example.org/?private": 2});
        }`,
      );
      const messages: string[] = [];
      const unsubscribe = __subscribeLogRecordEmitter((entry) => messages.push(entry.message));
      try {
        await loadHandlerModule({
          projectDir,
          modulePath,
          adapter: denoAdapter,
          config: undefined,
          allowHostProjectCodeExecution: true,
        });
        const warning = messages.find((line) => line.includes("Duplicate key")) ?? "";
        assertMatch(warning, /route\.ts:3:\d+: Duplicate key/);
        assertEquals(warning.includes(projectDir), false);
        assertEquals(warning.includes("private"), false);
      } finally {
        unsubscribe();
      }
    });
  });

  it("reports a blocked host before suggesting a package", async () => {
    const { requests, message } = await rejectedImport("https://esm.sh/zod@3", []);
    assertEquals(requests, 0);
    assertStringIncludes(message, "Remote import blocked by allow-list");
  });

  it("still analyzes a different remote module with the same package path", async () => {
    const { requests, message } = await rejectedImport("https://cdn.example/zod@4", [
      "https://cdn.example",
    ]);
    assertEquals(requests, 1);
    assertStringIncludes(message, "dynamic code generation cannot be checked");
  });
});
