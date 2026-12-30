import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { expandTaskChain } from "../../../scripts/lint/run-parallel-tasks.ts";

const intro = "# Changelog\n\n## Unreleased\n\n";
const history = "## 1.0.0 - 2026-11-01\n\n### Added\n\n#### First version\n";

async function release(root: string, ...args: string[]) {
  const script = new URL("../../../scripts/release-changelog.ts", import.meta.url);
  const result = await new Deno.Command("deno", {
    args: [
      "run",
      "--no-config",
      "--allow-read",
      "--allow-write",
      "--allow-run=git",
      script.href,
      ...args,
    ],
    cwd: root,
    clearEnv: true,
    env: { PATH: Deno.env.get("PATH")! },
  }).output();
  return {
    code: result.code,
    output: new TextDecoder().decode(result.stdout),
    error: new TextDecoder().decode(result.stderr),
  };
}

describe("stable release changelog", () => {
  it("moves pending entries in category order, leaving Unreleased empty and history intact", async () => {
    await withTempDir(async (root) => {
      const file = root + "/CHANGELOG.md";
      await Deno.writeTextFile(root + "/deno.json", '{"version":"2.0.0"}');
      await Deno.writeTextFile(
        file,
        intro +
          "### Fixed: Retry once\n\nKeep this text.\n\n### Breaking: Old name removed\n\nUse `newName`.\n\n" +
          history,
      );
      const result = await release(root, "prepare");
      assertEquals(result.code, 0, result.error);
      const section = "## 2.0.0 - " + new Date().toISOString().slice(0, 10) +
        "\n\n### Breaking\n\n#### Old name removed\n\nUse `newName`.\n\n### Fixed\n\n#### Retry once\n\nKeep this text.\n";
      assertEquals(
        await Deno.readTextFile(file),
        intro + section + "\n" + history,
      );
      assertEquals(result.output, section);
    });
  });
  it("lints pending entries on a prerelease version and names the one without a category", async () => {
    await withTempDir(async (root) => {
      const file = root + "/CHANGELOG.md";
      await Deno.writeTextFile(root + "/deno.json", '{"version":"2.0.0-rc"}');
      const valid = intro + "### Breaking: Old name removed\n\nUse `newName`.\n\n";
      for (const source of [intro + history, valid + history]) {
        await Deno.writeTextFile(file, source);
        const accepted = await release(root, "lint");
        assertEquals(accepted.code, 0, accepted.error);
        assertEquals(await Deno.readTextFile(file), source);
      }
      for (const heading of ["Reject old schemas", "Removed: Old name"]) {
        await Deno.writeTextFile(file, valid + `### ${heading}\n\nText.\n\n` + history);
        const rejected = await release(root, "lint");
        assertEquals(rejected.code, 1);
        assertStringIncludes(rejected.error, `got '### ${heading}'`);
      }
    });
  });
  it("runs the changelog lint in CI", async () => {
    const config = JSON.parse(
      await Deno.readTextFile(new URL("../../../deno.json", import.meta.url)),
    );
    assert(expandTaskChain(config.tasks["lint:ci"]).includes("deno task lint:changelog"));
  });
  it("refuses a missing break even if another key and the release history mention it", async () => {
    await withTempDir(async (root) => {
      const first = "./chat#Message type-changed";
      const second = "./chat#Message value-changed";
      const source = intro + "### Breaking: Message changed\n\nSee `" + first +
        "`.\n\n" + history + "\nOld note for `" + second + "`.\n";
      await Deno.writeTextFile(root + "/deno.json", '{"version":"2.0.0"}');
      await Deno.writeTextFile(root + "/CHANGELOG.md", source);
      await Deno.mkdir(root + "/scripts/api", { recursive: true });
      await Deno.writeTextFile(
        root + "/scripts/api/approved-breaks.json",
        JSON.stringify([
          { reason: "Changed", migration: "Update", breaks: [first, second] },
        ]),
      );
      await git(root, "init", "-q");
      await git(
        root,
        "update-ref",
        "refs/tags/v1.0.0",
        await git(root, "write-tree"),
      );
      const result = await release(root, "prepare");
      assertEquals(result.code, 1);
      assertStringIncludes(result.error, second);
      assertEquals(await Deno.readTextFile(root + "/CHANGELOG.md"), source);
    });
  });
  it("replays the release from the base, excludes spent approvals and refuses stale notes", async () => {
    await withTempDir(async (root) => {
      const file = root + "/CHANGELOG.md";
      const approvals = root + "/scripts/api/approved-breaks.json";
      const key = "./chat#Message type-changed";
      await git(root, "init", "-q");
      await Deno.mkdir(root + "/scripts/api", { recursive: true });
      await Deno.writeTextFile(
        approvals,
        JSON.stringify([
          { reason: "Changed", migration: "Update", breaks: [key] },
        ]),
      );
      await git(root, "add", "scripts");
      await git(
        root,
        "update-ref",
        "refs/tags/v1.0.0",
        await git(root, "write-tree"),
      );
      await Deno.writeTextFile(
        file,
        intro + "### Added: New feature\n\nExample.\n\n" + history,
      );
      await git(root, "config", "user.name", "Tester");
      await git(root, "config", "user.email", "test@example.com");
      await Deno.writeTextFile(root + "/deno.json", '{"version":"2.0.0-rc"}');
      await git(root, "add", "CHANGELOG.md", "deno.json");
      await git(root, "commit", "-qm", "pending");
      await Deno.writeTextFile(root + "/deno.json", '{"version":"2.0.0"}');
      const released = { reason: "Changed", migration: "Update", breaks: [key] };
      const added = { reason: "Added", migration: "None.", breaks: ["./chat#Part changed"] };
      const approve = (approval: object) =>
        Deno.writeTextFile(approvals, JSON.stringify([released, approval]));
      await approve(added);
      const unmentioned = await release(root, "prepare");
      assertEquals(unmentioned.code, 1);
      assertStringIncludes(unmentioned.error, "`./chat#Part changed`");
      await approve({ ...added, compatible: true });
      const prepared = await release(root, "prepare");
      assertEquals(prepared.code, 0, prepared.error);
      await git(root, "commit", "-qam", "release");
      const checked = await release(root, "check");
      assertEquals(checked.code, 0, checked.error);
      assertEquals(checked.output, prepared.output);
      const stale = (await Deno.readTextFile(file)).replace(
        "Example.",
        "Something else.",
      );
      await Deno.writeTextFile(file, stale);
      const rejected = await release(root, "check");
      assertEquals(rejected.code, 1);
      assertStringIncludes(rejected.error, "release:changelog");
      assertEquals(await Deno.readTextFile(file), stale);
    });
  });
  it("preserves heading examples inside fenced code and rejects a repeated cut", async () => {
    await withTempDir(async (root) => {
      const file = root + "/CHANGELOG.md";
      const code = "\n\n```md\n## Example\n### Fixed: Example\n```\n";
      await Deno.writeTextFile(root + "/deno.json", '{"version":"2.0.0"}');
      await Deno.writeTextFile(
        file,
        intro + "### Changed: Syntax" + code + "\n" + history,
      );
      const first = await release(root, "prepare");
      assertEquals(first.code, 0, first.error);
      assertStringIncludes(first.output, "#### Syntax" + code);
      const second = await release(root, "prepare");
      assertEquals(second.code, 1);
      assertStringIncludes(second.error, "Already released");
      assertEquals(
        await Deno.readTextFile(file),
        intro + first.output + "\n" + history,
      );
    });
  });
});

async function git(cwd: string, ...args: string[]) {
  const result = await new Deno.Command("git", {
    args,
    cwd,
    clearEnv: true,
    env: { PATH: Deno.env.get("PATH")! },
  }).output();
  assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
  return new TextDecoder().decode(result.stdout).trim();
}
