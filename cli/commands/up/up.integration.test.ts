import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd";
import { fromFileUrl, join, relative } from "#veryfront/compat/path/index.ts";
import {
  exists,
  makeTempDir,
  mkdir,
  readDir,
  readTextFile,
  remove,
  writeTextFile,
} from "#veryfront/compat/fs.ts";
import { upCommand } from "./index.ts";
import { createDeployProject } from "../../shared/deployment/deploy-project.ts";
import type {
  DeployDeployment,
  DeployEnvironment,
  DeployReleaseFile,
} from "../../shared/deployment/control-plane.ts";
import {
  commitProject,
  CONTROL_PLANE,
  InMemoryDeployControlPlane,
  PROJECT_ID,
  PROJECT_SLUG,
  withDeployEnv,
} from "../../test-utils/deploy-test-support.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { computeSourceDigest, writePushReceipt } from "../../shared/deployment-provenance.ts";
import { writeProjectLink } from "../../shared/project-link.ts";
import { computeContentDigest, writeSyncTarget } from "../../sync/state.ts";
import { resetInteractiveMode, setNonInteractive } from "../../shared/interactive.ts";
import { setJsonMode } from "../../shared/json-output.ts";
import { stripAnsi } from "../../ui/ansi.ts";

function getSlug(dirName: string): string {
  return dirName.replace(/[^a-z0-9-]/gi, "-").toLowerCase();
}

const REPOSITORY_ROOT = fromFileUrl(new URL("../../../", import.meta.url));

async function listDirNames(
  dir: string,
  options: { skipHidden?: boolean; skipNodeModules?: boolean } = {},
): Promise<string[]> {
  const { skipHidden = false, skipNodeModules = false } = options;
  const entries: string[] = [];

  for await (const entry of readDir(dir)) {
    if (skipHidden && entry.name.startsWith(".")) continue;
    if (skipNodeModules && entry.name === "node_modules") continue;
    entries.push(entry.name);
  }

  return entries;
}

describe("Up Command Integration", () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = await makeTempDir({ prefix: "vf-up-test-" });
  });

  afterEach(async () => {
    try {
      await remove(testDir, { recursive: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe("Directory analysis", () => {
    it("should detect empty directory", async () => {
      const entries = await listDirNames(testDir, { skipHidden: true });
      assertEquals(entries.length, 0);
    });

    it("should detect directory with code (package.json)", async () => {
      await writeTextFile(join(testDir, "package.json"), "{}");

      const entries = await listDirNames(testDir);
      const hasCode = entries.some((name) =>
        name === "package.json" || name === "deno.json" || name.endsWith(".ts")
      );

      assertEquals(hasCode, true);
    });

    it("should detect directory with code (deno.json)", async () => {
      await writeTextFile(join(testDir, "deno.json"), "{}");

      const entries = await listDirNames(testDir);
      const hasCode = entries.includes("deno.json");

      assertEquals(hasCode, true);
    });

    it("should detect directory with TypeScript files", async () => {
      await writeTextFile(join(testDir, "index.ts"), "export const x = 1;");

      const entries = await listDirNames(testDir);
      const hasCode = entries.some((name) => name.endsWith(".ts"));

      assertEquals(hasCode, true);
    });

    it("should detect existing project (veryfront.json)", async () => {
      const config = { projectSlug: "my-app" };
      const configPath = join(testDir, "veryfront.json");

      await writeTextFile(configPath, JSON.stringify(config));

      assertEquals(await exists(configPath), true);

      const content = await readTextFile(configPath);
      const parsed = JSON.parse(content);

      assertEquals(parsed.projectSlug, "my-app");
    });

    it("should skip hidden files when checking for code", async () => {
      await writeTextFile(join(testDir, ".gitignore"), "node_modules");

      const entries = await listDirNames(testDir, { skipHidden: true });
      assertEquals(entries.length, 0);
    });

    it("should skip node_modules when checking for code", async () => {
      await mkdir(join(testDir, "node_modules"));
      await writeTextFile(join(testDir, "node_modules", "test.js"), "");

      const entries = await listDirNames(testDir, { skipHidden: true, skipNodeModules: true });
      assertEquals(entries.length, 0);
    });
  });

  describe("Project slug generation", () => {
    it("should sanitize directory name for slug", () => {
      assertEquals(getSlug("My Project 123"), "my-project-123");
    });

    it("should handle special characters", () => {
      assertEquals(getSlug("project@v2.0!test"), "project-v2-0-test");
    });

    it("should handle already valid slug", () => {
      assertEquals(getSlug("my-project"), "my-project");
    });
  });

  describe("Config file handling", () => {
    it("should save config file correctly", async () => {
      const config = { projectSlug: "test-project" };
      const configPath = join(testDir, "veryfront.json");

      await writeTextFile(configPath, JSON.stringify(config, null, 2) + "\n");

      const content = await readTextFile(configPath);
      const parsed = JSON.parse(content);

      assertEquals(parsed.projectSlug, "test-project");
    });

    it("should read config file correctly", async () => {
      const config = { projectSlug: "existing-project" };
      const configPath = join(testDir, "veryfront.json");

      await writeTextFile(configPath, JSON.stringify(config));

      const content = await readTextFile(configPath);
      const parsed = JSON.parse(content);

      assertEquals(parsed.projectSlug, "existing-project");
    });
  });
});

const PREVIEW_DOMAIN = "https://preview.example.test";
const APP_PAGE = "export default function Page() { return <main>Hello</main>; }\n";
// The dependency history reader binds its answer to a project UUID, so the
// resolver scenario cannot use the shared non-UUID fixture id.
const RESOLVER_PROJECT_ID = "00000000-0000-4000-8000-000000000123";
const DECLARED_PACKAGE_JSON = `${
  JSON.stringify({ name: PROJECT_SLUG, dependencies: { react: "^19.2.4" } }, null, 2)
}\n`;
// What the platform's resolver left behind: react pinned, and clsx, which the
// project imports but never declared, added.
const RESOLVER_PACKAGE_JSON = `${
  JSON.stringify(
    { name: PROJECT_SLUG, dependencies: { clsx: "2.1.1", react: "19.3.0" } },
    null,
    2,
  )
}\n`;

/**
 * The in-memory control plane with a preview environment that carries its own
 * domain, and whose release mirrors whatever the bootstrap push uploaded.
 *
 * Like the API, it refuses every deployment to Preview.
 */
class PreviewControlPlane extends InMemoryDeployControlPlane {
  constructor(
    private readonly pushedFiles: Map<string, string>,
    private readonly projectId: string = PROJECT_ID,
  ) {
    super();
  }

  override async getProject(reference: string) {
    return { ...await super.getProject(reference), id: this.projectId };
  }

  override async getEnvironment(
    reference: string,
    name: string,
  ): Promise<DeployEnvironment | null> {
    const environment = await super.getEnvironment(reference, name);
    return environment
      ? { ...environment, projectId: this.projectId, domains: [PREVIEW_DOMAIN] }
      : environment;
  }

  override createDeployment(): Promise<DeployDeployment> {
    return Promise.reject(
      Object.assign(
        new Error(
          "Deployments to Preview environments are not allowed. Check the request body and query parameters against the API documentation.",
        ),
        { status: 400 },
      ),
    );
  }

  override async *listReleaseFiles(
    _reference: string,
    _releaseId: string,
  ): AsyncIterable<DeployReleaseFile> {
    for (const [path, content] of this.pushedFiles) yield { path, content };
  }
}

interface UpRun {
  output: string[];
  controlPlane: PreviewControlPlane;
  projectCreates: number;
  uploadedPaths: string[];
  /** The message up rejected with, or null when the command completed. */
  failure: string | null;
  /** The local package.json as the command left it. */
  packageJson: string;
}

interface UpRunOptions {
  dryRun?: boolean;
  jsonMode?: boolean;
  relativeProjectDir?: boolean;
  /**
   * Seed a linked project plus a push receipt that no longer describes what up
   * publishes: one for another branch, or one from an older commit than the
   * checkout.
   */
  receipt?: { branch?: string; commitSha?: string };
  /**
   * The project was pushed before, and since then the platform's resolver
   * pinned a declared dependency and added an undeclared one to the remote
   * package.json.
   */
  resolverAddedDependency?: boolean;
  adoptNewDeps?: boolean;
}

/**
 * Runs upCommand against the real Deploy Execution module: project creation,
 * the bootstrap push, and the readiness probe go over a fetch stub, releases
 * and deployments go through the in-memory control plane.
 */
async function runUp(options: UpRunOptions = {}): Promise<UpRun> {
  const {
    dryRun = false,
    jsonMode = false,
    receipt,
    relativeProjectDir = false,
    resolverAddedDependency = false,
    adoptNewDeps = false,
  } = options;
  const projectId = resolverAddedDependency ? RESOLVER_PROJECT_ID : PROJECT_ID;
  const localPackageJson = resolverAddedDependency
    ? DECLARED_PACKAGE_JSON
    : `{"name":"${PROJECT_SLUG}"}\n`;
  const projectDir = await makeTempDir({ prefix: "vf-up-e2e-" });
  const pushedFiles = new Map<string, string>();
  const controlPlane = new PreviewControlPlane(pushedFiles, projectId);
  const uploadedPaths: string[] = [];
  const output: string[] = [];
  const originalLog = console.log;
  let projectCreates = 0;
  let failure: string | null = null;
  const originalWarn = console.warn;

  try {
    await writeTextFile(join(projectDir, ".gitignore"), ".veryfront/\n");
    await writeTextFile(join(projectDir, "package.json"), localPackageJson);
    await mkdir(join(projectDir, "app"));
    await writeTextFile(join(projectDir, "app", "page.tsx"), APP_PAGE);
    const commitSha = await commitProject(projectDir);

    if (receipt) {
      await writeProjectLink(projectDir, {
        controlPlane: CONTROL_PLANE,
        projectId,
        projectSlug: PROJECT_SLUG,
      });
      await writePushReceipt(projectDir, {
        controlPlane: CONTROL_PLANE,
        projectId,
        projectSlug: PROJECT_SLUG,
        branch: receipt.branch ?? "main",
        commitSha: receipt.commitSha ?? commitSha,
        // Well-formed but not this tree's pushed digest: the branch or commit
        // comparison decides first, which is what these receipts are here to prove.
        sourceDigest: await computeSourceDigest([{ path: "app/page.tsx", content: APP_PAGE }]),
        clean: true,
        localPaths: ["app/page.tsx", "package.json"],
      });
    }

    if (resolverAddedDependency) {
      // The earlier push recorded what it uploaded. The remote manifest has
      // moved on from that baseline; the page has not.
      await writeSyncTarget(projectDir, {
        controlPlane: CONTROL_PLANE,
        projectId,
        projectSlug: PROJECT_SLUG,
        branch: "main",
        files: {
          "app/page.tsx": {
            digest: await computeContentDigest(APP_PAGE),
            versionId: "00000000-0000-4000-8000-000000000010",
          },
          "package.json": {
            digest: await computeContentDigest(DECLARED_PACKAGE_JSON),
            versionId: "00000000-0000-4000-8000-000000000011",
          },
        },
      });
      pushedFiles.set("app/page.tsx", APP_PAGE);
      pushedFiles.set("package.json", RESOLVER_PACKAGE_JSON);
    }

    console.log = (...args: unknown[]) => output.push(args.map(String).join(" "));
    // The refusal and the adoption notice are warnings.
    console.warn = (...args: unknown[]) => output.push(args.map(String).join(" "));
    setNonInteractive(true);
    setJsonMode(jsonMode);

    const run = () =>
      // withMockFetch also stubs the platform API client's outbound transport,
      // which the dependency history read goes through.
      withMockFetch(async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);

        if (url.origin === PREVIEW_DOMAIN) return new Response("ready");
        if (url.pathname.endsWith("/me")) {
          return Response.json({ id: "user-1", email: "dev@example.com" });
        }
        if (request.method === "POST" && url.pathname === "/api/projects") {
          projectCreates++;
          return Response.json({ id: projectId, slug: PROJECT_SLUG });
        }
        if (
          request.method === "GET" &&
          (url.pathname === `/api/projects/${projectId}` ||
            url.pathname === `/api/projects/${PROJECT_SLUG}`)
        ) {
          return Response.json({ id: projectId, slug: PROJECT_SLUG });
        }
        if (
          resolverAddedDependency && request.method === "GET" &&
          url.pathname.endsWith("/dependencies/history")
        ) {
          const expires_at = Date.now() + 60_000;
          return Response.json({
            version: 1,
            project_id: projectId,
            branch: null,
            entries: [
              { dependencies: { react: "^19.2.4" }, expires_at },
              { dependencies: { clsx: "2.1.1", react: "19.3.0" }, expires_at },
            ],
          });
        }
        if (request.method === "GET" && url.pathname.endsWith("/files")) {
          return Response.json({
            data: [...pushedFiles].map(([path, content]) => ({ path, content })),
            page_info: {},
          });
        }
        if (request.method === "PUT" && url.pathname.includes("/files/")) {
          const path = decodeURIComponent(url.pathname.split("/files/")[1] ?? "");
          const body = await request.clone().json() as { content: string };
          pushedFiles.set(path, body.content);
          uploadedPaths.push(path);
          return Response.json({});
        }
        if (url.pathname.endsWith("/branches")) {
          return request.method === "POST"
            ? Response.json({ id: "branch-1", name: "main", projectId: PROJECT_ID })
            : Response.json({ data: [], page_info: {} });
        }
        // Fail closed: a 404 here would be read as a transient status and
        // retried until the readiness deadline, turning an unexpected call
        // into a timeout instead of naming it.
        throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
      }, () =>
        upCommand(
          {
            projectDir: relativeProjectDir ? relative(REPOSITORY_ROOT, projectDir) : projectDir,
            dryRun,
            adoptNewDeps,
          },
          undefined,
          {
            deployProject: createDeployProject({
              polling: {
                assetManifestPollIntervalMs: 1,
                assetManifestTimeoutMs: 100,
                environmentPollIntervalMs: 1,
                environmentTimeoutMs: 1_000,
              },
              controlPlaneFactory: () => controlPlane,
            }),
          },
        ));

    try {
      await withDeployEnv(run);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }

    const packageJson = await readTextFile(join(projectDir, "package.json"));
    return { output, controlPlane, projectCreates, uploadedPaths, failure, packageJson };
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    setJsonMode(false);
    resetInteractiveMode();
    await remove(projectDir, { recursive: true });
  }
}

describe("up end to end", () => {
  it("accepts a relative project directory", async () => {
    const run = await runUp({ relativeProjectDir: true });

    assertEquals(run.failure, null);
    assertEquals(run.controlPlane.createdReleases, []);
    assertEquals(run.controlPlane.createdDeployments, []);
  });

  it("creates the project, pushes source, and prints the verified preview URL", async () => {
    const run = await runUp();

    assertEquals(run.failure, null);
    assertEquals(run.projectCreates, 1);
    assertEquals(run.uploadedPaths.includes("app/page.tsx"), true);
    // Preview renders the latest push to main and the API refuses deployments
    // to it, so up creates neither a release nor a deployment.
    assertEquals(run.controlPlane.createdReleases, []);
    assertEquals(run.controlPlane.createdDeployments, []);

    const lines = run.output.map(stripAnsi);
    assertEquals(lines.includes(`  ✓ Pushed ${PROJECT_SLUG} to Preview`), true);
    // The URL printed is the environment domain the control plane returned and
    // the deploy probed, not a hostname rebuilt from the local slug.
    assertEquals(lines.includes(`  Preview: ${PREVIEW_DOMAIN}`), true);
    assertEquals(lines.some((line) => line.includes("preview.veryfront.com")), false);
  });

  it("reports the same verified URL as the single JSON result", async () => {
    const run = await runUp({ jsonMode: true });

    assertEquals(run.failure, null);
    assertEquals(run.output.length, 1);
    assertEquals(JSON.parse(run.output[0]!), {
      type: "result",
      success: true,
      data: {
        projectSlug: PROJECT_SLUG,
        dryRun: false,
        studioUrl: `https://veryfront.com/projects/${PROJECT_SLUG}?branch=main`,
        previewUrl: PREVIEW_DOMAIN,
        urlVerification: "responded",
        warnings: [],
        nextCommand: "veryfront deploy",
      },
    });
  });

  it("plans a dry run without mutating the control plane", async () => {
    const run = await runUp({ dryRun: true, jsonMode: true });

    assertEquals(run.failure, null);
    assertEquals(run.projectCreates, 0);
    assertEquals(run.uploadedPaths, []);
    assertEquals(run.controlPlane.createdReleases, []);
    assertEquals(run.controlPlane.createdDeployments, []);
    assertEquals(run.controlPlane.projectLookups, []);

    assertEquals(run.output.length, 1);
    assertEquals(JSON.parse(run.output[0]!), {
      type: "result",
      success: true,
      data: {
        projectSlug: PROJECT_SLUG,
        dryRun: true,
        plannedActions: ["create-project", "push-source", "deploy-preview"],
      },
    });
  });

  it("fails a dry run whose push receipt describes another branch", async () => {
    const run = await runUp({ dryRun: true, receipt: { branch: "feature-x" } });

    // up targets main, the receipt is for feature-x: the deploy it plans could
    // not run, so the plan is refused instead of printed. Before up delegated
    // to Deploy Execution its dry run returned before anything read the
    // receipt, and reported a push it would not have made.
    assertEquals(
      run.failure,
      'Preview publish failed: The latest push is for branch "feature-x", but deploy targets ' +
        '"main". Run veryfront push --branch main to push this directory to main, then deploy ' +
        "again.",
    );
    assertEquals(run.projectCreates, 0);
    assertEquals(run.uploadedPaths, []);
    assertEquals(run.controlPlane.createdReleases, []);
    assertEquals(run.controlPlane.createdDeployments, []);
    assertEquals(run.output.some((line) => line.includes("Pushed")), false);
  });

  it("pushes committed work the last push never saw", async () => {
    // The receipt names an older commit of this project. up promises to push
    // main, so the new commit is uploaded instead of refused with "Run
    // veryfront push again".
    const run = await runUp({ receipt: { commitSha: "1".repeat(40) } });

    assertEquals(run.failure, null);
    assertEquals(run.projectCreates, 0);
    assertEquals(run.uploadedPaths.includes("app/page.tsx"), true);
    assertEquals(
      run.output.map(stripAnsi).includes(`  ✓ Pushed ${PROJECT_SLUG} to Preview`),
      true,
    );
  });

  it("refuses a dependency the resolver added unless --adopt-new-deps is passed", async () => {
    // The second up on a project that imports a package it does not declare:
    // the first Preview render made the resolver add it to the remote
    // package.json. up cannot ask, so by default it must not write a
    // server-chosen package into the checkout.
    const refused = await runUp({
      receipt: { commitSha: "1".repeat(40) },
      resolverAddedDependency: true,
    });

    assertStringIncludes(refused.failure ?? "", "Push rejected");
    assertEquals(refused.packageJson, DECLARED_PACKAGE_JSON);
    assertStringIncludes(
      refused.output.map(stripAnsi).join("\n"),
      "veryfront up also takes --adopt-new-deps",
    );

    const adopted = await runUp({
      receipt: { commitSha: "1".repeat(40) },
      resolverAddedDependency: true,
      adoptNewDeps: true,
    });

    assertEquals(adopted.failure, null);
    assertEquals(adopted.packageJson, RESOLVER_PACKAGE_JSON);
    assertEquals(
      adopted.output.map(stripAnsi).includes(`  ✓ Pushed ${PROJECT_SLUG} to Preview`),
      true,
    );
  });

  it("plans the push for committed work the last push never saw", async () => {
    const run = await runUp({
      dryRun: true,
      jsonMode: true,
      receipt: { commitSha: "1".repeat(40) },
    });

    assertEquals(run.failure, null);
    assertEquals(run.uploadedPaths, []);
    const result = JSON.parse(run.output[0]!) as { data: { plannedActions: string[] } };
    assertEquals(result.data.plannedActions.includes("push-source"), true);
  });
});
