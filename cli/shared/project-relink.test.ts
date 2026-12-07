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
  unlinkUnreadableProjectLink,
} from "./project-relink.ts";

const API_URL = "https://api.relink.test";

const OLD_LINK: ProjectLink = {
  version: 1,
  controlPlane: API_URL,
  projectId: "project-gone",
  projectSlug: "gone-app",
};

/** Link files held in memory, recording every write in order. */
function memoryFiles(
  link: ProjectLink | null,
  failures: { writeLink?: Error; clearLink?: Error; restore?: Error } = {},
  sharedSlugAfter: string | null = null,
) {
  const calls: string[] = [];
  const files: ProjectLinkFiles = {
    readLink: () => Promise.resolve(link),
    writeLink: (_dir, value) => {
      calls.push(`write-link ${JSON.stringify(value)}`);
      if (failures.writeLink) return Promise.reject(failures.writeLink);
      return Promise.resolve({ version: 1, ...value });
    },
    clearLink: () => {
      calls.push("clear-link");
      if (failures.clearLink) return Promise.reject(failures.clearLink);
      return Promise.resolve();
    },
    retargetSharedAssociation: (_dir, from, to, apiUrl) => {
      calls.push(`retarget ${from} -> ${to}${apiUrl ? ` at ${apiUrl}` : ""}`);
      return Promise.resolve(() => {
        calls.push("restore veryfront.json");
        return failures.restore ? Promise.reject(failures.restore) : Promise.resolve();
      });
    },
    readSharedSlug: () => {
      calls.push("read-shared-slug");
      return Promise.resolve(sharedSlugAfter);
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
      `retarget gone-app -> live-app at ${API_URL}`,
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

  it("moves a veryfront.json slug the link held before a rename", async () => {
    const renamed = { ...OLD_LINK, previousProjectSlugs: ["older-app"] };
    const linking = memoryFiles(renamed);
    await linkProjectDirectory({
      projectDir: "/project",
      apiUrl: API_URL,
      client: client(() => Promise.resolve({ id: "project-live", slug: "live-app" })).client,
      reference: "live-app",
      files: linking.files,
    });
    assertEquals(linking.calls[0], `retarget gone-app,older-app -> live-app at ${API_URL}`);

    const unlinking = memoryFiles(renamed);
    await unlinkProjectDirectory("/project", unlinking.files);
    assertEquals(unlinking.calls[0], "retarget gone-app,older-app -> null");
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

describe("relink rollback", () => {
  const lookup = () => client(() => Promise.resolve({ id: "project-live", slug: "live-app" }));

  it("puts veryfront.json back when the link cannot be written", async () => {
    const failure = new Error("read-only .veryfront");
    const { files, calls } = memoryFiles(OLD_LINK, { writeLink: failure });

    const error = await assertRejects(() =>
      linkProjectDirectory({
        projectDir: "/project",
        apiUrl: API_URL,
        client: lookup().client,
        reference: "live-app",
        files,
      })
    );

    assertEquals(error, failure);
    assertEquals(calls[0], `retarget gone-app -> live-app at ${API_URL}`);
    assertEquals(calls.at(-1), "restore veryfront.json");
  });

  it("reports both failures when veryfront.json cannot be put back either", async () => {
    const { files } = memoryFiles(OLD_LINK, {
      writeLink: new Error("read-only .veryfront"),
      restore: new Error("read-only veryfront.json"),
    });

    const error = await assertRejects(
      () =>
        linkProjectDirectory({
          projectDir: "/project",
          apiUrl: API_URL,
          client: lookup().client,
          reference: "live-app",
          files,
        }),
      AggregateError,
    ) as AggregateError;

    assertEquals(error.errors.map((item: Error) => item.message), [
      "read-only .veryfront",
      "read-only veryfront.json",
    ]);
  });

  it("puts veryfront.json back when the link cannot be removed", async () => {
    const failure = new Error("read-only .veryfront");
    const { files, calls } = memoryFiles(OLD_LINK, { clearLink: failure });

    const error = await assertRejects(() => unlinkProjectDirectory("/project", files));

    assertEquals(error, failure);
    assertEquals(calls, ["retarget gone-app -> null", "clear-link", "restore veryfront.json"]);
  });
});

describe("unlinkProjectDirectory", () => {
  it("removes the mirrored slug, then the link, then the receipt", async () => {
    const { files, calls } = memoryFiles(OLD_LINK);
    assertEquals(await unlinkProjectDirectory("/project", files), { keptProjectSlug: null });
    assertEquals(calls, [
      "retarget gone-app -> null",
      "clear-link",
      "read-shared-slug",
      "clear-receipt",
    ]);
  });

  it("clears the link and receipt when there is no link to read", async () => {
    const { files, calls } = memoryFiles(null);
    await unlinkProjectDirectory("/project", files);
    assertEquals(calls, ["clear-link", "read-shared-slug", "clear-receipt"]);
  });

  it("keeps the receipt while veryfront.json still names a project", async () => {
    const { files, calls } = memoryFiles(OLD_LINK, {}, "other-app");
    assertEquals(await unlinkProjectDirectory("/project", files), {
      keptProjectSlug: "other-app",
    });
    assertEquals(calls, ["retarget gone-app -> null", "clear-link", "read-shared-slug"]);
  });
});

describe("unlinkUnreadableProjectLink", () => {
  it("reads veryfront.json before removing the link, and keeps the receipt with its slug", async () => {
    const { files, calls } = memoryFiles(null, {}, "gone-app");
    assertEquals(await unlinkUnreadableProjectLink("/project", files), {
      keptProjectSlug: "gone-app",
    });
    assertEquals(calls, ["read-shared-slug", "clear-link", "read-shared-slug"]);
  });

  it("removes the receipt when veryfront.json names no project", async () => {
    const { files, calls } = memoryFiles(null);
    assertEquals(await unlinkUnreadableProjectLink("/project", files), { keptProjectSlug: null });
    assertEquals(calls, ["read-shared-slug", "clear-link", "read-shared-slug", "clear-receipt"]);
  });
});

describe("describeRelinkNextStep", () => {
  it("names veryfront push before veryfront up", () => {
    const text = describeRelinkNextStep("live-app");
    assertStringIncludes(text, "veryfront push");
    assertEquals(text.indexOf("veryfront push") < text.indexOf("veryfront up"), true);
  });
});
