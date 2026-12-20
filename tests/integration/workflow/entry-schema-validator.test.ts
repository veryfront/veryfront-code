// Deliberately does NOT import `#veryfront/schemas/_test-setup.ts`: that import
// (and the test preload) registers a SchemaValidator that a plain npm script
// never registers. The scenario therefore runs in a child `deno eval` process
// that inherits neither, and sees only what the public entries register.

import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";

const REPOSITORY_ROOT_URL = new URL("../../../", import.meta.url);

const SCRIPT = `
import { defineSchema } from "veryfront/schemas";
import { waitForApproval } from "veryfront/workflow";

const responseSchema = defineSchema((v) => v.object({ amount: v.number() }))();
waitForApproval("approve", { responseSchema });
console.log(JSON.stringify(responseSchema.parse({ amount: 20 })));
`;

describe("veryfront/workflow entry", () => {
  it("lets defineSchema validate in a clean script that imports the workflow entry", async () => {
    const output = await new Deno.Command(Deno.execPath(), {
      args: ["eval", "--no-check", SCRIPT],
      cwd: REPOSITORY_ROOT_URL,
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stderr = new TextDecoder().decode(output.stderr);

    assertEquals(output.success, true, stderr);
    assertEquals(new TextDecoder().decode(output.stdout).trim(), '{"amount":20}');
  });
});
