import { assert, assertEquals, assertStringIncludes } from "#std/assert";
import { describe, it } from "#std/testing/bdd";
import { fromFileUrl } from "#std/path";
import { checkReleaseVersions } from "../../../scripts/release-policy.mjs";
import { expandTaskChain } from "../../../scripts/lint/run-parallel-tasks.ts";

const ROOT = new URL("../../../", import.meta.url);

describe("release policy in this repository", () => {
  it("allows the current source tree", () => {
    checkReleaseVersions((path) => Deno.readTextFileSync(new URL(path, ROOT)));
  });

  it("stops the release script before it changes anything", async () => {
    const { code, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
      args: ["run", "-A", "scripts/release.ts", "major", "--dry-run", "--no-test", "--no-build"],
      cwd: fromFileUrl(ROOT),
    }).output();
    const decoder = new TextDecoder();
    assertEquals(code, 1);
    assertStringIncludes(decoder.decode(stderr), 'Release target: version "1.0.0" may not be');
    assertEquals(decoder.decode(stdout).includes("$ "), false);
  });

  it("runs in lint and before the release workflow resolves a version", async () => {
    const tasks = JSON.parse(await Deno.readTextFile(new URL("deno.json", ROOT))).tasks;
    for (const task of ["lint:ci", "verify", "verify:quick"]) {
      assert(expandTaskChain(tasks[task]).includes("deno task lint:release-policy"), task);
    }
    const workflow = await Deno.readTextFile(new URL(".github/workflows/cicd.yml", ROOT));
    const job = workflow.slice(workflow.indexOf("\n  version-check:\n"));
    const policyAt = job.indexOf("run: node scripts/release-policy.mjs");
    assertEquals(policyAt > -1 && policyAt < job.indexOf("- name: Detect release type"), true);
  });
});
