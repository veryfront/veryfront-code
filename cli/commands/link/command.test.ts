import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { VeryfrontError } from "veryfront/errors";
import type { EnvironmentConfig } from "veryfront/config";
import type { ProjectReferenceSource, ResolvedConfigDetails } from "#cli/shared/config";
import { COMMANDS } from "../../help/command-definitions.ts";
import type { ProjectLinkFiles } from "../../shared/project-relink.ts";
import { linkCommand, type LinkDependencies, parseLinkArgs } from "./command.ts";
import { handleLinkCommand } from "./handler.ts";

const API_URL = "https://api.link.test";
const ENV = {} as EnvironmentConfig;

/** Config resolution that reports `source` as where the project reference came from. */
function resolvedFrom(source: ProjectReferenceSource): LinkDependencies["resolveConfig"] {
  const details: ResolvedConfigDetails = {
    config: { apiUrl: API_URL, apiToken: "<TOKEN>", projectSlug: "gone-app" },
    projectReferenceSource: source,
  };
  return () => Promise.resolve(details);
}

function memoryFiles() {
  const writes: unknown[] = [];
  const files: ProjectLinkFiles = {
    readLink: () => Promise.resolve(null),
    writeLink: (_dir, value) => {
      writes.push(value);
      return Promise.resolve({ version: 1, ...value });
    },
    clearLink: () => Promise.resolve(),
    retargetSharedAssociation: () => Promise.resolve(() => Promise.resolve()),
    readSharedSlug: () => Promise.resolve(null),
    resolveRemainingReference: () => Promise.resolve(null),
    clearPushReceipt: () => Promise.resolve(),
  };
  return { files, writes };
}

/** The control plane as the signed-in account sees it: only `live-app` exists. */
const accountFetch = ((input: string | URL | Request, init?: RequestInit) => {
  const request = input instanceof Request ? input : new Request(input, init);
  const url = new URL(request.url);
  if (url.pathname === "/projects/live-app") {
    return Promise.resolve(Response.json({ id: "project-live", slug: "live-app" }));
  }
  return Promise.resolve(Response.json({ error: "Project not found" }, { status: 404 }));
}) as typeof fetch;

describe("linkCommand", () => {
  it("is a registered command that takes the slug as its argument", () => {
    assertEquals(COMMANDS.link?.name, "link");
    const parsed = parseLinkArgs({ _: ["link", "live-app"] });
    assertEquals(parsed.success && parsed.data.projectSlug, "live-app");
  });

  it("refuses a missing slug before resolving anything", async () => {
    let resolved = false;
    const error = await assertRejects(
      () =>
        linkCommand({ projectDir: "/project", projectSlug: "  " }, ENV, accountFetch, {
          resolveConfig: () => {
            resolved = true;
            return Promise.reject(new Error("unexpected resolve"));
          },
        }),
      VeryfrontError,
    ) as VeryfrontError;

    assertEquals(error.slug, "invalid-argument");
    assertEquals(resolved, false);
  });

  for (
    const source of [
      { kind: "local-link", name: ".veryfront/project.json" },
      { kind: "inferred", name: "project files" },
      { kind: "json-config", name: "veryfront.json", mirrorsLocalLink: true },
    ] satisfies ProjectReferenceSource[]
  ) {
    it(`links when the reference comes from ${source.kind}`, async () => {
      const { files, writes } = memoryFiles();
      const result = await linkCommand(
        { projectDir: "/project", projectSlug: "live-app" },
        ENV,
        accountFetch,
        { resolveConfig: resolvedFrom(source), files },
      );

      assertEquals(result, {
        projectId: "project-live",
        projectSlug: "live-app",
        linkFile: ".veryfront/project.json",
      });
      assertEquals(writes, [{
        controlPlane: API_URL,
        projectId: "project-live",
        projectSlug: "live-app",
        requiresPush: true,
      }]);
    });
  }

  for (
    const source of [
      { kind: "json-config", name: "veryfront.json" },
      { kind: "module-config", name: "veryfront.config.ts" },
      { kind: "environment", name: "environment configuration" },
      { kind: "tenant-environment", name: "VERYFRONT_PROJECT_ID" },
    ] satisfies ProjectReferenceSource[]
  ) {
    it(`refuses when ${source.name} names the project`, async () => {
      const { files, writes } = memoryFiles();
      const error = await assertRejects(
        () =>
          linkCommand({ projectDir: "/project", projectSlug: "live-app" }, ENV, accountFetch, {
            resolveConfig: resolvedFrom(source),
            files,
          }),
        VeryfrontError,
      ) as VeryfrontError;

      assertEquals(error.slug, "invalid-argument");
      assertStringIncludes(error.detail ?? "", source.name);
      assertEquals(writes, []);
    });
  }
});

describe("handleLinkCommand", () => {
  const originalLog = console.log;
  const originalInfo = console.info;
  let printed: string[] = [];

  beforeEach(() => {
    printed = [];
    console.log = (...args: unknown[]) => printed.push(args.join(" "));
    console.info = (...args: unknown[]) => printed.push(args.join(" "));
  });

  afterEach(() => {
    console.log = originalLog;
    console.info = originalInfo;
  });

  it("links the parsed slug and names veryfront push as the next step", async () => {
    const received: unknown[] = [];
    await handleLinkCommand({ _: ["link", "live-app"] }, (options) => {
      received.push(options.projectSlug);
      return Promise.resolve({
        projectId: "project-live",
        projectSlug: "live-app",
        linkFile: ".veryfront/project.json",
      });
    });

    assertEquals(received, ["live-app"]);
    assertStringIncludes(printed.join("\n"), "veryfront push");
  });
});
