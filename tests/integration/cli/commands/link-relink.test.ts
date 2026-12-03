/**
 * `veryfront link <slug>` and the stale-link recovery in `veryfront up`: both
 * rewrite `.veryfront/project.json` in a real directory, so they run here
 * rather than as unit tests.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { _resetEnvironmentConfig } from "#veryfront/config/environment-config.ts";
import { join } from "veryfront/platform/path";
import { PROJECT_LINK_STALE, VeryfrontError } from "veryfront/errors";
import { COMMANDS } from "../../../../cli/help/command-definitions.ts";
import { resetInteractiveMode, setNonInteractive } from "../../../../cli/shared/interactive.ts";
import { readPushReceipt, writePushReceipt } from "../../../../cli/shared/deployment-provenance.ts";
import {
  type DeployProject,
  type DeployProjectRequest,
  resolveBootstrapPush,
} from "../../../../cli/shared/deployment/deploy-project.ts";
import type { LiveSourceResult } from "../../../../cli/shared/deployment/result.ts";
import { upCommand } from "../../../../cli/commands/up/command.ts";
import { linkCommand, parseLinkArgs } from "../../../../cli/commands/link/command.ts";

const API_URL = "https://api.link.test";

const STALE_LINK = {
  version: 1,
  controlPlane: API_URL,
  projectId: "project-gone",
  projectSlug: "gone-app",
};

const LIVE_RESULT: LiveSourceResult = {
  projectId: "project-live",
  projectSlug: "live-app",
  environment: "preview",
  environmentId: "environment-1",
  url: "https://live-app.preview.example.test",
  urlVerification: "responded",
  protected: false,
  commitSha: null,
  sourceDigest: "sha256:live",
  controlPlane: API_URL,
  branch: "main",
};

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    Deno.env.delete(name);
    return;
  }
  Deno.env.set(name, value);
}

/** A directory whose local link names a project the signed-in account cannot see. */
async function withStaleLinkedDir(run: (projectDir: string) => Promise<void>): Promise<void> {
  const saved = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_API_BASE_URL"].map(
    (name) => [name, Deno.env.get(name)] as const,
  );
  const savedSlug = Deno.env.get("VERYFRONT_PROJECT_SLUG");
  const projectDir = await makeTempDir();
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  try {
    await Deno.writeTextFile(join(projectDir, "package.json"), "{}");
    await Deno.mkdir(join(projectDir, ".veryfront"), { recursive: true });
    await Deno.writeTextFile(
      join(projectDir, ".veryfront", "project.json"),
      `${JSON.stringify(STALE_LINK, null, 2)}\n`,
    );
    await writePushReceipt(projectDir, {
      controlPlane: API_URL,
      projectId: STALE_LINK.projectId,
      projectSlug: STALE_LINK.projectSlug,
      branch: "main",
      commitSha: null,
      sourceDigest: `sha256:${"0".repeat(64)}`,
      clean: true,
    });
    Deno.env.set("VERYFRONT_API_TOKEN", "env-token");
    Deno.env.set("VERYFRONT_API_URL", API_URL);
    Deno.env.delete("VERYFRONT_API_BASE_URL");
    Deno.env.delete("VERYFRONT_PROJECT_SLUG");
    _resetEnvironmentConfig();
    setNonInteractive(true);
    console.log = () => {};
    console.warn = () => {};
    console.error = () => {};
    await run(projectDir);
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
    for (const [name, value] of saved) restoreEnv(name, value);
    restoreEnv("VERYFRONT_PROJECT_SLUG", savedSlug);
    resetInteractiveMode();
    _resetEnvironmentConfig();
    await Deno.remove(projectDir, { recursive: true });
  }
}

/** The control plane as the signed-in account sees it: only `live-app` exists. */
function accountFetch(lookups: string[] = []): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === "/me") {
      return Promise.resolve(Response.json({ id: "user-1", email: "dev@example.com" }));
    }
    if (request.method === "GET" && url.pathname.startsWith("/projects/")) {
      const reference = decodeURIComponent(url.pathname.slice("/projects/".length));
      lookups.push(reference);
      if (reference === "live-app") {
        return Promise.resolve(Response.json({ id: "project-live", slug: "live-app" }));
      }
      return Promise.resolve(Response.json({ error: "Project not found" }, { status: 404 }));
    }
    throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
  }) as typeof fetch;
}

/**
 * How the next `up` would upload to `live-app` from this directory.
 *
 * "bootstrap" writes the project's branch outright, with no remote-conflict
 * checks. That is only right for a project this directory has never pushed
 * anything to, never for an existing project someone just linked.
 */
async function nextUpPushToLiveApp(projectDir: string): Promise<string> {
  return resolveBootstrapPush(
    await readPushReceipt(projectDir),
    { kind: "ensure-pushed", refreshStaleSource: true },
    null,
    { controlPlane: API_URL, branch: "main", projectId: "project-live", projectSlug: "live-app" },
  );
}

async function readLink(projectDir: string): Promise<unknown> {
  try {
    return JSON.parse(await Deno.readTextFile(join(projectDir, ".veryfront", "project.json")));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}

/** Deploy Execution that meets the stale link first, as the real one does. */
function staleThenLiveDeploy(): { deployProject: DeployProject; requests: DeployProjectRequest[] } {
  const requests: DeployProjectRequest[] = [];
  return {
    requests,
    deployProject: {
      execute(request) {
        requests.push(request);
        if (requests.length === 1) {
          return Promise.reject(PROJECT_LINK_STALE.create({
            detail: 'Project "gone-app" (project-gone) was not found.',
          }));
        }
        return Promise.resolve({ kind: "live-source", result: LIVE_RESULT });
      },
    },
  };
}

describe("veryfront link", () => {
  it("is a registered command that takes the slug as its argument", () => {
    assertEquals(COMMANDS.link?.name, "link");
    const parsed = parseLinkArgs({ _: ["link", "live-app"] });
    assertEquals(parsed.success && parsed.data.projectSlug, "live-app");
  });

  it("links the directory to a project the account can see and keeps the old receipt", async () => {
    await withStaleLinkedDir(async (projectDir) => {
      const result = await withMockFetch(
        accountFetch(),
        () => linkCommand({ projectDir, projectSlug: "live-app" }),
      );

      assertEquals(result, {
        projectId: "project-live",
        projectSlug: "live-app",
        linkFile: ".veryfront/project.json",
      });
      assertEquals(await readLink(projectDir), {
        version: 1,
        controlPlane: API_URL,
        projectId: "project-live",
        projectSlug: "live-app",
      });
      // The receipt records an upload to the missing project. It stays, so the
      // next up refuses and names veryfront push instead of writing live-app's
      // branch outright.
      assertEquals((await readPushReceipt(projectDir))?.projectId, "project-gone");
      assertEquals(await nextUpPushToLiveApp(projectDir), "none");
    });
  });

  it("refuses a project the account cannot see and leaves the link alone", async () => {
    await withStaleLinkedDir(async (projectDir) => {
      const error = await assertRejects(
        () =>
          withMockFetch(
            accountFetch(),
            () => linkCommand({ projectDir, projectSlug: "someone-elses-app" }),
          ),
        VeryfrontError,
      ) as VeryfrontError;

      assertEquals(error.slug, "resource-not-found");
      assertStringIncludes(error.detail ?? "", "someone-elses-app");
      assertEquals(await readLink(projectDir), STALE_LINK);
      assertEquals((await readPushReceipt(projectDir))?.projectId, "project-gone");
    });
  });

  it("refuses a reference that is not a slug before calling the API", async () => {
    await withStaleLinkedDir(async (projectDir) => {
      const lookups: string[] = [];
      const error = await assertRejects(
        () =>
          withMockFetch(
            accountFetch(lookups),
            () => linkCommand({ projectDir, projectSlug: "../other" }),
          ),
        VeryfrontError,
      ) as VeryfrontError;

      assertEquals(error.slug, "invalid-argument");
      assertEquals(lookups, []);
      assertEquals(await readLink(projectDir), STALE_LINK);
    });
  });
});

describe("veryfront up with a stale project link", () => {
  it("asks in a terminal, relinks to an existing project, and stops before publishing", async () => {
    await withStaleLinkedDir(async (projectDir) => {
      const { deployProject, requests } = staleThenLiveDeploy();
      const questions: string[] = [];
      const answers = ["e", "live-app"];

      await withMockFetch(accountFetch(), () =>
        upCommand({ projectDir }, undefined, {
          deployProject,
          canPrompt: () => true,
          prompt: (question) => {
            questions.push(question);
            return Promise.resolve(answers.shift() ?? "");
          },
        }));

      assertEquals(questions.length, 2);
      assertEquals(await readLink(projectDir), {
        version: 1,
        controlPlane: API_URL,
        projectId: "project-live",
        projectSlug: "live-app",
      });
      // live-app has source of its own: up does not run Deploy Execution again
      // to publish this folder over it, and a later up still will not write
      // its branch outright.
      assertEquals(requests.length, 1);
      assertEquals((await readPushReceipt(projectDir))?.projectId, "project-gone");
      assertEquals(await nextUpPushToLiveApp(projectDir), "none");
    });
  });

  it("asks for the slug again when the first one is not visible to the account", async () => {
    await withStaleLinkedDir(async (projectDir) => {
      const { deployProject, requests } = staleThenLiveDeploy();
      const lookups: string[] = [];
      const answers = ["e", "someone-elses-app", "live-app"];

      await withMockFetch(accountFetch(lookups), () =>
        upCommand({ projectDir }, undefined, {
          deployProject,
          canPrompt: () => true,
          prompt: () => Promise.resolve(answers.shift() ?? ""),
        }));

      assertEquals(lookups, ["someone-elses-app", "live-app"]);
      assertEquals(answers, []);
      assertEquals(requests.length, 1);
      assertEquals((await readLink(projectDir) as { projectId: string }).projectId, "project-live");
    });
  });

  it("unlinks when asked for a new project, so up creates one through its normal path", async () => {
    await withStaleLinkedDir(async (projectDir) => {
      const requests: DeployProjectRequest[] = [];
      const deployProject: DeployProject = {
        execute(request) {
          requests.push(request);
          if (requests.length === 1) {
            return Promise.reject(PROJECT_LINK_STALE.create({ detail: "gone" }));
          }
          return Promise.resolve({ kind: "live-source", result: LIVE_RESULT });
        },
      };
      const projectCreates: unknown[] = [];
      const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        if (request.method === "POST" && url.pathname === "/projects") {
          const body = await request.clone().json() as { slug: string };
          projectCreates.push(body);
          return Response.json({ id: "project-new", slug: body.slug });
        }
        return accountFetch()(request);
      }) as typeof fetch;

      await withMockFetch(fetchStub, () =>
        upCommand({ projectDir }, undefined, {
          deployProject,
          canPrompt: () => true,
          prompt: () => Promise.resolve("n"),
        }));

      assertEquals(projectCreates.length, 1);
      assertEquals(requests.length, 2);
      const link = await readLink(projectDir) as { projectId: string };
      assertEquals(link.projectId, "project-new");
      assertEquals(await readPushReceipt(projectDir), null);
    });
  });

  it("fails with the classified error and names veryfront link when nobody can answer", async () => {
    await withStaleLinkedDir(async (projectDir) => {
      const { deployProject, requests } = staleThenLiveDeploy();
      let asked = false;

      const error = await assertRejects(
        () =>
          withMockFetch(accountFetch(), () =>
            upCommand({ projectDir }, undefined, {
              deployProject,
              canPrompt: () => false,
              prompt: () => {
                asked = true;
                return Promise.resolve("n");
              },
            })),
        VeryfrontError,
      ) as VeryfrontError;

      assertEquals(error.slug, "project-link-stale");
      assertStringIncludes(error.suggestion ?? "", "veryfront link <slug>");
      assertEquals(asked, false);
      assertEquals(requests.length, 1);
      assertEquals(await readLink(projectDir), STALE_LINK);
    });
  });

  it("keeps the link and fails when the person cancels", async () => {
    await withStaleLinkedDir(async (projectDir) => {
      const { deployProject, requests } = staleThenLiveDeploy();

      const error = await assertRejects(
        () =>
          withMockFetch(accountFetch(), () =>
            upCommand({ projectDir }, undefined, {
              deployProject,
              canPrompt: () => true,
              prompt: () => Promise.resolve(""),
            })),
        VeryfrontError,
      ) as VeryfrontError;

      assertEquals(error.slug, "project-link-stale");
      assertEquals(requests.length, 1);
      assertEquals(await readLink(projectDir), STALE_LINK);
    });
  });
});
