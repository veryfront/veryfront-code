import "#veryfront/schemas/_test-setup.ts";
/**
 * The project environment of pages rendered in the project worker
 * (`WORKER_ISOLATION_SSR`), compared with the same page rendered on the host.
 *
 * @module tests/integration/rendering/isolated-render-environment
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { mkdir, writeTextFile } from "#veryfront/compat/fs.ts";
import { dirname, join } from "#veryfront/compat/path";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import {
  __resetPoolForTests,
  isSSRIsolationEnabled,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { runWithTrustedProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { createRenderer } from "../../../src/rendering/index.ts";
import { resolveSSRFailure } from "../../../src/rendering/ssr-outcome.ts";
import { withTestContext } from "../../_helpers/context.ts";

const ISOLATION_FLAGS = [
  "WORKER_ISOLATION_ENABLED",
  "WORKER_ISOLATION_DATA",
  "WORKER_ISOLATION_SSR",
] as const;

const ROOT_LAYOUT = `export default function RootLayout({ children }) {
  return <html lang="en"><body><main>{children}</main></body></html>;
}
`;

const PAGES: Record<string, string> = {
  named: `import { getEnv } from "veryfront";
export default function Page() { return <p>{getEnv("GREETING")} {String(getEnv("MISSING"))}</p>; }
`,
  namespace: `import * as framework from "veryfront";
export default function Page() { return <p>{framework.getEnv("GREETING")}</p>; }
`,
  config: `import { defineConfigWithEnv } from "veryfront";
export default function Page() {
  return <p>{defineConfigWithEnv((title) => ({ title })).title}</p>;
}
`,
  process: `export default function Page() {
  return <p>{process.env.GREETING} {String(process.env.MISSING)} {String(process.env.HOME)}</p>;
}
`,
  suspended: `import { Suspense, use } from "react";
import { getEnv } from "veryfront";
const later = new Promise((resolve) => setTimeout(resolve, 20));
function Late() { use(later); return <p>{getEnv("GREETING")}</p>; }
export default function Page() { return <Suspense fallback="wait"><Late /></Suspense>; }
`,
};

async function setIsolation(on: boolean): Promise<void> {
  for (const flag of ISOLATION_FLAGS) {
    if (on) Deno.env.set(flag, "1");
    else Deno.env.delete(flag);
  }
  // The flags are read once per pool.
  await __resetPoolForTests();
  assertEquals(isSSRIsolationEnabled(), on);
}

async function inProject(run: (projectDir: string) => Promise<void>): Promise<void> {
  await withTestContext("isolated-render-environment", async ({ projectDir }) => {
    const files = {
      "app/layout.tsx": ROOT_LAYOUT,
      ...Object.fromEntries(
        Object.entries(PAGES).map(([slug, source]) => [`app/${slug}/page.tsx`, source]),
      ),
    };
    for (const [path, source] of Object.entries(files)) {
      await mkdir(dirname(join(projectDir, path)), { recursive: true });
      await writeTextFile(join(projectDir, path), source);
    }
    await run(projectDir);
  });
}

/** The page's markup, suspended parts included, rendered with `env` as the project's environment. */
async function render(
  projectDir: string,
  slug: string,
  env: Record<string, string> | undefined,
): Promise<string> {
  const url = new URL(`http://localhost/${slug}`);
  const renderPage = async () => {
    const renderer = await createRenderer({ projectDir, mode: "production" });
    const { html } = await renderer.renderPage(slug, {
      url,
      request: new Request(url),
      skipCacheCheck: true,
      skipCachePersist: true,
    });
    const markup = /<main[^>]*>.*<\/body>/s.exec(html)?.[0];
    if (markup === undefined) throw new Error(`The page has no main element: ${html}`);
    return markup;
  };
  return await runWithExactSourceIntegrationPolicy(
    { schemaVersion: 1, mode: "unrestricted" },
    () => env === undefined ? renderPage() : runWithTrustedProjectEnv(env, {}, renderPage),
  );
}

describe("the project environment of pages rendered in the project worker", () => {
  afterEach(() => setIsolation(false));

  it("gives a page the environment the host gives it", async () => {
    await inProject(async (projectDir) => {
      const env = { GREETING: "hello", NODE_ENV: "preview" };
      for (const slug of Object.keys(PAGES)) {
        await setIsolation(true);
        const isolated = await render(projectDir, slug, env);
        await setIsolation(false);
        assertEquals(isolated, await render(projectDir, slug, env), slug);
        assertStringIncludes(isolated, slug === "config" ? "preview" : "hello");
      }
    });
  });

  it("gives each render its own environment, without the server's credential", async () => {
    await inProject(async (projectDir) => {
      await writeTextFile(
        join(projectDir, "app/named/page.tsx"),
        `import { getEnv } from "veryfront";
export default function Page() {
  return <p>{getEnv("GREETING") + ":" + getEnv("VERYFRONT_API_TOKEN")}</p>;
}
`,
      );
      await setIsolation(true);
      const greetings = ["one", "two", "three"];
      const pages = await Promise.all(
        greetings.map((GREETING) =>
          render(projectDir, "named", { GREETING, VERYFRONT_API_TOKEN: "not-for-pages" })
        ),
      );
      for (const [index, greeting] of greetings.entries()) {
        assertStringIncludes(pages[index]!, `${greeting}:undefined`);
      }
    });
  });

  it("refuses a page that reads the environment when there is none to give", async () => {
    await inProject(async (projectDir) => {
      await setIsolation(true);
      for (const slug of ["named", "namespace", "config"]) {
        const error = await assertRejects(() => render(projectDir, slug, undefined));
        const failure = resolveSSRFailure(error, { isLocalProject: false });
        assert(failure.kind === "overloaded", `${slug}: ${failure.kind}`);
        assertStringIncludes(failure.error.message, "without a project environment");
      }
    });
  });
});
