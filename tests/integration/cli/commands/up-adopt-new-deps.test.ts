/**
 * `veryfront up --adopt-new-deps` (veryfront-issue-inbox#1456): the first
 * Preview render lets the platform's resolver rewrite the remote package.json.
 * When it added a package the project imports but never declared, the next
 * `up` meets a manifest it did not write. `up` refreshes with a quiet push
 * that cannot ask, so it refuses by default and adopts only on the flag.
 *
 * Runs the real Deploy Execution and the real push against a fetch stub.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { join } from "veryfront/platform/path";
import { upCommand } from "../../../../cli/commands/up/index.ts";
import { createDeployProject } from "../../../../cli/shared/deployment/deploy-project.ts";
import type {
  DeployDeployment,
  DeployEnvironment,
  DeployReleaseFile,
} from "../../../../cli/shared/deployment/control-plane.ts";
import {
  computeSourceDigest,
  writePushReceipt,
} from "../../../../cli/shared/deployment-provenance.ts";
import { writeProjectLink } from "../../../../cli/shared/project-link.ts";
import { resetInteractiveMode, setNonInteractive } from "../../../../cli/shared/interactive.ts";
import { computeContentDigest, writeSyncTarget } from "../../../../cli/sync/state.ts";
import { stripAnsi } from "../../../../cli/ui/ansi.ts";
import {
  commitProject,
  CONTROL_PLANE,
  InMemoryDeployControlPlane,
  PROJECT_SLUG,
  withDeployEnv,
} from "../../../../cli/test-utils/deploy-test-support.ts";

// The dependency history reader binds its answer to a project UUID.
const PROJECT_ID = "00000000-0000-4000-8000-000000000123";
const PREVIEW_DOMAIN = "https://preview.example.test";
const APP_PAGE = "export default function Page() { return <main>Hello</main>; }\n";
const DECLARED_PACKAGE_JSON = `${
  JSON.stringify({ name: PROJECT_SLUG, dependencies: { react: "^19.2.4" } }, null, 2)
}\n`;
// What the resolver left on the platform: react pinned, and clsx added.
const RESOLVER_PACKAGE_JSON = `${
  JSON.stringify(
    { name: PROJECT_SLUG, dependencies: { clsx: "2.1.1", react: "19.3.0" } },
    null,
    2,
  )
}\n`;

/** A Preview environment of the resolver project that mirrors the pushed files. */
class PreviewControlPlane extends InMemoryDeployControlPlane {
  constructor(private readonly remoteFiles: Map<string, string>) {
    super();
  }

  override async getProject(reference: string) {
    return { ...await super.getProject(reference), id: PROJECT_ID };
  }

  override async getEnvironment(
    reference: string,
    name: string,
  ): Promise<DeployEnvironment | null> {
    const environment = await super.getEnvironment(reference, name);
    return environment
      ? { ...environment, projectId: PROJECT_ID, domains: [PREVIEW_DOMAIN] }
      : environment;
  }

  override createDeployment(): Promise<DeployDeployment> {
    return Promise.reject(new Error("up must not deploy to Preview"));
  }

  override async *listReleaseFiles(): AsyncIterable<DeployReleaseFile> {
    for (const [path, content] of this.remoteFiles) yield { path, content };
  }
}

/** What the platform answers to the reads a second `up` makes. */
function readResponse(url: URL, remoteFiles: Map<string, string>): Response | null {
  if (url.origin === PREVIEW_DOMAIN) return new Response("ready");
  if (url.pathname.endsWith("/me")) {
    return Response.json({ id: "user-1", email: "dev@example.com" });
  }
  if (url.pathname.endsWith("/dependencies/history")) {
    const expiresAt = Date.now() + 60_000;
    return Response.json({
      version: 1,
      project_id: PROJECT_ID,
      branch: null,
      entries: [
        { dependencies: { react: "^19.2.4" }, expires_at: expiresAt },
        { dependencies: { clsx: "2.1.1", react: "19.3.0" }, expires_at: expiresAt },
      ],
    });
  }
  if (
    url.pathname.endsWith(`/projects/${PROJECT_ID}`) ||
    url.pathname.endsWith(`/projects/${PROJECT_SLUG}`)
  ) {
    return Response.json({ id: PROJECT_ID, slug: PROJECT_SLUG });
  }
  if (url.pathname.endsWith("/files")) {
    return Response.json({
      data: [...remoteFiles].map(([path, content]) => ({ path, content })),
      page_info: {},
    });
  }
  if (url.pathname.endsWith("/branches")) return Response.json({ data: [], page_info: {} });
  return null;
}

/** Record an upload, or acknowledge the branch the push ensures. */
async function writeResponse(
  request: Request,
  url: URL,
  remoteFiles: Map<string, string>,
  uploadedPaths: string[],
): Promise<Response | null> {
  if (request.method === "PUT" && url.pathname.includes("/files/")) {
    const path = decodeURIComponent(url.pathname.split("/files/")[1] ?? "");
    const body = await request.clone().json() as { content: string };
    remoteFiles.set(path, body.content);
    uploadedPaths.push(path);
    return Response.json({});
  }
  if (request.method === "POST" && url.pathname.endsWith("/branches")) {
    return Response.json({ id: "branch-1", name: "main", projectId: PROJECT_ID });
  }
  return null;
}

interface SecondUp {
  failure: string | null;
  output: string;
  packageJson: string;
  uploadedPaths: string[];
}

/**
 * The second `up` of a project whose first push uploaded the declared
 * manifest, and whose remote manifest the resolver has rewritten since.
 */
function runSecondUp(options: { adoptNewDeps: boolean }): Promise<SecondUp> {
  return withTempDir(async (projectDir) => {
    const remoteFiles = new Map<string, string>([
      ["app/page.tsx", APP_PAGE],
      ["package.json", RESOLVER_PACKAGE_JSON],
    ]);
    const uploadedPaths: string[] = [];
    const output: string[] = [];
    const originalLog = console.log;
    const originalWarn = console.warn;
    let failure: string | null = null;

    await Deno.writeTextFile(join(projectDir, ".gitignore"), ".veryfront/\n");
    await Deno.writeTextFile(join(projectDir, "package.json"), DECLARED_PACKAGE_JSON);
    await Deno.mkdir(join(projectDir, "app"));
    await Deno.writeTextFile(join(projectDir, "app", "page.tsx"), APP_PAGE);
    await commitProject(projectDir);

    await writeProjectLink(projectDir, {
      controlPlane: CONTROL_PLANE,
      projectId: PROJECT_ID,
      projectSlug: PROJECT_SLUG,
    });
    // A receipt from an older commit: up refreshes it instead of refusing.
    await writePushReceipt(projectDir, {
      controlPlane: CONTROL_PLANE,
      projectId: PROJECT_ID,
      projectSlug: PROJECT_SLUG,
      branch: "main",
      commitSha: "1".repeat(40),
      sourceDigest: await computeSourceDigest([{ path: "app/page.tsx", content: APP_PAGE }]),
      clean: true,
      localPaths: ["app/page.tsx", "package.json"],
    });
    // The baseline the first push recorded. The remote manifest has moved on.
    await writeSyncTarget(projectDir, {
      controlPlane: CONTROL_PLANE,
      projectId: PROJECT_ID,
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

    const controlPlane = new PreviewControlPlane(remoteFiles);
    const fetchStub = async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      const response = request.method === "GET"
        ? readResponse(url, remoteFiles)
        : await writeResponse(request, url, remoteFiles, uploadedPaths);
      // Fail closed, so an unexpected call is named instead of retried.
      if (!response) throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
      return response;
    };

    // The refusal and the adoption notice are warnings.
    console.log = (...args: unknown[]) => output.push(args.map(String).join(" "));
    console.warn = (...args: unknown[]) => output.push(args.map(String).join(" "));
    setNonInteractive(true);
    try {
      await withDeployEnv(() =>
        withMockFetch(
          fetchStub,
          () =>
            upCommand({ projectDir, adoptNewDeps: options.adoptNewDeps }, undefined, {
              deployProject: createDeployProject({
                polling: {
                  assetManifestPollIntervalMs: 1,
                  assetManifestTimeoutMs: 100,
                  environmentPollIntervalMs: 1,
                  environmentTimeoutMs: 1_000,
                },
                controlPlaneFactory: () => controlPlane,
              }),
            }),
        )
      );
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      console.log = originalLog;
      console.warn = originalWarn;
      resetInteractiveMode();
    }

    return {
      failure,
      output: output.map(stripAnsi).join("\n"),
      packageJson: await Deno.readTextFile(join(projectDir, "package.json")),
      uploadedPaths,
    };
  });
}

describe("up with a dependency the resolver added", () => {
  it("refuses by default and leaves the local package.json alone", async () => {
    const run = await runSecondUp({ adoptNewDeps: false });

    assertStringIncludes(run.failure ?? "", "Push rejected");
    assertEquals(run.packageJson, DECLARED_PACKAGE_JSON);
    assertEquals(run.uploadedPaths, []);
    assertStringIncludes(run.output, "veryfront up also takes --adopt-new-deps");
  });

  it("adopts it and publishes once --adopt-new-deps is passed", async () => {
    const run = await runSecondUp({ adoptNewDeps: true });

    assertEquals(run.failure, null);
    assertEquals(run.packageJson, RESOLVER_PACKAGE_JSON);
    assertStringIncludes(run.output, `Pushed ${PROJECT_SLUG} to Preview`);
  });
});
