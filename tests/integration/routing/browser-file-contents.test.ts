import "../../_helpers/context.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { HANDLER_NAMES, type HandlerName } from "#veryfront/server/runtime-handler/index.ts";
import type { Handler, RoutePattern } from "#veryfront/types";
import {
  buildRelease,
  registerBuildExtensions,
} from "../modules/page-module-imports.test-helpers.ts";
import { withStoredSite } from "./stored-site.test-helpers.ts";
import { SITES } from "./marked-site.test-helpers.ts";

type Router = "app" | "pages";
type Environment = "production" | "preview";
interface Way {
  /** Addresses that end in the name of a page or file. */
  prefixes?: string[];
  addresses?: string[];
  method?: string;
}

const RUN = "/api/control-plane/runs/run-1";
const RSC = "/_veryfront/rsc";
/** How each handler of the server is addressed. A handler without an entry fails the test. */
const WAYS: Record<HandlerName, Way[]> = {
  AuthHandler: [],
  CsrfHandler: [{ addresses: ["/api/orders"], method: "PUT" }],
  CorsHandler: [{ addresses: ["/", "/lib/unused.ts", "/api/orders"], method: "OPTIONS" }],
  HMRHandler: [{ addresses: ["/_ws"] }],
  HealthHandler: [{ addresses: ["/healthz", "/readyz", "/_health"] }],
  MetricsHandler: [{ addresses: ["/_metrics"] }],
  MemoryDebugHandler: [{ addresses: ["/_debug/memory", "/_debug/memory/snapshot"] }],
  ClientLogHandler: [{ addresses: ["/_veryfront/log"], method: "POST" }],
  DevEndpointsHandler: [{
    addresses: ["error-overlay", "hmr", "preview-hmr"].map((name) => `/_veryfront/${name}.js`),
  }],
  StylesCSSHandler: [{ addresses: ["/_vf_styles/styles.css"] }],
  DebugContextHandler: [{ addresses: ["/_vf_debug/context"] }],
  DevToolApprovalHandler: [
    { addresses: ["/_veryfront/dev/tool-approvals/call-1"], method: "POST" },
  ],
  OpenAPIHandler: [{ addresses: ["/_openapi.json", "/_openapi.yaml"] }],
  OpenAPIDocsHandler: [{ addresses: ["/_docs"] }],
  InternalAgentsListHandler: [{ addresses: ["/api/control-plane/agents/list"], method: "POST" }],
  ProjectToolRunHandler: [{ addresses: ["/api/control-plane/tools/run"], method: "POST" }],
  RuntimeCapabilitiesHandler: [
    { addresses: ["/api/control-plane/runtime/capabilities"], method: "POST" },
  ],
  PublicAgentsListHandler: [{ addresses: ["/api/agents"] }],
  PublicAgentMetadataHandler: [
    { prefixes: ["/api/agents/"], addresses: ["/api/agents/helper", "/api/agents/planner"] },
  ],
  AgentStreamHandler: [{ addresses: [`${RUN}/stream`, `${RUN}/execute`], method: "POST" }],
  AgentRunResumeHandler: [{ addresses: [`${RUN}/resume`], method: "POST" }],
  AgentRunCancelHandler: [{ addresses: [RUN], method: "DELETE" }],
  ProjectRunExecuteHandler: [{ addresses: [`${RUN}/execute`], method: "POST" }],
  ChannelInvokeHandler: [{ addresses: ["/channels/invoke"], method: "POST" }],
  DevDashboardHandler: [{ addresses: ["/_dev", "/_dev/api/files", "/_dev/lib/unused.ts"] }],
  ProjectsHandler: [{ addresses: ["/", "/_projects", "/_projects/lib/unused.ts"] }],
  StudioBridgeModulesHandler: [{ addresses: ["/_veryfront/studio-bridge.js"] }],
  ProdHydrationModuleHandler: ["GET", "HEAD"].map((method) => ({
    addresses: [
      "/_veryfront/hydration-runtime.js",
      "/_veryfront/hydration-runtime.00000000.js",
    ],
    method,
  })),
  CSSHandler: ["GET", "HEAD"].map((method) => ({
    addresses: [`/_vf/css/${"0".repeat(64)}.css`],
    method,
  })),
  DevFileHandler: [{ prefixes: ["/_veryfront/fs/"] }],
  SnippetHandler: [{ prefixes: ["/@/", "/@/@/", "/@components/", "/@components/../"] }],
  CspReportHandler: [{ addresses: ["/_vf/csp-report"], method: "POST" }],
  StaticHandler: [
    { prefixes: ["/", "/public/", "/assets/", "/_vf/assets/"], addresses: ["/note.txt"] },
    { addresses: ["/note.txt"], method: "HEAD" },
  ],
  LibModulesHandler: [{ prefixes: ["/_veryfront/lib/"] }],
  RSCHandler: [
    {
      prefixes: [
        `${RSC}/module?rel=`,
        `${RSC}/render/`,
        `${RSC}/page/`,
        `${RSC}/stream/`,
        `${RSC}/stream/x?page=/`,
        `${RSC}/payload?page=/`,
      ],
      addresses: ["client.js", "dom.js", "render", "page", "stream", "payload", "manifest", "probe"]
        .map((name) => `${RSC}/${name}`),
    },
    {
      addresses: ["", "?id=lib/unused.ts", "?id=app/page.tsx"].map((id) => `${RSC}/action${id}`),
      method: "POST",
    },
  ],
  ModuleHandler: [{
    prefixes: [
      "/_vf_modules/",
      "/_vf_modules/@/",
      "/_vf_modules/@/@/",
      "/_vf_modules/@/x/../@/",
      "/_vf_modules/_veryfront/",
      "/_veryfront/modules/",
      "/_veryfront/pages/",
      "/_veryfront/data/",
      "/_veryfront/page-data/",
    ],
    addresses: ["/_vf_modules/_batch"],
  }],
  ApiHandlerWrapper: [
    { prefixes: ["/api/"] },
    { addresses: ["/api/orders", "/api/broken"], method: "POST" },
  ],
  MarkdownPreviewHandler: [{ addresses: ["/AGENTS.md", "/.notes.md"] }],
  SSRHandler: [{
    addresses: ["/", "/text", "/client", "/items/7", "/about", "/broken", "/missing"],
  }],
  NotFoundHandler: [{ addresses: ["/missing/file.js"] }],
};

const encoded = (text: string) => `%${text.charCodeAt(0).toString(16).padStart(2, "0")}`;
/** Address forms of a file. */
const spellings = (file: string) => [
  `/${file}`,
  `./${file}`,
  `x/../${file}`,
  `x/..%2f${file}`,
  `%2e%2f${file}`,
  `@/${file}`,
  `~/${file}`,
  `${file}/`,
  `${file}.`,
  `${file}%20`,
  `${file}%00`,
  `${file}%00.js`,
  `${file}%3Fraw`,
  `${file}.map`,
  `${encoded(file)}${file.slice(1)}`,
  `%25${encoded(file).slice(1)}${file.slice(1)}`,
  file.replaceAll("/", "%2F"),
  file.replaceAll("/", "%5C"),
  file.replaceAll("/", "//"),
  file.toUpperCase(),
  `${file.slice(0, -1)}*`,
  ...["raw", "ssr=true", "import&v=1", "studio_embed=true"].map((query) => `${file}?${query}`),
];
/** One file for each rule that keeps a file on the server. */
const SPELLED = [
  ".env",
  ".private/plan.md",
  "AGENTS.md",
  "agents/helper.md",
  "lib/unused.ts",
  "lib/values.json",
  "middleware.ts",
  "package.json",
  "pages/api/orders.ts",
  "app/api/orders/route.ts",
];

function names(files: string[]): string[] {
  const plain = files.flatMap((file) => {
    const stem = file.replace(/\.\w+$/, "");
    const page = stem.replace(/^(?:app|pages)\//, "").replace(/\/(?:page|route|index)$/, "");
    return [file, stem, `${stem}.js`, page, `${page}.js`, `${page}.json`];
  });
  return [
    ...new Set([...plain, ...SPELLED.filter((file) => files.includes(file)).flatMap(spellings)]),
  ];
}

function matches(pattern: RoutePattern, method: string, address: string): boolean {
  const methods = [pattern.method ?? method].flat();
  const { pathname } = new URL(address, "http://localhost");
  const { pattern: path } = pattern;
  const found = typeof path === "string"
    ? pathname === path || (!pattern.exact && pathname.startsWith(path))
    : path.test(pathname);
  return found && methods.includes(method);
}

/** Markers in a text and in the data it embeds, such as source maps. */
function markers(text: string): string[] {
  const embedded = [...text.matchAll(/base64,([\w+/=-]+)/g)].map(([, data]) =>
    atob(data!.replaceAll("-", "+").replaceAll("_", "/"))
  );
  return [text, ...embedded].flatMap((part) =>
    [...part.matchAll(/(SERVER|BROWSER)_(\w+?)_TEXT/gi)].map(([, side, name]) =>
      `${side} ${name}`.toLowerCase()
    )
  );
}

/** Addresses on the same site that a page or script names. */
function links(text: string, from: string): string[] {
  const found = [
    ...text.replaceAll("&amp;", "&").matchAll(
      /["'(`]((?:https?:\/\/localhost)?\.{0,2}\/[^"'()`\s<>\\]+)/g,
    ),
  ];
  return found.flatMap(([, link]) => {
    const url = URL.parse(link!, `http://localhost${from}`);
    if (!url) return [];
    // The framework's own modules hold no project file.
    const own = /^\/_vf_modules\/(?:_veryfront\/|$)|^\/_veryfront\/lib\//.test(url.pathname);
    return url.host === "localhost" && !own ? [`${url.pathname}${url.search}`] : [];
  });
}

/** Handlers that answer none of these requests, because the site is not on a developer's machine. */
const SILENT: HandlerName[] = [
  "AuthHandler",
  "MetricsHandler",
  "MemoryDebugHandler",
  "ClientLogHandler",
  "DebugContextHandler",
  "DevToolApprovalHandler",
  "DevDashboardHandler",
  "ProjectsHandler",
  "DevFileHandler",
  // Serves the framework's modules to sites that ask for them in their configuration.
  "LibModulesHandler",
];
const SILENT_WHEN_PUBLISHED: HandlerName[] = [
  "HMRHandler",
  "DevEndpointsHandler",
  "MarkdownPreviewHandler",
];

const SERVER_FOLDERS = [
  "agents",
  "data",
  "evals",
  "prompts",
  "resources",
  "schedules",
  "skills",
  "tasks",
  "tools",
  "webhooks",
  "workflows",
];

/** Whether the text of a file is checked in every variant. */
function isAlwaysChecked(file: string): boolean {
  const [folder, name] = file.split("/");
  if (name === undefined || folder!.startsWith(".") || SERVER_FOLDERS.includes(folder!)) {
    return true;
  }
  if (folder === "app") return /^(?!app\/_).*\/(?:page|layout|route)\.\w+$/.test(file);
  if (folder === "pages") return !name.startsWith("_parts");
  return file.startsWith("lib/data.test");
}

/** A component with a run-time import. */
const PICKER = {
  "components/Button.tsx": `"use client";
import { label } from "../lib/label.ts";
export default function Button({ path }) { return <button onClick={() => import(path)}>{label}</button>; }`,
};

/** Text of project files that the answers hold, by who answers. */
function expectedText(router: Router, rsc: boolean, environment: Environment, computed: boolean) {
  const views = ["home", "item", "label", "text", ...(router === "app" ? ["client"] : [])];
  const pages = [...views, "layout"].map((name) => `browser ${name}`);
  // A page runs in the browser as a whole when React Server Components are off.
  const code = router === "app" && !rsc
    ? ["layout", "home_data", "item_data", "lib", "server_folder", "broken_page"]
    : [];
  const modules = [
    ...pages,
    "browser snippet",
    ...(computed ? ["browser picked"] : []),
    ...code.map((name) => `server ${name}`),
  ];
  const agent = ["browser agent_description"];
  const expected: Record<string, string[]> = {
    SSRHandler: pages,
    ModuleHandler: modules,
    SnippetHandler: ["browser snippet"],
    StaticHandler: ["browser public"],
    PublicAgentsListHandler: agent,
    PublicAgentMetadataHandler: agent,
  };
  if (router === "app") {
    // Preview sends a reference for Button, without evaluating its label on the server.
    // Published module responses bundle that label with the client component.
    const rscViews = environment === "preview" ? views.filter((name) => name !== "label") : views;
    expected.RSCHandler = rsc ? rscViews.map((name) => `browser ${name}`) : ["browser client"];
  }
  if (environment === "production") {
    // Server pages stay on the server. Their client components are sent.
    expected.assets = rsc ? ["browser client", "browser label", "browser snippet"] : modules;
  } else {
    // A Preview shows the project's own documents to the people who edit it.
    const documents = ["agent_prompt", "skill_description", "skill", "skill_reference"];
    expected.MarkdownPreviewHandler = [
      ...agent,
      ...[...documents, "knowledge", "instructions", "readme"].map((name) => `server ${name}`),
    ];
  }
  return expected;
}

/** List the method and the address of each request for a handler. */
function listRequests(name: HandlerName, files: string[]): (readonly [string, string])[] {
  return WAYS[name].flatMap(({ prefixes = [], addresses = [], method = "GET" }) => {
    const named = prefixes.flatMap((prefix) => files.map((file) => prefix + file));
    return [...addresses, ...named].map((address) => [method, address] as const);
  });
}

/** List the declared addresses of a handler that no request matches. */
function findUnasked(
  name: string,
  patterns: readonly Parameters<typeof matches>[0][],
  requests: (readonly [string, string])[],
): string[] {
  return patterns.filter((pattern) => !requests.some((entry) => matches(pattern, ...entry)))
    .map(({ pattern }) => `${name} ${pattern}`);
}

function isSilent(name: HandlerName, environment: Environment): boolean {
  return SILENT.includes(name) ||
    (environment === "production" && SILENT_WHEN_PUBLISHED.includes(name));
}

/** Tell which handler gives an answer. */
function watchAnswers(handlers: Handler[], onAnswer: (name: string) => void): void {
  for (const handler of handlers) {
    const handle = handler.handle.bind(handler);
    handler.handle = async (req, ctx) => {
      const result = await handle(req, ctx);
      if (result.response) onAnswer(handler.metadata.name);
      return result;
    };
  }
}

/** Request every file that the pages load, and the files that those load. */
async function followLinks(
  pages: string[],
  assets: ReadonlyMap<string, string>,
  get: (address: string) => Promise<string>,
): Promise<void> {
  const loaded = new Set(pages);
  for (const address of loaded) {
    const hash = /^\/_vf\/assets\/([0-9a-f]{64})\./.exec(address)?.[1];
    const text = hash ? assets.get(hash) : await get(address);
    if (text === undefined) throw new Error(`${address} is not in the release`);
    for (const link of links(text, address)) loaded.add(link);
  }
}

describe("the files a browser receives", () => {
  beforeAll(registerBuildExtensions);

  for (const [router, rsc] of [["pages", false], ["app", true], ["app", false]] as const) {
    for (
      const [environment, computed] of [
        ["production", false],
        ["preview", false],
        ["preview", true],
      ] as const
    ) {
      const kind = `${router}, components ${rsc}, ${environment}${
        computed ? ", run-time import" : ""
      }`;
      it(`hold only text for the browser (${kind})`, async () => {
        const files = computed ? { ...SITES[router], ...PICKER } : SITES[router];
        const release = environment === "production"
          ? await buildRelease({ config: { router, experimental: { rsc } }, files })
          : undefined;
        const expected = expectedText(router, rsc, environment, computed);
        // Text that the run-time import variant does not check.
        const open = new Set(
          Object.entries(files).filter(([file]) => computed && !isAlwaysChecked(file))
            .flatMap(([, text]) => markers(text))
            .filter((marker) => marker.startsWith("server ")),
        );
        const seen: Record<string, Set<string>> = {};
        const wrong = new Set<string>();
        const unasked: string[] = [];
        const check = (by: string, address: string, text: string) => {
          for (const marker of markers(text)) {
            if (expected[by]?.includes(marker)) {
              seen[by] ??= new Set();
              seen[by].add(marker);
            } else if (by !== "ModuleHandler" || !open.has(marker)) {
              wrong.add(`${marker} from ${by} at ${address}`);
            }
          }
        };
        const assets = new Map<string, string>();
        for (const text of release?.uploads ?? []) {
          const hash = new Uint8Array(
            await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
          );
          assets.set([...hash].map((byte) => byte.toString(16).padStart(2, "0")).join(""), text);
          check("assets", "a release file", text);
        }

        try {
          const site = {
            name: `contents-${rsc}-${computed}`,
            router,
            environment,
            files,
            rsc,
            release,
            allHandlers: true,
          };
          await withStoredSite(site, async (request, handlers) => {
            if (router === "app" && rsc && environment === "preview") {
              const response = await request(`${RSC}/render/`);
              assertEquals(response.status, 200);
              const payload = await response.json();
              const buttonRef = "/_vf_modules/components/Button.js#default";
              assertEquals(Object.values(payload.clientRefs), [buttonRef]);
              assertEquals(payload.html.includes(`data-client-ref="${buttonRef}"`), true);
              assertEquals(payload.html.includes("BROWSER_label_TEXT"), false);
            }
            assertEquals(
              handlers.map(({ metadata }) => metadata.name).sort(),
              [...HANDLER_NAMES].sort(),
            );
            const answered = new Set<string>();
            let by = "none";
            watchAnswers(handlers as Handler[], (name) => by = name);
            const get = async (address: string, method = "GET", handler?: HandlerName) => {
              by = "none";
              const response = method === "POST" || method === "DELETE"
                ? await request(
                  address,
                  method,
                  { authorization: "Bearer visitor", "content-type": "application/json" },
                  JSON.stringify({
                    id: "lib/unused.ts",
                    agentId: "helper",
                    name: "lookup",
                    // The two execute handlers share a path. Only project runs declare a kind.
                    kind: handler === "ProjectRunExecuteHandler" ? "task" : undefined,
                  }),
                )
                : await request(address, method);
              const text = await response.text();
              if (address === `${RUN}/execute`) assertEquals(by, handler, "execute handler");
              answered.add(by);
              check(
                by,
                `${method} ${address}`,
                `${JSON.stringify([...response.headers])}\n${text}`,
              );
              return response.ok ? text : "";
            };

            const all = names(Object.keys(files));
            for (const name of HANDLER_NAMES) {
              const requests = listRequests(name, all);
              const { metadata } = handlers.find((handler) => handler.metadata.name === name)!;
              unasked.push(...findUnasked(name, metadata.patterns ?? [], requests));
              for (const [method, address] of requests) await get(address, method, name);
            }

            const pages = [
              "/",
              "/text",
              "/items/7",
              ...(router === "app" ? ["/client", "/about"] : []),
            ];
            for (const address of pages) {
              assertEquals((await get(address)).length > 0, true, `${address} opens`);
            }
            await followLinks(pages, assets, get);
            assertEquals(
              HANDLER_NAMES.filter((name) => !answered.has(name)),
              HANDLER_NAMES.filter((name) => isSilent(name, environment)),
              "handlers that answered no request",
            );
          });
          assertEquals(unasked, [], "declared addresses without a request");
          assertEquals([...wrong], [], "text in answers that should not hold it");
          // Each handler did answer with project files, so none of them passes by failing.
          for (const [by, text] of Object.entries(expected)) {
            assertEquals([...seen[by] ?? []].sort(), [...text].sort(), `text from ${by}`);
          }
        } finally {
          await release?.dispose();
        }
      });
    }
  }
});
