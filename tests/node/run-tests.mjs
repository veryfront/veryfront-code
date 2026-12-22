#!/usr/bin/env node

import { spawn } from "node:child_process";
import os from "node:os";
import process from "node:process";
import { splitIntoShardsByDuration } from "../test-file-utils.mjs";
import { ensureNpmNodeModulesLinks } from "../ensure-npm-links.mjs";
import { loadSuitePlan } from "../load-suite-plan.mjs";
import { buildRuntimeTestProcessEnv } from "../../scripts/test/runtime-env.mjs";
import nodeDurations from "../../scripts/test/node-durations.json" with { type: "json" };

function resolveConcurrency(envKeys) {
  for (const key of envKeys) {
    const raw = process.env[key];
    if (!raw) continue;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  const available = typeof os.availableParallelism === "function"
    ? os.availableParallelism()
    : os.cpus().length;
  return Math.max(1, Math.floor(available));
}

function resolveShardCount(envKeys) {
  for (const key of envKeys) {
    const raw = process.env[key];
    if (!raw) continue;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 1) {
      return Math.floor(parsed);
    }
  }
  return null;
}

const rawArgs = process.argv.slice(2);
const suiteArg = rawArgs.find((arg) => arg.startsWith("--suite="));
const suite = suiteArg?.slice("--suite=".length);
if (suite && suite !== "runtime:node") {
  throw new Error(`Unsupported Node suite profile: ${suite}`);
}
const patterns = rawArgs.filter((arg) => arg !== suiteArg);
const concurrency = resolveConcurrency([
  "VF_TEST_CONCURRENCY",
  "NODE_TEST_CONCURRENCY",
]);
const shardOverride = resolveShardCount(["VF_TEST_SHARDS", "NODE_TEST_SHARDS"]);
const autoShards = concurrency >= 4 ? Math.min(4, Math.floor(concurrency / 2)) : 1;
const shardCount = shardOverride ?? autoShards;
const includePatterns = (process.env.NODE_TEST_INCLUDE || process.env.VF_TEST_INCLUDE || "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const envExcludePatterns = (process.env.NODE_TEST_EXCLUDE || process.env.VF_TEST_EXCLUDE || "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const externalShard = process.env.NODE_TEST_SHARD || process.env.VF_TEST_SHARD || undefined;

/** Returns the ordered files for this Node shard and rejects an empty selection. */
function selectedTestFiles() {
  const files = loadSuitePlan({
    suite: suite ?? "runtime:node",
    patterns,
    include: includePatterns,
    exclude: envExcludePatterns,
    shard: externalShard,
  });
  if (files.length === 0) {
    console.error(
      "Node test runner selected no test files for the active filters.",
    );
    process.exit(1);
  }
  return files;
}

// CI logs carry one timing line per file so `scripts/test/node-durations.ts`
// can refresh the durations the shard planner balances.
const recordTimings = process.env.GITHUB_ACTIONS === "true" ||
  process.env.VF_NODE_TEST_TIMINGS === "1";

function buildNodeArgs(files, perShardConcurrency) {
  return [
    "--import",
    "./tests/node/resolver.mjs",
    "--test",
    "--test-concurrency",
    String(perShardConcurrency),
    ...(recordTimings
      ? [
        "--test-reporter=spec",
        "--test-reporter-destination=stdout",
        "--test-reporter=./tests/node/timing-reporter.mjs",
        "--test-reporter-destination=stdout",
      ]
      : []),
    ...files,
  ];
}

function medianDuration(durations) {
  const values = Object.values(durations).sort((a, b) => a - b);
  if (values.length === 0) return 1;
  const middle = Math.floor(values.length / 2);
  return values.length % 2 === 1 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

const env = buildRuntimeTestProcessEnv(process.env);

async function runShardedTests() {
  const files = selectedTestFiles();
  ensureNpmNodeModulesLinks();

  const shards = splitIntoShardsByDuration(
    files,
    shardCount,
    nodeDurations,
    medianDuration(nodeDurations),
  );
  const perShardConcurrency = Math.max(
    1,
    Math.floor(concurrency / shards.length),
  );

  const runs = shards.map((shardFiles) =>
    new Promise((resolvePromise) => {
      const nodeArgs = buildNodeArgs(shardFiles, perShardConcurrency);
      const child = spawn(process.execPath, nodeArgs, {
        stdio: "inherit",
        env,
      });
      child.on("error", (error) => {
        console.error("Failed to start node tests:", error);
        resolvePromise(1);
      });
      child.on("exit", (code) => {
        resolvePromise(code ?? 1);
      });
    })
  );

  const results = await Promise.all(runs);
  return results.every((code) => code === 0);
}

if (shardCount > 1) {
  runShardedTests()
    .then((ok) => {
      process.exit(ok ? 0 : 1);
    })
    .catch((error) => {
      console.error("Node test runner failed:", error);
      process.exit(1);
    });
} else {
  const runtimeFiles = selectedTestFiles();
  ensureNpmNodeModulesLinks();
  const nodeArgs = buildNodeArgs(runtimeFiles, concurrency);
  const child = spawn(process.execPath, nodeArgs, { stdio: "inherit", env });
  child.on("error", (error) => {
    console.error("Failed to start node tests:", error);
    process.exit(1);
  });
  child.on("exit", (code) => {
    process.exit(code ?? 1);
  });
}
