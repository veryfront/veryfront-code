import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { InvalidProjectLinkError, type ProjectLink } from "../../shared/project-link.ts";
import type { ProjectLinkFiles, RemainingReference } from "../../shared/project-relink.ts";
import { parseUnlinkArgs, unlinkCommand } from "./command.ts";
import { describeUnlinkResult } from "./handler.ts";

const LINK: ProjectLink = {
  version: 1,
  controlPlane: "https://api.unlink.test",
  projectId: "project-gone",
  projectSlug: "gone-app",
};

/** Link files held in memory; `link` may be an error the read throws. */
function memoryFiles(
  link: ProjectLink | null | Error,
  remaining: RemainingReference | null = null,
) {
  const calls: string[] = [];
  const files: ProjectLinkFiles = {
    readLink: () => link instanceof Error ? Promise.reject(link) : Promise.resolve(link),
    writeLink: () => Promise.reject(new Error("unexpected write")),
    clearLink: () => {
      calls.push("clear-link");
      return Promise.resolve();
    },
    retargetSharedAssociation: () => {
      calls.push("retarget");
      return Promise.resolve(() => Promise.resolve());
    },
    readSharedSlug: () => Promise.resolve(null),
    resolveRemainingReference: () => Promise.resolve(remaining),
    clearPushReceipt: () => {
      calls.push("clear-receipt");
      return Promise.resolve();
    },
  };
  return { files, calls };
}

describe("unlinkCommand", () => {
  it("takes only a project directory", () => {
    assertEquals(parseUnlinkArgs({ _: ["unlink"], "project-dir": "/project" }).success, true);
    assertEquals(parseUnlinkArgs({ _: ["unlink"], project: "x" }).success, false);
  });

  it("removes the link and the push receipt when nothing else names a project", async () => {
    const { files, calls } = memoryFiles(LINK);
    assertEquals(await unlinkCommand({ projectDir: "/project" }, { files }), {
      unlinked: true,
      projectId: "project-gone",
      projectSlug: "gone-app",
      linkFile: ".veryfront/project.json",
    });
    assertEquals(calls, ["retarget", "clear-link", "clear-receipt"]);
  });

  it("keeps the push receipt and reports what still names a project", async () => {
    const { files, calls } = memoryFiles(LINK, {
      projectSlug: "config-app",
      source: "veryfront.config.ts",
    });
    assertEquals(await unlinkCommand({ projectDir: "/project" }, { files }), {
      unlinked: true,
      projectId: "project-gone",
      projectSlug: "gone-app",
      linkFile: ".veryfront/project.json",
      keptProjectSlug: "config-app",
      keptProjectSource: "veryfront.config.ts",
    });
    assertEquals(calls, ["retarget", "clear-link"]);
  });

  it("removes an unreadable link", async () => {
    const { files, calls } = memoryFiles(new InvalidProjectLinkError(), {
      projectSlug: "env-app",
      source: "VERYFRONT_PROJECT_SLUG",
    });
    assertEquals(await unlinkCommand({ projectDir: "/project" }, { files }), {
      unlinked: true,
      linkFile: ".veryfront/project.json",
      keptProjectSlug: "env-app",
      keptProjectSource: "VERYFRONT_PROJECT_SLUG",
    });
    assertEquals(calls, ["clear-link"]);
  });

  it("changes nothing when the link cannot be read for another reason", async () => {
    const failure = new Error("permission denied");
    const { files, calls } = memoryFiles(failure);
    assertEquals(
      await assertRejects(() => unlinkCommand({ projectDir: "/project" }, { files })),
      failure,
    );
    assertEquals(calls, []);
  });

  it("reports a directory with no link", async () => {
    const { files, calls } = memoryFiles(null);
    assertEquals(await unlinkCommand({ projectDir: "/project" }, { files }), {
      unlinked: false,
      linkFile: ".veryfront/project.json",
    });
    assertEquals(calls, []);
  });
});

describe("describeUnlinkResult", () => {
  const texts = (result: Parameters<typeof describeUnlinkResult>[0]) =>
    describeUnlinkResult(result).map((message) => `${message.level}: ${message.text}`);

  it("names the removed project and the next step", () => {
    assertEquals(
      texts({ unlinked: true, projectSlug: "gone-app", linkFile: ".veryfront/project.json" }),
      [
        "success: Removed this directory's link to project gone-app",
        "info: Run veryfront link <slug> to link an existing project, or veryfront push to " +
        "create a new one.",
      ],
    );
  });

  it("reports an unreadable link and a missing one", () => {
    assertStringIncludes(
      texts({ unlinked: true, linkFile: ".veryfront/project.json" })[0] ?? "",
      "unreadable project link",
    );
    assertStringIncludes(
      texts({ unlinked: false, linkFile: ".veryfront/project.json" })[0] ?? "",
      "has no project link",
    );
  });

  it("names the file or variable that still names a project, and how to clear it", () => {
    const fromConfig = texts({
      unlinked: true,
      projectSlug: "gone-app",
      linkFile: ".veryfront/project.json",
      keptProjectSlug: "config-app",
      keptProjectSource: "veryfront.config.ts",
    });
    assertEquals(fromConfig.length, 2);
    assertStringIncludes(fromConfig[1] ?? "", "veryfront.config.ts still names project config-app");
    assertStringIncludes(fromConfig[1] ?? "", "Remove projectSlug from veryfront.config.ts");

    const fromEnvironment = texts({
      unlinked: false,
      linkFile: ".veryfront/project.json",
      keptProjectSlug: "env-app",
      keptProjectSource: "VERYFRONT_PROJECT_SLUG",
    });
    assertStringIncludes(fromEnvironment[1] ?? "", "Unset VERYFRONT_PROJECT_SLUG");
  });

  it("prints no terminal control sequence a slug or source carries", () => {
    const hostile = "gone-app\u001b]0;owned\u0007\u001b[2J\r";
    const printed = texts({
      unlinked: true,
      projectSlug: hostile,
      linkFile: ".veryfront/project.json",
      keptProjectSlug: hostile,
      keptProjectSource: `veryfront.json\u001b[31m`,
    }).join("\n");

    for (const control of ["\u001b", "\u0007", "\r"]) {
      assertEquals(printed.includes(control), false, `printed ${JSON.stringify(control)}`);
    }
    assertStringIncludes(printed, "gone-app");
  });
});
