import { __subscribeLogRecordEmitter, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import { PROJECT_RENDER_STAGES_ENV } from "#veryfront/rendering/project-render-stage.ts";
import {
  isHostPageRenderingRefused,
  logProjectRenderStages,
  pageRenderTargetOf,
  unnamedEnvironment,
} from "#veryfront/rendering/ssr-isolation-gate.ts";

const FLAGS = ["WORKER_ISOLATION_ENABLED", "WORKER_ISOLATION_PROCESS", "WORKER_ISOLATION_SSR"];

describe("where the pages of a project with a render stage render", () => {
  const set = async (stages: string, ...flags: string[]) => {
    for (const flag of FLAGS) {
      if (flags.includes(flag)) Deno.env.set(flag, "1");
      else Deno.env.delete(flag);
    }
    Deno.env.set(PROJECT_RENDER_STAGES_ENV, stages);
    // The flags are read once per pool.
    await __resetPoolForTests();
  };

  beforeEach(() => set("shop:enforced", "WORKER_ISOLATION_ENABLED"));
  afterEach(async () => {
    await set("");
    Deno.env.delete(PROJECT_RENDER_STAGES_ENV);
  });

  it("names the project of a request as the renderer does", () => {
    const refused = (ctx: Parameters<typeof pageRenderTargetOf>[0]) =>
      isHostPageRenderingRefused(pageRenderTargetOf(ctx));
    assertEquals(refused({ projectId: "shop", resolvedEnvironment: "production" }), true);
    assertEquals(refused({ projectId: "shop", requestContext: { mode: "preview" } }), false);
    // A server set up with a slug only.
    assertEquals(refused({ projectSlug: "shop", resolvedEnvironment: "production" }), true);
    const enriched = { projectId: "shop", environment: "production" };
    assertEquals(refused({ enriched, projectSlug: "other" }), true);
    assertEquals(refused({ projectId: "other", resolvedEnvironment: "production" }), false);
  });

  it("takes a request without an environment for a release of an enforced project", () => {
    assertEquals(isHostPageRenderingRefused(pageRenderTargetOf({ projectId: "shop" })), true);
    assertEquals([unnamedEnvironment("shop"), unnamedEnvironment("other")], [
      "production",
      "preview",
    ]);
  });

  it("logs the stage of each project and what keeps it from working", async () => {
    const log = () => {
      const entries: LogEntry[] = [];
      const unsubscribe = __subscribeLogRecordEmitter((entry) => {
        // Reading the flags logs something of its own.
        if (/render stage|WORKER_ISOLATION_SSR_PROJECTS/.test(entry.message)) entries.push(entry);
      });
      try {
        logProjectRenderStages();
      } finally {
        unsubscribe();
      }
      return entries.map(({ level, context }) => {
        const { stage, releases, previews, separated, missing, projectIds } = context ?? {};
        return projectIds ? [level, projectIds] : [
          level,
          stage,
          releases,
          previews,
          separated,
          ...(missing ? [missing] : []),
        ];
      });
    };
    const stages = "a:check,b:trial,c:enforced,d:enforce,e:trial,e:trial";
    const ignored = ["warn", ["d", "e"]];
    await set(stages);
    assertEquals(log(), [
      ["info", "check", "server", "server", false],
      ["warn", "trial", "server", "server", false, "WORKER_ISOLATION_ENABLED"],
      ["warn", "enforced", "server", "server", false, "WORKER_ISOLATION_ENABLED"],
      ignored,
    ]);
    await set(stages, "WORKER_ISOLATION_ENABLED");
    assertEquals(log(), [
      ["info", "check", "server", "server", false],
      ["warn", "trial", "server", "server", false, "WORKER_ISOLATION_PROCESS"],
      ["info", "enforced", "worker", "server", false],
      ignored,
    ]);
    await set("c:enforced", "WORKER_ISOLATION_ENABLED", "WORKER_ISOLATION_SSR");
    assertEquals(log(), [["info", "enforced", "worker", "worker", false]]);
  });
});
