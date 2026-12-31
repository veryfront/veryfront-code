import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parse } from "#std/yaml/parse";
import {
  COVERAGE_SHARD_RESERVED_SECONDS,
  COVERAGE_SHARD_TOTAL,
} from "../../../scripts/test/coverage-shards.ts";

interface Step {
  name?: string;
  if?: string;
  run?: string;
}

async function coverageShardJob(): Promise<{ name: string; steps: Step[] }> {
  const url = new URL(
    "../../../.github/workflows/ci-public-pool.yml",
    import.meta.url,
  );
  const workflow = parse(await Deno.readTextFile(url)) as {
    jobs: Record<string, { name: string; steps: Step[] }>;
  };
  return workflow.jobs["coverage-shards"]!;
}

describe("coverage shard reserve", () => {
  it("matches the shards the coverage job runs and the shards that run extra steps", async () => {
    const job = await coverageShardJob();
    assertEquals(job.name, `coverage shard \${{ inputs.shard }}/${COVERAGE_SHARD_TOTAL}`);

    // The planner gives a reserved shard fewer unit files. Reserve for every
    // step limited to one shard, and for no other shard.
    const extra = job.steps.flatMap((step) => {
      const match = /^inputs\.shard == (\d+)$/.exec(step.if?.trim() ?? "");
      return match ? [Number(match[1])] : [];
    });
    const reserved = COVERAGE_SHARD_RESERVED_SECONDS.flatMap((seconds, index) =>
      seconds > 0 ? [index + 1] : []
    );
    assertEquals(reserved, [...new Set(extra)].sort((a, b) => a - b));
  });
});
