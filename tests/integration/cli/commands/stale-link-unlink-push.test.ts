/**
 * A local project link whose project the signed-in account cannot see:
 * `veryfront unlink`, the signed-in account behind the error, the account a link
 * records, and the recovery prompt in `veryfront push`. Each case writes
 * `.veryfront/project.json` in a real directory, so they run here rather than
 * as unit tests.
 */
import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { _resetEnvironmentConfig } from "#veryfront/config/environment-config.ts";
import { join } from "veryfront/internal/platform/path";
import { PROJECT_LINK_STALE, VeryfrontError } from "veryfront/internal/errors";
import { COMMANDS } from "../../../../cli/help/command-definitions.ts";
import { resetInteractiveMode } from "../../../../cli/shared/interactive.ts";
import { setJsonMode } from "../../../../cli/shared/json-output.ts";
import { readPushReceipt, writePushReceipt } from "../../../../cli/shared/deployment-provenance.ts";
import { readProjectLink, writeProjectLink } from "../../../../cli/shared/project-link.ts";
import { pushCommand, type PushOptions } from "../../../../cli/commands/push/command.ts";
import { createDeployProject } from "../../../../cli/shared/deployment/deploy-project.ts";
import {
  CONTROL_PLANE,
  createUnlinkedPushedProject,
  InMemoryDeployControlPlane,
  withDeployEnv,
} from "../../../../cli/test-utils/deploy-test-support.ts";

const API_URL = "https://api.stale-link.test";

const STALE_LINK = {
  version: 1,
  controlPlane: API_URL,
  projectId: "project-gone",
  projectSlug: "gone-app",
};

const SIGNED_IN = { id: "account-b", email: "b@example.test" };

/**
 * A stale-link error reaches logs, --json output and CI, so it never names
 * the signed-in person or either account id.
 */
function assertNamesNoAccount(error: unknown): void {
  assertInstanceOf(error, VeryfrontError);
  const rendered = JSON.stringify({
    message: error.message,
    detail: error.detail,
    suggestion: error.suggestion,
    context: error.context,
  });
  for (const value of [SIGNED_IN.email, SIGNED_IN.id, "account-a"]) {
    assertEquals(rendered.includes(value), false, `error names ${value}`);
  }
}

const ENV_KEYS = [
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_API_URL",
  "VERYFRONT_API_BASE_URL",
  "VERYFRONT_PROJECT_SLUG",
  "TENANT_PROJECT_SLUG",
  "VERYFRONT_PROJECT_ID",
  "TENANT_PROJECT_ID",
];

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) Deno.env.delete(name);
  else Deno.env.set(name, value);
}

/** A directory linked to `gone-app`, with the veryfront.json slug and receipt push wrote. */
async function withStaleLinkedDir(
  run: (projectDir: string) => Promise<void>,
  link: Record<string, unknown> = STALE_LINK,
): Promise<void> {
  const saved = ENV_KEYS.map((key) => Deno.env.get(key));
  const projectDir = await makeTempDir();
  const originalLog = console.log;
  const originalInfo = console.info;
  const originalWarn = console.warn;
  const originalError = console.error;
  try {
    await Deno.writeTextFile(join(projectDir, "package.json"), '{ "name": "local-app" }\n');
    await Deno.writeTextFile(join(projectDir, "app.ts"), "export const value = 1;\n");
    await Deno.mkdir(join(projectDir, ".veryfront"), { recursive: true });
    await Deno.writeTextFile(
      join(projectDir, ".veryfront", "project.json"),
      `${JSON.stringify(link, null, 2)}\n`,
    );
    await Deno.writeTextFile(
      join(projectDir, "veryfront.json"),
      `${JSON.stringify({ projectSlug: "gone-app", apiUrl: API_URL }, null, 2)}\n`,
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
    Deno.env.set("VERYFRONT_API_TOKEN", "session-token");
    Deno.env.set("VERYFRONT_API_URL", API_URL);
    for (const key of ENV_KEYS.slice(2)) Deno.env.delete(key);
    _resetEnvironmentConfig();
    console.log = () => {};
    console.info = () => {};
    console.warn = () => {};
    console.error = () => {};
    await run(projectDir);
  } finally {
    console.log = originalLog;
    console.info = originalInfo;
    console.warn = originalWarn;
    console.error = originalError;
    ENV_KEYS.forEach((key, index) => restoreEnv(key, saved[index]));
    setJsonMode(false);
    resetInteractiveMode();
    _resetEnvironmentConfig();
    await Deno.remove(projectDir, { recursive: true });
  }
}

/**
 * The control plane as `SIGNED_IN` sees it: `gone-app` is not visible and
 * `live-app` is. Listing live-app's files is refused, which ends a push that
 * reached it before it uploads anything.
 */
function accountFetch(requests: string[] = []): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    requests.push(`${request.method} ${url.pathname}`);
    if (url.pathname === "/me") return Promise.resolve(Response.json(SIGNED_IN));
    if (
      request.method === "GET" &&
      (url.pathname === "/projects/live-app" || url.pathname === "/projects/project-live")
    ) {
      return Promise.resolve(Response.json({ id: "project-live", slug: "live-app" }));
    }
    if (url.pathname.startsWith("/projects/project-live/")) {
      return Promise.resolve(Response.json({ error: "forbidden" }, { status: 403 }));
    }
    return Promise.resolve(Response.json({ error: "Project not found" }, { status: 404 }));
  }) as typeof fetch;
}

/** A terminal that answers each question in turn. */
function terminal(answers: string[]) {
  const questions: string[] = [];
  return {
    questions,
    recovery: {
      canPrompt: () => true,
      prompt: (question: string) => {
        questions.push(question);
        return Promise.resolve(answers.shift() ?? "");
      },
    } satisfies NonNullable<Exclude<PushOptions["staleLinkRecovery"], false>>,
  };
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await Deno.readTextFile(path));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}

describe("veryfront unlink", () => {
  it("is a registered command", () => {
    assertEquals(COMMANDS.unlink?.name, "unlink");
  });

  it("removes the link, the veryfront.json slug written with it, and its push receipt", async () => {
    const { unlinkCommand } = await import("../../../../cli/commands/unlink/command.ts");
    await withStaleLinkedDir(async (projectDir) => {
      const result = await unlinkCommand({ projectDir });

      assertEquals(result, {
        unlinked: true,
        projectId: "project-gone",
        projectSlug: "gone-app",
        linkFile: ".veryfront/project.json",
      });
      assertEquals(await readProjectLink(projectDir), null);
      assertEquals(await readJson(join(projectDir, "veryfront.json")), { apiUrl: API_URL });
      assertEquals(await readPushReceipt(projectDir), null);
      assertEquals(await unlinkCommand({ projectDir }), {
        unlinked: false,
        linkFile: ".veryfront/project.json",
      });
    });
  });

  it("keeps the push receipt with a veryfront.json slug the link did not write", async () => {
    const { unlinkCommand } = await import("../../../../cli/commands/unlink/command.ts");
    await withStaleLinkedDir(async (projectDir) => {
      await Deno.writeTextFile(
        join(projectDir, "veryfront.json"),
        `${JSON.stringify({ projectSlug: "other-app", apiUrl: API_URL }, null, 2)}\n`,
      );
      const receipt = await readPushReceipt(projectDir);

      assertEquals(await unlinkCommand({ projectDir }), {
        unlinked: true,
        projectId: "project-gone",
        projectSlug: "gone-app",
        linkFile: ".veryfront/project.json",
        keptProjectSlug: "other-app",
        keptProjectSource: "veryfront.json",
      });
      assertEquals(await readProjectLink(projectDir), null);
      assertEquals(await readJson(join(projectDir, "veryfront.json")), {
        projectSlug: "other-app",
        apiUrl: API_URL,
      });
      assertEquals(await readPushReceipt(projectDir), receipt);
    });
  });

  it("keeps the push receipt while veryfront.config.ts still names a project", async () => {
    const { unlinkCommand } = await import("../../../../cli/commands/unlink/command.ts");
    await withStaleLinkedDir(async (projectDir) => {
      await Deno.writeTextFile(
        join(projectDir, "veryfront.config.ts"),
        'export default { projectSlug: "config-app" };\n',
      );
      const receipt = await readPushReceipt(projectDir);

      assertEquals(await unlinkCommand({ projectDir }), {
        unlinked: true,
        projectId: "project-gone",
        projectSlug: "gone-app",
        linkFile: ".veryfront/project.json",
        keptProjectSlug: "config-app",
        keptProjectSource: "veryfront.config.ts",
      });
      assertEquals(await readProjectLink(projectDir), null);
      assertEquals(await readPushReceipt(projectDir), receipt);
    });
  });

  it("keeps the push receipt while the environment still names a project", async () => {
    const { unlinkCommand } = await import("../../../../cli/commands/unlink/command.ts");
    await withStaleLinkedDir(async (projectDir) => {
      Deno.env.set("VERYFRONT_PROJECT_SLUG", "env-app");
      _resetEnvironmentConfig();
      const receipt = await readPushReceipt(projectDir);

      assertEquals(await unlinkCommand({ projectDir }), {
        unlinked: true,
        projectId: "project-gone",
        projectSlug: "gone-app",
        linkFile: ".veryfront/project.json",
        keptProjectSlug: "env-app",
        keptProjectSource: "VERYFRONT_PROJECT_SLUG",
      });
      assertEquals(await readProjectLink(projectDir), null);
      assertEquals(await readPushReceipt(projectDir), receipt);
    });
  });

  it("keeps the push receipt while a tenant variable still names a project", async () => {
    const { unlinkCommand } = await import("../../../../cli/commands/unlink/command.ts");
    await withStaleLinkedDir(async (projectDir) => {
      Deno.env.set("TENANT_PROJECT_SLUG", "tenant-app");
      _resetEnvironmentConfig();
      const receipt = await readPushReceipt(projectDir);

      const result = await unlinkCommand({ projectDir });
      assertEquals(result.keptProjectSlug, "tenant-app");
      assertEquals(result.keptProjectSource, "TENANT_PROJECT_SLUG");
      assertEquals(await readPushReceipt(projectDir), receipt);
    });
  });

  it("removes an unreadable link and keeps veryfront.json and the push receipt together", async () => {
    const { unlinkCommand } = await import("../../../../cli/commands/unlink/command.ts");
    await withStaleLinkedDir(async (projectDir) => {
      await Deno.writeTextFile(join(projectDir, ".veryfront", "project.json"), "{ not json");
      await assertRejects(() => readProjectLink(projectDir), Error, "veryfront unlink");
      const receipt = await readPushReceipt(projectDir);

      assertEquals(await unlinkCommand({ projectDir }), {
        unlinked: true,
        linkFile: ".veryfront/project.json",
        keptProjectSlug: "gone-app",
        keptProjectSource: "veryfront.json",
      });
      assertEquals(await readProjectLink(projectDir), null);
      assertEquals(await readPushReceipt(projectDir), receipt);
      assertEquals(await readJson(join(projectDir, "veryfront.json")), {
        apiUrl: API_URL,
        projectSlug: "gone-app",
      });
    });
  });

  it("removes an unreadable link and its push receipt when veryfront.json names no project", async () => {
    const { unlinkCommand } = await import("../../../../cli/commands/unlink/command.ts");
    await withStaleLinkedDir(async (projectDir) => {
      await Deno.writeTextFile(join(projectDir, ".veryfront", "project.json"), "{ not json");
      await Deno.writeTextFile(
        join(projectDir, "veryfront.json"),
        `${JSON.stringify({ apiUrl: API_URL }, null, 2)}\n`,
      );

      assertEquals(await unlinkCommand({ projectDir }), {
        unlinked: true,
        linkFile: ".veryfront/project.json",
      });
      assertEquals(await readProjectLink(projectDir), null);
      assertEquals(await readPushReceipt(projectDir), null);
    });
  });

  it("changes nothing for an unreadable link when veryfront.json cannot be read", async () => {
    const { unlinkCommand } = await import("../../../../cli/commands/unlink/command.ts");
    await withStaleLinkedDir(async (projectDir) => {
      await Deno.writeTextFile(join(projectDir, ".veryfront", "project.json"), "{ not json");
      await Deno.writeTextFile(join(projectDir, "veryfront.json"), "{ also not json");
      const receipt = await readPushReceipt(projectDir);

      await assertRejects(() => unlinkCommand({ projectDir }));
      assertEquals(
        await Deno.readTextFile(join(projectDir, ".veryfront", "project.json")),
        "{ not json",
      );
      assertEquals(await readPushReceipt(projectDir), receipt);
    });
  });

  it("is the stale-link remedy for a new project, and whoami no longer is", () => {
    const suggestion = PROJECT_LINK_STALE.create({ detail: "gone" }).suggestion ?? "";
    assertStringIncludes(suggestion, "veryfront link <slug>");
    assertStringIncludes(suggestion, "veryfront unlink");
    assertEquals(suggestion.includes("whoami"), false);
    assertEquals(suggestion.includes("veryfront up"), false);
  });
});

describe("the account a project link records", () => {
  it("is kept when the link is rewritten for the same project, and read from older links", async () => {
    await withStaleLinkedDir(async (projectDir) => {
      // A link written before the field existed still reads.
      assertEquals(await readProjectLink(projectDir), STALE_LINK);

      await writeProjectLink(projectDir, {
        controlPlane: API_URL,
        projectId: "project-gone",
        projectSlug: "gone-app",
        accountId: "account-a",
      });
      await writeProjectLink(projectDir, {
        controlPlane: API_URL,
        projectId: "project-gone",
        projectSlug: "gone-app-renamed",
      });
      assertEquals((await readProjectLink(projectDir))?.accountId, "account-a");

      await writeProjectLink(projectDir, {
        controlPlane: API_URL,
        projectId: "project-other",
        projectSlug: "other-app",
      });
      assertEquals((await readProjectLink(projectDir))?.accountId, undefined);
    });
  });
});

describe("push with a stale project link", () => {
  it("says another account made the link, without naming either account", async () => {
    await withStaleLinkedDir(async (projectDir) => {
      const error = await withMockFetch(
        accountFetch(),
        () => assertRejects(() => pushCommand({ projectDir, quiet: true }), VeryfrontError),
      );

      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "project-link-stale");
      assertStringIncludes(error.detail ?? "", "made by an account other than the one");
      assertStringIncludes(error.detail ?? "", "veryfront whoami");
      assertNamesNoAccount(error);
    }, { ...STALE_LINK, accountId: "account-a" });
  });

  it("says the project is gone when the signed-in account made the link", async () => {
    await withStaleLinkedDir(async (projectDir) => {
      const error = await withMockFetch(
        accountFetch(),
        () => assertRejects(() => pushCommand({ projectDir, quiet: true }), VeryfrontError),
      );

      assertEquals(error.slug, "project-link-stale");
      assertStringIncludes(error.detail ?? "", "made by the account you are logged in as");
      assertStringIncludes(error.detail ?? "", "deleted or this account can no longer see it");
      assertNamesNoAccount(error);
    }, { ...STALE_LINK, accountId: SIGNED_IN.id });
  });

  it("names both causes for a link that recorded no account", async () => {
    await withStaleLinkedDir(async (projectDir) => {
      const error = await withMockFetch(
        accountFetch(),
        () => assertRejects(() => pushCommand({ projectDir, quiet: true }), VeryfrontError),
      );

      assertEquals(error.slug, "project-link-stale");
      assertStringIncludes(error.detail ?? "", "may have been deleted, or it may belong to");
      assertNamesNoAccount(error);
    });
  });

  it("links an existing project when asked, then pushes to it", async () => {
    await withStaleLinkedDir(async (projectDir) => {
      const requests: string[] = [];
      const { questions, recovery } = terminal(["e", "live-app"]);

      const error = await withMockFetch(
        accountFetch(requests),
        () => assertRejects(() => pushCommand({ projectDir, staleLinkRecovery: recovery })),
      );

      assertEquals(questions.length, 2);
      assertEquals(await readProjectLink(projectDir), {
        version: 1,
        controlPlane: API_URL,
        projectId: "project-live",
        projectSlug: "live-app",
        requiresPush: true,
        accountId: SIGNED_IN.id,
      });
      // The second run reached live-app, whose file listing ends this test.
      assertEquals(error instanceof VeryfrontError && error.slug === "project-link-stale", false);
      assertEquals(requests.includes("GET /projects/project-live/files"), true);
      assertEquals(requests.filter((request) => !request.startsWith("GET ")), []);
    });
  });

  it("removes the link when asked for a new project, and asks again before creating one", async () => {
    await withStaleLinkedDir(async (projectDir) => {
      const requests: string[] = [];
      const { recovery } = terminal(["n"]);
      const offered: string[] = [];

      const error = await withMockFetch(accountFetch(requests), () =>
        assertRejects(
          () =>
            pushCommand({
              projectDir,
              staleLinkRecovery: recovery,
              inferredProject: (choice) => {
                offered.push(choice.slug);
                return Promise.resolve(false);
              },
            }),
          VeryfrontError,
        ));

      assertEquals(error.slug, "invalid-argument");
      assertEquals(offered, ["local-app"]);
      assertEquals(await readProjectLink(projectDir), null);
      assertEquals(await readJson(join(projectDir, "veryfront.json")), { apiUrl: API_URL });
      assertEquals(requests.includes("POST /projects"), false);
    });
  });

  for (
    const [name, options] of [
      ["--quiet", { quiet: true }],
      ["--dry-run", { dryRun: true }],
      ["--json", {}],
      ["--force", { force: true }],
    ] as const
  ) {
    it(`fails with the classified error and does not ask with ${name}`, async () => {
      await withStaleLinkedDir(async (projectDir) => {
        if (name === "--json") setJsonMode(true);
        const { questions, recovery } = terminal(["n"]);

        const error = await withMockFetch(accountFetch(), () =>
          assertRejects(
            () => pushCommand({ projectDir, ...options, staleLinkRecovery: recovery }),
            VeryfrontError,
          ));

        assertEquals(error.slug, "project-link-stale");
        assertEquals(questions, []);
        assertEquals(await readProjectLink(projectDir), STALE_LINK);
      });
    });
  }

  it("creates the project its suggestion names for a run without a terminal", async () => {
    await withStaleLinkedDir(async (projectDir) => {
      const stale = await withMockFetch(accountFetch(), () =>
        assertRejects(
          () => pushCommand({ projectDir, staleLinkRecovery: false }),
          VeryfrontError,
        ));
      assertStringIncludes(stale.suggestion ?? "", "veryfront push --project <new-slug>");

      const { unlinkCommand } = await import("../../../../cli/commands/unlink/command.ts");
      assertEquals((await unlinkCommand({ projectDir })).unlinked, true);

      const requests: string[] = [];
      const known = accountFetch(requests);
      const creating = ((input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        if (request.method === "POST" && url.pathname === "/projects") {
          requests.push("POST /projects");
          return Promise.resolve(Response.json({ id: "project-new" }));
        }
        if (url.pathname.startsWith("/projects/project-new/")) {
          requests.push(`${request.method} ${url.pathname}`);
          return Promise.resolve(Response.json({ error: "forbidden" }, { status: 403 }));
        }
        return known(input, init);
      }) as typeof fetch;

      const error = await withMockFetch(creating, () =>
        assertRejects(() =>
          pushCommand({
            projectDir,
            projectSlug: "new-app",
            quiet: true,
            staleLinkRecovery: false,
          })
        ));

      // With the link gone, the run created the project it was given without asking.
      assertEquals(error instanceof VeryfrontError && error.slug === "project-link-stale", false);
      assertEquals(requests.slice(0, 2), ["GET /projects/new-app", "POST /projects"]);
    });
  });

  it("fails with the classified error and does not ask without a terminal", async () => {
    await withStaleLinkedDir(async (projectDir) => {
      const { questions, recovery } = terminal(["n"]);

      const error = await withMockFetch(accountFetch(), () =>
        assertRejects(
          () =>
            pushCommand({
              projectDir,
              staleLinkRecovery: { ...recovery, canPrompt: () => false },
            }),
          VeryfrontError,
        ));

      assertEquals(error.slug, "project-link-stale");
      assertEquals(questions, []);
      assertEquals(await readProjectLink(projectDir), STALE_LINK);
    });
  });
});

describe("deploy with a stale project link", () => {
  it("says another account made the link, without naming either account", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createUnlinkedPushedProject();
      await writeProjectLink(projectDir, {
        controlPlane: CONTROL_PLANE,
        projectId: "project-gone",
        projectSlug: "gone-app",
        accountId: "account-a",
      });
      const controlPlane = Object.assign(new InMemoryDeployControlPlane(), {
        getSignedInAccount: () => Promise.resolve(SIGNED_IN),
      });
      controlPlane.getProjectError = Object.assign(new Error("API request failed: 404"), {
        status: 404,
      });
      try {
        const error = await assertRejects(
          () =>
            createDeployProject({ controlPlaneFactory: () => controlPlane }).execute({
              projectDir,
              environment: "production",
              mode: "dry-run",
              source: { kind: "already-pushed" },
            }),
          VeryfrontError,
        );

        assertEquals(error.slug, "project-link-stale");
        assertStringIncludes(error.detail ?? "", "made by an account other than the one");
        assertNamesNoAccount(error);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });
});
