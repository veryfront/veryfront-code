import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { DEPLOYMENT_ERROR, VeryfrontError } from "veryfront/errors";
import type { ProjectLink } from "./project-link.ts";
import {
  describeRelinkNextStep,
  linkProjectDirectory,
  type ProjectLinkFiles,
  unlinkProjectDirectory,
} from "./project-relink.ts";

const API_URL = "https://api.relink.test";

const OLD_LINK: ProjectLink = {
  version: 1,
  controlPlane: API_URL,
  projectId: "project-gone",
  projectSlug: "gone-app",
};

/** Link files held in memory, recording every write in order. */
function memoryFiles(link: ProjectLink | null) {
  const calls: string[] = [];
  const files: ProjectLinkFiles = {
    readLink: () => Promise.resolve(link),
    writeLink: (_dir, value) => {
      calls.push(`write-link ${JSON.stringify(value)}`);
      return Promise.resolve({ version: 1, ...value });
    },
    clearLink: () => {
      calls.push("clear-link");
      return Promise.resolve();
    },
    retargetSharedAssociation: (_dir, from, to) => {
      calls.push(`retarget ${from} -> ${to}`);
      return Promise.resolve();
    },
    clearPushReceipt: () => {
      calls.push("clear-receipt");
      return Promise.resolve();
    },
  };
  return { files, calls };
}

/** An API client that answers project lookups with `respond`. */
function client(respond: (path: string) => Promise<unknown>) {
  const paths: string[] = [];
  return {
    paths,
    client: {
      get: <T>(path: string): Promise<T> => {
        paths.push(path);
        return respond(path) as Promise<T>;
      },
    },
  };
}

function statusError(status: number): Error {
  return Object.assign(new Error(`API request failed: ${status}`), { status });
}

describe("linkProjectDirectory", () => {
  it("links an existing project, marks the link and moves the mirrored slug", async () => {
    const { files, calls } = memoryFiles(OLD_LINK);
    const api = client(() => Promise.resolve({ id: "project-live", slug: "live-app" }));

    const project = await linkProjectDirectory({
      projectDir: "/project",
      apiUrl: API_URL,
      client: api.client,
      reference: " live-app ",
      files,
    });

    assertEquals(project, { id: "project-live", slug: "live-app" });
    assertEquals(api.paths, ["/projects/live-app"]);
    assertEquals(calls, [
      "retarget gone-app -> live-app",
      `write-link ${
        JSON.stringify({
          controlPlane: API_URL,
          projectId: "project-live",
          projectSlug: "live-app",
          requiresPush: true,
        })
      }`,
    ]);
  });

  it("writes only the link when the directory had none", async () => {
    const { files, calls } = memoryFiles(null);
    const api = client(() => Promise.resolve({ id: "project-live", slug: "live-app" }));

    await linkProjectDirectory({
      projectDir: "/project",
      apiUrl: API_URL,
      client: api.client,
      reference: "live-app",
      files,
    });

    assertEquals(calls.length, 1);
    assertStringIncludes(calls[0] ?? "", "write-link");
  });

  it("refuses a reference that is not a slug before calling the API", async () => {
    const { files, calls } = memoryFiles(OLD_LINK);
    const api = client(() => Promise.reject(new Error("unexpected lookup")));

    const error = await assertRejects(
      () =>
        linkProjectDirectory({
          projectDir: "/project",
          apiUrl: API_URL,
          client: api.client,
          reference: "../other",
          files,
        }),
      VeryfrontError,
    ) as VeryfrontError;

    assertEquals(error.slug, "invalid-argument");
    assertEquals(api.paths, []);
    assertEquals(calls, []);
  });

  it("reports a project the account cannot see as not found and writes nothing", async () => {
    const { files, calls } = memoryFiles(OLD_LINK);
    const api = client(() => Promise.reject(statusError(404)));

    const error = await assertRejects(
      () =>
        linkProjectDirectory({
          projectDir: "/project",
          apiUrl: API_URL,
          client: api.client,
          reference: "someone-elses-app",
          files,
        }),
      VeryfrontError,
    ) as VeryfrontError;

    assertEquals(error.slug, "resource-not-found");
    assertStringIncludes(error.detail ?? "", "someone-elses-app");
    assertEquals(calls, []);
  });

  it("passes other lookup failures through unchanged", async () => {
    for (const failure of [statusError(500), DEPLOYMENT_ERROR.create({ detail: "down" })]) {
      const { files, calls } = memoryFiles(OLD_LINK);
      const api = client(() => Promise.reject(failure));

      const error = await assertRejects(() =>
        linkProjectDirectory({
          projectDir: "/project",
          apiUrl: API_URL,
          client: api.client,
          reference: "live-app",
          files,
        })
      );

      assertEquals(error, failure);
      assertEquals(calls, []);
    }
  });

  it("refuses an incomplete project response and writes nothing", async () => {
    for (const response of [{ id: "", slug: "live-app" }, { id: "project-live" }, null]) {
      const { files, calls } = memoryFiles(OLD_LINK);
      const api = client(() => Promise.resolve(response));

      await assertRejects(
        () =>
          linkProjectDirectory({
            projectDir: "/project",
            apiUrl: API_URL,
            client: api.client,
            reference: "live-app",
            files,
          }),
        Error,
        "incomplete project",
      );
      assertEquals(calls, []);
    }
  });
});

describe("unlinkProjectDirectory", () => {
  it("removes the mirrored slug, then the link, then the receipt", async () => {
    const { files, calls } = memoryFiles(OLD_LINK);
    await unlinkProjectDirectory("/project", files);
    assertEquals(calls, ["retarget gone-app -> null", "clear-link", "clear-receipt"]);
  });

  it("clears the link and receipt when there is no link to read", async () => {
    const { files, calls } = memoryFiles(null);
    await unlinkProjectDirectory("/project", files);
    assertEquals(calls, ["clear-link", "clear-receipt"]);
  });
});

describe("describeRelinkNextStep", () => {
  it("names veryfront push before veryfront up", () => {
    const text = describeRelinkNextStep("live-app");
    assertStringIncludes(text, "veryfront push");
    assertEquals(text.indexOf("veryfront push") < text.indexOf("veryfront up"), true);
  });
});
