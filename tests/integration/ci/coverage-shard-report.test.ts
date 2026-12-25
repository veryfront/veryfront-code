import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { writeShardReport } from "../../../scripts/test/coverage-ci.ts";

describe("coverage shard report", () => {
  for (
    const [kind, contents] of [
      ["empty", ""],
      ["truncated", '{"scriptId":"1","functions":[{'],
    ] as const
  ) {
    it(`keeps ${kind} profiles for diagnosis and publishes no partial LCOV`, async () => {
      await withTempDir(async (dir) => {
        const profile = `${dir}/broken.json`;
        const other = `${dir}/other.json`;
        const valid = JSON.stringify({
          scriptId: "2",
          url: import.meta.url,
          functions: [],
        });
        await Deno.writeTextFile(other, valid);
        await Deno.writeTextFile(profile, contents);
        await assertRejects(
          () => writeShardReport(dir),
          Error,
          "deno coverage",
        );
        assertEquals(await Deno.readTextFile(other), valid);
        assertEquals(await Deno.readTextFile(profile), contents);
        await assertRejects(
          () => Deno.stat(`${dir}/lcov.info`),
          Deno.errors.NotFound,
        );
      });
    });
  }
});
