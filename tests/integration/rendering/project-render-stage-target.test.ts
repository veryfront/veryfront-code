import { __subscribeLogRecordEmitter, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import {
  PREVIEW_RENDER_STAGES_ENV,
  PROJECT_RENDER_STAGES_ENV,
} from "#veryfront/rendering/project-render-stage.ts";
import {
  isHostPageRenderingRefused,
  logProjectRenderStages,
  pageRenderTargetOf,
  unnamedEnvironment,
} from "#veryfront/rendering/ssr-isolation-gate.ts";

const FLAGS = ["WORKER_ISOLATION_ENABLED", "WORKER_ISOLATION_PROCESS", "WORKER_ISOLATION_SSR"];

describe("where the pages of a project with a render stage render", () => {
  const set = async (stages: string, ...flags: string[]) => {
    Deno.env.set("WORKER_ISOLATION_PROCESS_LAUNCHER", launcher);
    for (const flag of FLAGS) {
      if (flags.includes(flag)) Deno.env.set(flag, "1");
      else Deno.env.delete(flag);
    }
    Deno.env.set(PROJECT_RENDER_STAGES_ENV, stages);
    // The flags are read once per pool.
    await __resetPoolForTests();
  };

  let launcher = "/usr/bin/env";

  beforeEach(() => set("shop:enforced", "WORKER_ISOLATION_ENABLED"));
  afterEach(async () => {
    await set("");
    Deno.env.delete(PROJECT_RENDER_STAGES_ENV);
    Deno.env.delete(PREVIEW_RENDER_STAGES_ENV);
    Deno.env.delete("WORKER_ISOLATION_PROCESS_LAUNCHER");
    launcher = "/usr/bin/env";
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
    // Resolved elsewhere, which counts only for the enforced project.
    assertEquals(unnamedEnvironment("shop", "preview"), "preview");
    assertEquals(unnamedEnvironment("other", "production"), "preview");
  });

  it("keeps the stages of releases and previews apart", async () => {
    const refused = (projectId: string) =>
      ["production", "preview", undefined].map((resolvedEnvironment) =>
        isHostPageRenderingRefused(pageRenderTargetOf({ projectId, resolvedEnvironment }))
      );
    await set("shop:enforced,both:enforced", "WORKER_ISOLATION_ENABLED");
    Deno.env.set(PREVIEW_RENDER_STAGES_ENV, "blog:enforced,both:enforced,a:check,b:trial");
    // A request that may be for either is refused if one of them is enforced.
    assertEquals(refused("shop"), [true, false, true]);
    assertEquals(refused("blog"), [false, true, true]);
    assertEquals(refused("both"), [true, true, true]);
    for (const project of ["a", "b", "other"]) {
      assertEquals(refused(project), [false, false, false]);
    }
    assertEquals([unnamedEnvironment("blog"), unnamedEnvironment("both")], [
      "preview",
      "production",
    ]);
    assertEquals(unnamedEnvironment("blog", "production"), "production");
  });

  it("logs a project as separated only when its releases and previews have a process", async () => {
    const log = () => {
      const entries: unknown[] = [];
      const unsubscribe = __subscribeLogRecordEmitter(({ level, message, context }) => {
        if (message.startsWith(PREVIEW_RENDER_STAGES_ENV)) entries.push([level, context]);
        if (message === "Project render stage") {
          const { projectId, releases, previews, separated, inServer } = context ?? {};
          entries.push([
            level,
            projectId,
            releases,
            previews,
            separated,
            ...(inServer ? [inServer] : []),
          ]);
        }
      });
      try {
        logProjectRenderStages();
      } finally {
        unsubscribe();
      }
      return entries;
    };
    const noEffect = ["warn", { projectIds: ["tried"] }];
    const stages = "both:enforced,releases:enforced,tried:enforced";
    await set(stages, "WORKER_ISOLATION_ENABLED", "WORKER_ISOLATION_PROCESS");
    Deno.env.set(PREVIEW_RENDER_STAGES_ENV, "both:enforced,tried:trial,previews:enforced");
    assertEquals(log(), [
      ["info", "both", "process", "process", true],
      ["info", "releases", "process", "server", false],
      ["info", "tried", "process", "server", false],
      ["info", "previews", "server", "process", false],
      noEffect,
    ]);
    await set(stages, "WORKER_ISOLATION_ENABLED");
    assertEquals(log(), [
      ["error", "both", "refused", "refused", false],
      ["error", "releases", "refused", "server", false],
      ["error", "tried", "refused", "server", false],
      ["error", "previews", "server", "refused", false],
      noEffect,
    ]);

    // Pages in a process are not enough while the server runs the project's other code.
    Deno.env.set("VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION", "1");
    try {
      await set("both:enforced", "WORKER_ISOLATION_ENABLED", "WORKER_ISOLATION_PROCESS");
      Deno.env.set(PREVIEW_RENDER_STAGES_ENV, "both:enforced");
      assertEquals(log(), [
        ["info", "both", "process", "process", false, ["api", "agents", "middleware", "workflows"]],
      ]);
    } finally {
      Deno.env.delete("VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION");
    }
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
    const withoutProcess = (missing: string) => [
      ignored,
      ["info", "check", "server", "server", false],
      ["warn", "trial", "server", "server", false, missing],
      ["error", "enforced", "refused", "server", false, missing],
    ];
    await set(stages);
    assertEquals(log(), withoutProcess("WORKER_ISOLATION_ENABLED"));
    await set(stages, "WORKER_ISOLATION_ENABLED");
    assertEquals(log(), withoutProcess("WORKER_ISOLATION_PROCESS"));
    for (
      launcher of ["", "launcher", "/no/such/launcher", "/usr/bin/env/x", "/usr/bin", "/etc/hosts"]
    ) {
      await set(stages, "WORKER_ISOLATION_ENABLED", "WORKER_ISOLATION_PROCESS");
      assertEquals(log(), withoutProcess("WORKER_ISOLATION_PROCESS_LAUNCHER"));
    }
    const groupOnly = await Deno.makeTempFile();
    try {
      // Only its group may run it, which can include the server.
      await Deno.chmod(groupOnly, 0o650);
      for (launcher of ["/usr/bin/env", groupOnly]) {
        await set(stages, "WORKER_ISOLATION_ENABLED", "WORKER_ISOLATION_PROCESS");
        assertEquals(log(), [
          ignored,
          ["info", "check", "server", "server", false],
          ["info", "trial", "server", "server", false],
          ["info", "enforced", "process", "server", false],
        ]);
      }
    } finally {
      await Deno.remove(groupOnly);
    }
    // A worker inside the server is enough for the setting for all projects, but not for the stage.
    await set("c:enforced", "WORKER_ISOLATION_ENABLED", "WORKER_ISOLATION_SSR");
    assertEquals(log(), [
      ["error", "enforced", "refused", "worker", false, "WORKER_ISOLATION_PROCESS"],
    ]);
  });
});
