import "#veryfront/schemas/_test-setup.ts";
/**
 * Page renders that overlap in one project worker each keep their own values.
 *
 * @module tests/integration/rendering/overlapping-page-renders
 */

import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { mkdir, writeTextFile } from "#veryfront/compat/fs.ts";
import { dirname, join } from "#veryfront/compat/path";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { __resetPoolForTests, WorkerPool } from "#veryfront/security/sandbox/worker-pool.ts";
import type { RenderSSRRequest } from "#veryfront/security/sandbox/worker-types.ts";
import { runWithTrustedProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { computeHash } from "#veryfront/utils";
import type { Logger } from "#veryfront/utils/logger/logger.ts";
import { runWithRequestContext } from "#veryfront/utils/logger/request-context.ts";
import { skillRegistryInternal } from "#veryfront/skill/registry.ts";
import { createRenderer } from "../../../src/rendering/index.ts";
import { withTestContext } from "../../_helpers/context.ts";

const ISOLATION_FLAGS = [
  "WORKER_ISOLATION_ENABLED",
  "WORKER_ISOLATION_DATA",
  "WORKER_ISOLATION_SSR",
] as const;

/** Resolves to true once two renders wait here, or to false when one stays alone. */
const MEET = `
function meet() {
  const meeting = (globalThis.meeting ??= { count: 0, ...Promise.withResolvers() });
  if (++meeting.count === 2) meeting.resolve(true);
  const alone = new Promise((resolve) => setTimeout(resolve, 2_000, false));
  return Promise.race([meeting.promise, alone]);
}
`;

/** Collects what project code prints, not what the server logs. */
function collectPrinted(lines: string[], isPrinted = false): Logger {
  const write = (message: string) => {
    if (isPrinted) lines.push(message);
  };
  return {
    debug: write,
    info: write,
    warn: write,
    error: write,
    time: (_label, fn) => fn(),
    child: (fields) => collectPrinted(lines, isPrinted || fields?.event_kind === "route_console"),
    component: () => collectPrinted(lines, isPrinted),
  };
}

const VISIT_PAGE = `import { Head } from "veryfront/head";
import { useRouter } from "veryfront/router";
import { getEnv } from "veryfront";
${MEET}
export function getServerData({ request, url }) {
  return {
    props: {
      cookie: request.headers.get("cookie"),
      visitor: request.headers.get("x-visitor"),
      asked: url.searchParams.get("name"),
    },
  };
}
function Late({ values }) {
  const router = useRouter();
  console.log("late", values);
  return <p title={router.query.name}>{values + "|" + router.query.name + "|" + getEnv("GREETING")}</p>;
}
export default async function Page({ cookie, visitor, asked }) {
  console.log("early", asked);
  const met = await meet();
  const values = [cookie, visitor, asked, met].join("|");
  return <><Head><title>{"Visit of " + asked}</title></Head><Late values={values} /></>;
}
`;

/** Renders the page for a visitor and returns its document and what it printed. */
async function visit(
  projectDir: string,
  name: string,
  env: Record<string, string> = { GREETING: "hello" },
  page = "visit",
): Promise<{ html: string; printed: string[] }> {
  const url = new URL(`http://localhost/${page}?name=${name}`);
  const request = new Request(url, { headers: { cookie: `user=${name}`, "x-visitor": name } });
  const printed: string[] = [];
  const renderPage = async () => {
    const renderer = await createRenderer({ projectDir, mode: "production" });
    const options = { url, request, skipCacheCheck: true, skipCachePersist: true };
    return (await renderer.renderPage(page, options)).html;
  };
  const html = await runWithExactSourceIntegrationPolicy(
    { schemaVersion: 1, mode: "unrestricted" },
    () =>
      runWithTrustedProjectEnv(env, {}, () =>
        runWithRequestContext(
          { requestId: name, projectId: "visits", logger: collectPrinted(printed) },
          renderPage,
        )),
  );
  return { html, printed };
}

async function inProject(run: (projectDir: string) => Promise<void>): Promise<void> {
  for (const flag of ISOLATION_FLAGS) Deno.env.set(flag, "1");
  await __resetPoolForTests();
  await withTestContext("overlapping-page-renders", async ({ projectDir }) => {
    const files = {
      "app/layout.tsx":
        `export default ({ children }) => <html><body><main>{children}</main></body></html>;\n`,
      "app/visit/page.tsx": VISIT_PAGE,
      "app/count/page.tsx": `export default function Page() {
  return <p title="">{globalThis.renders = (globalThis.renders ?? 0) + 1}</p>;
}
`,
    };
    for (const [path, source] of Object.entries(files)) {
      await mkdir(dirname(join(projectDir, path)), { recursive: true });
      await writeTextFile(join(projectDir, path), source);
    }
    await run(projectDir);
  });
}

/** The text of the page's paragraph. */
function shown(html: string): string | undefined {
  return /<p title="[^"]*">([^<]*)<\/p>/.exec(html)?.[1];
}

describe("page renders that overlap in one project worker", () => {
  afterEach(async () => {
    for (const flag of ISOLATION_FLAGS) Deno.env.delete(flag);
    await __resetPoolForTests();
  });

  it("keep their own visitor, page head and log", async () => {
    await inProject(async (projectDir) => {
      // The page has a random hexadecimal ID, which can contain a name such as "ada".
      const names = ["zoe", "bob"];
      const visits = await Promise.all(names.map((name) => visit(projectDir, name)));
      for (const [index, name] of names.entries()) {
        const { html, printed } = visits[index]!;
        const other = names[1 - index]!;
        const values = `user=${name}|${name}|${name}|true`;
        assertEquals(shown(html), `${values}|${name}|hello`);
        assertStringIncludes(html, `>Visit of ${name}</title>`);
        assert(!html.includes(other), html);
        assertEquals(printed, [`early ${name}`, `late ${values}`]);
      }
    });
  });

  it("go on when one of them forgets a promise that rejects", async () => {
    await inProject(async (projectDir) => {
      const source = VISIT_PAGE.replace(
        "const met = await meet();",
        `const met = await meet();
  if (asked === "ada") Promise.reject(new Error("forgotten"));
  await new Promise((resolve) => setTimeout(resolve, 50));`,
      );
      await writeTextFile(join(projectDir, "app/visit/page.tsx"), source);
      const names = ["ada", "bob"];
      const visits = await Promise.all(names.map((name) => visit(projectDir, name)));
      for (const [index, name] of names.entries()) {
        assertStringIncludes(shown(visits[index]!.html) ?? "", `${name}|true|`);
      }
    });
  });

  it("never share a worker between two environments of a project", async () => {
    await inProject(async (projectDir) => {
      const names = ["ada", "bob"];
      const visits = await Promise.all(
        names.map((name) => visit(projectDir, name, { GREETING: `hello ${name}` })),
      );
      for (const [index, name] of names.entries()) {
        const expected = `user=${name}|${name}|${name}|false|${name}|hello ${name}`;
        assertEquals(shown(visits[index]!.html), expected);
      }
    });
  });

  it("never share a worker between two lists of skills", async () => {
    await inProject(async (projectDir) => {
      const renders: (string | undefined)[] = [];
      try {
        for (const id of ["plan", "write", "plan"]) {
          skillRegistryInternal.clearAll();
          skillRegistryInternal.register(id, {
            id,
            metadata: { name: id, description: id },
            rootPath: `/skills/${id}`,
          });
          renders.push(shown((await visit(projectDir, id, undefined, "count")).html));
        }
      } finally {
        skillRegistryInternal.clearAll();
      }
      assertEquals(renders, ["1", "1", "2"]);
    });
  });

  it("keep their environment and access rules even in the same worker", async () => {
    await withTempDir(async (tempDir) => {
      const dir = await Deno.realPath(tempDir);
      const root = new URL("../../../", import.meta.url);
      const pool = new WorkerPool({}, {
        resolveIsolatedSsrRendererProvider: () => ({
          moduleUrl: new URL("extensions/ext-react-ssr/src/worker-renderer.ts", root).href,
          readRootUrls: [new URL("extensions/ext-react-ssr/src/", root).href],
        }),
      });
      const policyModule = new URL("src/integrations/source-policy-context.ts", root).href;
      const source = `import { getActiveSourceIntegrationPolicy } from "${policyModule}";
${MEET}
const { createElement } = globalThis[Symbol.for("veryfront.isolated-ssr.react.v1")];
const read = () => process.env.GREETING + JSON.stringify(getActiveSourceIntegrationPolicy());
function Late({ early }) { return createElement("p", null, early + "|" + read()); }
export default async function Page() {
  const early = read();
  const met = await meet();
  return createElement(Late, { early: met + "|" + early + "|" + read() });
}
`;
      const modulePath = join(dir, "page.mjs");
      await writeTextFile(modulePath, source);
      const sha256 = await computeHash(source);
      const request = (name: string): RenderSSRRequest => ({
        type: "render-ssr",
        id: name,
        pageModulePath: modulePath,
        pageModule: { source, sha256 },
        layoutModulePaths: [],
        layoutModules: [],
        layoutProps: [],
        pageProps: {},
        pageRender: {
          router: {
            domain: "http://localhost",
            path: "/",
            pathname: "/",
            params: {},
            query: {},
            isPreview: false,
          },
          pageContext: {},
        },
        delivery: "string",
        projectEnv: { GREETING: name },
        sourceIntegrationPolicy: normalizeSourceIntegrationPolicy({
          allow: { confluence: { allowedTools: [name] } },
        }),
      });
      try {
        const names = ["get_page", "get_space"];
        const results = await Promise.all(
          names.map((name) => pool.execute("one", [dir], request(name))),
        );
        assertEquals(pool.getStats().poolSize, 1);
        for (const [index, name] of names.entries()) {
          const result = results[index]!;
          assert(result.type === "ssr-result", JSON.stringify(result));
          const read = name + JSON.stringify(request(name).sourceIntegrationPolicy);
          const text = result.html.replaceAll("&quot;", '"');
          assertEquals(text, `<p>${["true", read, read, read].join("|")}</p>`);
        }
      } finally {
        await pool.shutdown();
      }
    });
  });
});
