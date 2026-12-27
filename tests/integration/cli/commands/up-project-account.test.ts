/**
 * `veryfront up` and the account of the project it pushes to
 * (veryfront-issue-inbox#5667): a credential in several accounts reaches every
 * account's projects by slug, so `up` names the account it targets and never
 * pushes into another account's project unasked, not even with --force.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { createTestEnvironmentConfig } from "#veryfront/config/environment-config.ts";
import { join } from "veryfront/internal/platform/path";
import { parseUpArgs, upCommand } from "../../../../cli/commands/up/index.ts";
import { resetInteractiveMode, setNonInteractive } from "../../../../cli/shared/interactive.ts";
import { stripAnsi } from "../../../../cli/ui/ansi.ts";
import { setLoggerPreset } from "#cli/logger-config";
import type {
  DeployProject,
  DeployProjectOutcome,
  DeployProjectRequest,
} from "../../../../cli/shared/deployment/deploy-project.ts";
import { INVALID_ARGUMENT, VeryfrontError } from "veryfront/errors";

const OWN_ACCOUNT = {
  id: "11111111-1111-4111-8111-111111111111",
  slug: "showcase",
  name: "Showcase",
  kind: "personal",
  membership: { role: "owner" },
};
const OTHER_ACCOUNT = {
  id: "22222222-2222-4222-8222-222222222222",
  slug: "kentaro",
  name: "Kentaro Wakayama",
  kind: "personal",
  membership: { role: "developer" },
};

const SHARED_SLUG = "agentic-email-processing-outlook";

const LIVE_OUTCOME: DeployProjectOutcome = {
  kind: "live-source",
  result: {
    projectId: "project-other",
    projectSlug: SHARED_SLUG,
    environment: "preview",
    environmentId: "environment-1",
    url: "https://preview.example.test",
    urlVerification: "responded",
    sourceMatch: "unavailable",
    protected: false,
    commitSha: null,
    sourceDigest: "sha256:x",
    controlPlane: "https://auth.example.test",
    branch: "main",
  },
};

const DRY_RUN_OUTCOME: DeployProjectOutcome = {
  kind: "dry-run",
  plan: {
    branch: "main",
    projectId: "project-other",
    projectSlug: SHARED_SLUG,
    environment: "preview",
    environmentId: "environment-1",
    controlPlane: "https://auth.example.test",
    plannedActions: ["push-source"],
  },
};

function recordingDeployProject(outcome: DeployProjectOutcome): {
  deployProject: DeployProject;
  requests: DeployProjectRequest[];
} {
  const requests: DeployProjectRequest[] = [];
  return {
    requests,
    deployProject: {
      execute(request) {
        requests.push(request);
        return Promise.resolve(outcome);
      },
    },
  };
}

/** The API a key in two accounts sees: the slug names a project in the other one. */
function twoAccountApi(projectAccount = OTHER_ACCOUNT): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (request.method !== "GET") {
      throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
    }
    if (url.pathname === "/me") {
      return Promise.resolve(Response.json({ id: "user-1", email: "dev@example.com" }));
    }
    if (url.pathname === "/accounts") {
      const slug = url.searchParams.get("slug");
      const accounts = [OWN_ACCOUNT, OTHER_ACCOUNT];
      return Promise.resolve(Response.json({
        data: slug ? accounts.filter((account) => account.slug === slug) : accounts,
      }));
    }
    if (url.pathname === `/projects/${SHARED_SLUG}`) {
      return Promise.resolve(Response.json({
        id: "project-other",
        slug: SHARED_SLUG,
        account_id: projectAccount.id,
        account_name: projectAccount.name,
      }));
    }
    throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
  }) as typeof fetch;
}

function slugEnv(homeDir: string) {
  return createTestEnvironmentConfig({
    apiBaseUrl: "https://auth.example.test",
    apiToken: "session-token",
    projectSlug: SHARED_SLUG,
    homeDir,
    xdgConfigHome: homeDir,
  });
}

function withProjectDir(run: (projectDir: string) => Promise<void>): Promise<void> {
  return withTempDir(async (projectDir) => {
    await Deno.writeTextFile(join(projectDir, "package.json"), "{}");
    try {
      await run(projectDir);
    } finally {
      resetInteractiveMode();
    }
  });
}

async function captureConsole<T>(run: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const originalWarn = console.warn;
  const record = (...args: unknown[]) => lines.push(stripAnsi(args.map(String).join(" ")));
  console.log = record;
  console.error = record;
  console.warn = record;
  setLoggerPreset("cli");
  try {
    return { result: await run(), lines };
  } finally {
    setLoggerPreset("server");
    console.log = originalLog;
    console.error = originalError;
    console.warn = originalWarn;
  }
}

async function rejection(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("Expected the command to reject");
}

describe("up: the account of the project it pushes to", () => {
  it("parses --account", () => {
    const parsed = parseUpArgs({ _: ["up"], account: "kentaro" });
    assertEquals(parsed.success, true);
    if (parsed.success) assertEquals(parsed.data.account, "kentaro");
  });

  it("refuses to push to a slug in another account without a terminal, even with --force", async () => {
    await withProjectDir(async (projectDir) => {
      const { deployProject, requests } = recordingDeployProject(LIVE_OUTCOME);
      setNonInteractive(true);

      const error = await rejection(() =>
        captureConsole(() =>
          withMockFetch(
            twoAccountApi(),
            () => upCommand({ projectDir, force: true }, slugEnv(projectDir), { deployProject }),
          )
        )
      );

      assertEquals(requests, [], "nothing may be pushed");
      assertEquals(error instanceof VeryfrontError, true, String(error));
      const refused = error as VeryfrontError;
      assertEquals(refused.slug, INVALID_ARGUMENT.slug);
      assertStringIncludes(refused.detail ?? "", '"Kentaro Wakayama"');
      assertStringIncludes(refused.detail ?? "", "--account");
    });
  });

  it("asks before pushing to a slug in another account, even with --force", async () => {
    await withProjectDir(async (projectDir) => {
      const { deployProject, requests } = recordingDeployProject(LIVE_OUTCOME);
      const questions: string[] = [];

      const error = await rejection(() =>
        captureConsole(() =>
          withMockFetch(
            twoAccountApi(),
            () =>
              upCommand({ projectDir, force: true }, slugEnv(projectDir), {
                deployProject,
                canPrompt: () => true,
                prompt: (question) => {
                  questions.push(question);
                  return Promise.resolve("n");
                },
              }),
          )
        )
      );

      assertEquals(questions.length, 1);
      assertStringIncludes(questions[0]!, '"Kentaro Wakayama"');
      assertEquals(requests, []);
      assertEquals((error as VeryfrontError).slug, INVALID_ARGUMENT.slug);
    });
  });

  it("pushes after a person says yes", async () => {
    await withProjectDir(async (projectDir) => {
      const { deployProject, requests } = recordingDeployProject(LIVE_OUTCOME);
      await captureConsole(() =>
        withMockFetch(twoAccountApi(), () =>
          upCommand({ projectDir }, slugEnv(projectDir), {
            deployProject,
            canPrompt: () => true,
            prompt: () => Promise.resolve("y"),
          }))
      );
      assertEquals(requests.length, 1);
    });
  });

  it("pushes without asking when --account names the project's account", async () => {
    await withProjectDir(async (projectDir) => {
      const { deployProject, requests } = recordingDeployProject(LIVE_OUTCOME);
      setNonInteractive(true);
      const { lines } = await captureConsole(() =>
        withMockFetch(
          twoAccountApi(),
          () =>
            upCommand({ projectDir, account: "kentaro" }, slugEnv(projectDir), { deployProject }),
        )
      );
      assertEquals(requests.length, 1);
      assertEquals(
        lines.some((line) => line.includes('"Kentaro Wakayama"')),
        true,
        lines.join("\n"),
      );
    });
  });

  it("accepts the project's account id as --account without listing accounts", async () => {
    await withProjectDir(async (projectDir) => {
      const { deployProject, requests } = recordingDeployProject(LIVE_OUTCOME);
      const base = twoAccountApi();
      const accountReads: string[] = [];
      setNonInteractive(true);
      await captureConsole(() =>
        withMockFetch(
          ((input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            if (new URL(request.url).pathname === "/accounts") accountReads.push(request.url);
            return base(request);
          }) as typeof fetch,
          () =>
            upCommand({ projectDir, account: OTHER_ACCOUNT.id }, slugEnv(projectDir), {
              deployProject,
            }),
        )
      );
      assertEquals(requests.length, 1);
      assertEquals(accountReads, []);
    });
  });

  it("refuses an --account that is not the project's account", async () => {
    await withProjectDir(async (projectDir) => {
      const { deployProject, requests } = recordingDeployProject(LIVE_OUTCOME);
      setNonInteractive(true);
      const error = await rejection(() =>
        captureConsole(() =>
          withMockFetch(
            twoAccountApi(),
            () =>
              upCommand({ projectDir, account: "showcase" }, slugEnv(projectDir), {
                deployProject,
              }),
          )
        )
      );
      assertEquals(requests, []);
      assertEquals((error as VeryfrontError).slug, INVALID_ARGUMENT.slug);
    });
  });

  it("names the other account in a dry run and says the real run would ask", async () => {
    await withProjectDir(async (projectDir) => {
      const { deployProject } = recordingDeployProject(DRY_RUN_OUTCOME);
      setNonInteractive(true);
      const { lines } = await captureConsole(() =>
        withMockFetch(
          twoAccountApi(),
          () => upCommand({ projectDir, dryRun: true }, slugEnv(projectDir), { deployProject }),
        )
      );
      const output = lines.join("\n");
      assertStringIncludes(output, '"Kentaro Wakayama"');
      assertStringIncludes(output, "--account");
      assertStringIncludes(output, "Dry run complete");
    });
  });

  it("pushes to a project in the caller's own account without asking, and names it", async () => {
    await withProjectDir(async (projectDir) => {
      const { deployProject, requests } = recordingDeployProject(LIVE_OUTCOME);
      setNonInteractive(true);
      const { lines } = await captureConsole(() =>
        withMockFetch(
          twoAccountApi(OWN_ACCOUNT),
          () => upCommand({ projectDir, force: true }, slugEnv(projectDir), { deployProject }),
        )
      );
      assertEquals(requests.length, 1);
      assertEquals(lines.some((line) => line.includes('"Showcase"')), true, lines.join("\n"));
    });
  });
});
