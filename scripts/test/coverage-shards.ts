/**
 * Coverage shard constants, kept free of imports so CI workflow tests can
 * check them against the workflow under the root config.
 */

/** Shards of the CI unit coverage job (`coverage shard N/16`). */
export const COVERAGE_SHARD_TOTAL = 16;

/**
 * Seconds each coverage shard spends outside its unit files, first entry
 * shard 1. Shard 1 alone also runs the CLI, dependency history and runtime
 * security integration coverage (`ci-public-pool.yml`), measured at 224-286s
 * in CI runs 52829518038 and 52829267678 (2026-12-30), when its unit files
 * took 155-168s more. Refresh with the job's "Include CLI" step time.
 */
export const COVERAGE_SHARD_RESERVED_SECONDS: readonly number[] = [250];
