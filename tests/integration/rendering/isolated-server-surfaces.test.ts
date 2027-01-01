import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/transforms/mdx/compiler/__tests__/content-processor-setup.ts";
/**
 * Markdown preview, RSC endpoints and snippets with `WORKER_ISOLATION_SSR`.
 *
 * Each project module sets a global when it is evaluated, so a test can tell
 * whether the module ran on the host.
 *
 * @module tests/integration/rendering/isolated-server-surfaces
 */

import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { mkdir, writeTextFile } from "#veryfront/compat/fs.ts";
import { dirname, join } from "#veryfront/compat/path";
import { denoAdapter } from "#veryfront/platform/adapters/deno.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import {
  PREVIEW_RENDER_STAGES_ENV,
  PROJECT_RENDER_STAGES_ENV,
} from "#veryfront/rendering/project-render-stage.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import { MarkdownPreviewHandler } from "#veryfront/server/handlers/preview/markdown-preview.handler.ts";
import { RSCHandler } from "#veryfront/server/handlers/request/rsc/index.ts";
import { SnippetHandler } from "#veryfront/server/handlers/request/snippet.handler.ts";
import type { HandlerContext } from "#veryfront/server/handlers/types.ts";
import { withTestContext } from "../../_helpers/context.ts";

const ISOLATION_FLAGS = [
  "WORKER_ISOLATION_ENABLED",
  "WORKER_ISOLATION_DATA",
  "WORKER_ISOLATION_SSR",
] as const;
const HOST_MARKER = "__vfIsolatedServerSurfaceHostMarker";
const PROBE = `globalThis.${HOST_MARKER} = true;`;

const FILES = {
  "README.md": "# Guide\n\n<script>globalThis.previewed = true</script>\n",
  ".notes.md": "# Hidden\n",
  "docs/.drafts/notes.md": "# Hidden\n",
  ".well-known/notes.md": "# Public\n",
  "%2enotes.md": "# Hidden\n",
  "app/not-found.tsx": `${PROBE}
export default function Missing() { return <p id="custom-404">custom</p>; }`,
  "app/page.tsx": `${PROBE}
export default function Page() { return <p>page</p>; }`,
  "components/button.snippet.mdx": `export const probe = (globalThis.${HOST_MARKER} = true);

# Button
`,
};

/** A shared runtime that was not granted host execution. */
const UNGRANTED = {
  isLocalProject: false,
  prepareHostedConfigContext: () => Promise.reject(new Error("not used")),
} as unknown as Partial<HandlerContext>;

interface Surface {
  handle(req: Request, ctx: HandlerContext): Promise<{ response?: Response }>;
}

function hostMarker(): unknown {
  return (globalThis as Record<string, unknown>)[HOST_MARKER];
}

/** Answer one request from a project made of {@link FILES}. */
async function answer(
  surface: Surface,
  path: string,
  options: { isolated: boolean; method?: string; context?: Partial<HandlerContext> },
): Promise<{ status?: number; body: string }> {
  let result: { status?: number; body: string } = { body: "" };
  await withTestContext("isolated-server-surfaces", async ({ projectDir }) => {
    for (const flag of ISOLATION_FLAGS) {
      if (options.isolated) Deno.env.set(flag, "1");
      else Deno.env.delete(flag);
    }
    await __resetPoolForTests();
    for (const [name, source] of Object.entries(FILES)) {
      const file = join(projectDir, name);
      await mkdir(dirname(file), { recursive: true });
      await writeTextFile(file, source);
    }
    const ctx = {
      projectDir,
      adapter: denoAdapter,
      securityConfig: null,
      projectId: "isolated-server-surfaces",
      config: { experimental: { rsc: true } },
      isLocalProject: true,
      ...options.context,
    } as HandlerContext;
    const { response } = await runWithExactSourceIntegrationPolicy(
      { schemaVersion: 1, mode: "unrestricted" },
      () => surface.handle(new Request(`http://localhost${path}`, { method: options.method }), ctx),
    );
    result = { status: response?.status, body: await response?.text() ?? "" };
  });
  return result;
}

function assertRefused(result: { status?: number; body: string }): void {
  assertEquals(hostMarker(), undefined);
  assertEquals(result.status, 503);
  const problem = JSON.parse(result.body) as { type?: string; detail?: string };
  assertStringIncludes(problem.type ?? "", "#project-execution-unavailable");
  assertStringIncludes(problem.detail ?? "", "pages render only in its worker");
}

describe(
  "server surfaces with page isolation",
  () => {
    afterEach(async () => {
      for (const flag of ISOLATION_FLAGS) Deno.env.delete(flag);
      await __resetPoolForTests();
      delete (globalThis as Record<string, unknown>)[HOST_MARKER];
    });

    describe("Markdown preview", () => {
      for (const isolated of [false, true]) {
        it(`previews without host execution (isolation ${isolated ? "on" : "off"})`, async () => {
          const { status, body } = await answer(new MarkdownPreviewHandler(), "/README.md", {
            isolated,
            context: UNGRANTED,
          });
          assertEquals(status, 200);
          assertStringIncludes(body, "Guide</h1>");
          assertEquals(body.includes("globalThis.previewed"), false);
          assertEquals(hostMarker(), undefined);
        });

        it(
          `answers a missing file with the framework 404 without host execution (isolation ${
            isolated ? "on" : "off"
          })`,
          async () => {
            const { status, body } = await answer(new MarkdownPreviewHandler(), "/missing.md", {
              isolated,
              context: UNGRANTED,
            });
            assertEquals(status, 404);
            assertStringIncludes(body, "/missing.md");
            assertEquals(body.includes("custom-404"), false);
            assertEquals(hostMarker(), undefined);
          },
        );
      }

      for (
        const [server, context] of [["shared", UNGRANTED], ["project", undefined]] as const
      ) {
        it(`does not preview hidden files (${server} server)`, async () => {
          const paths = [
            "/.notes.md",
            "/docs/.drafts/notes.md",
            "/%2enotes.md",
            "/%252enotes.md",
            "/docs%2f.drafts/notes.md",
            "/docs/%2Edrafts/notes.md",
          ];
          for (const path of paths) {
            const { status, body } = await answer(new MarkdownPreviewHandler(), path, {
              isolated: false,
              context,
            });
            assertEquals(status, 404, path);
            assertEquals(body.includes("Hidden"), false, path);
          }
          for (const path of ["/README.md", "/.well-known/notes.md"]) {
            const { status } = await answer(new MarkdownPreviewHandler(), path, {
              isolated: false,
              context,
            });
            assertEquals(status, 200, path);
          }
        });
      }

      it("renders a custom 404 page in the project worker", async () => {
        const { status, body } = await answer(new MarkdownPreviewHandler(), "/missing.md", {
          isolated: true,
        });
        assertEquals(status, 404);
        assertStringIncludes(body, 'id="custom-404"');
        assertEquals(hostMarker(), undefined);
      });

      it("renders a custom 404 page on the host with isolation off", async () => {
        const { status, body } = await answer(new MarkdownPreviewHandler(), "/missing.md", {
          isolated: false,
        });
        assertEquals(status, 404);
        assertStringIncludes(body, 'id="custom-404"');
        assertEquals(hostMarker(), true);
      });
    });

    describe("RSC endpoints", () => {
      for (const endpoint of ["render", "render/", "payload", "stream/"]) {
        it(`refuses ${endpoint}`, async () => {
          assertRefused(
            await answer(new RSCHandler(), `/_veryfront/rsc/${endpoint}`, { isolated: true }),
          );
        });
      }

      it("refuses actions", async () => {
        assertRefused(
          await answer(new RSCHandler(), "/_veryfront/rsc/action", {
            isolated: true,
            method: "POST",
          }),
        );
      });

      for (
        const [named, context] of [
          ["id", {}],
          ["slug", { projectId: undefined, projectSlug: "isolated-server-surfaces" }],
        ] as const
      ) {
        for (
          const [setting, enforced, other] of [
            [PROJECT_RENDER_STAGES_ENV, "production", "preview"],
            [PREVIEW_RENDER_STAGES_ENV, "preview", "production"],
          ] as const
        ) {
          it(`refuses an enforced ${enforced} of a project known by its ${named}`, async () => {
            Deno.env.set(setting, "isolated-server-surfaces:enforced");
            const visit = (resolvedEnvironment: "preview" | "production") =>
              answer(new RSCHandler(), "/_veryfront/rsc/render", {
                isolated: false,
                context: { ...context, resolvedEnvironment },
              });
            try {
              assertRefused(await visit(enforced));
              assertEquals((await visit(other)).status, 200);
            } finally {
              Deno.env.delete(setting);
            }
          });
        }
      }

      it("keeps endpoints that run no project code", async () => {
        for (const endpoint of ["client.js", "dom.js", "probe", "manifest", "page", "stream"]) {
          const { status } = await answer(new RSCHandler(), `/_veryfront/rsc/${endpoint}`, {
            isolated: true,
          });
          assertEquals(status, 200, endpoint);
        }
        assertEquals(hostMarker(), undefined);
      });

      it("renders on the host with isolation off", async () => {
        const { status } = await answer(new RSCHandler(), "/_veryfront/rsc/render", {
          isolated: false,
        });
        assertEquals(status, 200);
        assertEquals(hostMarker(), true);
      });
    });

    describe("snippets", () => {
      it("refuses", async () => {
        assertRefused(
          await answer(new SnippetHandler(), "/@components/button", { isolated: true }),
        );
      });

      it("renders on the host with isolation off", async () => {
        const { status, body } = await answer(new SnippetHandler(), "/@components/button", {
          isolated: false,
        });
        assertEquals(status, 200);
        assertStringIncludes(body, "Button</h1>");
        assertEquals(hostMarker(), true);
      });
    });
  },
);
