import "#veryfront/schemas/_test-setup.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { clearConfigCache } from "#veryfront/config/loader.ts";
import { MultiProjectFSAdapter } from "#veryfront/platform/adapters/fs/veryfront/multi-project-adapter.ts";
import { wrapFSAdapter } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { prepareDeclarativeConfigContext } from "#veryfront/config/declarative-evaluator.ts";
import { resolveAdapter } from "#veryfront/server/runtime-handler/adapter-factory.ts";
import { ProjectDiscoveryCache } from "#veryfront/server/runtime-handler/local-project-discovery.ts";
import { parseProjectDomain } from "#veryfront/server/utils/domain-parser.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";

const RELEASE = { release_id: "rel_1", release_version: "1" };
const CONFIG = entry("veryfront.config.ts", `export default { title: "Own config" };`);
const PAGE = entry("pages/index.tsx", "export default () => null;");
const DEFAULTS = "hosted Veryfront App";
const OWN = "hosted Own config";
const REFUSED = "refused 502";

/** Only grows: file lists are shared, so a clock that jumps back would make old ones new. */
let elapsed = 0;

type Answer = () => Response;
interface Api {
  list: Answer;
  file: Answer;
}

function entry(path: string, content: string) {
  return {
    ...RELEASE,
    id: "00000000-0000-4000-8000-0000000000f1",
    path,
    type: "file",
    size: content.length,
    version_id: `v${content.length}`,
    updated_at: "2026-01-01T00:00:00Z",
    content,
  };
}

const fails = (status: number): Answer => () => Response.json({ status }, { status });
const lists = (...data: unknown[]): Answer => () =>
  Response.json({
    ...RELEASE,
    data,
    page_info: { self: null, first: null, next: null, prev: null },
  });

/** Open a project with `before`, let its file list expire, then open it with each other API state. */
async function open(
  mode: "production" | "preview",
  before: Api,
  ...after: Api[]
): Promise<{ results: string[]; calls: string[] }> {
  const isProduction = mode === "production";
  const sourceContext = isProduction
    ? { productionMode: true, releaseId: "rel_1", environmentName: "production" }
    : { productionMode: false, branch: "main" };
  const fs = new MultiProjectFSAdapter({
    veryfront: {
      apiBaseUrl: "https://api.example.com",
      proxyMode: true,
      // Previews need a cache that lasts for one request.
      cache: { enabled: true, ttl: isProduction ? 1 : 60_000 },
      retry: { maxRetries: 0 },
    },
  });
  const adapter = { fs: wrapFSAdapter(fs) } as unknown as RuntimeAdapter;
  let cache = new ProjectDiscoveryCache();
  let api = before;
  let calls: string[] = [];
  const respond = (url: string): Response => {
    const { pathname } = new URL(url);
    calls.push(pathname);
    if (pathname.endsWith("/files")) return api.list();
    if (pathname.endsWith(`/files/${CONFIG.path}`)) return api.file();
    if (pathname.includes("/files/")) return fails(404)();
    return Response.json({
      id: "00000000-0000-4000-8000-000000000123",
      slug: "acme",
      name: "Acme",
      environments: [],
    });
  };
  const request = async (): Promise<string> => {
    try {
      const { config, configOutcome } = await resolveAdapter({
        projectSlug: "acme",
        projectId: "proj_acme",
        releaseId: isProduction ? "rel_1" : undefined,
        branch: isProduction ? null : "main",
        environmentName: isProduction ? "production" : undefined,
        adapter,
        projectDir: "/base/project",
        config: undefined,
        proxyToken: "tok",
        proxyEnv: mode,
        parsedDomain: parseProjectDomain("acme.example.com"),
        req: new Request("https://acme.example.com/about"),
        pathname: "/about",
        isProxyMode: true,
        proxyTrusted: true,
        cache,
        prepareHostedConfigContext: async () => ({
          sourceContext,
          preparedContext: await prepareDeclarativeConfigContext({
            environmentName: mode,
            environment: {},
          }),
        }),
      });
      return `${configOutcome} ${config?.title}`;
    } catch (error) {
      return `refused ${(error as { status?: number }).status}`;
    }
  };

  const now = Date.now;
  Date.now = () => now() + elapsed;
  clearConfigCache();
  try {
    return await withMockFetch(
      (input) => Promise.resolve(respond(input instanceof Request ? input.url : String(input))),
      async () => {
        const results = [await request()];
        calls = [];
        // The config is read again, and the file list in memory is too old to answer.
        clearConfigCache();
        cache = new ProjectDiscoveryCache();
        elapsed += 6 * 60_000;
        // The cache doesn't follow the clock above.
        await new Promise((resolve) => setTimeout(resolve, 10));
        for (const state of after) {
          api = state;
          results.push(await request());
        }
        return { results, calls };
      },
    );
  } finally {
    Date.now = now;
    clearConfigCache();
    fs.dispose();
  }
}

describe("hosted project config", () => {
  const good: Api = { list: lists(CONFIG, PAGE), file: () => Response.json(CONFIG) };
  const without: Api = { list: lists(PAGE), file: fails(404) };

  for (const status of [404, 500]) {
    it(`isn't replaced by defaults while the file list answers ${status}`, async () => {
      const broken: Api = { list: fails(status), file: fails(404) };
      const { results } = await open("production", good, broken, good);
      assertEquals(results, [OWN, REFUSED, OWN]);
    });
  }

  it("is used when only the first read fails", async () => {
    let lists = 0;
    const list: Answer = () => lists++ === 0 ? fails(404)() : good.list();
    const { results } = await open("production", good, { list, file: fails(404) });
    assertEquals(results, [OWN, OWN]);
  });

  for (const status of [404, 500]) {
    it(`stays absent for a release without one while the file list answers ${status}`, async () => {
      const broken: Api = { list: fails(status), file: fails(404) };
      const { results } = await open("production", without, broken, without);
      assertEquals(results, [DEFAULTS, DEFAULTS, DEFAULTS]);
    });
  }

  it("asks only for the file list when a release has no config file", async () => {
    const { calls } = await open("production", without, without);
    assertEquals(calls.map((path) => path.split("/").at(-1)), ["files"]);
  });

  it("follows a config file that is added to or deleted from a Preview", async () => {
    const { results } = await open("preview", without, good, without);
    assertEquals(results, [DEFAULTS, OWN, DEFAULTS]);
  });
});
