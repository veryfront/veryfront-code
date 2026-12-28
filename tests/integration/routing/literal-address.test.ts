import "../../_helpers/context.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { runtime } from "#veryfront/platform/adapters/detect.ts";
import { createAdapter } from "#veryfront/platform/adapters/fs/veryfront/adapter.test-helpers.ts";
import { wrapFSAdapter } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { ApiHandlerWrapper } from "#veryfront/server/handlers/request/api/index.ts";
import { ModuleHandler } from "#veryfront/server/handlers/request/module/index.ts";
import { SSRHandler } from "#veryfront/server/handlers/request/ssr/ssr.handler.ts";
import type { HandlerContext } from "#veryfront/types";

const page = (name: string) => `export default function Page() { return <p>Page ${name}</p>; }`;
const FILES: Record<"app" | "pages", Record<string, string>> = {
  app: {
    "app/layout.tsx":
      "export default function Layout({ children }) { return <html><body>{children}</body></html>; }",
    "app/guide/page.tsx": page("guide"),
    "app/a*b/page.tsx": page("literal"),
    "app/notes.old.tsx": page("dotted"),
    "app/items/[id]/page.tsx": page("item"),
    "app/api/guide/route.ts": "export const GET = () => new Response('Page guide');",
  },
  pages: {
    "pages/guide.tsx": page("guide"),
    "pages/a*b.tsx": page("literal"),
    "pages/notes.old.tsx": page("dotted"),
    "pages/items/[id].tsx": page("item"),
    "pages/api/guide.ts": "export default () => new Response('Page guide');",
  },
};

/** Answers a pattern as the API does, where `*` matches any characters. */
function search(paths: string[], pattern: string): string[] {
  const source = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  const matcher = new RegExp(`^${source.join(".*")}$`);
  return paths.filter((path) => matcher.test(path));
}

async function withSite(
  router: "app" | "pages",
  environment: "production" | "preview",
  run: (get: (address: string) => Promise<string>) => Promise<void>,
): Promise<void> {
  const files = FILES[router];
  const projectSlug = `literal-${router}-${environment}`;
  const projectDir = `/${projectSlug}`;
  const adapter = createAdapter({
    projectDir,
    veryfront: {
      apiBaseUrl: "https://api.example.com",
      apiToken: "test-token",
      projectSlug,
      cache: { enabled: true },
    },
  });
  const list = () =>
    Promise.resolve(
      Object.entries(files).map(([path, content]) => ({
        path,
        content,
        size: content.length,
        updated_at: "2026-01-01T00:00:00Z",
      })),
    );
  const read = (path: string) =>
    files[path] === undefined
      ? Promise.reject(new Error(`404 Not Found: ${path}`))
      : Promise.resolve(files[path]);
  const readBytes = async (path: string) => new TextEncoder().encode(await read(path));
  Object.assign(adapter.getClient(), {
    initialize: () => Promise.resolve(),
    getProjectSlug: () => projectSlug,
    getProjectId: () => projectSlug,
    getCachedProject: () => ({ provider: "veryfront", layout: "default" }),
    listAllFiles: list,
    listPublishedFiles: list,
    listFiles: async ({ pattern }: { pattern?: string } = {}) => {
      const all = await list();
      if (!pattern) return { files: all };
      const matched = search(all.map((file) => file.path), pattern);
      return { files: all.filter((file) => matched.includes(file.path)) };
    },
    getFileContent: read,
    getPublishedFileContent: read,
    getFileContentBytesWithinLimit: readBytes,
    getPublishedFileContentBytesWithinLimit: readBytes,
  });
  adapter.setContentContext(
    environment === "production"
      ? { sourceType: "release", projectSlug, releaseId: "release-1" }
      : { sourceType: "branch", projectSlug, branch: "main" },
  );
  await adapter.initialize();
  const ctx: HandlerContext = {
    projectDir,
    projectSlug,
    projectId: projectSlug,
    adapter: { ...await runtime.get(), fs: wrapFSAdapter(adapter) },
    securityConfig: null,
    config: { router },
    isLocalProject: false,
    allowHostProjectCodeExecution: true,
    resolvedEnvironment: environment,
    releaseId: environment === "production" ? "release-1" : undefined,
  };
  try {
    await run(async (address) => {
      const req = new Request(`http://localhost${address}`);
      for (
        const handler of [
          new ModuleHandler(),
          new ApiHandlerWrapper(projectDir, ctx.adapter),
          new SSRHandler(),
        ]
      ) {
        const { response } = await handler.handle(req, ctx);
        if (!response) continue;
        const body = await response.text();
        const shown = /Page (guide|literal|dotted|item)/.exec(body) ??
          /(?:app|pages)\/(?:guide|notes)/.exec(body);
        return `${response.status} ${shown?.[0] ?? "none"}`;
      }
      return "404 none";
    });
  } finally {
    adapter.dispose();
  }
}

describe("addresses are literal text", () => {
  for (const router of ["app", "pages"] as const) {
    for (const environment of ["production", "preview"] as const) {
      it(`opens only the named page (${router}, ${environment})`, async () => {
        await withSite(router, environment, async (get) => {
          for (
            const name of [
              "*uide",
              "gui*e",
              "gui*",
              "%2Auide",
              "gui?e",
              "gui%3Fe",
              "gui[d]e",
              "notes",
              "notes.js",
            ]
          ) {
            for (
              const address of [
                `/${name}`,
                `/api/${name}`,
                `/_veryfront/data/${name}.json`,
                `/_veryfront/page-data/${name}.json`,
                `/_veryfront/pages/${name}.js`,
              ]
            ) {
              assertEquals(await get(address), "404 none", address);
            }
          }
          assertEquals(await get("/guide"), "200 Page guide");
          assertEquals(await get("/api/guide"), "200 Page guide");
          assertEquals(await get("/a*b"), "200 Page literal");
          assertEquals(await get("/notes.old"), "200 Page dotted");
          assertEquals(await get("/items/x*y"), "200 Page item");
        });
      });
    }
  }
});
