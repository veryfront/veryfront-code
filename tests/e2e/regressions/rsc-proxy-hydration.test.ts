import { registerTailwindExtension } from "../../../src/html/styles-builder/__tests__/css-processor-setup.ts";
import { assertEquals } from "#veryfront/testing/assert";
import { afterAll, describe, it } from "#veryfront/testing/bdd";
import "../../_helpers/log-guard.ts";
import { join } from "#veryfront/compat/path";
import { mkdir, remove, writeTextFile } from "#veryfront/compat/fs.ts";
import { withTestContext } from "../../_helpers/context.ts";
import {
  captureBrowserDiagnostics,
  getBrowserDiagnosticMessages,
  launchChromium,
} from "../../_helpers/playwright.ts";
import { cleanupBundler } from "../../../src/rendering/cleanup.ts";
import { startProductionServer } from "../../../src/server/production-server.ts";
import { bootstrapProd } from "../../../src/server/bootstrap.ts";
import { runtime } from "#veryfront/platform/adapters/detect.ts";
import { validateVeryfrontConfig } from "#veryfront/config/schemas/index.ts";
import { DEPENDENCY_PINNING_ENV_FLAG } from "#veryfront/release-assets/constants.ts";
import { withEnv } from "#veryfront/testing";

const ROOT_LAYOUT_SOURCE =
  `export default function RootLayout({ children }: { children: React.ReactNode }) {
            return <html><body><header id="root-header">Header</header>{children}<footer id="root-footer">Footer</footer></body></html>;
          }`;

const FRAGMENT_LAYOUT_SOURCE =
  `export default function RootLayout({ children }: { children: React.ReactNode }) {
            return <main>{children}</main>;
          }`;

const LOCAL_RSC_CONFIG_SOURCE = `export default { experimental: { rsc: true } };`;
const LOCAL_SSR_CONFIG_SOURCE = `export default { experimental: { rsc: false } };`;

const PROXY_MODE_CONFIG_SOURCE = `export default {
            experimental: { rsc: true },
            fs: {
              type: "veryfront-api",
              veryfront: {
                proxyMode: true,
                apiBaseUrl: "https://api.veryfront.com"
              }
            }
          };`;

const TRUST_FORWARDED_HEADERS_ENV = "VERYFRONT_TRUST_FORWARDED_HEADERS";

interface TestProjectContext {
  projectDir: string;
  projectId: string;
  allocatePort: () => Promise<number>;
}

async function waitForReady(port: number, timeoutMs = 5000): Promise<void> {
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/readyz`);
      try {
        if (response.status === 200) return;
      } finally {
        await response.body?.cancel();
      }
    } catch {
      // server is still starting
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error("Server reported not-ready via /readyz");
}

async function writeClientApp(
  projectDir: string,
  configSource: string,
  pageSource: string,
): Promise<void> {
  await writeTextFile(join(projectDir, "veryfront.config.js"), configSource);

  await remove(join(projectDir, "app"), { recursive: true });
  await remove(join(projectDir, "pages"), { recursive: true });

  await mkdir(join(projectDir, "app"), { recursive: true });
  await writeTextFile(join(projectDir, "app", "layout.tsx"), ROOT_LAYOUT_SOURCE);
  await writeTextFile(join(projectDir, "app", "page.tsx"), pageSource);
}

async function writeClientCounterApp(
  projectDir: string,
  configSource: string,
): Promise<void> {
  await writeTextFile(
    join(projectDir, "app-data.ts"),
    `export const loadMessage = () => "server library";`,
  );
  await writeClientApp(
    projectDir,
    configSource,
    `"use client";
import { useEffect, useState } from "react";
import { loadMessage } from "../app-data.ts";

const prefix = "server constant";

export function getServerData() {
  return { props: { message: prefix + "server function" + loadMessage() } };
}

export default function Page({ message }: { message: string }) {
  const [count, setCount] = useState(0);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    setHydrated(true);
  }, []);

  return <>
    <output id="server-message">{message}</output>
    <button
      id="counter"
      data-hydrated={hydrated ? "yes" : "no"}
      onClick={() => setCount((value) => value + 1)}
    >
      Count: {count}
    </button>
  </>;
}
`,
  );
}

async function writeServerCounterApp(
  projectDir: string,
  asyncPage: boolean,
): Promise<void> {
  await writeClientApp(
    projectDir,
    LOCAL_RSC_CONFIG_SOURCE,
    `import React, { createElement as h } from "react";
import { Counter, InlineCounter, Row } from "../components/barrel.ts";
import ClientFrame from "../components/ClientFrame.tsx";
${asyncPage ? 'import { loadMessage } from "../lib/db.ts";' : ""}
export function getServerData() {
  return { props: { greeting: "From server data" } };
}
export default ${asyncPage ? "async " : ""}function Page() {
  const message = ${asyncPage ? "await loadMessage()" : '"Server ready"'};
  return <main><p id="server-message">{message}</p>{h(Counter, { initialCount: 3 })}<ClientFrame><Counter initialCount={7} id="nested-counter" /></ClientFrame><p id="inline-parent">Before <InlineCounter initialCount={11} id="inline-counter"/> after</p><table><tbody><Row key="one" id="row-one"/><Row key="two" id="row-two"/><tr key="static" id="static-row"><td>Static row</td></tr></tbody></table></main>;
}`,
  );
  // These unrelated client routes collide in the legacy basename manifest.
  for (const route of ["a", "b"]) {
    await mkdir(join(projectDir, "app", route), { recursive: true });
    await writeTextFile(
      join(projectDir, "app", route, "page.tsx"),
      `"use client"; export default function Page() { return <p>${route}</p>; }`,
    );
  }
  await mkdir(join(projectDir, "components"), { recursive: true });
  await mkdir(join(projectDir, "lib"), { recursive: true });
  await writeTextFile(
    join(projectDir, "lib", "db.ts"),
    `export async function loadMessage() { return "Server ready"; }`,
  );
  await writeTextFile(
    join(projectDir, "components", "Counter.tsx"),
    `import { useEffect, useState } from "react";
import { usePageContext } from "veryfront/context";
type CounterProps = { initialCount: number; id?: string };
function Counter({ initialCount, id = "counter" }: CounterProps) {
  const { data, frontmatter } = usePageContext();
  const [count, setCount] = useState(initialCount);
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  return <button id={id} data-hydrated={hydrated ? "yes" : "no"} data-page={data.greeting ?? frontmatter.title} onClick={() => setCount(value => value + 1)}>Count: {count}</button>;
}
export { Counter, CounterProps };`,
  );
  await writeTextFile(
    join(projectDir, "components", "Row.tsx"),
    `import { useState } from "react";
export function Row({ id }) {
  const [count, setCount] = useState(0);
  return <tr id={id}><td><button onClick={() => setCount(count + 1)}>Row: {count}</button></td></tr>;
}`,
  );
  await writeTextFile(
    join(projectDir, "components", "barrel.ts"),
    `"use client";
import { Counter as InlineCounter } from "./Counter.tsx";
export { InlineCounter };
export { Counter } from "./Counter.tsx";
export * from "./Row.tsx";`,
  );
  await writeTextFile(
    join(projectDir, "components", "ClientFrame.tsx"),
    `"use client";
import React from "react";
import { Counter } from "./barrel.ts";
export default ({ children }) => <section>{React.Children.toArray(children).filter(child => React.isValidElement(child) && child.type === Counter)}</section>;`,
  );
}

async function assertServerCounterHydration(
  page: import("npm:playwright").Page,
): Promise<void> {
  assertEquals(await page.textContent("#server-message"), "Server ready");
  await page.waitForSelector('#counter[data-hydrated="yes"]', {
    timeout: 15_000,
  });
  assertEquals(await page.textContent("#counter"), "Count: 3");
  assertEquals(await page.getAttribute("#counter", "data-page"), "From server data");
  await page.click("#counter");
  await page.waitForFunction(() => document.querySelector("#counter")?.textContent === "Count: 4");
  await page.waitForSelector('#nested-counter[data-hydrated="yes"]', { timeout: 15_000 });
  assertEquals(await page.textContent("#nested-counter"), "Count: 7");
  await page.click("#nested-counter");
  await page.waitForFunction(() =>
    document.querySelector("#nested-counter")?.textContent === "Count: 8"
  );
  await page.waitForSelector('#inline-counter[data-hydrated="yes"]', { timeout: 15_000 });
  await page.click("#inline-counter");
  await page.waitForFunction(() =>
    document.querySelector("#inline-counter")?.textContent === "Count: 12"
  );
  assertEquals(await page.locator("#inline-parent #inline-counter").count(), 1);
  await page.waitForFunction(() => document.querySelector("tbody")?.dataset.hydrated === "true");
  await page.click("#row-one button");
  await page.waitForFunction(() =>
    document.querySelector("#row-one button")?.textContent === "Row: 1"
  );
  assertEquals(await page.locator("tbody > #row-one").count(), 1);
  assertEquals(await page.textContent("#row-two"), "Row: 0");
  assertEquals(await page.textContent("#static-row"), "Static row");
  assertEquals(await page.textContent("#server-message"), "Server ready");
}

async function writeSsrCounterApp(projectDir: string): Promise<void> {
  await writeTextFile(
    join(projectDir, "veryfront.config.js"),
    LOCAL_SSR_CONFIG_SOURCE,
  );

  await remove(join(projectDir, "app"), { recursive: true });
  await remove(join(projectDir, "pages"), { recursive: true });

  await mkdir(join(projectDir, "pages"), { recursive: true });
  await writeTextFile(
    join(projectDir, "pages", "index.tsx"),
    `import { useEffect, useState } from "react";

interface PageProps {
  serverMessage: string;
}

export function getServerData() {
  return { props: { serverMessage: "SSR ready" } };
}

export default function Page({ serverMessage }: PageProps) {
  const [count, setCount] = useState(0);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    setHydrated(true);
  }, []);

  return (
    <main>
      <p id="server-message">{serverMessage}</p>
      <button
        id="counter"
        data-hydrated={hydrated ? "yes" : "no"}
        onClick={() => setCount((value) => value + 1)}
      >
        Count: {count}
      </button>
    </main>
  );
}
`,
  );
}

async function writeServerFragmentApp(
  projectDir: string,
  configSource: string,
): Promise<void> {
  await writeClientApp(
    projectDir,
    configSource,
    `export default function Page() {
  return <h1 id="server-page">Server page</h1>;
}
`,
  );
  await writeTextFile(join(projectDir, "app", "layout.tsx"), FRAGMENT_LAYOUT_SOURCE);
}

async function writePreviewChatApp(
  projectDir: string,
  configSource: string,
): Promise<void> {
  await writeClientApp(
    projectDir,
    configSource,
    `"use client";
import type { ChatMessage } from "veryfront/agent/react";
import { Chat } from "veryfront/chat";
import { MarkdownRendererProvider } from "veryfront/markdown";

const initialMessages: ChatMessage[] = [
  {
    id: "assistant-1",
    role: "assistant",
    metadata: {
      model: "anthropic/claude-sonnet-4-20250514",
    },
    parts: [
      {
        type: "text",
        text: "Styled preview assistant response",
      },
    ],
  },
];

export default function Page() {
  return (
    <main id="preview-chat-page">
      <MarkdownRendererProvider renderer={({ source }) => <p>{source}</p>}>
        <Chat initialMessages={initialMessages} />
      </MarkdownRendererProvider>
    </main>
  );
}
`,
  );
}

function getHostedHeaders(
  environment: "preview" | "production",
): Record<string, string> {
  return {
    "x-environment": environment,
    "x-project-slug": environment === "preview"
      ? "browser-preview-project"
      : "browser-proxy-project",
    "x-release-id": environment === "preview" ? "rel-browser-preview-test" : "rel-browser-test",
    "x-token": "test-token",
  };
}

async function withHostedBrowserPage(
  browser: import("npm:playwright").Browser,
  context: TestProjectContext,
  topology: "dedicated" | "shared",
  headers: Record<string, string>,
  run: (
    page: import("npm:playwright").Page,
    diagnostics: import("../../_helpers/playwright.ts").BrowserDiagnostics,
    response: import("npm:playwright").Response,
  ) => Promise<void>,
): Promise<void> {
  const environment = headers["x-environment"];
  let dedicatedEnvironment: "preview" | "production" | undefined;
  if (topology === "dedicated") {
    if (environment !== "preview" && environment !== "production") {
      throw new TypeError("Dedicated test runtimes require an explicit environment");
    }
    dedicatedEnvironment = environment;
  }

  const port = await context.allocatePort();
  const controller = new AbortController();
  const previousProxyTrust = Deno.env.get(TRUST_FORWARDED_HEADERS_ENV);
  Deno.env.set(TRUST_FORWARDED_HEADERS_ENV, "1");

  let server: Awaited<ReturnType<typeof startProductionServer>> | undefined;
  let disposeBootstrap: (() => void | Promise<void>) | undefined;

  try {
    await writeTextFile(
      join(context.projectDir, "veryfront.config.js"),
      LOCAL_RSC_CONFIG_SOURCE,
    );
    const adapter = await runtime.get();
    const bootstrap = await bootstrapProd(context.projectDir, adapter);
    disposeBootstrap = bootstrap.dispose;
    if (topology === "shared") {
      bootstrap.config = validateVeryfrontConfig({
        experimental: { rsc: true },
        fs: {
          type: "veryfront-api",
          veryfront: {
            proxyMode: true,
            apiBaseUrl: "https://api.veryfront.com",
          },
        },
      });
      await writeTextFile(
        join(context.projectDir, "veryfront.config.js"),
        PROXY_MODE_CONFIG_SOURCE,
      );
    }

    server = await startProductionServer({
      projectDir: context.projectDir,
      port,
      bindAddress: "127.0.0.1",
      signal: controller.signal,
      defaultProjectSlug: context.projectId,
      defaultProjectId: context.projectId,
      defaultEnvironment: dedicatedEnvironment,
      bootstrapResult: bootstrap,
    });
    await server.ready;
    await registerTailwindExtension();
    await waitForReady(port);

    // A dedicated runtime gets its environment and project identity from
    // host-owned startup options. Forwarded project headers belong only to the
    // shared topology explicitly trusted by the host-level proxy setting.
    const extraHTTPHeaders = topology === "shared" ? headers : undefined;
    const browserContext = await browser.newContext({ extraHTTPHeaders });
    await browserContext.addInitScript(() => {
      const testWindow = window as
        & typeof window
        & Record<string, unknown>
        & { __veryfrontTestHydrationState?: "complete" | "failed" };
      const observeSignal = (property: string, state: "complete" | "failed") => {
        let callback: ((...args: unknown[]) => unknown) | undefined;
        Object.defineProperty(testWindow, property, {
          configurable: true,
          get: () => callback,
          set: (value: unknown) => {
            if (typeof value !== "function") {
              callback = undefined;
              return;
            }
            const signal = value as (...args: unknown[]) => unknown;
            callback = function (this: unknown, ...args: unknown[]) {
              testWindow.__veryfrontTestHydrationState = state;
              return signal.apply(this, args);
            };
          },
        });
      };

      observeSignal("__veryfrontHydrationComplete", "complete");
      observeSignal("__veryfrontHydrationFailed", "failed");
    });
    await installEsmShCorsShim(browserContext);

    try {
      const page = await browserContext.newPage();
      const diagnostics = captureBrowserDiagnostics(page);
      const response = await page.goto(`http://127.0.0.1:${port}/`);
      if (!response) throw new Error("Browser navigation did not produce an HTTP response");
      await run(page, diagnostics, response);
    } finally {
      await browserContext.unrouteAll({ behavior: "ignoreErrors" });
      await browserContext.close();
    }
  } finally {
    controller.abort();
    await server?.stop();
    await disposeBootstrap?.();
    if (previousProxyTrust === undefined) {
      Deno.env.delete(TRUST_FORWARDED_HEADERS_ENV);
    } else {
      Deno.env.set(TRUST_FORWARDED_HEADERS_ENV, previousProxyTrust);
    }
  }
}

async function assertSharedRuntimeExecutionUnavailable(
  response: import("npm:playwright").Response,
): Promise<void> {
  assertEquals(response.status(), 503);
  assertEquals(response.headers()["cache-control"], "no-store");

  const problem = await response.json() as {
    type?: string;
    status?: number;
    detail?: string;
  };
  assertEquals(
    problem.type,
    "https://veryfront.com/docs/code/guides/errors#project-execution-unavailable",
  );
  assertEquals(problem.status, 503);
  assertEquals(problem.detail?.startsWith("Shared runtimes"), true);
}

async function installEsmShCorsShim(
  browserContext: import("npm:playwright").BrowserContext,
): Promise<void> {
  await browserContext.route("https://esm.sh/**", async (route) => {
    const request = route.request();
    const corsHeaders = {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, HEAD, OPTIONS",
      "access-control-allow-headers": request.headers()["access-control-request-headers"] ?? "*",
    };

    try {
      if (request.method().toUpperCase() === "OPTIONS") {
        await route.fulfill({
          status: 204,
          headers: corsHeaders,
          body: "",
        });
        return;
      }

      const response = await route.fetch();
      await route.fulfill({
        response,
        headers: {
          ...response.headers(),
          ...corsHeaders,
        },
      });
    } catch (error) {
      if (isClosedRouteError(error)) {
        return;
      }
      throw error;
    }
  });
}

function isClosedRouteError(error: unknown): boolean {
  return error instanceof Error &&
    (error.message.includes("Target page, context or browser has been closed") ||
      error.message.includes("Route is already handled"));
}

async function assertCounterHydration(
  page: import("npm:playwright").Page,
  diagnostics: import("../../_helpers/playwright.ts").BrowserDiagnostics,
  options: { expectedStrategy: string; expectedModulePath: string },
): Promise<void> {
  try {
    await page.waitForSelector('#counter[data-hydrated="yes"]', {
      timeout: 60_000,
    });
  } catch (error) {
    const state = await page.evaluate(() => {
      const counter = document.querySelector("#counter");
      const hydrationData = document.querySelector("#veryfront-hydration-data");
      return {
        url: location.href,
        counterHtml: counter?.outerHTML ?? null,
        hydrationDataText: hydrationData?.textContent ?? null,
        scripts: [...document.scripts].map((script) => script.src).filter(Boolean),
        resources: performance.getEntriesByType("resource").map((entry) => entry.name),
      };
    });
    throw new Error(
      [
        "Counter did not hydrate before the timeout.",
        `Expected module path: ${options.expectedModulePath}`,
        `Page state: ${JSON.stringify(state, null, 2)}`,
        `Browser diagnostics: ${
          JSON.stringify(getBrowserDiagnosticMessages(diagnostics), null, 2)
        }`,
        `Original error: ${error instanceof Error ? error.message : String(error)}`,
      ].join("\n"),
    );
  }

  const initialText = await page.textContent("#counter");
  assertEquals(initialText?.trim(), "Count: 0");

  const hydrationData = JSON.parse(
    (await page.textContent("#veryfront-hydration-data")) ?? "{}",
  ) as { clientModuleStrategy?: string; pagePath?: string };
  assertEquals(hydrationData.clientModuleStrategy, options.expectedStrategy);
  assertEquals(hydrationData.pagePath, "app/page.tsx");

  await page.click("#counter");
  await page.waitForFunction(
    () => document.querySelector("#counter")?.textContent?.trim() === "Count: 1",
  );

  const hydratedText = await page.textContent("#counter");
  assertEquals(hydratedText?.trim(), "Count: 1");

  const resources = await page.evaluate(() =>
    performance.getEntriesByType("resource").map((entry) => entry.name)
  );
  const modules = resources.filter((name) => name.includes(options.expectedModulePath));
  assertEquals(modules.length > 0, true);
  for (const module of modules) {
    const code = await page.evaluate(async (url) => await (await fetch(url)).text(), module);
    assertEquals(/server (?:constant|function|library)/.exec(code)?.[0], undefined, module);
  }
}

async function assertPreviewChatStyling(
  page: import("npm:playwright").Page,
): Promise<void> {
  await page.waitForSelector("#preview-chat-page [data-vf-chat]");
  await page.locator('link#vf-project-css[href*="/_vf_styles/styles.css"]').waitFor({
    state: "attached",
  });
  await page.waitForSelector('svg path[d^="M17.3041"]');
  await page.waitForFunction(() => {
    const stylesheet = document.querySelector("link#vf-project-css") as HTMLLinkElement | null;
    const avatarPath = document.querySelector('svg path[d^="M17.3041"]');
    const avatarSvg = avatarPath?.closest("svg");
    const avatarBox = avatarSvg?.getBoundingClientRect();

    return Boolean(
      stylesheet?.sheet &&
        avatarBox &&
        avatarBox.width > 0 &&
        avatarBox.width <= 24 &&
        avatarBox.height > 0 &&
        avatarBox.height <= 24,
    );
  });

  const previewState = await page.evaluate(() => {
    const stylesheet = document.querySelector("link#vf-project-css") as HTMLLinkElement | null;
    const avatarPath = document.querySelector('svg path[d^="M17.3041"]');
    const avatarSvg = avatarPath?.closest("svg");
    const avatarBox = avatarSvg?.getBoundingClientRect();

    return {
      stylesheetHref: stylesheet?.getAttribute("href") ?? "",
      avatarWidth: avatarBox?.width ?? 0,
      avatarHeight: avatarBox?.height ?? 0,
    };
  });

  assertEquals(
    previewState.stylesheetHref.includes("/_vf_styles/styles.css"),
    true,
  );
  assertEquals(previewState.avatarWidth > 0 && previewState.avatarWidth <= 24, true);
  assertEquals(previewState.avatarHeight > 0 && previewState.avatarHeight <= 24, true);
}

describe(
  "RSC and SSR Browser Rendering",
  { sanitizeOps: false, sanitizeResources: false },
  () => {
    afterAll(async () => {
      await cleanupBundler();
    });

    it("hydrates a local-production client page and becomes interactive", async () => {
      const browser = await launchChromium();
      if (!browser) return;

      try {
        await withTestContext("rsc-local-browser-hydration", async (context) => {
          await writeClientCounterApp(
            context.projectDir,
            LOCAL_RSC_CONFIG_SOURCE,
          );

          // Explicitly register the test project as local so the `fs`
          // client-module strategy and the `/_veryfront/fs/` module loader
          // are unlocked. Post-VULN-SRV-1/2 these strictly gate on
          // `isLocalProject`, and the test context writes its sources
          // outside of the `standardProjectDirs` (`data/projects/`,
          // `projects/`) discovery roots.
          const port = await context.allocatePort();
          const controller = new AbortController();
          const server = await startProductionServer({
            projectDir: context.projectDir,
            port,
            bindAddress: "127.0.0.1",
            signal: controller.signal,
            defaultProjectSlug: context.projectId,
            defaultProjectId: context.projectId,
            localProjects: { [context.projectId]: context.projectDir },
          });
          context.trackResource(server);
          await server.ready;
          await registerTailwindExtension();
          await waitForReady(port);

          const browserContext = await browser.newContext();
          const page = await browserContext.newPage();
          const diagnostics = captureBrowserDiagnostics(page);

          try {
            const response = await page.goto(`http://127.0.0.1:${port}/`);
            assertEquals(response?.status(), 200);

            await assertCounterHydration(page, diagnostics, {
              expectedStrategy: "fs",
              expectedModulePath: "/_vf_modules/app/page.tsx.js",
            });

            assertEquals(await page.textContent("#root-header"), "Header");
            assertEquals(await page.textContent("#root-footer"), "Footer");
            assertEquals(
              await page.textContent("#server-message"),
              "server constantserver functionserver library",
            );

            assertEquals(getBrowserDiagnosticMessages(diagnostics), []);
          } finally {
            await browserContext.close();
          }
        });
      } finally {
        await browser.close();
      }
    });

    for (const asyncPage of [false, true]) {
      for (const environment of ["local", "preview"] as const) {
        it(`hydrates a client boundary inside a ${asyncPage ? "async" : "sync"} server page (${environment})`, async () => {
          const browser = await launchChromium();
          if (!browser) {
            throw new Error(
              "Chromium is required for server boundary regression coverage",
            );
          }
          try {
            await withTestContext("rsc-server-boundary", async (context) => {
              await writeServerCounterApp(context.projectDir, asyncPage);
              if (environment === "preview") {
                await withHostedBrowserPage(
                  browser,
                  context,
                  "dedicated",
                  getHostedHeaders("preview"),
                  async (page, diagnostics, response) => {
                    assertEquals(response.status(), 200);
                    await assertServerCounterHydration(page);
                    assertEquals(getBrowserDiagnosticMessages(diagnostics), []);
                  },
                );
                return;
              }
              const port = await context.allocatePort();
              const server = await startProductionServer({
                projectDir: context.projectDir,
                port,
                bindAddress: "127.0.0.1",
                defaultProjectSlug: context.projectId,
                defaultProjectId: context.projectId,
                localProjects: { [context.projectId]: context.projectDir },
              });
              context.trackResource(server);
              await server.ready;
              await registerTailwindExtension();
              await waitForReady(port);
              const browserContext = await browser.newContext();
              try {
                const page = await browserContext.newPage();
                const diagnostics = captureBrowserDiagnostics(page);
                const response = await page.goto(`http://127.0.0.1:${port}/`);
                assertEquals(response?.status(), 200);
                await assertServerCounterHydration(page);
                assertEquals(getBrowserDiagnosticMessages(diagnostics), []);
              } finally {
                await browserContext.close();
              }
            });
          } finally {
            await browser.close();
          }
        });
      }
    }

    it("hydrates a client error fallback without importing the failed server page", async () => {
      const browser = await launchChromium();
      if (!browser) throw new Error("Chromium is required for error boundary coverage");
      try {
        await withTestContext("rsc-client-error", async (context) => {
          await writeClientApp(
            context.projectDir,
            LOCAL_RSC_CONFIG_SOURCE,
            `export default function Page() { throw new Error("server render failed"); }`,
          );
          await writeTextFile(
            join(context.projectDir, "app", "error.tsx"),
            `"use client";
import { useState } from "react";
export default function Fallback({ error, reset }) {
  const [count, setCount] = useState(0);
  return <button id="fallback" onClick={() => setCount(count + 1)}>{error.name}:{typeof reset}:{count}</button>;
}`,
          );
          const port = await context.allocatePort();
          const server = await startProductionServer({
            projectDir: context.projectDir,
            port,
            bindAddress: "127.0.0.1",
            defaultProjectSlug: context.projectId,
            defaultProjectId: context.projectId,
            localProjects: { [context.projectId]: context.projectDir },
          });
          context.trackResource(server);
          await server.ready;
          await registerTailwindExtension();
          await waitForReady(port);
          const page = await browser.newPage();
          const requests: string[] = [];
          page.on("request", (request) => requests.push(request.url()));
          const response = await page.goto(`http://127.0.0.1:${port}/`);
          assertEquals(response?.status(), 500);
          assertEquals(await page.textContent("#fallback"), "Error:function:0");
          await page.waitForSelector('[data-hydrated="true"] #fallback', { timeout: 15_000 });
          await page.click("#fallback");
          await page.waitForFunction(() =>
            document.querySelector("#fallback")?.textContent === "Error:function:1"
          );
          assertEquals(requests.some((url) => url.includes("/_vf_modules/app/page.tsx.js")), false);
        });
      } finally {
        await browser.close();
      }
    });

    it("preserves local whole-page hydration beneath a client layout", async () => {
      const browser = await launchChromium();
      if (!browser) throw new Error("Chromium is required for client layout coverage");
      try {
        await withTestContext("rsc-client-layout", async (context) => {
          await writeClientApp(
            context.projectDir,
            LOCAL_RSC_CONFIG_SOURCE,
            `import { Consumer } from "./layout.tsx";
export default function Page() { return <Consumer />; }`,
          );
          await writeTextFile(
            join(context.projectDir, "app", "layout.tsx"),
            `"use client";
import { createContext, useContext, useEffect, useState } from "react";
const CountContext = createContext(-1);
export function Consumer() { return <p id="context-count">Count: {useContext(CountContext)}</p>; }
export default function Layout({ children }) {
  const [count, setCount] = useState(0);
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  return <main><CountContext.Provider value={count}><button id="increment" data-hydrated={hydrated ? "yes" : "no"} onClick={() => setCount(count + 1)}>Increment</button>{children}</CountContext.Provider></main>;
}`,
          );
          const port = await context.allocatePort();
          const server = await startProductionServer({
            projectDir: context.projectDir,
            port,
            bindAddress: "127.0.0.1",
            defaultProjectSlug: context.projectId,
            defaultProjectId: context.projectId,
            localProjects: { [context.projectId]: context.projectDir },
          });
          context.trackResource(server);
          await server.ready;
          await registerTailwindExtension();
          await waitForReady(port);
          const browserContext = await browser.newContext();
          try {
            const page = await browserContext.newPage();
            const diagnostics = captureBrowserDiagnostics(page);
            const response = await page.goto(`http://127.0.0.1:${port}/`);
            assertEquals(response?.status(), 200);
            assertEquals(await page.textContent("#context-count"), "Count: 0");
            await page.waitForSelector('#increment[data-hydrated="yes"]', { timeout: 15_000 });
            await page.click("#increment");
            await page.waitForFunction(() =>
              document.querySelector("#context-count")?.textContent === "Count: 1"
            );
            assertEquals(getBrowserDiagnosticMessages(diagnostics), []);
          } finally {
            await browserContext.close();
          }
        });
      } finally {
        await browser.close();
      }
    });

    it("hydrates a client boundary on an MDX server page in Preview", async () => {
      const browser = await launchChromium();
      if (!browser) throw new Error("Chromium is required for MDX boundary coverage");
      try {
        await withTestContext("rsc-mdx-client-boundary", async (context) => {
          await writeServerCounterApp(context.projectDir, false);
          await remove(join(context.projectDir, "app", "page.tsx"));
          await writeTextFile(
            join(context.projectDir, "app", "page.mdx"),
            `---
title: Server guide
---
import { Counter } from "../components/barrel.ts";

# Server MDX

<Counter initialCount={3}/>
`,
          );
          await withHostedBrowserPage(
            browser,
            context,
            "dedicated",
            getHostedHeaders("preview"),
            async (page, diagnostics, response) => {
              assertEquals(response.status(), 200);
              await page.waitForSelector('#counter[data-hydrated="yes"]', { timeout: 15_000 });
              assertEquals(await page.textContent("#counter"), "Count: 3");
              assertEquals(await page.getAttribute("#counter", "data-page"), "Server guide");
              await page.click("#counter");
              await page.waitForFunction(() =>
                document.querySelector("#counter")?.textContent === "Count: 4"
              );
              assertEquals(await page.textContent("h1"), "Server MDX");
              assertEquals(getBrowserDiagnosticMessages(diagnostics), []);
            },
          );
        });
      } finally {
        await browser.close();
      }
    });

    it("server-renders and hydrates an SSR client page without browser errors", async () => {
      const browser = await launchChromium();
      if (!browser) return;

      try {
        await withTestContext("ssr-local-browser-rendering", async (context) => {
          await writeSsrCounterApp(context.projectDir);

          const port = await context.allocatePort();
          const controller = new AbortController();
          const server = await startProductionServer({
            projectDir: context.projectDir,
            port,
            bindAddress: "127.0.0.1",
            signal: controller.signal,
            defaultProjectSlug: context.projectId,
            defaultProjectId: context.projectId,
            localProjects: { [context.projectId]: context.projectDir },
          });
          context.trackResource(server);
          await server.ready;
          await registerTailwindExtension();
          await waitForReady(port);

          const url = `http://127.0.0.1:${port}/`;
          const serverResponse = await fetch(url);
          assertEquals(serverResponse.status, 200);
          const serverHtml = await serverResponse.text();
          assertEquals(serverHtml.includes("SSR ready"), true);
          assertEquals(
            serverHtml.includes('id="counter" data-hydrated="no"'),
            true,
          );
          assertEquals(serverHtml.includes("Count:"), true);

          const browserContext = await browser.newContext();
          const page = await browserContext.newPage();
          const diagnostics = captureBrowserDiagnostics(page);

          try {
            const response = await page.goto(url);
            assertEquals(response?.status(), 200);
            await page.waitForSelector('#counter[data-hydrated="yes"]', {
              timeout: 60_000,
            });
            assertEquals((await page.textContent("#counter"))?.trim(), "Count: 0");

            await page.click("#counter");
            await page.waitForFunction(
              () => document.querySelector("#counter")?.textContent?.trim() === "Count: 1",
            );
            assertEquals((await page.textContent("#counter"))?.trim(), "Count: 1");

            assertEquals(getBrowserDiagnosticMessages(diagnostics), []);
          } finally {
            await browserContext.close();
          }
        });
      } finally {
        await browser.close();
      }
    });

    it("fails closed for production rendering in a shared runtime", async () => {
      const browser = await launchChromium();
      if (!browser) return;

      try {
        await withTestContext("rsc-shared-browser-boundary", async (context) => {
          await writeClientCounterApp(
            context.projectDir,
            PROXY_MODE_CONFIG_SOURCE,
          );

          await withHostedBrowserPage(
            browser,
            context,
            "shared",
            getHostedHeaders("production"),
            async (_page, _diagnostics, response) => {
              await assertSharedRuntimeExecutionUnavailable(response);
            },
          );
        });
      } finally {
        await browser.close();
      }
    });

    it("hydrates a dedicated production client page and becomes interactive", async () => {
      const browser = await launchChromium();
      if (!browser) return;

      try {
        await withTestContext("rsc-dedicated-browser-hydration", async (context) => {
          await writeClientCounterApp(
            context.projectDir,
            LOCAL_RSC_CONFIG_SOURCE,
          );

          await withHostedBrowserPage(
            browser,
            context,
            "dedicated",
            getHostedHeaders("production"),
            async (page, diagnostics, response) => {
              assertEquals(response.status(), 200);
              await assertCounterHydration(page, diagnostics, {
                expectedStrategy: "rsc-module",
                expectedModulePath: "/_veryfront/rsc/module?",
              });

              assertEquals(getBrowserDiagnosticMessages(diagnostics), []);
            },
          );
        });
      } finally {
        await browser.close();
      }
    });

    it("hydrates a dedicated preview client page and becomes interactive", async () => {
      const browser = await launchChromium();
      if (!browser) return;

      try {
        await withTestContext("rsc-dedicated-preview-hydration", async (context) => {
          await writeClientCounterApp(
            context.projectDir,
            LOCAL_RSC_CONFIG_SOURCE,
          );

          await withHostedBrowserPage(
            browser,
            context,
            "dedicated",
            getHostedHeaders("preview"),
            async (page, diagnostics, response) => {
              assertEquals(response.status(), 200);
              await assertCounterHydration(page, diagnostics, {
                expectedStrategy: "rsc-module",
                expectedModulePath: "/_veryfront/rsc/module?",
              });

              assertEquals(getBrowserDiagnosticMessages(diagnostics), []);
            },
          );
        });
      } finally {
        await browser.close();
      }
    });

    it("keeps a dedicated preview server page free of console errors", async () => {
      await withEnv({ [DEPENDENCY_PINNING_ENV_FLAG]: "1" }, async () => {
        const browser = await launchChromium();
        if (!browser) return;

        try {
          await withTestContext("rsc-dedicated-preview-server-page", async (context) => {
            await writeServerFragmentApp(
              context.projectDir,
              LOCAL_RSC_CONFIG_SOURCE,
            );

            await withHostedBrowserPage(
              browser,
              context,
              "dedicated",
              getHostedHeaders("preview"),
              async (page, diagnostics, response) => {
                assertEquals(response.status(), 200);
                await page.waitForFunction(() => {
                  const state = (window as typeof window & {
                    __veryfrontTestHydrationState?: string;
                  }).__veryfrontTestHydrationState;
                  return state === "complete" || state === "failed";
                });
                const hydrationState = await page.evaluate(() =>
                  (window as typeof window & {
                    __veryfrontTestHydrationState?: string;
                  }).__veryfrontTestHydrationState
                );
                assertEquals(hydrationState, "complete");
                assertEquals((await page.textContent("#server-page"))?.trim(), "Server page");

                const hydrationData = JSON.parse(
                  (await page.textContent("#veryfront-hydration-data")) ?? "{}",
                ) as {
                  clientModuleStrategy?: string;
                  dependencyPinningCacheKey?: string;
                  isolatedClientPage?: boolean;
                  pagePath?: string;
                };
                assertEquals(hydrationData.clientModuleStrategy, "rsc-module");
                assertEquals(hydrationData.dependencyPinningCacheKey?.startsWith("on:"), true);
                assertEquals(hydrationData.isolatedClientPage, undefined);
                assertEquals(hydrationData.pagePath, "app/page.tsx");

                const resources = await page.evaluate(() =>
                  performance.getEntriesByType("resource").map((entry) => entry.name)
                );
                assertEquals(
                  resources.some((url) =>
                    url.includes("/_veryfront/rsc/module?rel=app%2Fpage.tsx") ||
                    url.includes("/pages/index.js")
                  ),
                  false,
                );
                assertEquals(diagnostics.consoleMessages, []);
                assertEquals(diagnostics.pageErrors, []);
              },
            );
          });
        } finally {
          await browser.close();
        }
      });
    });

    it("keeps dedicated preview chat pages styled after hydration", async () => {
      const browser = await launchChromium();
      if (!browser) return;

      try {
        await withTestContext("rsc-preview-chat-browser-styling", async (context) => {
          await writePreviewChatApp(
            context.projectDir,
            LOCAL_RSC_CONFIG_SOURCE,
          );

          await withHostedBrowserPage(
            browser,
            context,
            "dedicated",
            getHostedHeaders("preview"),
            async (page, diagnostics, response) => {
              assertEquals(response.status(), 200);
              await assertPreviewChatStyling(page);

              assertEquals(getBrowserDiagnosticMessages(diagnostics), []);
            },
          );
        });
      } finally {
        await browser.close();
      }
    });
  },
);
