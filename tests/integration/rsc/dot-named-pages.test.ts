import "../../_helpers/context.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { runtime } from "#veryfront/platform/adapters/detect.ts";
import { mkdir, writeTextFile } from "#veryfront/platform/compat/fs.ts";
import { RSCHandler } from "#veryfront/server/handlers/request/rsc/index.ts";
import type { HandlerContext } from "#veryfront/types";

describe("RSC endpoints", () => {
  it("renders a dot-named page only in local development", async () => {
    await withTempDir(async (projectDir) => {
      for (const name of [".notes", ".well-known/hello", "open"]) {
        await mkdir(`${projectDir}/app/${name}`, { recursive: true });
        await writeTextFile(
          `${projectDir}/app/${name}/page.tsx`,
          "export default function Page() { return <p>Page body</p>; }",
        );
      }
      const adapter = await runtime.get();
      const statuses = async (endpoint: string) => {
        const results: Record<string, [number | undefined, boolean]> = {};
        for (
          const [name, overrides] of Object.entries(
            {
              production: { resolvedEnvironment: "production", isLocalProject: false },
              preview: { resolvedEnvironment: "preview", isLocalProject: false },
              local: { resolvedEnvironment: "preview", isLocalProject: true },
            } satisfies Record<string, Partial<HandlerContext>>,
          )
        ) {
          const { response } = await new RSCHandler().handle(
            new Request(`http://localhost/_veryfront/rsc/${endpoint}`),
            {
              projectDir,
              adapter,
              securityConfig: null,
              config: { experimental: { rsc: true } },
              allowHostProjectCodeExecution: true,
              ...overrides,
            },
          );
          const body = await response?.text();
          results[name] = [response?.status, body?.includes("Page body") ?? false];
        }
        return results;
      };

      const shown: [number, boolean] = [200, true];
      const hidden: [number, boolean] = [404, false];
      for (
        const endpoint of [
          "render/.notes",
          "stream/.notes",
          "stream/open?page=/.notes",
        ]
      ) {
        assertEquals(
          await statuses(endpoint),
          { production: hidden, preview: hidden, local: shown },
          endpoint,
        );
      }
      // A backslash name is not a page's own address, so no context renders it.
      assertEquals(
        await statuses("stream/open?page=%5C.notes"),
        { production: hidden, preview: hidden, local: hidden },
      );
      // Previews serve `.well-known` pages; released sites do not.
      assertEquals(
        await statuses("render/.well-known/hello"),
        { production: hidden, preview: shown, local: shown },
      );
      assertEquals(
        await statuses("render/open"),
        { production: shown, preview: shown, local: shown },
      );
    }, { prefix: "vf-rsc-dot-page-" });
  });
});
