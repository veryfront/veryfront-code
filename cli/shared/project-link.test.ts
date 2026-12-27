import "#veryfront/schemas/_test-setup.ts";

import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { stub } from "#std/testing/mock";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { join } from "veryfront/internal/platform/path";
import {
  clearProjectLink,
  InvalidProjectLinkError,
  type ProjectLink,
  projectLinkTargetsControlPlane,
  readProjectLink,
  readProjectLinkForControlPlane,
  readSharedProjectSlug,
  retargetSharedProjectAssociation,
  saveSharedProjectAssociation,
  writeProjectLink,
} from "./project-link.ts";

import { setJsonMode } from "./json-output.ts";

const LINK: Omit<ProjectLink, "version"> = {
  controlPlane: "https://api.veryfront.com/control-plane/",
  projectId: "550e8400-e29b-41d4-a716-446655440000",
  projectSlug: "veryfront-ops-agent",
};

async function withTempProject(
  fn: (projectDir: string) => Promise<void>,
): Promise<void> {
  const projectDir = await Deno.makeTempDir();
  try {
    await fn(projectDir);
  } finally {
    await Deno.remove(projectDir, { recursive: true });
  }
}

async function writeRawProjectLink(projectDir: string, value: unknown): Promise<void> {
  await Deno.mkdir(join(projectDir, ".veryfront"), { recursive: true });
  const content = typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`;
  await Deno.writeTextFile(join(projectDir, ".veryfront", "project.json"), content);
}

describe("project link persistence", () => {
  it("round-trips a normalized project link in the ignored Veryfront directory", async () => {
    await withTempProject(async (projectDir) => {
      const written = await writeProjectLink(projectDir, LINK);

      assertEquals(written, {
        version: 1,
        ...LINK,
        controlPlane: "https://api.veryfront.com/control-plane",
      });
      assertEquals(await readProjectLink(projectDir), written);
    });
  });

  it("rejects a malformed project link file with relink guidance", async () => {
    await withTempProject(async (projectDir) => {
      await writeRawProjectLink(projectDir, "{not json");

      const error = await assertRejects(
        () => readProjectLink(projectDir),
        Error,
        ".veryfront/project.json",
      );
      assertEquals(String(error).includes(projectDir), false);
      await assertRejects(
        () => readProjectLink(projectDir),
        Error,
        "run veryfront unlink to remove it",
      );
    });
  });

  it("rejects an unsupported project link version with relink guidance", async () => {
    await withTempProject(async (projectDir) => {
      await writeRawProjectLink(projectDir, {
        version: 2,
        controlPlane: "https://api.veryfront.com",
        projectId: LINK.projectId,
        projectSlug: LINK.projectSlug,
      });

      await assertRejects(
        () => readProjectLink(projectDir),
        Error,
        ".veryfront/project.json",
      );
      await assertRejects(
        () => readProjectLink(projectDir),
        Error,
        "run veryfront unlink to remove it",
      );
    });
  });

  it("rejects empty identities and invalid control-plane URLs", async () => {
    const invalidLinks = [
      { ...LINK, controlPlane: "" },
      { ...LINK, controlPlane: "not-a-url" },
      { ...LINK, projectId: "" },
      { ...LINK, projectId: "   " },
      { ...LINK, projectSlug: "" },
      { ...LINK, projectSlug: "   " },
    ];

    await withTempProject(async (projectDir) => {
      for (const link of invalidLinks) {
        await writeRawProjectLink(projectDir, { version: 1, ...link });

        await assertRejects(
          () => readProjectLink(projectDir),
          Error,
          "run veryfront unlink to remove it",
        );
      }
    });
  });

  it("rejects another control plane without exposing the project directory", async () => {
    await withTempProject(async (projectDir) => {
      await writeProjectLink(projectDir, LINK);

      const error = await assertRejects(
        () => readProjectLinkForControlPlane(projectDir, "https://other.example.test"),
        Error,
        ".veryfront/project.json",
      );

      assertEquals(String(error).includes(projectDir), false);
    });
  });

  it("returns null for a missing project link file", async () => {
    await withTempProject(async (projectDir) => {
      assertEquals(await readProjectLink(projectDir), null);
    });
  });

  it("rejects an existing project link that cannot be read", async () => {
    if (Deno.build.os === "windows") return;

    await withTempProject(async (projectDir) => {
      await writeRawProjectLink(projectDir, { version: 1, ...LINK });
      const path = join(projectDir, ".veryfront", "project.json");
      await Deno.chmod(path, 0);
      try {
        await assertRejects(
          () => readProjectLink(projectDir),
          Error,
          ".veryfront/project.json",
        );
      } finally {
        await Deno.chmod(path, 0o600);
      }
    });
  });

  it("rejects a symlinked Veryfront directory without touching its target", async () => {
    if (Deno.build.os === "windows") return;

    const projectDir = await Deno.makeTempDir();
    const externalDir = await Deno.makeTempDir();
    const externalProjectLink = join(externalDir, "project.json");
    try {
      await Deno.writeTextFile(externalProjectLink, "sentinel\n");
      await Deno.symlink(externalDir, join(projectDir, ".veryfront"));

      for (
        const operation of [
          () => readProjectLink(projectDir),
          () => clearProjectLink(projectDir),
          () => writeProjectLink(projectDir, LINK),
        ]
      ) {
        await assertRejects(operation, Error, "through a symbolic link");
      }
      assertEquals(await Deno.readTextFile(externalProjectLink), "sentinel\n");
    } finally {
      await Deno.remove(projectDir, { recursive: true });
      await Deno.remove(externalDir, { recursive: true });
    }
  });

  it("rejects a symlinked project link file without touching its target", async () => {
    if (Deno.build.os === "windows") return;

    const projectDir = await Deno.makeTempDir();
    const externalDir = await Deno.makeTempDir();
    const externalProjectLink = join(externalDir, "project.json");
    try {
      await Deno.mkdir(join(projectDir, ".veryfront"));
      await Deno.writeTextFile(externalProjectLink, "sentinel\n");
      await Deno.symlink(externalProjectLink, join(projectDir, ".veryfront", "project.json"));

      for (
        const operation of [
          () => readProjectLink(projectDir),
          () => clearProjectLink(projectDir),
          () => writeProjectLink(projectDir, LINK),
        ]
      ) {
        await assertRejects(operation, Error, "Remove the link");
      }
      assertEquals(await Deno.readTextFile(externalProjectLink), "sentinel\n");
    } finally {
      await Deno.remove(projectDir, { recursive: true });
      await Deno.remove(externalDir, { recursive: true });
    }
  });

  it("atomically replaces an existing project link", async () => {
    await withTempProject(async (projectDir) => {
      await writeRawProjectLink(projectDir, {
        version: 1,
        controlPlane: "https://old.example.com",
        projectId: "old-project",
        projectSlug: "old-slug",
        staleField: true,
      });

      const written = await writeProjectLink(projectDir, LINK);

      assertEquals(await readProjectLink(projectDir), written);
      const entries = [];
      for await (const entry of Deno.readDir(join(projectDir, ".veryfront"))) {
        entries.push(entry.name);
      }
      assertEquals(entries.sort(), ["project.json"]);
    });
  });

  it("clears an existing project link", async () => {
    await withTempProject(async (projectDir) => {
      await writeProjectLink(projectDir, LINK);

      await clearProjectLink(projectDir);

      assertEquals(await readProjectLink(projectDir), null);
    });
  });
});

Deno.test("shared association preserves restrictive existing file permissions", async () => {
  if (Deno.build.os === "windows") return;
  await withTempProject(async (dir) => {
    const path = join(dir, "veryfront.json");
    await Deno.writeTextFile(path, JSON.stringify({ apiToken: "private-token" }), { mode: 0o600 });
    await saveSharedProjectAssociation(dir, "linked-project", "https://api.veryfront.com");
    assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);
    assertEquals(JSON.parse(await Deno.readTextFile(path)).apiToken, "private-token");
  });
});

Deno.test("shared association warns about legacy credentials without exposing or removing them", async () => {
  await withTempProject(async (dir) => {
    const path = join(dir, "veryfront.json");
    await Deno.writeTextFile(path, JSON.stringify({ apiToken: "private-token", port: 3551 }));
    const warnings: string[] = [];
    using _warning = stub(console, "warn", (...args: unknown[]) => warnings.push(args.join(" ")));
    await saveSharedProjectAssociation(dir, "linked-project");
    assertEquals(warnings.length, 1);
    assertEquals(warnings[0]!.includes("veryfront login"), true);
    assertEquals(warnings[0]!.includes("before committing"), true);
    assertEquals(warnings[0]!.includes("private-token"), false);
    assertEquals(JSON.parse(await Deno.readTextFile(path)), {
      apiToken: "private-token",
      port: 3551,
      projectSlug: "linked-project",
    });
  });
});

Deno.test("unchanged shared association preserves the original file bytes", async () => {
  await withTempProject(async (dir) => {
    const path = join(dir, "veryfront.json");
    const original =
      '{"projectSlug":"linked-project", "apiUrl":"https://api.veryfront.com", "port":3551}\n';
    await Deno.writeTextFile(path, original);
    await saveSharedProjectAssociation(dir, "linked-project", "https://api.veryfront.com");
    assertEquals(await Deno.readTextFile(path), original);
  });
});

Deno.test("legacy association warnings preserve JSON command output", async () => {
  await withTempProject(async (dir) => {
    await Deno.writeTextFile(
      join(dir, "veryfront.json"),
      JSON.stringify({ apiToken: "private-token" }),
    );
    const warnings: unknown[] = [];
    using _warning = stub(console, "warn", (...args: unknown[]) => warnings.push(args));
    setJsonMode(true);
    try {
      await saveSharedProjectAssociation(dir, "linked-project");
      assertEquals(warnings.length, 0);
    } finally {
      setJsonMode(false);
    }
  });
});

Deno.test("unchanged shared association preserves bytes without attempting a write", async () => {
  await withTempProject(async (dir) => {
    const path = join(dir, "veryfront.json");
    const original =
      '{ "projectSlug":"linked-project", "apiUrl":"https://api.veryfront.com", "port":3551 }';
    await Deno.writeTextFile(path, original);
    using _write = stub(Deno, "writeTextFile", () => Promise.reject(new Error("read-only source")));
    await saveSharedProjectAssociation(dir, "linked-project", "https://api.veryfront.com");
    assertEquals(await Deno.readTextFile(path), original);
  });
});

describe("project link push guard", () => {
  it("round-trips the requiresPush mark and rejects any other value", async () => {
    await withTempProject(async (projectDir) => {
      await writeProjectLink(projectDir, { ...LINK, requiresPush: true });
      assertEquals((await readProjectLink(projectDir))?.requiresPush, true);

      await writeRawProjectLink(projectDir, { version: 1, ...LINK, requiresPush: false });
      await assertRejects(() => readProjectLink(projectDir), Error, "could not read");
    });
  });

  it("keeps the mark when the same project's link is rewritten", async () => {
    await withTempProject(async (projectDir) => {
      await writeProjectLink(projectDir, { ...LINK, requiresPush: true });
      const renamed = await writeProjectLink(projectDir, {
        ...LINK,
        projectSlug: "renamed-agent",
        previousProjectSlugs: [LINK.projectSlug],
      });
      assertEquals(renamed.requiresPush, true);
      assertEquals((await readProjectLink(projectDir))?.requiresPush, true);
    });
  });

  it("drops the mark when the link moves to another project", async () => {
    await withTempProject(async (projectDir) => {
      await writeProjectLink(projectDir, { ...LINK, requiresPush: true });
      await writeProjectLink(projectDir, { ...LINK, projectId: "other-project" });
      assertEquals((await readProjectLink(projectDir))?.requiresPush, undefined);
    });
  });

  it("compares control planes after normalization", () => {
    const link: ProjectLink = { version: 1, ...LINK };
    assertEquals(
      projectLinkTargetsControlPlane(link, "https://api.veryfront.com/control-plane"),
      true,
    );
    assertEquals(projectLinkTargetsControlPlane(link, "https://api.other.test"), false);
    assertEquals(projectLinkTargetsControlPlane(link, "not a url"), false);
  });
});

describe("project link account", () => {
  it("records the account and keeps it when the same project's link is rewritten", async () => {
    await withTempProject(async (projectDir) => {
      await writeProjectLink(projectDir, { ...LINK, accountId: "account-a" });
      const rewritten = await writeProjectLink(projectDir, { ...LINK, projectSlug: "renamed" });
      assertEquals(rewritten.accountId, "account-a");

      const replaced = await writeProjectLink(projectDir, { ...LINK, accountId: "account-b" });
      assertEquals(replaced.accountId, "account-b");
    });
  });

  it("drops the account when the link moves to another project", async () => {
    await withTempProject(async (projectDir) => {
      await writeProjectLink(projectDir, { ...LINK, accountId: "account-a" });
      const moved = await writeProjectLink(projectDir, { ...LINK, projectId: "other-project" });
      assertEquals(moved.accountId, undefined);
    });
  });

  it("refuses a link whose account is not a non-empty string", async () => {
    await withTempProject(async (projectDir) => {
      await writeRawProjectLink(projectDir, { version: 1, ...LINK, accountId: " " });
      await assertRejects(() => readProjectLink(projectDir), InvalidProjectLinkError);
    });
  });
});

describe("readSharedProjectSlug", () => {
  it("returns null without a veryfront.json or a projectSlug in it", async () => {
    await withTempProject(async (projectDir) => {
      assertEquals(await readSharedProjectSlug(projectDir), null);
      await Deno.writeTextFile(join(projectDir, "veryfront.json"), '{ "projectSlug": "  " }');
      assertEquals(await readSharedProjectSlug(projectDir), null);
    });
  });

  it("returns the projectSlug veryfront.json names", async () => {
    await withTempProject(async (projectDir) => {
      await Deno.writeTextFile(join(projectDir, "veryfront.json"), '{ "projectSlug": "my-app" }');
      assertEquals(await readSharedProjectSlug(projectDir), "my-app");
    });
  });

  it("refuses a veryfront.json it cannot read, since it may still name a project", async () => {
    await withTempProject(async (projectDir) => {
      const path = join(projectDir, "veryfront.json");
      await Deno.writeTextFile(path, "[]");
      await assertRejects(() => readSharedProjectSlug(projectDir), Error, "JSON object");

      await Deno.writeTextFile(path, "{ not json");
      await assertRejects(() => readSharedProjectSlug(projectDir), SyntaxError);

      await Deno.remove(path);
      await Deno.mkdir(path);
      await assertRejects(() => readSharedProjectSlug(projectDir), Error, "regular file");
    });
  });
});

describe("retargetSharedProjectAssociation", () => {
  async function writeAssociation(projectDir: string, value: unknown): Promise<string> {
    const path = join(projectDir, "veryfront.json");
    await Deno.writeTextFile(path, typeof value === "string" ? value : JSON.stringify(value));
    return path;
  }

  it("moves the slug it was written with and keeps every other key", async () => {
    await withTempProject(async (projectDir) => {
      const path = await writeAssociation(projectDir, {
        projectSlug: "gone-app",
        apiUrl: "https://api.veryfront.com",
      });
      await retargetSharedProjectAssociation(projectDir, "gone-app", "live-app");
      assertEquals(JSON.parse(await Deno.readTextFile(path)), {
        projectSlug: "live-app",
        apiUrl: "https://api.veryfront.com",
      });
    });
  });

  it("moves a recorded apiUrl to the new project's control plane", async () => {
    await withTempProject(async (projectDir) => {
      const path = await writeAssociation(projectDir, {
        projectSlug: "gone-app",
        apiUrl: "https://api.old.test",
      });
      await retargetSharedProjectAssociation(
        projectDir,
        "gone-app",
        "live-app",
        "https://api.new.test",
      );
      assertEquals(JSON.parse(await Deno.readTextFile(path)), {
        projectSlug: "live-app",
        apiUrl: "https://api.new.test",
      });
    });
  });

  it("moves a slug the link held before a rename", async () => {
    await withTempProject(async (projectDir) => {
      const path = await writeAssociation(projectDir, { projectSlug: "older-app" });
      await retargetSharedProjectAssociation(projectDir, ["gone-app", "older-app"], "live-app");
      assertEquals(JSON.parse(await Deno.readTextFile(path)), { projectSlug: "live-app" });
    });
  });

  it("does not add an apiUrl the file never recorded", async () => {
    await withTempProject(async (projectDir) => {
      const path = await writeAssociation(projectDir, { projectSlug: "gone-app" });
      await retargetSharedProjectAssociation(
        projectDir,
        "gone-app",
        "live-app",
        "https://api.new.test",
      );
      assertEquals(JSON.parse(await Deno.readTextFile(path)), { projectSlug: "live-app" });
    });
  });

  it("returns a restore that puts the original file back exactly", async () => {
    await withTempProject(async (projectDir) => {
      const original = '{\n  "projectSlug": "gone-app",\n  "apiUrl": "https://api.old.test"\n}\n';
      const path = await writeAssociation(projectDir, original);
      const restore = await retargetSharedProjectAssociation(
        projectDir,
        "gone-app",
        "live-app",
        "https://api.new.test",
      );
      await restore();
      assertEquals(await Deno.readTextFile(path), original);
    });
  });

  it("removes the slug when there is no new project", async () => {
    await withTempProject(async (projectDir) => {
      const path = await writeAssociation(projectDir, {
        projectSlug: "gone-app",
        apiUrl: "https://api.veryfront.com",
      });
      await retargetSharedProjectAssociation(projectDir, "gone-app", null);
      assertEquals(JSON.parse(await Deno.readTextFile(path)), {
        apiUrl: "https://api.veryfront.com",
      });
    });
  });

  it("leaves a slug that names another project, or the same one, untouched", async () => {
    await withTempProject(async (projectDir) => {
      const original = JSON.stringify({ projectSlug: "team-app" });
      const path = await writeAssociation(projectDir, original);
      await retargetSharedProjectAssociation(projectDir, "gone-app", null);
      await retargetSharedProjectAssociation(projectDir, "team-app", "team-app");
      assertEquals(await Deno.readTextFile(path), original);
    });
  });

  it("does nothing without a veryfront.json", async () => {
    await withTempProject(async (projectDir) => {
      await retargetSharedProjectAssociation(projectDir, "gone-app", "live-app");
      await assertRejects(
        () => Deno.lstat(join(projectDir, "veryfront.json")),
        Deno.errors.NotFound,
      );
    });
  });

  it("refuses a veryfront.json that is not a regular file or not a JSON object", async () => {
    await withTempProject(async (projectDir) => {
      await Deno.mkdir(join(projectDir, "veryfront.json"));
      await assertRejects(
        () => retargetSharedProjectAssociation(projectDir, "gone-app", null),
        Error,
        "must be a regular file",
      );
    });
    await withTempProject(async (projectDir) => {
      await writeAssociation(projectDir, "[]");
      await assertRejects(
        () => retargetSharedProjectAssociation(projectDir, "gone-app", null),
        Error,
        "must contain a JSON object",
      );
    });
  });

  it("keeps the original file when the replacement cannot be written", async () => {
    await withTempProject(async (projectDir) => {
      const original = JSON.stringify({ projectSlug: "gone-app" });
      const path = await writeAssociation(projectDir, original);
      using _write = stub(Deno, "writeTextFile", () => Promise.reject(new Error("read-only")));
      await assertRejects(
        () => retargetSharedProjectAssociation(projectDir, "gone-app", "live-app"),
        Error,
        "read-only",
      );
      assertEquals(await Deno.readTextFile(path), original);
    });
  });
});
