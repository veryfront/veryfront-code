/**
 * Previews of a chosen project whose pages are checked and tried in its worker.
 */
import "../../_helpers/context.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import { PREVIEW_RENDER_STAGES_ENV } from "#veryfront/rendering/project-render-stage.ts";
import {
  __resetRenderTrialsForTests,
  __setRenderTrialSinkForTests,
  RENDER_TRIAL_TIMEOUT_ENV,
} from "#veryfront/rendering/project-render-trial.ts";
import { __setPreviewQuietTimeForTests } from "#veryfront/rendering/preview-page-checks.ts";
import { __setServerLoadForTests, __spareBuildForTests } from "#veryfront/rendering/spare-build.ts";
import { __setIsolatedRenderCheckSinkForTests } from "#veryfront/rendering/orchestrator/isolated-page-check.ts";
import { sleep } from "#veryfront/utils/sleep.ts";
import {
  type SiteEdit,
  type SiteRequest,
  withStoredSite,
} from "../routing/stored-site.test-helpers.ts";

const IN_SERVER = "__previewTrialServer";
const SETTINGS = ["ENABLED", "API", "DATA", "PROCESS"].map((name) => `WORKER_ISOLATION_${name}`);
const LAUNCHER = "WORKER_ISOLATION_PROCESS_LAUNCHER";
/** Longer than any test takes. */
const NEVER_QUIET = 10 * 60_000;

/** Says where it renders. */
const page = (text: string, before = "") =>
  `export default function Page() {
  const inServer = globalThis.${IN_SERVER} === true;
  ${before}
  return <p>{${JSON.stringify(text)} + (inServer ? " in server" : " in process")}</p>;
}\n`;

interface Preview {
  visit(address: string): Promise<{ status: number; html: string }>;
  edit: SiteEdit;
  /** Visit until the page is tried, and return that visit. */
  visitUntilTried(address: string): Promise<{ status: number; html: string }>;
  /** What the log says about each visit: page, outcome and reason. */
  outcomes: string[];
  /** Pages that a check was logged for. */
  checks: Record<string, unknown>[];
}

/** What no two visits share. */
function withoutVisit(html: string): string {
  return html
    .replace(/nonce="[^"]*"/g, "")
    .replace(/"nonce":"[^"]*"/g, "")
    .replace(/ (data-ssr-hash|data-vf-server-head-commit)="[^"]*"/g, "")
    // The server adds these only to documents that it doesn't stream. Studio adds missing ones.
    .replace(/ data-vf-selector="[^"]*"/g, "")
    .replaceAll(" in process", " in server");
}

describe("previews of a project on trial", () => {
  beforeEach(async () => {
    Reflect.set(globalThis, IN_SERVER, true);
    for (const name of SETTINGS) Deno.env.set(name, "1");
    Deno.env.set(LAUNCHER, "/usr/bin/env");
    // Starts and builds on a busy machine take longer than visitors would wait.
    Deno.env.set(RENDER_TRIAL_TIMEOUT_ENV, "10000");
    __setPreviewQuietTimeForTests(0);
    __setServerLoadForTests({ heapUsedPercent: () => 0, cpuShare: () => Promise.resolve(0) });
    await __resetPoolForTests();
  });

  afterEach(async () => {
    Reflect.deleteProperty(globalThis, IN_SERVER);
    for (
      const name of [...SETTINGS, LAUNCHER, PREVIEW_RENDER_STAGES_ENV, RENDER_TRIAL_TIMEOUT_ENV]
    ) Deno.env.delete(name);
    __setPreviewQuietTimeForTests(undefined);
    __setServerLoadForTests(undefined);
    __setIsolatedRenderCheckSinkForTests(undefined);
    __setRenderTrialSinkForTests(undefined);
    __resetRenderTrialsForTests();
    await __resetPoolForTests();
  });

  async function serve(
    name: string,
    files: Record<string, string>,
    test: (preview: Preview) => Promise<void>,
    stage: "check" | "trial" = "trial",
  ): Promise<void> {
    Deno.env.set(PREVIEW_RENDER_STAGES_ENV, `${name}:${stage}`);
    const outcomes: string[] = [];
    const checks: Record<string, unknown>[] = [];
    __setRenderTrialSinkForTests((_message, { projectId, page, outcome, reason, embedded }) => {
      if (projectId !== name) return;
      outcomes.push([page, outcome, reason, embedded && "embedded"].filter(Boolean).join(" "));
    });
    __setIsolatedRenderCheckSinkForTests((_message, context) => {
      if (context.projectId === name) checks.push(context);
    });
    await withStoredSite({
      name,
      project: name,
      router: "pages",
      environment: "preview",
      rsc: false,
      allHandlers: true,
      files,
    }, async (request: SiteRequest, _handlers, edit) => {
      const visit = async (address: string) => {
        const response = await runWithExactSourceIntegrationPolicy(
          { schemaVersion: 1, mode: "unrestricted" },
          // A cookie keeps every visit out of the page cache.
          () => request(address, "GET", { accept: "text/html", cookie: "own=1" }),
        );
        return { status: response.status, html: await response.text() };
      };
      const visitUntilTried = async (address: string) => {
        while (true) {
          outcomes.length = 0;
          const answer = await visit(address);
          if (!/ not-(built|started)/.test(outcomes[0] ?? " not-built")) return answer;
          await __spareBuildForTests();
          await sleep(50);
        }
      };
      await test({ visit, edit, visitUntilTried, outcomes, checks });
    });
  }

  it("tries a visited page once it was checked, and each edit again", async () => {
    await serve("tried-preview", {
      "pages/index.tsx": page("first"),
      "pages/other.tsx": page("other"),
    }, async ({ visit, edit, visitUntilTried, outcomes, checks }) => {
      assertStringIncludes((await visit("/")).html, "first in server");
      assertEquals(outcomes, ["pages/index.tsx not-built not-checked"]);
      for (const text of ["first", "second"]) {
        if (text !== "first") await edit("pages/index.tsx", page(text));
        assertStringIncludes((await visit("/")).html, text);
        assertStringIncludes((await visitUntilTried("/")).html, `${text} in process`);
        assertEquals(outcomes, ["pages/index.tsx rendered"]);
      }
      // Nobody visited the other page.
      assertEquals(
        checks,
        [1, 2].map(() => ({
          projectId: "tried-preview",
          preview: "preview-main",
          pageCount: 1,
          readyCount: 1,
        })),
      );
    });
  });

  it("only checks the page under check", async () => {
    await serve("checked-preview", { "pages/index.tsx": page("home") }, async (preview) => {
      const { visit, checks, outcomes } = preview;
      await visit("/");
      while (checks.length === 0) await sleep(20);
      for (const _visit of [1, 2]) {
        assertStringIncludes((await visit("/")).html, "home in server");
      }
      assertEquals(outcomes, []);
      assertEquals(checks.length, 1);
    }, "check");
  });

  it("counts apart the visits whose check an edit prevented", async () => {
    __setPreviewQuietTimeForTests(NEVER_QUIET);
    await serve(
      "edited-preview",
      { "pages/index.tsx": page("first") },
      async ({ visit, edit, outcomes, checks }) => {
        await visit("/");
        await edit("pages/index.tsx", page("second"));
        assertStringIncludes((await visit("/")).html, "second in server");
        await visit("/");
        assertEquals(outcomes, [
          "pages/index.tsx not-built not-checked",
          "pages/index.tsx not-built edited-before-check",
          "pages/index.tsx not-built edited-before-check",
        ]);
        assertEquals(checks, []);
      },
    );
  });

  it("keeps a page that failed in the server, also after an edit", async () => {
    const files = {
      "pages/index.tsx": page("broken", "if (!inServer) throw new Error('only here');"),
      "pages/other.tsx": page("other"),
    };
    await serve(
      "failing-preview",
      files,
      async ({ visit, edit, visitUntilTried, outcomes }) => {
        const { status, html } = await visitUntilTried("/");
        assertEquals(status, 200);
        assertStringIncludes(html, "broken in server");
        assertEquals(outcomes, ["pages/index.tsx failed page-error"]);
        await edit("pages/index.tsx", page("fixed"));
        outcomes.length = 0;
        assertStringIncludes((await visit("/")).html, "fixed in server");
        assertEquals(outcomes, ["pages/index.tsx not-tried failed-lately"]);
        // That page only.
        assertStringIncludes((await visitUntilTried("/other")).html, "other in process");
      },
    );
  });

  it("throws a render away when the source changes meanwhile", async () => {
    // Long enough for the edit to end while the page renders.
    const slow = "if (!inServer) { const end = Date.now() + 3000; while (Date.now() < end); }";
    await serve("changing-preview", {
      "pages/index.tsx": page("old", slow),
      "pages/other.tsx": page("other"),
    }, async ({ visit, edit, visitUntilTried, outcomes }) => {
      assertStringIncludes((await visitUntilTried("/")).html, "old in process");
      outcomes.length = 0;
      const visited = visit("/");
      await sleep(500);
      await edit("pages/index.tsx", page("new"));
      const { status, html } = await visited;
      assertEquals(outcomes, ["pages/index.tsx interrupted source-changed"]);
      // The handler asks for the whole request again, as for a render in the server.
      assertEquals(status, 503);
      assertStringIncludes(html, "source-snapshot-freshness-unavailable");
      assertStringIncludes((await visit("/")).html, "new in server");
      // It says nothing about the page, so it is tried again.
      assertStringIncludes((await visitUntilTried("/")).html, "new in process");
    });
  });

  it("shows Studio's embedded view as the server does", async () => {
    const component = (text: string) =>
      `export default function Title() { return <h2>${text}</h2>; }\n`;
    const files = {
      "components/title.tsx": component("Title"),
      "pages/index.tsx": `import Title from "../components/title.tsx";\n` +
        page("home").replace("<p>", "<section><Title /><p>").replace("</p>", "</p></section>"),
      "pages/text.mdx": "# Heading\n\nSome *text* with a [link](/).\n",
    };
    await serve("embedded-preview", files, async (preview) => {
      const { visit, edit, visitUntilTried, outcomes } = preview;
      for (const [address, file] of [["/", "pages/index.tsx"], ["/text", "pages/text.mdx"]]) {
        const embedded = `${address}?studio_embed=true`;
        const server = await visit(embedded);
        assertEquals(outcomes.at(-1), `${file} not-built not-checked embedded`);
        const worker = await visitUntilTried(embedded);
        assertEquals(outcomes, [`${file} rendered embedded`]);
        assertEquals(withoutVisit(worker.html), withoutVisit(server.html));
        // Studio selects elements by their place in the file.
        assert(new RegExp(`data-node-file="[^"]*${file}"`).test(worker.html));
        assertStringIncludes(worker.html, "/_veryfront/studio-bridge.js");
      }
      await edit("components/title.tsx", component("Edited"));
      assertStringIncludes((await visit("/?studio_embed=true")).html, "Edited");
      assertStringIncludes((await visitUntilTried("/?studio_embed=true")).html, "Edited");
      assertEquals(outcomes, ["pages/index.tsx rendered embedded"]);

      await edit("pages/index.tsx", "export default () => { throw new Error('broken page'); };\n");
      const server = await visit("/?studio_embed=true");
      const both = await visitUntilTried("/?studio_embed=true");
      assertEquals(outcomes, ["pages/index.tsx failed-in-both page-error embedded"]);
      assertEquals(both.status, server.status);
      assert(server.status >= 500);
      assertEquals(withoutVisit(both.html), withoutVisit(server.html));
    });
  });
});
