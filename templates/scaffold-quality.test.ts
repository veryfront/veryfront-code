/**
 * Scaffold quality gate.
 *
 * The issue this guards asks that a freshly
 * created project install, run, and build with zero errors and zero lint
 * errors. Nothing enforced that: the starter templates are ordinary files
 * under `templates/files/`, but the repo's own `deno lint` never sees
 * them because they are excluded from the workspace lint — so template code
 * could (and did) ship `jsx-button-has-type`, `require-await`,
 * `no-explicit-any` and `no-unused-vars` violations that every scaffolded
 * project inherited on its first `veryfront lint`.
 *
 * The same exclusion hid type errors: `step()` was handed an `execute`
 * callback `StepOptions` does not accept, `getAgentsAsTools` a list of ids
 * where it takes a description map, and `readDir`'s async iterable was
 * filtered like an array — three templates failed `tsc --noEmit` on a fresh
 * `npm install`.
 *
 * This scaffolds each starter exactly the way `veryfront init` does, then runs
 * the same `deno lint` that `veryfront lint` shells out to, and type-checks
 * the agents, tools and workflows against the framework's real declarations —
 * so a template can never again reach a user with an error in it.
 *
 * @module templates/scaffold-quality.test
 */

import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, remove } from "#veryfront/testing/deno-compat.ts";
import { dirname, fromFileUrl, join, toFileUrl } from "#veryfront/compat/path/index.ts";
import { walk } from "#std/fs.ts";
import { runCommand } from "#veryfront/compat/process.ts";
import { createProject } from "../cli/shared/project-creation.ts";
import {
  ALL_AVAILABLE_INTEGRATIONS,
  loadIntegration,
  loadIntegrationBaseFilesFromDirectory,
} from "./integration-loader.ts";
import { mergeFiles } from "./loader.ts";
import { STARTER_TEMPLATE_NAMES } from "./types.ts";

interface LintDiagnostic {
  code?: string;
  filename?: string;
  message?: string;
  range?: { start?: { line?: number } };
}

/** `deno lint --json` payload, narrowed to the fields this gate reports on. */
interface LintReport {
  diagnostics?: LintDiagnostic[];
  errors?: unknown[];
}

function describeDiagnostic(diagnostic: LintDiagnostic, projectDir: string): string {
  const file = (diagnostic.filename ?? "").split(projectDir).pop() ?? "";
  const line = diagnostic.range?.start?.line ?? 0;
  return `${diagnostic.code ?? "lint"} ${file.replace(/^\//, "")}:${line} ${
    diagnostic.message ?? ""
  }`;
}

async function scaffold(template: string, projectDir: string): Promise<void> {
  await createProject({
    parentDir: projectDir,
    template: template as Parameters<typeof createProject>[0]["template"],
    runtime: "node",
    integrations: [],
    environmentValues: {},
    conflictPolicy: "overwrite",
    installDependencies: false,
    initializeGit: false,
    includePackageMetadata: true,
  });
}

/** Run the same lint `veryfront lint` runs, and report every diagnostic. */
async function lintScaffold(projectDir: string): Promise<string[]> {
  const result = await runCommand("deno", {
    args: ["lint", "--json"],
    cwd: projectDir,
    capture: true,
  });

  const stdout = result.stdout ?? "";
  let report: LintReport;
  try {
    report = JSON.parse(stdout) as LintReport;
  } catch {
    throw new Error(
      `deno lint produced no JSON report (exit ${result.code}): ${result.stderr ?? stdout}`,
    );
  }

  return (report.diagnostics ?? []).map((diagnostic) => describeDiagnostic(diagnostic, projectDir));
}

/**
 * Repo config, so `veryfront/*` resolves to the framework's own declarations.
 *
 * `fromFileUrl`, not `URL.pathname`: on Windows the latter yields
 * `/C:/repo/deno.json`, which `deno` cannot open.
 */
const REPO_CONFIG = fromFileUrl(new URL("../deno.json", import.meta.url));
const SCAFFOLD_LOCK = fromFileUrl(new URL("./scaffold-quality.deno.lock", import.meta.url));

/**
 * Framework definitions outside the client app.
 *
 * Discover files instead of maintaining a directory allowlist, so agents,
 * evals, integrations, prompts, resources, schedules, skills, tasks, tools,
 * triggers, webhooks, workflows, and future definition roots stay covered.
 */
async function serverSourceFiles(projectDir: string): Promise<string[]> {
  const files: string[] = [];
  for await (
    const entry of walk(projectDir, {
      includeDirs: false,
      exts: [".ts", ".tsx"],
    })
  ) {
    const relativePath = entry.path.slice(projectDir.length + 1).replaceAll("\\", "/");
    if (relativePath.startsWith("app/")) continue;
    files.push(entry.path);
  }
  return files.sort();
}

/** Type-check source files against the framework declarations. */
async function typeCheckFiles(
  projectDir: string,
  files: string[],
  extraArgs: string[] = [],
): Promise<string> {
  if (files.length === 0) return "";

  const result = await runCommand("deno", {
    args: ["check", ...extraArgs, "--config", REPO_CONFIG, ...files],
    cwd: projectDir,
    capture: true,
  });

  return result.code === 0 ? "" : (result.stderr ?? result.stdout ?? "type check failed");
}

/** Type-check a scaffold's server code against the framework declarations. */
async function typeCheckScaffold(projectDir: string): Promise<string> {
  return await typeCheckFiles(projectDir, await serverSourceFiles(projectDir));
}

/** Client and route code shipped by the agentic workflow starter. */
async function agenticWorkflowAppFiles(projectDir: string): Promise<string[]> {
  const files: string[] = [];
  for await (
    const entry of walk(join(projectDir, "app"), {
      includeDirs: false,
      exts: [".ts", ".tsx"],
    })
  ) {
    files.push(entry.path);
  }
  files.push(join(projectDir, "globals.d.ts"));
  return files.sort();
}

describe("scaffolded starter templates", () => {
  for (const template of STARTER_TEMPLATE_NAMES) {
    it(`type-checks against the framework: ${template}`, async () => {
      const projectDir = await makeTempDir({ prefix: `veryfront-types-${template}-` });
      try {
        await scaffold(template, projectDir);
        assertEquals(
          await typeCheckScaffold(projectDir),
          "",
          `a fresh ${template} project must type-check against the framework it installs`,
        );
      } finally {
        await remove(projectDir, { recursive: true }).catch(() => {});
      }
    });

    it(`lints clean: ${template}`, async () => {
      const projectDir = await makeTempDir({ prefix: `veryfront-scaffold-${template}-` });
      try {
        await scaffold(template, projectDir);
        const problems = await lintScaffold(projectDir);
        assertEquals(
          problems,
          [],
          `\`veryfront lint\` must report nothing on a fresh ${template} project:\n  ${
            problems.join("\n  ")
          }`,
        );
      } finally {
        await remove(projectDir, { recursive: true }).catch(() => {});
      }
    });
  }

  it("type-checks the agentic workflow app against workflow hook contracts", async () => {
    const projectDir = await makeTempDir({ prefix: "veryfront-types-agentic-workflow-app-" });
    try {
      await scaffold("agentic-workflow", projectDir);
      assertEquals(
        await typeCheckFiles(projectDir, await agenticWorkflowAppFiles(projectDir)),
        "",
        "the agentic workflow app must use the public workflow hook response types",
      );
    } finally {
      await remove(projectDir, { recursive: true }).catch(() => {});
    }
  });
});

/**
 * Write each integration scaffold the way `veryfront init --integrations`
 * does (the shared `_base` files plus the integration's own), one directory
 * per integration. A third-party import the connector declares in
 * `npmDependencies` becomes an `npm:` specifier so Deno resolves its types.
 */
async function scaffoldIntegrations(rootDir: string): Promise<string[]> {
  const baseFiles = await loadIntegrationBaseFilesFromDirectory();
  const files: string[] = [];
  for (const name of ALL_AVAILABLE_INTEGRATIONS) {
    const integration = await loadIntegration(name);
    if (!integration?.files.length) continue;
    const dependencies = Object.entries(integration.config.npmDependencies ?? {});
    for (const file of mergeFiles(baseFiles, integration.files)) {
      const path = join(rootDir, name, file.path);
      await Deno.mkdir(dirname(path), { recursive: true });
      let content = file.content;
      for (const [pkg, range] of dependencies) {
        content = content.replaceAll(
          new RegExp(`(from\\s+["'])${pkg.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(["'])`, "g"),
          `$1npm:${pkg}@${range}$2`,
        );
      }
      await Deno.writeTextFile(path, content);
      if (/\.tsx?$/.test(file.path) && !file.path.startsWith("app/")) files.push(path);
    }
  }
  return files.sort();
}

describe("scaffolded integrations", () => {
  it("type-checks every integration scaffold against the framework", async () => {
    const rootDir = await makeTempDir({ prefix: "veryfront-types-integrations-" });
    try {
      const files = await scaffoldIntegrations(rootDir);
      assertEquals(files.some((file) => file.endsWith("/neon/lib/neon-client.ts")), true);
      assertEquals(
        // Keep scaffold dependencies separate from the framework lock and
        // node_modules. Extend this graph deliberately with
        // VERYFRONT_UPDATE_SCAFFOLD_LOCK=1 deno task test:file templates/scaffold-quality.test.ts.
        // New entries must clear a seven-day age floor; CI only reads the frozen graph.
        await typeCheckFiles(rootDir, files, [
          `--lock=${SCAFFOLD_LOCK}`,
          ...(Deno.env.get("VERYFRONT_UPDATE_SCAFFOLD_LOCK") === "1"
            ? ["--frozen=false", "--minimum-dependency-age=P7D"]
            : ["--frozen"]),
          "--node-modules-dir=none",
        ]),
        "",
        "every `veryfront init --integrations <name>` scaffold must type-check",
      );
    } finally {
      await remove(rootDir, { recursive: true }).catch(() => {});
    }
  });
});

async function scaffoldIntegrationClient(
  name: "drive" | "docs-google" | "jira",
  run: (root: string) => Promise<void>,
) {
  const root = await makeTempDir({ prefix: "integration-client-types-" });
  try {
    const integration = await loadIntegration(name);
    if (!integration) throw new Error(`Missing integration: ${name}`);
    const base = await loadIntegrationBaseFilesFromDirectory();
    for (const file of mergeFiles(base, integration.files)) {
      const target = join(root, file.path);
      await Deno.mkdir(dirname(target), { recursive: true });
      await Deno.writeTextFile(target, file.content);
    }
    await run(root);
  } finally {
    await remove(root, { recursive: true });
  }
}

/** Run transport stubs in an isolated process with network access denied. */
async function runIntegrationClientProbe(root: string, source: string): Promise<void> {
  const path = join(root, "client-probe.ts");
  await Deno.writeTextFile(
    path,
    `
    import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
    import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
    ${source}
  `,
  );
  const result = await runCommand("deno", {
    args: [
      "run",
      "--no-check",
      "--config",
      REPO_CONFIG,
      "--frozen",
      "--node-modules-dir=none",
      "--allow-read",
      "--allow-env",
      "--deny-net",
      path,
    ],
    capture: true,
  });
  assertEquals(result.code, 0, result.stderr ?? result.stdout);
}

describe("integration client response types", () => {
  for (
    const [name, filename] of [["drive", "drive-oauth"], ["docs-google", "docs-google-oauth"], [
      "jira",
      "oauth",
    ]] as const
  ) {
    it(`${name} preserves token fields, refresh fallback and HTTP errors`, async () => {
      await scaffoldIntegrationClient(name, async (root) => {
        await runIntegrationClientProbe(
          root,
          `
interface Token {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  tokenType: string;
  scope?: string;
}

interface OAuthModule {
  exchangeCodeForTokens(provider: object, code: string, redirectUri: string): Promise<Token>;
  refreshAccessToken(provider: object, refreshToken: string): Promise<Token>;
}

const provider = {
  name: "test",
  authorizationUrl: "https://example.test/authorize",
  tokenUrl: "https://example.test/token",
  clientId: "client",
  clientSecret: "secret",
  scopes: ["read"],
  callbackPath: "/callback",
};

        const oauth: OAuthModule = await import(${
            JSON.stringify(toFileUrl(join(root, `lib/${filename}.ts`)).href)
          });
        await withMockFetch(() =>
          Promise.resolve(Response.json({
            access_token: "access",
            refresh_token: "refresh",
            token_type: "Bearer",
            scope: "read",
          })), async () => {
          assertEquals(
            await oauth.exchangeCodeForTokens(provider, "code", "https://example.test/callback"),
            {
              accessToken: "access",
              refreshToken: "refresh",
              expiresAt: undefined,
              tokenType: "Bearer",
              scope: "read",
            },
          );
        });
        await withMockFetch(
          () => Promise.resolve(Response.json({ access_token: "next" })),
          async () => {
            assertEquals(await oauth.refreshAccessToken(provider, "saved"), {
              accessToken: "next",
              refreshToken: "saved",
              expiresAt: undefined,
              tokenType: "Bearer",
              scope: undefined,
            });
          },
        );
        await withMockFetch(
          () => Promise.resolve(new Response("rejected", { status: 400 })),
          async () => {
            await assertRejects(
              () => oauth.refreshAccessToken(provider, "saved"),
              Error,
              "400 - rejected",
            );
          },
        );
        `,
        );
      });
    });
  }

  it("Jira preserves nested description text and empty input", async () => {
    await scaffoldIntegrationClient("jira", async (root) => {
      const jira: { extractDescriptionText(value: unknown): string } = await import(
        toFileUrl(join(root, "lib/jira-client.ts")).href
      );
      assertEquals(jira.extractDescriptionText("plain"), "plain");
      assertEquals(jira.extractDescriptionText(null), "");
      assertEquals(
        jira.extractDescriptionText({
          content: [{
            type: "paragraph",
            content: [{ type: "text", text: "hello" }, { type: "text", text: "world" }],
          }],
        }),
        "hello world",
      );
    });
  });
});
