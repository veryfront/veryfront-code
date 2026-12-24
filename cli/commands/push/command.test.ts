import "#veryfront/schemas/_test-setup.ts";
/**
 * Unit tests for push command
 * @module cli/commands/push.test
 */

import {
  assertEquals,
  assertExists,
  assertInstanceOf,
  assertMatch,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { formatCLIError, VeryfrontError } from "veryfront/errors";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { _resetEnvironmentConfig } from "#veryfront/config/environment-config.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  buildPushUrls,
  capturePushSourceSnapshot,
  createBranch,
  createStagedPushOptions,
  deleteFiles,
  ensureBranch,
  generateBranchName,
  pushCommand,
  recordPushReceipt,
  resolvePushRemoteFiles,
  uploadFiles,
  type UploadOp,
} from "./command.ts";
import { planPushChanges } from "./plan.ts";
import {
  type ApiClient,
  type ApiReadOptions,
  createApiClient,
  resolveConfig,
} from "#cli/shared/config";
import {
  createDefaultIgnoreChecker,
  createIgnoreChecker,
  loadIgnorePatterns,
} from "../../sync/ignore.ts";
import {
  computeSourceDigest,
  readPushReceipt,
  writePushReceipt,
} from "../../shared/deployment-provenance.ts";
import { resetInteractiveMode, setAutoConfirm } from "../../shared/interactive.ts";
import { setJsonMode } from "../../shared/json-output.ts";
import { readProjectLink, writeProjectLink } from "../../shared/project-link.ts";
import type { InferredProjectChoice } from "../../shared/project-resolution.ts";
import { stripAnsi } from "../../ui/ansi.ts";
import { computeContentDigest, readSyncTarget, writeSyncTarget } from "../../sync/state.ts";
import { DEPENDENCY_LOCKFILE_PATH } from "../../shared/deployment/server-owned-source.ts";

type MockClientOverrides = Partial<{
  get: (path: string, params?: Record<string, string>) => Promise<unknown>;
  post: (path: string, body?: unknown) => Promise<unknown>;
  put: (
    path: string,
    body?: unknown,
    options?: ApiReadOptions,
  ) => Promise<unknown>;
  delete: (path: string) => Promise<unknown>;
}>;

function createMockClient(overrides: MockClientOverrides = {}): ApiClient {
  return {
    get: async <T>(path: string, params?: Record<string, string>): Promise<T> => {
      const result = await (overrides.get?.(path, params) ?? Promise.resolve({ data: [] }));
      return result as T;
    },
    post: async <T>(path: string, body?: unknown): Promise<T> => {
      const result = await (overrides.post?.(path, body) ?? Promise.resolve({}));
      return result as T;
    },
    put: async <T>(
      path: string,
      body?: unknown,
      options?: ApiReadOptions,
    ): Promise<T> => {
      const result = await (overrides.put?.(path, body, options) ?? Promise.resolve({}));
      return result as T;
    },
    patch: <T>(): Promise<T> => Promise.resolve({} as T),
    delete: async <T>(path: string): Promise<T> => {
      const result = await (overrides.delete?.(path) ?? Promise.resolve({}));
      return result as T;
    },
  };
}

interface GitProject {
  projectDir: string;
  runGit: (...args: string[]) => Promise<string>;
}

async function withGitProject(test: (project: GitProject) => Promise<void>): Promise<void> {
  const projectDir = await Deno.makeTempDir();
  const isolatedGitConfigGlobal = await Deno.makeTempFile();
  const originalGithubSha = Deno.env.get("GITHUB_SHA");
  const originalGitConfigGlobal = Deno.env.get("GIT_CONFIG_GLOBAL");
  const runGit = async (...args: string[]): Promise<string> => {
    const result = await new Deno.Command("git", {
      args,
      cwd: projectDir,
      clearEnv: true,
      env: {
        ...Object.fromEntries(
          Object.entries(Deno.env.toObject()).filter(([key]) => !key.startsWith("GIT_")),
        ),
        GIT_CONFIG_GLOBAL: isolatedGitConfigGlobal,
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stderr = new TextDecoder().decode(result.stderr);
    assertEquals(result.success, true, stderr);
    return new TextDecoder().decode(result.stdout).trim();
  };

  try {
    Deno.env.delete("GITHUB_SHA");
    await Deno.writeTextFile(isolatedGitConfigGlobal, "[init]\n\tdefaultBranch = main\n");
    Deno.env.set("GIT_CONFIG_GLOBAL", isolatedGitConfigGlobal);
    await runGit("init", "--quiet");
    assertEquals(await runGit("symbolic-ref", "--short", "HEAD"), "main");
    await runGit("config", "user.email", "test@veryfront.com");
    await runGit("config", "user.name", "Veryfront Test");
    await Deno.writeTextFile(`${projectDir}/app.ts`, "export const value = 1;\n");
    await runGit("add", ".");
    await runGit("commit", "--quiet", "-m", "initial");
    await test({ projectDir, runGit });
  } finally {
    if (originalGithubSha === undefined) Deno.env.delete("GITHUB_SHA");
    else Deno.env.set("GITHUB_SHA", originalGithubSha);
    restoreEnv("GIT_CONFIG_GLOBAL", originalGitConfigGlobal);
    await Deno.remove(projectDir, { recursive: true });
    await Deno.remove(isolatedGitConfigGlobal);
  }
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) Deno.env.delete(key);
  else Deno.env.set(key, value);
}

function captureConsoleLog(output: string[]): (...args: unknown[]) => void {
  return (...args: unknown[]) => output.push(args.map(String).join(" "));
}

async function assertMissingProjectDryRunDoesNotMutate(branch: string): Promise<void> {
  const originalFetch = globalThis.fetch;
  const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
  const savedEnv = envKeys.map((key) => Deno.env.get(key));

  try {
    await withGitProject(async ({ projectDir }) => {
      Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
      Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
      Deno.env.set("VERYFRONT_PROJECT_SLUG", "missing-project");
      _resetEnvironmentConfig();

      const requests: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        requests.push(`${request.method} ${url.pathname}`);

        if (
          request.method === "GET" &&
          (url.pathname === "/projects/missing-project" ||
            url.pathname === "/projects/missing-project/files")
        ) {
          return Response.json({ error: "not found" }, { status: 404 });
        }
        if (request.method === "POST" && url.pathname === "/projects") {
          return Response.json({ id: "project-created-by-dry-run" }, { status: 201 });
        }
        if (
          request.method === "GET" &&
          url.pathname === "/projects/missing-project/branches"
        ) {
          return Response.json({ data: [], page_info: {} });
        }

        throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
      }) as typeof fetch;

      await pushCommand({
        projectDir,
        branch,
        dryRun: true,
        quiet: true,
      });

      assertEquals(requests, ["GET /projects/missing-project"]);
      assertEquals(await readPushReceipt(projectDir), null);
    });
  } finally {
    globalThis.fetch = originalFetch;
    envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
    _resetEnvironmentConfig();
  }
}

describe("generateBranchName", () => {
  it("should generate a branch name with push- prefix", () => {
    assertMatch(generateBranchName(), /^push-/);
  });

  it("should generate a branch name with timestamp", () => {
    assertMatch(generateBranchName(), /^push-\d{8}t\d{6}-[0-9a-f]{6}$/);
  });

  it("should generate unique names on successive calls", () => {
    // Two pushes within the same second share a timestamp, so without the
    // random suffix the second upload would land in the first's staging branch.
    const name1 = generateBranchName();
    const name2 = generateBranchName();
    assertMatch(name1, /^push-\d{8}t\d{6}-[0-9a-f]{6}$/);
    assertMatch(name2, /^push-\d{8}t\d{6}-[0-9a-f]{6}$/);
    assertEquals(name1 === name2, false);
  });

  it("stays DNS-safe so preview URLs can be built from it", () => {
    const branch = generateBranchName();
    assertEquals(buildPushUrls("my-project", branch), {
      studio: `https://veryfront.com/projects/my-project?branch=${branch}`,
      preview: `https://my-project--${branch}.preview.veryfront.com`,
    });
  });

  it("never targets main", () => {
    assertEquals(generateBranchName() === "main", false);
  });
});

describe("createStagedPushOptions", () => {
  it("stages programmatic pushes on an isolation branch instead of main", () => {
    const options = createStagedPushOptions("my-project", "/tmp/project");

    assertEquals(options.projectSlug, "my-project");
    assertEquals(options.projectDir, "/tmp/project");
    assertEquals(options.force, true);
    assertEquals(options.quiet, true);
    assertMatch(options.branch ?? "", /^push-\d{8}t\d{6}-[0-9a-f]{6}$/);
  });

  it("never resolves to main, which pushCommand would overwrite in place", () => {
    assertEquals(createStagedPushOptions("my-project", "/tmp/project").branch === "main", false);
  });
});

describe("buildPushUrls", () => {
  it("uses the stable project preview for main", () => {
    assertEquals(buildPushUrls("my-project", "main"), {
      studio: "https://veryfront.com/projects/my-project?branch=main",
      preview: "https://my-project.preview.veryfront.com",
    });
  });

  it("keeps staging Studio and preview URLs in the staging environment", () => {
    assertEquals(buildPushUrls("my-project", "feature-auth", "https://api.veryfront.org"), {
      studio: "https://veryfront.org/projects/my-project?branch=feature-auth",
      preview: "https://my-project--feature-auth.preview.veryfront.org",
    });
  });

  it("uses the exact branch name in named preview URLs", () => {
    assertEquals(buildPushUrls("my-project", "feature-auth"), {
      studio: "https://veryfront.com/projects/my-project?branch=feature-auth",
      preview: "https://my-project--feature-auth.preview.veryfront.com",
    });
  });

  it("rejects branch names that cannot round-trip through preview DNS", () => {
    assertThrows(
      () => buildPushUrls("my-project", "Feature/auth"),
      Error,
      'Preview branch "Feature/auth" is not DNS-safe. Use "feature-auth" instead.',
    );
  });

  it("keeps suggested branch names DNS-safe after truncation", () => {
    const branch = `${"A".repeat(62)}-extra`;
    const suggestion = "a".repeat(62);

    assertThrows(
      () => buildPushUrls("my-project", branch),
      Error,
      `Preview branch "${branch}" is not DNS-safe. Use "${suggestion}" instead.`,
    );
  });

  it("rejects combined project and branch labels over the DNS limit", () => {
    assertThrows(
      () => buildPushUrls("p".repeat(40), "b".repeat(22)),
      Error,
      "Preview hostname is too long. Shorten the project slug or branch name.",
    );
  });
});

describe("push JSON output", () => {
  it("uses the canonical project slug for project-ID targets", async () => {
    const originalFetch = globalThis.fetch;
    const originalLog = console.log;
    const envKeys = [
      "VERYFRONT_API_TOKEN",
      "VERYFRONT_API_URL",
      "VERYFRONT_PROJECT_SLUG",
      "TENANT_PROJECT_SLUG",
      "VERYFRONT_PROJECT_ID",
      "TENANT_PROJECT_ID",
    ];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
      Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
      Deno.env.delete("VERYFRONT_PROJECT_SLUG");
      Deno.env.delete("TENANT_PROJECT_SLUG");
      Deno.env.set("VERYFRONT_PROJECT_ID", "project-123");
      Deno.env.delete("TENANT_PROJECT_ID");
      _resetEnvironmentConfig();
      setJsonMode(true);

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/projects/project-123/files") {
          return Response.json({ data: [], page_info: {} });
        }
        if (request.method === "GET" && url.pathname === "/projects/project-123") {
          return Response.json({ id: "project-123", slug: "canonical-slug" });
        }
        throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
      }) as typeof fetch;

      for (const dryRun of [true, false]) {
        const projectDir = await Deno.makeTempDir();
        const output: string[] = [];
        console.log = captureConsoleLog(output);
        try {
          await pushCommand({ projectDir, dryRun });

          const result = JSON.parse(output.at(-1)!);
          assertEquals(result.data.projectSlug, "canonical-slug");
          assertEquals(
            result.data.previewUrl,
            "https://canonical-slug.preview.veryfront.com",
          );
        } finally {
          await Deno.remove(projectDir, { recursive: true });
        }
      }

      setJsonMode(false);
      const projectDir = await Deno.makeTempDir();
      const output: string[] = [];
      console.log = captureConsoleLog(output);
      try {
        await pushCommand({ projectDir, dryRun: false });

        const humanOutput = output.map(stripAnsi);
        assertEquals(
          humanOutput.includes(
            "  Studio:  https://veryfront.com/projects/canonical-slug?branch=main",
          ),
          true,
        );
        assertEquals(
          humanOutput.includes(
            "  Preview: https://canonical-slug.preview.veryfront.com",
          ),
          true,
        );
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    } finally {
      setJsonMode(false);
      console.log = originalLog;
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("keeps an up-to-date dry run on the dry-run schema", async () => {
    const originalFetch = globalThis.fetch;
    const originalLog = console.log;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));
    const projectDir = await Deno.makeTempDir();
    const output: string[] = [];

    try {
      Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
      Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
      Deno.env.set("VERYFRONT_PROJECT_SLUG", "json-project");
      _resetEnvironmentConfig();
      setJsonMode(true);
      console.log = captureConsoleLog(output);

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/projects/json-project") {
          return Response.json({ id: "proj_json", slug: "json-project" });
        }
        if (request.method === "GET" && url.pathname === "/projects/json-project/files") {
          return Response.json({ data: [], page_info: {} });
        }
        throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
      }) as typeof fetch;

      await pushCommand({ projectDir, dryRun: true });

      assertEquals(output.length, 1);
      assertEquals(JSON.parse(output[0]!), {
        type: "result",
        success: true,
        data: {
          projectSlug: "json-project",
          branch: "main",
          dryRun: true,
          projectExists: true,
          wouldUpload: 0,
          wouldDelete: 0,
          protectedWouldDelete: [],
          studioUrl: "https://veryfront.com/projects/json-project?branch=main",
          previewUrl: "https://json-project.preview.veryfront.com",
        },
      });
    } finally {
      setJsonMode(false);
      console.log = originalLog;
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("emits one result line and no human output for a dry run", async () => {
    const originalFetch = globalThis.fetch;
    const originalLog = console.log;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));
    const output: string[] = [];

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "json-project");
        _resetEnvironmentConfig();
        setJsonMode(true);
        console.log = captureConsoleLog(output);

        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/json-project") {
            return Response.json({ id: "proj_json", slug: "json-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/json-project/files") {
            return Response.json({ data: [], page_info: {} });
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, dryRun: true });
      });

      assertEquals(output.length, 1);
      assertEquals(JSON.parse(output[0]!), {
        type: "result",
        success: true,
        data: {
          projectSlug: "json-project",
          branch: "main",
          dryRun: true,
          projectExists: true,
          wouldUpload: 1,
          wouldDelete: 0,
          protectedWouldDelete: [],
          studioUrl: "https://veryfront.com/projects/json-project?branch=main",
          previewUrl: "https://json-project.preview.veryfront.com",
        },
      });
    } finally {
      setJsonMode(false);
      console.log = originalLog;
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("emits one result line and no human output after a successful push", async () => {
    const originalFetch = globalThis.fetch;
    const originalLog = console.log;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));
    const output: string[] = [];

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "json-project");
        _resetEnvironmentConfig();
        setJsonMode(true);
        console.log = captureConsoleLog(output);

        let uploaded = false;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/json-project") {
            return Response.json({ id: "proj_json", slug: "json-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/json-project/files") {
            return Response.json({
              data: uploaded ? [{ path: "app.ts", content: "export const value = 1;\n" }] : [],
              page_info: {},
            });
          }
          if (
            request.method === "PUT" &&
            url.pathname === "/projects/json-project/files/app.ts"
          ) {
            uploaded = true;
            return Response.json({});
          }
          if (request.method === "GET" && url.pathname === "/projects/json-project") {
            return Response.json({ id: "project-123", slug: "json-project" });
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir });
      });

      assertEquals(output.length, 1);
      const result = JSON.parse(output[0]!);
      assertEquals(result.type, "result");
      assertEquals(result.success, true);
      assertEquals(result.data.projectSlug, "json-project");
      assertEquals(result.data.branch, "main");
      assertEquals(result.data.dryRun, false);
      assertEquals(result.data.uploaded, 1);
      assertEquals(result.data.deleted, 0);
      assertEquals(result.data.previewUrl, "https://json-project.preview.veryfront.com");
    } finally {
      setJsonMode(false);
      console.log = originalLog;
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("reports no dry-run deletions unless prune is requested", async () => {
    const originalFetch = globalThis.fetch;
    const originalLog = console.log;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "json-project");
        _resetEnvironmentConfig();
        setJsonMode(true);

        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/json-project") {
            return Response.json({ id: "proj_json", slug: "json-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/json-project/files") {
            return Response.json({
              data: [
                {
                  path: "remote-only.ts",
                  content: "remote\n",
                  size: 8,
                  type: "file",
                  created_at: "",
                  updated_at: "",
                },
              ],
              page_info: {},
            });
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        const withoutPruneOutput: string[] = [];
        console.log = captureConsoleLog(withoutPruneOutput);
        await pushCommand({ projectDir, dryRun: true });
        assertEquals(JSON.parse(withoutPruneOutput[0]!).data.wouldDelete, 0);

        const withPruneOutput: string[] = [];
        console.log = captureConsoleLog(withPruneOutput);
        await pushCommand({ projectDir, dryRun: true, prune: true, force: true });
        assertEquals(JSON.parse(withPruneOutput[0]!).data.wouldDelete, 1);
      });
    } finally {
      setJsonMode(false);
      console.log = originalLog;
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("names the pruned protected paths in the JSON result", async () => {
    const originalLog = console.log;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "json-project");
        _resetEnvironmentConfig();
        setJsonMode(true);

        const deleted: string[] = [];
        const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/json-project") {
            return Response.json({ id: "proj_json", slug: "json-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/json-project/files") {
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: "export const value = 1;\n",
                  version_id: "00000000-0000-4000-8000-000000000010",
                },
                ...(deleted.includes(".env.production.json") ? [] : [{
                  path: ".env.production.json",
                  content: '{"apiKey":"<REDACTED>"}\n',
                  version_id: "00000000-0000-4000-8000-000000000020",
                }]),
              ],
              page_info: {},
            });
          }
          if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        };

        await withMockFetch(fetchHandler, async () => {
          const dryRunOutput: string[] = [];
          console.log = captureConsoleLog(dryRunOutput);
          await pushCommand({ projectDir, dryRun: true, prune: true });
          assertEquals(JSON.parse(dryRunOutput[0]!).data.protectedWouldDelete, [
            ".env.production.json",
          ]);

          const pushOutput: string[] = [];
          console.log = captureConsoleLog(pushOutput);
          await pushCommand({ projectDir, prune: true });
          assertEquals(JSON.parse(pushOutput[0]!).data.protectedDeleted, [".env.production.json"]);

          // `quiet` still suppresses the envelope in JSON mode. Embedded callers
          // such as the deploy bootstrap push pass it so the command the user ran
          // stays the only result line on stdout.
          const quietOutput: string[] = [];
          console.log = captureConsoleLog(quietOutput);
          await pushCommand({ projectDir, prune: true, quiet: true });
          assertEquals(quietOutput, []);
        });
      });
    } finally {
      setJsonMode(false);
      console.log = originalLog;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });
});

describe("createBranch", () => {
  it("should call POST with correct URL and body", async () => {
    let capturedUrl = "";
    let capturedBody: unknown = null;

    const mockClient = createMockClient({
      post: (url: string, body?: unknown) => {
        capturedUrl = url;
        capturedBody = body;
        return Promise.resolve({
          id: "branch-123",
          name: "feature-x",
          projectId: "proj-456",
        });
      },
    });

    const result = await createBranch(mockClient, "my-project", "feature-x");

    assertEquals(capturedUrl, "/projects/my-project/branches");
    assertEquals(capturedBody, { name: "feature-x" });
    assertEquals(result.id, "branch-123");
    assertEquals(result.name, "feature-x");
  });

  it("should handle branch names with special characters", async () => {
    let capturedBody: unknown = null;

    const mockClient = createMockClient({
      post: (_url: string, body?: unknown) => {
        capturedBody = body;
        return Promise.resolve({
          id: "branch-123",
          name: "feature/new-stuff",
          projectId: "proj-456",
        });
      },
    });

    await createBranch(mockClient, "my-project", "feature/new-stuff");

    assertEquals(capturedBody, { name: "feature/new-stuff" });
  });
});

describe("ensureBranch", () => {
  it("creates a branch when it does not already exist", async () => {
    const requests: Array<{ method: string; url: string; body?: unknown }> = [];
    const mockClient = createMockClient({
      post: (url: string, body?: unknown) => {
        requests.push({ method: "POST", url, body });
        return Promise.resolve({
          id: "branch-created",
          name: "feature-x",
          projectId: "proj-456",
        });
      },
    });

    const result = await ensureBranch(mockClient, "my-project", "feature-x");

    assertEquals(result.id, "branch-created");
    assertEquals(result.name, "feature-x");
    assertEquals(result.created, true);
    assertEquals(requests, [
      {
        method: "POST",
        url: "/projects/my-project/branches",
        body: { name: "feature-x" },
      },
    ]);
  });

  it("returns an existing branch after a create conflict", async () => {
    const getRequests: Array<{ url: string; params?: Record<string, string> }> = [];
    const conflict = Object.assign(new Error("conflict"), { status: 409 });
    const mockClient = createMockClient({
      post: () => Promise.reject(conflict),
      get: (url: string, params?: Record<string, string>) => {
        getRequests.push({ url, params });
        return Promise.resolve({
          data: [
            { id: "other-branch", name: "feature-x-old", project_id: "proj-456" },
            { id: "branch-existing", name: "feature-x", project_id: "proj-456" },
          ],
        });
      },
    });

    const result = await ensureBranch(mockClient, "my-project", "feature-x");

    assertEquals(result.id, "branch-existing");
    assertEquals(result.name, "feature-x");
    assertEquals(result.created, false);
    assertEquals(getRequests, [
      {
        url: "/projects/my-project/branches",
        params: { search: "feature-x", limit: "100" },
      },
    ]);
  });

  it("URL-encodes the project slug in the lookup after a create conflict", async () => {
    const getRequests: Array<{ url: string; params?: Record<string, string> }> = [];
    const conflict = Object.assign(new Error("conflict"), { status: 409 });
    const mockClient = createMockClient({
      post: () => Promise.reject(conflict),
      get: (url: string, params?: Record<string, string>) => {
        getRequests.push({ url, params });
        if (getRequests.length === 1) {
          return Promise.resolve({
            data: [{ id: "other-branch", name: "feature-x-old", project_id: "proj-456" }],
            page_info: { next: "cursor-2" },
          });
        }
        return Promise.resolve({
          data: [{ id: "branch-existing", name: "feature-x", project_id: "proj-456" }],
        });
      },
    });

    const result = await ensureBranch(mockClient, "my project/x", "feature-x");

    assertEquals(result.id, "branch-existing");
    assertEquals(result.created, false);
    assertEquals(getRequests, [
      {
        url: "/projects/my%20project%2Fx/branches",
        params: { search: "feature-x", limit: "100" },
      },
      {
        url: "/projects/my%20project%2Fx/branches",
        params: { search: "feature-x", limit: "100", cursor: "cursor-2" },
      },
    ]);
  });

  it("rethrows a create conflict when the existing branch cannot be found", async () => {
    const conflict = Object.assign(new Error("conflict"), { status: 409 });
    const mockClient = createMockClient({
      post: () => Promise.reject(conflict),
      get: () => Promise.resolve({ data: [] }),
    });

    const error = await assertRejects(
      () => ensureBranch(mockClient, "my-project", "feature-x"),
      Error,
      "conflict",
    );

    assertEquals((error as Error & { status?: number }).status, 409);
  });

  it("rethrows non-conflict create failures without branch lookup", async () => {
    let getCalls = 0;
    const serverError = Object.assign(new Error("server unavailable"), { status: 503 });
    const mockClient = createMockClient({
      post: () => Promise.reject(serverError),
      get: () => {
        getCalls++;
        return Promise.resolve({ data: [] });
      },
    });

    await assertRejects(
      () => ensureBranch(mockClient, "my-project", "feature-x"),
      Error,
      "server unavailable",
    );
    assertEquals(getCalls, 0);
  });
});

describe("resolvePushRemoteFiles", () => {
  it("uses main files when pushing to main", async () => {
    let getCalls = 0;
    const mockClient = createMockClient({
      get: () => {
        getCalls++;
        return Promise.resolve({ data: [] });
      },
    });
    const mainFiles = [{ path: "app/page.tsx" }];

    const result = await resolvePushRemoteFiles(mockClient, "my-project", "main", mainFiles);

    assertEquals(result.branchId, null);
    assertEquals(result.source, { type: "main" });
    assertEquals(result.remoteFiles, mainFiles);
    assertEquals(result.branchExists, true);
    assertEquals(getCalls, 0);
  });

  it("uses main files when a named branch does not exist yet", async () => {
    const getRequests: Array<{ url: string; params?: Record<string, string> }> = [];
    const mockClient = createMockClient({
      get: (url: string, params?: Record<string, string>) => {
        getRequests.push({ url, params });
        return Promise.resolve({ data: [] });
      },
    });
    const mainFiles = [{ path: "app/page.tsx" }];

    const result = await resolvePushRemoteFiles(
      mockClient,
      "my-project",
      "feature-x",
      mainFiles,
    );

    assertEquals(result.branchId, null);
    assertEquals(result.source, { type: "main" });
    assertEquals(result.remoteFiles, mainFiles);
    assertEquals(result.branchExists, false);
    assertEquals(getRequests, [
      {
        url: "/projects/my-project/branches",
        params: { search: "feature-x", limit: "100" },
      },
    ]);
  });

  it("uses branch files when the named branch already exists", async () => {
    const getRequests: Array<{ url: string; params?: Record<string, string> }> = [];
    const mockClient = createMockClient({
      get: (url: string, params?: Record<string, string>) => {
        getRequests.push({ url, params });
        if (url === "/projects/my-project/branches") {
          return Promise.resolve({
            data: [
              { id: "branch-existing", name: "feature-x", project_id: "proj-456" },
            ],
          });
        }
        return Promise.resolve({
          data: [
            { path: "app/page.tsx", size: 12, type: "file", created_at: "", updated_at: "" },
            { path: "stale.ts", size: 8, type: "file", created_at: "", updated_at: "" },
          ],
        });
      },
    });

    const result = await resolvePushRemoteFiles(
      mockClient,
      "my-project",
      "feature-x",
      [{ path: "app/page.tsx" }],
    );

    assertEquals(result.branchId, "branch-existing");
    assertEquals(result.source, { type: "branch", name: "feature-x" });
    assertEquals(result.remoteFiles.map((file) => file.path), ["app/page.tsx", "stale.ts"]);
    assertEquals(result.branchExists, true);
    assertEquals(getRequests, [
      {
        url: "/projects/my-project/branches",
        params: { search: "feature-x", limit: "100" },
      },
      {
        url: "/projects/my-project/files?ref=branch%3Afeature-x",
        params: { limit: "100", sort_by: "updated_at", sort_order: "desc" },
      },
    ]);
  });
});

describe("push receipt source snapshot", () => {
  const config = {
    apiUrl: "https://api.veryfront.com",
    apiToken: "<TOKEN>",
    projectSlug: "my-project",
  };
  const client = createMockClient({
    get: () => Promise.resolve({ id: "project-123", slug: "my-project" }),
  });

  it("records the Git source captured with the uploaded files", async () => {
    await withGitProject(async ({ projectDir }) => {
      const ignoreChecker = createDefaultIgnoreChecker();
      const snapshot = await capturePushSourceSnapshot(projectDir, ignoreChecker);

      await recordPushReceipt(
        client,
        config,
        projectDir,
        "main",
        snapshot,
        ignoreChecker,
      );

      const receipt = await readPushReceipt(projectDir);
      assertExists(receipt);
      assertEquals(receipt.commitSha, snapshot.gitSource.commitSha);
      assertEquals(receipt.clean, snapshot.gitSource.clean);
      assertEquals(receipt.sourceDigest, snapshot.sourceDigest);
    });
  });

  it("clears the receipt when source bytes change without changing Git state", async () => {
    await withGitProject(async ({ projectDir }) => {
      const ignoreChecker = createDefaultIgnoreChecker();
      await Deno.writeTextFile(`${projectDir}/app.ts`, "export const value = 2;\n");
      const snapshot = await capturePushSourceSnapshot(projectDir, ignoreChecker);
      assertEquals(snapshot.gitSource.clean, false);
      await recordPushReceipt(
        client,
        config,
        projectDir,
        "main",
        snapshot,
        ignoreChecker,
      );
      assertExists(await readPushReceipt(projectDir));

      await Deno.writeTextFile(`${projectDir}/app.ts`, "export const value = 3;\n");

      await assertRejects(
        () =>
          recordPushReceipt(
            client,
            config,
            projectDir,
            "main",
            snapshot,
            ignoreChecker,
          ),
        Error,
        "Local source changed during push",
      );
      assertEquals(await readPushReceipt(projectDir), null);
    });
  });

  it("rejects a later commit even when its source bytes are unchanged", async () => {
    await withGitProject(async ({ projectDir, runGit }) => {
      const ignoreChecker = createDefaultIgnoreChecker();
      const snapshot = await capturePushSourceSnapshot(projectDir, ignoreChecker);
      await runGit("commit", "--quiet", "--allow-empty", "-m", "advance HEAD");

      await assertRejects(
        () =>
          recordPushReceipt(
            client,
            config,
            projectDir,
            "main",
            snapshot,
            ignoreChecker,
          ),
        Error,
        "Local source changed during push",
      );
      assertEquals(await readPushReceipt(projectDir), null);
    });
  });

  it("rejects a push selected from an earlier commit", async () => {
    await withGitProject(async ({ projectDir, runGit }) => {
      const observedCommit = await runGit("rev-parse", "HEAD");
      await runGit("commit", "--quiet", "--allow-empty", "-m", "advance HEAD");

      await assertRejects(
        () =>
          capturePushSourceSnapshot(
            projectDir,
            createDefaultIgnoreChecker(),
            observedCommit,
          ),
        Error,
        "Local source changed during push",
      );
    });
  });

  it("rejects when a selected non-Git source becomes an unborn repository", async () => {
    await withGitProject(async ({ projectDir, runGit }) => {
      await Deno.remove(`${projectDir}/.git`, { recursive: true });
      await runGit("init", "--quiet");

      await assertRejects(
        () =>
          capturePushSourceSnapshot(
            projectDir,
            createDefaultIgnoreChecker(),
            null,
            false,
            false,
          ),
        Error,
        "Local source changed during push",
      );
    });
  });

  it("rechecks non-Git prune authority immediately before remote mutations", async () => {
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));
    try {
      for (const initializeDuringUpload of [false, true]) {
        await withGitProject(async ({ projectDir, runGit }) => {
          await Deno.remove(`${projectDir}/.git`, { recursive: true });
          if (initializeDuringUpload) {
            await Deno.writeTextFile(`${projectDir}/app.ts`, "export const value = 2;\n");
          }
          Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
          Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
          Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
          _resetEnvironmentConfig();
          await writeSyncTarget(projectDir, {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            projectSlug: "my-project",
            branch: "main",
            files: {
              "app.ts": { digest: await computeContentDigest("export const value = 1;\n") },
              "remote-only.ts": {
                digest: await computeContentDigest("export const remote = true;\n"),
              },
            },
          });
          let fileListCalls = 0;
          const mutations: string[] = [];
          const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            const url = new URL(request.url);
            if (request.method === "GET" && url.pathname === "/projects/my-project") {
              return Response.json({ id: "project-123", slug: "my-project" });
            }
            if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
              fileListCalls += 1;
              if (fileListCalls === 2 && !initializeDuringUpload) await runGit("init", "--quiet");
              return Response.json({
                data: [
                  {
                    path: "app.ts",
                    content: "export const value = 1;\n",
                    version_id: "00000000-0000-4000-8000-000000000001",
                  },
                  {
                    path: "remote-only.ts",
                    content: "export const remote = true;\n",
                    version_id: "00000000-0000-4000-8000-000000000002",
                  },
                ],
                page_info: {},
              });
            }
            if (request.method === "PUT" || request.method === "DELETE") {
              mutations.push(request.method);
              if (request.method === "PUT" && initializeDuringUpload) {
                await runGit("init", "--quiet");
              }
              return Response.json({});
            }
            throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
          };

          await withMockFetch(fetchHandler, () =>
            assertRejects(
              () =>
                pushCommand({
                  projectDir,
                  branch: "main",
                  prune: true,
                  quiet: true,
                  expectedRepositoryAvailable: false,
                }),
              Error,
              "Local source changed during push",
            ));
          assertEquals(mutations, initializeDuringUpload ? ["PUT"] : []);
        });
      }
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("rejects a clean tracked symlink whose target bytes are outside the commit", async () => {
    if (Deno.build.os === "windows") return;

    const externalDir = await Deno.makeTempDir();
    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        const targetPath = `${externalDir}/outside.ts`;
        await Deno.writeTextFile(targetPath, "export const value = 1;\n");
        await Deno.symlink(targetPath, `${projectDir}/linked.ts`);
        await runGit("add", "linked.ts");
        await runGit("commit", "--quiet", "-m", "add linked source");

        await Deno.writeTextFile(targetPath, "export const value = 2;\n");
        assertEquals(await runGit("status", "--porcelain=v1"), "");

        await assertRejects(
          () => capturePushSourceSnapshot(projectDir, createDefaultIgnoreChecker()),
          Error,
          "Veryfront push does not support symbolic links",
        );
      });
    } finally {
      await Deno.remove(externalDir, { recursive: true });
    }
  });

  it("marks an uploaded Git-ignored source as unclean", async () => {
    await withGitProject(async ({ projectDir, runGit }) => {
      await Deno.writeTextFile(`${projectDir}/.gitignore`, "ignored.ts\n");
      await runGit("add", ".gitignore");
      await runGit("commit", "--quiet", "-m", "ignore generated source");
      await Deno.writeTextFile(`${projectDir}/ignored.ts`, "export const ignored = true;\n");
      assertEquals(await runGit("status", "--porcelain=v1", "--untracked-files=all"), "");

      const snapshot = await capturePushSourceSnapshot(
        projectDir,
        createDefaultIgnoreChecker(),
      );

      assertEquals(snapshot.files.some((file) => file.path === "ignored.ts"), true);
      assertEquals(snapshot.gitSource.clean, false);
    });
  });

  it("keeps a tracked .vfignore in the clean Git provenance", async () => {
    await withGitProject(async ({ projectDir, runGit }) => {
      await Deno.writeTextFile(`${projectDir}/.vfignore`, "generated.ts\n");
      await runGit("add", ".vfignore");
      await runGit("commit", "--quiet", "-m", "add Veryfront ignore rules");
      const checker = createIgnoreChecker(await loadIgnorePatterns(projectDir));

      const snapshot = await capturePushSourceSnapshot(projectDir, checker);

      assertEquals(snapshot.gitSource.clean, true);
    });
  });

  it("marks a Git-ignored .vfignore as unclean", async () => {
    await withGitProject(async ({ projectDir, runGit }) => {
      await Deno.writeTextFile(`${projectDir}/.gitignore`, ".vfignore\n");
      await runGit("add", ".gitignore");
      await runGit("commit", "--quiet", "-m", "ignore Veryfront rules");
      await Deno.writeTextFile(`${projectDir}/.vfignore`, "generated.ts\n");
      assertEquals(await runGit("status", "--porcelain=v1", "--untracked-files=all"), "");
      const checker = createIgnoreChecker(await loadIgnorePatterns(projectDir));

      const snapshot = await capturePushSourceSnapshot(projectDir, checker);

      assertEquals(snapshot.gitSource.clean, false);
    });
  });

  it("recognizes tracked source paths containing newlines", async () => {
    if (Deno.build.os === "windows") return;

    await withGitProject(async ({ projectDir, runGit }) => {
      const path = "line\nbreak.ts";
      await Deno.writeTextFile(`${projectDir}/${path}`, "export const tracked = true;\n");
      await runGit("add", path);
      await runGit("commit", "--quiet", "-m", "add unusual source path");

      const snapshot = await capturePushSourceSnapshot(
        projectDir,
        createDefaultIgnoreChecker(),
      );

      assertEquals(snapshot.files.some((file) => file.path === path), true);
      assertEquals(snapshot.gitSource.clean, true);
    });
  });

  it("persists a renamed inferred project link that the caller creates, for later push and deploy commands", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = [
      "VERYFRONT_API_TOKEN",
      "VERYFRONT_API_URL",
      "VERYFRONT_API_BASE_URL",
      "VERYFRONT_PROJECT_SLUG",
      "TENANT_PROJECT_SLUG",
      "VERYFRONT_PROJECT_ID",
      "TENANT_PROJECT_ID",
    ];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    await withGitProject(async ({ projectDir }) => {
      let reservedSlug = "";
      let projectCreateRequests = 0;
      const requests: string[] = [];
      const uploaded = new Map<string, string>();

      try {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.delete("VERYFRONT_API_BASE_URL");
        for (const key of envKeys.slice(3)) Deno.env.delete(key);
        await Deno.writeTextFile(
          `${projectDir}/package.json`,
          `${JSON.stringify({ name: "my-project" }, null, 2)}\n`,
        );
        _resetEnvironmentConfig();

        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          requests.push(`${request.method} ${url.pathname}`);

          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({ error: "not found" }, { status: 404 });
          }
          if (request.method === "GET" && url.pathname === "/projects/project-123/files") {
            return Response.json({
              data: [...uploaded].map(([path, content], index) => ({
                path,
                content,
                version_id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
              })),
              page_info: {},
            });
          }
          if (request.method === "POST" && url.pathname === "/projects") {
            projectCreateRequests++;
            const body = await request.json() as { slug: string };
            if (body.slug === "my-project") {
              return Response.json({ error: "slug taken" }, { status: 409 });
            }
            reservedSlug = body.slug;
            return Response.json({ id: "project-123" }, { status: 201 });
          }
          if (
            request.method === "GET" &&
            (url.pathname === `/projects/${reservedSlug}/files` ||
              url.pathname === "/projects/project-123/files")
          ) {
            return Response.json({ data: [], page_info: {} });
          }
          if (
            request.method === "PUT" &&
            (url.pathname.startsWith(`/projects/${reservedSlug}/files/`) ||
              url.pathname.startsWith("/projects/project-123/files/"))
          ) {
            const path = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
            const body = await request.json() as { content: string };
            uploaded.set(path, body.content);
            return Response.json({});
          }
          if (
            request.method === "GET" &&
            (url.pathname === `/projects/${reservedSlug}` ||
              url.pathname === "/projects/project-123")
          ) {
            return Response.json({ id: "project-123", slug: reservedSlug });
          }

          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, quiet: true, inferredProject: "create" });

        const link = await readProjectLink(projectDir);
        assertEquals(link?.projectId, "project-123");
        assertEquals(link?.projectSlug, reservedSlug);
        assertEquals((await resolveConfig(projectDir)).projectId, "project-123");
        assertEquals((await resolveConfig(projectDir)).projectSlug, reservedSlug);
        assertEquals(
          JSON.parse(await Deno.readTextFile(`${projectDir}/veryfront.json`)).projectSlug,
          reservedSlug,
        );

        const projectCreateRequestsAfterFirstPush = projectCreateRequests;
        await pushCommand({ projectDir, quiet: true });

        assertEquals(projectCreateRequests, projectCreateRequestsAfterFirstPush);
        assertEquals(
          requests.filter((request) => request === "GET /projects/project-123/files").length > 0,
          true,
        );
        assertEquals([...uploaded.keys()].sort(), ["app.ts", "package.json", "veryfront.json"]);
        assertEquals((await readPushReceipt(projectDir))?.projectSlug, reservedSlug);
      } finally {
        globalThis.fetch = originalFetch;
        envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
        _resetEnvironmentConfig();
      }
    });
  });

  it("creates a new project for an inferred existing-project slug when the caller creates it", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = [
      "VERYFRONT_API_TOKEN",
      "VERYFRONT_API_URL",
      "VERYFRONT_API_BASE_URL",
      "VERYFRONT_PROJECT_SLUG",
      "TENANT_PROJECT_SLUG",
      "VERYFRONT_PROJECT_ID",
      "TENANT_PROJECT_ID",
    ];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    await withGitProject(async ({ projectDir }) => {
      const createSlugs: string[] = [];
      let reservedSlug = "";

      try {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.delete("VERYFRONT_API_BASE_URL");
        for (const key of envKeys.slice(3)) Deno.env.delete(key);
        await Deno.writeTextFile(
          `${projectDir}/package.json`,
          `${JSON.stringify({ name: "my-project" }, null, 2)}\n`,
        );
        _resetEnvironmentConfig();

        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);

          if (request.method === "POST" && url.pathname === "/projects") {
            const body = await request.json() as { slug: string };
            createSlugs.push(body.slug);
            if (body.slug === "my-project") {
              return Response.json({ error: "slug taken" }, { status: 409 });
            }
            reservedSlug = body.slug;
            return Response.json({ id: "project-123" }, { status: 201 });
          }
          if (
            request.method === "GET" &&
            (url.pathname === `/projects/${reservedSlug}/files` ||
              url.pathname === "/projects/project-123/files")
          ) {
            return Response.json({ data: [], page_info: {} });
          }
          if (
            request.method === "PUT" &&
            (url.pathname.startsWith(`/projects/${reservedSlug}/files/`) ||
              url.pathname.startsWith("/projects/project-123/files/"))
          ) {
            return Response.json({ error: "upload failed" }, { status: 500 });
          }

          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await assertRejects(
          () => pushCommand({ projectDir, quiet: true, inferredProject: "create" }),
          Error,
          "failed",
        );

        assertEquals(createSlugs[0], "my-project");
        assertEquals(createSlugs.length, 2);
        assertEquals(/^my-project-[a-z0-9]{6}$/.test(reservedSlug), true);
        const link = await readProjectLink(projectDir);
        assertEquals(link?.projectId, "project-123");
        assertEquals(link?.projectSlug, reservedSlug);
        assertEquals(
          JSON.parse(await Deno.readTextFile(`${projectDir}/veryfront.json`)).projectSlug,
          reservedSlug,
        );
      } finally {
        globalThis.fetch = originalFetch;
        envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
        _resetEnvironmentConfig();
      }
    });
  });

  it("reports a taken slug for a configured reference as project-slug-taken", async () => {
    const envKeys = [
      "VERYFRONT_API_TOKEN",
      "VERYFRONT_API_URL",
      "VERYFRONT_API_BASE_URL",
      "VERYFRONT_PROJECT_SLUG",
      "TENANT_PROJECT_SLUG",
      "VERYFRONT_PROJECT_ID",
      "TENANT_PROJECT_ID",
    ];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    await withGitProject(async ({ projectDir }) => {
      const createSlugs: string[] = [];

      try {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.delete("VERYFRONT_API_BASE_URL");
        for (const key of envKeys.slice(3)) Deno.env.delete(key);
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "taken-slug");
        await Deno.writeTextFile(`${projectDir}/package.json`, "{}\n");
        _resetEnvironmentConfig();

        const mock = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "POST" && url.pathname === "/projects") {
            createSlugs.push((await request.json() as { slug: string }).slug);
            return Response.json({ error: "slug taken" }, { status: 409 });
          }
          if (url.pathname.startsWith("/projects/taken-slug")) {
            return Response.json({ error: "not found" }, { status: 404 });
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        const error = await withMockFetch(
          mock,
          () => assertRejects(() => pushCommand({ projectDir, quiet: true }), VeryfrontError),
        );
        assertInstanceOf(error, VeryfrontError, "the failure is a typed Veryfront error");

        assertEquals(createSlugs, ["taken-slug"], "push tries the configured slug once");
        assertEquals(error.slug, "project-slug-taken", "the collision has its own registry slug");
        assertEquals(error.exitCode, 1, "a taken slug is a runtime failure, not a usage error");
        assertEquals(
          error.message,
          'Project slug "taken-slug" is already in use. Update or remove VERYFRONT_PROJECT_SLUG, then run veryfront push again.',
          "the message names where the slug came from and how to change it",
        );
      } finally {
        envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
        _resetEnvironmentConfig();
      }
    });
  });

  it("persists an inferred slug the caller creates before uploading project files", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = [
      "VERYFRONT_API_TOKEN",
      "VERYFRONT_API_URL",
      "VERYFRONT_API_BASE_URL",
      "VERYFRONT_PROJECT_SLUG",
      "TENANT_PROJECT_SLUG",
      "VERYFRONT_PROJECT_ID",
      "TENANT_PROJECT_ID",
    ];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    await withGitProject(async ({ projectDir }) => {
      try {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.delete("VERYFRONT_API_BASE_URL");
        for (const key of envKeys.slice(3)) Deno.env.delete(key);
        await Deno.writeTextFile(
          `${projectDir}/package.json`,
          `${JSON.stringify({ name: "my-project" }, null, 2)}\n`,
        );
        _resetEnvironmentConfig();

        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);

          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({ error: "not found" }, { status: 404 });
          }
          if (request.method === "POST" && url.pathname === "/projects") {
            assertEquals((await request.json() as { slug: string }).slug, "my-project");
            return Response.json({ id: "project-123" }, { status: 201 });
          }
          if (request.method === "GET" && url.pathname === "/projects/project-123/files") {
            return Response.json({ data: [], page_info: {} });
          }
          if (
            request.method === "PUT" &&
            (url.pathname.startsWith("/projects/my-project/files/") ||
              url.pathname.startsWith("/projects/project-123/files/"))
          ) {
            const link = await readProjectLink(projectDir);
            assertEquals(link?.projectId, "project-123");
            assertEquals(link?.projectSlug, "my-project");
            assertEquals(
              JSON.parse(await Deno.readTextFile(`${projectDir}/veryfront.json`)).projectSlug,
              "my-project",
            );
            return Response.json({ error: "upload failed" }, { status: 500 });
          }

          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await assertRejects(
          () => pushCommand({ projectDir, quiet: true, inferredProject: "create" }),
          Error,
          "failed",
        );

        const link = await readProjectLink(projectDir);
        assertEquals(link?.projectId, "project-123");
        assertEquals(link?.projectSlug, "my-project");
        assertEquals(
          JSON.parse(await Deno.readTextFile(`${projectDir}/veryfront.json`)).projectSlug,
          "my-project",
        );
      } finally {
        globalThis.fetch = originalFetch;
        envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
        _resetEnvironmentConfig();
      }
    });
  });

  it("does not reserve alternative projects for explicit slug sources", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));
    const requestedSlugs: string[] = [];

    try {
      Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
      Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        if (
          request.method === "GET" &&
          (url.pathname === "/projects/my-project" ||
            url.pathname === "/projects/my-project/files")
        ) {
          return Response.json({ error: "not found" }, { status: 404 });
        }
        if (request.method === "POST" && url.pathname === "/projects") {
          requestedSlugs.push((await request.json() as { slug: string }).slug);
          return Response.json({ error: "taken" }, { status: 409 });
        }
        throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
      }) as typeof fetch;

      const scenarios: Array<{
        prepare: (projectDir: string) => Promise<void>;
        options?: { projectSlug: string };
        message: string;
      }> = [
        {
          prepare: () => {
            Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
            return Promise.resolve();
          },
          message: "Update or remove VERYFRONT_PROJECT_SLUG",
        },
        {
          prepare: async (projectDir) => {
            Deno.env.delete("VERYFRONT_PROJECT_SLUG");
            await Deno.writeTextFile(
              `${projectDir}/veryfront.config.ts`,
              'export default { projectSlug: "my-project" };\n',
            );
          },
          message: "Update projectSlug in veryfront.config.ts",
        },
        {
          prepare: () => {
            Deno.env.delete("VERYFRONT_PROJECT_SLUG");
            return Promise.resolve();
          },
          options: { projectSlug: "my-project" },
          message: "Use a different --project value",
        },
      ];

      for (const scenario of scenarios) {
        await withGitProject(async ({ projectDir }) => {
          await scenario.prepare(projectDir);
          _resetEnvironmentConfig();
          await assertRejects(
            () =>
              pushCommand({
                projectDir,
                branch: "main",
                force: true,
                quiet: true,
                ...scenario.options,
              }),
            Error,
            scenario.message,
          );
        });
      }

      assertEquals(requestedSlugs, ["my-project", "my-project", "my-project"]);
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("keeps a resolved dev project ID when its shared-association slug disappears", async () => {
    const envKeys = [
      "VERYFRONT_API_TOKEN",
      "VERYFRONT_API_URL",
      "VERYFRONT_PROJECT_SLUG",
      "TENANT_PROJECT_SLUG",
      "VERYFRONT_PROJECT_ID",
      "TENANT_PROJECT_ID",
    ];
    const saved = envKeys.map((key) => Deno.env.get(key));
    const requests: string[] = [];
    try {
      Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
      Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
      for (const key of envKeys.slice(2)) Deno.env.delete(key);
      _resetEnvironmentConfig();
      await withGitProject(async ({ projectDir }) => {
        await Deno.writeTextFile(
          `${projectDir}/veryfront.json`,
          JSON.stringify({ projectSlug: "stale-slug" }),
        );
        await withMockFetch((input, init) => {
          const request = input instanceof Request ? input : new Request(input, init);
          requests.push(`${request.method} ${new URL(request.url).pathname}`);
          return Promise.resolve(Response.json({ error: "not found" }, { status: 404 }));
        }, async () => {
          await assertRejects(
            () =>
              pushCommand({
                projectDir,
                projectSlug: "stale-slug",
                projectId: "resolved-project-id",
                quiet: true,
              }),
            Error,
            'Project "resolved-project-id" was not found',
          );
        });
      });
      assertEquals(requests, ["GET /projects/resolved-project-id"]);
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, saved[index]));
      _resetEnvironmentConfig();
    }
  });

  it("fails closed when an explicit project ID is missing", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = [
      "VERYFRONT_API_TOKEN",
      "VERYFRONT_API_URL",
      "VERYFRONT_PROJECT_SLUG",
      "TENANT_PROJECT_SLUG",
      "VERYFRONT_PROJECT_ID",
      "TENANT_PROJECT_ID",
    ];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));
    const requests: string[] = [];

    try {
      Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
      Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
      Deno.env.delete("VERYFRONT_PROJECT_SLUG");
      Deno.env.delete("TENANT_PROJECT_SLUG");
      Deno.env.set("VERYFRONT_PROJECT_ID", "missing-project-id");
      Deno.env.delete("TENANT_PROJECT_ID");
      _resetEnvironmentConfig();

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        requests.push(`${request.method} ${url.pathname}`);
        return Response.json({ error: "not found" }, { status: 404 });
      }) as typeof fetch;

      for (const dryRun of [true, false]) {
        await withGitProject(async ({ projectDir }) => {
          await assertRejects(
            () => pushCommand({ projectDir, dryRun, quiet: true }),
            Error,
            'Project "missing-project-id" was not found',
          );
        });
      }

      assertEquals(requests, [
        "GET /projects/missing-project-id",
        "GET /projects/missing-project-id",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("classifies a project link this account cannot see as project-link-stale", async () => {
    // Switching accounts leaves .veryfront/project.json pointing at a project
    // the new token cannot read. The lookup 404s by uuid, which used to reach
    // the CLI boundary as a bare Error and render as [unknown-error].
    const envKeys = [
      "VERYFRONT_API_TOKEN",
      "VERYFRONT_API_URL",
      "VERYFRONT_PROJECT_SLUG",
      "TENANT_PROJECT_SLUG",
      "VERYFRONT_PROJECT_ID",
      "TENANT_PROJECT_ID",
    ];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        for (const key of envKeys.slice(2)) Deno.env.delete(key);
        _resetEnvironmentConfig();

        await writeProjectLink(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "11111111-2222-4333-8444-555555555555",
          projectSlug: "other-account-project",
        });

        const error = await withMockFetch(
          () => Promise.resolve(Response.json({ error: "not found" }, { status: 404 })),
          async () => {
            try {
              await pushCommand({ projectDir, quiet: true });
            } catch (thrown) {
              return thrown;
            }
            throw new Error("Expected push to reject");
          },
        );

        assertInstanceOf(error, VeryfrontError);
        assertEquals(error.slug, "project-link-stale");
        assertEquals(error.exitCode, 1);
        assertEquals(error.context, {
          reference: "11111111-2222-4333-8444-555555555555",
          projectId: "11111111-2222-4333-8444-555555555555",
          projectSlug: "other-account-project",
          source: "local-link",
          sourceName: ".veryfront/project.json",
        });

        const rendered = stripAnsi(formatCLIError(error, { color: false, verbose: false }));
        assertStringIncludes(rendered, "[project-link-stale]");
        assertEquals(
          rendered.includes("[unknown-error]"),
          false,
          "a stale project link must not degrade to the unclassified error",
        );
        // Both identifiers, so the user can tell which project the link names.
        assertStringIncludes(
          rendered,
          'Project "other-account-project" (11111111-2222-4333-8444-555555555555) was not found.',
        );
        assertStringIncludes(rendered, ".veryfront/project.json");
        assertStringIncludes(rendered, "veryfront link <slug>");
        // The registry suggestion is one static string, and this raise site is
        // `push`. `veryfront up` creates the project *and* publishes a live
        // Preview deployment, so a remedy that names it hands a push or CI
        // user a deploy they never asked for. Once unlinked, push resolves the
        // inferred slug and re-links on the next run.
        assertStringIncludes(rendered, "veryfront push");
        assertEquals(
          rendered.includes("veryfront up"),
          false,
          "the remedy must not send a push user through a deployment",
        );
        // veryfront.json's projectSlug outranks the link, so the remedy for a
        // new project is veryfront unlink, which removes both.
        assertStringIncludes(error.suggestion ?? "", "run veryfront unlink, then veryfront push");
      });
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("classifies a veryfront.json slug written with the local link as project-link-stale", async () => {
    // push and up write veryfront.json's projectSlug with the link, and the
    // lookup uses the link's id, so its 404 is the stale link's.
    const envKeys = [
      "VERYFRONT_API_TOKEN",
      "VERYFRONT_API_URL",
      "VERYFRONT_PROJECT_SLUG",
      "TENANT_PROJECT_SLUG",
      "VERYFRONT_PROJECT_ID",
      "TENANT_PROJECT_ID",
    ];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        for (const key of envKeys.slice(2)) Deno.env.delete(key);
        _resetEnvironmentConfig();

        await writeProjectLink(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "11111111-2222-4333-8444-555555555555",
          projectSlug: "other-account-project",
        });
        await Deno.writeTextFile(
          `${projectDir}/veryfront.json`,
          JSON.stringify({ projectSlug: "other-account-project" }),
        );

        const error = await withMockFetch(
          () => Promise.resolve(Response.json({ error: "not found" }, { status: 404 })),
          async () => {
            try {
              await pushCommand({ projectDir, quiet: true });
            } catch (thrown) {
              return thrown;
            }
            throw new Error("Expected push to reject");
          },
        );

        assertInstanceOf(error, VeryfrontError);
        assertEquals(error.slug, "project-link-stale");
        assertEquals((error.context as { source?: string } | undefined)?.source, "json-config");
      });
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("does not blame the local link for a VERYFRONT_PROJECT_ID that 404s", async () => {
    // VERYFRONT_PROJECT_ID also resolves by id, so `byId` alone would have
    // classified it as a stale local link and told the user to delete
    // .veryfront/project.json -- a file this reference does not come from.
    const envKeys = [
      "VERYFRONT_API_TOKEN",
      "VERYFRONT_API_URL",
      "VERYFRONT_PROJECT_SLUG",
      "TENANT_PROJECT_SLUG",
      "VERYFRONT_PROJECT_ID",
      "TENANT_PROJECT_ID",
    ];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.delete("VERYFRONT_PROJECT_SLUG");
        Deno.env.delete("TENANT_PROJECT_SLUG");
        Deno.env.delete("TENANT_PROJECT_ID");
        Deno.env.set("VERYFRONT_PROJECT_ID", "11111111-2222-4333-8444-555555555555");
        _resetEnvironmentConfig();

        const error = await withMockFetch(
          () => Promise.resolve(Response.json({ error: "not found" }, { status: 404 })),
          async () => {
            try {
              await pushCommand({ projectDir, quiet: true });
            } catch (thrown) {
              return thrown;
            }
            throw new Error("Expected push to reject");
          },
        );

        assertEquals(
          error instanceof VeryfrontError,
          false,
          "an environment-supplied project id is not a stale local link",
        );
        assertStringIncludes(
          (error as Error).message,
          "Check VERYFRONT_PROJECT_ID",
        );
        assertEquals(
          (error as Error).message.includes(".veryfront/project.json"),
          false,
          "the generic message must not name a file this reference never came from",
        );
      });
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });
});

describe("push in a folder with no linked project", () => {
  const ENV_KEYS = [
    "VERYFRONT_API_TOKEN",
    "VERYFRONT_API_URL",
    "VERYFRONT_API_BASE_URL",
    "VERYFRONT_PROJECT_SLUG",
    "TENANT_PROJECT_SLUG",
    "VERYFRONT_PROJECT_ID",
    "TENANT_PROJECT_ID",
  ];
  const UNLINKED_MESSAGE =
    "No Veryfront project is linked to this folder. Run veryfront up to create one, or pass --project <slug> to push to an existing project.";

  async function withUnlinkedProject(
    test: (projectDir: string, requests: string[]) => Promise<void>,
    respond: (request: Request, url: URL) => Promise<Response | null> | Response | null = () =>
      null,
  ): Promise<void> {
    const savedEnv = ENV_KEYS.map((key) => Deno.env.get(key));
    await withGitProject(async ({ projectDir }) => {
      const requests: string[] = [];
      try {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        for (const key of ENV_KEYS.slice(2)) Deno.env.delete(key);
        await Deno.writeTextFile(
          `${projectDir}/package.json`,
          `${JSON.stringify({ name: "my-project" }, null, 2)}\n`,
        );
        _resetEnvironmentConfig();
        await withMockFetch(async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          requests.push(`${request.method} ${url.pathname}`);
          const response = await respond(request, url);
          if (response) return response;
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }, () => test(projectDir, requests));
      } finally {
        ENV_KEYS.forEach((key, index) => restoreEnv(key, savedEnv[index]));
        _resetEnvironmentConfig();
      }
    });
  }

  /** Run `test` with stdout as a terminal, answering every prompt with `answer`. */
  async function withTerminalAnswer(
    answer: string,
    test: (questions: string[]) => Promise<void>,
  ): Promise<void> {
    const questions: string[] = [];
    const originalPrompt = globalThis.prompt;
    const ownIsTerminal = Object.getOwnPropertyDescriptor(Deno.stdout, "isTerminal");
    globalThis.prompt = (message?: string) => {
      questions.push(stripAnsi(message ?? ""));
      return answer;
    };
    Object.defineProperty(Deno.stdout, "isTerminal", { value: () => true, configurable: true });
    try {
      await test(questions);
    } finally {
      globalThis.prompt = originalPrompt;
      if (ownIsTerminal) Object.defineProperty(Deno.stdout, "isTerminal", ownIsTerminal);
      else delete (Deno.stdout as { isTerminal?: unknown }).isTerminal;
    }
  }

  it("stops before any request when nobody can be asked", async () => {
    await withUnlinkedProject(async (projectDir, requests) => {
      for (const dryRun of [false, true]) {
        const error = await assertRejects(
          () => pushCommand({ projectDir, quiet: true, dryRun }),
          VeryfrontError,
        );
        assertInstanceOf(error, VeryfrontError);
        assertEquals(error.slug, "invalid-argument");
        assertEquals(error.exitCode, 2);
        assertEquals(error.message, UNLINKED_MESSAGE);
      }
      assertEquals(requests, []);
      assertEquals(await readProjectLink(projectDir), null);
    });
  });

  it("names the existing project it would use, and links it without creating one", async () => {
    const choices: InferredProjectChoice[] = [];
    const uploaded = new Map<string, string>();
    await withUnlinkedProject(
      async (projectDir, requests) => {
        await pushCommand({
          projectDir,
          quiet: true,
          inferredProject: (choice) => {
            choices.push(choice);
            return Promise.resolve(true);
          },
        });

        assertEquals(choices, [{
          slug: "my-project",
          existing: { id: "project-123", slug: "my-project" },
        }]);
        assertEquals(requests.includes("POST /projects"), false);
        const link = await readProjectLink(projectDir);
        assertEquals(link?.projectId, "project-123");
        assertEquals(link?.projectSlug, "my-project");
      },
      async (request, url) => {
        if (request.method === "GET" && url.pathname === "/projects/my-project") {
          return Response.json({ id: "project-123", slug: "my-project" });
        }
        if (request.method === "GET" && url.pathname === "/projects/project-123/files") {
          return Response.json({
            data: [...uploaded].map(([path, content], index) => ({
              path,
              content,
              version_id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
            })),
            page_info: {},
          });
        }
        if (request.method === "PUT" && url.pathname.startsWith("/projects/project-123/files/")) {
          const body = await request.json() as { content: string };
          uploaded.set(decodeURIComponent(url.pathname.split("/").at(-1) ?? ""), body.content);
          return Response.json({});
        }
        if (request.method === "GET" && url.pathname === "/projects/project-123") {
          return Response.json({ id: "project-123", slug: "my-project" });
        }
        return null;
      },
    );
  });

  it("stops without creating a project when the answer is no", async () => {
    await withUnlinkedProject(
      async (projectDir, requests) => {
        const error = await assertRejects(
          () =>
            pushCommand({
              projectDir,
              quiet: true,
              inferredProject: () => Promise.resolve(false),
            }),
          VeryfrontError,
        );
        assertInstanceOf(error, VeryfrontError);
        assertEquals(error.message, UNLINKED_MESSAGE);
        assertEquals(requests, ["GET /projects/my-project"]);
        assertEquals(await readProjectLink(projectDir), null);
      },
      (request, url) =>
        request.method === "GET" && url.pathname === "/projects/my-project"
          ? Response.json({ error: "not found" }, { status: 404 })
          : null,
    );
  });

  it("asks in a terminal and stops with nothing created when the answer is no", async () => {
    await withUnlinkedProject(
      (projectDir, requests) =>
        withTerminalAnswer("n", async (questions) => {
          const error = await assertRejects(() => pushCommand({ projectDir }), VeryfrontError);

          assertInstanceOf(error, VeryfrontError);
          assertEquals(error.exitCode, 2);
          assertEquals(error.message, UNLINKED_MESSAGE);
          assertEquals(error.context, { inferredSlug: "my-project", declined: true });
          assertEquals(questions, [
            'No Veryfront project is linked to this folder. Create project "my-project"? [y/N] ',
          ]);
          assertEquals(requests, ["GET /projects/my-project"]);
          assertEquals(await readProjectLink(projectDir), null);
        }),
      (request, url) =>
        request.method === "GET" && url.pathname === "/projects/my-project"
          ? Response.json({ error: "not found" }, { status: 404 })
          : null,
    );
  });

  it("asks in a terminal and pushes to the existing project once the answer is yes", async () => {
    const uploaded = new Map<string, string>();
    await withUnlinkedProject(
      (projectDir, requests) =>
        withTerminalAnswer("y", async (questions) => {
          // `force` skips the remote-conflict check, whose spinner replaces the
          // running one without stopping it in a terminal.
          await pushCommand({ projectDir, force: true });

          assertEquals(questions, [
            'No Veryfront project is linked to this folder. Push to your existing project "my-project"? [y/N] ',
          ]);
          assertEquals(requests.includes("POST /projects"), false);
          assertEquals(uploaded.has("package.json"), true);
          const link = await readProjectLink(projectDir);
          assertEquals(link?.projectId, "project-123");
          assertEquals(link?.projectSlug, "my-project");
        }),
      async (request, url) => {
        if (request.method === "GET" && url.pathname === "/projects/my-project") {
          return Response.json({ id: "project-123", slug: "my-project" });
        }
        if (request.method === "GET" && url.pathname === "/projects/project-123/files") {
          return Response.json({
            data: [...uploaded].map(([path, content], index) => ({
              path,
              content,
              version_id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
            })),
            page_info: {},
          });
        }
        if (request.method === "PUT" && url.pathname.startsWith("/projects/project-123/files/")) {
          const body = await request.json() as { content: string };
          uploaded.set(decodeURIComponent(url.pathname.split("/").at(-1) ?? ""), body.content);
          return Response.json({});
        }
        if (request.method === "GET" && url.pathname === "/projects/project-123") {
          return Response.json({ id: "project-123", slug: "my-project" });
        }
        return null;
      },
    );
  });

  it("does not ask under --yes, --quiet or JSON mode, even in a terminal", async () => {
    const modes: Array<{ name: string; quiet: boolean; enter: () => void }> = [
      // The router turns `--yes` into auto-confirm, which must not answer this.
      { name: "--yes", quiet: false, enter: () => setAutoConfirm(true) },
      { name: "--quiet", quiet: true, enter: () => {} },
      { name: "--json", quiet: false, enter: () => setJsonMode(true) },
    ];
    await withUnlinkedProject((projectDir, requests) =>
      withTerminalAnswer("y", async (questions) => {
        for (const mode of modes) {
          mode.enter();
          try {
            const error = await assertRejects(
              () => pushCommand({ projectDir, quiet: mode.quiet }),
              VeryfrontError,
            );
            assertInstanceOf(error, VeryfrontError);
            assertEquals(error.exitCode, 2, mode.name);
            assertEquals(error.message, UNLINKED_MESSAGE, mode.name);
            assertEquals(error.context, { inferredSlug: "my-project", declined: false }, mode.name);
          } finally {
            resetInteractiveMode();
            setJsonMode(false);
          }
        }
        assertEquals(questions, []);
        assertEquals(requests, []);
        assertEquals(await readProjectLink(projectDir), null);
      })
    );
  });
});

describe("push dry-run project bootstrap", () => {
  it("does not create a missing project when targeting main", async () => {
    await assertMissingProjectDryRunDoesNotMutate("main");
  });

  it("does not create a missing project or branch when targeting a named branch", async () => {
    await assertMissingProjectDryRunDoesNotMutate("feature-x");
  });

  it("does not rewrite an existing local project link", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = [
      "VERYFRONT_API_TOKEN",
      "VERYFRONT_API_URL",
      "VERYFRONT_PROJECT_SLUG",
      "VERYFRONT_PROJECT_ID",
    ];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        for (const key of envKeys.slice(2)) Deno.env.delete(key);
        _resetEnvironmentConfig();

        await writeProjectLink(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "stale-slug",
        });
        const linkPath = `${projectDir}/.veryfront/project.json`;
        const originalLink = await Deno.readTextFile(linkPath);

        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);

          if (request.method === "GET" && url.pathname === "/projects/project-123/files") {
            return Response.json({ data: [], page_info: {} });
          }
          if (request.method === "GET" && url.pathname === "/projects/project-123") {
            return Response.json({ id: "project-123", slug: "canonical-slug" });
          }

          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({
          projectDir,
          dryRun: true,
          quiet: true,
        });

        assertEquals(await Deno.readTextFile(linkPath), originalLink);
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });
});

describe("push permission errors", () => {
  it("propagates upload permission classification and source to the command caller", async () => {
    const envKeys = [
      "VERYFRONT_API_TOKEN",
      "VERYFRONT_API_URL",
      "VERYFRONT_API_BASE_URL",
      "VERYFRONT_PROJECT_SLUG",
      "TENANT_PROJECT_SLUG",
      "VERYFRONT_PROJECT_ID",
      "TENANT_PROJECT_ID",
    ];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));
    try {
      for (const key of envKeys) Deno.env.delete(key);
      Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
      Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
      Deno.env.set("VERYFRONT_PROJECT_SLUG", "test-project");
      _resetEnvironmentConfig();
      await withGitProject(async ({ projectDir }) => {
        const transport = ((input: string | URL | Request, init?: RequestInit) => {
          const request = new Request(input, init);
          const path = new URL(request.url).pathname;
          if (request.method === "GET" && path === "/projects/test-project/files") {
            return Promise.resolve(Response.json({ data: [], page_info: {} }));
          }
          if (request.method === "GET" && path === "/projects/test-project") {
            return Promise.resolve(Response.json({ id: "project-id", slug: "test-project" }));
          }
          if (request.method === "PUT" && path.includes("/files/")) {
            return Promise.resolve(Response.json({ message: "Forbidden" }, { status: 403 }));
          }
          throw new Error(`Unexpected request: ${request.method} ${path}`);
        }) as typeof fetch;
        const error = await assertRejects(
          () => pushCommand({ projectDir, quiet: true, transport }),
          VeryfrontError,
          "Permission denied",
        );
        assertInstanceOf(error, VeryfrontError);
        assertEquals(error.slug, "permission-denied");
        assertStringIncludes(error.message, "shell environment");
        assertEquals((error.context as Record<string, unknown> | undefined)?.tokenSource, "env");
      });
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });
});

describe("forced push permission context", () => {
  for (const prune of [false, true]) {
    it(`preserves token source after protected deletion during forced repair (prune=${prune})`, async () => {
      const keys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
      const saved = keys.map((key) => Deno.env.get(key));
      try {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "test-project");
        _resetEnvironmentConfig();
        await withGitProject(async ({ projectDir }) => {
          const files = new Map([
            ["app.ts", "remote"],
            [".env.production", "SECRET=<REDACTED>"],
          ]);
          let lists = 0;
          let uploads = 0;
          const transport = (async (input: string | URL | Request, init?: RequestInit) => {
            const request = new Request(input, init);
            const path = new URL(request.url).pathname;
            if (request.method === "GET" && path.endsWith("/files")) {
              if (++lists === 2) files.set("app.ts", "changed after upload");
              return Response.json({
                data: [...files].map(([path, content]) => ({ path, content })),
                page_info: {},
              });
            }
            if (request.method === "GET") {
              return Response.json({ id: "project-id", slug: "test-project" });
            }
            const file = decodeURIComponent(path.split("/files/")[1]!);
            if (request.method === "DELETE") {
              files.delete(file);
              return Response.json({});
            }
            if (request.method === "PUT") {
              if (++uploads > 1) {
                return Response.json({ message: "SERVER REASON" }, { status: 403 });
              }
              files.set(file, (await request.json()).content);
              return Response.json({});
            }
            throw new Error(`Unexpected request: ${request.method} ${path}`);
          }) as typeof fetch;
          const error = await assertRejects(
            () => pushCommand({ projectDir, force: true, prune, quiet: true, transport }),
            VeryfrontError,
            "Permission denied",
          );
          assertInstanceOf(error, VeryfrontError);
          assertEquals((error.context as Record<string, unknown> | undefined)?.tokenSource, "env");
          if (prune) {
            assertEquals((error.context as Record<string, unknown> | undefined)?.protectedDeleted, [
              ".env.production",
            ]);
          }
          assertEquals(uploads, 2);
        });
      } finally {
        keys.forEach((key, index) => restoreEnv(key, saved[index]));
        _resetEnvironmentConfig();
      }
    });
  }
});

describe("uploadFiles", () => {
  for (
    const [source, label] of [
      ["env", "shell environment"],
      ["env-file", "project .env file"],
      ["config-file", "config file"],
      ["token-store", "veryfront login"],
    ] as const
  ) {
    it(`reports upload permission denied with ${source} token source`, async () => {
      let requests = 0;
      const client = createApiClient(
        {
          apiUrl: "https://api.example.test",
          apiToken: "read-only-test-token",
          apiTokenSource: source,
          projectSlug: "test-project",
        },
        (() => {
          requests++;
          return Promise.resolve(Response.json({ message: "Forbidden" }, { status: 403 }));
        }) as typeof fetch,
      );
      const result = await uploadFiles(client, "test-project", null, [
        { path: "app.ts", content: "first" },
        { path: "other.ts", content: "second" },
      ], false);
      const error = result.permissionError;
      assertInstanceOf(error, VeryfrontError);
      assertStringIncludes(error.message, "Permission denied");
      assertEquals(error.slug, "permission-denied");
      assertStringIncludes(error.message, label);
      assertStringIncludes(error.message, "Forbidden");
      if (source === "env-file") assertStringIncludes(error.message, "remove or rename");
      assertEquals(error.message.includes("read-only-test-token"), false);
      assertEquals(requests, 1);
    });
  }

  it("preserves successful uploads before permission denial", async () => {
    let requests = 0;
    const client = createApiClient(
      {
        apiUrl: "https://api.example.test",
        apiToken: "read-only-test-token",
        apiTokenSource: "env",
        projectSlug: "test-project",
      },
      (() => {
        requests++;
        return Promise.resolve(
          requests === 1
            ? Response.json({ ok: true })
            : Response.json({ message: "Forbidden" }, { status: 403 }),
        );
      }) as typeof fetch,
    );
    const result = await uploadFiles(client, "test-project", null, [
      { path: "first.ts", content: "first" },
      { path: "denied.ts", content: "second" },
      { path: "unattempted.ts", content: "third" },
    ], false);
    assertInstanceOf(result.permissionError, VeryfrontError);
    assertEquals(result.applied, ["first.ts"]);
    assertEquals(result.uploaded, 1);
    assertEquals(result.failed, 1);
    assertEquals(requests, 2);
  });

  it("keeps an annotated forced create conditional and preserves a concurrent file", async () => {
    const path = "knowledge/acme/doc.md";
    const metadata = { _veryfront: { okf: { bundle_root_path: "knowledge/acme" } } };
    const plan = await planPushChanges({
      localFiles: [{ path, content: "local\r\n", metadata }],
      remoteFiles: [],
      baselineFiles: {},
      deletePaths: [],
      force: true,
    });
    assertEquals(plan.uploads, [{ path, content: "local\r\n", metadata, expectedAbsent: true }]);
    const concurrent = { content: "concurrent", metadata: { _veryfront: { unknown: false } } };
    const before = structuredClone(concurrent);
    const client = createMockClient({
      put: (_url: string, body?: unknown, options?: unknown) => {
        assertEquals(options, { retryPolicy: "none" });
        if (body && typeof body === "object" && "expected_absent" in body && body.expected_absent) {
          return Promise.reject(Object.assign(new Error("File was created"), { status: 409 }));
        }
        throw new Error("Annotated create must not overwrite the concurrent file");
      },
    });
    const result = await uploadFiles(client, "my-project", "branch-123", plan.uploads, false);
    assertEquals(result, { uploaded: 0, failed: 0, conflicts: [path], applied: [] });
    assertEquals(concurrent, before);
  });

  it("omits derived metadata on updates even when passed a scanned annotated file", async () => {
    const bodies: unknown[] = [];
    const client = createMockClient({
      put: (_url: string, body?: unknown) => {
        bodies.push(body);
        return Promise.resolve({});
      },
    });
    await uploadFiles(client, "my-project", null, [{
      path: "knowledge/acme/doc.md",
      content: "unchanged bytes\r\n",
      metadata: { _veryfront: { okf: { bundle_root_path: "knowledge/acme" } } },
      expectedVersionId: "observed-version",
    }], false);
    assertEquals(bodies, [{
      content: "unchanged bytes\r\n",
      expected_version_id: "observed-version",
    }]);
  });

  it("sends update and create preconditions", async () => {
    const capturedBodies: unknown[] = [];
    const capturedOptions: unknown[] = [];
    const mockClient = createMockClient({
      put: (_url: string, body?: unknown, options?: unknown) => {
        capturedBodies.push(body);
        capturedOptions.push(options);
        return Promise.resolve({});
      },
    });

    const result = await uploadFiles(
      mockClient,
      "my-project",
      null,
      [
        {
          path: "existing.ts",
          content: "updated",
          expectedVersionId: "version-current",
        },
        { path: "new.ts", content: "new", expectedAbsent: true },
      ],
      false,
    );

    assertEquals(capturedBodies, [
      { content: "updated", expected_version_id: "version-current" },
      { content: "new", expected_absent: true },
    ]);
    assertEquals(capturedOptions, [
      { retryPolicy: "none" },
      { retryPolicy: "none" },
    ]);
    assertEquals(result, {
      uploaded: 2,
      failed: 0,
      conflicts: [],
      applied: ["existing.ts", "new.ts"],
    });
  });

  it("should upload files to branch endpoint when branchId is provided", async () => {
    const capturedUrls: string[] = [];
    const capturedBodies: unknown[] = [];
    const capturedOptions: Array<ApiReadOptions | undefined> = [];

    const mockClient = createMockClient({
      put: (url: string, body?: unknown, options?: ApiReadOptions) => {
        capturedUrls.push(url);
        capturedBodies.push(body);
        capturedOptions.push(options);
        return Promise.resolve({});
      },
    });

    const ops: UploadOp[] = [
      { path: "pages/index.tsx", content: "export default function Home() {}" },
    ];

    const result = await uploadFiles(mockClient, "my-project", "branch-123", ops, false);

    assertEquals(capturedUrls.length, 1);
    assertEquals(
      capturedUrls[0],
      "/projects/my-project/files/pages%2Findex.tsx?branch_id=branch-123",
    );
    assertEquals(capturedBodies[0], { content: "export default function Home() {}" });
    assertEquals(capturedOptions, [undefined]);
    assertEquals(result.uploaded, 1);
    assertEquals(result.failed, 0);
  });

  it("should upload files to main endpoint when branchId is null", async () => {
    const capturedUrls: string[] = [];

    const mockClient = createMockClient({
      put: (url: string) => {
        capturedUrls.push(url);
        return Promise.resolve({});
      },
    });

    const ops: UploadOp[] = [
      { path: "pages/index.tsx", content: "export default function Home() {}" },
    ];

    const result = await uploadFiles(mockClient, "my-project", null, ops, false);

    assertEquals(capturedUrls.length, 1);
    assertEquals(capturedUrls[0], "/projects/my-project/files/pages%2Findex.tsx");
    assertEquals(result.uploaded, 1);
    assertEquals(result.failed, 0);
  });

  it("should handle multiple files", async () => {
    const capturedUrls: string[] = [];

    const mockClient = createMockClient({
      put: (url: string) => {
        capturedUrls.push(url);
        return Promise.resolve({});
      },
    });

    const ops: UploadOp[] = [
      { path: "pages/index.tsx", content: "content1" },
      { path: "pages/about.tsx", content: "content2" },
      { path: "api/users.ts", content: "content3" },
    ];

    const result = await uploadFiles(mockClient, "my-project", "branch-123", ops, false);

    assertEquals(capturedUrls.length, 3);
    assertEquals(result.uploaded, 3);
    assertEquals(result.failed, 0);
  });

  it("should encode file paths with special characters", async () => {
    const capturedUrls: string[] = [];

    const mockClient = createMockClient({
      put: (url: string) => {
        capturedUrls.push(url);
        return Promise.resolve({});
      },
    });

    const ops: UploadOp[] = [
      { path: "pages/[id]/index.tsx", content: "content" },
    ];

    const result = await uploadFiles(mockClient, "my-project", null, ops, false);

    assertEquals(capturedUrls[0], "/projects/my-project/files/pages%2F%5Bid%5D%2Findex.tsx");
    assertEquals(result.uploaded, 1);
  });

  it("should handle dry run without making API calls", async () => {
    let putCalled = false;

    const mockClient = createMockClient({
      put: () => {
        putCalled = true;
        return Promise.resolve({});
      },
    });

    const ops: UploadOp[] = [
      { path: "pages/index.tsx", content: "content" },
      { path: "pages/about.tsx", content: "content2" },
    ];

    const result = await uploadFiles(mockClient, "my-project", "branch-123", ops, true);

    assertEquals(putCalled, false);
    assertEquals(result.uploaded, 2);
    assertEquals(result.failed, 0);
    assertEquals(result.applied, []);
  });

  it("should count failed uploads correctly", async () => {
    let callCount = 0;

    const mockClient = createMockClient({
      put: () => {
        callCount++;
        if (callCount === 2) return Promise.reject(new Error("API error"));
        return Promise.resolve({});
      },
    });

    const ops: UploadOp[] = [
      { path: "pages/index.tsx", content: "content1" },
      { path: "pages/about.tsx", content: "content2" },
      { path: "pages/contact.tsx", content: "content3" },
    ];

    const result = await uploadFiles(mockClient, "my-project", "branch-123", ops, false);

    assertEquals(result.uploaded, 2);
    assertEquals(result.failed, 1);
  });

  it("should handle empty ops array", async () => {
    const mockClient = createMockClient({
      put: () => Promise.resolve({}),
    });

    const result = await uploadFiles(mockClient, "my-project", "branch-123", [], false);

    assertEquals(result.uploaded, 0);
    assertEquals(result.failed, 0);
  });

  it("reports a precondition conflict with its path", async () => {
    const conflict = Object.assign(new Error("File changed"), { status: 409 });
    const mockClient = createMockClient({
      put: () => Promise.reject(conflict),
    });

    const result = await uploadFiles(
      mockClient,
      "my-project",
      null,
      [{ path: "app.ts", content: "local", expectedVersionId: "version-current" }],
      false,
    );

    assertEquals(result, { uploaded: 0, failed: 0, conflicts: ["app.ts"], applied: [] });
  });

  it("reports applied uploads before the first precondition conflict", async () => {
    let calls = 0;
    const conflict = Object.assign(new Error("File changed"), { status: 409 });
    const mockClient = createMockClient({
      put: () => {
        calls++;
        return calls === 1 ? Promise.resolve({}) : Promise.reject(conflict);
      },
    });

    const result = await uploadFiles(
      mockClient,
      "my-project",
      null,
      [
        { path: "applied.ts", content: "local", expectedVersionId: "version-1" },
        { path: "conflict.ts", content: "local", expectedVersionId: "version-2" },
      ],
      false,
    );

    assertEquals(result, {
      uploaded: 1,
      failed: 0,
      conflicts: ["conflict.ts"],
      applied: ["applied.ts"],
    });
  });
});

describe("deleteFiles", () => {
  it("sends the observed version as a delete precondition", async () => {
    const urls: string[] = [];
    const mockClient = createMockClient({
      delete: (url: string) => {
        urls.push(url);
        return Promise.resolve({});
      },
    });

    const result = await deleteFiles(
      mockClient,
      "my-project",
      "00000000-0000-4000-8000-000000000010",
      [{ path: "old.ts", expectedVersionId: "00000000-0000-4000-8000-000000000020" }],
      false,
    );

    assertEquals(urls, [
      "/projects/my-project/files/old.ts?branch_id=00000000-0000-4000-8000-000000000010&expected_version_id=00000000-0000-4000-8000-000000000020",
    ]);
    assertEquals(result, { deleted: 1, failed: 0, conflicts: [], applied: ["old.ts"] });
  });

  it("reports a precondition conflict with its path", async () => {
    const conflict = Object.assign(new Error("File changed"), { status: 409 });
    const mockClient = createMockClient({ delete: () => Promise.reject(conflict) });

    const result = await deleteFiles(
      mockClient,
      "my-project",
      null,
      [{ path: "old.ts", expectedVersionId: "version-current" }],
      false,
    );

    assertEquals(result, { deleted: 0, failed: 0, conflicts: ["old.ts"], applied: [] });
  });

  it("does not report dry-run deletes as applied", async () => {
    let deleteCalled = false;
    const mockClient = createMockClient({
      delete: () => {
        deleteCalled = true;
        return Promise.resolve({});
      },
    });

    const result = await deleteFiles(
      mockClient,
      "my-project",
      null,
      [{ path: "old.ts", expectedVersionId: "version-current" }],
      true,
    );

    assertEquals(deleteCalled, false);
    assertEquals(result, { deleted: 1, failed: 0, conflicts: [], applied: [] });
  });

  it("reports applied deletes before the first precondition conflict", async () => {
    let calls = 0;
    const conflict = Object.assign(new Error("File changed"), { status: 409 });
    const mockClient = createMockClient({
      delete: () => {
        calls++;
        return calls === 1 ? Promise.resolve({}) : Promise.reject(conflict);
      },
    });

    const result = await deleteFiles(
      mockClient,
      "my-project",
      null,
      [
        { path: "deleted.ts", expectedVersionId: "version-1" },
        { path: "conflict.ts", expectedVersionId: "version-2" },
      ],
      false,
    );

    assertEquals(result, {
      deleted: 1,
      failed: 0,
      conflicts: ["conflict.ts"],
      applied: ["deleted.ts"],
    });
  });
});

describe("push divergence guard", () => {
  it("validates corrupt sync state before creating a missing preview branch", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        await Deno.mkdir(`${projectDir}/.veryfront`);
        await Deno.writeTextFile(`${projectDir}/.veryfront/sync-state.json`, "{invalid\n");
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let remoteRequestCount = 0;
        globalThis.fetch = (() => {
          remoteRequestCount++;
          throw new Error("Push must validate local sync state before remote requests");
        }) as typeof fetch;

        const error = await assertRejects(
          () => pushCommand({ projectDir, branch: "feature-x", quiet: true }),
          Error,
          "could not read .veryfront/sync-state.json",
        );

        assertEquals((error as Error & { slug?: string }).slug, "sync-state-invalid");
        assertEquals(remoteRequestCount, 0);
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("creates a missing preview branch from main and safely uploads local changes", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let branchCreated = false;
        let uploadApplied = false;
        const putRequests: Array<{ branchId: string | null; body: unknown }> = [];
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/branches") {
            return Response.json({
              data: branchCreated
                ? [{ id: "branch-123", name: "feature-x", project_id: "project-123" }]
                : [],
            });
          }
          if (request.method === "POST" && url.pathname === "/projects/my-project/branches") {
            branchCreated = true;
            return Response.json({
              id: "branch-123",
              name: "feature-x",
              projectId: "project-123",
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            const isBranch = url.searchParams.get("ref") === "branch:feature-x";
            return Response.json({
              data: [{
                path: "app.ts",
                content: isBranch && uploadApplied
                  ? "export const value = 1;\n"
                  : "export const value = 0;\n",
                version_id: isBranch
                  ? "00000000-0000-4000-8000-000000000011"
                  : "00000000-0000-4000-8000-000000000010",
              }],
              page_info: {},
            });
          }
          if (request.method === "PUT" && url.pathname.endsWith("/files/app.ts")) {
            uploadApplied = true;
            putRequests.push({
              branchId: url.searchParams.get("branch_id"),
              body: await request.json(),
            });
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, branch: "feature-x", quiet: true });

        assertEquals(branchCreated, true);
        assertEquals(putRequests, [{
          branchId: "branch-123",
          body: {
            content: "export const value = 1;\n",
            expected_version_id: "00000000-0000-4000-8000-000000000011",
          },
        }]);
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("lets --force overwrite a newly created preview branch that changed during creation", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let branchCreated = false;
        let uploaded = false;
        const putBodies: unknown[] = [];
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/branches") {
            return Response.json({
              data: branchCreated
                ? [{ id: "branch-123", name: "feature-x", project_id: "project-123" }]
                : [],
            });
          }
          if (request.method === "POST" && url.pathname === "/projects/my-project/branches") {
            branchCreated = true;
            return Response.json({
              id: "branch-123",
              name: "feature-x",
              projectId: "project-123",
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            const isBranch = url.searchParams.get("ref") === "branch:feature-x";
            return Response.json({
              data: [{
                path: "app.ts",
                content: isBranch
                  ? uploaded ? "export const value = 1;\n" : "export const value = 'studio';\n"
                  : "export const value = 0;\n",
                version_id: isBranch
                  ? "00000000-0000-4000-8000-000000000011"
                  : "00000000-0000-4000-8000-000000000010",
              }],
              page_info: {},
            });
          }
          if (request.method === "PUT" && url.pathname.endsWith("/files/app.ts")) {
            putBodies.push(await request.json());
            uploaded = true;
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, branch: "feature-x", force: true, quiet: true });

        assertEquals(branchCreated, true);
        assertEquals(putBodies, [{ content: "export const value = 1;\n" }]);
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("creates a missing preview branch even when it already matches local source", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let branchCreateCalls = 0;
        let putCalled = false;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/branches") {
            return Response.json({ data: [] });
          }
          if (request.method === "POST" && url.pathname === "/projects/my-project/branches") {
            branchCreateCalls++;
            return Response.json({
              id: "branch-123",
              name: "feature-x",
              projectId: "project-123",
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [{
                path: "app.ts",
                content: "export const value = 1;\n",
                version_id: "00000000-0000-4000-8000-000000000010",
              }],
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            putCalled = true;
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, branch: "feature-x", quiet: true });

        assertEquals(branchCreateCalls, 1);
        assertEquals(putCalled, false);
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("rejects a raced preview branch that changed before creation", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let createAttempted = false;
        let putCalled = false;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/branches") {
            return Response.json({
              data: createAttempted
                ? [{ id: "branch-123", name: "feature-x", project_id: "project-123" }]
                : [],
            });
          }
          if (request.method === "POST" && url.pathname === "/projects/my-project/branches") {
            createAttempted = true;
            return Response.json({ error: "already exists" }, { status: 409 });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            const branchContent = url.searchParams.get("ref") === "branch:feature-x";
            return Response.json({
              data: [{
                path: "app.ts",
                content: branchContent
                  ? "export const value = 'studio';\n"
                  : "export const value = 0;\n",
                version_id: branchContent
                  ? "00000000-0000-4000-8000-000000000011"
                  : "00000000-0000-4000-8000-000000000010",
              }],
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            putCalled = true;
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await assertRejects(
          () => pushCommand({ projectDir, branch: "feature-x", quiet: true }),
          Error,
          "Push rejected",
        );

        assertEquals(createAttempted, true);
        assertEquals(putCalled, false);
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("rejects a created preview branch whose copied snapshot changes before planning", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let branchCreated = false;
        let putCalled = false;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/branches") {
            return Response.json({ data: [] });
          }
          if (request.method === "POST" && url.pathname === "/projects/my-project/branches") {
            branchCreated = true;
            return Response.json({
              id: "branch-123",
              name: "feature-x",
              projectId: "project-123",
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            const branchContent = url.searchParams.get("ref") === "branch:feature-x";
            return Response.json({
              data: [{
                path: "app.ts",
                content: branchContent
                  ? "export const value = 'studio';\n"
                  : "export const value = 0;\n",
                version_id: branchContent
                  ? "00000000-0000-4000-8000-000000000011"
                  : "00000000-0000-4000-8000-000000000010",
              }],
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            putCalled = true;
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        const error = await assertRejects(
          () => pushCommand({ projectDir, branch: "feature-x", quiet: true }),
          Error,
          "Push rejected",
        );

        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertStringIncludes(error.message, '"app.ts"');
        assertEquals(branchCreated, true);
        assertEquals(putCalled, false);
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("records the applied baseline before rethrowing an upload conflict", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();
        await Deno.writeTextFile(`${projectDir}/app.ts`, "export const value = 2;\n");
        await Deno.writeTextFile(`${projectDir}/new.ts`, "export const next = 1;\n");
        await writeSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            "app.ts": {
              digest: await computeContentDigest("export const value = 1;\n"),
              versionId: "00000000-0000-4000-8000-000000000010",
            },
          },
        });

        let appliedPath: "app.ts" | "new.ts" | null = null;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [{
                path: "app.ts",
                content: "export const value = 1;\n",
                version_id: "00000000-0000-4000-8000-000000000010",
              }],
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            if (!appliedPath) {
              const path = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
              if (path !== "app.ts" && path !== "new.ts") {
                throw new Error(`Unexpected upload path: ${path}`);
              }
              appliedPath = path;
              return Response.json({});
            }
            return Response.json({ error: "changed" }, { status: 409 });
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        const error = await assertRejects(
          () => pushCommand({ projectDir, quiet: true }),
          Error,
          "Push rejected",
        );
        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        const target = await readSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          branch: "main",
        });
        assertEquals(appliedPath === "app.ts" || appliedPath === "new.ts", true);
        if (appliedPath === "app.ts") {
          assertEquals(
            target?.files["app.ts"]?.digest,
            await computeContentDigest("export const value = 2;\n"),
          );
          assertEquals(target?.files["new.ts"], undefined);
        } else {
          assertEquals(
            target?.files["app.ts"]?.digest,
            await computeContentDigest("export const value = 1;\n"),
          );
          assertEquals(
            target?.files["new.ts"]?.digest,
            await computeContentDigest("export const next = 1;\n"),
          );
        }
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("records the applied baseline before rethrowing a delete conflict", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();
        await Deno.remove(`${projectDir}/app.ts`);
        await writeSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            "app.ts": {
              digest: await computeContentDigest("export const value = 1;\n"),
              versionId: "00000000-0000-4000-8000-000000000010",
            },
            "old.ts": {
              digest: await computeContentDigest("export const old = 1;\n"),
              versionId: "00000000-0000-4000-8000-000000000020",
            },
          },
        });

        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: "export const value = 1;\n",
                  version_id: "00000000-0000-4000-8000-000000000010",
                },
                {
                  path: "old.ts",
                  content: "export const old = 1;\n",
                  version_id: "00000000-0000-4000-8000-000000000020",
                },
              ],
              page_info: {},
            });
          }
          if (request.method === "DELETE") {
            if (url.pathname.endsWith("/app.ts")) return Response.json({});
            return Response.json({ error: "changed" }, { status: 409 });
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        const error = await assertRejects(
          () => pushCommand({ projectDir, prune: true, quiet: true }),
          Error,
          "Push rejected",
        );
        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        const target = await readSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          branch: "main",
        });
        assertEquals(target?.files["app.ts"], undefined);
        assertEquals(
          target?.files["old.ts"]?.digest,
          await computeContentDigest("export const old = 1;\n"),
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("rejects a Studio edit made after the local baseline without sending a PUT", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();
        await writeSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            "app.ts": { digest: await computeContentDigest("export const value = 0;\n") },
          },
        });

        let putCalled = false;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [{
                path: "app.ts",
                content: "export const value = 'studio';\n",
                version_id: "00000000-0000-4000-8000-000000000010",
              }],
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            putCalled = true;
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        const error = await assertRejects(
          () => pushCommand({ projectDir, quiet: true }),
          Error,
          "Push rejected",
        );
        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertStringIncludes(error.message, '"app.ts"');
        assertStringIncludes(error.message, "veryfront push --force");
        assertEquals(putCalled, false);
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("rejects a remote change made after planning a no-op push", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();
        await writeSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            "app.ts": { digest: await computeContentDigest("export const value = 1;\n") },
          },
        });

        let fileListCalls = 0;
        let putCalled = false;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            return Response.json({
              data: [{
                path: "app.ts",
                content: fileListCalls === 1
                  ? "export const value = 1;\n"
                  : "export const value = 2;\n",
                version_id: fileListCalls === 1
                  ? "00000000-0000-4000-8000-000000000010"
                  : "00000000-0000-4000-8000-000000000011",
              }],
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            putCalled = true;
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        const error = await assertRejects(
          () => pushCommand({ projectDir, quiet: true }),
          Error,
          "Push rejected",
        );

        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertStringIncludes(error.message, '"app.ts"');
        assertEquals(fileListCalls, 2);
        assertEquals(putCalled, false);
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("rejects a remote change made after planning before sending a PUT", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();
        await writeSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            "app.ts": { digest: await computeContentDigest("export const value = 0;\n") },
            "remote-only.ts": {
              digest: await computeContentDigest("export const remote = 1;\n"),
            },
          },
        });

        let fileListCalls = 0;
        let putCalled = false;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: "export const value = 0;\n",
                  version_id: "00000000-0000-4000-8000-000000000010",
                },
                {
                  path: "remote-only.ts",
                  content: fileListCalls === 1
                    ? "export const remote = 1;\n"
                    : "export const remote = 2;\n",
                  version_id: fileListCalls === 1
                    ? "00000000-0000-4000-8000-000000000020"
                    : "00000000-0000-4000-8000-000000000021",
                },
              ],
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            putCalled = true;
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        const error = await assertRejects(
          () => pushCommand({ projectDir, quiet: true }),
          Error,
          "Push rejected",
        );

        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertStringIncludes(error.message, '"remote-only.ts"');
        assertEquals(fileListCalls, 2);
        assertEquals(putCalled, false);
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  for (const operation of ["upload", "delete"] as const) {
    it(`rejects a remote ${operation} race after the mutation succeeds`, async () => {
      const originalFetch = globalThis.fetch;
      const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
      const savedEnv = envKeys.map((key) => Deno.env.get(key));

      try {
        await withGitProject(async ({ projectDir }) => {
          if (operation === "upload") {
            await Deno.writeTextFile(`${projectDir}/app.ts`, "export const value = 2;\n");
          } else {
            await Deno.remove(`${projectDir}/app.ts`);
          }
          Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
          Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
          Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
          _resetEnvironmentConfig();
          await writeSyncTarget(projectDir, {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            projectSlug: "my-project",
            branch: "main",
            files: {
              "app.ts": { digest: await computeContentDigest("export const value = 1;\n") },
            },
          });

          let fileListCalls = 0;
          let mutationApplied = false;
          globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            const url = new URL(request.url);
            if (request.method === "GET" && url.pathname === "/projects/my-project") {
              return Response.json({ id: "project-123", slug: "my-project" });
            }
            if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
              fileListCalls++;
              const afterMutation = fileListCalls === 3;
              return Response.json({
                data: [{
                  path: "app.ts",
                  content: afterMutation
                    ? "export const value = 'studio-race';\n"
                    : "export const value = 1;\n",
                  version_id: afterMutation
                    ? "00000000-0000-4000-8000-000000000011"
                    : "00000000-0000-4000-8000-000000000010",
                }],
                page_info: {},
              });
            }
            if (
              (operation === "upload" && request.method === "PUT") ||
              (operation === "delete" && request.method === "DELETE")
            ) {
              mutationApplied = true;
              return Response.json({});
            }
            throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
          }) as typeof fetch;

          const error = await assertRejects(
            () => pushCommand({ projectDir, prune: operation === "delete", quiet: true }),
            Error,
            "Push rejected",
          );

          if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
          assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
          assertStringIncludes(error.message, '"app.ts"');
          assertEquals(fileListCalls, 3);
          assertEquals(mutationApplied, true);
          assertEquals(await readPushReceipt(projectDir), null);
        });
      } finally {
        globalThis.fetch = originalFetch;
        envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
        _resetEnvironmentConfig();
      }
    });
  }

  it("rejects a remote change to a skipped file after successful uploads", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        await Deno.writeTextFile(`${projectDir}/same.ts`, "export const same = 1;\n");
        await runGit("add", "same.ts");
        await runGit("commit", "--quiet", "-m", "add same source file");
        await Deno.writeTextFile(`${projectDir}/app.ts`, "export const value = 2;\n");
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();
        await writeSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            "app.ts": { digest: await computeContentDigest("export const value = 1;\n") },
            "same.ts": { digest: await computeContentDigest("export const same = 1;\n") },
          },
        });

        let fileListCalls = 0;
        let putCalled = false;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: fileListCalls < 3
                    ? "export const value = 1;\n"
                    : "export const value = 2;\n",
                  version_id: fileListCalls < 3
                    ? "00000000-0000-4000-8000-000000000010"
                    : "00000000-0000-4000-8000-000000000011",
                },
                {
                  path: "same.ts",
                  content: fileListCalls < 3
                    ? "export const same = 1;\n"
                    : "export const same = 2;\n",
                  version_id: fileListCalls < 3
                    ? "00000000-0000-4000-8000-000000000020"
                    : "00000000-0000-4000-8000-000000000021",
                },
              ],
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            putCalled = true;
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        const error = await assertRejects(
          () => pushCommand({ projectDir, quiet: true }),
          Error,
          "Push rejected",
        );

        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertStringIncludes(error.message, '"same.ts"');
        assertEquals(fileListCalls, 3);
        assertEquals(putCalled, true);
        assertEquals(await readPushReceipt(projectDir), null);
        assertEquals(
          await readSyncTarget(projectDir, {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            branch: "main",
          }),
          {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            projectSlug: "my-project",
            branch: "main",
            files: {
              "app.ts": { digest: await computeContentDigest("export const value = 2;\n") },
              "same.ts": {
                digest: await computeContentDigest("export const same = 1;\n"),
                versionId: "00000000-0000-4000-8000-000000000020",
              },
            },
          },
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("rejects a remote overwrite of an uploaded file before recording the final baseline", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        await Deno.writeTextFile(`${projectDir}/ok.ts`, "export const ok = 2;\n");
        await runGit("add", "ok.ts");
        await runGit("commit", "--quiet", "-m", "add second source file");
        await Deno.writeTextFile(`${projectDir}/app.ts`, "export const value = 2;\n");
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();
        await writeSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            "app.ts": { digest: await computeContentDigest("export const value = 1;\n") },
            "ok.ts": { digest: await computeContentDigest("export const ok = 1;\n") },
          },
        });

        let fileListCalls = 0;
        const putPaths: string[] = [];
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: fileListCalls < 3
                    ? "export const value = 1;\n"
                    : "export const value = 3;\n",
                  version_id: fileListCalls < 3
                    ? "00000000-0000-4000-8000-000000000010"
                    : "00000000-0000-4000-8000-000000000013",
                },
                {
                  path: "ok.ts",
                  content: fileListCalls < 3 ? "export const ok = 1;\n" : "export const ok = 2;\n",
                  version_id: fileListCalls < 3
                    ? "00000000-0000-4000-8000-000000000020"
                    : "00000000-0000-4000-8000-000000000021",
                },
              ],
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            putPaths.push(decodeURIComponent(url.pathname.split("/").at(-1) ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        const error = await assertRejects(
          () => pushCommand({ projectDir, quiet: true }),
          Error,
          "Push rejected",
        );

        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertStringIncludes(error.message, '"app.ts"');
        assertEquals(fileListCalls, 3);
        assertEquals(putPaths.sort(), ["app.ts", "ok.ts"]);
        assertEquals(await readPushReceipt(projectDir), null);
        assertEquals(
          await readSyncTarget(projectDir, {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            branch: "main",
          }),
          {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            projectSlug: "my-project",
            branch: "main",
            files: {
              "app.ts": {
                digest: await computeContentDigest("export const value = 1;\n"),
                versionId: "00000000-0000-4000-8000-000000000010",
              },
              "ok.ts": { digest: await computeContentDigest("export const ok = 2;\n") },
            },
          },
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("rejects a remote recreation of a deleted file before recording the final baseline", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();
        await writeSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            "app.ts": { digest: await computeContentDigest("export const value = 1;\n") },
            "gone.ts": { digest: await computeContentDigest("export const gone = 1;\n") },
            "old.ts": { digest: await computeContentDigest("export const old = 1;\n") },
          },
        });

        let fileListCalls = 0;
        const deletePaths: string[] = [];
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: "export const value = 1;\n",
                  version_id: "00000000-0000-4000-8000-000000000010",
                },
                ...(fileListCalls < 3
                  ? [
                    {
                      path: "gone.ts",
                      content: "export const gone = 1;\n",
                      version_id: "00000000-0000-4000-8000-000000000020",
                    },
                    {
                      path: "old.ts",
                      content: "export const old = 1;\n",
                      version_id: "00000000-0000-4000-8000-000000000030",
                    },
                  ]
                  : [
                    {
                      path: "old.ts",
                      content: "export const old = 2;\n",
                      version_id: "00000000-0000-4000-8000-000000000031",
                    },
                    {
                      path: ".env.production",
                      content: "SECRET=<REDACTED>\n",
                      version_id: "00000000-0000-4000-8000-000000000040",
                    },
                  ]),
              ],
              page_info: {},
            });
          }
          if (request.method === "DELETE") {
            deletePaths.push(decodeURIComponent(url.pathname.split("/").at(-1) ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        const error = await assertRejects(
          () => pushCommand({ projectDir, prune: true, quiet: true }),
          Error,
          "Push rejected",
        );

        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertStringIncludes(error.message, '"old.ts"');
        assertStringIncludes(error.message, '".env.production"');
        assertEquals(fileListCalls, 3);
        assertEquals(deletePaths.sort(), ["gone.ts", "old.ts"]);
        assertEquals(await readPushReceipt(projectDir), null);
        assertEquals(
          await readSyncTarget(projectDir, {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            branch: "main",
          }),
          {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            projectSlug: "my-project",
            branch: "main",
            files: {
              "app.ts": {
                digest: await computeContentDigest("export const value = 1;\n"),
                versionId: "00000000-0000-4000-8000-000000000010",
              },
              "old.ts": {
                digest: await computeContentDigest("export const old = 1;\n"),
                versionId: "00000000-0000-4000-8000-000000000030",
              },
            },
          },
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("keeps protected deletion context when final conflict recovery cannot write state", async () => {
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();
        await writeSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            "app.ts": {
              digest: await computeContentDigest("export const value = 1;\n"),
              versionId: "00000000-0000-4000-8000-000000000001",
            },
            ".env.production": {
              digest: await computeContentDigest("SECRET=<REDACTED>\n"),
              versionId: "00000000-0000-4000-8000-000000000002",
            },
          },
        });

        let fileListCalls = 0;
        let protectedDeleted = false;
        const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            if (fileListCalls === 3) {
              const syncStatePath = `${projectDir}/.veryfront/sync-state.json`;
              await Deno.remove(syncStatePath);
              await Deno.mkdir(syncStatePath);
            }
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: fileListCalls === 3
                    ? "export const remote = 2;\n"
                    : "export const value = 1;\n",
                  version_id: fileListCalls === 3
                    ? "00000000-0000-4000-8000-000000000003"
                    : "00000000-0000-4000-8000-000000000001",
                },
                ...(!protectedDeleted
                  ? [{
                    path: ".env.production",
                    content: "SECRET=<REDACTED>\n",
                    version_id: "00000000-0000-4000-8000-000000000002",
                  }]
                  : []),
              ],
              page_info: {},
            });
          }
          if (request.method === "DELETE") {
            protectedDeleted = true;
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        };

        await withMockFetch(fetchHandler, async () => {
          const error = await assertRejects(
            () => pushCommand({ projectDir, prune: true, quiet: true }),
            Error,
          );

          assertEquals(fileListCalls, 3);
          assertEquals(protectedDeleted, true);
          assertEquals(
            (error as Error & { context?: Record<string, unknown> }).context?.protectedDeleted,
            [".env.production"],
          );
        });
      });
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("records the applied baseline when local source changes after remote writes", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        await Deno.writeTextFile(`${projectDir}/app.ts`, "export const value = 2;\n");
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();
        await writeSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            "app.ts": { digest: await computeContentDigest("export const value = 1;\n") },
          },
        });

        let fileListCalls = 0;
        let protectedDeleted = false;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            const applied = fileListCalls === 3;
            if (applied) {
              await Deno.writeTextFile(`${projectDir}/app.ts`, "export const value = 3;\n");
            }
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: applied ? "export const value = 2;\n" : "export const value = 1;\n",
                  version_id: applied
                    ? "00000000-0000-4000-8000-000000000011"
                    : "00000000-0000-4000-8000-000000000010",
                },
                ...(!protectedDeleted
                  ? [{
                    path: ".env.production",
                    content: "SECRET=<REDACTED>\n",
                    version_id: "00000000-0000-4000-8000-000000000012",
                  }]
                  : []),
              ],
              page_info: {},
            });
          }
          if (request.method === "PUT") return Response.json({});
          if (request.method === "DELETE") {
            protectedDeleted = true;
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        const error = await assertRejects(
          () => pushCommand({ projectDir, quiet: true, prune: true }),
          Error,
          "Push finalization failed after remote files were deleted",
        );

        assertEquals(fileListCalls, 3);
        assertEquals(protectedDeleted, true);
        assertEquals(
          (error as Error & { context?: Record<string, unknown> }).context?.protectedDeleted,
          [".env.production"],
        );
        assertEquals(await readPushReceipt(projectDir), null);
        assertEquals(
          await readSyncTarget(projectDir, {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            branch: "main",
          }),
          {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            projectSlug: "my-project",
            branch: "main",
            files: {
              "app.ts": { digest: await computeContentDigest("export const value = 2;\n") },
            },
          },
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("lets --force intentionally overwrite without a precondition", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        const putBodies: unknown[] = [];
        let uploaded = false;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [{
                path: "app.ts",
                content: uploaded
                  ? "export const value = 1;\n"
                  : "export const value = 'studio';\n",
                version_id: "00000000-0000-4000-8000-000000000010",
              }],
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            putBodies.push(await request.json());
            uploaded = true;
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, force: true, quiet: true });

        assertEquals(putBodies, [{ content: "export const value = 1;\n" }]);
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("reuploads identical managed files when force is set", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        const putBodies: unknown[] = [];
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [{
                path: "app.ts",
                content: "export const value = 1;\n",
                version_id: "00000000-0000-4000-8000-000000000010",
              }],
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            putBodies.push(await request.json());
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, force: true, quiet: true });

        assertEquals(putBodies, [{ content: "export const value = 1;\n" }]);
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("rejects a forced overwrite when the repaired path changes again before receipt", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let fileListCalls = 0;
        const putBodies: unknown[] = [];
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            return Response.json({
              data: [{
                path: "app.ts",
                content: fileListCalls === 1
                  ? "export const value = 'studio';\n"
                  : fileListCalls === 2
                  ? "export const value = 'studio again';\n"
                  : "export const value = 'studio a third time';\n",
                version_id: `00000000-0000-4000-8000-00000000001${fileListCalls}`,
              }],
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            putBodies.push(await request.json());
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        const error = await assertRejects(
          () => pushCommand({ projectDir, force: true, quiet: true }),
          Error,
          "Push rejected",
        );

        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertStringIncludes(error.message, '"app.ts"');
        assertEquals(fileListCalls, 3);
        assertEquals(putBodies, [
          { content: "export const value = 1;\n" },
          { content: "export const value = 1;\n" },
        ]);
        assertEquals(await readPushReceipt(projectDir), null);
        assertEquals(
          await readSyncTarget(projectDir, {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            branch: "main",
          }),
          null,
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("rejects a forced push when an initially matching local path changes remotely", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        await Deno.writeTextFile(`${projectDir}/second.ts`, "export const second = 2;\n");
        await runGit("add", "second.ts");
        await runGit("commit", "--quiet", "-m", "add second source file");
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let fileListCalls = 0;
        const putPaths: string[] = [];
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: fileListCalls === 1
                    ? "export const value = 1;\n"
                    : "export const value = 'studio';\n",
                  version_id: `00000000-0000-4000-8000-00000000001${fileListCalls}`,
                },
                {
                  path: "second.ts",
                  content: fileListCalls === 1
                    ? "export const second = 0;\n"
                    : fileListCalls === 2
                    ? "export const second = 'studio';\n"
                    : "export const second = 2;\n",
                  version_id: `00000000-0000-4000-8000-00000000002${fileListCalls}`,
                },
              ],
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            putPaths.push(url.pathname);
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        const error = await assertRejects(
          () => pushCommand({ projectDir, force: true, quiet: true }),
          Error,
          "Push rejected",
        );

        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertStringIncludes(error.message, '"app.ts"');
        assertEquals(fileListCalls, 3);
        // Directory iteration order varies by filesystem; verify every attempted write.
        assertEquals(putPaths.toSorted(), [
          "/projects/my-project/files/app.ts",
          "/projects/my-project/files/app.ts",
          "/projects/my-project/files/second.ts",
          "/projects/my-project/files/second.ts",
        ]);
        assertEquals(await readPushReceipt(projectDir), null);
        assertEquals(
          await readSyncTarget(projectDir, {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            branch: "main",
          }),
          {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            projectSlug: "my-project",
            branch: "main",
            files: {
              "app.ts": {
                digest: await computeContentDigest("export const value = 1;\n"),
                versionId: "00000000-0000-4000-8000-000000000011",
              },
              "second.ts": {
                digest: await computeContentDigest("export const second = 2;\n"),
              },
            },
          },
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("repairs raced local bytes and records refreshed remote bytes after forced pushes", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let fileListCalls = 0;
        const putBodies: unknown[] = [];
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            const final = fileListCalls > 2;
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: fileListCalls === 1
                    ? "export const value = 'studio';\n"
                    : fileListCalls === 2
                    ? "export const value = 'studio raced';\n"
                    : "export const value = 1;\n",
                  version_id: `00000000-0000-4000-8000-00000000001${fileListCalls}`,
                },
                {
                  path: "remote-only.ts",
                  content: final ? "export const remote = 2;\n" : "export const remote = 1;\n",
                  version_id: final
                    ? "00000000-0000-4000-8000-000000000021"
                    : "00000000-0000-4000-8000-000000000020",
                },
                {
                  path: "assets/logo.png",
                  content: final ? "<NEW PNG>" : "<OLD PNG>",
                },
              ],
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            putBodies.push(await request.json());
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, force: true, quiet: true });

        assertEquals(fileListCalls, 3);
        assertEquals(putBodies, [
          { content: "export const value = 1;\n" },
          { content: "export const value = 1;\n" },
        ]);
        const receipt = await readPushReceipt(projectDir);
        assertExists(receipt);
        assertEquals(
          receipt.sourceDigest,
          await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
            { path: "assets/logo.png", content: "<NEW PNG>" },
            { path: "remote-only.ts", content: "export const remote = 2;\n" },
          ]),
        );
        assertEquals(
          await readSyncTarget(projectDir, {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            branch: "main",
          }),
          {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            projectSlug: "my-project",
            branch: "main",
            files: {
              "app.ts": {
                digest: await computeContentDigest("export const value = 1;\n"),
                versionId: "00000000-0000-4000-8000-000000000013",
              },
              "remote-only.ts": {
                digest: await computeContentDigest("export const remote = 2;\n"),
                versionId: "00000000-0000-4000-8000-000000000021",
              },
            },
          },
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("records refreshed preserved remote bytes after forced non-pruning no-op pushes", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        await runGit("rm", "--quiet", "app.ts");
        await runGit("commit", "--quiet", "-m", "remove local source");
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let fileListCalls = 0;
        let putCalled = false;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            const final = fileListCalls > 1;
            return Response.json({
              data: [
                {
                  path: "remote-only.ts",
                  content: final ? "export const remote = 2;\n" : "export const remote = 1;\n",
                  version_id: final
                    ? "00000000-0000-4000-8000-000000000021"
                    : "00000000-0000-4000-8000-000000000020",
                },
                {
                  path: "assets/logo.png",
                  content: final ? "<NEW PNG>" : "<OLD PNG>",
                },
              ],
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            putCalled = true;
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, force: true, quiet: true });

        assertEquals(fileListCalls, 2);
        assertEquals(putCalled, false);
        const receipt = await readPushReceipt(projectDir);
        assertExists(receipt);
        assertEquals(
          receipt.sourceDigest,
          await computeSourceDigest([
            { path: "assets/logo.png", content: "<NEW PNG>" },
            { path: "remote-only.ts", content: "export const remote = 2;\n" },
          ]),
        );
        assertEquals(
          await readSyncTarget(projectDir, {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            branch: "main",
          }),
          {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            projectSlug: "my-project",
            branch: "main",
            files: {
              "remote-only.ts": {
                digest: await computeContentDigest("export const remote = 2;\n"),
                versionId: "00000000-0000-4000-8000-000000000021",
              },
            },
          },
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });
});

describe("push failure ordering", () => {
  it("records successful uploads and does not delete remote files after an upload fails", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        await Deno.writeTextFile(`${projectDir}/second.ts`, "export const second = true;\n");
        await runGit("add", "second.ts");
        await runGit("commit", "--quiet", "-m", "add second source file");
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();
        await writePushReceipt(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-old",
          projectSlug: "my-project",
          branch: "main",
          commitSha: await runGit("rev-parse", "HEAD"),
          sourceDigest: `sha256:${"0".repeat(64)}`,
          clean: true,
          pushedAt: new Date().toISOString(),
        });
        assertExists(await readPushReceipt(projectDir));

        const requests: string[] = [];
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          requests.push(`${request.method} ${url.pathname}`);

          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-old", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [{
                path: "stale.ts",
                content: "stale",
                version_id: "00000000-0000-4000-8000-000000000099",
                size: 8,
                type: "file",
                created_at: "",
                updated_at: "",
              }],
              page_info: {},
            });
          }
          if (request.method === "PUT" && url.pathname.endsWith("/files/app.ts")) {
            return Response.json({ error: "upload failed" }, { status: 500 });
          }
          if (request.method === "PUT" && url.pathname.endsWith("/files/second.ts")) {
            return Response.json({});
          }
          if (request.method === "DELETE") {
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await assertRejects(
          () =>
            pushCommand({
              projectDir,
              branch: "main",
              prune: true,
              force: true,
              quiet: true,
            }),
          Error,
          "Remote files were not deleted",
        );

        assertEquals(requests.some((request) => request.startsWith("DELETE ")), false);
        assertEquals(await readPushReceipt(projectDir), null);
        const target = await readSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-old",
          branch: "main",
        });
        assertEquals(target?.files["app.ts"], undefined);
        assertEquals(
          target?.files["second.ts"]?.digest,
          await computeContentDigest("export const second = true;\n"),
        );
        assertEquals(target?.files["stale.ts"]?.digest, await computeContentDigest("stale"));
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("records successful uploads and deletes before a later deletion fails", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        const remoteFiles = new Map([
          ["app.ts", "export const remote = true;\n"],
          [".env.production", "SECRET=<REDACTED>\n"],
          ["stale-b.ts", "export const staleB = true;\n"],
        ]);
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);

          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [...remoteFiles].map(([path, content], index) => ({
                path,
                content,
                version_id: `00000000-0000-4000-8000-00000000000${index + 1}`,
              })),
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            const path = decodeURIComponent(url.pathname.split("/files/")[1] ?? "");
            const body = await request.json() as { content: string };
            remoteFiles.set(path, body.content);
            return Response.json({});
          }
          if (request.method === "DELETE") {
            const path = decodeURIComponent(url.pathname.split("/files/")[1] ?? "");
            if (path === "stale-b.ts") {
              return Response.json({ error: "delete failed" }, { status: 500 });
            }
            remoteFiles.delete(path);
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        const error = await assertRejects(
          () => pushCommand({ projectDir, branch: "main", prune: true, force: true, quiet: true }),
          Error,
          "during deletion",
        );
        assertEquals(
          (error as Error & { context?: Record<string, unknown> }).context?.protectedDeleted,
          [".env.production"],
        );

        assertEquals(await readPushReceipt(projectDir), null);
        const target = await readSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          branch: "main",
        });
        assertEquals(
          target?.files["app.ts"]?.digest,
          await computeContentDigest("export const value = 1;\n"),
        );
        assertEquals(target?.files[".env.production"], undefined);
        assertEquals(
          target?.files["stale-b.ts"]?.digest,
          await computeContentDigest("export const staleB = true;\n"),
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("records the verified remote snapshot when forced repair partially fails", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        await Deno.writeTextFile(`${projectDir}/second.ts`, "export const second = true;\n");
        await runGit("add", "second.ts");
        await runGit("commit", "--quiet", "-m", "add second source file");
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        const remoteFiles = new Map([
          ["app.ts", "export const remote = true;\n"],
          ["second.ts", "export const remoteSecond = true;\n"],
          ["remote-only.ts", "export const preserved = true;\n"],
        ]);
        let fileListCalls = 0;
        const putCalls = new Map<string, number>();
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);

          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            if (fileListCalls === 2) {
              remoteFiles.set("app.ts", "export const raced = true;\n");
              remoteFiles.set("second.ts", "export const racedSecond = true;\n");
            }
            return Response.json({
              data: [...remoteFiles].map(([path, content], index) => ({
                path,
                content,
                version_id: `00000000-0000-4000-8000-00000000001${index}`,
              })),
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            const path = decodeURIComponent(url.pathname.split("/files/")[1] ?? "");
            const count = (putCalls.get(path) ?? 0) + 1;
            putCalls.set(path, count);
            if (path === "second.ts" && count === 2) {
              return Response.json({ error: "repair failed" }, { status: 500 });
            }
            const body = await request.json() as { content: string };
            remoteFiles.set(path, body.content);
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await assertRejects(
          () => pushCommand({ projectDir, branch: "main", force: true, quiet: true }),
          Error,
          "during forced push verification",
        );

        assertEquals(fileListCalls, 3);
        assertEquals(await readPushReceipt(projectDir), null);
        const target = await readSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          branch: "main",
        });
        assertEquals(
          target?.files["app.ts"]?.digest,
          await computeContentDigest("export const value = 1;\n"),
        );
        assertEquals(
          target?.files["second.ts"]?.digest,
          await computeContentDigest("export const remoteSecond = true;\n"),
        );
        assertEquals(
          target?.files["remote-only.ts"]?.digest,
          await computeContentDigest("export const preserved = true;\n"),
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("records verified mutations when forced prune repair partially fails", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        await Deno.writeTextFile(`${projectDir}/second.ts`, "export const second = true;\n");
        await runGit("add", "second.ts");
        await runGit("commit", "--quiet", "-m", "add second source file");
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        const remoteFiles = new Map([
          ["app.ts", "export const remote = true;\n"],
          ["second.ts", "export const remoteSecond = true;\n"],
          ["stale.ts", "export const stale = true;\n"],
        ]);
        let fileListCalls = 0;
        const putCalls = new Map<string, number>();
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);

          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            if (fileListCalls === 2) {
              remoteFiles.set("app.ts", "export const raced = true;\n");
              remoteFiles.set("second.ts", "export const racedSecond = true;\n");
            }
            return Response.json({
              data: [...remoteFiles].map(([path, content], index) => ({
                path,
                content,
                version_id: `00000000-0000-4000-8000-00000000002${index}`,
              })),
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            const path = decodeURIComponent(url.pathname.split("/files/")[1] ?? "");
            const count = (putCalls.get(path) ?? 0) + 1;
            putCalls.set(path, count);
            if (path === "second.ts" && count === 2) {
              return Response.json({ error: "repair failed" }, { status: 500 });
            }
            const body = await request.json() as { content: string };
            remoteFiles.set(path, body.content);
            return Response.json({});
          }
          if (request.method === "DELETE") {
            const path = decodeURIComponent(url.pathname.split("/files/")[1] ?? "");
            remoteFiles.delete(path);
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await assertRejects(
          () => pushCommand({ projectDir, branch: "main", force: true, prune: true, quiet: true }),
          Error,
          "during forced prune reconciliation",
        );

        assertEquals(fileListCalls, 3);
        assertEquals(await readPushReceipt(projectDir), null);
        const target = await readSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          branch: "main",
        });
        assertEquals(
          target?.files["app.ts"]?.digest,
          await computeContentDigest("export const value = 1;\n"),
        );
        assertEquals(
          target?.files["second.ts"]?.digest,
          await computeContentDigest("export const remoteSecond = true;\n"),
        );
        assertEquals(target?.files["stale.ts"], undefined);
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("records confirmed mutations when the final verification read fails", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        const remoteApp = "export const remote = true;\n";
        const staleContent = "export const stale = true;\n";
        await writeSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            "app.ts": {
              digest: await computeContentDigest(remoteApp),
              versionId: "00000000-0000-4000-8000-000000000001",
            },
            "stale.ts": {
              digest: await computeContentDigest(staleContent),
              versionId: "00000000-0000-4000-8000-000000000002",
            },
          },
        });

        let fileListCalls = 0;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);

          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            if (fileListCalls > 2) {
              return Response.json({ error: "verification unavailable" }, { status: 500 });
            }
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: remoteApp,
                  version_id: "00000000-0000-4000-8000-000000000001",
                },
                {
                  path: "stale.ts",
                  content: staleContent,
                  version_id: "00000000-0000-4000-8000-000000000002",
                },
              ],
              page_info: {},
            });
          }
          if (request.method === "PUT" || request.method === "DELETE") {
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await assertRejects(
          () => pushCommand({ projectDir, branch: "main", prune: true, quiet: true }),
          Error,
        );

        assertEquals(fileListCalls > 2, true);
        assertEquals(await readPushReceipt(projectDir), null);
        const target = await readSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          branch: "main",
        });
        assertEquals(
          target?.files["app.ts"]?.digest,
          await computeContentDigest("export const value = 1;\n"),
        );
        assertEquals(target?.files["stale.ts"], undefined);
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });
});

describe("push deletion ownership", () => {
  it("rejects missing preserved content before mutating remote files", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let mutationCalled = false;
        let staleDeleted = false;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);

          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [
                { path: "app.ts", content: "export const value = 1;\n" },
                ...(staleDeleted ? [] : [{ path: "stale.ts", content: "stale source" }]),
                { path: "assets/logo.png" },
              ],
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            mutationCalled = true;
            return Response.json({});
          }
          if (request.method === "DELETE") {
            mutationCalled = true;
            staleDeleted = true;
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await assertRejects(
          () => pushCommand({ projectDir, branch: "main", force: true, prune: true, quiet: true }),
          Error,
          'invalid content for remote file "assets/logo.png". No files were pushed.',
        );

        assertEquals(mutationCalled, false);
        assertEquals(await readPushReceipt(projectDir), null);
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("rejects invalid inherited managed content before creating a preview branch", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        const scenarios = [
          {
            invalidPath: "assets/logo.png",
            remoteFiles: [
              { path: "app.ts", content: "export const value = 1;\n" },
              { path: "assets/logo.png" },
            ],
            prune: false,
          },
          {
            invalidPath: "app.ts",
            remoteFiles: [{ path: "app.ts" }],
            prune: false,
          },
          {
            invalidPath: "stale.ts",
            remoteFiles: [
              { path: "app.ts", content: "export const value = 1;\n" },
              { path: "stale.ts" },
            ],
            prune: true,
          },
        ];
        const branchCreateCounts: number[] = [];

        for (const scenario of scenarios) {
          let branchCreateCalls = 0;
          globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            const url = new URL(request.url);

            if (request.method === "GET" && url.pathname === "/projects/my-project") {
              return Response.json({ id: "project-123", slug: "my-project" });
            }
            if (request.method === "GET" && url.pathname === "/projects/my-project/branches") {
              return Response.json({ data: [] });
            }
            if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
              return Response.json({ data: scenario.remoteFiles, page_info: {} });
            }
            if (request.method === "POST" && url.pathname === "/projects/my-project/branches") {
              branchCreateCalls++;
              return Response.json({
                id: "branch-123",
                name: "feature-x",
                projectId: "project-123",
              });
            }
            throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
          }) as typeof fetch;

          await assertRejects(
            () =>
              pushCommand({
                projectDir,
                branch: "feature-x",
                prune: scenario.prune,
                quiet: true,
              }),
            Error,
            `invalid content for remote file "${scenario.invalidPath}". No files were pushed.`,
          );
          branchCreateCounts.push(branchCreateCalls);
          assertEquals(await readPushReceipt(projectDir), null);
        }

        assertEquals(branchCreateCounts, [0, 0, 0]);
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("records late unsupported remote changes after a normal no-op push", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let fileListCalls = 0;
        let putCalled = false;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);

          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: "export const value = 1;\n",
                  version_id: "00000000-0000-4000-8000-000000000010",
                },
                {
                  path: "assets/logo.png",
                  content: fileListCalls === 3 ? "<NEW>" : "<OLD>",
                },
              ],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "PUT") {
            putCalled = true;
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, branch: "main", quiet: true });

        assertEquals(fileListCalls, 3);
        assertEquals(putCalled, false);
        const receipt = await readPushReceipt(projectDir);
        assertExists(receipt);
        assertEquals(
          receipt.sourceDigest,
          await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
            { path: "assets/logo.png", content: "<NEW>" },
          ]),
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("preserves remote-only files unless prune is requested", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        const requests: string[] = [];
        let uploaded = false;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          requests.push(`${request.method} ${url.pathname}`);

          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [
                { path: "remote-only.ts", content: "remote\n" },
                ...(uploaded ? [{ path: "app.ts", content: "export const value = 1;\n" }] : []),
              ],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "PUT") {
            uploaded = true;
            return Response.json({});
          }
          if (request.method === "DELETE") return Response.json({});
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, branch: "main", quiet: true });

        assertEquals(requests.some((request) => request.startsWith("DELETE ")), false);
        const receipt = await readPushReceipt(projectDir);
        assertExists(receipt);
        assertEquals(
          receipt.sourceDigest,
          await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
            { path: "remote-only.ts", content: "remote\n" },
          ]),
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("prunes only selected missing paths during a targeted refresh", async () => {
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();
        await writeSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            "deleted-locally.ts": {
              digest: await computeContentDigest("old\n"),
              versionId: "00000000-0000-4000-8000-000000000010",
            },
          },
        });

        const deleted: string[] = [];
        const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [
                {
                  path: "deleted-locally.ts",
                  content: "old\n",
                  version_id: "00000000-0000-4000-8000-000000000010",
                },
                { path: "remote-only.ts", content: "remote\n" },
                { path: "app.ts", content: "export const value = 1;\n" },
              ].filter((file) => !deleted.includes(file.path)),
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        };

        await withMockFetch(fetchHandler, () =>
          pushCommand({
            projectDir,
            branch: "main",
            prunePaths: ["deleted-locally.ts"],
            quiet: true,
          }));

        assertEquals(deleted, ["deleted-locally.ts"]);
        const receipt = await readPushReceipt(projectDir);
        assertExists(receipt);
        assertEquals(
          receipt.sourceDigest,
          await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
            { path: "remote-only.ts", content: "remote\n" },
          ]),
        );
        // The remote tree keeps the preserved remote-only file; the local
        // digest deploy recomputes describes only what this directory sent.
        assertEquals(
          receipt.localSourceDigest,
          await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
          ]),
        );
      });
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("deletes only previously local descendants of an automatically deleted gitlink", async () => {
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();
        const gitlinkSha = await runGit("rev-parse", "HEAD");
        await runGit("update-index", "--add", "--cacheinfo", `160000,${gitlinkSha},vendor/pkg`);
        await runGit("commit", "--quiet", "-m", "track gitlink");
        const commitSha = await runGit("rev-parse", "HEAD");
        await runGit("update-index", "--force-remove", "vendor/pkg");
        await writePushReceipt(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          commitSha,
          sourceDigest: await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
            { path: "vendor/pkg/index.ts", content: "export const old = 1;\n" },
            { path: "vendor/pkg/subdir/child.ts", content: "export const child = 2;\n" },
            { path: "vendor/pkg/studio.ts", content: "export const studio = true;\n" },
          ]),
          localSourceDigest: await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
            { path: "vendor/pkg/index.ts", content: "export const old = 1;\n" },
            { path: "vendor/pkg/subdir/child.ts", content: "export const child = 2;\n" },
          ]),
          localPaths: ["app.ts", "vendor/pkg/index.ts", "vendor/pkg/subdir/child.ts"],
          clean: true,
        });
        await writeSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            "app.ts": { digest: await computeContentDigest("export const value = 1;\n") },
            "vendor/pkg/index.ts": {
              digest: await computeContentDigest("export const old = 1;\n"),
            },
            "vendor/pkg/subdir/child.ts": {
              digest: await computeContentDigest("export const child = 2;\n"),
            },
            "vendor/pkg/studio.ts": {
              digest: await computeContentDigest("export const studio = true;\n"),
            },
            "vendorx/index.ts": {
              digest: await computeContentDigest("export const sibling = 3;\n"),
            },
            "remote-only.ts": { digest: await computeContentDigest("remote\n") },
          },
        });

        const deleted: string[] = [];
        const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [
                { path: "app.ts", content: "export const value = 1;\n" },
                {
                  path: "vendor/pkg/index.ts",
                  content: "export const old = 1;\n",
                  version_id: "00000000-0000-4000-8000-000000000001",
                },
                {
                  path: "vendor/pkg/subdir/child.ts",
                  content: "export const child = 2;\n",
                  version_id: "00000000-0000-4000-8000-000000000002",
                },
                { path: "vendor/pkg/studio.ts", content: "export const studio = true;\n" },
                { path: "vendorx/index.ts", content: "export const sibling = 3;\n" },
                { path: "remote-only.ts", content: "remote\n" },
              ].filter((file) => !deleted.includes(file.path)),
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        };

        await withMockFetch(fetchHandler, () =>
          pushCommand({
            projectDir,
            branch: "main",
            discoverDeletedGitPaths: true,
            quiet: true,
          }));

        assertEquals(deleted, ["vendor/pkg/index.ts", "vendor/pkg/subdir/child.ts"]);
        const receipt = await readPushReceipt(projectDir);
        assertExists(receipt);
        assertEquals(
          receipt.sourceDigest,
          await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
            { path: "vendor/pkg/studio.ts", content: "export const studio = true;\n" },
            { path: "vendorx/index.ts", content: "export const sibling = 3;\n" },
            { path: "remote-only.ts", content: "remote\n" },
          ]),
        );
        assertEquals(
          receipt.localSourceDigest,
          await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
          ]),
        );
      });
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("discovers a deleted file inside a modified submodule from the prior local manifest", async () => {
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        const submoduleDir = `${projectDir}/vendor/pkg`;
        await Deno.mkdir(submoduleDir, { recursive: true });
        const runSubmoduleGit = async (...args: string[]) => {
          const gitConfigGlobal = Deno.env.get("GIT_CONFIG_GLOBAL");
          const result = await new Deno.Command("git", {
            args,
            cwd: submoduleDir,
            clearEnv: true,
            env: {
              ...Object.fromEntries(
                Object.entries(Deno.env.toObject()).filter(([key]) => !key.startsWith("GIT_")),
              ),
              ...(gitConfigGlobal ? { GIT_CONFIG_GLOBAL: gitConfigGlobal } : {}),
            },
            stdout: "piped",
            stderr: "piped",
          }).output();
          assertEquals(result.success, true, new TextDecoder().decode(result.stderr));
          return new TextDecoder().decode(result.stdout).trim();
        };
        await runSubmoduleGit("init", "--quiet");
        await runSubmoduleGit("config", "user.email", "test@veryfront.com");
        await runSubmoduleGit("config", "user.name", "Veryfront Test");
        await Deno.writeTextFile(`${submoduleDir}/kept.ts`, "export const kept = true;\n");
        await Deno.writeTextFile(`${submoduleDir}/removed.ts`, "export const removed = true;\n");
        await Deno.mkdir(`${submoduleDir}/omitted`);
        await Deno.writeTextFile(
          `${submoduleDir}/omitted/hidden.ts`,
          "export const hidden = true;\n",
        );
        await runSubmoduleGit("add", ".");
        await runSubmoduleGit("commit", "--quiet", "-m", "submodule source");
        const submoduleSha = await runSubmoduleGit("rev-parse", "HEAD");
        await runGit(
          "update-index",
          "--add",
          "--cacheinfo",
          `160000,${submoduleSha},vendor/pkg`,
        );
        await runGit("commit", "--quiet", "-m", "track submodule");
        const commitSha = await runGit("rev-parse", "HEAD");
        await Deno.remove(`${submoduleDir}/removed.ts`);
        await runSubmoduleGit("sparse-checkout", "init", "--cone", "--sparse-index");
        await runSubmoduleGit("sparse-checkout", "set");

        await writePushReceipt(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          commitSha,
          sourceDigest: await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
            { path: "vendor/pkg/kept.ts", content: "export const kept = true;\n" },
            { path: "vendor/pkg/removed.ts", content: "export const removed = true;\n" },
            { path: "vendor/pkg/omitted/hidden.ts", content: "export const hidden = true;\n" },
          ]),
          localSourceDigest: await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
            { path: "vendor/pkg/kept.ts", content: "export const kept = true;\n" },
            { path: "vendor/pkg/removed.ts", content: "export const removed = true;\n" },
            { path: "vendor/pkg/omitted/hidden.ts", content: "export const hidden = true;\n" },
          ]),
          localPaths: [
            "app.ts",
            "vendor/pkg/kept.ts",
            "vendor/pkg/removed.ts",
            "vendor/pkg/omitted/hidden.ts",
          ],
          clean: true,
        });
        await writeSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            "app.ts": { digest: await computeContentDigest("export const value = 1;\n") },
            "vendor/pkg/kept.ts": {
              digest: await computeContentDigest("export const kept = true;\n"),
            },
            "vendor/pkg/removed.ts": {
              digest: await computeContentDigest("export const removed = true;\n"),
            },
            "vendor/pkg/omitted/hidden.ts": {
              digest: await computeContentDigest("export const hidden = true;\n"),
            },
          },
        });

        const deleted: string[] = [];
        const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [
                { path: "app.ts", content: "export const value = 1;\n" },
                { path: "vendor/pkg/kept.ts", content: "export const kept = true;\n" },
                {
                  path: "vendor/pkg/omitted/hidden.ts",
                  content: "export const hidden = true;\n",
                },
                ...(!deleted.includes("vendor/pkg/removed.ts")
                  ? [{
                    path: "vendor/pkg/removed.ts",
                    content: "export const removed = true;\n",
                    version_id: "00000000-0000-4000-8000-000000000003",
                  }]
                  : []),
              ],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        };

        await withMockFetch(fetchHandler, () =>
          pushCommand({
            projectDir,
            branch: "main",
            discoverDeletedGitPaths: true,
            quiet: true,
          }));

        assertEquals(deleted, ["vendor/pkg/removed.ts"]);
        assertEquals((await readPushReceipt(projectDir))?.localPaths, [
          "app.ts",
          "vendor/pkg/kept.ts",
          "vendor/pkg/omitted/hidden.ts",
        ]);
      });
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("deletes an exact HEAD path but preserves other paths for a legacy receipt", async () => {
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();
        const commitSha = await runGit("rev-parse", "HEAD");
        await writePushReceipt(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          commitSha,
          sourceDigest: await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
            { path: "foo.ts", content: "export const studio = true;\n" },
          ]),
          localSourceDigest: await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
          ]),
          clean: true,
        });
        await writeSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            "app.ts": { digest: await computeContentDigest("export const value = 1;\n") },
            "foo.ts": { digest: await computeContentDigest("export const studio = true;\n") },
          },
        });
        await Deno.writeTextFile(`${projectDir}/foo.ts`, "export const local = true;\n");
        await runGit("add", "foo.ts");
        await Deno.remove(`${projectDir}/foo.ts`);
        await Deno.remove(`${projectDir}/app.ts`);

        const deleted: string[] = [];
        const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: "export const value = 1;\n",
                  version_id: "00000000-0000-4000-8000-000000000003",
                },
                {
                  path: "foo.ts",
                  content: "export const studio = true;\n",
                  version_id: "00000000-0000-4000-8000-000000000004",
                },
              ].filter((file) => !deleted.includes(file.path)),
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        };

        await withMockFetch(fetchHandler, () =>
          pushCommand({
            projectDir,
            branch: "main",
            discoverDeletedGitPaths: true,
            quiet: true,
          }));

        assertEquals(deleted, ["app.ts"]);
      });
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("applies receipt-owned deletions during an unborn repository refresh", async () => {
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        await Deno.remove(`${projectDir}/.git`, { recursive: true });
        await runGit("init", "--quiet");
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();
        await writePushReceipt(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          commitSha: null,
          sourceDigest: await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
            { path: "removed.ts", content: "export const removed = true;\n" },
          ]),
          localSourceDigest: await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
            { path: "removed.ts", content: "export const removed = true;\n" },
          ]),
          localPaths: ["app.ts", "removed.ts"],
          clean: false,
        });
        await writeSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            "app.ts": { digest: await computeContentDigest("export const value = 1;\n") },
            "removed.ts": {
              digest: await computeContentDigest("export const removed = true;\n"),
            },
          },
        });

        const deleted: string[] = [];
        const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [
                { path: "app.ts", content: "export const value = 1;\n" },
                ...(!deleted.includes("removed.ts")
                  ? [{
                    path: "removed.ts",
                    content: "export const removed = true;\n",
                    version_id: "00000000-0000-4000-8000-000000000005",
                  }]
                  : []),
              ],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        };

        await withMockFetch(fetchHandler, () =>
          pushCommand({
            projectDir,
            branch: "main",
            expectedCommitSha: null,
            quiet: true,
          }));

        assertEquals(deleted, ["removed.ts"]);
      });
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("applies receipt-owned deletions when only the commit fence is set", async () => {
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        const removedContent = "export const removed = true;\n";
        await Deno.writeTextFile(`${projectDir}/removed.ts`, removedContent);
        await runGit("add", "removed.ts");
        await runGit("commit", "--quiet", "-m", "add source");
        const commitSha = await runGit("rev-parse", "HEAD");
        await Deno.remove(`${projectDir}/removed.ts`);
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();
        await writePushReceipt(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          commitSha,
          sourceDigest: await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
            { path: "removed.ts", content: removedContent },
          ]),
          localSourceDigest: await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
            { path: "removed.ts", content: removedContent },
          ]),
          localPaths: ["app.ts", "removed.ts"],
          clean: true,
        });
        await writeSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            "app.ts": { digest: await computeContentDigest("export const value = 1;\n") },
            "removed.ts": { digest: await computeContentDigest(removedContent) },
          },
        });

        const deleted: string[] = [];
        const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [
                { path: "app.ts", content: "export const value = 1;\n" },
                ...(!deleted.includes("removed.ts")
                  ? [{ path: "removed.ts", content: removedContent, version_id: "version-1" }]
                  : []),
              ],
              page_info: {},
            });
          }
          if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        };

        await withMockFetch(fetchHandler, () =>
          pushCommand({
            projectDir,
            branch: "main",
            expectedCommitSha: commitSha,
            quiet: true,
          }));

        assertEquals(deleted, ["removed.ts"]);
      });
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("preserves previously pushed paths omitted by sparse checkout", async () => {
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        const appContent = "export const value = 1;\n";
        const includedContent = "export const included = true;\n";
        const omittedPath = "omitted/hidden.ts";
        const omittedContent = "export const omitted = true;\n";
        const generatedPath = "omitted/generated.ts";
        const generatedContent = "export const generated = true;\n";
        await Deno.mkdir(`${projectDir}/included`);
        await Deno.mkdir(`${projectDir}/omitted`);
        await Deno.writeTextFile(`${projectDir}/included/kept.ts`, includedContent);
        await Deno.writeTextFile(`${projectDir}/${omittedPath}`, omittedContent);
        await runGit("add", "included/kept.ts", omittedPath);
        await runGit("commit", "--quiet", "-m", "add sparse source");
        const commitSha = await runGit("rev-parse", "HEAD");
        await Deno.writeTextFile(`${projectDir}/${generatedPath}`, generatedContent);
        await Deno.remove(`${projectDir}/${generatedPath}`);
        await runGit("sparse-checkout", "init", "--cone", "--sparse-index");
        await runGit("sparse-checkout", "set", "included");

        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();
        const remoteFiles = [
          { path: "app.ts", content: appContent, version_id: "version-app" },
          {
            path: "included/kept.ts",
            content: includedContent,
            version_id: "version-included",
          },
          { path: omittedPath, content: omittedContent, version_id: "version-omitted" },
          { path: generatedPath, content: generatedContent, version_id: "version-generated" },
        ];
        await writePushReceipt(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          commitSha,
          sourceDigest: await computeSourceDigest(remoteFiles),
          localSourceDigest: await computeSourceDigest(remoteFiles),
          localPaths: remoteFiles.map((file) => file.path),
          clean: false,
        });
        await writeSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            "app.ts": { digest: await computeContentDigest(appContent), versionId: "version-app" },
            "included/kept.ts": {
              digest: await computeContentDigest(includedContent),
              versionId: "version-included",
            },
            [omittedPath]: {
              digest: await computeContentDigest(omittedContent),
              versionId: "version-omitted",
            },
            [generatedPath]: {
              digest: await computeContentDigest(generatedContent),
              versionId: "version-generated",
            },
          },
        });

        const deleted: string[] = [];
        const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: remoteFiles.filter((file) => !deleted.includes(file.path)),
              page_info: {},
            });
          }
          if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        };

        await withMockFetch(fetchHandler, () =>
          pushCommand({
            projectDir,
            branch: "main",
            discoverDeletedGitPaths: true,
            expectedCommitSha: commitSha,
            quiet: true,
          }));

        assertEquals(deleted, [generatedPath]);
        const receipt = await readPushReceipt(projectDir);
        assertExists(receipt);
        assertEquals(
          receipt.sourceDigest,
          await computeSourceDigest(remoteFiles.filter((file) => file.path !== generatedPath)),
        );
        assertEquals(receipt.localPaths, ["app.ts", "included/kept.ts", omittedPath]);
      });
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("re-deletes a selected path recreated during a forced targeted refresh", async () => {
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let fileListCalls = 0;
        let deleteCalls = 0;
        const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            return Response.json({
              data: [
                { path: "app.ts", content: "export const value = 1;\n" },
                ...(deleteCalls < 2
                  ? [{ path: "deleted-locally.ts", content: "remote source\n" }]
                  : []),
              ],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "PUT") return Response.json({});
          if (request.method === "DELETE") {
            assertEquals(
              decodeURIComponent(url.pathname.split("/files/")[1] ?? ""),
              "deleted-locally.ts",
            );
            deleteCalls++;
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        };

        await withMockFetch(fetchHandler, () =>
          pushCommand({
            projectDir,
            branch: "main",
            prunePaths: ["deleted-locally.ts"],
            force: true,
            quiet: true,
          }));

        assertEquals(fileListCalls, 3);
        assertEquals(deleteCalls, 2);
        const receipt = await readPushReceipt(projectDir);
        assertExists(receipt);
        assertEquals(
          receipt.sourceDigest,
          await computeSourceDigest([{ path: "app.ts", content: "export const value = 1;\n" }]),
        );
      });
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("deletes a selected directory child that appears during forced verification", async () => {
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let fileListCalls = 0;
        const deleted: string[] = [];
        const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            return Response.json({
              data: [
                { path: "app.ts", content: "export const value = 1;\n" },
                ...(fileListCalls === 2 && !deleted.includes("generated/late.ts")
                  ? [{ path: "generated/late.ts", content: "export const late = true;\n" }]
                  : []),
              ],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "PUT") return Response.json({});
          if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        };

        await withMockFetch(fetchHandler, () =>
          pushCommand({
            projectDir,
            branch: "main",
            prunePaths: ["generated"],
            force: true,
            quiet: true,
          }));

        assertEquals(fileListCalls, 3);
        assertEquals(deleted, ["generated/late.ts"]);
        const receipt = await readPushReceipt(projectDir);
        assertExists(receipt);
        assertEquals(
          receipt.sourceDigest,
          await computeSourceDigest([{ path: "app.ts", content: "export const value = 1;\n" }]),
        );
      });
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("records applied late targeted deletions before a later deletion fails", async () => {
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));
    const projectDir = await makeTempDir();
    try {
      Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
      Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
      Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
      _resetEnvironmentConfig();
      const firstPath = "generated/first.ts";
      const secondPath = "generated/second.ts";
      const firstContent = "export const first = true;\n";
      const secondContent = "export const second = true;\n";
      await writePushReceipt(projectDir, {
        controlPlane: "https://control.example.test",
        projectId: "project-123",
        projectSlug: "my-project",
        branch: "main",
        commitSha: null,
        sourceDigest: await computeSourceDigest([]),
        localSourceDigest: await computeSourceDigest([]),
        localPaths: [],
        clean: false,
      });
      await writeSyncTarget(projectDir, {
        controlPlane: "https://control.example.test",
        projectId: "project-123",
        projectSlug: "my-project",
        branch: "main",
        files: {
          [firstPath]: {
            digest: await computeContentDigest(firstContent),
            versionId: "version-first",
          },
          [secondPath]: {
            digest: await computeContentDigest(secondContent),
            versionId: "version-second",
          },
        },
      });

      let fileListCalls = 0;
      const deleted: string[] = [];
      const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/projects/my-project") {
          return Response.json({ id: "project-123", slug: "my-project" });
        }
        if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
          fileListCalls++;
          return Response.json({
            data: fileListCalls === 1 ? [] : [
              { path: firstPath, version_id: "version-first" },
              { path: secondPath, content: secondContent, version_id: "version-second" },
              { path: "assets/unmanaged.png", content: "unmanaged" },
            ],
            page_info: {},
          });
        }
        if (request.method === "DELETE") {
          const path = decodeURIComponent(url.pathname.split("/files/")[1] ?? "");
          if (path === secondPath) return Response.json({ error: "failed" }, { status: 500 });
          deleted.push(path);
          return Response.json({});
        }
        throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
      };

      await assertRejects(
        () =>
          withMockFetch(fetchHandler, () =>
            pushCommand({
              projectDir,
              branch: "main",
              prunePaths: ["generated"],
              force: true,
              quiet: true,
            })),
        Error,
        "during forced targeted-prune reconciliation",
      );

      assertEquals(deleted, [firstPath]);
      assertEquals(await readPushReceipt(projectDir), null);
      assertEquals(
        await readSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          branch: "main",
        }),
        {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            [secondPath]: {
              digest: await computeContentDigest(secondContent),
              versionId: "version-second",
            },
          },
        },
      );
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("records applied late deletions before rejecting a new verification match", async () => {
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));
    const projectDir = await makeTempDir();
    const firstPath = "generated/first.ts";
    const secondPath = "generated/second.ts";
    const firstContent = "export const first = true;\n";
    const secondContent = "export const second = true;\n";
    try {
      Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
      Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
      Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
      _resetEnvironmentConfig();
      const emptyDigest = await computeSourceDigest([]);
      await writePushReceipt(projectDir, {
        controlPlane: "https://control.example.test",
        projectId: "project-123",
        projectSlug: "my-project",
        branch: "main",
        commitSha: null,
        sourceDigest: emptyDigest,
        localSourceDigest: emptyDigest,
        localPaths: [],
        clean: false,
      });
      await writeSyncTarget(projectDir, {
        controlPlane: "https://control.example.test",
        projectId: "project-123",
        projectSlug: "my-project",
        branch: "main",
        files: {
          [firstPath]: { digest: await computeContentDigest(firstContent) },
          [secondPath]: { digest: await computeContentDigest(secondContent) },
        },
      });

      let fileListCalls = 0;
      const deleted: string[] = [];
      const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/projects/my-project") {
          return Response.json({ id: "project-123", slug: "my-project" });
        }
        if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
          fileListCalls++;
          const data = fileListCalls === 1
            ? []
            : fileListCalls === 2
            ? [{ path: firstPath, content: firstContent }]
            : [{ path: secondPath, content: secondContent }];
          return Response.json({ data, page_info: {} });
        }
        if (request.method === "DELETE") {
          deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
          return Response.json({});
        }
        throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
      };

      await assertRejects(
        () =>
          withMockFetch(fetchHandler, () =>
            pushCommand({
              projectDir,
              branch: "main",
              prunePaths: ["generated"],
              force: true,
              quiet: true,
            })),
        Error,
        "remote files changed",
      );

      assertEquals(deleted, [firstPath]);
      assertEquals(await readPushReceipt(projectDir), null);
      assertEquals(
        await readSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          branch: "main",
        }),
        {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            [secondPath]: { digest: await computeContentDigest(secondContent) },
          },
        },
      );
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("records applied late deletions before a verification read fails", async () => {
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));
    const projectDir = await makeTempDir();
    const path = "generated/late.ts";
    const content = "export const late = true;\n";
    try {
      Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
      Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
      Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
      _resetEnvironmentConfig();
      const emptyDigest = await computeSourceDigest([]);
      await writePushReceipt(projectDir, {
        controlPlane: "https://control.example.test",
        projectId: "project-123",
        projectSlug: "my-project",
        branch: "main",
        commitSha: null,
        sourceDigest: emptyDigest,
        localSourceDigest: emptyDigest,
        localPaths: [],
        clean: false,
      });
      await writeSyncTarget(projectDir, {
        controlPlane: "https://control.example.test",
        projectId: "project-123",
        projectSlug: "my-project",
        branch: "main",
        files: { [path]: { digest: await computeContentDigest(content) } },
      });

      let fileListCalls = 0;
      const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/projects/my-project") {
          return Response.json({ id: "project-123", slug: "my-project" });
        }
        if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
          fileListCalls++;
          if (fileListCalls > 2) {
            return Response.json({ error: "verification unavailable" }, { status: 500 });
          }
          return Response.json({
            data: fileListCalls === 1 ? [] : [{ path, content }],
            page_info: {},
          });
        }
        if (request.method === "DELETE") return Response.json({});
        throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
      };

      await assertRejects(
        () =>
          withMockFetch(fetchHandler, () =>
            pushCommand({
              projectDir,
              branch: "main",
              prunePaths: ["generated"],
              force: true,
              quiet: true,
            })),
        Error,
        "verification unavailable",
      );

      assertEquals(await readPushReceipt(projectDir), null);
      assertEquals(
        (await readSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          branch: "main",
        }))?.files,
        {},
      );
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("keeps the receipt when no-op full-prune discovery fails before mutation", async () => {
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));
    const projectDir = await makeTempDir();
    try {
      Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
      Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
      Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
      _resetEnvironmentConfig();
      const emptyDigest = await computeSourceDigest([]);
      await writePushReceipt(projectDir, {
        controlPlane: "https://control.example.test",
        projectId: "project-123",
        projectSlug: "my-project",
        branch: "main",
        commitSha: null,
        sourceDigest: emptyDigest,
        localSourceDigest: emptyDigest,
        localPaths: [],
        clean: false,
      });

      let fileListCalls = 0;
      const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/projects/my-project") {
          return Response.json({ id: "project-123", slug: "my-project" });
        }
        if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
          fileListCalls++;
          return fileListCalls === 1
            ? Response.json({ data: [], page_info: {} })
            : Response.json({ error: "discovery unavailable" }, { status: 500 });
        }
        throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
      };

      await assertRejects(
        () =>
          withMockFetch(
            fetchHandler,
            () =>
              pushCommand({ projectDir, branch: "main", prune: true, force: true, quiet: true }),
          ),
        Error,
        "discovery unavailable",
      );

      assertExists(await readPushReceipt(projectDir));
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("does not delete remote files protected by .vfignore", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        await Deno.writeTextFile(`${projectDir}/.vfignore`, "inbox/**\nsubmissions/**\n");
        await runGit("add", ".vfignore");
        await runGit("commit", "--quiet", "-m", "protect runtime files");
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        const deleted: string[] = [];
        let uploadedApp = false;
        let fileListCalls = 0;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);

          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: uploadedApp ? "export const value = 1;\n" : "stale app",
                },
                ...(deleted.includes("stale.ts")
                  ? []
                  : [{ path: "stale.ts", content: "stale source" }]),
                { path: "inbox/seen/runtime.json", content: '{"seen":true}\n' },
                { path: "submissions/submitted/runtime.md", content: "runtime\n" },
              ],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "PUT") {
            uploadedApp = true;
            return Response.json({});
          }
          if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, branch: "main", prune: true, force: true, quiet: true });

        assertEquals(deleted, ["stale.ts"]);
        const receipt = await readPushReceipt(projectDir);
        assertExists(receipt);
        assertEquals(
          receipt.sourceDigest,
          await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
            { path: "inbox/seen/runtime.json", content: '{"seen":true}\n' },
            { path: "submissions/submitted/runtime.md", content: "runtime\n" },
          ]),
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("deletes leaked protected remote files during prune", async () => {
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        const deleted: string[] = [];
        const deleteUrls: string[] = [];
        const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);

          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: "export const value = 1;\n",
                  version_id: "00000000-0000-4000-8000-000000000010",
                },
                ...(deleted.includes(".env.production.json") ? [] : [{
                  path: ".env.production.json",
                  content: '{"apiKey":"<REDACTED>"}\n',
                  version_id: "00000000-0000-4000-8000-000000000020",
                }]),
                ...(deleted.includes(".veryfront/state.json") ? [] : [{
                  path: ".veryfront/state.json",
                  content: '{"branch":"main"}\n',
                  version_id: "00000000-0000-4000-8000-000000000030",
                }]),
              ],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            deleteUrls.push(`${url.pathname}${url.search}`);
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        };

        await withMockFetch(
          fetchHandler,
          () => pushCommand({ projectDir, branch: "main", prune: true, quiet: true }),
        );

        assertEquals([...deleted].sort(), [".env.production.json", ".veryfront/state.json"]);
        // Each delete carries the observed version as an optimistic precondition.
        assertEquals(
          deleteUrls.some((url) =>
            url.includes("expected_version_id=00000000-0000-4000-8000-000000000020")
          ),
          true,
        );
        assertEquals(
          deleteUrls.some((url) =>
            url.includes("expected_version_id=00000000-0000-4000-8000-000000000030")
          ),
          true,
        );
      });
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("leaves leaked protected remote files alone without prune", async () => {
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        await Deno.writeTextFile(
          `${projectDir}/.vfignore`,
          "!.env*.json\n!.veryfront\n!.veryfront/**\n",
        );
        await runGit("add", ".vfignore");
        await runGit("commit", "--quiet", "-m", "negate protected defaults");
        await Deno.writeTextFile(
          `${projectDir}/.env.production.json`,
          '{"apiKey":"<REDACTED>"}\n',
        );
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        const requests: string[] = [];
        const uploaded: string[] = [];
        const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          requests.push(`${request.method} ${url.pathname}`);

          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: "export const value = 1;\n",
                  version_id: "00000000-0000-4000-8000-000000000010",
                },
                {
                  path: ".veryfront/state.json",
                  content: '{"branch":"main"}\n',
                  version_id: "00000000-0000-4000-8000-000000000030",
                },
              ],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "PUT") {
            uploaded.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        };

        await withMockFetch(
          fetchHandler,
          () => pushCommand({ projectDir, branch: "main", quiet: true }),
        );

        // Without prune the leaked remote CLI state stays untouched.
        assertEquals(requests.some((request) => request.startsWith("DELETE ")), false);
        // The .vfignore negation never re-includes the local secret for upload.
        assertEquals(uploaded, []);
      });
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("preserves unsupported remote files during prune", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        const deleted: string[] = [];
        let uploadedApp = false;
        let fileListCalls = 0;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);

          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: uploadedApp ? "export const value = 1;\n" : "stale app",
                },
                ...(deleted.includes("stale.ts")
                  ? []
                  : [{ path: "stale.ts", content: "stale source" }]),
                ...(fileListCalls > 1 ? [{ path: "assets/logo.png", content: "<PNG>" }] : []),
              ],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "PUT") {
            uploadedApp = true;
            return Response.json({});
          }
          if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, branch: "main", prune: true, force: true, quiet: true });

        assertEquals(fileListCalls, 2);
        assertEquals(deleted, ["stale.ts"]);
        const receipt = await readPushReceipt(projectDir);
        assertExists(receipt);
        assertEquals(
          receipt.sourceDigest,
          await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
            { path: "assets/logo.png", content: "<PNG>" },
          ]),
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("preserves remote-only files Git ignores during prune", async () => {
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        await Deno.writeTextFile(`${projectDir}/.gitignore`, "generated/\n");
        await runGit("add", ".gitignore");
        await runGit("commit", "--quiet", "-m", "ignore generated output");
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        const deleted: string[] = [];
        const fetchHandler = (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Promise.resolve(Response.json({
              data: [
                { path: "app.ts", content: "export const value = 1;\n" },
                ...(deleted.includes("stale.ts")
                  ? []
                  : [{ path: "stale.ts", content: "stale source" }]),
                { path: "generated/remote-only.ts", content: "export const generated = 1;" },
              ],
              page_info: {},
            }));
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Promise.resolve(Response.json({ id: "project-123", slug: "my-project" }));
          }
          if (request.method === "PUT") return Promise.resolve(Response.json({}));
          if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Promise.resolve(Response.json({}));
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        };

        await withMockFetch(
          fetchHandler,
          () => pushCommand({ projectDir, branch: "main", prune: true, force: true, quiet: true }),
        );

        assertEquals(deleted, ["stale.ts"]);
      });
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("keeps protected deletion context when a preserved remote file lacks content", async () => {
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let uploadedApp = false;
        let protectedDeleted = false;
        const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: uploadedApp ? "export const value = 1;\n" : "stale app",
                },
                ...(!protectedDeleted
                  ? [{ path: ".env.production", content: "SECRET=<REDACTED>\n" }]
                  : [{ path: "assets/logo.png" }]),
              ],
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            uploadedApp = true;
            return Response.json({});
          }
          if (request.method === "DELETE") {
            protectedDeleted = true;
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        };

        await withMockFetch(fetchHandler, async () => {
          const error = await assertRejects(
            () =>
              pushCommand({ projectDir, branch: "main", prune: true, force: true, quiet: true }),
            Error,
            "Push finalization failed after remote files were deleted",
          );

          assertEquals(protectedDeleted, true);
          assertEquals(
            (error as Error & { context?: Record<string, unknown> }).context?.protectedDeleted,
            [".env.production"],
          );
        });
      });
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("uses refreshed preserved remote bytes in normal push receipts", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();
        await writeSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: "project-123",
          projectSlug: "my-project",
          branch: "main",
          files: {
            "app.ts": { digest: await computeContentDigest("stale app") },
          },
        });

        let fileListCalls = 0;
        let uploadedApp = false;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);

          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: uploadedApp ? "export const value = 1;\n" : "stale app",
                  version_id: "00000000-0000-4000-8000-000000000001",
                },
                {
                  path: "assets/logo.png",
                  content: fileListCalls === 1 ? "<OLD PNG>" : "<NEW PNG>",
                },
              ],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "PUT") {
            uploadedApp = true;
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, branch: "main", quiet: true });

        assertEquals(fileListCalls, 3);
        const receipt = await readPushReceipt(projectDir);
        assertExists(receipt);
        assertEquals(
          receipt.sourceDigest,
          await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
            { path: "assets/logo.png", content: "<NEW PNG>" },
          ]),
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("records the server-owned omission beside a preserved dependency lockfile", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));
    const lockfile = JSON.stringify({ version: 1, pins: {} }, null, 2) + "\n";

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [
                { path: "app.ts", content: "export const value = 1;\n" },
                { path: DEPENDENCY_LOCKFILE_PATH, content: lockfile },
              ],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "PUT") return Response.json({});
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, branch: "main", quiet: true });

        const receipt = await readPushReceipt(projectDir);
        assertExists(receipt);
        // The receipt still names the tree as it stands, lockfile included.
        assertEquals(
          receipt.sourceDigest,
          await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
            { path: DEPENDENCY_LOCKFILE_PATH, content: lockfile },
          ]),
        );
        // The omission is what a later `up` compares when the API rewrites it.
        assertEquals(
          receipt.serverOwnedOmittedSourceDigest,
          await computeSourceDigest([{ path: "app.ts", content: "export const value = 1;\n" }]),
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("leaves the server-owned omission out of a receipt for a branch without one", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            return Response.json({
              data: [{ path: "app.ts", content: "export const value = 1;\n" }],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "PUT") return Response.json({});
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, branch: "main", quiet: true });

        const receipt = await readPushReceipt(projectDir);
        assertExists(receipt);
        // Nothing to set aside, so the branch's own omission is what the
        // existing comparison already accepts against `sourceDigest`.
        assertEquals(receipt.serverOwnedOmittedSourceDigest, undefined);
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("includes late unsupported files in no-op forced prune receipts", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        await runGit("rm", "--quiet", "app.ts");
        await runGit("commit", "--quiet", "-m", "remove local source");
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let fileListCalls = 0;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);

          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            return Response.json({
              data: fileListCalls > 1 ? [{ path: "assets/logo.png", content: "<PNG>" }] : [],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, branch: "main", prune: true, force: true, quiet: true });

        assertEquals(fileListCalls, 2);
        const receipt = await readPushReceipt(projectDir);
        assertExists(receipt);
        assertEquals(
          receipt.sourceDigest,
          await computeSourceDigest([{ path: "assets/logo.png", content: "<PNG>" }]),
        );
        assertEquals(
          await readSyncTarget(projectDir, {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            branch: "main",
          }),
          {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            projectSlug: "my-project",
            branch: "main",
            files: {},
          },
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("reconciles remote-only files created after initial listing during forced prune", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let fileListCalls = 0;
        const deleted: string[] = [];
        let uploadedApp = false;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);

          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: uploadedApp ? "export const value = 1;\n" : "stale app",
                },
                ...(deleted.filter((path) => path === "stale.ts").length >= 2
                  ? []
                  : [{ path: "stale.ts", content: "stale source" }]),
                ...(fileListCalls > 1 && !deleted.includes("late-remote.ts")
                  ? [{ path: "late-remote.ts", content: "late remote source" }]
                  : []),
                ...(fileListCalls > 1 && !deleted.includes(".env.production")
                  ? [{ path: ".env.production", content: "SECRET=<REDACTED>\n" }]
                  : []),
              ],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "PUT") {
            uploadedApp = true;
            return Response.json({});
          }
          if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, branch: "main", prune: true, force: true, quiet: true });

        assertEquals(fileListCalls, 3);
        assertEquals(deleted.sort(), [
          ".env.production",
          "late-remote.ts",
          "stale.ts",
          "stale.ts",
        ]);
        assertEquals(
          await readSyncTarget(projectDir, {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            branch: "main",
          }),
          {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            projectSlug: "my-project",
            branch: "main",
            files: {
              "app.ts": { digest: await computeContentDigest("export const value = 1;\n") },
            },
          },
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("restores a planned file overwritten during forced prune reconciliation", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let fileListCalls = 0;
        const putBodies: unknown[] = [];
        const deleted: string[] = [];
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);

          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: fileListCalls === 1
                    ? "stale app"
                    : fileListCalls === 2
                    ? "studio overwrite"
                    : "export const value = 1;\n",
                },
                ...(fileListCalls === 1 ? [{ path: "stale.ts", content: "stale source" }] : []),
              ],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "PUT") {
            putBodies.push(await request.json());
            return Response.json({});
          }
          if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, branch: "main", prune: true, force: true, quiet: true });

        assertEquals(fileListCalls, 3);
        assertEquals(putBodies, [
          { content: "export const value = 1;\n" },
          { content: "export const value = 1;\n" },
        ]);
        assertEquals(deleted, ["stale.ts"]);
        assertExists(await readPushReceipt(projectDir));
        assertEquals(
          await readSyncTarget(projectDir, {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            branch: "main",
          }),
          {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            projectSlug: "my-project",
            branch: "main",
            files: {
              "app.ts": { digest: await computeContentDigest("export const value = 1;\n") },
            },
          },
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("restores a planned file deleted during forced prune reconciliation", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let fileListCalls = 0;
        const putBodies: unknown[] = [];
        const deleted: string[] = [];
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);

          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            return Response.json({
              data: fileListCalls === 1
                ? [
                  { path: "app.ts", content: "stale app" },
                  { path: "stale.ts", content: "stale source" },
                ]
                : fileListCalls === 2
                ? []
                : [{ path: "app.ts", content: "export const value = 1;\n" }],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "PUT") {
            putBodies.push(await request.json());
            return Response.json({});
          }
          if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, branch: "main", prune: true, force: true, quiet: true });

        assertEquals(fileListCalls, 3);
        assertEquals(putBodies, [
          { content: "export const value = 1;\n" },
          { content: "export const value = 1;\n" },
        ]);
        assertEquals(deleted, ["stale.ts"]);
        assertExists(await readPushReceipt(projectDir));
        assertEquals(
          await readSyncTarget(projectDir, {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            branch: "main",
          }),
          {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            projectSlug: "my-project",
            branch: "main",
            files: {
              "app.ts": { digest: await computeContentDigest("export const value = 1;\n") },
            },
          },
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("rejects a planned file changed again after forced prune repair", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let fileListCalls = 0;
        const putBodies: unknown[] = [];
        const deleted: string[] = [];
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);

          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: fileListCalls === 1
                    ? "stale app"
                    : fileListCalls === 2
                    ? "studio overwrite"
                    : "studio overwrite again",
                },
                ...(fileListCalls === 1 ? [{ path: "stale.ts", content: "stale source" }] : []),
              ],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "PUT") {
            putBodies.push(await request.json());
            return Response.json({});
          }
          if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        const error = await assertRejects(
          () => pushCommand({ projectDir, branch: "main", prune: true, force: true, quiet: true }),
          Error,
          "Push rejected",
        );

        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertStringIncludes(error.message, '"app.ts"');
        assertEquals(fileListCalls, 3);
        assertEquals(putBodies, [
          { content: "export const value = 1;\n" },
          { content: "export const value = 1;\n" },
        ]);
        assertEquals(deleted, ["stale.ts"]);
        assertEquals(await readPushReceipt(projectDir), null);
        assertEquals(
          await readSyncTarget(projectDir, {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            branch: "main",
          }),
          {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            projectSlug: "my-project",
            branch: "main",
            files: {
              "app.ts": { digest: await computeContentDigest("stale app") },
            },
          },
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("reconciles late remote-only files during no-op forced prune", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        await runGit("rm", "--quiet", "app.ts");
        await runGit("commit", "--quiet", "-m", "remove local source");
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let fileListCalls = 0;
        const deleted: string[] = [];
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);

          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            return Response.json({
              data: [
                ...(fileListCalls > 1 && !deleted.includes("late-remote.ts")
                  ? [{ path: "late-remote.ts", content: "late remote source" }]
                  : []),
                ...(fileListCalls > 1 && !deleted.includes(".env.production")
                  ? [{ path: ".env.production", content: "SECRET=<REDACTED>\n" }]
                  : []),
              ],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        await pushCommand({ projectDir, branch: "main", prune: true, force: true, quiet: true });

        assertEquals(fileListCalls, 3);
        assertEquals([...deleted].sort(), [".env.production", "late-remote.ts"]);
        const receipt = await readPushReceipt(projectDir);
        assertExists(receipt);
        assertEquals(
          await readSyncTarget(projectDir, {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            branch: "main",
          }),
          {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            projectSlug: "my-project",
            branch: "main",
            files: {},
          },
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("rechecks non-Git authority before no-op forced-prune deletion", async () => {
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        await Deno.remove(`${projectDir}/.git`, { recursive: true });
        await Deno.remove(`${projectDir}/app.ts`);
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let fileListCalls = 0;
        const deleted: string[] = [];
        const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            if (fileListCalls === 2) await runGit("init", "--quiet");
            return Response.json({
              data: fileListCalls > 1
                ? [{ path: "late-remote.ts", content: "late remote source" }]
                : [],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        };

        await withMockFetch(fetchHandler, () =>
          assertRejects(
            () =>
              pushCommand({
                projectDir,
                branch: "main",
                prune: true,
                force: true,
                quiet: true,
                expectedRepositoryAvailable: false,
              }),
            Error,
            "Local source changed during push",
          ));

        assertEquals(fileListCalls, 2);
        assertEquals(deleted, []);
      });
    } finally {
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });

  it("rejects a remote-only file recreated during no-op forced prune", async () => {
    const originalFetch = globalThis.fetch;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        await runGit("rm", "--quiet", "app.ts");
        await runGit("commit", "--quiet", "-m", "remove local source");
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        let fileListCalls = 0;
        const deleted: string[] = [];
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);

          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            fileListCalls++;
            return Response.json({
              data: [
                ...(fileListCalls > 1
                  ? [{ path: ".env.production", content: "SECRET=<REDACTED>\n" }]
                  : []),
              ],
              page_info: {},
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: "project-123", slug: "my-project" });
          }
          if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        }) as typeof fetch;

        const error = await assertRejects(
          () => pushCommand({ projectDir, branch: "main", prune: true, force: true, quiet: true }),
          Error,
          "Push rejected",
        );

        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertStringIncludes(error.message, '".env.production"');
        assertEquals(fileListCalls, 3);
        assertEquals(deleted, [".env.production"]);
        assertEquals(await readPushReceipt(projectDir), null);
        assertEquals(
          await readSyncTarget(projectDir, {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            branch: "main",
          }),
          {
            controlPlane: "https://control.example.test",
            projectId: "project-123",
            projectSlug: "my-project",
            branch: "main",
            files: {},
          },
        );
      });
    } finally {
      globalThis.fetch = originalFetch;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  });
});

describe("push dependency pin reconciliation", () => {
  // The platform's typed history reader binds the response to the project id
  // the push resolved, and only accepts a UUID there, so the fixtures use the
  // shape the API actually returns.
  const PIN_PROJECT_ID = "00000000-0000-4000-8000-000000000123";
  const OTHER_PROJECT_ID = "00000000-0000-4000-8000-000000000999";
  const BASELINE_PACKAGE_JSON = `${
    JSON.stringify({ name: "demo", dependencies: { react: "^19.2.4" } }, null, 2)
  }\n`;
  const PINNED_PACKAGE_JSON = `${
    JSON.stringify({ name: "demo", dependencies: { react: "19.3.0" } }, null, 2)
  }\n`;

  interface PinScenario {
    history: unknown;
    packageJsonRemote?: string;
    localPackageJson?: string;
    push?: Partial<Parameters<typeof pushCommand>[0]>;
    /** The bytes the sync baseline records, which default to the local ones. */
    baselinePackageJson?: string;
    /** Return a changed remote manifest after the initial remote listing. */
    remotePackageJsonAfterInitialList?: string;
    /** Return two remote entries for package.json to exercise duplicate rejection. */
    duplicatePackageJsonRemote?: boolean;
    /**
     * Runs while the push is reading the preimage history: after it captured
     * its source snapshot, before the adoption writes the manifest.
     */
    onHistoryRequest?: (project: { projectDir: string; runGit: GitProject["runGit"] }) => Promise<
      void
    >;
    /** Pin the push to the commit HEAD is on when it starts. */
    pinExpectedCommitSha?: boolean;
    /** Run the push in JSON mode, as an agent or CI consumer would. */
    jsonMode?: boolean;
  }

  async function runPinPush(
    scenario: PinScenario,
    assertOutcome: (result: {
      projectDir: string;
      error: unknown;
      output: string[];
      puts: string[];
      historyCalls: number;
    }) => Promise<void>,
  ): Promise<void> {
    const originalLog = console.log;
    const originalWarn = console.warn;
    const envKeys = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_URL", "VERYFRONT_PROJECT_SLUG"];
    const savedEnv = envKeys.map((key) => Deno.env.get(key));

    try {
      await withGitProject(async ({ projectDir, runGit }) => {
        Deno.env.set("VERYFRONT_API_TOKEN", "<TOKEN>");
        Deno.env.set("VERYFRONT_API_URL", "https://control.example.test");
        Deno.env.set("VERYFRONT_PROJECT_SLUG", "my-project");
        _resetEnvironmentConfig();

        const baselinePackageJson = scenario.baselinePackageJson ?? BASELINE_PACKAGE_JSON;
        const localPackageJson = scenario.localPackageJson ?? baselinePackageJson;
        await Deno.writeTextFile(`${projectDir}/package.json`, localPackageJson);
        await runGit("add", ".");
        await runGit("commit", "--quiet", "-m", "add manifest");

        await writeSyncTarget(projectDir, {
          controlPlane: "https://control.example.test",
          projectId: PIN_PROJECT_ID,
          projectSlug: "my-project",
          branch: "main",
          files: {
            "app.ts": {
              digest: await computeContentDigest("export const value = 1;\n"),
              versionId: "00000000-0000-4000-8000-000000000010",
            },
            "package.json": {
              digest: await computeContentDigest(baselinePackageJson),
              versionId: "00000000-0000-4000-8000-000000000011",
            },
          },
        });

        const puts: string[] = [];
        let historyCalls = 0;
        let remoteFileListCalls = 0;
        const fetchHandler = async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "GET" && url.pathname === "/projects/my-project") {
            return Response.json({ id: PIN_PROJECT_ID, slug: "my-project" });
          }
          if (
            request.method === "GET" &&
            url.pathname === "/projects/my-project/dependencies/history"
          ) {
            historyCalls++;
            await scenario.onHistoryRequest?.({ projectDir, runGit });
            // Existing fixtures use `1` as an unexpired sentinel. Keep that
            // shorthand live while allowing expiry-specific cases to use a
            // real timestamp.
            const history = scenario.history as {
              entries?: readonly Record<string, unknown>[];
              [key: string]: unknown;
            };
            return Response.json({
              ...history,
              entries: history.entries?.map((entry) =>
                entry.expires_at === 1 ? { ...entry, expires_at: Date.now() + 60_000 } : entry
              ),
            });
          }
          if (request.method === "GET" && url.pathname === "/projects/my-project/files") {
            remoteFileListCalls++;
            const packageJson = remoteFileListCalls > 1 &&
                scenario.remotePackageJsonAfterInitialList !== undefined
              ? scenario.remotePackageJsonAfterInitialList
              : scenario.packageJsonRemote ?? PINNED_PACKAGE_JSON;
            return Response.json({
              data: [
                {
                  path: "app.ts",
                  content: "export const value = 1;\n",
                  version_id: "00000000-0000-4000-8000-000000000010",
                },
                {
                  path: "package.json",
                  content: packageJson,
                  version_id: "00000000-0000-4000-8000-000000000012",
                },
                ...(scenario.duplicatePackageJsonRemote
                  ? [{
                    path: "package.json",
                    content: packageJson,
                    version_id: "00000000-0000-4000-8000-000000000013",
                  }]
                  : []),
              ],
              page_info: {},
            });
          }
          if (request.method === "PUT") {
            puts.push(decodeURIComponent(url.pathname.split("/files/")[1] ?? ""));
            return Response.json({});
          }
          throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
        };

        const output: string[] = [];
        let error: unknown;
        // The adoption notice is a warning: it reports a change to a tracked
        // file the user did not make, and it must survive `quiet`.
        console.log = captureConsoleLog(output);
        console.warn = captureConsoleLog(output);
        try {
          const expectedCommitSha = scenario.pinExpectedCommitSha
            ? await runGit("rev-parse", "HEAD")
            : undefined;
          if (scenario.jsonMode) setJsonMode(true);
          try {
            await withMockFetch(
              fetchHandler,
              () =>
                pushCommand({
                  projectDir,
                  ...scenario.push,
                  ...(expectedCommitSha ? { expectedCommitSha } : {}),
                }),
            );
          } finally {
            if (scenario.jsonMode) setJsonMode(false);
          }
        } catch (thrown) {
          error = thrown;
        } finally {
          console.log = originalLog;
          console.warn = originalWarn;
        }

        await assertOutcome({ projectDir, error, output, puts, historyCalls });
      });
    } finally {
      console.log = originalLog;
      console.warn = originalWarn;
      envKeys.forEach((key, index) => restoreEnv(key, savedEnv[index]));
      _resetEnvironmentConfig();
    }
  }

  it("adopts server-resolved pins instead of failing the next push", async () => {
    await runPinPush(
      {
        history: {
          version: 1,
          project_id: PIN_PROJECT_ID,
          branch: null,
          entries: [
            { dependencies: { react: "^19.2.4" }, expires_at: 1 },
            { dependencies: { react: "19.3.0" }, expires_at: 1 },
          ],
        },
      },
      async ({ projectDir, error, output, puts, historyCalls }) => {
        assertEquals(error, undefined);
        assertEquals(historyCalls, 1);
        assertEquals(puts, []);
        assertEquals(await Deno.readTextFile(`${projectDir}/package.json`), PINNED_PACKAGE_JSON);
        assertStringIncludes(
          output.map(stripAnsi).join("\n"),
          "Adopted 1 server-resolved dependency pin into package.json (react 19.3.0)",
        );
      },
    );
  });

  it("reports the adopted pins even when the caller asked for a quiet push", async () => {
    // `veryfront up` and `veryfront deploy` refresh through `pushCommand({
    // quiet: true })`, which is the flow this reconciliation exists for. A
    // rewrite of a tracked file is not progress output and must survive it.
    await runPinPush(
      {
        push: { quiet: true },
        history: {
          version: 1,
          project_id: PIN_PROJECT_ID,
          branch: null,
          entries: [
            { dependencies: { react: "^19.2.4" }, expires_at: 1 },
            { dependencies: { react: "19.3.0" }, expires_at: 1 },
          ],
        },
      },
      async ({ projectDir, error, output }) => {
        assertEquals(error, undefined);
        assertEquals(await Deno.readTextFile(`${projectDir}/package.json`), PINNED_PACKAGE_JSON);
        assertStringIncludes(
          output.map(stripAnsi).join("\n"),
          "Adopted 1 server-resolved dependency pin into package.json (react 19.3.0)",
        );
      },
    );
  });

  it("checks the remote manifest again before replacing the local copy", async () => {
    const changedRemote = `${
      JSON.stringify({ name: "demo", private: true, dependencies: { react: "19.3.0" } }, null, 2)
    }\n`;
    await runPinPush(
      {
        packageJsonRemote: PINNED_PACKAGE_JSON,
        remotePackageJsonAfterInitialList: changedRemote,
        history: {
          version: 1,
          project_id: PIN_PROJECT_ID,
          branch: null,
          entries: [
            { dependencies: { react: "^19.2.4" }, expires_at: 1 },
            { dependencies: { react: "19.3.0" }, expires_at: 1 },
          ],
        },
      },
      async ({ projectDir, error }) => {
        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertEquals(await Deno.readTextFile(`${projectDir}/package.json`), BASELINE_PACKAGE_JSON);
      },
    );
  });

  it("leaves the manifest alone and keeps the conflict under --no-adopt-pins", async () => {
    await runPinPush(
      {
        push: { noAdoptPins: true },
        history: {
          version: 1,
          project_id: PIN_PROJECT_ID,
          branch: null,
          entries: [
            { dependencies: { react: "^19.2.4" }, expires_at: 1 },
            { dependencies: { react: "19.3.0" }, expires_at: 1 },
          ],
        },
      },
      async ({ projectDir, error, historyCalls }) => {
        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertEquals(historyCalls, 0);
        assertEquals(await Deno.readTextFile(`${projectDir}/package.json`), BASELINE_PACKAGE_JSON);
      },
    );
  });

  it("reaches the same verdict in a dry run without touching the manifest", async () => {
    // A dry run that reports a hard conflict for a state the real push sails
    // through is worse than no dry run at all.
    await runPinPush(
      {
        push: { dryRun: true },
        history: {
          version: 1,
          project_id: PIN_PROJECT_ID,
          branch: null,
          entries: [
            { dependencies: { react: "^19.2.4" }, expires_at: 1 },
            { dependencies: { react: "19.3.0" }, expires_at: 1 },
          ],
        },
      },
      async ({ projectDir, error, output, puts }) => {
        assertEquals(error, undefined);
        assertEquals(puts, []);
        assertEquals(await Deno.readTextFile(`${projectDir}/package.json`), BASELINE_PACKAGE_JSON);
        assertStringIncludes(
          output.map(stripAnsi).join("\n"),
          "Would adopt 1 server-resolved dependency pin into package.json (react 19.3.0)",
        );
      },
    );
  });

  it("previews a newly added dependency without prompting in a dry run", async () => {
    const withAddition = `${
      JSON.stringify(
        { name: "demo", dependencies: { clsx: "2.1.1", react: "19.3.0" } },
        null,
        2,
      )
    }\n`;
    await runPinPush(
      {
        push: { dryRun: true },
        packageJsonRemote: withAddition,
        history: {
          version: 1,
          project_id: PIN_PROJECT_ID,
          branch: null,
          entries: [
            { dependencies: { react: "^19.2.4" }, expires_at: 1 },
            { dependencies: { clsx: "2.1.1", react: "19.3.0" }, expires_at: 1 },
          ],
        },
      },
      async ({ projectDir, error, output, puts }) => {
        assertEquals(error, undefined);
        assertEquals(puts, []);
        assertEquals(await Deno.readTextFile(`${projectDir}/package.json`), BASELINE_PACKAGE_JSON);
        assertStringIncludes(
          output.map(stripAnsi).join("\n"),
          "Would adopt 2 server-resolved dependency pins into package.json " +
            "(clsx 2.1.1 (added), react 19.3.0)",
        );
      },
    );
  });

  it("does not write a dependency the resolver added without explicit consent", async () => {
    // The preimage proof shows the API's writer produced the bytes, not that
    // the user wanted them: anyone with project.files.write can set the remote
    // manifest and trigger a resolve to seed both halves. A tightening stays
    // inside a range the user declared; a brand-new package does not.
    const withAddition = `${
      JSON.stringify(
        { name: "demo", dependencies: { clsx: "2.1.1", react: "19.3.0" } },
        null,
        2,
      )
    }\n`;
    await runPinPush(
      {
        packageJsonRemote: withAddition,
        history: {
          version: 1,
          project_id: PIN_PROJECT_ID,
          branch: null,
          entries: [
            { dependencies: { react: "^19.2.4" }, expires_at: 1 },
            { dependencies: { clsx: "2.1.1", react: "19.3.0" }, expires_at: 1 },
          ],
        },
      },
      async ({ projectDir, error, output }) => {
        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertEquals(await Deno.readTextFile(`${projectDir}/package.json`), BASELINE_PACKAGE_JSON);
        assertStringIncludes(output.map(stripAnsi).join("\n"), "--adopt-new-deps");
      },
    );
  });

  it("names a recovery the operator can actually run when it cannot ask", async () => {
    // The issue's headline command is `veryfront up`, which reaches this push
    // with `quiet: true` and therefore cannot prompt. The same refusal is
    // reached from `veryfront dev`, which takes no `--adopt-new-deps`, so a
    // refusal that says "re-run with --adopt-new-deps" can send the operator
    // to a flag the command they ran rejects. It names the explicit push
    // first, then the commands that forward the flag.
    const withAddition = `${
      JSON.stringify(
        { name: "demo", dependencies: { clsx: "2.1.1", react: "19.3.0" } },
        null,
        2,
      )
    }\n`;
    await runPinPush(
      {
        push: { quiet: true },
        packageJsonRemote: withAddition,
        history: {
          version: 1,
          project_id: PIN_PROJECT_ID,
          branch: null,
          entries: [
            { dependencies: { react: "^19.2.4" }, expires_at: 1 },
            { dependencies: { clsx: "2.1.1", react: "19.3.0" }, expires_at: 1 },
          ],
        },
      },
      async ({ projectDir, error, output }) => {
        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertEquals(await Deno.readTextFile(`${projectDir}/package.json`), BASELINE_PACKAGE_JSON);
        const text = output.map(stripAnsi).join("\n");
        assertStringIncludes(text, "veryfront push --adopt-new-deps");
        assertStringIncludes(
          text,
          "veryfront up also takes --adopt-new-deps",
        );
        assertEquals(
          /re-run with/i.test(text),
          false,
          "the refusal must not tell the operator to re-run the command they ran with a flag " +
            "that only veryfront push accepts",
        );
      },
    );
  });

  it("refuses a history answered for a different project", async () => {
    // These bytes decide whether a remote package.json is written over the
    // user's own file, so the preimage proof has to be bound to the project
    // this push resolved. An unbound read would accept another project's
    // declaration maps as proof.
    await runPinPush(
      {
        history: {
          version: 1,
          project_id: OTHER_PROJECT_ID,
          branch: null,
          entries: [
            { dependencies: { react: "^19.2.4" }, expires_at: 1 },
            { dependencies: { react: "19.3.0" }, expires_at: 1 },
          ],
        },
      },
      async ({ projectDir, error, puts }) => {
        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertEquals(puts, []);
        assertEquals(await Deno.readTextFile(`${projectDir}/package.json`), BASELINE_PACKAGE_JSON);
      },
    );
  });

  it("writes a dependency the resolver added once --adopt-new-deps is passed", async () => {
    const withAddition = `${
      JSON.stringify(
        { name: "demo", dependencies: { clsx: "2.1.1", react: "19.3.0" } },
        null,
        2,
      )
    }\n`;
    await runPinPush(
      {
        push: { adoptNewDeps: true },
        packageJsonRemote: withAddition,
        history: {
          version: 1,
          project_id: PIN_PROJECT_ID,
          branch: null,
          entries: [
            { dependencies: { react: "^19.2.4" }, expires_at: 1 },
            { dependencies: { clsx: "2.1.1", react: "19.3.0" }, expires_at: 1 },
          ],
        },
      },
      async ({ projectDir, error, output }) => {
        assertEquals(error, undefined);
        assertEquals(await Deno.readTextFile(`${projectDir}/package.json`), withAddition);
        assertStringIncludes(
          output.map(stripAnsi).join("\n"),
          "Adopted 2 server-resolved dependency pins into package.json " +
            "(clsx 2.1.1 (added), react 19.3.0)",
        );
      },
    );
  });

  it("does not promote a devDependency into dependencies without explicit consent", async () => {
    // `applyResolvedPins` writes `nextDeps[name]` and deletes `nextDevDeps[name]`
    // for every non-exact declaration it resolves, so a ranged devDependency the
    // render resolved comes back as a production dependency. The merged preimage
    // map cannot show that, and the version alone looks like an ordinary
    // tightening, so nothing but the sections stands between the user and an
    // unrequested change to what `npm install --production` installs.
    const baseline = `${
      JSON.stringify(
        { name: "demo", dependencies: { react: "19.3.0" }, devDependencies: { zod: "^3.25.0" } },
        null,
        2,
      )
    }\n`;
    const promoted = `${
      JSON.stringify(
        { name: "demo", dependencies: { react: "19.3.0", zod: "3.25.7" }, devDependencies: {} },
        null,
        2,
      )
    }\n`;
    await runPinPush(
      {
        baselinePackageJson: baseline,
        packageJsonRemote: promoted,
        history: {
          version: 1,
          project_id: PIN_PROJECT_ID,
          branch: null,
          entries: [
            { dependencies: { react: "19.3.0", zod: "^3.25.0" }, expires_at: 1 },
            { dependencies: { react: "19.3.0", zod: "3.25.7" }, expires_at: 1 },
          ],
        },
      },
      async ({ projectDir, error, output, puts }) => {
        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertEquals(puts, []);
        assertEquals(await Deno.readTextFile(`${projectDir}/package.json`), baseline);
        const text = output.map(stripAnsi).join("\n");
        assertStringIncludes(text, "zod 3.25.7 (moved from devDependencies to dependencies)");
        assertStringIncludes(text, "veryfront push --adopt-new-deps");
      },
    );
  });

  it("names the section move in the notice once --adopt-new-deps is passed", async () => {
    const baseline = `${
      JSON.stringify(
        { name: "demo", dependencies: { react: "19.3.0" }, devDependencies: { zod: "^3.25.0" } },
        null,
        2,
      )
    }\n`;
    const promoted = `${
      JSON.stringify(
        { name: "demo", dependencies: { react: "19.3.0", zod: "3.25.7" }, devDependencies: {} },
        null,
        2,
      )
    }\n`;
    await runPinPush(
      {
        push: { adoptNewDeps: true },
        baselinePackageJson: baseline,
        packageJsonRemote: promoted,
        history: {
          version: 1,
          project_id: PIN_PROJECT_ID,
          branch: null,
          entries: [
            { dependencies: { react: "19.3.0", zod: "^3.25.0" }, expires_at: 1 },
            { dependencies: { react: "19.3.0", zod: "3.25.7" }, expires_at: 1 },
          ],
        },
      },
      async ({ projectDir, error, output }) => {
        assertEquals(error, undefined);
        assertEquals(await Deno.readTextFile(`${projectDir}/package.json`), promoted);
        assertStringIncludes(
          output.map(stripAnsi).join("\n"),
          "Adopted 1 server-resolved dependency pin into package.json " +
            "(zod 3.25.7 (moved from devDependencies to dependencies))",
        );
      },
    );
  });

  it("reports the adopted pins even when the push fails after the write", async () => {
    // The manifest is replaced before the push re-captures its source snapshot,
    // and that recapture throws when HEAD moved underneath it. A notice printed
    // after the recapture would never run: the tracked file would be sitting
    // there rewritten with nothing said, and the next push cannot re-enter this
    // path because the local digest no longer matches the baseline.
    await runPinPush(
      {
        pinExpectedCommitSha: true,
        onHistoryRequest: async ({ runGit }) => {
          await runGit("commit", "--quiet", "--allow-empty", "-m", "concurrent commit");
        },
        history: {
          version: 1,
          project_id: PIN_PROJECT_ID,
          branch: null,
          entries: [
            { dependencies: { react: "^19.2.4" }, expires_at: 1 },
            { dependencies: { react: "19.3.0" }, expires_at: 1 },
          ],
        },
      },
      async ({ projectDir, error, output, puts }) => {
        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertStringIncludes(error.message, "Local source changed during push");
        assertEquals(puts, []);
        // The write already landed, so the report is the only thing telling the
        // user their checkout now differs from what they committed.
        assertEquals(await Deno.readTextFile(`${projectDir}/package.json`), PINNED_PACKAGE_JSON);
        assertStringIncludes(
          output.map(stripAnsi).join("\n"),
          "Adopted 1 server-resolved dependency pin into package.json (react 19.3.0)",
        );
      },
    );
  });

  it("says so when the manifest changed on disk after the push read it", async () => {
    // `writeAdoptedManifest` re-reads the file and declines when its digest no
    // longer matches the baseline, which is correct - that edit is a local
    // change this push never saw. The user still has to be told why the push
    // failed with an untouched file, or the CLI looks like it did nothing.
    const localEdit = `${
      JSON.stringify(
        { name: "demo", dependencies: { react: "^19.2.4" }, private: true },
        null,
        2,
      )
    }\n`;
    await runPinPush(
      {
        onHistoryRequest: async ({ projectDir }) => {
          await Deno.writeTextFile(`${projectDir}/package.json`, localEdit);
        },
        history: {
          version: 1,
          project_id: PIN_PROJECT_ID,
          branch: null,
          entries: [
            { dependencies: { react: "^19.2.4" }, expires_at: 1 },
            { dependencies: { react: "19.3.0" }, expires_at: 1 },
          ],
        },
      },
      async ({ projectDir, error, output, puts }) => {
        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertEquals(puts, []);
        // The local edit is still there: the adoption wrote nothing.
        assertEquals(await Deno.readTextFile(`${projectDir}/package.json`), localEdit);
        const text = output.map(stripAnsi).join("\n");
        assertStringIncludes(
          text,
          "your local copy changed after this push read it, so nothing was written",
        );
        assertEquals(
          text.includes("Adopted 1 server-resolved dependency pin"),
          false,
          "a declined adoption must not report itself as adopted",
        );
      },
    );
  });

  it("streams the adoption as an NDJSON line in JSON mode", async () => {
    // An agent or CI consumer never sees the warning, so the machine-readable
    // stream has to carry the same facts: what was pinned, and whether the
    // write moved or added a declaration rather than tightening one.
    await runPinPush(
      {
        jsonMode: true,
        history: {
          version: 1,
          project_id: PIN_PROJECT_ID,
          branch: null,
          entries: [
            { dependencies: { react: "^19.2.4" }, expires_at: 1 },
            { dependencies: { react: "19.3.0" }, expires_at: 1 },
          ],
        },
      },
      async ({ projectDir, error, output }) => {
        assertEquals(error, undefined);
        assertEquals(await Deno.readTextFile(`${projectDir}/package.json`), PINNED_PACKAGE_JSON);
        const events = output.map(stripAnsi).flatMap((line) => {
          try {
            return [JSON.parse(line) as Record<string, unknown>];
          } catch {
            return [];
          }
        });
        const adopted = events.find((event) => event.type === "dependency-pins-adopted");
        assertEquals(adopted?.data, {
          path: "package.json",
          dryRun: false,
          pins: [{
            name: "react",
            version: "19.3.0",
            added: false,
            movedFrom: null,
            movedTo: null,
          }],
        });
      },
    );
  });

  it("streams a declined adoption as an NDJSON line in JSON mode", async () => {
    const localEdit = `${
      JSON.stringify(
        { name: "demo", dependencies: { react: "^19.2.4" }, private: true },
        null,
        2,
      )
    }\n`;
    await runPinPush(
      {
        jsonMode: true,
        onHistoryRequest: async ({ projectDir }) => {
          await Deno.writeTextFile(`${projectDir}/package.json`, localEdit);
        },
        history: {
          version: 1,
          project_id: PIN_PROJECT_ID,
          branch: null,
          entries: [
            { dependencies: { react: "^19.2.4" }, expires_at: 1 },
            { dependencies: { react: "19.3.0" }, expires_at: 1 },
          ],
        },
      },
      async ({ projectDir, error, output }) => {
        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals(await Deno.readTextFile(`${projectDir}/package.json`), localEdit);
        const events = output.map(stripAnsi).flatMap((line) => {
          try {
            return [JSON.parse(line) as Record<string, unknown>];
          } catch {
            return [];
          }
        });
        const declined = events.find((event) => event.type === "dependency-pins-declined");
        assertEquals(declined?.data, {
          path: "package.json",
          reason: "local-manifest-changed",
        });
      },
    );
  });

  it("still reports a conflict when no preimage proves the API wrote the pins", async () => {
    await runPinPush(
      {
        history: { version: 1, project_id: PIN_PROJECT_ID, branch: null, entries: [] },
      },
      async ({ projectDir, error, puts }) => {
        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertStringIncludes(error.message, '"package.json"');
        assertEquals(puts, []);
        assertEquals(await Deno.readTextFile(`${projectDir}/package.json`), BASELINE_PACKAGE_JSON);
      },
    );
  });

  it("warns without --verbose when the dependency history cannot be read", async () => {
    await runPinPush(
      {
        history: { version: 1, project_id: OTHER_PROJECT_ID, branch: null, entries: [] },
      },
      async ({ error, output, historyCalls }) => {
        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertEquals(historyCalls, 1);
        assertStringIncludes(
          output.map(stripAnsi).join("\n"),
          "Dependency pin history unavailable",
        );
      },
    );
  });

  it("does not adopt a duplicated remote package manifest", async () => {
    await runPinPush(
      {
        duplicatePackageJsonRemote: true,
        history: {
          version: 1,
          project_id: PIN_PROJECT_ID,
          branch: null,
          entries: [
            { dependencies: { react: "^19.2.4" }, expires_at: 1 },
            { dependencies: { react: "19.3.0" }, expires_at: 1 },
          ],
        },
      },
      async ({ projectDir, error, puts, historyCalls }) => {
        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals(historyCalls, 0);
        assertEquals(puts, []);
        assertEquals(await Deno.readTextFile(`${projectDir}/package.json`), BASELINE_PACKAGE_JSON);
      },
    );
  });

  it("does not adopt an expired dependency-history preimage", async () => {
    await runPinPush(
      {
        history: {
          version: 1,
          project_id: PIN_PROJECT_ID,
          branch: null,
          entries: [
            { dependencies: { react: "^19.2.4" }, expires_at: Date.now() - 1 },
            { dependencies: { react: "19.3.0" }, expires_at: Date.now() - 1 },
          ],
        },
      },
      async ({ error, puts }) => {
        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertStringIncludes(error.message, "remote files changed");
        assertEquals(puts, []);
      },
    );
  });

  it("still reports a conflict when the remote rewrite is not a pin tightening", async () => {
    const edited = `${
      JSON.stringify({ name: "renamed", dependencies: { react: "19.3.0" } }, null, 2)
    }\n`;
    await runPinPush(
      {
        packageJsonRemote: edited,
        history: {
          version: 1,
          project_id: PIN_PROJECT_ID,
          branch: null,
          entries: [
            { dependencies: { react: "^19.2.4" }, expires_at: 1 },
            { dependencies: { react: "19.3.0" }, expires_at: 1 },
          ],
        },
      },
      async ({ projectDir, error }) => {
        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertEquals(await Deno.readTextFile(`${projectDir}/package.json`), BASELINE_PACKAGE_JSON);
      },
    );
  });

  it("keeps a local edit of the same manifest as a conflict", async () => {
    const localEdit = `${
      JSON.stringify({ name: "demo", dependencies: { react: "^19.2.4", zod: "^3.25.0" } }, null, 2)
    }\n`;
    await runPinPush(
      {
        localPackageJson: localEdit,
        history: {
          version: 1,
          project_id: PIN_PROJECT_ID,
          branch: null,
          entries: [
            { dependencies: { react: "^19.2.4" }, expires_at: 1 },
            { dependencies: { react: "19.3.0" }, expires_at: 1 },
          ],
        },
      },
      async ({ projectDir, error, puts }) => {
        if (!(error instanceof Error)) throw new Error("Expected push to reject with an Error");
        assertEquals((error as Error & { slug?: string }).slug, "push-conflict");
        assertStringIncludes(error.message, '"package.json"');
        assertEquals(puts, []);
        assertEquals(await Deno.readTextFile(`${projectDir}/package.json`), localEdit);
      },
    );
  });
});
