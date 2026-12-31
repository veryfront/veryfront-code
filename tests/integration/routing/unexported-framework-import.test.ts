import "../../_helpers/context.ts";
import { setApplicationErrorReporter } from "#veryfront/observability/application-errors.ts";
import type { ApplicationErrorContext } from "#veryfront/observability/application-error-contract.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  __registerLogRecordEmitter,
  __resetLogRecordEmitterForTests,
} from "#veryfront/utils/logger/logger.ts";
import { withStoredSite } from "./stored-site.test-helpers.ts";

const IMPORT = `import { Head } from "veryfront/react";`;
const COMPONENT = `${IMPORT} export default function Shown() { return <p>{typeof Head}</p>; }`;
const PLAIN = "export default function Page() { return <p>fine</p>; }";
const NAMED = 'Cannot import "veryfront/react"';

/** The files of a site. A name without a folder is in the router's own. */
const SITES: Record<string, Record<string, string>> = {
  "a page": { "page.tsx": COMPONENT },
  "a client page": { "page.tsx": `"use client"; ${COMPONENT}` },
  "a component of a page": {
    "page.tsx":
      `import Shown from "../components/Shown.tsx"; export default function Page() { return <Shown />; }`,
    "components/Shown.tsx": COMPONENT,
  },
  "a page that uses it for its data": {
    "page.tsx": `${IMPORT}
      export function getServerData() { return { props: { kind: typeof Head } }; }
      export default function Page({ kind }) { return <p>{kind}</p>; }`,
  },
  "a layout": {
    "page.tsx": PLAIN,
    "layout.tsx":
      `${IMPORT} export default function Layout({ children }) { return <main title={typeof Head}>{children}</main>; }`,
  },
  "an MDX page": { "page.mdx": `${IMPORT}\n\n# Hello {typeof Head}\n` },
  "an MDX file of an MDX page": {
    "page.mdx": `import Note from "../content/note.mdx"\n\n<Note />\n`,
    "content/note.mdx": `${IMPORT}\n\n# Hello {typeof Head}\n`,
  },
};

function siteFiles(router: "app" | "pages", site: Record<string, string>) {
  const files: Record<string, string> = {};
  for (const [name, source] of Object.entries(site)) {
    const page = router === "pages" ? name.replace(/^page\./, "index.") : name;
    files[name.includes("/") ? name : `${router}/${page}`] = source;
  }
  return files;
}

interface Answer {
  status: number;
  html: string;
  captured: { message: string; context: ApplicationErrorContext }[];
  logged: string[];
}

async function open(
  router: "app" | "pages",
  isolated: boolean,
  site: Record<string, string>,
): Promise<Answer> {
  const captured: Answer["captured"] = [];
  const logged: string[] = [];
  setApplicationErrorReporter({
    capture: (error, context) => {
      captured.push({ message: String(error), context });
      return undefined;
    },
    flush: () => Promise.resolve(true),
  });
  __registerLogRecordEmitter((entry) => logged.push(JSON.stringify(entry)));
  let answer: Answer | undefined;
  try {
    await withStoredSite({
      name: `unexported-${crypto.randomUUID().slice(0, 8)}`,
      router,
      environment: "production",
      isolated,
      files: siteFiles(router, site),
    }, async (request) => {
      const response = await request("/");
      answer = { status: response.status, html: await response.text(), captured, logged };
    });
  } finally {
    __resetLogRecordEmitterForTests();
    setApplicationErrorReporter(undefined);
  }
  assert(answer);
  return answer;
}

describe("a stored site that imports veryfront/react", () => {
  for (const isolated of [false, true]) {
    for (const router of ["pages", "app"] as const) {
      const where = `${router} router, ${isolated ? "project worker" : "host"}`;
      for (const [name, site] of Object.entries(SITES)) {
        it(`reports the import in ${name} as the project's error (${where})`, async () => {
          const { status, captured, logged } = await open(router, isolated, site);
          assertEquals(status, 500);
          assert(logged.some((entry) => entry.includes(JSON.stringify(NAMED).slice(1, -1))));
          // A worker build does not report a project's own mistake at all.
          assertEquals(captured.length, isolated ? 0 : 1);
          for (const { message, context } of captured) {
            assertStringIncludes(message, NAMED);
            assertEquals(context.errorClass, "tenant-build");
            assertEquals(context.level, "warning");
          }
        });
      }

      it(`still renders an MDX page that imports veryfront/react/head (${where})`, async () => {
        const { status, html } = await open(router, isolated, {
          "page.mdx": `import { Head } from "veryfront/react/head"\n\n# Hello {typeof Head}\n`,
        });
        assertEquals(status, 200);
        assertStringIncludes(html, "function");
      });
    }
  }

  it("still renders a page that only imports it when a visitor acts", async () => {
    const { status } = await open("pages", false, {
      "page.tsx":
        `export default function Page() { return <p onClick={() => import("veryfront/react")}>fine</p>; }`,
    });
    assertEquals(status, 200);
  });
});
