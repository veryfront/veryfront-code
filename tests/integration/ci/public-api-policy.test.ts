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

  it("offers every internal entry point under veryfront/internal", async () => {
    const policy = JSON.parse(
      await Deno.readTextFile(new URL("scripts/api/public-api.json", root)),
    );
    const { exports } = JSON.parse(await Deno.readTextFile(new URL("deno.json", root)));
    const statuses = Object.entries<{ status: string }>(policy.entries);
    for (const [entry, { status }] of statuses) {
      if (entry.startsWith("./internal/")) {
        assertEquals(status, "internal", entry);
      } else if (status === "internal") {
        // The same file: a second copy would split registries and classes.
        const moved = entry.replace("./", "./internal/");
        assertEquals(exports[moved], exports[entry], entry);
      }
    }
  });
});
