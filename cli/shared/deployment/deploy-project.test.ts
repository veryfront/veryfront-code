import "#veryfront/schemas/_test-setup.ts";

import {
  assertEquals,
  assertExists,
  assertInstanceOf,
  assertMatch,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import {
  DEPLOYMENT_ERROR,
  ENVIRONMENT_NOT_FOUND,
  PREVIEW_DEPLOYMENT_NOT_ALLOWED,
  RELEASE_MISSING_VERSION,
  SOURCE_DIGEST_MISMATCH,
  VeryfrontError,
} from "veryfront/internal/errors";
import { observeFetchRequestInit, withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { fromFileUrl, relative } from "veryfront/internal/platform/path";
import { createApiClient } from "../config.ts";
import { readProjectLink, writeProjectLink } from "../project-link.ts";
import { unlinkedProjectMessage } from "../project-resolution.ts";
import {
  clearPushReceipt,
  computeSourceDigest,
  resolveGitSource,
  writePushReceipt,
} from "../deployment-provenance.ts";
import { capturePushSourceSnapshot } from "../../commands/push/command.ts";
import { loadIgnoreChecker } from "../../sync/ignore.ts";
import {
  createHttpDeployControlPlane,
  type DeployControlPlane,
  type DeployReleaseAssetManifestBody,
  type DeployReleaseFile,
} from "./control-plane.ts";
import {
  assertProjectOwnership,
  createDeployProject,
  DEFAULT_RELEASE_ASSET_MANIFEST_TIMEOUT_MS,
  type DeployEvent,
  type DeployProjectRequest,
  type DeployStepName,
  observeLocalSource,
  resolveBootstrapPush,
  resolvePushedSource,
  verifyDeployment,
  verifyReleaseSource,
  waitForEnvironmentReady,
  waitForReleaseAssetManifest,
} from "./deploy-project.ts";
import {
  APP_ROUTE_CONTENT,
  commitProject,
  CONTROL_PLANE,
  createPushedProject,
  createUnlinkedPushedProject,
  ENVIRONMENT_ID,
  InMemoryDeployControlPlane,
  PROJECT_ID,
  PROJECT_SLUG,
  projectConfigText,
  readyManifest,
  withDeployEnv,
  withFetchStub,
  withoutAmbientCommitSha,
} from "../../test-utils/deploy-test-support.ts";

async function expectDeployError(
  fn: () => Promise<unknown>,
): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error("Expected deployment to reject");
}

async function expectErrorMessage(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn();
    return;
  } catch (e) {
    return (e as Error).message;
  }
}

function helperControlPlane(overrides: Partial<DeployControlPlane>): DeployControlPlane {
  return {
    controlPlane: CONTROL_PLANE,
    getProject: () => Promise.resolve({ id: PROJECT_ID, slug: PROJECT_SLUG }),
    getEnvironment: () => Promise.resolve(null),
    createRelease: () => Promise.reject(new Error("unexpected createRelease call")),
    getRelease: () => Promise.reject(new Error("unexpected getRelease call")),
    listReleaseFiles: async function* () {},
    getReleaseAssetManifest: () => Promise.resolve(null),
    createDeployment: () => Promise.reject(new Error("unexpected createDeployment call")),
    getDeployment: () => Promise.reject(new Error("unexpected getDeployment call")),
    createEnvironmentAccessToken: () =>
      Promise.reject(new Error("unexpected createEnvironmentAccessToken call")),
    ...overrides,
  };
}
function createDeployment(
  controlPlane: InMemoryDeployControlPlane,
  observeSource?: typeof observeLocalSource,
) {
  return createDeployProject({
    polling: {
      assetManifestPollIntervalMs: 100,
      assetManifestTimeoutMs: 100,
      environmentPollIntervalMs: 1,
      environmentTimeoutMs: 1_000,
    },
    controlPlaneFactory: () => controlPlane,
    ...(observeSource ? { observeSource } : {}),
  });
}

async function executeApply(
  projectDir: string,
  controlPlane: InMemoryDeployControlPlane,
  observer?: { onEvent(event: DeployEvent): void | Promise<void> },
  request?: Partial<DeployProjectRequest>,
) {
  return await withFetchStub(
    () => new Response("ready"),
    () =>
      createDeployment(controlPlane).execute({
        projectDir,
        environment: "production",
        mode: "apply",
        source: { kind: "already-pushed" },
        ...request,
      }, observer),
  );
}

// JWT-shaped, as the API mints it; the probe refuses anything else.
const EXCHANGED_SESSION_TOKEN =
  "eyJhbGciOiJSUzI1NiJ9.eyJ1c2VySWQiOiJ1XzEiLCJ0b2tlblVzZSI6ImVudmlyb25tZW50X2FjY2VzcyJ9.sig";
const API_KEY_TOKEN = "vf_d157f0000000000000000000000000000000000";
const REPOSITORY_ROOT = fromFileUrl(new URL("../../../", import.meta.url));

describe("DeployProject", () => {
  it("prefers the request projectSlug over configured project references", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      try {
        const outcome = await executeApply(projectDir, controlPlane, undefined, {
          projectSlug: "other-project",
        });

        assertEquals(outcome.kind, "deployed", "request-scoped deploy should complete");
        assertEquals(
          controlPlane.projectLookups[0],
          "other-project",
          "project lookup should use the request projectSlug, not the configured reference",
        );
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("rejects a request projectSlug combined with ensure-pushed source", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      try {
        const error = await expectDeployError(() =>
          executeApply(projectDir, controlPlane, undefined, {
            projectSlug: "other-project",
            source: { kind: "ensure-pushed" },
          })
        );

        assertMatch(
          (error as Error).message,
          /already-pushed/,
          "request-scoped deploys must require an already-pushed source",
        );
        assertEquals(controlPlane.createdReleases, [], "no release before the rejection");
        assertEquals(controlPlane.createdDeployments, [], "no deployment before the rejection");
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("refuses a config the hosted runtime can never evaluate", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      await Deno.writeTextFile(
        `${projectDir}/veryfront.config.ts`,
        `import { defineConfig } from "veryfront";\n` +
          `import extOther from "some-third-party-extension";\n\n` +
          `export default defineConfig({\n  extensions: [extOther()],\n});\n`,
      );
      const controlPlane = new InMemoryDeployControlPlane();
      try {
        const error = await expectDeployError(() => executeApply(projectDir, controlPlane));

        const message = (error as Error).message;
        assertStringIncludes(message, "veryfront.config.ts");
        assertStringIncludes(message, "some-third-party-extension");
        assertEquals(controlPlane.createdReleases, [], "no release for an undeployable config");
        assertEquals(
          controlPlane.createdDeployments,
          [],
          "no deployment for an undeployable config",
        );
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("refuses a literal config the hosted result policy always rejects", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      // Every construct here is one the hosted evaluator parses happily. It
      // refuses the record afterwards, on every request, so a deploy that let
      // this through would report success over an environment answering 500.
      await Deno.writeTextFile(
        `${projectDir}/veryfront.config.ts`,
        `export default { cache: { dir: ".tenant-cache" } };\n`,
      );
      const controlPlane = new InMemoryDeployControlPlane();
      try {
        const error = await expectDeployError(() => executeApply(projectDir, controlPlane));

        assertStringIncludes((error as Error).message, "cache.dir");
        assertEquals(controlPlane.createdReleases, [], "no release for an undeployable config");
        assertEquals(
          controlPlane.createdDeployments,
          [],
          "no deployment for an undeployable config",
        );
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("deploys a config that only uses the hosted configuration helpers", async () => {
    await withDeployEnv(async () => {
      const { projectDir, files } = await createPushedProject([{
        path: "veryfront.config.ts",
        content: `import { defineConfig } from "veryfront";\n\n` +
          `export default defineConfig({ title: "Demo" });\n`,
      }]);
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.releaseFiles = files;
      try {
        const outcome = await executeApply(projectDir, controlPlane);

        assertEquals(outcome.kind, "deployed", "a hosted-compatible config still deploys");
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("deploys a request-scoped project without inferring or persisting a local link", async () => {
    await withDeployEnv(async () => {
      const { projectDir, files } = await createUnlinkedPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.releaseFiles = files;
      try {
        const outcome = await executeApply(projectDir, controlPlane, undefined, {
          projectSlug: PROJECT_SLUG,
        });

        assertEquals(outcome.kind, "deployed", "explicit request slug should bypass inference");
        const linkExists = await Deno.stat(`${projectDir}/.veryfront/project.json`)
          .then(() => true, () => false);
        assertEquals(
          linkExists,
          false,
          "request-scoped deploys must not persist a project link",
        );
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  describe("in a folder with no linked project", () => {
    /** A folder whose only project reference is its own name, with no push receipt. */
    async function withUnlinkedFolder(run: (projectDir: string) => Promise<void>) {
      await withDeployEnv(() =>
        withTempDir(async (projectDir) => {
          await Deno.mkdir(`${projectDir}/app`, { recursive: true });
          await Deno.writeTextFile(
            `${projectDir}/veryfront.json`,
            JSON.stringify({ apiUrl: CONTROL_PLANE }) + "\n",
          );
          await Deno.writeTextFile(`${projectDir}/app/page.tsx`, APP_ROUTE_CONTENT);
          await run(projectDir);
        })
      );
    }

    it("refuses the folder name when no one settled it", async () => {
      await withUnlinkedFolder(async (projectDir) => {
        const controlPlane = new InMemoryDeployControlPlane();
        const error = await expectDeployError(() => executeApply(projectDir, controlPlane));

        assertInstanceOf(error, VeryfrontError);
        assertEquals(error.slug, "invalid-argument");
        assertEquals(error.detail, unlinkedProjectMessage("deploy"));
        assertEquals((error.context as { declined?: boolean }).declined, false);
        assertEquals(controlPlane.projectLookups, []);
        assertEquals(controlPlane.createdReleases, []);
      });
    });

    it("reports a declined folder name as declined", async () => {
      await withUnlinkedFolder(async (projectDir) => {
        const controlPlane = new InMemoryDeployControlPlane();
        controlPlane.getProjectError = Object.assign(new Error("API request failed: 404"), {
          status: 404,
        });
        const error = await expectDeployError(() =>
          executeApply(projectDir, controlPlane, undefined, {
            inferredProject: () => Promise.resolve(false),
          })
        );

        assertInstanceOf(error, VeryfrontError);
        assertEquals(error.slug, "invalid-argument");
        assertEquals((error.context as { declined?: boolean }).declined, true);
        assertEquals(controlPlane.createdReleases, []);
      });
    });

    it("classifies a confirmed folder name another project holds as project-slug-taken", async () => {
      await withUnlinkedFolder(async (projectDir) => {
        const controlPlane = new InMemoryDeployControlPlane();
        controlPlane.getProjectError = Object.assign(new Error("API request failed: 404"), {
          status: 404,
        });
        const reservations: string[] = [];
        const error = await expectDeployError(() =>
          withFetchStub((input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            if (request.method === "POST") {
              reservations.push(new URL(request.url).pathname);
              return Response.json({ error: "slug taken" }, { status: 409 });
            }
            return new Response("ready");
          }, () =>
            createDeployment(controlPlane).execute({
              projectDir,
              environment: "production",
              mode: "apply",
              source: { kind: "already-pushed" },
              inferredProject: () => Promise.resolve(true),
            }))
        );

        assertInstanceOf(error, VeryfrontError);
        assertEquals(error.slug, "project-slug-taken");
        assertStringIncludes(error.detail ?? "", "is already in use.");
        assertStringIncludes(error.detail ?? "", "then run veryfront deploy again.");
        assertEquals(reservations.length, 1);
        assertEquals(controlPlane.createdReleases, []);
      });
    });

    it("plans the project a caller settled on a dry run, and pushes with it", async () => {
      await withUnlinkedFolder(async (projectDir) => {
        const controlPlane = new InMemoryDeployControlPlane();
        const outcome = await createDeployProject({
          controlPlaneFactory: () => controlPlane,
        }).execute({
          projectDir,
          environment: "production",
          mode: "dry-run",
          source: { kind: "ensure-pushed" },
          inferredProject: "create",
        });

        assertEquals(outcome.kind, "dry-run");
        assertEquals(controlPlane.createdReleases, []);
        assertEquals(controlPlane.createdDeployments, []);
        const linkExists = await Deno.stat(`${projectDir}/.veryfront/project.json`)
          .then(() => true, () => false);
        assertEquals(linkExists, false);
      });
    });
  });

  it("returns a dry-run plan without release or deployment mutation", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      try {
        const deployment = createDeployProject({
          controlPlaneFactory: () => controlPlane,
        });

        const outcome = await deployment.execute({
          projectDir,
          environment: "production",
          mode: "dry-run",
          source: { kind: "already-pushed" },
        });

        assertEquals(outcome.kind, "dry-run");
        assertEquals(controlPlane.createdReleases, []);
        assertEquals(controlPlane.createdDeployments, []);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("validates locally owned already-pushed source during dry runs", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      try {
        await Deno.writeTextFile(
          `${projectDir}/app/page.tsx`,
          "export default function Page() { return <main>Changed</main>; }\n",
        );
        const deployment = createDeployment(controlPlane);

        await assertRejects(
          () =>
            deployment.execute({
              projectDir,
              environment: "production",
              mode: "dry-run",
              source: { kind: "already-pushed", verifyLocalSource: true },
            }),
          Error,
          "uncommitted changes",
        );
        assertEquals(controlPlane.createdReleases, []);
        assertEquals(controlPlane.createdDeployments, []);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("observes source once for a normal apply without refresh", async () => {
    await withDeployEnv(async () => {
      const { projectDir, files } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.releaseFiles = files;
      let observations = 0;
      const deployment = createDeployment(controlPlane, async (dir, dependencies) => {
        observations++;
        return await observeLocalSource(dir, dependencies);
      });
      try {
        const outcome = await withFetchStub(
          () => new Response("ready"),
          () =>
            deployment.execute({
              projectDir,
              environment: "production",
              mode: "apply",
              source: { kind: "ensure-pushed" },
            }),
        );

        assertEquals(outcome.kind, "deployed");
        assertEquals(observations, 1);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("normalizes relative project directories at the execution boundary", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      try {
        const deployment = createDeployProject({
          controlPlaneFactory: () => controlPlane,
        });
        const relativeProjectDir = relative(REPOSITORY_ROOT, projectDir);

        const outcome = await deployment.execute({
          projectDir: relativeProjectDir,
          environment: "production",
          mode: "dry-run",
          source: { kind: "already-pushed" },
        });

        assertEquals(outcome.kind, "dry-run");
        assertEquals(controlPlane.createdReleases, []);
        assertEquals(controlPlane.createdDeployments, []);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("emits verified deployment steps in canonical order", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      const events: DeployEvent[] = [];
      const readinessRequests: string[] = [];
      try {
        const outcome = await withFetchStub((input, init) => {
          const request = input instanceof Request ? input : new Request(input, init);
          readinessRequests.push(request.url);
          return new Response("ready");
        }, () =>
          createDeployment(controlPlane).execute({
            projectDir,
            environment: "production",
            mode: "apply",
            source: { kind: "already-pushed" },
          }, {
            onEvent(event) {
              events.push(event);
            },
          }));

        const completedSteps = events
          .filter((event): event is Extract<DeployEvent, { kind: "step" }> =>
            event.kind === "step" && event.phase === "completed"
          )
          .map((event) => event.step);
        const expectedSteps: DeployStepName[] = [
          "resolve-config",
          "resolve-target",
          "verify-source",
          "create-release",
          "verify-release-source",
          "wait-release-assets",
          "create-deployment",
          "verify-deployment",
          "wait-environment-url",
        ];

        assertEquals(outcome.kind, "deployed");
        assertEquals(completedSteps, expectedSteps);
        assertEquals(readinessRequests, ["https://my-project.production.veryfront.com/"]);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  describe("managed Preview environment", () => {
    // Preview renders the latest push to main and the API refuses deployments
    // to it.
    it("refuses a Preview deployment before pushing, releasing, or deploying", async () => {
      await withDeployEnv(async () => {
        const { projectDir } = await createPushedProject();
        const controlPlane = new InMemoryDeployControlPlane();
        const events: DeployEvent[] = [];
        try {
          const error = await expectDeployError(() =>
            executeApply(projectDir, controlPlane, {
              onEvent(event) {
                events.push(event);
              },
            }, { environment: "Preview", source: { kind: "ensure-pushed" } })
          );

          assertEquals(error instanceof VeryfrontError, true);
          assertEquals((error as VeryfrontError).slug, PREVIEW_DEPLOYMENT_NOT_ALLOWED.slug);
          assertStringIncludes((error as VeryfrontError).detail ?? "", "veryfront push");
          assertEquals(events, []);
          assertEquals(controlPlane.projectLookups, []);
          assertEquals(controlPlane.createdReleases, []);
          assertEquals(controlPlane.createdDeployments, []);
        } finally {
          await Deno.remove(projectDir, { recursive: true });
        }
      });
    });

    it("classifies the API refusal of an environment it manages as Preview", async () => {
      await withDeployEnv(async () => {
        const { projectDir } = await createPushedProject();
        const controlPlane = new InMemoryDeployControlPlane();
        const apiRefusal = Object.assign(
          new Error(
            "Deployments to Preview environments are not allowed. Check the request body and query parameters against the API documentation.",
          ),
          { status: 400 },
        );
        controlPlane.createDeployment = () => Promise.reject(apiRefusal);
        try {
          const error = await expectDeployError(() =>
            executeApply(projectDir, controlPlane, undefined, { environment: "staging" })
          );

          assertEquals(error instanceof VeryfrontError, true);
          assertEquals((error as VeryfrontError).slug, PREVIEW_DEPLOYMENT_NOT_ALLOWED.slug);
          assertEquals((error as VeryfrontError).cause, apiRefusal);
          assertStringIncludes((error as VeryfrontError).detail ?? "", '"staging"');
        } finally {
          await Deno.remove(projectDir, { recursive: true });
        }
      });
    });

    it("publishes live source to Preview without a release or deployment", async () => {
      await withDeployEnv(async () => {
        const { projectDir, commitSha } = await createPushedProject();
        const controlPlane = new InMemoryDeployControlPlane();
        controlPlane.environmentDomains = ["https://my-project.preview.veryfront.com"];
        controlPlane.createDeployment = () =>
          Promise.reject(new Error("Deployments to Preview environments are not allowed"));
        const events: DeployEvent[] = [];
        const readinessRequests: string[] = [];
        try {
          const outcome = await withFetchStub((input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            readinessRequests.push(request.url);
            return new Response("ready");
          }, () =>
            createDeployment(controlPlane).execute({
              projectDir,
              environment: "preview",
              publish: "live-source",
              mode: "apply",
              source: { kind: "already-pushed" },
            }, {
              onEvent(event) {
                events.push(event);
              },
            }));

          const completedSteps = events
            .filter((event): event is Extract<DeployEvent, { kind: "step" }> =>
              event.kind === "step" && event.phase === "completed"
            )
            .map((event) => event.step);
          assertEquals(completedSteps, [
            "resolve-config",
            "resolve-target",
            "verify-source",
            "wait-environment-url",
          ]);
          assertEquals(controlPlane.createdReleases, []);
          assertEquals(controlPlane.createdDeployments, []);
          assertEquals(readinessRequests, ["https://my-project.preview.veryfront.com/"]);
          assertEquals(outcome.kind, "live-source");
          if (outcome.kind !== "live-source") throw new Error("unreachable");
          assertEquals(outcome.result.projectSlug, PROJECT_SLUG);
          assertEquals(outcome.result.environment, "preview");
          assertEquals(outcome.result.environmentId, ENVIRONMENT_ID);
          assertEquals(outcome.result.url, "https://my-project.preview.veryfront.com");
          assertEquals(outcome.result.urlVerification, "responded");
          assertEquals(outcome.result.commitSha, commitSha);
          assertEquals(outcome.result.branch, "main");
        } finally {
          await Deno.remove(projectDir, { recursive: true });
        }
      });
    });

    it("gives live-source gate warnings up retry guidance, never deploy guidance", async () => {
      await withDeployEnv(async () => {
        const { projectDir } = await createPushedProject();
        const controlPlane = new InMemoryDeployControlPlane();
        controlPlane.environmentProtected = true;
        controlPlane.environmentDomains = ["https://my-project.preview.veryfront.com"];
        const events: DeployEvent[] = [];
        try {
          const outcome = await withFetchStub(
            () =>
              new Response(null, {
                status: 302,
                headers: { location: "https://veryfront.com/sign-in" },
              }),
            () =>
              createDeployment(controlPlane).execute({
                projectDir,
                environment: "preview",
                publish: "live-source",
                mode: "apply",
                source: { kind: "already-pushed" },
              }, {
                onEvent(event) {
                  events.push(event);
                },
              }),
          );

          assertEquals(outcome.kind, "live-source");
          const warning = events.find((event) =>
            event.kind === "warning" && event.code === "environment-url-unverified"
          );
          const message = warning?.kind === "warning" ? warning.message : "";
          assertStringIncludes(message, "Source pushed, but");
          assertStringIncludes(message, "run veryfront up again");
          assertEquals(message.includes("deploy again"), false, message);
        } finally {
          await Deno.remove(projectDir, { recursive: true });
        }
      });
    });

    it("plans a live-source dry run without release or deploy actions", async () => {
      await withDeployEnv(async () => {
        const { projectDir } = await createPushedProject();
        const controlPlane = new InMemoryDeployControlPlane();
        try {
          const outcome = await createDeployment(controlPlane).execute({
            projectDir,
            environment: "preview",
            publish: "live-source",
            mode: "dry-run",
            source: { kind: "already-pushed" },
          });

          assertEquals(outcome.kind, "dry-run");
          if (outcome.kind !== "dry-run") throw new Error("unreachable");
          assertEquals(outcome.plan.plannedActions, []);
          assertEquals(controlPlane.createdReleases, []);
        } finally {
          await Deno.remove(projectDir, { recursive: true });
        }
      });
    });

    it("refuses live-source publishing of any branch other than main", async () => {
      await withDeployEnv(async () => {
        const { projectDir } = await createPushedProject();
        const controlPlane = new InMemoryDeployControlPlane();
        try {
          const error = await expectDeployError(() =>
            executeApply(projectDir, controlPlane, undefined, {
              environment: "preview",
              branch: "feature-x",
              publish: "live-source",
            })
          );

          assertEquals(error instanceof VeryfrontError, true);
          assertEquals((error as VeryfrontError).slug, DEPLOYMENT_ERROR.slug);
          assertStringIncludes((error as VeryfrontError).detail ?? "", '"feature-x"');
          assertEquals(controlPlane.projectLookups, []);
          assertEquals(controlPlane.createdReleases, []);
        } finally {
          await Deno.remove(projectDir, { recursive: true });
        }
      });
    });

    it("refuses live-source publishing to any environment other than Preview", async () => {
      await withDeployEnv(async () => {
        const { projectDir } = await createPushedProject();
        const controlPlane = new InMemoryDeployControlPlane();
        try {
          const error = await expectDeployError(() =>
            executeApply(projectDir, controlPlane, undefined, {
              environment: "production",
              publish: "live-source",
            })
          );

          assertEquals((error as VeryfrontError).slug, DEPLOYMENT_ERROR.slug);
          assertEquals(controlPlane.projectLookups, []);
        } finally {
          await Deno.remove(projectDir, { recursive: true });
        }
      });
    });
  });

  it("preserves VeryfrontError instances from project resolution", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      const original = DEPLOYMENT_ERROR.create({
        detail: "Project lookup failed with structured context",
        context: { requestId: "req-1" },
      });
      controlPlane.getProjectError = original;
      try {
        const error = await expectDeployError(() =>
          createDeployment(controlPlane).execute({
            projectDir,
            environment: "production",
            mode: "dry-run",
            source: { kind: "already-pushed" },
          })
        );

        assertStrictEquals(error, original);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("classifies a project link this account cannot see as project-link-stale", async () => {
    // Switching accounts can leave a local link that returns 404; deploy and
    // push must classify that condition consistently.
    await withDeployEnv(async () => {
      const { projectDir } = await createUnlinkedPushedProject();
      await writeProjectLink(projectDir, {
        controlPlane: CONTROL_PLANE,
        projectId: "11111111-2222-4333-8444-555555555555",
        projectSlug: "other-account-project",
      });
      const controlPlane = new InMemoryDeployControlPlane();
      const notFound = new Error("API request failed: 404 Not Found") as Error & {
        status: number;
      };
      notFound.status = 404;
      controlPlane.getProjectError = notFound;
      try {
        const error = await expectDeployError(() =>
          createDeployment(controlPlane).execute({
            projectDir,
            environment: "production",
            mode: "dry-run",
            source: { kind: "already-pushed" },
          })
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
        // Match the project identifiers and detail rendered by push.
        // This is the adapter boundary, not the terminal -- `up` wraps this
        // detail as `Preview publish failed: <sentence>` on its way out
        // (describeUpFailure, cli/commands/up/command.ts), keeping the slug
        // and suggestion. So the identifiers match everywhere; the rendered
        // strings are equal up to that prefix, not byte for byte.
        assertEquals(
          error.detail,
          'Project "other-account-project" (11111111-2222-4333-8444-555555555555) was not found. ' +
            "The reference came from .veryfront/project.json; the project may have been deleted, " +
            "or it may belong to an account other than the one you are logged in as.",
        );
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("classifies a veryfront.json slug written with the local link as project-link-stale", async () => {
    // up and push write veryfront.json's projectSlug together with the link.
    // The lookup still uses the link's id, so its 404 is the stale link's.
    await withDeployEnv(async () => {
      const { projectDir } = await createUnlinkedPushedProject();
      await writeProjectLink(projectDir, {
        controlPlane: CONTROL_PLANE,
        projectId: "11111111-2222-4333-8444-555555555555",
        projectSlug: "other-account-project",
      });
      await Deno.writeTextFile(
        `${projectDir}/veryfront.json`,
        JSON.stringify({ apiUrl: CONTROL_PLANE, projectSlug: "other-account-project" }),
      );
      const controlPlane = new InMemoryDeployControlPlane();
      const notFound = new Error("API request failed: 404 Not Found") as Error & {
        status: number;
      };
      notFound.status = 404;
      controlPlane.getProjectError = notFound;
      try {
        const error = await expectDeployError(() =>
          createDeployment(controlPlane).execute({
            projectDir,
            environment: "production",
            mode: "dry-run",
            source: { kind: "already-pushed" },
          })
        );

        assertInstanceOf(error, VeryfrontError);
        assertEquals(error.slug, "project-link-stale");
        assertEquals((error.context as { source?: string } | undefined)?.source, "json-config");
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("refuses the first push to a project the directory was relinked to", async () => {
    // With no receipt the first push writes the branch outright. A link that
    // veryfront link marked requiresPush names a project with source of its
    // own, so that push must go through veryfront push instead.
    await withDeployEnv(async () => {
      const { projectDir } = await createUnlinkedPushedProject();
      await clearPushReceipt(projectDir);
      await writeProjectLink(projectDir, {
        controlPlane: CONTROL_PLANE,
        projectId: PROJECT_ID,
        projectSlug: PROJECT_SLUG,
        requiresPush: true,
      });
      const controlPlane = new InMemoryDeployControlPlane();
      try {
        const error = await expectDeployError(() =>
          createDeployment(controlPlane).execute({
            projectDir,
            environment: "production",
            mode: "apply",
            source: { kind: "ensure-pushed" },
          })
        );

        assertInstanceOf(error, VeryfrontError);
        assertEquals(error.slug, DEPLOYMENT_ERROR.slug);
        assertStringIncludes(error.detail ?? "", "veryfront push");
        assertEquals(error.context, { projectId: PROJECT_ID, projectSlug: PROJECT_SLUG });
        // Resolving the project rewrote the link and kept the mark.
        assertEquals((await readProjectLink(projectDir))?.requiresPush, true);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("does not blame the local link for a --project reference that 404s", async () => {
    // `--project <typo>` 404s against a directory whose link is correct.
    // project-link-stale's suggestion is to delete that link and let the next
    // run create and link a project, which would fork a duplicate, so the
    // argument source keeps the generic message instead.
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      const notFound = new Error("API request failed: 404 Not Found") as Error & {
        status: number;
      };
      notFound.status = 404;
      controlPlane.getProjectError = notFound;
      try {
        const error = await expectDeployError(() =>
          createDeployment(controlPlane).execute({
            projectDir,
            environment: "production",
            mode: "dry-run",
            projectSlug: "typo-slug",
            source: { kind: "already-pushed" },
          })
        );

        assertEquals(
          error instanceof VeryfrontError,
          false,
          "a --project typo must not be classified as a stale local link",
        );
        assertStringIncludes(
          (error as Error).message,
          'Project "typo-slug" was not found.',
        );
        // Discriminating on its own: this is the generic message's own second
        // sentence. The classified detail says "The reference came from
        // --project; ..." instead, so removing the source gate fails here even
        // if the instanceof assertion above were ever dropped. Without it the
        // rest of this test passes against a fully classified error.
        assertStringIncludes(
          (error as Error).message,
          "Check the project reference, or remove it and run veryfront up to create a project",
        );
        assertEquals(
          (error as Error).message.includes(".veryfront/project.json"),
          false,
          "the generic message must not tell the user to delete a correct link",
        );
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("throws the environment-not-found registry error for missing environments", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.environment = null;
      try {
        const error = await expectDeployError(() =>
          createDeployment(controlPlane).execute({
            projectDir,
            environment: "staging",
            mode: "dry-run",
            source: { kind: "already-pushed" },
          })
        );

        assertEquals(error instanceof VeryfrontError, true);
        assertEquals((error as VeryfrontError).slug, ENVIRONMENT_NOT_FOUND.create().slug);
        assertEquals((error as VeryfrontError).status, 404);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("rejects a release that is created without a version", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.releaseVersion = null;
      try {
        const error = await expectDeployError(() => executeApply(projectDir, controlPlane));

        assertEquals(error instanceof VeryfrontError, true);
        assertEquals((error as VeryfrontError).slug, RELEASE_MISSING_VERSION.create().slug);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("rejects source digest mismatches before deployment mutation", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.releaseFiles = [
        { path: "app/page.tsx", content: "export default function Page() { return null; }\n" },
        { path: "veryfront.json", content: projectConfigText() },
      ];
      try {
        const error = await expectDeployError(() => executeApply(projectDir, controlPlane));

        assertEquals(error instanceof VeryfrontError, true);
        assertEquals((error as VeryfrontError).slug, SOURCE_DIGEST_MISMATCH.create().slug);
        assertEquals(controlPlane.createdDeployments, []);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("rejects environment ownership mismatches before release mutation", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.environment = {
        id: ENVIRONMENT_ID,
        name: "production",
        protected: false,
        projectId: "another-project",
        deployment: null,
        domains: ["https://my-project.production.veryfront.com"],
      };
      try {
        const error = await expectDeployError(() => executeApply(projectDir, controlPlane));

        assertEquals(error instanceof VeryfrontError, true);
        assertEquals((error as VeryfrontError).slug, DEPLOYMENT_ERROR.create().slug);
        assertEquals(controlPlane.createdReleases, []);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("rejects failed release asset manifests before deployment mutation", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.manifestResponses = [{
        state: "failed",
        manifest_version: 1,
        manifest: null,
      }];
      try {
        await assertRejects(
          () => executeApply(projectDir, controlPlane),
          Error,
          "Release asset build failed",
        );
        assertEquals(controlPlane.createdDeployments, []);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("rejects incomplete release asset manifests before deployment mutation", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.manifestResponses = [{
        state: "queued",
        manifest_version: 1,
        manifest: null,
      }];
      try {
        await assertRejects(
          () => executeApply(projectDir, controlPlane),
          Error,
          "Release assets were not ready",
        );
        assertEquals(controlPlane.createdDeployments, []);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("needs browser modules only for pages that run in the browser", async () => {
    const rscConfig = {
      path: "veryfront.config.ts",
      content: "export default { experimental: { rsc: true } };\n",
    };
    const serverPage = { "/": { modules: [], css: [] } };
    for (
      const { files, routes, missing } of [
        { files: [rscConfig], routes: serverPage, missing: null },
        { files: [rscConfig], routes: {}, missing: "Missing routes: /" },
        { files: [], routes: serverPage, missing: "Missing routes: /" },
      ]
    ) {
      await withDeployEnv(async () => {
        const project = await createPushedProject(files);
        const controlPlane = new InMemoryDeployControlPlane();
        controlPlane.releaseFiles = project.files;
        const manifest = readyManifest(routes);
        controlPlane.manifestResponses = [{
          ...manifest,
          manifest: { ...manifest.manifest!, modules: {} },
        }];
        try {
          const deploy = () => executeApply(project.projectDir, controlPlane);
          if (missing) await assertRejects(deploy, Error, missing);
          else await deploy();
          assertEquals(controlPlane.createdDeployments.length, missing ? 0 : 1);
        } finally {
          await Deno.remove(project.projectDir, { recursive: true });
        }
      });
    }
  });

  it("rejects ready manifests that do not cover the page route", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.manifestResponses = [readyManifest({})];
      try {
        await assertRejects(
          () => executeApply(projectDir, controlPlane),
          Error,
          "Missing routes: /",
        );
        assertEquals(controlPlane.createdDeployments, []);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("propagates non-not-found route directory inspection errors before deployment mutation", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      try {
        await Deno.writeTextFile(
          `${projectDir}/veryfront.config.ts`,
          'export default { directories: { app: "app\\0" } };\n',
        );

        await assertRejects(
          () => executeApply(projectDir, controlPlane),
          TypeError,
          "unexpected NUL byte",
        );
        assertEquals(controlPlane.createdReleases, []);
        assertEquals(controlPlane.createdDeployments, []);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("emits routing convergence warnings after deployment verification", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      const events: DeployEvent[] = [];
      controlPlane.deploymentRoutingConvergence = { status: "pending" };
      try {
        const outcome = await executeApply(projectDir, controlPlane, {
          onEvent(event) {
            events.push(event);
          },
        });

        assertEquals(outcome.kind, "deployed");
        const warning = events.find((event) => event.kind === "warning");
        assertEquals(warning, {
          kind: "warning",
          code: "routing-convergence-unconfirmed",
          message:
            "Deployment deployment-1 committed, but data-plane routing convergence was not confirmed; bounded cache expiry remains the recovery path",
        });
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  /**
   * The readiness probe cannot get past a protected environment's access gate
   * without a session credential, so a gate challenge is all it ever sees. The
   * app behind the gate can be answering 503 to every signed-in visitor and
   * this step still completes, which is correct, because the deployment is
   * already committed and verified, and wrong to report as a verified URL.
   * Deploy has to say which of the two it established.
   */
  it("warns that the environment URL was never observed serving behind its gate", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.environmentProtected = true;
      const events: DeployEvent[] = [];
      try {
        const outcome = await withFetchStub(
          // What a signed-out caller gets: the gate, never the dead app.
          () =>
            new Response(null, {
              status: 302,
              headers: { location: "https://veryfront.com/sign-in" },
            }),
          () =>
            createDeployment(controlPlane).execute({
              projectDir,
              environment: "production",
              mode: "apply",
              source: { kind: "already-pushed" },
            }, {
              onEvent(event) {
                events.push(event);
              },
            }),
        );

        assertEquals(outcome.kind, "deployed");
        const warning = events.find((event) =>
          event.kind === "warning" && event.code === "environment-url-unverified"
        );
        assertEquals(
          warning?.kind === "warning" ? warning.code : "no warning emitted",
          "environment-url-unverified",
        );
        assertStringIncludes(
          warning?.kind === "warning" ? warning.message : "",
          "https://my-project.production.veryfront.com/",
        );
        // The remedy has to be one the caller can act on. This deploy resolved
        // VERYFRONT_API_TOKEN from the shell, which outranks the token store,
        // so "run veryfront login" alone would leave the next deploy gated the
        // same way.
        assertStringIncludes(
          warning?.kind === "warning" ? warning.message : "",
          "VERYFRONT_API_TOKEN is set in this shell",
        );
        assertEquals(
          outcome.kind === "deployed" ? outcome.result.urlVerification : undefined,
          "gated",
        );
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("verifies a protected environment with an environment access token exchanged for the API key", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.environmentProtected = true;
      controlPlane.environmentAccessToken = EXCHANGED_SESSION_TOKEN;
      const events: DeployEvent[] = [];
      const cookies: Array<string | null> = [];
      try {
        const outcome = await withFetchStub(
          (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            const cookie = request.headers.get("cookie");
            cookies.push(cookie);
            // The gate admits the minted token and the app answers behind it.
            if (cookie === `authToken=${EXCHANGED_SESSION_TOKEN}`) return new Response("ready");
            return new Response(null, {
              status: 302,
              headers: { location: "https://veryfront.com/sign-in" },
            });
          },
          () =>
            createDeployment(controlPlane).execute({
              projectDir,
              environment: "production",
              mode: "apply",
              source: { kind: "already-pushed" },
            }, {
              onEvent(event) {
                events.push(event);
              },
            }),
        );

        assertEquals(outcome.kind, "deployed");
        // The exchange names the target, so the API can bind the token to it.
        assertEquals(controlPlane.environmentAccessTokenRequests, [
          { projectId: PROJECT_ID, environmentName: "production" },
        ]);
        assertEquals(cookies, [`authToken=${EXCHANGED_SESSION_TOKEN}`]);
        assertEquals(
          events.some((event) =>
            event.kind === "warning" && event.code === "environment-url-unverified"
          ),
          false,
        );
        assertEquals(
          outcome.kind === "deployed" ? outcome.result.urlVerification : undefined,
          "served",
        );
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("degrades to the gated outcome when the environment access token exchange fails", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.environmentProtected = true;
      controlPlane.environmentAccessToken = null;
      const events: DeployEvent[] = [];
      const cookies: Array<string | null> = [];
      try {
        const outcome = await withFetchStub(
          (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            cookies.push(request.headers.get("cookie"));
            return new Response(null, {
              status: 302,
              headers: { location: "https://veryfront.com/sign-in" },
            });
          },
          () =>
            createDeployment(controlPlane).execute({
              projectDir,
              environment: "production",
              mode: "apply",
              source: { kind: "already-pushed" },
            }, {
              onEvent(event) {
                events.push(event);
              },
            }),
        );

        assertEquals(outcome.kind, "deployed");
        // The raw API key must never reach the gate, exchange or no exchange.
        assertEquals(cookies, [null]);
        const warning = events.find((event) =>
          event.kind === "warning" && event.code === "environment-url-unverified"
        );
        const message = warning?.kind === "warning" ? warning.message : "";
        assertStringIncludes(
          message,
          "the Cloud API does not offer the environment access token exchange (HTTP 501)",
        );
        // Server-provided detail never reaches the operator-facing warning.
        assertEquals(message.includes("internal-host"), false);
        assertEquals(message.includes("server detail"), false);
        assertEquals(
          outcome.kind === "deployed" ? outcome.result.urlVerification : undefined,
          "gated",
        );
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("names a refused exchange by its class, not by the server's words", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.environmentProtected = true;
      controlPlane.environmentAccessToken = null;
      controlPlane.environmentAccessTokenFailureStatus = 403;
      const events: DeployEvent[] = [];
      try {
        const outcome = await withFetchStub(
          () =>
            new Response(null, {
              status: 302,
              headers: { location: "https://veryfront.com/sign-in" },
            }),
          () =>
            createDeployment(controlPlane).execute({
              projectDir,
              environment: "production",
              mode: "apply",
              source: { kind: "already-pushed" },
            }, {
              onEvent(event) {
                events.push(event);
              },
            }),
        );

        assertEquals(outcome.kind, "deployed");
        const warning = events.find((event) =>
          event.kind === "warning" && event.code === "environment-url-unverified"
        );
        const message = warning?.kind === "warning" ? warning.message : "";
        assertStringIncludes(
          message,
          "the Cloud API refused to issue an environment access token for this API key (HTTP 403)",
        );
        assertEquals(message.includes("internal-host"), false);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("names a not_found exchange as refused, with the API key remedy", async () => {
    // The exchange answers 404 not_found for a key without access to the
    // project, a key for another project and an unknown project or environment.
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.environmentProtected = true;
      controlPlane.environmentAccessToken = null;
      controlPlane.environmentAccessTokenFailureStatus = 404;
      const events: DeployEvent[] = [];
      try {
        const outcome = await withFetchStub(
          () =>
            new Response(null, {
              status: 302,
              headers: { location: "https://veryfront.com/sign-in" },
            }),
          () =>
            createDeployment(controlPlane).execute({
              projectDir,
              environment: "production",
              mode: "apply",
              source: { kind: "already-pushed" },
            }, {
              onEvent(event) {
                events.push(event);
              },
            }),
        );

        assertEquals(outcome.kind, "deployed");
        const warning = events.find((event) =>
          event.kind === "warning" && event.code === "environment-url-unverified"
        );
        const message = warning?.kind === "warning" ? warning.message : "";
        assertStringIncludes(
          message,
          "the Cloud API refused to issue an environment access token for this API key (HTTP 404)",
        );
        assertStringIncludes(message, "Use an API key for this project whose owner can read it");
        assertEquals(message.includes("does not offer"), false);
        assertEquals(message.includes("internal-host"), false);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("records the environment URL as served when the probe sees the app answer", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      const events: DeployEvent[] = [];
      try {
        const outcome = await executeApply(projectDir, controlPlane, {
          onEvent(event) {
            events.push(event);
          },
        });

        assertEquals(outcome.kind, "deployed");
        assertEquals(
          events.some((event) =>
            event.kind === "warning" && event.code === "environment-url-unverified"
          ),
          false,
        );
        assertEquals(
          outcome.kind === "deployed" ? outcome.result.urlVerification : undefined,
          "served",
        );
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("awaits async observer events before starting the next deployment step", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      const order: string[] = [];
      try {
        await executeApply(projectDir, controlPlane, {
          async onEvent(event) {
            if (event.kind !== "step") return;
            if (event.step === "create-release" && event.phase === "completed") {
              await new Promise((resolve) => setTimeout(resolve, 10));
              order.push("create-release:completed:after-delay");
              return;
            }
            if (event.step === "verify-release-source" && event.phase === "started") {
              order.push("verify-release-source:started");
            }
          },
        });

        assertEquals(order, [
          "create-release:completed:after-delay",
          "verify-release-source:started",
        ]);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("rechecks ensured source immediately before accepting the push receipt", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      try {
        const error = await expectDeployError(() =>
          executeApply(projectDir, controlPlane, {
            async onEvent(event) {
              if (
                event.kind === "step" && event.step === "verify-source" &&
                event.phase === "started"
              ) {
                await Deno.writeTextFile(
                  `${projectDir}/app/page.tsx`,
                  "export default function Page() { return <main>Changed</main>; }\n",
                );
              }
            },
          }, {
            source: { kind: "ensure-pushed", refreshStaleSource: true },
          })
        );

        assertStringIncludes(
          (error as Error).message,
          "this project has uncommitted changes",
        );
        assertEquals(controlPlane.createdReleases, []);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("refreshes stale source with a quiet, non-forcing push", async () => {
    // The refresh push runs quiet so it never prompts, and it must not force:
    // a remote change it cannot explain stays the conflict the planner raises.
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      await Deno.writeTextFile(
        `${projectDir}/app/page.tsx`,
        "export default function Page() { return <main>Changed</main>; }\n",
      );
      const pushes: Array<Record<string, unknown>> = [];
      try {
        const error = await expectDeployError(() =>
          createDeployProject({
            controlPlaneFactory: () => new InMemoryDeployControlPlane(),
            pushSource: (options = {}) => {
              pushes.push({ ...options });
              return Promise.reject(new Error("sentinel push stop"));
            },
          }).execute({
            projectDir,
            environment: "production",
            mode: "apply",
            source: { kind: "ensure-pushed", refreshStaleSource: true },
          })
        );

        assertStringIncludes((error as Error).message, "sentinel push stop");
        assertEquals(pushes.length, 1);
        assertEquals(pushes[0]?.quiet, true);
        assertEquals(pushes[0]?.force, false);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("surfaces readiness failures for the discovered page route", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      const requestedUrls: string[] = [];
      try {
        const error = await expectDeployError(() =>
          withFetchStub((input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            requestedUrls.push(request.url);
            return new Response("missing", { status: 404 });
          }, () =>
            createDeployment(controlPlane).execute({
              projectDir,
              environment: "production",
              mode: "apply",
              source: { kind: "already-pushed" },
            }))
        );

        assertMatch(String((error as Error).message), /did not become ready/);
        assertEquals(
          requestedUrls.every((url) => url === "https://my-project.production.veryfront.com/"),
          true,
        );
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });
});

/** A committed single-file project whose CLI metadata directory is Git-ignored. */
function withGitProject(
  fn: (projectDir: string, commitSha: string) => Promise<void>,
): Promise<void> {
  return withTempDir((projectDir) =>
    withoutAmbientCommitSha(async () => {
      await Deno.writeTextFile(`${projectDir}/.gitignore`, ".veryfront/\n");
      await Deno.writeTextFile(`${projectDir}/app.ts`, "export const value = 1;\n");
      await fn(projectDir, await commitProject(projectDir));
    })
  );
}

describe("pushed source provenance", () => {
  it("accepts dirty metadata when the pushed source digest targets the current commit", async () => {
    await withGitProject(async (projectDir, commitSha) => {
      const sourceDigest = await computeSourceDigest([
        { path: "app.ts", content: "export const value = 1;\n" },
      ]);
      await writePushReceipt(projectDir, {
        controlPlane: "https://control.example.test/api",
        projectId: "550e8400-e29b-41d4-a716-446655440000",
        projectSlug: "my-project",
        branch: "main",
        commitSha,
        sourceDigest,
        clean: false,
        pushedAt: "2026-07-10T09:20:00.000Z",
      });
      await Deno.writeTextFile(`${projectDir}/app.ts`, "export const value = 2;\n");

      const result = await resolvePushedSource({
        projectDir,
        controlPlane: "https://control.example.test/api",
        projectId: "550e8400-e29b-41d4-a716-446655440000",
        projectSlug: "my-project",
        branch: "main",
      });

      assertEquals(result, { commitSha, sourceDigest });
    });
  });

  it("rejects a clean push receipt once the working tree has uncommitted edits", async () => {
    await withGitProject(async (projectDir, commitSha) => {
      await writePushReceipt(projectDir, {
        controlPlane: "https://control.example.test/api",
        projectId: "550e8400-e29b-41d4-a716-446655440000",
        projectSlug: "my-project",
        branch: "main",
        commitSha,
        sourceDigest: await computeSourceDigest([
          { path: "app.ts", content: "export const value = 1;\n" },
        ]),
        clean: true,
        pushedAt: "2026-07-10T09:20:00.000Z",
      });
      // The edit never reaches a commit, so HEAD still matches the receipt.
      await Deno.writeTextFile(`${projectDir}/app.ts`, "export const value = 2;\n");

      await assertRejects(
        () =>
          resolvePushedSource({
            projectDir,
            controlPlane: "https://control.example.test/api",
            projectId: "550e8400-e29b-41d4-a716-446655440000",
            projectSlug: "my-project",
            branch: "main",
          }),
        Error,
        "The latest push came from a clean checkout, but this project has uncommitted changes.",
      );

      assertEquals(
        await resolvePushedSource({
          projectDir,
          controlPlane: "https://control.example.test/api",
          projectId: "550e8400-e29b-41d4-a716-446655440000",
          projectSlug: "my-project",
          branch: "main",
          enforceWorkingTreeClean: false,
        }),
        {
          commitSha,
          sourceDigest: await computeSourceDigest([
            { path: "app.ts", content: "export const value = 1;\n" },
          ]),
        },
        "promote-only deploys validate the pushed target without treating local edits as source",
      );
    });
  });

  it("rejects a source change Git cannot see once the receipt digests the pushed files", async () => {
    await withTempDir((projectDir) =>
      withoutAmbientCommitSha(async () => {
        // `.gitignore` hides this file while a `.vfignore` negation re-includes
        // it, so push uploads it and `git status` never reports it. Cleanliness
        // alone therefore cannot tell a stale upload from a current one.
        await Deno.writeTextFile(`${projectDir}/.gitignore`, ".veryfront/\ngenerated.ts\n");
        await Deno.writeTextFile(`${projectDir}/.vfignore`, "!generated.ts\n");
        await Deno.writeTextFile(`${projectDir}/app.ts`, "export const value = 1;\n");
        await Deno.writeTextFile(`${projectDir}/generated.ts`, "export const generated = 1;\n");
        const commitSha = await commitProject(projectDir);
        const pushed = await observeLocalSource(projectDir);
        assertExists(pushed.sourceDigest);
        const receipt = await writePushReceipt(projectDir, {
          controlPlane: "https://control.example.test/api",
          projectId: "550e8400-e29b-41d4-a716-446655440000",
          projectSlug: "my-project",
          branch: "main",
          commitSha,
          sourceDigest: `sha256:${"0".repeat(64)}`,
          localSourceDigest: pushed.sourceDigest,
          clean: true,
          pushedAt: "2026-07-10T09:20:00.000Z",
        });

        await Deno.writeTextFile(`${projectDir}/generated.ts`, "export const generated = 2;\n");
        const edited = await observeLocalSource(projectDir);
        assertEquals(edited.gitSource.clean, true, "the edit stays invisible to Git");

        await assertRejects(
          () =>
            resolvePushedSource({
              projectDir,
              controlPlane: "https://control.example.test/api",
              projectId: "550e8400-e29b-41d4-a716-446655440000",
              projectSlug: "my-project",
              branch: "main",
            }),
          Error,
          "This directory no longer holds the source the latest push uploaded.",
        );
        assertEquals(
          resolveBootstrapPush(
            receipt,
            { kind: "ensure-pushed", refreshStaleSource: true },
            edited,
            {
              controlPlane: "https://control.example.test/api",
              branch: "main",
              projectId: "550e8400-e29b-41d4-a716-446655440000",
              projectSlug: "my-project",
            },
          ),
          "refresh",
        );
      })
    );
  });

  it("rejects an ignored source edit during the closing Git probe", async () => {
    await withTempDir((projectDir) =>
      withoutAmbientCommitSha(async () => {
        // Git ignores the file, but the `.vfignore` negation keeps it in the
        // pushed source set, so only the digest can observe the edit.
        await Deno.writeTextFile(`${projectDir}/.gitignore`, "generated.ts\n");
        await Deno.writeTextFile(`${projectDir}/.vfignore`, "!generated.ts\n");
        await Deno.writeTextFile(`${projectDir}/app.ts`, "export const value = 1;\n");
        await Deno.writeTextFile(`${projectDir}/generated.ts`, "export const generated = 1;\n");
        await commitProject(projectDir);
        let gitProbe = 0;

        const observed = await observeLocalSource(projectDir, {
          resolveGitSource: async (dir) => {
            const result = await resolveGitSource(dir);
            gitProbe += 1;
            if (gitProbe === 4) {
              await Deno.writeTextFile(
                `${projectDir}/generated.ts`,
                "export const generated = 2;\n",
              );
            }
            return result;
          },
        });

        assertEquals(gitProbe, 4);
        assertEquals(observed.gitSource.commitSha, null);
        assertEquals(observed.gitSource.clean, false);
        assertEquals(observed.gitSource.indeterminate, true);
      })
    );
  });

  it("recomputes exactly the digest push records on the receipt", async () => {
    await withTempDir((projectDir) =>
      withoutAmbientCommitSha(async () => {
        // The receipt's localSourceDigest is only usable while deploy rebuilds
        // the same file set push digested. Assert that parity directly: a
        // filter that lands on one side alone would make every receipt
        // unmatchable and turn each deploy into a refusal.
        await Deno.writeTextFile(`${projectDir}/.vfignore`, "notes.md\n");
        await Deno.writeTextFile(`${projectDir}/app.ts`, "export const value = 1;\n");
        await Deno.writeTextFile(`${projectDir}/notes.md`, "# notes\n");
        await Deno.mkdir(`${projectDir}/pages`);
        await Deno.writeTextFile(`${projectDir}/pages/index.tsx`, "export default () => null;\n");
        await commitProject(projectDir);

        const pushed = await capturePushSourceSnapshot(
          projectDir,
          await loadIgnoreChecker(projectDir),
        );
        const observed = await observeLocalSource(projectDir);

        assertEquals(
          observed.sourceDigest,
          pushed.sourceDigest,
          "deploy must rebuild the file set push digests, byte for byte",
        );
      })
    );
  });

  it("keeps deploying a project that does not Git-ignore the CLI state directory", async () => {
    await withTempDir((projectDir) =>
      withoutAmbientCommitSha(async () => {
        await Deno.writeTextFile(`${projectDir}/app.ts`, "export const value = 1;\n");
        const commitSha = await commitProject(projectDir);
        const sourceDigest = await computeSourceDigest([
          { path: "app.ts", content: "export const value = 1;\n" },
        ]);
        await writePushReceipt(projectDir, {
          controlPlane: "https://control.example.test/api",
          projectId: "550e8400-e29b-41d4-a716-446655440000",
          projectSlug: "my-project",
          branch: "main",
          commitSha,
          sourceDigest,
          clean: true,
          pushedAt: "2026-07-10T09:20:00.000Z",
        });
        // Deploy links the project before it verifies the source, so the link
        // lands in an un-ignored .veryfront/ right after a clean push. It is
        // CLI state that never reaches the upload, so the pushed source is
        // still exactly what the receipt promised.
        await Deno.writeTextFile(
          `${projectDir}/.veryfront/project.json`,
          JSON.stringify({ version: 1 }) + "\n",
        );

        assertEquals(
          await resolvePushedSource({
            projectDir,
            controlPlane: "https://control.example.test/api",
            projectId: "550e8400-e29b-41d4-a716-446655440000",
            projectSlug: "my-project",
            branch: "main",
          }),
          { commitSha, sourceDigest },
        );
        assertEquals(
          resolveBootstrapPush(
            {
              version: 2,
              controlPlane: "https://control.example.test/api",
              projectId: "550e8400-e29b-41d4-a716-446655440000",
              projectSlug: "my-project",
              branch: "main",
              commitSha,
              sourceDigest,
              clean: true,
              pushedAt: "2026-07-10T09:20:00.000Z",
            },
            { kind: "ensure-pushed", refreshStaleSource: true },
            await observeLocalSource(projectDir),
            {
              controlPlane: "https://control.example.test/api",
              branch: "main",
              projectId: "550e8400-e29b-41d4-a716-446655440000",
              projectSlug: "my-project",
            },
          ),
          "none",
        );
      })
    );
  });
});

describe("resolveBootstrapPush", () => {
  const receipt = {
    version: 2 as const,
    controlPlane: "https://control.example.test/api",
    projectId: "550e8400-e29b-41d4-a716-446655440000",
    projectSlug: "my-project",
    branch: "main",
    sourceDigest: "sha256:" + "0".repeat(64),
    pushedAt: "2026-07-10T09:20:00.000Z",
  };

  const target = {
    controlPlane: "https://control.example.test/api",
    branch: "main",
    projectId: "550e8400-e29b-41d4-a716-446655440000",
    projectSlug: "my-project",
  };

  /** Make the checkout dirty in a way the CLI-state allowance cannot excuse. */
  function dirty(projectDir: string): Promise<void> {
    return Deno.writeTextFile(`${projectDir}/app.ts`, "export const value = 2;\n");
  }

  it("keeps a matching digest-only receipt outside Git", () => {
    const localSourceDigest = `sha256:${"1".repeat(64)}`;

    assertEquals(
      resolveBootstrapPush(
        {
          ...receipt,
          commitSha: null,
          clean: false,
          localSourceDigest,
        },
        { kind: "ensure-pushed", refreshStaleSource: true },
        {
          gitSource: { commitSha: null, clean: false, repositoryAvailable: false },
          sourceDigest: localSourceDigest,
        },
        target,
      ),
      "none",
    );
  });

  it("upgrades a legacy non-Git receipt without full-prune authority", () => {
    assertEquals(
      resolveBootstrapPush(
        { ...receipt, commitSha: null, clean: false },
        { kind: "ensure-pushed", refreshStaleSource: true },
        {
          gitSource: { commitSha: null, clean: false, repositoryAvailable: false },
          sourceDigest: `sha256:${"3".repeat(64)}`,
        },
        target,
      ),
      "refresh-preserving-remote",
    );
  });

  it("preserves a Git-backed dirty receipt whose digest can still prove its source", () => {
    // The checkout lost its Git metadata, so it names no commit. Refreshing
    // here would rewrite the receipt's commitSha to null before
    // validatePushReceipt ran, and the missing-current-commit refusal would
    // never fire for provenance that was genuinely lost. The receipt carries a
    // digest, so it must survive to the gate instead.
    const localSourceDigest = `sha256:${"2".repeat(64)}`;

    assertEquals(
      resolveBootstrapPush(
        {
          ...receipt,
          commitSha: "a".repeat(40),
          clean: false,
          localSourceDigest,
        },
        { kind: "ensure-pushed", refreshStaleSource: true },
        {
          gitSource: { commitSha: null, clean: false, repositoryAvailable: false },
          sourceDigest: localSourceDigest,
        },
        target,
      ),
      "none",
    );
  });

  it("does not refresh when Git provenance is indeterminate", () => {
    assertEquals(
      resolveBootstrapPush(
        { ...receipt, commitSha: "1".repeat(40), clean: false },
        { kind: "ensure-pushed", refreshStaleSource: true },
        {
          gitSource: { commitSha: null, clean: false, indeterminate: true },
          sourceDigest: `sha256:${"2".repeat(64)}`,
        },
        target,
      ),
      "none",
    );
  });

  it("skips the push only for a clean checkout parked on the pushed commit", async () => {
    await withGitProject(async (projectDir, commitSha) => {
      assertEquals(
        resolveBootstrapPush(
          { ...receipt, commitSha, clean: true },
          { kind: "ensure-pushed", refreshStaleSource: true },
          await observeLocalSource(projectDir),
          target,
        ),
        "none",
      );
    });
  });

  it("refreshes a moved HEAD so committed work reaches the preview", async () => {
    await withGitProject(async (projectDir) => {
      // The receipt targets this deploy but predates the commit on disk. A
      // caller that publishes what is on disk pushes that work instead of
      // sending the operator to a separate veryfront push.
      assertEquals(
        resolveBootstrapPush(
          { ...receipt, commitSha: "1".repeat(40), clean: true, localPaths: ["app.ts"] },
          { kind: "ensure-pushed", refreshStaleSource: true },
          await observeLocalSource(projectDir),
          target,
        ),
        "refresh",
      );
    });
  });

  it("refreshes a moved HEAD whose tree is also dirty", async () => {
    await withGitProject(async (projectDir) => {
      // Committed and uncommitted work alike are what the caller asked to
      // publish, so the push sends both.
      await dirty(projectDir);

      assertEquals(
        resolveBootstrapPush(
          { ...receipt, commitSha: "1".repeat(40), clean: true, localPaths: ["app.ts"] },
          { kind: "ensure-pushed", refreshStaleSource: true },
          await observeLocalSource(projectDir),
          target,
        ),
        "refresh",
      );
    });
  });

  it("leaves a moved HEAD to the receipt check when the receipt recorded no paths", async () => {
    await withGitProject(async (projectDir) => {
      // A receipt from before push recorded its paths cannot tell the refresh
      // which files the new commits deleted, so the remote copies would
      // survive a push that then reported success. The refusal stays, and one
      // veryfront push writes a receipt that can be refreshed.
      assertEquals(
        resolveBootstrapPush(
          { ...receipt, commitSha: "1".repeat(40), clean: true },
          { kind: "ensure-pushed", refreshStaleSource: true },
          await observeLocalSource(projectDir),
          target,
        ),
        "none",
      );
    });
  });

  it("leaves a moved HEAD to the deploy gate when the caller does not refresh", async () => {
    await withGitProject(async (projectDir) => {
      // veryfront deploy promotes a reviewed push. Committed work it never saw
      // must reach validatePushReceipt as "came from a different commit", not
      // become an upload behind the operator's back.
      assertEquals(
        resolveBootstrapPush(
          { ...receipt, commitSha: "1".repeat(40), clean: true },
          { kind: "ensure-pushed" },
          await observeLocalSource(projectDir),
          target,
        ),
        "none",
      );
    });
  });

  it("refreshes a digest-only receipt once the directory gained a commit", async () => {
    await withGitProject(async (projectDir) => {
      // The receipt was written outside Git. The directory now names a commit
      // the receipt never described, so the source is pushed again.
      const local = await observeLocalSource(projectDir);
      assertExists(local.sourceDigest);

      assertEquals(
        resolveBootstrapPush(
          {
            ...receipt,
            commitSha: null,
            clean: true,
            localSourceDigest: local.sourceDigest,
            localPaths: ["app.ts"],
          },
          { kind: "ensure-pushed", refreshStaleSource: true },
          local,
          target,
        ),
        "refresh",
      );
    });
  });

  it("keeps the branch refusal when the tree is dirty", async () => {
    await withGitProject(async (projectDir, commitSha) => {
      await dirty(projectDir);

      assertEquals(
        resolveBootstrapPush(
          { ...receipt, branch: "feature", commitSha, clean: true },
          { kind: "ensure-pushed", refreshStaleSource: true },
          await observeLocalSource(projectDir),
          target,
        ),
        "none",
      );
    });
  });

  it("keeps the project and control-plane refusals when the tree is dirty", async () => {
    await withGitProject(async (projectDir, commitSha) => {
      await dirty(projectDir);

      assertEquals(
        resolveBootstrapPush(
          { ...receipt, projectSlug: "other-project", commitSha, clean: true },
          { kind: "ensure-pushed", refreshStaleSource: true },
          await observeLocalSource(projectDir),
          target,
        ),
        "none",
      );
      assertEquals(
        resolveBootstrapPush(
          { ...receipt, projectId: "550e8400-e29b-41d4-a716-446655440001", commitSha, clean: true },
          { kind: "ensure-pushed", refreshStaleSource: true },
          await observeLocalSource(projectDir),
          target,
        ),
        "none",
      );
      assertEquals(
        resolveBootstrapPush(
          { ...receipt, controlPlane: "https://other.example.test/api", commitSha, clean: true },
          { kind: "ensure-pushed", refreshStaleSource: true },
          await observeLocalSource(projectDir),
          target,
        ),
        "none",
      );
    });
  });

  it("refreshes rather than bootstraps when the working tree drifted", async () => {
    await withGitProject(async (projectDir, commitSha) => {
      // "refresh" is what keeps the push's remote-conflict checks and prune;
      // "bootstrap" would force over a collaborator's edit.
      await dirty(projectDir);

      assertEquals(
        resolveBootstrapPush(
          { ...receipt, commitSha, clean: true },
          { kind: "ensure-pushed", refreshStaleSource: true },
          await observeLocalSource(projectDir),
          target,
        ),
        "refresh",
      );
    });
  });

  it("leaves a drifted tree to the deploy gate when the caller does not refresh", async () => {
    await withGitProject(async (projectDir, commitSha) => {
      // veryfront deploy promotes a reviewed push; CI runs it after an
      // explicit veryfront push. An accidentally dirty checkout must reach
      // validatePushReceipt as a refusal, not become an upload of unreviewed
      // bytes to an environment.
      await dirty(projectDir);

      assertEquals(
        resolveBootstrapPush(
          { ...receipt, commitSha, clean: true },
          { kind: "ensure-pushed" },
          await observeLocalSource(projectDir),
          target,
        ),
        "none",
      );
    });
  });

  it("bootstraps a project without a receipt even when the caller does not refresh", async () => {
    await withGitProject(async (projectDir) => {
      // Nothing is being promoted or refused yet, so the first push is not the
      // policy question the refresh flag settles.
      assertEquals(
        resolveBootstrapPush(
          null,
          { kind: "ensure-pushed" },
          await observeLocalSource(projectDir),
          target,
        ),
        "bootstrap",
      );
    });
  });

  it("trusts a matching source digest over a tree Git reports as dirty", async () => {
    await withGitProject(async (projectDir, commitSha) => {
      // `.rst` is not an extension push uploads, so the digest still matches
      // and the source provably did not change. Git cleanliness alone would
      // have pushed the whole tree again for it.
      await Deno.writeTextFile(`${projectDir}/notes.rst`, "notes\n");
      const local = await observeLocalSource(projectDir);
      assertExists(local.sourceDigest);
      assertEquals(local.gitSource.clean, false);

      assertEquals(
        resolveBootstrapPush(
          { ...receipt, commitSha, clean: true, localSourceDigest: local.sourceDigest },
          { kind: "ensure-pushed", refreshStaleSource: true },
          local,
          target,
        ),
        "none",
      );
    });
  });

  it("refreshes when the current pushed source digest cannot be recomputed", async () => {
    await withGitProject(async (projectDir, commitSha) => {
      const local = await observeLocalSource(projectDir);
      assertExists(local.sourceDigest);

      assertEquals(
        resolveBootstrapPush(
          { ...receipt, commitSha, clean: true, localSourceDigest: local.sourceDigest },
          { kind: "ensure-pushed", refreshStaleSource: true },
          { gitSource: local.gitSource, sourceDigest: null },
          target,
        ),
        "refresh",
      );
    });
  });

  it("refreshes a moved HEAD when the receipt was dirty", async () => {
    await withGitProject(async (projectDir) => {
      // A dirty receipt that names a commit gets the same treatment as a clean
      // one: the checkout moved on, so the new commit is pushed.
      assertEquals(
        resolveBootstrapPush(
          { ...receipt, commitSha: "1".repeat(40), clean: false, localPaths: ["app.ts"] },
          { kind: "ensure-pushed", refreshStaleSource: true },
          await observeLocalSource(projectDir),
          target,
        ),
        "refresh",
      );
    });
  });

  it("fails closed on a clean receipt when the project is no longer a checkout", async () => {
    await withTempDir((projectDir) =>
      withoutAmbientCommitSha(async () => {
        // No current commit resolves, so the mismatch cannot be proven either
        // way; a clean receipt must still reach validatePushReceipt's refusal
        // rather than be silently overwritten by a push.
        assertEquals(
          resolveBootstrapPush(
            { ...receipt, commitSha: "1".repeat(40), clean: true },
            { kind: "ensure-pushed", refreshStaleSource: true },
            await observeLocalSource(projectDir),
            target,
          ),
          "none",
        );
        // A dirty receipt proves nothing about the upload and keeps its
        // refresh, exactly as it did for a project outside Git before.
        assertEquals(
          resolveBootstrapPush(
            { ...receipt, commitSha: "1".repeat(40), clean: false },
            { kind: "ensure-pushed", refreshStaleSource: true },
            await observeLocalSource(projectDir),
            target,
          ),
          "refresh",
        );
      })
    );
  });

  it("refreshes for receipts that never proved a clean source", async () => {
    await withGitProject(async (projectDir, commitSha) => {
      assertEquals(
        resolveBootstrapPush(
          { ...receipt, commitSha, clean: false },
          { kind: "ensure-pushed", refreshStaleSource: true },
          await observeLocalSource(projectDir),
          target,
        ),
        "refresh",
      );
      assertEquals(
        resolveBootstrapPush(
          { ...receipt, commitSha: null, clean: false },
          { kind: "ensure-pushed", refreshStaleSource: true },
          await observeLocalSource(projectDir),
          target,
        ),
        "refresh",
      );
    });
  });

  it("bootstraps only when no receipt exists at all", async () => {
    await withGitProject(async (projectDir) => {
      assertEquals(
        resolveBootstrapPush(
          null,
          { kind: "ensure-pushed", refreshStaleSource: true },
          await observeLocalSource(projectDir),
          target,
        ),
        "bootstrap",
      );
    });
  });

  it("ignores an unknown project while the project is only planned", async () => {
    await withGitProject(async (projectDir, commitSha) => {
      await dirty(projectDir);

      assertEquals(
        resolveBootstrapPush(
          { ...receipt, commitSha, clean: true },
          { kind: "ensure-pushed", refreshStaleSource: true },
          await observeLocalSource(projectDir),
          { controlPlane: target.controlPlane, branch: "main", projectId: null, projectSlug: null },
        ),
        "refresh",
      );
    });
  });

  it("never pushes for an already-pushed source", async () => {
    await withGitProject(async (projectDir) => {
      assertEquals(
        resolveBootstrapPush(
          null,
          { kind: "already-pushed" },
          await observeLocalSource(projectDir),
          target,
        ),
        "none",
      );
    });
  });
});

describe("environment URL readiness", () => {
  // Must be JWT-shaped, or the authenticated path stops being exercised.
  const sessionToken = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ1XzEifQ.test-signature";
  const apiKeyToken = "vf_d157f0000000000000000000000000000000000";

  const hostedTarget = {
    projectId: "11111111-1111-4111-8111-111111111111",
    projectSlug: "my-project",
    environmentId: "22222222-2222-4222-8222-222222222222",
    environmentName: "production",
    url: "https://my-project.production.veryfront.com",
    protected: false,
    apiToken: sessionToken,
  };

  it("retries a transient 404 before accepting the environment URL", async () => {
    const statuses = [404, 200];
    let requests = 0;

    await withMockFetch(
      () => Promise.resolve(new Response("ready", { status: statuses[requests++] })),
      () =>
        waitForEnvironmentReady(hostedTarget, {
          pollIntervalMs: 1,
          timeoutMs: 1_000,
        }),
    );

    assertEquals(requests, 2);
  });

  it("probes the discovered page route instead of requiring the root route", async () => {
    let requestedUrl = "";

    await withMockFetch(
      (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        requestedUrl = request.url;
        return Promise.resolve(new Response("ready"));
      },
      () =>
        waitForEnvironmentReady({
          ...hostedTarget,
          route: "/dashboard",
        }),
    );

    assertEquals(
      requestedUrl,
      "https://my-project.production.veryfront.com/dashboard",
    );
  });

  it("does not require a browser URL for projects without page routes", async () => {
    let requests = 0;

    await withMockFetch(
      () => {
        requests++;
        return Promise.resolve(new Response("not found", { status: 404 }));
      },
      () =>
        waitForEnvironmentReady({
          ...hostedTarget,
          route: null,
        }),
    );

    assertEquals(requests, 0);
  });

  it("authenticates a protected Veryfront environment with the stored token", async () => {
    let cookie: string | null = null;

    await withMockFetch(
      (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        cookie = request.headers.get("cookie");
        return Promise.resolve(new Response("ready"));
      },
      () =>
        waitForEnvironmentReady({
          ...hostedTarget,
          protected: true,
        }),
    );

    assertEquals(cookie, `authToken=${sessionToken}`);
  });

  it("sends an exchanged session token instead of the API key it was exchanged for", async () => {
    let cookie: string | null = null;

    await withMockFetch(
      (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        cookie = request.headers.get("cookie");
        return Promise.resolve(new Response("ready"));
      },
      () =>
        waitForEnvironmentReady({
          ...hostedTarget,
          protected: true,
          apiToken: apiKeyToken,
          environmentAccessToken: sessionToken,
        }),
    );

    assertEquals(cookie, `authToken=${sessionToken}`);
  });

  it("reports a refused exchanged token as gated instead of failing the committed deploy", async () => {
    const readiness = await withMockFetch(
      () => Promise.resolve(new Response("forbidden", { status: 403 })),
      () =>
        waitForEnvironmentReady({
          ...hostedTarget,
          protected: true,
          apiToken: apiKeyToken,
          environmentAccessToken: sessionToken,
        }, { pollIntervalMs: 1, timeoutMs: 1_000 }),
    );

    assertEquals(readiness, {
      kind: "gated",
      url: "https://my-project.production.veryfront.com/",
      status: 403,
    });
  });

  it("does not send an API key to the protected environment gate", async () => {
    const requests: Array<{ url: string; cookie: string | null }> = [];

    await withMockFetch(
      (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        requests.push({ url: request.url, cookie: request.headers.get("cookie") });
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: "https://veryfront.com/sign-in" },
          }),
        );
      },
      () =>
        waitForEnvironmentReady({
          ...hostedTarget,
          protected: true,
          apiToken: apiKeyToken,
        }),
    );

    assertEquals(requests, [{
      url: "https://my-project.production.veryfront.com/",
      cookie: null,
    }]);
  });

  it("does not send an opaque credential that merely contains dots", async () => {
    const requests: Array<{ url: string; cookie: string | null }> = [];

    await withMockFetch(
      (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        requests.push({ url: request.url, cookie: request.headers.get("cookie") });
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: "https://veryfront.com/sign-in" },
          }),
        );
      },
      () =>
        waitForEnvironmentReady({
          ...hostedTarget,
          protected: true,
          apiToken: "opaque.segment.value",
        }),
    );

    assertEquals(requests, [{
      url: "https://my-project.production.veryfront.com/",
      cookie: null,
    }]);
  });

  it("does not send a JWT-shaped credential whose payload carries no userId", async () => {
    const requests: Array<{ url: string; cookie: string | null }> = [];
    // {"alg":"HS256"} . {"sub":"u_1"} . sig — decodes, but carries no userId.
    const withoutUserId = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1XzEifQ.test-signature";

    await withMockFetch(
      (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        requests.push({ url: request.url, cookie: request.headers.get("cookie") });
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: "https://veryfront.com/sign-in" },
          }),
        );
      },
      () =>
        waitForEnvironmentReady({
          ...hostedTarget,
          protected: true,
          apiToken: withoutUserId,
        }),
    );

    assertEquals(requests, [{
      url: "https://my-project.production.veryfront.com/",
      cookie: null,
    }]);
  });

  it("treats a sign-in redirect as ready when the credential is an API key", async () => {
    await withMockFetch(
      () =>
        Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: "https://veryfront.com/sign-in" },
          }),
        ),
      () =>
        waitForEnvironmentReady({
          ...hostedTarget,
          protected: true,
          apiToken: apiKeyToken,
        }),
    );
  });

  it("reports a gate challenge as gated, not as the app serving", async () => {
    const readiness = await withMockFetch(
      () =>
        Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: "https://veryfront.com/sign-in" },
          }),
        ),
      () =>
        waitForEnvironmentReady({
          ...hostedTarget,
          protected: true,
          apiToken: apiKeyToken,
        }),
    );

    assertEquals(readiness, {
      kind: "gated",
      url: "https://my-project.production.veryfront.com/",
      status: 302,
    });
  });

  it("reports a served response when the probe reaches the app itself", async () => {
    const readiness = await withMockFetch(
      () => Promise.resolve(new Response("ready")),
      () => waitForEnvironmentReady(hostedTarget),
    );

    assertEquals(readiness, { kind: "served" });
  });

  it("reports an unprobed environment when there is no page route to check", async () => {
    const readiness = await withMockFetch(
      () => Promise.reject(new Error("readiness must not fetch without a route")),
      () => waitForEnvironmentReady({ ...hostedTarget, route: null }),
    );

    assertEquals(readiness, { kind: "unprobed" });
  });

  it("classifies a rejected session credential as a deployment error", async () => {
    const error = await assertRejects(() =>
      withMockFetch(
        () =>
          Promise.resolve(
            new Response(null, {
              status: 302,
              headers: { location: "https://veryfront.com/sign-in" },
            }),
          ),
        () =>
          waitForEnvironmentReady({
            ...hostedTarget,
            protected: true,
          }),
      )
    );

    // A bare Error here surfaces to the operator as `unknown-error`.
    assertStrictEquals(error instanceof VeryfrontError, true);
    assertEquals((error as VeryfrontError).slug, DEPLOYMENT_ERROR.slug);
  });

  it("upgrades authenticated Veryfront environment probes to HTTPS", async () => {
    let requestedUrl = "";
    let cookie: string | null = null;

    await withMockFetch(
      (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        requestedUrl = request.url;
        cookie = request.headers.get("cookie");
        return Promise.resolve(new Response("ready"));
      },
      () =>
        waitForEnvironmentReady({
          ...hostedTarget,
          url: "http://my-project.production.veryfront.com",
          protected: true,
        }),
    );

    assertEquals(requestedUrl, "https://my-project.production.veryfront.com/");
    assertEquals(cookie, `authToken=${sessionToken}`);
  });

  it("does not send credentials to a mismatched Veryfront project host", async () => {
    const requests: Array<{ url: string; cookie: string | null }> = [];

    await withMockFetch(
      (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        requests.push({
          url: request.url,
          cookie: request.headers.get("cookie"),
        });
        return Promise.resolve(
          request.url === "https://other-project.production.veryfront.com/"
            ? new Response(null, {
              status: 302,
              headers: { location: "https://veryfront.com/sign-in" },
            })
            : new Response("ready"),
        );
      },
      () =>
        waitForEnvironmentReady({
          ...hostedTarget,
          url: "https://other-project.production.veryfront.com",
          protected: true,
        }),
    );

    assertEquals(requests, [
      {
        url: "https://other-project.production.veryfront.com/",
        cookie: null,
      },
      {
        url: "https://my-project.production.veryfront.com/",
        cookie: `authToken=${sessionToken}`,
      },
    ]);
  });

  it("authenticates a protected veryfront.org environment directly", async () => {
    const requests: Array<{ url: string; cookie: string | null }> = [];

    await withMockFetch(
      (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        requests.push({
          url: request.url,
          cookie: request.headers.get("cookie"),
        });
        return Promise.resolve(new Response("ready"));
      },
      () =>
        waitForEnvironmentReady({
          ...hostedTarget,
          url: "https://my-project.production.veryfront.org",
          protected: true,
        }),
    );

    assertEquals(requests, [{
      url: "https://my-project.production.veryfront.org/",
      cookie: `authToken=${sessionToken}`,
    }]);
  });

  describe("protected environment address", () => {
    const project = "10dgnsxljlxoxc3rmyv4e8snl";
    const environment = "20qxblv736i61189qvfxepzj6";
    const otherId = "314dzessmr2n4qcrus0qf76er";

    async function probe(url: string) {
      const requests: Array<{ url: string; cookie: string | null }> = [];
      await withMockFetch(
        (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          requests.push({ url: request.url, cookie: request.headers.get("cookie") });
          return Promise.resolve(new Response("ready"));
        },
        () =>
          waitForEnvironmentReady({
            ...hostedTarget,
            environmentName: "qa",
            url,
            protected: true,
          }),
      );
      return requests;
    }

    it("authenticates the environment's own address directly", async () => {
      for (const root of ["veryfront.com", "veryfront.org"]) {
        const url = `https://vfe---${project}-${environment}.production.${root}/`;
        assertEquals(await probe(url), [{ url, cookie: `authToken=${sessionToken}` }]);
      }
    });

    it("sends no token to another project's, another environment's or a malformed address", async () => {
      for (
        const label of [
          `vfe---${otherId}-${environment}`,
          `vfe---${project}-${otherId}`,
          `vfe---${project}-${environment.slice(1)}`,
        ]
      ) {
        const url = `https://${label}.production.veryfront.com/`;
        assertEquals(await probe(url), [{ url, cookie: null }]);
      }
    });
  });

  it("checks a protected custom domain without sending it the token", async () => {
    const requests: Array<{ url: string; cookie: string | null }> = [];

    await withMockFetch(
      (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        requests.push({
          url: request.url,
          cookie: request.headers.get("cookie"),
        });
        return Promise.resolve(
          request.url === "https://app.example.com/"
            ? new Response(null, {
              status: 302,
              headers: { location: "https://veryfront.com/sign-in" },
            })
            : new Response("ready"),
        );
      },
      () =>
        waitForEnvironmentReady({
          ...hostedTarget,
          url: "https://app.example.com",
          protected: true,
        }),
    );

    assertEquals(requests, [
      { url: "https://app.example.com/", cookie: null },
      {
        url: "https://my-project.production.veryfront.com/",
        cookie: `authToken=${sessionToken}`,
      },
    ]);
  });

  it("checks a public custom domain directly without credentials", async () => {
    let requestedUrl = "";
    let cookie: string | null = null;

    await withMockFetch(
      (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        requestedUrl = request.url;
        cookie = request.headers.get("cookie");
        return Promise.resolve(new Response("ready"));
      },
      () =>
        waitForEnvironmentReady({
          ...hostedTarget,
          url: "https://app.example.com",
        }),
    );

    assertEquals(requestedUrl, "https://app.example.com/");
    assertEquals(cookie, null);
  });

  it("reports malformed environment URLs without polling", async () => {
    await assertRejects(
      () =>
        waitForEnvironmentReady({
          ...hostedTarget,
          url: "https://[invalid",
        }),
      Error,
      'Environment URL "https://[invalid" is invalid',
    );
  });

  it("does not crash on a malformed redirect location", async () => {
    await withMockFetch(
      () =>
        Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: "https://[" },
          }),
        ),
      () => waitForEnvironmentReady(hostedTarget),
    );
  });

  it("reports an actionable authentication error for sign-in redirects", async () => {
    await withMockFetch(
      () =>
        Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: "https://veryfront.com/sign-in" },
          }),
        ),
      () =>
        assertRejects(
          () =>
            waitForEnvironmentReady({
              ...hostedTarget,
              protected: true,
            }),
          Error,
          "veryfront login",
        ),
    );
  });

  it("names the status when a challenge was not a sign-in redirect", async () => {
    const message = await withMockFetch(
      () => Promise.resolve(new Response(null, { status: 403 })),
      () =>
        expectErrorMessage(() => waitForEnvironmentReady({ ...hostedTarget, protected: false })),
    );

    assertMatch(message ?? "", /returned HTTP 403/);
  });

  it("reports the URL and last status when readiness times out", async () => {
    const error = await withMockFetch(
      () => Promise.resolve(new Response("not ready", { status: 404 })),
      () =>
        expectErrorMessage(
          () =>
            waitForEnvironmentReady(hostedTarget, {
              pollIntervalMs: 1,
              timeoutMs: 2,
            }),
        ),
    );

    assertEquals(
      error,
      "Environment URL https://my-project.production.veryfront.com did not become ready within 1s (last response: HTTP 404). Check the deployment and run deploy again.",
    );
  });

  it("keeps the cause of a probe whose fetch throws when readiness times out", async () => {
    const probeFailure = (failure: () => unknown) =>
      withMockFetch(
        () => Promise.reject(failure()),
        () =>
          expectErrorMessage(
            () =>
              waitForEnvironmentReady({ ...hostedTarget, retry: "up" }, {
                pollIntervalMs: 1,
                timeoutMs: 2,
              }),
          ),
      );
    const withCode = (code: string, syscall?: string) =>
      Object.assign(new Error(`${syscall ?? "connect"} ${code}`), { code, syscall });

    // Node reports the transport failure on `cause` of a bare "fetch failed".
    const dns = await probeFailure(() =>
      new TypeError("fetch failed", { cause: withCode("ENOTFOUND", "getaddrinfo") })
    );
    assertEquals(
      dns,
      "Environment URL https://my-project.production.veryfront.com did not become ready within 1s (last response: network error: DNS lookup failed (TypeError ENOTFOUND)). Check the project in Studio and run veryfront up again.",
    );

    // Node wraps a dual-stack connect failure in an AggregateError.
    const refused = await probeFailure(() =>
      new TypeError("fetch failed", {
        cause: new AggregateError([withCode("ECONNREFUSED"), withCode("ENETUNREACH")]),
      })
    );
    assertStringIncludes(
      refused ?? "",
      "(last response: network error: connection refused (TypeError ECONNREFUSED))",
    );

    const tls = await probeFailure(() =>
      new TypeError("fetch failed", { cause: withCode("UNABLE_TO_VERIFY_LEAF_SIGNATURE") })
    );
    assertStringIncludes(
      tls ?? "",
      "(last response: network error: TLS failure (TypeError UNABLE_TO_VERIFY_LEAF_SIGNATURE))",
    );

    // Deno reports the phase only in the message, and that message repeats the URL.
    const denoDns = await probeFailure(() =>
      new TypeError(
        "error sending request for url (https://my-project.production.veryfront.com/): client error (Connect): dns error: failed to lookup address information",
      )
    );
    assertStringIncludes(
      denoDns ?? "",
      "(last response: network error: DNS lookup failed (TypeError))",
    );

    const blocked = await probeFailure(() =>
      Object.assign(new Error("Outbound network egress blocked for host: secret.internal"), {
        name: "OutboundRequestBlockedError",
      })
    );
    assertStringIncludes(
      blocked ?? "",
      "(last response: network error (OutboundRequestBlockedError))",
    );
    assertEquals((blocked ?? "").includes("secret.internal"), false, blocked);

    const unknown = await probeFailure(() => "boom");
    assertStringIncludes(unknown ?? "", "(last response: network error)");
  });

  it("keeps an earlier probe cause when the final attempt is cut off by the deadline", async () => {
    using time = new FakeTime();
    let attempts = 0;
    const dnsFailure = () =>
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }),
      });
    const pending = withMockFetch(
      () => {
        attempts++;
        if (attempts === 1) return Promise.reject(dnsFailure());
        time.tick(25);
        return Promise.reject(new DOMException("The probe deadline expired", "TimeoutError"));
      },
      () =>
        expectErrorMessage(
          () => waitForEnvironmentReady(hostedTarget, { pollIntervalMs: 15, timeoutMs: 40 }),
        ),
    );

    await time.tickAsync(0);
    await time.tickAsync(15);
    const error = await pending;
    assertEquals(attempts, 2);

    assertStringIncludes(
      error ?? "",
      "(last response: network error: DNS lookup failed (TypeError ENOTFOUND))",
    );
  });

  it("does not classify a probe failure by the slug in a Deno message URL", async () => {
    const error = await withMockFetch(
      () =>
        Promise.reject(
          new TypeError(
            "error sending request for url (https://tls-handshake-demo.preview.veryfront.org/): client error (SendRequest): connection closed before message completed",
          ),
        ),
      () =>
        expectErrorMessage(
          () => waitForEnvironmentReady(hostedTarget, { pollIntervalMs: 1, timeoutMs: 2 }),
        ),
    );

    assertStringIncludes(error ?? "", "(last response: network error (TypeError))");
  });

  const connectFailure = (address: string, code: string) =>
    new TypeError("fetch failed", {
      cause: Object.assign(new Error(`connect ${code} ${address}:443`), {
        code,
        address,
        port: 443,
      }),
    });
  const probeConnectFailure = (
    address: string,
    code: string,
    retry: "up" | "deploy" = "deploy",
  ) =>
    withMockFetch(
      () => Promise.reject(connectFailure(address, code)),
      () =>
        expectErrorMessage(
          () =>
            waitForEnvironmentReady({ ...hostedTarget, retry }, {
              pollIntervalMs: 1,
              timeoutMs: 2,
            }),
        ),
    );

  it("names the reserved peer address and the network remedy when a probe found no route", async () => {
    assertEquals(
      await probeConnectFailure("10.0.0.5", "EHOSTUNREACH", "up"),
      "Environment URL https://my-project.production.veryfront.com did not become ready within 1s " +
        "(last response: network error: host unreachable (TypeError EHOSTUNREACH)). " +
        "The host resolves to a private address (10.0.0.5), which this network has no route to; " +
        "sandboxes, containers and CI runners commonly block those ranges. Run veryfront up from " +
        "a network that can reach that address.",
    );

    for (
      const [address, kind] of [
        ["172.16.9.9", "private"],
        ["192.168.1.10", "private"],
        ["100.100.0.1", "private"],
        ["169.254.10.1", "link-local"],
        ["fe80::1", "link-local"],
        ["fe80::1%eth0", "link-local"],
        ["fd00::5", "private"],
        ["::ffff:10.0.0.4", "private"],
      ] as const
    ) {
      assertStringIncludes(
        await probeConnectFailure(address, "ENETUNREACH") ?? "",
        `The host resolves to a ${kind} address (${address}), which this network has no route to`,
      );
    }
  });

  it("mentions a reserved address after the advice when the connection was refused", async () => {
    // A refusal came back from somewhere: a host with nothing listening yet
    // refuses the same way, so the range cannot overrule the usual advice.
    assertEquals(
      await probeConnectFailure("10.0.0.5", "ECONNREFUSED", "up"),
      "Environment URL https://my-project.production.veryfront.com did not become ready within 1s " +
        "(last response: network error: connection refused (TypeError ECONNREFUSED)). " +
        "Check the project in Studio and run veryfront up again. The host also resolves to a " +
        "private address (10.0.0.5): if this network blocks those ranges, as a sandbox, container " +
        "or CI runner commonly does, run veryfront up from a network that can reach that address " +
        "instead.",
    );
  });

  it("says nothing about routing when the refused address is loopback", async () => {
    for (const address of ["127.0.0.1", "::1"]) {
      const error = await probeConnectFailure(address, "ECONNREFUSED");
      assertStringIncludes(error ?? "", "Check the deployment and run deploy again.");
      assertEquals((error ?? "").includes(address), false, error);
    }
  });

  it("keeps the deployment advice when the probe reached a public address", async () => {
    for (const address of ["203.0.113.7", "2001:db8::1", "fd5::1"]) {
      const error = await probeConnectFailure(address, "ECONNREFUSED");
      assertStringIncludes(error ?? "", "Check the deployment and run deploy again.");
      assertEquals((error ?? "").includes(address), false, error);
    }
  });

  it("reports the attempt whose address is reserved, with that attempt's code", async () => {
    // Node lists one connect attempt per address family; only the reserved one
    // can explain a blocked range, whichever came first.
    const error = await withMockFetch(
      () =>
        Promise.reject(
          new TypeError("fetch failed", {
            cause: new AggregateError([
              connectFailure("2001:db8::1", "ECONNREFUSED"),
              connectFailure("192.168.1.10", "EHOSTUNREACH"),
            ]),
          }),
        ),
      () =>
        expectErrorMessage(
          () => waitForEnvironmentReady(hostedTarget, { pollIntervalMs: 1, timeoutMs: 2 }),
        ),
    );

    assertStringIncludes(
      error ?? "",
      "The host resolves to a private address (192.168.1.10), which this network has no route to",
    );
    assertEquals((error ?? "").includes("2001:db8::1"), false, error);
  });

  it("does not read a host name in the address field as an address", async () => {
    const error = await withMockFetch(
      () =>
        Promise.reject(
          new TypeError("fetch failed", {
            cause: Object.assign(new Error("connect EHOSTUNREACH"), {
              code: "EHOSTUNREACH",
              address: "fd-internal-host.example:9000",
            }),
          }),
        ),
      () =>
        expectErrorMessage(
          () => waitForEnvironmentReady(hostedTarget, { pollIntervalMs: 1, timeoutMs: 2 }),
        ),
    );

    assertStringIncludes(error ?? "", "Check the deployment and run deploy again.");
    assertEquals((error ?? "").includes("fd-internal-host.example"), false, error);
  });

  it("drops the routing advice once the host answers", async () => {
    let requests = 0;
    const error = await withMockFetch(
      () => {
        if (requests++ === 0) {
          return Promise.reject(connectFailure("10.0.0.5", "EHOSTUNREACH"));
        }
        return Promise.resolve(new Response("not ready", { status: 404 }));
      },
      () =>
        expectErrorMessage(
          () => waitForEnvironmentReady(hostedTarget, { pollIntervalMs: 1, timeoutMs: 30 }),
        ),
    );

    assertStringIncludes(error ?? "", "(last response: HTTP 404)");
    assertStringIncludes(error ?? "", "Check the deployment and run deploy again.");
    assertEquals((error ?? "").includes("10.0.0.5"), false, error);
  });

  it("reports a probe that hangs until the deadline as a timeout", async () => {
    const error = await withMockFetch(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      () =>
        expectErrorMessage(
          () => waitForEnvironmentReady(hostedTarget, { pollIntervalMs: 1, timeoutMs: 20 }),
        ),
    );

    assertStringIncludes(
      error ?? "",
      "(last response: network error: no response before the deadline (TimeoutError))",
    );
  });

  it("tells an up caller to rerun up, not deploy, when readiness fails", async () => {
    const timeout = await withMockFetch(
      () => Promise.resolve(new Response("not ready", { status: 404 })),
      () =>
        expectErrorMessage(
          () =>
            waitForEnvironmentReady({ ...hostedTarget, retry: "up" }, {
              pollIntervalMs: 1,
              timeoutMs: 2,
            }),
        ),
    );
    const challenge = await withMockFetch(
      () => Promise.resolve(new Response(null, { status: 403 })),
      () =>
        expectErrorMessage(
          () =>
            waitForEnvironmentReady({ ...hostedTarget, protected: true, retry: "up" }, {
              pollIntervalMs: 1,
              timeoutMs: 1_000,
            }),
        ),
    );

    for (const message of [timeout, challenge]) {
      assertStringIncludes(message ?? "", "run veryfront up again");
      assertEquals((message ?? "").includes("deploy again"), false, message);
    }
  });
});

describe("project ownership", () => {
  it("accepts a project-scoped response without redundant ownership metadata", () => {
    assertProjectOwnership("Environment", { id: "env-1" }, "project-1");
  });

  it("rejects ownership metadata for another project", async () => {
    await assertRejects(
      () =>
        Promise.resolve().then(() =>
          assertProjectOwnership(
            "Environment",
            { id: "env-1", projectId: "project-2" },
            "project-1",
          )
        ),
      Error,
      "does not belong to resolved project project-1",
    );
  });
});

describe("release source verification", () => {
  const canonicalRelease = {
    id: "release-1",
    name: "github-main-90719c01",
    version: "0.0.41",
    projectId: "project-1",
  };
  const commitSha = "90719c01c1dded95a6b6df46b0fb17ea37d3ace8";

  const page = { path: "app/page.tsx", content: "pushed" };
  const lockfile = {
    path: "veryfront.dependencies.lock",
    content: JSON.stringify({
      version: 1,
      pins: { react: { declared: "^19", version: "19.2.4" } },
    }),
  };

  function verifyFiles(files: DeployReleaseFile[], sourceDigest: string) {
    return verifyReleaseSource(
      helperControlPlane({
        getRelease: () => Promise.resolve(canonicalRelease),
        listReleaseFiles: async function* () {
          yield* files;
        },
      }),
      "project-1",
      {
        projectId: "project-1",
        releaseId: canonicalRelease.id,
        commitSha,
        sourceDigest,
      },
      { attempts: 1 },
    );
  }

  it("names a newly added lockfile and requires a push that records its pins", async () => {
    const files = [page, lockfile];
    const pushed = await computeSourceDigest([page]);
    const error = await expectDeployError(() => verifyFiles(files, pushed));
    assertInstanceOf(error, VeryfrontError);
    assertStringIncludes(error.message, lockfile.path);
    assertEquals(error.slug, "source-digest-mismatch");
    assertStringIncludes(error.message, "veryfront push");

    const recorded = await computeSourceDigest(files);
    assertEquals((await verifyFiles(files, recorded)).sourceDigest, recorded);
  });

  it("reports ordinary drift for a foreign edit or a previously recorded lockfile rewrite", async () => {
    const pushed = await computeSourceDigest([page]);
    const pinned = await computeSourceDigest([page, lockfile]);
    for (
      const [files, expected] of [
        [[{ ...page, content: "foreign" }, lockfile], pushed],
        [[page, { ...lockfile, content: "{}" }], pinned],
      ] as const
    ) {
      const error = await expectDeployError(() => verifyFiles([...files], expected));
      assertInstanceOf(error, VeryfrontError);
      assertStringIncludes(error.message, "expected source digest");
      assertEquals(error.slug, "source-digest-mismatch");
      assertEquals(error.message.includes(lockfile.path), false);
    }
  });

  it("waits for a well-formed release source digest to match the pushed commit", async () => {
    const expectedDigest = await computeSourceDigest([
      { path: "app.ts", content: "commit B\n" },
    ]);
    let sourceReads = 0;
    const controlPlane = helperControlPlane({
      getRelease: () => Promise.resolve(canonicalRelease),
      listReleaseFiles: async function* () {
        sourceReads++;
        yield { path: "app.ts", content: sourceReads === 1 ? "commit A\n" : "commit B\n" };
      },
    });

    const result = await verifyReleaseSource(controlPlane, "project-1", {
      projectId: "project-1",
      releaseId: "release-1",
      commitSha,
      sourceDigest: expectedDigest,
    }, { attempts: 2, delayMs: 0 });

    assertEquals(result.sourceDigest, expectedDigest, "digest converges on retry");
    assertEquals(sourceReads, 2, "source read once per attempt");
  });

  it("fails closed after exhausting well-formed release source digest mismatches", async () => {
    const expectedDigest = await computeSourceDigest([
      { path: "app.ts", content: "commit A\n" },
    ]);
    const staleDigest = await computeSourceDigest([
      { path: "app.ts", content: "commit B\n" },
    ]);
    let sourceReads = 0;
    const controlPlane = helperControlPlane({
      getRelease: () => Promise.resolve(canonicalRelease),
      listReleaseFiles: async function* () {
        sourceReads++;
        yield { path: "app.ts", content: "commit B\n" };
      },
    });

    await assertRejects(
      () =>
        verifyReleaseSource(controlPlane, "project-1", {
          projectId: "project-1",
          releaseId: "release-1",
          commitSha,
          sourceDigest: expectedDigest,
        }, { attempts: 2, delayMs: 0 }),
      Error,
      `expected source digest ${expectedDigest}; last observed ${staleDigest}`,
    );
    assertEquals(sourceReads, 2, "stops at configured attempts");
  });

  it("caps release source verification at the fixed polling budget", async () => {
    const expectedDigest = await computeSourceDigest([
      { path: "app.ts", content: "commit A\n" },
    ]);
    let sourceReads = 0;
    const controlPlane = helperControlPlane({
      getRelease: () => Promise.resolve(canonicalRelease),
      listReleaseFiles: async function* () {
        sourceReads++;
        yield { path: "app.ts", content: "commit B\n" };
      },
    });

    await assertRejects(
      () =>
        verifyReleaseSource(controlPlane, "project-1", {
          projectId: "project-1",
          releaseId: "release-1",
          commitSha,
          sourceDigest: expectedDigest,
        }, { attempts: 21, delayMs: 0 }),
      Error,
      "does not match pushed commit",
    );
    assertEquals(sourceReads, 20, "attempts are capped at the fixed budget");
  });

  it("does not retry source API failures", async () => {
    const expectedDigest = await computeSourceDigest([]);
    let sourceReads = 0;
    const controlPlane = helperControlPlane({
      getRelease: () => Promise.resolve(canonicalRelease),
      // deno-lint-ignore require-yield
      listReleaseFiles: async function* () {
        sourceReads++;
        throw new Error("release source unavailable");
      },
    });

    await assertRejects(
      () =>
        verifyReleaseSource(controlPlane, "project-1", {
          projectId: "project-1",
          releaseId: "release-1",
          commitSha,
          sourceDigest: expectedDigest,
        }, { attempts: 20, delayMs: 0 }),
      Error,
      "release source unavailable",
    );
    assertEquals(sourceReads, 1, "API failures are not retried");
  });

  it("rejects invalid release metadata before reading source versions", async () => {
    const expectedDigest = await computeSourceDigest([]);

    for (
      const testCase of [
        {
          name: "release identity",
          release: { ...canonicalRelease, id: "other-release" },
          error: "expected release-1",
        },
        {
          name: "project ownership",
          release: { ...canonicalRelease, projectId: "other-project" },
          error: "does not belong to resolved project",
        },
        {
          name: "release name",
          release: { ...canonicalRelease, name: "other-release-name" },
          error: "no longer matches the created release name",
        },
        {
          name: "release version",
          release: { ...canonicalRelease, version: null },
          error: "has no version",
        },
      ]
    ) {
      let sourceReads = 0;
      const controlPlane = helperControlPlane({
        getRelease: () => Promise.resolve(testCase.release),
        // deno-lint-ignore require-yield
        listReleaseFiles: async function* () {
          sourceReads++;
        },
      });

      await assertRejects(
        () =>
          verifyReleaseSource(controlPlane, "project-1", {
            projectId: "project-1",
            releaseId: "release-1",
            releaseName: "github-main-90719c01",
            commitSha,
            sourceDigest: expectedDigest,
          }, { attempts: 20, delayMs: 0 }),
        Error,
        testCase.error,
        testCase.name,
      );
      assertEquals(sourceReads, 0, testCase.name);
    }
  });
});

describe("deployment verification", () => {
  const projectId = "550e8400-e29b-41d4-a716-446655440000";
  const environmentId = "660e8400-e29b-41d4-a716-446655440000";
  const releaseId = "770e8400-e29b-41d4-a716-446655440000";
  const deploymentId = "880e8400-e29b-41d4-a716-446655440000";
  const commitSha = "90719c01c1dded95a6b6df46b0fb17ea37d3ace8";
  const canonicalRelease = {
    id: releaseId,
    name: "github-main-90719c01",
    version: "0.0.41",
    projectId,
  };
  const canonicalDeployment = { id: deploymentId, releaseId, environmentId };

  function environmentPointingAt(deployment: { id: string; releaseId: string }) {
    return {
      id: environmentId,
      name: "production",
      protected: true,
      projectId,
      deployment: {
        id: deployment.id,
        release: { id: deployment.releaseId, name: "github-main-90719c01" },
      },
      domains: [],
    };
  }

  for (
    const activeDeployment of [
      null,
      { id: "old-deployment", releaseId: "old-release", status: "deployed" },
      { id: deploymentId, releaseId: "old-release", status: "completed" },
      { id: "old-deployment", releaseId, status: "deployed" },
    ]
  ) {
    it(`waits for the serving deployment despite a matching latest deployment: ${JSON.stringify(activeDeployment)}`, async () => {
      const sourceDigest = await computeSourceDigest([]);
      let reads = 0;
      const controlPlane = helperControlPlane({
        getDeployment: () => Promise.resolve(canonicalDeployment),
        getRelease: () => Promise.resolve(canonicalRelease),
        listReleaseFiles: async function* () {},
        getEnvironment: () => {
          reads++;
          return Promise.resolve({
            ...environmentPointingAt({ id: deploymentId, releaseId }),
            activeDeployment: reads === 1 ? activeDeployment : {
              id: deploymentId,
              releaseId,
              status: "completed",
            },
          });
        },
      });
      const expected = {
        projectId,
        projectSlug: "my-project",
        environmentId,
        environmentName: "production",
        releaseId,
        deploymentId,
        commitSha,
        sourceDigest,
      };
      const result = await verifyDeployment(controlPlane, "my-project", expected, {
        attempts: 2,
        delayMs: 0,
      });
      assertEquals(result.deploymentId, deploymentId);
      assertEquals(reads, 2);
    });

    it(`reports the serving deployment on timeout: ${JSON.stringify(activeDeployment)}`, async () => {
      const sourceDigest = await computeSourceDigest([]);
      const controlPlane = helperControlPlane({
        getDeployment: () => Promise.resolve(canonicalDeployment),
        getRelease: () => Promise.resolve(canonicalRelease),
        listReleaseFiles: async function* () {},
        getEnvironment: () =>
          Promise.resolve({
            ...environmentPointingAt({ id: deploymentId, releaseId }),
            activeDeployment,
          }),
      });
      await assertRejects(
        () =>
          verifyDeployment(controlPlane, "my-project", {
            projectId,
            projectSlug: "my-project",
            environmentId,
            environmentName: "production",
            releaseId,
            deploymentId,
            commitSha,
            sourceDigest,
          }, { attempts: 1, delayMs: 0 }),
        Error,
        `serving deployment ${activeDeployment?.id ?? "none"} / release ${
          activeDeployment?.releaseId ?? "none"
        }`,
      );
    });
  }

  it("accepts the matching serving deployment when the latest deployment differs", async () => {
    const sourceDigest = await computeSourceDigest([]);
    const controlPlane = helperControlPlane({
      getDeployment: () => Promise.resolve(canonicalDeployment),
      getRelease: () => Promise.resolve(canonicalRelease),
      listReleaseFiles: async function* () {},
      getEnvironment: () =>
        Promise.resolve({
          ...environmentPointingAt({ id: "newer-deployment", releaseId: "newer-release" }),
          activeDeployment: { id: deploymentId, releaseId, status: "deployed" },
        }),
    });
    const result = await verifyDeployment(controlPlane, "my-project", {
      projectId,
      projectSlug: "my-project",
      environmentId,
      environmentName: "production",
      releaseId,
      deploymentId,
      commitSha,
      sourceDigest,
    }, { attempts: 1, delayMs: 0 });
    assertEquals(result.deploymentId, deploymentId);
  });

  it("returns evidence only after the environment pointer advances", async () => {
    const sourceDigest = await computeSourceDigest([
      { path: "app.ts", content: "export const value = 1;\n" },
    ]);
    let environmentReads = 0;
    const controlPlane = helperControlPlane({
      getDeployment: () => Promise.resolve(canonicalDeployment),
      getRelease: () => Promise.resolve(canonicalRelease),
      listReleaseFiles: async function* () {
        yield { path: "app.ts", content: "export const value = 1;\n" };
      },
      getEnvironment: () => {
        environmentReads++;
        return Promise.resolve(
          environmentReads === 1
            ? environmentPointingAt({ id: "old-deployment", releaseId: "old-release" })
            : environmentPointingAt({ id: deploymentId, releaseId }),
        );
      },
    });

    const result = await verifyDeployment(controlPlane, "my-project", {
      projectId,
      projectSlug: "my-project",
      environmentId,
      environmentName: "production",
      releaseId,
      deploymentId,
      commitSha,
      sourceDigest,
    }, { attempts: 2, delayMs: 0 });

    assertEquals(result, {
      projectId,
      projectSlug: "my-project",
      environmentId,
      environmentName: "production",
      releaseId,
      releaseVersion: "0.0.41",
      deploymentId,
      commitSha,
      sourceDigest,
    });
    assertEquals(environmentReads, 2, "verification waits for the pointer to advance");
  });

  it("fails when production never advances to the created deployment", async () => {
    const sourceDigest = await computeSourceDigest([]);
    const controlPlane = helperControlPlane({
      getDeployment: () => Promise.resolve(canonicalDeployment),
      getRelease: () => Promise.resolve(canonicalRelease),
      listReleaseFiles: async function* () {},
      getEnvironment: () =>
        Promise.resolve(
          environmentPointingAt({ id: "old-deployment", releaseId: "old-release" }),
        ),
    });

    await assertRejects(
      () =>
        verifyDeployment(controlPlane, "my-project", {
          projectId,
          projectSlug: "my-project",
          environmentId,
          environmentName: "production",
          releaseId,
          deploymentId,
          commitSha,
          sourceDigest,
        }, { attempts: 2, delayMs: 0 }),
      Error,
      "still points to deployment old-deployment",
    );
  });

  it("fails when the release snapshot differs from the pushed commit", async () => {
    const sourceDigest = await computeSourceDigest([
      { path: "app.ts", content: "commit A\n" },
    ]);
    const controlPlane = helperControlPlane({
      getDeployment: () => Promise.resolve(canonicalDeployment),
      getRelease: () => Promise.resolve(canonicalRelease),
      listReleaseFiles: async function* () {
        yield { path: "app.ts", content: "commit B\n" };
      },
      getEnvironment: () => Promise.resolve(environmentPointingAt({ id: deploymentId, releaseId })),
    });

    await assertRejects(
      () =>
        verifyDeployment(controlPlane, "my-project", {
          projectId,
          projectSlug: "my-project",
          environmentId,
          environmentName: "production",
          releaseId,
          deploymentId,
          commitSha,
          sourceDigest,
        }, {
          attempts: 1,
          delayMs: 0,
          releaseSource: { attempts: 1, delayMs: 0 },
        }),
      Error,
      "does not match pushed commit",
    );
  });

  it("keeps release-source convergence independent from environment convergence", async () => {
    const sourceDigest = await computeSourceDigest([
      { path: "app.ts", content: "commit B\n" },
    ]);
    let sourceReads = 0;
    const controlPlane = helperControlPlane({
      getDeployment: () => Promise.resolve(canonicalDeployment),
      getRelease: () => Promise.resolve(canonicalRelease),
      listReleaseFiles: async function* () {
        sourceReads++;
        yield { path: "app.ts", content: sourceReads === 1 ? "commit A\n" : "commit B\n" };
      },
      getEnvironment: () => Promise.resolve(environmentPointingAt({ id: deploymentId, releaseId })),
    });

    const result = await verifyDeployment(controlPlane, "my-project", {
      projectId,
      projectSlug: "my-project",
      environmentId,
      environmentName: "production",
      releaseId,
      deploymentId,
      commitSha,
      sourceDigest,
    }, {
      attempts: 1,
      delayMs: 0,
      releaseSource: { attempts: 2, delayMs: 0 },
    });

    assertEquals(result.sourceDigest, sourceDigest, "source retries independently");
    assertEquals(sourceReads, 2, "source read retried while environment already converged");
  });
});

describe("release asset manifest", () => {
  function manifestControlPlane(response: DeployReleaseAssetManifestBody): DeployControlPlane {
    return helperControlPlane({
      getReleaseAssetManifest: () => Promise.resolve(response),
    });
  }

  const polling = {
    expectedRoutes: ["/"],
    pollIntervalMs: 100,
    timeoutMs: 100,
  };

  it("parses a valid ready response for the requested release", async () => {
    const result = await waitForReleaseAssetManifest(
      manifestControlPlane(readyManifest()),
      PROJECT_SLUG,
      "release-1",
      polling,
    );

    assertEquals(result.state, "ready");
    assertEquals(result.manifest.releaseId, "release-1");
  });

  it("continues polling through a missing manifest and building state", async () => {
    using time = new FakeTime();
    const responses = [null, { state: "building" }, readyManifest()];
    let reads = 0;
    const controlPlane = helperControlPlane({
      getReleaseAssetManifest: () => {
        const response = responses[Math.min(reads, responses.length - 1)]!;
        reads++;
        return Promise.resolve(response);
      },
    });

    const pending = waitForReleaseAssetManifest(
      controlPlane,
      PROJECT_SLUG,
      "release-1",
      { ...polling, timeoutMs: 500 },
    );
    await time.tickAsync(0);
    await time.tickAsync(100);
    await time.tickAsync(100);

    const result = await pending;
    assertEquals(result.state, "ready");
    assertEquals(reads, 3);
  });

  it("reports the last state after the polling deadline", async () => {
    using time = new FakeTime();
    let reads = 0;
    const controlPlane = helperControlPlane({
      getReleaseAssetManifest: () => {
        reads++;
        return Promise.resolve({ state: "building" });
      },
    });

    const rejection = assertRejects(
      () =>
        waitForReleaseAssetManifest(controlPlane, PROJECT_SLUG, "release-1", {
          ...polling,
          timeoutMs: 250,
        }),
      Error,
      "last state: building",
    );
    await time.tickAsync(0);
    await time.tickAsync(100);
    await time.tickAsync(100);
    await time.tickAsync(50);

    await rejection;
    assertEquals(reads, 3);
  });

  it("waits by default for a hosted build that takes longer than two minutes", async () => {
    // A two-minute default reported a slow but successful build as timed out.
    using time = new FakeTime();
    const readyAtMs = 130_000;
    const controlPlane = helperControlPlane({
      getReleaseAssetManifest: () =>
        Promise.resolve(time.now >= readyAtMs ? readyManifest() : { state: "building" }),
    });

    const pending = waitForReleaseAssetManifest(controlPlane, PROJECT_SLUG, "release-1", {
      expectedRoutes: ["/"],
      pollIntervalMs: 10_000,
    });
    for (let elapsed = 0; elapsed <= readyAtMs; elapsed += 10_000) {
      await time.tickAsync(10_000);
    }

    const result = await pending;
    assertEquals(result.state, "ready");
    assertEquals(DEFAULT_RELEASE_ASSET_MANIFEST_TIMEOUT_MS >= 300_000, true);
  });

  it("distinguishes the polling deadline from a build failure", async () => {
    using time = new FakeTime();
    const controlPlane = helperControlPlane({
      getReleaseAssetManifest: () => Promise.resolve({ state: "building" }),
    });

    const rejection = assertRejects(
      () =>
        waitForReleaseAssetManifest(controlPlane, PROJECT_SLUG, "release-1", {
          ...polling,
          timeoutMs: 250,
        }),
      Error,
      "This timeout does not mean the build failed",
    );
    await time.tickAsync(0);
    await time.tickAsync(100);
    await time.tickAsync(100);
    await time.tickAsync(50);

    await rejection;
  });

  it("keeps the build outcome uncertain after manifest reads fail", async () => {
    using time = new FakeTime();
    let reads = 0;
    const unavailable = Object.assign(new Error("service unavailable"), { status: 503 });
    const controlPlane = helperControlPlane({
      getReleaseAssetManifest: () => {
        reads++;
        return reads === 1 ? Promise.resolve({ state: "building" }) : Promise.reject(unavailable);
      },
    });

    const rejection = assertRejects(
      () =>
        waitForReleaseAssetManifest(controlPlane, PROJECT_SLUG, "release-1", {
          ...polling,
          timeoutMs: 250,
        }),
      Error,
      "This timeout does not mean the build failed",
    );
    await time.tickAsync(0);
    await time.tickAsync(100);
    await time.tickAsync(100);
    await time.tickAsync(50);

    const error = await rejection;
    assertInstanceOf(error, Error);
    assertEquals(error.message.includes("last state: building"), true);
    assertEquals(error.message.includes("last control-plane failure: HTTP 503"), true);
    assertEquals(error.message.includes("The build has not failed"), false);
    assertEquals(reads, 3);
  });

  it("names the refused dispatch when no manifest row is ever created", async () => {
    // A manifest row appears the moment the project runtime begins the build.
    // If none ever appears, the control plane's signed `task:release-asset-build`
    // dispatch never reached the builder, which is a different failure from a
    // build that is merely slow. Saying only `last state: missing` sends the
    // operator to inspect a build that never started.
    using time = new FakeTime();
    let reads = 0;
    const controlPlane = helperControlPlane({
      getReleaseAssetManifest: () => {
        reads++;
        return Promise.resolve(null);
      },
    });

    const rejection = assertRejects(
      () =>
        waitForReleaseAssetManifest(controlPlane, PROJECT_SLUG, "release-1", {
          ...polling,
          timeoutMs: 250,
        }),
      Error,
      "never reached the builder",
    );
    await time.tickAsync(0);
    await time.tickAsync(100);
    await time.tickAsync(100);
    await time.tickAsync(50);

    const error = await rejection as Error;
    assertStringIncludes(error.message, "last state: missing");
    assertStringIncludes(error.message, "/api/control-plane/runs/");
    assertStringIncludes(error.message, "middleware.ts");
    assertEquals(reads, 3);
  });

  it("does not name the refused dispatch once any manifest read has failed", async () => {
    // A read that failed leaves the build state unknown for that window: the
    // manifest may well have existed and simply not been readable. Later reads
    // returning no row cannot restore the stronger claim, so the evidence that
    // rules it out has to be monotonic rather than only the last failure.
    using time = new FakeTime();
    let reads = 0;
    const controlPlane = helperControlPlane({
      getReleaseAssetManifest: () => {
        reads++;
        if (reads === 1) {
          return Promise.reject(Object.assign(new Error("service unavailable"), { status: 503 }));
        }
        return Promise.resolve(null);
      },
    });

    const rejection = assertRejects(
      () =>
        waitForReleaseAssetManifest(controlPlane, PROJECT_SLUG, "release-1", {
          ...polling,
          timeoutMs: 250,
        }),
      Error,
      "Check the release asset build and run deploy again.",
    );
    await time.tickAsync(0);
    await time.tickAsync(100);
    await time.tickAsync(100);
    await time.tickAsync(50);

    const error = await rejection as Error;
    assertStringIncludes(error.message, "last state: missing");
    assertEquals(error.message.includes("never reached the builder"), false);
    // The last read succeeded, so the last-failure text is correctly absent
    // even though the run as a whole saw a failure.
    assertEquals(error.message.includes("last control-plane failure"), false);
    assertEquals(reads, 3);
  });

  it("reports missing when a manifest disappears after building", async () => {
    using time = new FakeTime();
    const responses = [{ state: "building" }, null];
    let reads = 0;
    const controlPlane = helperControlPlane({
      getReleaseAssetManifest: () => {
        const response = responses[Math.min(reads, responses.length - 1)]!;
        reads++;
        return Promise.resolve(response);
      },
    });

    const rejection = assertRejects(
      () =>
        waitForReleaseAssetManifest(controlPlane, PROJECT_SLUG, "release-1", {
          ...polling,
          timeoutMs: 250,
        }),
      Error,
      "last state: missing",
    );
    await time.tickAsync(0);
    await time.tickAsync(100);
    await time.tickAsync(100);
    await time.tickAsync(50);

    await rejection;
    assertEquals(reads, 3);
  });

  it("recovers from transient control-plane failures within the polling deadline", async () => {
    using time = new FakeTime();
    const unavailable = Object.assign(new Error("service unavailable"), { status: 503 });
    const connectionReset = Object.assign(new Error("connection reset"), {
      code: "ECONNRESET",
    });
    const responses: Array<DeployReleaseAssetManifestBody | Error> = [
      unavailable,
      connectionReset,
      { state: "building" },
      readyManifest(),
    ];
    let reads = 0;
    const controlPlane = helperControlPlane({
      getReleaseAssetManifest: () => {
        const response = responses[Math.min(reads, responses.length - 1)]!;
        reads++;
        return response instanceof Error ? Promise.reject(response) : Promise.resolve(response);
      },
    });

    const pending = waitForReleaseAssetManifest(
      controlPlane,
      PROJECT_SLUG,
      "release-1",
      { ...polling, timeoutMs: 500 },
    );
    await time.tickAsync(0);
    await time.tickAsync(100);
    await time.tickAsync(100);
    await time.tickAsync(100);

    const result = await pending;
    assertEquals(result.state, "ready");
    assertEquals(reads, 4);
  });

  it("bounds transient control-plane retries by the original polling deadline", async () => {
    using time = new FakeTime();
    let reads = 0;
    const controlPlane = helperControlPlane({
      getReleaseAssetManifest: () => {
        reads++;
        return Promise.reject(Object.assign(new Error("service unavailable"), { status: 503 }));
      },
    });

    const rejection = assertRejects(
      () =>
        waitForReleaseAssetManifest(controlPlane, PROJECT_SLUG, "release-1", {
          ...polling,
          timeoutMs: 250,
        }),
      Error,
      "last control-plane failure: HTTP 503",
    );
    await time.tickAsync(0);
    await time.tickAsync(100);
    await time.tickAsync(100);
    await time.tickAsync(50);

    await rejection;
    assertEquals(reads, 3);
  });

  it("enforces the polling deadline through the production HTTP adapter", async () => {
    using time = new FakeTime();
    let reads = 0;
    const signals: AbortSignal[] = [];

    await withMockFetch(
      ((_input: string | URL | Request, init?: RequestInit) => {
        reads++;
        const signal = observeFetchRequestInit(init).signal;
        if (!signal) return Promise.reject(new Error("asset manifest read has no deadline signal"));
        signals.push(signal);

        if (reads === 1) {
          return Promise.resolve(
            new Response("{}", { status: 503, statusText: "Service Unavailable" }),
          );
        }

        return new Promise<Response>((_resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }) as typeof fetch,
      async () => {
        const config = {
          apiUrl: "https://control.example.test/api",
          apiToken: "<TOKEN>",
          projectSlug: PROJECT_SLUG,
        };
        const controlPlane = createHttpDeployControlPlane(config, createApiClient(config));
        const rejection = assertRejects(
          () =>
            waitForReleaseAssetManifest(controlPlane, PROJECT_SLUG, "release-1", {
              ...polling,
              timeoutMs: 250,
            }),
          Error,
          "last control-plane failure: HTTP 503",
        );

        await time.tickAsync(0);
        assertEquals(reads, 1);
        await time.tickAsync(100);
        assertEquals(reads, 2);
        await time.tickAsync(150);

        await rejection;
        assertEquals(reads, 2);
        assertEquals(signals.length, 2);
        assertEquals(signals[0]?.aborted, false);
        assertEquals(signals[1]?.aborted, true);
      },
    );
  });

  it("does not retry authentication, validation, or cancellation failures", async () => {
    for (
      const error of [
        Object.assign(new Error("unauthorized"), { status: 401 }),
        Object.assign(new Error("invalid request"), { status: 422 }),
        new DOMException("cancelled", "AbortError"),
      ]
    ) {
      let reads = 0;
      const controlPlane = helperControlPlane({
        getReleaseAssetManifest: () => {
          reads++;
          return Promise.reject(error);
        },
      });

      await assertRejects(
        () => waitForReleaseAssetManifest(controlPlane, PROJECT_SLUG, "release-1", polling),
        error.constructor as ErrorConstructor,
        error.message,
      );
      assertEquals(reads, 1, `${error.name} must fail without another polling attempt`);
    }
  });

  it("rejects legacy ready manifests", async () => {
    const current = readyManifest();
    await assertRejects(
      () =>
        waitForReleaseAssetManifest(
          manifestControlPlane({
            ...current,
            manifest: { ...current.manifest!, schemaVersion: 1 },
          }),
          PROJECT_SLUG,
          "release-1",
          polling,
        ),
      Error,
      // A legacy manifest is a framework version skew, so the message must say so:
      // "rebuild the assets" would rebuild against the same mismatched builder.
      "declare manifest schema version 1, but this framework reads version 2",
    );
  });

  it("rejects ready manifests for another release", async () => {
    const current = readyManifest();
    await assertRejects(
      () =>
        waitForReleaseAssetManifest(
          manifestControlPlane({
            ...current,
            manifest: { ...current.manifest!, releaseId: "release-other" },
          }),
          PROJECT_SLUG,
          "release-1",
          polling,
        ),
      Error,
      "identifies a different release than the one requested",
    );
  });

  it("rejects accessor-backed states without executing accessors", async () => {
    let accessorCalls = 0;
    const hostileResponse: Record<string, unknown> = {};
    Object.defineProperty(hostileResponse, "state", {
      enumerable: true,
      get() {
        accessorCalls++;
        return "ready";
      },
    });

    await assertRejects(
      () =>
        waitForReleaseAssetManifest(
          manifestControlPlane(hostileResponse),
          PROJECT_SLUG,
          "release-1",
          polling,
        ),
      Error,
      "invalid state response",
    );
    assertEquals(accessorCalls, 0);
  });

  it("rejects oversized manifest states", async () => {
    await assertRejects(
      () =>
        waitForReleaseAssetManifest(
          manifestControlPlane({ state: "q".repeat(65) }),
          PROJECT_SLUG,
          "release-1",
          polling,
        ),
      Error,
      "invalid state response",
    );
  });

  it("fails closed for partial manifests", async () => {
    await assertRejects(
      () =>
        waitForReleaseAssetManifest(
          manifestControlPlane({ state: "partial" }),
          PROJECT_SLUG,
          "release-1",
          polling,
        ),
      Error,
      "unsupported partial manifest",
    );
  });

  it("fails closed for superseded manifests", async () => {
    await assertRejects(
      () =>
        waitForReleaseAssetManifest(
          manifestControlPlane({ state: "superseded" }),
          PROJECT_SLUG,
          "release-1",
          polling,
        ),
      Error,
      "Release assets for release-1 were superseded",
    );
  });

  it("fails closed for unsupported manifest states", async () => {
    await assertRejects(
      () =>
        waitForReleaseAssetManifest(
          manifestControlPlane({ state: "unexpected" }),
          PROJECT_SLUG,
          "release-1",
          polling,
        ),
      Error,
      "unsupported state response: unexpected",
    );
  });

  it("rejects ready empty manifests before deployment", async () => {
    const controlPlane = helperControlPlane({
      getReleaseAssetManifest: () => Promise.resolve(readyManifest({})),
    });

    await assertRejects(
      () =>
        waitForReleaseAssetManifest(controlPlane, PROJECT_SLUG, "release-1", {
          expectedRoutes: ["/", "/about"],
          pollIntervalMs: 100,
          timeoutMs: 100,
        }),
      Error,
      "Missing routes: /, /about",
    );
  });

  it("rejects ready manifests with empty route module coverage", async () => {
    const controlPlane = helperControlPlane({
      getReleaseAssetManifest: () =>
        Promise.resolve(readyManifest({ "/": { modules: [], css: [] } })),
    });

    await assertRejects(
      () =>
        waitForReleaseAssetManifest(controlPlane, PROJECT_SLUG, "release-1", {
          expectedRoutes: ["/"],
          pollIntervalMs: 100,
          timeoutMs: 100,
        }),
      Error,
      "Missing routes: /",
    );
  });

  it("still needs modules for browser pages next to pages that stay on the server", async () => {
    const controlPlane = helperControlPlane({
      getReleaseAssetManifest: () =>
        Promise.resolve(
          readyManifest({ "/": { modules: [], css: [] }, "/chat": { modules: [], css: [] } }),
        ),
    });

    await assertRejects(
      () =>
        waitForReleaseAssetManifest(controlPlane, PROJECT_SLUG, "release-1", {
          expectedRoutes: ["/", "/chat"],
          serverOnlyRoutes: new Set(["/"]),
          pollIntervalMs: 100,
          timeoutMs: 100,
        }),
      Error,
      "Missing routes: /chat.",
    );
  });

  it("accepts empty manifests when no page routes are expected", async () => {
    const base = readyManifest({});
    const controlPlane = helperControlPlane({
      getReleaseAssetManifest: () =>
        Promise.resolve({ ...base, manifest: { ...base.manifest!, modules: {} } }),
    });

    const result = await waitForReleaseAssetManifest(controlPlane, PROJECT_SLUG, "release-1", {
      expectedRoutes: [],
      pollIntervalMs: 100,
      timeoutMs: 100,
    });

    assertEquals(result.state, "ready", "module-less apps deploy without page routes");
  });
});

describe("deployment routing convergence", () => {
  it("does not warn when routing convergence is fully acknowledged", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.deploymentRoutingConvergence = {
        status: "converged",
        acknowledged: 2,
        recipients: 2,
      };
      const warnings: string[] = [];
      try {
        const outcome = await executeApply(projectDir, controlPlane, {
          onEvent(event) {
            if (event.kind === "warning") warnings.push(event.code);
          },
        });

        assertEquals(outcome.kind, "deployed");
        assertEquals(warnings, [], "acknowledged convergence must not warn");
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("keeps compatibility with API versions that omit routing convergence", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.deploymentRoutingConvergence = undefined;
      const warnings: string[] = [];
      try {
        const outcome = await executeApply(projectDir, controlPlane, {
          onEvent(event) {
            if (event.kind === "warning") warnings.push(event.code);
          },
        });

        assertEquals(outcome.kind, "deployed");
        assertEquals(warnings, [], "missing convergence data must not warn");
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });
});

describe("unroutable hosted environment names", () => {
  /**
   * Live infrastructure only routes `{slug}.{preview|staging|production}.veryfront.com`.
   * Any other label either has no wildcard certificate at all (TLS handshake failure)
   * or resolves to a proxy that answers
   * `404 {"error":"No project configured for domain: ..."}` — both of which the
   * readiness poller treats as transient and retries until the timeout expires.
   */
  function hostedNotFound() {
    return new Response(
      JSON.stringify({ error: "No project configured for domain", status: 404 }),
      { status: 404, headers: { "content-type": "application/json" } },
    );
  }

  /** Matches on the parsed host, so a control-plane URL can never be mistaken for one. */
  function isHostedEnvironmentRequest(input: string | URL | Request): boolean {
    const url = input instanceof Request ? input.url : String(input);
    try {
      return new URL(url).hostname.endsWith(".veryfront.com");
    } catch {
      return false;
    }
  }

  it("rejects a user-created environment name before creating a release", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.environmentDomains = [];
      try {
        const error = await expectDeployError(() =>
          withFetchStub(
            (input) => isHostedEnvironmentRequest(input) ? hostedNotFound() : new Response("ready"),
            () =>
              createDeployment(controlPlane).execute({
                projectDir,
                environment: "development",
                mode: "apply",
                source: { kind: "already-pushed" },
              }),
          )
        );

        const message = (error as Error).message;
        assertStringIncludes(message, "development");
        assertStringIncludes(message, "preview");
        assertStringIncludes(message, "staging");
        assertStringIncludes(message, "production");
        assertEquals(
          controlPlane.createdReleases,
          [],
          "an unroutable environment must be rejected before any release is created",
        );
        assertEquals(
          controlPlane.createdDeployments,
          [],
          "an unroutable environment must be rejected before any deployment is created",
        );
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("does not spend the readiness timeout on a guaranteed failure", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.environmentDomains = [];
      let probes = 0;
      try {
        await expectDeployError(() =>
          withFetchStub(
            (input) => {
              if (isHostedEnvironmentRequest(input)) {
                probes++;
                return hostedNotFound();
              }
              return new Response("ready");
            },
            () =>
              createDeployment(controlPlane).execute({
                projectDir,
                environment: "qa",
                mode: "apply",
                source: { kind: "already-pushed" },
              }),
          )
        );

        assertEquals(probes, 0, "no readiness probe may be sent to an unroutable host");
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("omits the canonical companion probe for a protected custom-domain environment", async () => {
    const probed: string[] = [];

    await withMockFetch(
      (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        probed.push(request.url);
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: "https://veryfront.com/sign-in" },
          }),
        );
      },
      () =>
        waitForEnvironmentReady({
          projectId: "11111111-1111-4111-8111-111111111111",
          projectSlug: "my-project",
          environmentId: "22222222-2222-4222-8222-222222222222",
          environmentName: "development",
          url: "https://dev.example.com",
          protected: true,
          apiToken: "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ1XzEifQ.test-signature",
        }, { pollIntervalMs: 1, timeoutMs: 1_000 }),
    );

    assertEquals(
      probed,
      ["https://dev.example.com/"],
      "the custom domain answered; no unroutable canonical host may be probed",
    );
  });

  /**
   * An API-only, agent-only or otherwise page-less project. `readinessRoute` is
   * null for it, so `buildEnvironmentReadinessProbes` yields nothing and the
   * deploy never asks the platform for a hosted address — which is why the name
   * check must not apply to it.
   */
  const SERVER_ONLY_CONTENT = "export const handler = () => new Response('ok');\n";

  async function createPushedPagelessProject(): Promise<{
    projectDir: string;
    files: DeployReleaseFile[];
  }> {
    const projectDir = await Deno.makeTempDir();
    await Deno.mkdir(`${projectDir}/server`, { recursive: true });
    await Deno.writeTextFile(`${projectDir}/veryfront.json`, projectConfigText());
    await Deno.writeTextFile(`${projectDir}/server/handler.ts`, SERVER_ONLY_CONTENT);
    const commitSha = await commitProject(projectDir);
    const files: DeployReleaseFile[] = [
      { path: "server/handler.ts", content: SERVER_ONLY_CONTENT },
      { path: "veryfront.json", content: projectConfigText() },
    ];
    await writePushReceipt(projectDir, {
      controlPlane: CONTROL_PLANE,
      projectId: PROJECT_ID,
      projectSlug: PROJECT_SLUG,
      branch: "main",
      commitSha,
      sourceDigest: await computeSourceDigest(files),
      clean: true,
    });
    return { projectDir, files };
  }

  it("still deploys a page-less project to an environment with no hosted address", async () => {
    await withDeployEnv(async () => {
      const { projectDir, files } = await createPushedPagelessProject();
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.environmentDomains = [];
      controlPlane.releaseFiles = files;
      controlPlane.manifestResponses = [readyManifest({})];
      let probes = 0;
      try {
        const outcome = await withFetchStub(
          (input) => {
            if (isHostedEnvironmentRequest(input)) {
              probes++;
              return hostedNotFound();
            }
            return new Response("ready");
          },
          () =>
            createDeployment(controlPlane).execute({
              projectDir,
              environment: "development",
              mode: "apply",
              source: { kind: "already-pushed" },
            }),
        );

        assertEquals(
          outcome.kind,
          "deployed",
          "a deploy that never probes a hosted address does not depend on the environment name",
        );
        assertEquals(probes, 0, "a page-less deploy sends no readiness probe");
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });

  it("still deploys an unroutable environment name that has a custom domain", async () => {
    await withDeployEnv(async () => {
      const { projectDir } = await createPushedProject();
      const controlPlane = new InMemoryDeployControlPlane();
      controlPlane.environmentDomains = ["https://dev.example.com"];
      try {
        const outcome = await withFetchStub(
          () => new Response("ready"),
          () =>
            createDeployment(controlPlane).execute({
              projectDir,
              environment: "development",
              mode: "apply",
              source: { kind: "already-pushed" },
            }),
        );

        assertEquals(
          outcome.kind,
          "deployed",
          "a custom domain makes the environment name irrelevant to routing",
        );
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  });
});
