import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { policyProblems } from "../../../scripts/api/public-api-policy.ts";

const root = new URL("../../../", import.meta.url);

describe("public API statuses", () => {
  it("gives every exported entry point exactly one status", async () => {
    const policy = JSON.parse(
      await Deno.readTextFile(new URL("scripts/api/public-api.json", root)),
    );
    const { exports } = JSON.parse(await Deno.readTextFile(new URL("deno.json", root)));
    assertEquals(policyProblems(policy, Object.keys(exports)), []);
  });
});
