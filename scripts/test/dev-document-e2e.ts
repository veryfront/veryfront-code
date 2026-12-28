// Regression for veryfront/veryfront-issue-inbox#7064. The page-only boot
// used to replace every layout after a successful server render.
// Run from the repository root with deno task test:e2e:dev-document.
// Requires agent-browser and its headless browser.
import { runCommand } from "../../src/platform/compat/process/command.ts";
import {
  allocatePort,
  assertCondition,
  getDevServerEnvironment,
  runChecked,
  waitForRoute,
} from "./runtime-e2e-helpers.ts";

const page = `"use client";
import { useContext, useEffect, useState } from "react";
import { Label } from "../../label.ts";
export function getServerData() {
  return { props: { text: "from-server" } };
}
export default function Page({ text, params }) {
  const label = useContext(Label);
  const [count, setCount] = useState(0);
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return <button data-ready={ready} onClick={() => setCount(count + 1)}>
    {["initial", text, params?.id, label, count].join("/")}
  </button>;
}`;

async function checkLayout(documentLayout: boolean, asyncLayout = false) {
  const project = await Deno.makeTempDir();
  const port = allocatePort();
  const session = "vf-doc-" + crypto.randomUUID().slice(0, 8);
  const browser = async (...args: string[]) =>
    (await runChecked("agent-browser", ["--session", session, ...args], {
      timeoutMs: 45000,
    }))
      .stdout.trim();
  const app = asyncLayout ? "knowledge/app" : "app";
  const write = async (path: string, source: string) => {
    const file = project + "/" + path.replace(/^app\//, app + "/");
    await Deno.mkdir(file.slice(0, file.lastIndexOf("/")), { recursive: true });
    await Deno.writeTextFile(file, source);
  };
  const pageFile = "app/item/[id]/page.tsx";
  const contents = `<Label.Provider value="provided">
    <header>Header</header>{children}<footer>Footer</footer>
  </Label.Provider>`;
  await write(
    "veryfront.config.ts",
    `export default { router: "app", directories: { app: "${app}" } };`,
  );
  await write(
    "app/label.ts",
    'import {createContext} from "react"; export const Label = createContext("missing");',
  );
  const layout = documentLayout
    ? `<html lang="de"><body>${contents}</body></html>`
    : `<div>${contents}</div>`;
  const rootLayout = asyncLayout
    ? `
      export default async function Layout({ children }) {
        return <html><body><header>Header</header>{children}<footer>Footer</footer></body></html>;
      }`
    : `
    import { Label } from "./label.ts";
    export default function Layout({ children }) {
      return ${layout};
    }`;
  await write("app/layout.tsx", rootLayout);
  await write(
    "app/item/layout.tsx",
    "export default function Nested({ children }) { return <main>{children}</main>; }",
  );
  await write(pageFile, page);
  await write(
    "app/client/layout.tsx",
    asyncLayout
      ? `"use client";
      import { Label } from "../label.ts";
      export default function Client({ children }) {
        return <Label.Provider value="provided"><main>{children}</main></Label.Provider>;
      }`
      : '"use client"; export default function Client({ children }) { return <main>{children}</main>; }',
  );
  await write("app/client/page.tsx", page.replace("../../label", "../label"));
  await write("app/page.tsx", page.replace("../../label", "./label"));
  await write(
    "app/server/page.tsx",
    "export default function Server() { return <p>Server page</p>; }",
  );
  await write("app/docs/page.mdx", "# MDX page");

  const controller = new AbortController();
  const server = runCommand(Deno.execPath(), {
    args: [
      "run",
      "-A",
      "cli/main.ts",
      "dev",
      "--project",
      project,
      "--port",
      String(port),
    ],
    env: getDevServerEnvironment({ VERYFRONT_NO_UPDATE_CHECK: "1" }),
    signal: controller.signal,
    terminateProcessTreeOnExit: true,
    capture: true,
  });
  const origin = `http://127.0.0.1:${port}`;
  async function checkPage(
    path: string,
    version: string,
    data = "from-server",
  ) {
    await browser("wait", 'button[data-ready="true"]');
    await browser("click", "button");
    await browser(
      "wait",
      "--fn",
      'document.querySelector("button")?.textContent.endsWith("/1")',
    );
    const selector = path === "/" ? "button" : "main button";
    const result = await browser(
      "eval",
      `["header", "${selector}", "footer"].map(
      selector => document.querySelector(selector)?.textContent).join("|")`,
    );
    console.log({ documentLayout, asyncLayout, path, version, result });
    const label = asyncLayout && path !== "/client" ? "missing" : "provided";
    const id = path === "/item/42" ? "42" : "";
    assertCondition(
      result ===
        JSON.stringify(`Header|${version}/${data}/${id}/${label}/1|Footer`),
      "Expected both layouts, server data, route params, context and a working counter",
    );
  }
  try {
    await Promise.race([
      waitForRoute(origin + "/"),
      server.then((r) => {
        throw new Error("Dev server exited " + r.code);
      }),
    ]);
    for (
      const [path, text] of [["/server", "Server page"], [
        "/docs",
        "MDX page",
      ]] as const
    ) {
      await browser("open", origin + path);
      await browser("wait", "--text", text);
      assertCondition(
        await browser("get", "text", "header") === "Header",
        path + " lost its header",
      );
      assertCondition(
        await browser("get", "text", "footer") === "Footer",
        path + " lost its footer",
      );
    }
    for (const path of ["/", "/client", "/item/42"]) {
      await browser("open", origin + path);
      if (asyncLayout) {
        const paths = await browser(
          "eval",
          'JSON.parse(document.getElementById("veryfront-hydration-data").textContent).layouts.map(l => l.path)',
        );
        assertCondition(
          !paths.includes('"knowledge/app/layout.tsx"'),
          "Async root sent to browser: " + paths,
        );
      }
      await checkPage(path, "initial");
    }
    await write(
      pageFile,
      page.replace('"initial"', '"edited"'),
    );
    await browser("wait", "--text", "edited");
    await checkPage("/item/42", "edited");
    if (documentLayout) {
      await write(
        pageFile,
        page.replace('"initial"', '"edited"').replace(
          '"from-server"',
          '"fresh-data"',
        ),
      );
      await browser("wait", "--text", "fresh-data");
      await checkPage("/item/42", "edited", "fresh-data");
    }
    // A server-owned layout is absent from the client module tree. Its edit
    // must fetch a new document rather than re-render the old server payload.
    await write(
      "app/layout.tsx",
      rootLayout.replaceAll("Header", "Updated header"),
    );
    await browser("wait", "--text", "Updated header");
    assertCondition(
      await browser("get", "text", "header") === "Updated header",
      "Layout edit left stale server markup",
    );
    await browser("wait", 'button[data-ready="true"]');
    await browser("click", "button");
    await browser(
      "wait",
      "--fn",
      'document.querySelector("button")?.textContent.endsWith("/1")',
    );
  } finally {
    controller.abort();
    await server;
    await browser("close").catch(() => {});
    await Deno.remove(project, { recursive: true });
  }
}

await checkLayout(true, true);
await checkLayout(false);
await checkLayout(true);
