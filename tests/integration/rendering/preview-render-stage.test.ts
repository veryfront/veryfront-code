/**
 * Previews of a chosen project that render only in its process.
 */
import { withTestContext } from "../../_helpers/context.ts";
import { writeTextFile } from "#veryfront/compat/fs.ts";
import { join } from "#veryfront/compat/path";
import { denoAdapter } from "#veryfront/platform/adapters/deno.ts";
import { prepareComponentModule } from "#veryfront/routing/api/module-loader/loader.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, beforeAll, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { cacheRunnerFramework } from "#veryfront/security/sandbox/project-runner-process.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import { PREVIEW_RENDER_STAGES_ENV } from "#veryfront/rendering/project-render-stage.ts";
import {
  type SiteEdit,
  type SiteRequest,
  type StoredSite,
  withStoredSite,
} from "../routing/stored-site.test-helpers.ts";

const PROJECT = "preview-stage";
const IN_SERVER = "__previewStageServer";
const SETTINGS = ["ENABLED", "API", "DATA", "PROCESS"].map((name) => `WORKER_ISOLATION_${name}`);
const LAUNCHER = "WORKER_ISOLATION_PROCESS_LAUNCHER";

/** Says where it renders. */
const page = (text: string) =>
  `export default () => <p>${text} in {globalThis.${IN_SERVER} ? "server" : "process"}</p>;\n`;

type Visit = (address: string, cookie?: string) => Promise<{ status: number; html: string }>;

function serve(
  site: Pick<StoredSite, "environment" | "files" | "source" | "hostExecution">,
  test: (visit: Visit, edit: SiteEdit) => Promise<void>,
): Promise<void> {
  return withStoredSite({
    name: PROJECT,
    project: PROJECT,
    router: "pages",
    rsc: false,
    allHandlers: true,
    ...site,
  }, async (request: SiteRequest, _handlers, edit) => {
    await test(async (address, cookie = "own=1") => {
      const response = await runWithExactSourceIntegrationPolicy(
        { schemaVersion: 1, mode: "unrestricted" },
        // A cookie keeps the visit out of the page cache.
        () => request(address, "GET", { accept: "text/html", cookie }),
      );
      return {
        status: response.status,
        html: (await response.text()).replaceAll("<!-- -->", ""),
      };
    }, edit);
  });
}

describe("previews of a project with a render stage", () => {
  // Installing framework dependencies is fixture setup. The first request
  // still starts a cold process within the normal render deadline.
  beforeAll(cacheRunnerFramework);

  beforeEach(async () => {
    Reflect.set(globalThis, IN_SERVER, true);
    for (const name of SETTINGS) Deno.env.set(name, "1");
    Deno.env.set(LAUNCHER, "/usr/bin/env");
    Deno.env.set(PREVIEW_RENDER_STAGES_ENV, `${PROJECT}:enforced`);
    await __resetPoolForTests();
  });

  afterEach(async () => {
    Reflect.deleteProperty(globalThis, IN_SERVER);
    for (const name of [...SETTINGS, LAUNCHER, PREVIEW_RENDER_STAGES_ENV]) Deno.env.delete(name);
    await __resetPoolForTests();
  });

  it("shows each edit at once, also after a page that failed", async () => {
    await serve(
      { environment: "preview", files: { "pages/index.tsx": page("first") } },
      async (visit, edit) => {
        assertStringIncludes((await visit("/")).html, "first in process");
        await edit("pages/index.tsx", page("second"));
        assertStringIncludes((await visit("/")).html, "second in process");
        await edit("pages/index.tsx", "export default () => { throw new Error('broken'); };\n");
        assertEquals((await visit("/")).status, 500);
        await edit("pages/index.tsx", page("fixed"));
        const { status, html } = await visit("/");
        assertEquals(status, 200, html);
        assertStringIncludes(html, "fixed in process");
      },
    );
  });

  it("shows an edit at once where the page is stored", async () => {
    const stored = (text: string) =>
      page(text).replace("</p>", ` shown as {crypto.randomUUID()}</p>`);
    const shown = ({ html }: { html: string }) =>
      /<p[^>]*>([^<]*? shown as [^<]*)<\/p>/.exec(html)?.[1];
    await serve(
      { environment: "preview", files: { "pages/index.tsx": stored("first") } },
      async (visit, edit) => {
        const first = shown(await visit("/", ""));
        assertStringIncludes(first ?? "", "first in process");
        // The same render again, so it is stored.
        assertEquals(shown(await visit("/", "")), first);
        await edit("pages/index.tsx", stored("second"));
        assertStringIncludes(shown(await visit("/", "")) ?? "", "second in process");
      },
    );
  });

  it("renders both snippet addresses in the process without a host grant and tracks edits", async () => {
    const path = "components/button.snippet.mdx";
    const snippet = (label: string) =>
      `import Button from "./Button.tsx"\n\n<Button label="${label}" />\n`;
    const files = {
      [path]: snippet("first"),
      "components/Button.tsx":
        `export default ({ label }) => <button>{label} in {globalThis.${IN_SERVER} ? "server" : "process"}</button>;`,
    };
    await serve({ environment: "preview", files, hostExecution: false }, async (visit, edit) => {
      const first = await visit("/@components/button");
      assertEquals(first.status, 200, first.html);
      assertStringIncludes(first.html, "first in process");
      assertStringIncludes(first.html, "_snippets/");
      const hash = /_snippets\/([a-f0-9]{16})/.exec(first.html)?.[1];
      assertEquals(typeof hash, "string");
      const browser = await visit(`/_vf_modules/_snippets/${hash}.js`);
      assertEquals(browser.status, 200, browser.html);
      assertStringIncludes(browser.html, "first");
      await edit(path, snippet("second"));
      const second = await visit(`/@/${path}`);
      assertEquals(second.status, 200, second.html);
      assertStringIncludes(second.html, "second in process");
    });
  });

  it("rejects a changed entry even after building the same path", async () => {
    await withTestContext("snippet-entry", async ({ projectDir }) => {
      const modulePath = join(projectDir, "button.snippet.mdx");
      await writeTextFile(modulePath, "# Button");
      const options = { projectDir, modulePath, adapter: denoAdapter, config: undefined };
      await prepareComponentModule(options);
      await assertRejects(
        () => prepareComponentModule({ ...options, expectedSource: "# Edited" }),
        Error,
        "The snippet changed during rendering",
      );
    });
  });

  it("does not fall back to the host when a snippet fails in the process", async () => {
    const files = {
      "components/button.snippet.mdx":
        `export const probe = globalThis.${IN_SERVER} ? "server" : (() => { throw new Error("broken"); })();\n\n{probe}`,
    };
    await serve({ environment: "preview", files }, async (visit) => {
      const result = await visit("/@components/button");
      assertEquals(result.status, 503, result.html);
      assertStringIncludes(result.html, "project-execution-unavailable");
    });
  });

  it("refuses a snippet without its process even with a host grant", async () => {
    Deno.env.delete("WORKER_ISOLATION_PROCESS");
    await __resetPoolForTests();
    const files = { "components/button.snippet.mdx": "# Button" };
    await serve({ environment: "preview", files }, async (visit) => {
      assertEquals((await visit("/@components/button")).status, 503);
    });
  });

  for (
    const [kind, address, path, source] of [
      [
        "snippet",
        "/@components/button",
        "components/button.snippet.mdx",
        (visit: string) => `export const seen = (() => { ${visit} return names; })();\n\n{seen}\n`,
      ],
      [
        "page",
        "/",
        "pages/index.tsx",
        (visit: string) => `export default () => { ${visit} return <p>{names}</p>; };\n`,
      ],
      [
        "page data",
        "/_veryfront/data/data.json",
        "pages/data.tsx",
        (visit: string) =>
          `export const getServerData = () => { ${visit} return { props: { names } }; };
export default () => null;\n`,
      ],
      [
        "API route",
        "/api/seen",
        "pages/api/seen.ts",
        (visit: string) => `export const GET = () => { ${visit} return new Response(names); };\n`,
      ],
    ] as const
  ) {
    it(`gives each branch and the release a process of its own (${kind})`, async () => {
      Deno.env.set("WORKER_ISOLATION_SSR_PROJECTS", `${PROJECT}:enforced`);
      const sites = [
        ["preview", "main"],
        ["preview", "main"],
        ["preview", "feature"],
        ["production", "feature"],
      ] as const;
      const seen: string[] = [];
      try {
        for (const [index, [environment, branch]] of sites.entries()) {
          // What runs in one process leaves its name there.
          const visited = `(globalThis.seen ??= new Set()).add("${environment}-${branch}-${index}");
            const names = "seen:" + [...globalThis.seen].join() + ";";`;
          const files = { "pages/index.tsx": page("home"), [path]: source(visited) };
          await serve({ environment, source: branch, files }, async (visit) => {
            const { status, html } = await visit(address);
            assertEquals(status, 200, html);
            seen.push(/seen:([^;]*);/.exec(html)?.[1] ?? html);
          });
        }
      } finally {
        Deno.env.delete("WORKER_ISOLATION_SSR_PROJECTS");
      }
      assertEquals(seen, [
        "preview-main-0",
        // The same branch keeps its process.
        "preview-main-0,preview-main-1",
        "preview-feature-2",
        "production-feature-3",
      ]);
    });
  }

  it("refuses them without a process, and leaves the releases to the server", async () => {
    Deno.env.delete("WORKER_ISOLATION_PROCESS");
    await __resetPoolForTests();
    const files = { "pages/index.tsx": page("home") };
    await serve({ environment: "preview", files }, async (visit) => {
      const { status, html } = await visit("/");
      assertEquals(status, 503);
      assertStringIncludes(html, "a process of their own");
    });
    await serve({ environment: "production", files }, async (visit) => {
      assertStringIncludes((await visit("/")).html, "home in server");
    });
  });

  for (const stage of ["check", "trial"]) {
    it(`renders them in the server under ${stage}`, async () => {
      Deno.env.set(PREVIEW_RENDER_STAGES_ENV, `${PROJECT}:${stage}`);
      const files = { "pages/index.tsx": page("home") };
      await serve({ environment: "preview", files }, async (visit) => {
        for (let visits = 0; visits < 2; visits++) {
          assertStringIncludes((await visit("/")).html, "home in server");
        }
      });
    });
  }
});
