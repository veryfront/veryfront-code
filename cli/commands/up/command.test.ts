import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import {
  _resetEnvironmentConfig,
  createTestEnvironmentConfig,
} from "#veryfront/config/environment-config.ts";
import { join } from "veryfront/platform/path";
import { parseUpArgs, UpArgsSchema, upCommand } from "./index.ts";
import type { ParsedArgs } from "#cli/shared/types";
import { normalizeProjectSlug } from "#cli/shared/slug";
import { capitalizeSeparatedWords } from "veryfront/utils/case-utils";
import { resetInteractiveMode, setNonInteractive } from "../../shared/interactive.ts";
import { createErrorEnvelope, formatJsonOutput, setJsonMode } from "../../shared/json-output.ts";
import { classifyCliError, safeJsonErrorContext } from "../../router.ts";
import { stripAnsi } from "../../ui/ansi.ts";
import { setLoggerPreset } from "#cli/logger-config";
import type {
  DeployEvent,
  DeployPlan,
  DeployProject,
  DeployProjectOutcome,
  DeployProjectRequest,
} from "../../shared/deployment/deploy-project.ts";
import type { LiveSourceResult } from "../../shared/deployment/result.ts";
import { DEPLOYMENT_ERROR, PREVIEW_DEPLOYMENT_NOT_ALLOWED, VeryfrontError } from "veryfront/errors";

function createArgs(flags: Record<string, unknown> = {}): ParsedArgs {
  return { _: ["up"], ...flags };
}

function assertSuccess<T extends { success: boolean; data?: unknown }>(
  result: T,
): asserts result is T & { success: true; data: NonNullable<T["data"]> } {
  assertEquals(result.success, true);
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    Deno.env.delete(name);
    return;
  }
  Deno.env.set(name, value);
}

class ExitSentinel extends Error {
  constructor(readonly code: number) {
    super(`exit(${code})`);
  }
}

async function captureExit(run: () => Promise<void>): Promise<number> {
  const originalExit = Deno.exit;
  // deno-lint-ignore no-explicit-any
  (Deno as any).exit = (code = 0) => {
    throw new ExitSentinel(code);
  };

  try {
    await run();
    throw new Error("Expected command to exit");
  } catch (error) {
    if (error instanceof ExitSentinel) return error.code;
    throw error;
  } finally {
    // deno-lint-ignore no-explicit-any
    (Deno as any).exit = originalExit;
  }
}

async function rejectExit(run: () => Promise<void>): Promise<void> {
  const originalExit = Deno.exit;
  // deno-lint-ignore no-explicit-any
  (Deno as any).exit = (code = 0) => {
    throw new ExitSentinel(code);
  };

  try {
    await run();
  } catch (error) {
    if (error instanceof ExitSentinel) {
      throw new Error(`Command exited unexpectedly with code ${error.code}`);
    }
    throw error;
  } finally {
    // deno-lint-ignore no-explicit-any
    (Deno as any).exit = originalExit;
  }
}

async function captureLog<T>(run: () => Promise<T>): Promise<{ result: T; output: string[] }> {
  const output: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    output.push(args.map(String).join(" "));
  };
  try {
    return { result: await run(), output };
  } finally {
    console.log = originalLog;
  }
}

/**
 * Everything a human sees, in order, across both console streams.
 *
 * Spinner frames land on stderr and results on stdout, so a test that reads
 * only `console.log` cannot tell whether the run narrated something it never
 * did. The logger runs under the same "cli" preset `cli/main.ts` installs, so
 * a captured line is byte-for-byte the line a user reads.
 */
async function captureConsole<T>(
  run: () => Promise<T>,
): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const record = (...args: unknown[]) => {
    lines.push(stripAnsi(args.map(String).join(" ")));
  };
  console.log = record;
  console.error = record;
  setLoggerPreset("cli");
  try {
    return { result: await run(), lines };
  } finally {
    setLoggerPreset("server");
    console.log = originalLog;
    console.error = originalError;
  }
}

/** Deploy Execution recorded, never executed: what did `up` ask deploy to do? */
function recordingDeployProject(
  outcome: DeployProjectOutcome,
  events: DeployEvent[] = [],
): { deployProject: DeployProject; requests: DeployProjectRequest[] } {
  const requests: DeployProjectRequest[] = [];
  return {
    requests,
    deployProject: {
      async execute(request, observer) {
        requests.push(request);
        for (const event of events) await observer?.onEvent(event);
        return outcome;
      },
    },
  };
}

/**
 * A verified Preview whose URL shares no pattern with the preview hostname
 * `up` used to rebuild locally, so tests can tell the two apart.
 */
const VERIFIED_RESULT: LiveSourceResult = {
  projectId: "project-verified",
  projectSlug: "verified-slug",
  environment: "preview",
  environmentId: "environment-1",
  url: "https://verified.example.test/dashboard",
  urlVerification: "responded",
  sourceMatch: "unavailable",
  protected: false,
  commitSha: "a".repeat(40),
  sourceDigest: "sha256:verified",
  controlPlane: "https://control.example.test/api",
  branch: "main",
};

const VERIFIED_OUTCOME: DeployProjectOutcome = { kind: "live-source", result: VERIFIED_RESULT };

function dryRunOutcome(overrides: Partial<DeployPlan> = {}): DeployProjectOutcome {
  return {
    kind: "dry-run",
    plan: {
      branch: "main",
      projectId: "project-verified",
      projectSlug: "verified-slug",
      environment: "preview",
      environmentId: "environment-1",
      controlPlane: "https://control.example.test/api",
      plannedActions: ["push-source"],
      ...overrides,
    },
  };
}

function identityResponse(): Response {
  return Response.json({ id: "user-1", email: "dev@example.com" });
}

const OWN_ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";

/**
 * Fetch stub for the cases whose only legitimate calls are the auth check and
 * the account check of the linked project.
 *
 * Everything else rejects: with Deploy Execution injected, up should reach the
 * network for nothing but `GET /me` and the project's account, and a stub
 * that answers anything would hide the day up starts calling the control
 * plane again.
 */
function authCheckOnlyFetch(): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/me") {
      return Promise.resolve(identityResponse());
    }
    if (request.method === "GET" && url.pathname === "/accounts") {
      return Promise.resolve(Response.json({
        data: [{
          id: OWN_ACCOUNT_ID,
          slug: "dev",
          name: "Dev",
          kind: "personal",
          membership: { role: "owner" },
        }],
      }));
    }
    if (request.method === "GET" && url.pathname === "/projects/linked-up") {
      return Promise.resolve(Response.json({
        id: "project-linked",
        slug: "linked-up",
        account_id: OWN_ACCOUNT_ID,
        account_name: "Dev",
      }));
    }
    throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
  }) as typeof fetch;
}

async function createLinkedProjectDir(): Promise<string> {
  const projectDir = await Deno.makeTempDir();
  await Deno.writeTextFile(join(projectDir, "package.json"), "{}");
  await Deno.writeTextFile(
    join(projectDir, "veryfront.json"),
    `${JSON.stringify({ projectSlug: "linked-up" }, null, 2)}\n`,
  );
  return projectDir;
}

function authenticatedEnv(homeDir: string) {
  return createTestEnvironmentConfig({
    apiBaseUrl: "https://auth.example.test",
    apiToken: "session-token",
    homeDir,
    xdgConfigHome: homeDir,
  });
}

describe("Up Command", () => {
  describe("UpArgsSchema", () => {
    it("should have correct defaults", () => {
      const result = UpArgsSchema.parse({});
      assertEquals(result.force, false);
      assertEquals(result.dryRun, false);
    });

    it("should accept force option", () => {
      const result = UpArgsSchema.parse({ force: true });
      assertEquals(result.force, true);
    });

    it("should accept dryRun option", () => {
      const result = UpArgsSchema.parse({ dryRun: true });
      assertEquals(result.dryRun, true);
    });
  });

  describe("parseUpArgs", () => {
    it("should parse empty args with defaults", () => {
      const result = parseUpArgs(createArgs());
      assertSuccess(result);
      assertEquals(result.data.force, false);
      assertEquals(result.data.dryRun, false);
    });

    it("should parse --force flag", () => {
      const result = parseUpArgs(createArgs({ force: true }));
      assertSuccess(result);
      assertEquals(result.data.force, true);
    });

    it("should parse -f short flag", () => {
      const result = parseUpArgs(createArgs({ f: true }));
      assertSuccess(result);
      assertEquals(result.data.force, true);
    });

    it("should parse --dry-run flag", () => {
      const result = parseUpArgs(createArgs({ "dry-run": true }));
      assertSuccess(result);
      assertEquals(result.data.dryRun, true);
    });

    it("should parse --adopt-new-deps and leave it off by default", () => {
      const optedIn = parseUpArgs(createArgs({ "adopt-new-deps": true }));
      assertSuccess(optedIn);
      assertEquals(optedIn.data.adoptNewDeps, true);

      const byDefault = parseUpArgs(createArgs());
      assertSuccess(byDefault);
      assertEquals(byDefault.data.adoptNewDeps, false, "refusing stays the default");
    });

    it("should parse --name as the name of the project up creates", () => {
      const result = parseUpArgs(createArgs({ name: "Support Desk" }));
      assertSuccess(result);
      assertEquals(result.data.name, "Support Desk", "the name is kept as typed");
    });

    it("should leave --name unset when the flag is absent", () => {
      const result = parseUpArgs(createArgs());
      assertSuccess(result);
      assertEquals(result.data.name, undefined, "the folder name stays the default");
    });

    it("should reject a --name that cannot produce a project slug", () => {
      for (const name of ["", "   ", "!!!", "---"]) {
        const result = parseUpArgs(createArgs({ name }));
        assertEquals(result.success, false, `--name ${JSON.stringify(name)} is rejected`);
        if (result.success) continue;
        assertStringIncludes(
          result.error.message,
          "--name must contain at least one letter (a to z) or digit",
          `--name ${JSON.stringify(name)} names the rule`,
        );
      }
    });

    it("should parse multiple flags", () => {
      const result = parseUpArgs(createArgs({ force: true, "dry-run": true }));
      assertSuccess(result);
      assertEquals(result.data.force, true);
      assertEquals(result.data.dryRun, true);
    });
  });

  describe("upCommand", () => {
    it("authenticates with shell credentials for the explicit project directory", async () => {
      const projectDir = await Deno.makeTempDir();
      const authHome = await Deno.makeTempDir();
      const { deployProject, requests } = recordingDeployProject(VERIFIED_OUTCOME);
      let requestedUrl = "";
      let requestedAuth = "";

      try {
        setNonInteractive(true);
        await Deno.writeTextFile(join(projectDir, "package.json"), "{}\n");
        await Deno.writeTextFile(
          join(projectDir, "veryfront.json"),
          `${
            JSON.stringify(
              {
                projectSlug: "target-project",
                apiUrl: "https://target-control.example.test/api",
              },
              null,
              2,
            )
          }\n`,
        );
        const env = createTestEnvironmentConfig({
          apiToken: "target-shell-token",
          apiUrl: "https://target-control.example.test/api",
          homeDir: authHome,
          xdgConfigHome: authHome,
        });

        await withMockFetch(
          ((input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            if (new URL(request.url).pathname.endsWith("/me")) {
              requestedUrl = request.url;
              requestedAuth = request.headers.get("Authorization") ?? "";
            }
            return Promise.resolve(identityResponse());
          }) as typeof fetch,
          () => rejectExit(() => upCommand({ projectDir }, env, { deployProject })),
        );

        assertEquals(requestedUrl, "https://target-control.example.test/api/me");
        assertEquals(requestedAuth, "Bearer target-shell-token");
        assertEquals(requests.length, 1);
        assertEquals(requests[0]?.projectDir, projectDir);
      } finally {
        resetInteractiveMode();
        await Deno.remove(projectDir, { recursive: true });
        await Deno.remove(authHome, { recursive: true });
      }
    });

    it("exits nonzero after an unauthenticated JSON result", async () => {
      const tempDir = await Deno.makeTempDir();

      try {
        setJsonMode(true);
        const env = createTestEnvironmentConfig({
          apiToken: undefined,
          homeDir: tempDir,
          xdgConfigHome: tempDir,
        });

        const { result: exitCode, output } = await captureLog(() =>
          captureExit(() => upCommand({ projectDir: tempDir }, env))
        );

        assertEquals(exitCode, 1);
        assertEquals(output.length, 1);
        assertEquals(JSON.parse(output[0]!), {
          type: "result",
          success: false,
          error: "Not authenticated. Set VERYFRONT_API_KEY or run veryfront login.",
          errorDetails: {
            code: "RUNTIME_ERROR",
            slug: "authentication-required",
            message: "Not authenticated. Set VERYFRONT_API_KEY or run veryfront login.",
          },
        });
      } finally {
        setJsonMode(false);
        await Deno.remove(tempDir, { recursive: true });
      }
    });

    it("exits nonzero after an empty-folder JSON result", async () => {
      const tempDir = await Deno.makeTempDir();
      const { deployProject, requests } = recordingDeployProject(VERIFIED_OUTCOME);

      try {
        setJsonMode(true);
        const env = authenticatedEnv(tempDir);

        const { result: exitCode, output } = await captureLog(() =>
          withMockFetch(
            authCheckOnlyFetch(),
            () => captureExit(() => upCommand({ projectDir: tempDir }, env, { deployProject })),
          )
        );

        assertEquals(exitCode, 1);
        assertEquals(requests, []);
        assertEquals(output.length, 1);
        assertEquals(JSON.parse(output[0]!), {
          type: "result",
          success: false,
          error: "This folder is empty. Add project files or run veryfront init.",
          errorDetails: {
            code: "RUNTIME_ERROR",
            slug: "project-source-empty",
            message: "This folder is empty. Add project files or run veryfront init.",
          },
        });
      } finally {
        setJsonMode(false);
        await Deno.remove(tempDir, { recursive: true });
      }
    });

    it("hands --adopt-new-deps to the refresh push through Deploy Execution", async () => {
      // up refreshes with a quiet push that cannot ask, so the opt-in is the
      // only way a dependency the resolver added or moved gets accepted here.
      const projectDir = await createLinkedProjectDir();
      const { deployProject, requests } = recordingDeployProject(VERIFIED_OUTCOME);

      try {
        setNonInteractive(true);
        await captureLog(() =>
          withMockFetch(
            authCheckOnlyFetch(),
            () =>
              upCommand({ projectDir, adoptNewDeps: true }, authenticatedEnv(projectDir), {
                deployProject,
              }),
          )
        );

        assertEquals(requests.map((request) => request.source), [{
          kind: "ensure-pushed",
          refreshStaleSource: true,
          adoptNewDeps: true,
        }]);
      } finally {
        setNonInteractive(false);
        await Deno.remove(projectDir, { recursive: true });
      }
    });

    it("asks Deploy Execution to publish main live on Preview, never to deploy it", async () => {
      const projectDir = await createLinkedProjectDir();
      const { deployProject, requests } = recordingDeployProject(VERIFIED_OUTCOME);

      try {
        setNonInteractive(true);
        const { output } = await captureLog(() =>
          withMockFetch(
            authCheckOnlyFetch(),
            () => upCommand({ projectDir }, authenticatedEnv(projectDir), { deployProject }),
          )
        );

        assertEquals(requests, [{
          projectDir,
          branch: "main",
          environment: "preview",
          publish: "live-source",
          mode: "apply",
          inferredProject: "create",
          source: { kind: "ensure-pushed", refreshStaleSource: true },
        }]);

        const lines = output.map(stripAnsi);
        assertEquals(lines.includes("  Preview: https://verified.example.test/dashboard"), true);
        assertEquals(
          lines.includes("  Studio:  https://veryfront.com/projects/verified-slug?branch=main"),
          true,
        );
        assertEquals(lines.includes("  Deploy:  veryfront deploy"), true);
        assertEquals(lines.includes("  ✓ Pushed verified-slug to Preview"), true);
        // A response from the Preview URL does not prove the new source is live,
        // so the output must not claim it.
        assertEquals(
          lines.includes("  Preview URL responds; new source may take a moment to appear."),
          true,
        );
        assertEquals(lines.some((line) => line.includes("is ready")), false);
        // The printed preview URL is the deployment that was verified, never a
        // hostname rebuilt from the local slug.
        assertEquals(lines.some((line) => line.includes("preview.veryfront.com")), false);
      } finally {
        resetInteractiveMode();
        await Deno.remove(projectDir, { recursive: true });
      }
    });

    it("reports the verified deployment URL as the single JSON result", async () => {
      const projectDir = await createLinkedProjectDir();
      const { deployProject, requests } = recordingDeployProject(VERIFIED_OUTCOME);

      try {
        setJsonMode(true);
        setNonInteractive(true);
        const { output } = await captureLog(() =>
          withMockFetch(
            authCheckOnlyFetch(),
            () => upCommand({ projectDir }, authenticatedEnv(projectDir), { deployProject }),
          )
        );

        assertEquals(requests.length, 1);
        assertEquals(output.length, 1);
        assertEquals(JSON.parse(output[0]!), {
          type: "result",
          success: true,
          data: {
            projectSlug: "verified-slug",
            account: { id: OWN_ACCOUNT_ID, name: "Dev" },
            dryRun: false,
            studioUrl: "https://veryfront.com/projects/verified-slug?branch=main",
            previewUrl: VERIFIED_RESULT.url,
            urlVerification: "responded",
            sourceMatch: "unavailable",
            warnings: [],
            nextCommand: "veryfront deploy",
          },
        });
      } finally {
        setJsonMode(false);
        resetInteractiveMode();
        await Deno.remove(projectDir, { recursive: true });
      }
    });

    it("says the Preview serves the pushed source only once that is confirmed", async () => {
      for (
        const [sourceMatch, expected] of [
          ["confirmed", "  Preview serves the pushed source."],
          [
            "unconfirmed",
            "  Preview URL responds, but the pushed source is not confirmed yet; it may take a moment to appear.",
          ],
        ] as const
      ) {
        const projectDir = await createLinkedProjectDir();
        const { deployProject } = recordingDeployProject({
          kind: "live-source",
          result: { ...VERIFIED_RESULT, protected: true, sourceMatch },
        });
        try {
          setNonInteractive(true);
          const { output } = await captureLog(() =>
            withMockFetch(
              authCheckOnlyFetch(),
              () => upCommand({ projectDir }, authenticatedEnv(projectDir), { deployProject }),
            )
          );

          const lines = output.map(stripAnsi);
          assertEquals(lines.includes(expected), true, sourceMatch);
          assertEquals(
            lines.includes("  Preview URL responds; new source may take a moment to appear."),
            false,
          );
        } finally {
          resetInteractiveMode();
          await Deno.remove(projectDir, { recursive: true });
        }
      }
    });

    it("reports a Preview only seen at its access gate in the JSON result", async () => {
      const projectDir = await createLinkedProjectDir();
      const gateWarning: DeployEvent = {
        kind: "warning",
        code: "environment-url-unverified",
        message:
          "Source pushed, but https://verified.example.test/dashboard was never observed serving this app: gated",
      };
      const { deployProject } = recordingDeployProject(
        { kind: "live-source", result: { ...VERIFIED_RESULT, urlVerification: "gated" } },
        [gateWarning],
      );

      try {
        setJsonMode(true);
        setNonInteractive(true);
        const { output } = await captureLog(() =>
          withMockFetch(
            authCheckOnlyFetch(),
            () => upCommand({ projectDir }, authenticatedEnv(projectDir), { deployProject }),
          )
        );

        assertEquals(output.length, 1);
        const result = JSON.parse(output[0]!);
        assertEquals(result.success, true);
        assertEquals(result.data.urlVerification, "gated");
        assertEquals(result.data.warnings, [{
          code: "environment-url-unverified",
          message: gateWarning.message,
        }]);
      } finally {
        setJsonMode(false);
        resetInteractiveMode();
        await Deno.remove(projectDir, { recursive: true });
      }
    });

    it("owns one JSON result for a dry run planned by Deploy Execution", async () => {
      const projectDir = await createLinkedProjectDir();
      const { deployProject, requests } = recordingDeployProject(dryRunOutcome());

      try {
        setJsonMode(true);
        setNonInteractive(true);
        const { output } = await captureLog(() =>
          withMockFetch(
            authCheckOnlyFetch(),
            () =>
              upCommand({ projectDir, dryRun: true }, authenticatedEnv(projectDir), {
                deployProject,
              }),
          )
        );

        assertEquals(requests[0]?.mode, "dry-run");
        assertEquals(output.length, 1);
        assertEquals(JSON.parse(output[0]!), {
          type: "result",
          success: true,
          data: {
            projectSlug: "linked-up",
            account: { id: OWN_ACCOUNT_ID, name: "Dev" },
            dryRun: true,
            plannedActions: ["push-source", "deploy-preview"],
          },
        });
      } finally {
        setJsonMode(false);
        resetInteractiveMode();
        await Deno.remove(projectDir, { recursive: true });
      }
    });

    it("tells a human what the dry run would do, and never renders an empty status line", async () => {
      const projectDir = await createLinkedProjectDir();
      const { deployProject } = recordingDeployProject(dryRunOutcome(), [
        { kind: "step", step: "resolve-config", phase: "started" },
        // A dry run reaches the environment lookup, whose non-verbose progress
        // text is "Building release..." — a build no dry run performs.
        { kind: "step", step: "resolve-target", phase: "started" },
      ]);

      try {
        setNonInteractive(true);
        const { lines } = await captureConsole(() =>
          withMockFetch(
            authCheckOnlyFetch(),
            () =>
              upCommand({ projectDir, dryRun: true }, authenticatedEnv(projectDir), {
                deployProject,
              }),
          )
        );

        // A status glyph with no message is a rendered line that says nothing.
        assertEquals(lines.some((line) => line.trim() === "●"), false);
        assertEquals(lines.some((line) => line.includes("Building release")), false);
        // The name comes from the plan ("verified-slug"), not from the local
        // link ("linked-up"): a project renamed after linking still resolves by
        // id, and the apply would target the plan's slug.
        assertEquals(
          lines.includes(
            '  › Would push source to "main" and serve "main" on "preview" for project verified-slug',
          ),
          true,
        );
        assertEquals(lines.includes("  ✓ Dry run complete"), true);
      } finally {
        resetInteractiveMode();
        await Deno.remove(projectDir, { recursive: true });
      }
    });

    it("names the project a human dry run would create", async () => {
      const projectDir = await Deno.makeTempDir();
      const expectedSlug = normalizeProjectSlug(projectDir.split(/[/\\]/).pop() ?? "");
      const { deployProject } = recordingDeployProject(
        dryRunOutcome({
          projectId: null,
          // No project exists yet, so the plan carries the slug it would create.
          projectSlug: expectedSlug,
          environmentId: null,
          plannedActions: ["create-project", "push-source"],
        }),
      );

      try {
        await Deno.writeTextFile(join(projectDir, "package.json"), "{}");
        setNonInteractive(true);
        const { lines } = await captureConsole(() =>
          withMockFetch(
            authCheckOnlyFetch(),
            () =>
              upCommand({ projectDir, dryRun: true }, authenticatedEnv(projectDir), {
                deployProject,
              }),
          )
        );

        assertEquals(lines.some((line) => line.trim() === "●"), false);
        assertEquals(
          lines.includes(
            `  › Would create the project, push source to "main", and serve "main" on "preview" for project ${expectedSlug}`,
          ),
          true,
        );
      } finally {
        resetInteractiveMode();
        await Deno.remove(projectDir, { recursive: true });
      }
    });

    it("reports a planned project creation from the dry-run plan", async () => {
      const projectDir = await Deno.makeTempDir();
      const expectedSlug = normalizeProjectSlug(projectDir.split(/[/\\]/).pop() ?? "");
      const { deployProject } = recordingDeployProject(
        dryRunOutcome({
          projectId: null,
          environmentId: null,
          plannedActions: ["create-project", "push-source"],
        }),
      );

      try {
        await Deno.writeTextFile(join(projectDir, "package.json"), "{}");
        setJsonMode(true);
        setNonInteractive(true);
        const { output } = await captureLog(() =>
          withMockFetch(
            authCheckOnlyFetch(),
            () =>
              upCommand({ projectDir, dryRun: true }, authenticatedEnv(projectDir), {
                deployProject,
              }),
          )
        );

        assertEquals(output.length, 1);
        assertEquals(JSON.parse(output[0]!), {
          type: "result",
          success: true,
          data: {
            projectSlug: expectedSlug,
            dryRun: true,
            plannedActions: ["create-project", "push-source", "deploy-preview"],
          },
        });
      } finally {
        setJsonMode(false);
        resetInteractiveMode();
        await Deno.remove(projectDir, { recursive: true });
      }
    });

    it("creates the project against VERYFRONT_API_BASE_URL before deploying", async () => {
      const originalApiToken = Deno.env.get("VERYFRONT_API_TOKEN");
      const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_BASE_URL");
      const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");
      const projectDir = await Deno.makeTempDir();
      const expectedSlug = normalizeProjectSlug(projectDir.split(/[/\\]/).pop() ?? "");
      const requestedUrls: string[] = [];
      let projectCreateBody: unknown;
      const { deployProject, requests } = recordingDeployProject(VERIFIED_OUTCOME);

      try {
        await Deno.writeTextFile(join(projectDir, "package.json"), "{}");
        Deno.env.set("VERYFRONT_API_TOKEN", "env-token");
        Deno.env.set("VERYFRONT_API_BASE_URL", "https://api.from-env.test");
        Deno.env.delete("VERYFRONT_API_URL");
        _resetEnvironmentConfig();
        setNonInteractive(true);

        await captureLog(() =>
          withMockFetch(async (input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            const url = new URL(request.url);
            requestedUrls.push(request.url);

            if (url.pathname === "/me") return identityResponse();
            if (request.method === "POST" && url.pathname === "/projects") {
              projectCreateBody = await request.clone().json();
              return Response.json({ id: "project-1", slug: expectedSlug });
            }
            throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
          }, () =>
            upCommand({ projectDir, force: false, dryRun: false }, undefined, {
              deployProject,
            }))
        );

        assertEquals(
          requestedUrls.some((url) => url.startsWith("https://api.from-env.test/projects")),
          true,
        );
        assertEquals(
          requestedUrls.some((url) => url.startsWith("https://api.veryfront.com/projects")),
          false,
        );
        assertEquals(projectCreateBody, {
          slug: expectedSlug,
          name: capitalizeSeparatedWords(expectedSlug, "-", " "),
        });
        assertEquals(requests.length, 1);

        assertEquals(
          JSON.parse(await Deno.readTextFile(join(projectDir, ".veryfront", "project.json"))),
          {
            version: 1,
            controlPlane: "https://api.from-env.test",
            projectId: "project-1",
            projectSlug: expectedSlug,
            // The signed-in account that made the link, so a later stale link
            // can tell another account's project from a deleted one.
            accountId: "user-1",
          },
        );
        assertEquals(JSON.parse(await Deno.readTextFile(join(projectDir, "veryfront.json"))), {
          projectSlug: expectedSlug,
          apiUrl: "https://api.from-env.test",
        });
      } finally {
        restoreEnv("VERYFRONT_API_TOKEN", originalApiToken);
        restoreEnv("VERYFRONT_API_BASE_URL", originalApiBaseUrl);
        restoreEnv("VERYFRONT_API_URL", originalApiUrl);
        resetInteractiveMode();
        _resetEnvironmentConfig();
        await Deno.remove(projectDir, { recursive: true });
      }
    });

    describe("project slug collisions", () => {
      const COLLISION_PROBLEM = {
        status: 409,
        slug: "conflict",
        detail: 'Project slug "customer-support" is already in use.',
      };

      /**
       * A project folder named `customer-support` under a fresh temp parent,
       * so the inferred slug is fixed regardless of the temp directory name.
       */
      async function withCustomerSupportDir(
        run: (projectDir: string, homeDir: string) => Promise<void>,
      ): Promise<void> {
        const parentDir = await makeTempDir();
        const projectDir = join(parentDir, "customer-support");
        try {
          await Deno.mkdir(projectDir);
          await Deno.writeTextFile(join(projectDir, "package.json"), "{}");
          setNonInteractive(true);
          await run(projectDir, parentDir);
        } finally {
          resetInteractiveMode();
          await Deno.remove(parentDir, { recursive: true });
        }
      }

      /** Answers the auth check, records every project create, rejects anything else. */
      function projectCreateFetch(
        respond: () => Response,
        creates: unknown[],
      ): typeof fetch {
        return (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/me") return identityResponse();
          if (request.method === "POST" && url.pathname === "/projects") {
            creates.push(await request.clone().json());
            return respond();
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;
      }

      it("reports a taken slug as project-slug-taken and names the --name fix", async () => {
        await withCustomerSupportDir(async (projectDir, homeDir) => {
          const creates: unknown[] = [];
          const { deployProject, requests } = recordingDeployProject(VERIFIED_OUTCOME);

          const error = await assertRejects(
            () =>
              captureLog(() =>
                withMockFetch(
                  projectCreateFetch(
                    () => Response.json(COLLISION_PROBLEM, { status: 409 }),
                    creates,
                  ),
                  () =>
                    upCommand(
                      { projectDir, force: false, dryRun: false },
                      authenticatedEnv(homeDir),
                      { deployProject },
                    ),
                )
              ),
            VeryfrontError,
          );
          assertInstanceOf(error, VeryfrontError, "the failure is a typed Veryfront error");

          assertEquals(
            creates,
            [{ slug: "customer-support", name: "Customer Support" }],
            "up tries the folder slug once and does not silently pick another",
          );
          assertEquals(requests.length, 0, "nothing is pushed or published after the collision");
          assertEquals(error.slug, "project-slug-taken", "the collision has its own registry slug");
          assertEquals(error.exitCode, 1, "a taken slug is a runtime failure, not a usage error");
          assertEquals(
            error.message,
            'Project slug "customer-support" is already in use. Project slugs are unique across Veryfront. Run veryfront up --name <name> to create the project under a different name.',
            "the message names the slug and the exact command that avoids it",
          );
        });
      });

      it("keeps the JSON error envelope schema-valid for a taken slug", async () => {
        await withCustomerSupportDir(async (projectDir, homeDir) => {
          const { deployProject } = recordingDeployProject(VERIFIED_OUTCOME);

          const error = await assertRejects(
            () =>
              captureLog(() =>
                withMockFetch(
                  projectCreateFetch(() => Response.json(COLLISION_PROBLEM, { status: 409 }), []),
                  () =>
                    upCommand(
                      { projectDir, force: false, dryRun: false },
                      authenticatedEnv(homeDir),
                      { deployProject },
                    ),
                )
              ),
            VeryfrontError,
          );
          assertInstanceOf(error, VeryfrontError, "the failure is a typed Veryfront error");

          // The router builds the --json envelope from exactly these pieces.
          const classification = classifyCliError(error);
          const envelope = createErrorEnvelope("up", {
            code: classification.code,
            slug: classification.slug,
            registrySlug: error.slug,
            message: error.detail ?? error.message,
            context: safeJsonErrorContext(error.context, error),
          });

          assertEquals(envelope.success, false, "the envelope reports failure");
          assertEquals(envelope.error.code, "RUNTIME_ERROR", "a collision is a runtime error");
          assertEquals(
            envelope.error.slug,
            "command-failed",
            "the stable slug stays one of the two router classifications",
          );
          assertEquals(
            envelope.error.registrySlug,
            "project-slug-taken",
            "the additive registrySlug carries the finer classification",
          );
          assertEquals(classification.exitCode, 1, "the process exits with 1");
          assertStringIncludes(envelope.error.message, "veryfront up --name <name>");
          assertEquals(
            JSON.parse(formatJsonOutput(envelope)),
            {
              success: false,
              command: "up",
              error: {
                code: "RUNTIME_ERROR",
                slug: "command-failed",
                registrySlug: "project-slug-taken",
                message: error.detail ?? error.message,
              },
            },
            "the serialized envelope carries no unsafe context and no extra fields",
          );
        });
      });

      it("keeps other project creation failures as they were", async () => {
        await withCustomerSupportDir(async (projectDir, homeDir) => {
          const { deployProject } = recordingDeployProject(VERIFIED_OUTCOME);

          const error = await assertRejects(
            () =>
              captureLog(() =>
                withMockFetch(
                  projectCreateFetch(
                    () => Response.json({ error: "internal" }, { status: 500 }),
                    [],
                  ),
                  () =>
                    upCommand(
                      { projectDir, force: false, dryRun: false },
                      authenticatedEnv(homeDir),
                      { deployProject },
                    ),
                )
              ),
            Error,
            "Project creation failed:",
          );

          assertEquals(
            error instanceof VeryfrontError,
            false,
            "a non-collision failure is not reclassified as project-slug-taken",
          );
        });
      });

      it("creates the project from --name instead of the folder name", async () => {
        await withCustomerSupportDir(async (projectDir, homeDir) => {
          const creates: unknown[] = [];
          const { deployProject, requests } = recordingDeployProject(VERIFIED_OUTCOME);

          await captureLog(() =>
            withMockFetch(
              projectCreateFetch(
                () => Response.json({ id: "project-1", slug: "acme-support" }),
                creates,
              ),
              () =>
                upCommand(
                  { projectDir, name: "ACME Support", force: false, dryRun: false },
                  authenticatedEnv(homeDir),
                  { deployProject },
                ),
            )
          );

          assertEquals(
            creates,
            [{ slug: "acme-support", name: "ACME Support" }],
            "the slug comes from --name and the name is sent as typed",
          );
          assertEquals(requests.length, 1, "the created project is then published");
        });
      });

      it("ignores --name for a directory that is already linked", async () => {
        const projectDir = await createLinkedProjectDir();
        const { deployProject, requests } = recordingDeployProject(VERIFIED_OUTCOME);

        try {
          setNonInteractive(true);
          await captureLog(() =>
            withMockFetch(
              authCheckOnlyFetch(),
              () =>
                upCommand(
                  { projectDir, name: "ACME Support" },
                  authenticatedEnv(projectDir),
                  { deployProject },
                ),
            )
          );

          assertEquals(requests.length, 1, "the linked project is published without a create call");
        } finally {
          resetInteractiveMode();
          await Deno.remove(projectDir, { recursive: true });
        }
      });
    });

    it("deploys a pulled local project link without creating a project", async () => {
      const originalApiToken = Deno.env.get("VERYFRONT_API_TOKEN");
      const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_BASE_URL");
      const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");
      const originalProjectSlug = Deno.env.get("VERYFRONT_PROJECT_SLUG");
      const projectDir = await Deno.makeTempDir();
      const projectPosts: string[] = [];
      const { deployProject, requests } = recordingDeployProject({
        kind: "live-source",
        result: { ...VERIFIED_RESULT, projectSlug: "pulled-up" },
      });

      try {
        await Deno.mkdir(join(projectDir, ".veryfront"), { recursive: true });
        await Deno.writeTextFile(join(projectDir, "package.json"), "{}");
        await Deno.writeTextFile(
          join(projectDir, ".veryfront", "project.json"),
          `${
            JSON.stringify(
              {
                version: 1,
                controlPlane: "https://api.from-env.test",
                projectId: "project-linked",
                projectSlug: "pulled-up",
              },
              null,
              2,
            )
          }\n`,
        );
        Deno.env.set("VERYFRONT_API_TOKEN", "env-token");
        Deno.env.set("VERYFRONT_API_URL", "https://api.from-env.test");
        Deno.env.delete("VERYFRONT_API_BASE_URL");
        Deno.env.delete("VERYFRONT_PROJECT_SLUG");
        _resetEnvironmentConfig();
        setNonInteractive(true);

        const { output } = await captureLog(() =>
          withMockFetch((input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            const url = new URL(request.url);
            if (request.method === "POST" && url.pathname === "/projects") {
              projectPosts.push(request.url);
              return Promise.resolve(Response.json({ id: "unexpected", slug: "unexpected" }));
            }
            if (url.pathname === "/me") return Promise.resolve(identityResponse());
            throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
          }, () =>
            upCommand({ projectDir, force: false, dryRun: false }, undefined, {
              deployProject,
            }))
        );

        assertEquals(projectPosts, []);
        assertEquals(requests.length, 1);
        assertEquals(requests[0]?.source, { kind: "ensure-pushed", refreshStaleSource: true });
        assertEquals(await exists(join(projectDir, "veryfront.json")), false);
        assertEquals(output.map(stripAnsi).includes("  ✓ Pushed pulled-up to Preview"), true);
      } finally {
        restoreEnv("VERYFRONT_API_TOKEN", originalApiToken);
        restoreEnv("VERYFRONT_API_BASE_URL", originalApiBaseUrl);
        restoreEnv("VERYFRONT_API_URL", originalApiUrl);
        restoreEnv("VERYFRONT_PROJECT_SLUG", originalProjectSlug);
        resetInteractiveMode();
        _resetEnvironmentConfig();
        await Deno.remove(projectDir, { recursive: true });
      }
    });

    it("classifies an unclassified Preview failure instead of reporting unknown-error", async () => {
      const projectDir = await createLinkedProjectDir();
      const deployProject: DeployProject = {
        execute() {
          return Promise.reject(new Error("environment URL did not become ready"));
        },
      };

      try {
        setNonInteractive(true);
        const error = await captureRejection(() =>
          withMockFetch(
            authCheckOnlyFetch(),
            () => upCommand({ projectDir }, authenticatedEnv(projectDir), { deployProject }),
          )
        );

        assertEquals(error instanceof VeryfrontError, true);
        assertEquals((error as VeryfrontError).slug, DEPLOYMENT_ERROR.slug);
        assertEquals(
          (error as VeryfrontError).detail,
          "Preview publish failed: environment URL did not become ready",
        );
      } finally {
        resetInteractiveMode();
        await Deno.remove(projectDir, { recursive: true });
      }
    });

    it("keeps a registry error's classification when Preview publishing fails", async () => {
      const projectDir = await createLinkedProjectDir();
      const refusal = PREVIEW_DEPLOYMENT_NOT_ALLOWED.create({ detail: "Preview refused" });
      const deployProject: DeployProject = {
        execute() {
          return Promise.reject(refusal);
        },
      };

      try {
        setNonInteractive(true);
        const error = await captureRejection(() =>
          withMockFetch(
            authCheckOnlyFetch(),
            () => upCommand({ projectDir }, authenticatedEnv(projectDir), { deployProject }),
          )
        ) as VeryfrontError;

        assertEquals(error instanceof VeryfrontError, true);
        assertEquals(error.slug, "preview-deployment-not-allowed");
        assertEquals(error.suggestion, PREVIEW_DEPLOYMENT_NOT_ALLOWED.suggestion);
        assertEquals(error.detail, "Preview publish failed: Preview refused");
        assertEquals(error.cause, refusal);
      } finally {
        resetInteractiveMode();
        await Deno.remove(projectDir, { recursive: true });
      }
    });

    it("does not repeat the retry instruction a readiness failure already gives", async () => {
      const originalApiToken = Deno.env.get("VERYFRONT_API_TOKEN");
      const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_BASE_URL");
      const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");
      const projectDir = await makeTempDir();
      const expectedSlug = normalizeProjectSlug(projectDir.split(/[/\\]/).pop() ?? "");
      const deployProject: DeployProject = {
        execute() {
          return Promise.reject(DEPLOYMENT_ERROR.create({
            detail:
              "Environment URL https://x.test did not become ready within 120s (last response: HTTP 404). Check the project in Studio and run veryfront up again.",
          }));
        },
      };

      try {
        await Deno.writeTextFile(join(projectDir, "package.json"), "{}");
        Deno.env.set("VERYFRONT_API_TOKEN", "env-token");
        Deno.env.set("VERYFRONT_API_BASE_URL", "https://api.from-env.test");
        Deno.env.delete("VERYFRONT_API_URL");
        _resetEnvironmentConfig();
        setNonInteractive(true);

        const error = await captureRejection(() =>
          captureLog(() =>
            withMockFetch((input: string | URL | Request, init?: RequestInit) => {
              const request = input instanceof Request ? input : new Request(input, init);
              const url = new URL(request.url);
              if (url.pathname === "/me") return Promise.resolve(identityResponse());
              if (request.method === "POST" && url.pathname === "/projects") {
                return Promise.resolve(Response.json({ id: "project-1", slug: expectedSlug }));
              }
              throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
            }, () => upCommand({ projectDir }, undefined, { deployProject }))
          )
        ) as VeryfrontError;

        const detail = error.detail ?? "";
        assertEquals(detail.match(/run veryfront up again/gi)?.length, 1, detail);
        assertEquals(detail.includes("deploy again"), false, detail);
        assertEquals(
          detail.endsWith(
            `Completed before the failure: project ${expectedSlug} was created and linked to this directory. Rerunning veryfront up reuses the linked project and does not create another.`,
          ),
          true,
          detail,
        );
      } finally {
        restoreEnv("VERYFRONT_API_TOKEN", originalApiToken);
        restoreEnv("VERYFRONT_API_BASE_URL", originalApiBaseUrl);
        restoreEnv("VERYFRONT_API_URL", originalApiUrl);
        resetInteractiveMode();
        _resetEnvironmentConfig();
        await Deno.remove(projectDir, { recursive: true });
      }
    });

    it("says what already succeeded when Preview fails after creating the project and pushing", async () => {
      const originalApiToken = Deno.env.get("VERYFRONT_API_TOKEN");
      const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_BASE_URL");
      const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");
      const projectDir = await makeTempDir();
      const expectedSlug = normalizeProjectSlug(projectDir.split(/[/\\]/).pop() ?? "");
      const deployProject: DeployProject = {
        async execute(_request, observer) {
          await observer?.onEvent({ kind: "step", step: "push-source", phase: "started" });
          await observer?.onEvent({ kind: "step", step: "push-source", phase: "completed" });
          throw new Error("environment URL did not become ready");
        },
      };

      try {
        await Deno.writeTextFile(join(projectDir, "package.json"), "{}");
        Deno.env.set("VERYFRONT_API_TOKEN", "env-token");
        Deno.env.set("VERYFRONT_API_BASE_URL", "https://api.from-env.test");
        Deno.env.delete("VERYFRONT_API_URL");
        _resetEnvironmentConfig();
        setNonInteractive(true);

        const error = await captureRejection(() =>
          captureLog(() =>
            withMockFetch((input: string | URL | Request, init?: RequestInit) => {
              const request = input instanceof Request ? input : new Request(input, init);
              const url = new URL(request.url);
              if (url.pathname === "/me") return Promise.resolve(identityResponse());
              if (request.method === "POST" && url.pathname === "/projects") {
                return Promise.resolve(Response.json({ id: "project-1", slug: expectedSlug }));
              }
              throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
            }, () => upCommand({ projectDir }, undefined, { deployProject }))
          )
        ) as VeryfrontError;

        assertEquals(error.slug, DEPLOYMENT_ERROR.slug);
        assertEquals(
          error.detail,
          "Preview publish failed: environment URL did not become ready. " +
            `Completed before the failure: project ${expectedSlug} was created and linked to this directory; ` +
            `source was uploaded to main of project ${expectedSlug}. ` +
            "Run veryfront up again to retry. It reuses the linked project and does not create another.",
        );
      } finally {
        restoreEnv("VERYFRONT_API_TOKEN", originalApiToken);
        restoreEnv("VERYFRONT_API_BASE_URL", originalApiBaseUrl);
        restoreEnv("VERYFRONT_API_URL", originalApiUrl);
        resetInteractiveMode();
        _resetEnvironmentConfig();
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });
});

async function captureRejection(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("Expected the command to reject");
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}
