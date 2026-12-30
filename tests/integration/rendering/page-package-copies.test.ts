import "../../_helpers/context.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { getHostEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { withStoredSite } from "../routing/stored-site.test-helpers.ts";

const FLAG = "VERYFRONT_SEPARATE_PAGE_PACKAGES";
const LIB = `import { getApps, getApp, initializeApp } from "firebase/app";
import debug from "debug";
export const app = getApps().length ? getApp() : initializeApp({ projectId: process.env.NAME });
export const shown = () => [app.options.projectId, debug(process.env.NAME).enabled].join(" ");`;
const PAGE = `import { useState } from "react";
import { shown } from "../../lib/app.ts";
export default function Page() { const [own] = useState(process.env.NAME); return <pre>{"value " + own + " " + shown()}</pre>; }`;

async function open(
  name: string,
  router: "pages" | "app",
  environment: "production" | "preview",
): Promise<string> {
  let shown = "";
  await withStoredSite({
    name,
    router,
    environment,
    files: {
      "package.json": JSON.stringify({
        name,
        type: "module",
        dependencies: { firebase: "11.0.2", debug: "4.4.1" },
      }),
      "lib/app.ts": LIB,
      ...(router === "app"
        ? {
          "app/layout.tsx":
            `export default function Root({ children }) { return <html lang="en"><body>{children}</body></html>; }`,
          "app/shop/page.tsx": PAGE,
        }
        : { "pages/shop/index.tsx": PAGE }),
    },
  }, async (request) => {
    const response = await runWithProjectEnv({ NAME: name, DEBUG: name }, () => request("/shop"));
    shown = /value [^<]*/.exec(await response.text())?.[0] ?? `status ${response.status}`;
  });
  return shown;
}

describe("page packages of several projects", () => {
  for (const router of ["pages", "app"] as const) {
    it(`gives each project its own packages in the ${router} router`, async () => {
      const before = getHostEnv(FLAG);
      setEnv(FLAG, "1");
      try {
        for (const environment of ["production", "preview"] as const) {
          for (const name of ["first", "second"]) {
            assertEquals(await open(name, router, environment), `value ${name} ${name} true`);
          }
        }
      } finally {
        setEnv(FLAG, before ?? "");
      }
    });
  }
});
