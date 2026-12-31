import "#veryfront/schemas/_test-setup.ts";
/**
 * App Router pages rendered in the project worker (`WORKER_ISOLATION_SSR`),
 * compared with the same page rendered on the host.
 *
 * @module tests/integration/rendering/isolated-app-router
 */

import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { mkdir, writeTextFile } from "#veryfront/compat/fs.ts";
import { dirname, join } from "#veryfront/compat/path";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import {
  __resetPoolForTests,
  isSSRIsolationEnabled,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { createRenderer } from "../../../src/rendering/index.ts";
import { withTestContext } from "../../_helpers/context.ts";

const ISOLATION_FLAGS = [
  "WORKER_ISOLATION_ENABLED",
  "WORKER_ISOLATION_DATA",
  "WORKER_ISOLATION_SSR",
] as const;

async function setIsolation(on: boolean): Promise<void> {
  for (const flag of ISOLATION_FLAGS) {
    if (on) Deno.env.set(flag, "1");
    else Deno.env.delete(flag);
  }
  // The flags are read once per pool.
  await __resetPoolForTests();
  assertEquals(isSSRIsolationEnabled(), on);
}

async function inProject(
  files: Record<string, string>,
  run: (projectDir: string) => Promise<void>,
): Promise<void> {
  await withTestContext("isolated-app-router", async ({ projectDir }) => {
    for (const [path, source] of Object.entries(files)) {
      await mkdir(dirname(join(projectDir, path)), { recursive: true });
      await writeTextFile(join(projectDir, path), source);
    }
    await run(projectDir);
  });
}

async function render(
  projectDir: string,
  slug: string,
  isolated: boolean,
  prepare?: () => void,
): Promise<string> {
  await setIsolation(isolated);
  prepare?.();
  const url = new URL(`http://localhost/${slug}`);
  const renderer = await createRenderer({ projectDir, mode: "production" });
  const { html } = await runWithExactSourceIntegrationPolicy(
    { schemaVersion: 1, mode: "unrestricted" },
    () =>
      renderer.renderPage(slug, {
        url,
        request: new Request(url),
        skipCacheCheck: true,
        skipCachePersist: true,
      }),
  );
  return html;
}

describe("Client layout module identity", () => {
  afterEach(() => setIsolation(false));
  it("shares client layout context with its imported consumer", async () => {
    await inProject({
      "veryfront.config.js": `export default { experimental: { rsc: true } };`,
      "app/layout.tsx": `"use client";
import { createContext, useContext } from "react";
const CountContext = createContext(-1);
export function Consumer() { return <p id="context-count">Count: {useContext(CountContext)}</p>; }
export default function Layout({ children }) {
  return <main><CountContext.Provider value={0}>{children}</CountContext.Provider></main>;
}`,
      "app/page.tsx": `import { Consumer } from "./layout.tsx";
export default function Page() { return <Consumer />; }`,
    }, async (projectDir) => {
      const host = await render(projectDir, "", false);
      assertStringIncludes(host, "Count: <!-- -->0");
    });
  });
});
