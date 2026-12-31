import nodeDurations from "./node-durations.json" with { type: "json" };
import coverageDurations from "./coverage-durations.json" with {
  type: "json",
};
import {
  COVERAGE_SHARD_RESERVED_SECONDS,
  COVERAGE_SHARD_TOTAL,
} from "./coverage-shards.ts";
import integrationDurations from "./integration-durations.json" with {
  type: "json",
};
import { parseArgs } from "#std/flags";
import { relative, resolve } from "node:path";
import {
  filterTestFiles,
  isDenoDependentTestSource,
  listTestFiles,
} from "../../tests/test-file-utils.mjs";
import { DENO_ONLY_TESTS } from "../../tests/deno-only-tests.mjs";
import { discoverTests } from "./test-layout.ts";
import {
  isProcessIsolatedTestFile,
  LEAF_TEST_SUITES,
  partitionDenoSuiteFiles,
  UNIT_CWD_EXCLUSION_FILES,
  UNIT_CWD_FILES,
  UNIT_SERIAL_FILES,
} from "./suites.ts";

export { COVERAGE_SHARD_RESERVED_SECONDS, COVERAGE_SHARD_TOTAL };

export type SuitePlanId =
  | "unit:parallel"
  | "unit:serial"
  | "unit:cwd"
  | "unit:cwd-exclusion"
  | "integration:legacy-source-roots"
  | "integration:legacy-tests-root"
  | "integration:cli"
  | "coverage:unit"
  | "coverage:integration"
  | "e2e:rsc-browser"
  | "e2e:binary"
  | "runtime:node"
  | "runtime:bun";

export type SuitePlanRunner = "deno" | "node" | "bun";

export interface SuiteShard {
  readonly index: number;
  readonly total: number;
}

export interface PlanSuiteOptions {
  readonly suite: SuitePlanId;
  readonly root?: string;
  readonly paths?: readonly string[];
  readonly patterns?: readonly string[];
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
  readonly shard?: SuiteShard;
}

export interface SuiteFilePlan {
  readonly version: 1;
  readonly suite: SuitePlanId;
  readonly runner: SuitePlanRunner;
  readonly files: readonly string[];
}

// deno.json's root `exclude` lists scripts/, so those files are undiscoverable
// under the main config -- `deno test` reports "No test modules found" for them.
// They run through the dedicated `test:scripts` task with scripts/test.deno.json
// instead, so the unit planner skips the root while the registry still owns it.
const UNPLANNABLE_UNIT_ROOTS = new Set(["scripts/"]);

/**
 * Derived from the unit suite's own `pathSelectors` so ownership and execution
 * cannot drift: a root added in suites.ts is planned here without a second
 * edit. Hardcoding the list is what left extensions/ and react/ owned by the
 * unit suite -- `resolveLeafSuiteOwners` said so and suites.test.ts asserted it
 * -- while no runner selected them, so 90 extension test files never executed
 * even though `--include=src/` still counted every extension package's own
 * `src` directory toward the coverage gate.
 */
const UNIT_ROOTS = (() => {
  const unit = LEAF_TEST_SUITES.find((suite) => suite.id === "unit");
  if (!unit) {
    throw new Error("The leaf suite registry no longer defines a unit suite.");
  }
  return unit.pathSelectors.filter((root) => !UNPLANNABLE_UNIT_ROOTS.has(root));
})();
// Chromium-backed hydration regressions; each spawns a real server and drives
// a browser page, so they run through their own serial lane rather than the
// parallel integration root.
const E2E_RSC_BROWSER_FILES = [
  "tests/e2e/regressions/2026-07-27-legacy-router-hydration.test.ts",
  "tests/e2e/regressions/2026-07-27-release-asset-page-island-hydration.test.ts",
  "tests/e2e/regressions/2026-08-14-server-layout-spa-fallback.test.ts",
  "tests/e2e/regressions/dev-ui-browser-bundle.test.ts",
  "tests/e2e/regressions/release-module-lists.test.ts",
  "tests/e2e/regressions/rsc-proxy-hydration.test.ts",
];
// The shard files split compiled-binary-e2e.suite.ts round-robin and run in
// parallel against one compiled binary.
const E2E_BINARY_FILES = [
  "tests/integration/compiled-binary-e2e.memory-recycle.test.ts",
  "tests/integration/compiled-binary-e2e.module-load-guard.test.ts",
  "tests/integration/compiled-binary-e2e.zod.test.ts",
  "tests/integration/compiled-binary-e2e.shard-1.test.ts",
  "tests/integration/compiled-binary-e2e.shard-2.test.ts",
  "tests/integration/compiled-binary-e2e.shard-3.test.ts",
];
const UNIT_PARALLEL_EXCLUSIONS = new Set([
  ...UNIT_SERIAL_FILES,
  ...UNIT_CWD_FILES,
  ...UNIT_CWD_EXCLUSION_FILES,
]);
const SSR_PIPELINE_RUNTIME_FIXTURE =
  "tests/integration/semantic-unit-boundary/src/transforms/pipeline/__fixtures__/fixture-runner-ssr.test.ts";
const HOSTED_EXECUTOR_MODEL_DISPATCH_INTRINSICS =
  "tests/integration/semantic-unit-boundary/src/agent/hosted/executor-model-dispatch-intrinsics.test.ts";
const RUN_STREAM_PREVIEW_CONTEXT =
  "tests/integration/semantic-unit-boundary/internal-agents/run-stream-preview-context.test.ts";
const RUNTIME_PATTERNS = {
  node: [
    "tests/integration/server/installed-http-application-*.test.ts",
    "src/**/*.test.ts",
    "tests/integration/runtime/compat/react-paths.test.ts",
    "tests/integration/runtime/compat/renderer-peer-cache.test.ts",
    "tests/integration/transforms/ssr-local-react.test.ts",
    "extensions/ext-bundler-esbuild/src/binary.test.ts",
    "tests/ensure-npm-links.test.mjs",
    "tests/test-file-utils.test.mjs",
    "tests/integration/renderer/render-generation.test.ts",
    "tests/integration/renderer/render-generation-pool.test.ts",
    "tests/integration/transforms/mdx-module-preparation.test.ts",
    "tests/integration/transforms/http-module-capture.test.ts",
    "tests/integration/runtime/compat/kv-polyfill.test.ts",
    "tests/integration/runtime/compat/spawn-missing-executable.test.ts",
    "tests/integration/security/sandbox-runtime-guard.test.ts",
    "tests/integration/security/host-api-http.test.ts",
    "tests/integration/security/eval-agent-service-failure-intrinsics.test.ts",
    "tests/integration/server/dependency-snapshot-intrinsics.test.ts",
    "tests/integration/server/runtime-file-mutation-authority-intrinsics.test.ts",
    "tests/integration/agent/external-worker-client-intrinsics.test.ts",
    "tests/integration/server/dependency-snapshot-error-boundary.test.ts",
    "tests/integration/server/dependency-snapshot-stream.test.ts",
    "tests/integration/server/package-registry-shared.test.ts",
    "tests/integration/agent/service-response-init.test.ts",
    "tests/integration/semantic-unit-boundary/src/agent/service/runtime-attribution-intrinsics.test.ts",
    "tests/integration/semantic-unit-boundary/src/utils/header-identity-intrinsics.test.ts",
    "tests/integration/semantic-unit-boundary/server/handlers/request/response-cleanup-intrinsics.test.ts",
    "tests/integration/semantic-unit-boundary/src/agent/service/runtime-identity-startup.test.ts",
    "tests/integration/semantic-unit-boundary/src/agent/service/runtime-identity-process-target-startup.test.ts",
    "tests/integration/semantic-unit-boundary/src/agent/service/runtime-identity-env-file-startup.test.ts",
    "tests/integration/agent/service-header-boundary.test.ts",
    "tests/integration/agent/service-request-defaults.test.ts",
    "tests/integration/agent/project-run-broker-ingress.test.ts",
    "tests/integration/agent/service-native-invocation.test.ts",
    "tests/integration/agent/invocation-ingress-credentials.test.ts",
    "tests/integration/agent/run-cancellation-authorization.test.ts",
    "tests/integration/agent/run-cancellation-authorization-intrinsics.test.ts",
    "tests/integration/agent/executor-tool-promise-intrinsics.test.ts",
    "tests/integration/agent/executor-project-policy-intrinsics.test.ts",
    "tests/integration/agent/executor-discovery-request-intrinsics.test.ts",
    "tests/integration/security/application-request.test.ts",
    "tests/integration/security/request-body-read-intrinsics.test.ts",
    HOSTED_EXECUTOR_MODEL_DISPATCH_INTRINSICS,
    RUN_STREAM_PREVIEW_CONTEXT,
    SSR_PIPELINE_RUNTIME_FIXTURE,
  ],
  bun: [
    "src/",
    "tests/integration/runtime/compat/react-paths.test.ts",
    "tests/integration/runtime/compat/renderer-peer-cache.test.ts",
    "tests/integration/transforms/ssr-local-react.test.ts",
    "tests/bun/dynamic-alias-resolution.test.ts",
    "tests/bun/npm-protocol-resolution.test.ts",
    "tests/bun/workspace-resolution.test.ts",
    "tests/integration/renderer/render-generation.test.ts",
    "tests/integration/renderer/render-generation-pool.test.ts",
    "tests/integration/transforms/mdx-module-preparation.test.ts",
    "tests/integration/transforms/http-module-capture.test.ts",
    "tests/integration/runtime/compat/abort-signal-reason.test.ts",
    "tests/integration/runtime/compat/kv-polyfill.test.ts",
    "tests/integration/runtime/compat/spawn-missing-executable.test.ts",
    "tests/integration/security/sandbox-runtime-guard.test.ts",
    "tests/integration/security/host-api-http.test.ts",
    "tests/integration/security/eval-agent-service-failure-intrinsics.test.ts",
    "tests/integration/server/dependency-snapshot-intrinsics.test.ts",
    "tests/integration/server/runtime-file-mutation-authority-intrinsics.test.ts",
    "tests/integration/agent/external-worker-client-intrinsics.test.ts",
    "tests/integration/server/dependency-snapshot-error-boundary.test.ts",
    "tests/integration/server/dependency-snapshot-stream.test.ts",
    "tests/integration/server/package-registry-shared.test.ts",
    "tests/integration/agent/service-response-init.test.ts",
    "tests/integration/semantic-unit-boundary/src/agent/service/runtime-attribution-intrinsics.test.ts",
    "tests/integration/semantic-unit-boundary/src/utils/header-identity-intrinsics.test.ts",
    "tests/integration/semantic-unit-boundary/server/handlers/request/response-cleanup-intrinsics.test.ts",
    "tests/integration/semantic-unit-boundary/src/agent/service/runtime-identity-startup.test.ts",
    "tests/integration/semantic-unit-boundary/src/agent/service/runtime-identity-process-target-startup.test.ts",
    "tests/integration/semantic-unit-boundary/src/agent/service/runtime-identity-env-file-startup.test.ts",
    "tests/integration/agent/service-header-boundary.test.ts",
    "tests/integration/agent/service-request-defaults.test.ts",
    "tests/integration/agent/project-run-broker-ingress.test.ts",
    "tests/integration/agent/service-native-invocation.test.ts",
    "tests/integration/agent/invocation-ingress-credentials.test.ts",
    "tests/integration/agent/run-cancellation-authorization.test.ts",
    "tests/integration/agent/run-cancellation-authorization-intrinsics.test.ts",
    "tests/integration/agent/executor-tool-promise-intrinsics.test.ts",
    "tests/integration/agent/executor-project-policy-intrinsics.test.ts",
    "tests/integration/agent/executor-discovery-request-intrinsics.test.ts",
    "tests/integration/security/application-request.test.ts",
    HOSTED_EXECUTOR_MODEL_DISPATCH_INTRINSICS,
    RUN_STREAM_PREVIEW_CONTEXT,
    SSR_PIPELINE_RUNTIME_FIXTURE,
  ],
} as const;
const RUNTIME_EXCLUSIONS = {
  node: [
    "src/issues/**",
    ...DENO_ONLY_TESTS,
    "src/proxy/handler.test.ts",
    "src/proxy/oauth-client.test.ts",
    "src/proxy/token-priority.test.ts",
    "src/server/project-env/fetcher.test.ts",
  ],
  bun: [
    ...DENO_ONLY_TESTS,
    "src/config/env.test.ts",
    "src/proxy/handler.test.ts",
    "src/proxy/oauth-client.test.ts",
    "src/proxy/token-priority.test.ts",
    "src/server/project-env/fetcher.test.ts",
    "src/routing/api/module-loader/loader.test.ts",
  ],
} as const;

const RUNNERS: Record<SuitePlanId, SuitePlanRunner> = {
  "unit:parallel": "deno",
  "unit:serial": "deno",
  "unit:cwd": "deno",
  "unit:cwd-exclusion": "deno",
  "integration:legacy-source-roots": "deno",
  "integration:legacy-tests-root": "deno",
  "integration:cli": "deno",
  "coverage:unit": "deno",
  "coverage:integration": "deno",
  "e2e:rsc-browser": "deno",
  "e2e:binary": "deno",
  "runtime:node": "node",
  "runtime:bun": "bun",
};

export async function planSuiteFiles(
  options: PlanSuiteOptions,
): Promise<SuiteFilePlan> {
  const root = resolve(options.root ?? ".");
  const candidates = options.paths
    ? sortedUnique(options.paths)
    : await discoverCandidatePaths(options.suite, root, options.patterns);
  if (options.paths) await assertOwnedPaths(candidates);
  let files = await selectProfileFiles(options.suite, candidates, root);

  if (options.include?.length || options.exclude?.length) {
    files = filterTestFiles(
      files.map((path) => resolve(root, path)),
      {
        include: [...options.include ?? []],
        exclude: [...options.exclude ?? []],
      },
      root,
    ).map((path) => normalizeRelativePath(root, path));
  }
  files = sortedUnique(files);

  if (options.shard) {
    // Node files vary from under a second to about a minute, so ordinal
    // round-robin left one shard minutes behind the rest (#5642). Coverage
    // files range from milliseconds to over two minutes in the same way.
    if (options.suite === "runtime:node") {
      files = selectDurationShard(
        files,
        options.shard,
        nodeDurations,
        medianDuration(nodeDurations),
      );
    } else if (
      options.suite === "coverage:unit" &&
      options.shard.total === COVERAGE_SHARD_TOTAL
    ) {
      files = selectDurationShard(
        files,
        options.shard,
        coverageDurations,
        medianDuration(coverageDurations),
        COVERAGE_SHARD_RESERVED_SECONDS,
      );
    } else {
      files = selectOrdinalShard(files, options.shard);
    }
  }

  const filteredNodeEmpty = options.suite === "runtime:node" &&
    Boolean(options.include?.length || options.exclude?.length);
  if (files.length === 0 && !filteredNodeEmpty) {
    throw new SuitePlannerError(
      4,
      `${options.suite} selected no test files`,
    );
  }

  return {
    version: 1,
    suite: options.suite,
    runner: RUNNERS[options.suite],
    files,
  };
}

export function selectOrdinalShard(
  files: readonly string[],
  shard: SuiteShard,
): string[] {
  assertValidShard(shard);
  return sortedUnique(files).filter(
    (_, index) => index % shard.total === shard.index - 1,
  );
}

function assertValidShard(shard: SuiteShard): void {
  if (
    !Number.isInteger(shard.index) || !Number.isInteger(shard.total) ||
    shard.total < 1 || shard.index < 1 || shard.index > shard.total
  ) {
    throw new SuitePlannerError(
      2,
      "Invalid shard: expected 1 <= index <= total",
    );
  }
}

/**
 * Longest-first allocation; unknown files retain coverage with the fallback
 * estimate (one second unless the caller passes one).
 */
export function selectDurationShard(
  files: readonly string[],
  shard: SuiteShard,
  durations: Readonly<Record<string, number>>,
  fallback = 1,
  reserved: readonly number[] = [],
): string[] {
  assertValidShard(shard);
  return planDurationShards(files, shard.total, durations, fallback, reserved)[
    shard.index - 1
  ]!.files;
}

/**
 * Every shard of a longest-first allocation, with its estimated load.
 * `reserved[i]` is load shard `i + 1` carries before any file, such as a CI
 * step only that shard runs. A shard the allocation leaves empty takes the
 * lightest file of the most loaded shard, so every shard has a file to run.
 */
export function planDurationShards(
  files: readonly string[],
  total: number,
  durations: Readonly<Record<string, number>>,
  fallback = 1,
  reserved: readonly number[] = [],
): { files: string[]; load: number }[] {
  assertValidShard({ index: 1, total });
  const ordered = sortedUnique(files);
  const weight = (path: string) => durations[path] ?? fallback;
  ordered.sort((a, b) => weight(b) - weight(a));
  const shards = Array.from(
    { length: total },
    (_, index) => ({ files: [] as string[], load: reserved[index] ?? 0 }),
  );
  for (const path of ordered) {
    const target = shards.reduce(
      (best, candidate) => candidate.load < best.load ? candidate : best,
      shards[0]!,
    );
    target.files.push(path);
    target.load += weight(path);
  }
  for (const empty of shards.filter((entry) => entry.files.length === 0)) {
    const donor = shards
      .filter((entry) => entry.files.length > 1)
      .reduce<{ files: string[]; load: number } | undefined>(
        (best, candidate) =>
          !best || candidate.load > best.load ? candidate : best,
        undefined,
      );
    if (!donor) break;
    // Files were pushed longest first, so the last one is the lightest.
    const path = donor.files.pop()!;
    donor.load -= weight(path);
    empty.files.push(path);
    empty.load += weight(path);
  }
  return shards.map((entry) => ({
    files: sortedUnique(entry.files),
    load: entry.load,
  }));
}

/** Median recorded duration, the estimate for files without a measurement. */
export function medianDuration(
  durations: Readonly<Record<string, number>>,
): number {
  const values = Object.values(durations).sort((a, b) => a - b);
  if (values.length === 0) return 1;
  const middle = Math.floor(values.length / 2);
  return values.length % 2 === 1
    ? values[middle]!
    : (values[middle - 1]! + values[middle]!) / 2;
}

/** Estimate sequential batch time, retaining each parallel batch's critical path. */
export function estimateIntegrationProfileSeconds(
  files: readonly string[],
  durations: Readonly<Record<string, number>>,
  maxFilesPerProcess: number,
): number {
  return partitionDenoSuiteFiles(sortedUnique(files), maxFilesPerProcess)
    .filter((batch) => batch.length > 0)
    .reduce((sum, batch) => {
      const times = batch.map((file) => durations[file] ?? 1);
      const work = times.reduce((a, b) => a + b, 0);
      const serial = batch.length === 1 && isProcessIsolatedTestFile(batch[0]!);
      // Successful CI batch measurements separate test work from module loading.
      // Long-running parallel work achieves about three test seconds per wall
      // second; each module adds one test-second and each process one second.
      return sum + 1 +
        (serial
          ? work
          : Math.max(Math.max(...times), (work + batch.length) / 3));
    }, 0);
}

/** The integration profiles, in the order shards are planned and run. */
export const INTEGRATION_SHARD_SUITES = [
  "integration:legacy-tests-root",
  "integration:cli",
] as const;

/**
 * Split the integration profiles' files into `total` shards, longest first,
 * using their actual batch boundaries. Each shard's files, per profile.
 */
export function allocateIntegrationShards(
  plans: readonly SuiteFilePlan[],
  durations: Readonly<Record<string, number>>,
  total: number,
): SuiteFilePlan[][] {
  const files = sortedUnique(plans.flatMap((plan) => plan.files));
  files.sort((a, b) => (durations[b] ?? 1) - (durations[a] ?? 1));
  const profileFiles = plans.map((plan) => new Set(plan.files));
  const shards = Array.from({ length: total }, () => [] as string[]);
  const cost = (paths: string[]) =>
    plans.reduce((sum, plan, index) =>
      sum + estimateIntegrationProfileSeconds(
        paths.filter((path) => profileFiles[index]!.has(path)),
        durations,
        plan.suite === "integration:cli" ? 25 : 50,
      ), 0);
  for (const file of files) {
    const costs = shards.map((paths) => cost([...paths, file]));
    shards[costs.indexOf(Math.min(...costs))]!.push(file);
  }
  return shards.map((shard) => {
    const selected = new Set(shard);
    return plans.map((plan) => ({
      ...plan,
      files: plan.files.filter((path) => selected.has(path)),
    }));
  });
}

/**
 * Allocate both integration profiles from integration-durations.json, measured
 * from successful merge-queue shard logs. The scheduled "Integration durations"
 * workflow reports when that table has drifted; refresh it with
 * scripts/test/integration-durations.ts and the logs of every successful shard.
 */
export async function planIntegrationShard(
  shard: SuiteShard,
): Promise<SuiteFilePlan[]> {
  assertValidShard(shard);
  const plans = await Promise.all(
    INTEGRATION_SHARD_SUITES.map((suite) => planSuiteFiles({ suite })),
  );
  return allocateIntegrationShards(plans, integrationDurations, shard.total)[
    shard.index - 1
  ]!;
}

export function formatSuitePlan(
  plan: SuiteFilePlan,
): string {
  return `${JSON.stringify(plan)}\n`;
}

async function discoverCandidatePaths(
  suite: SuitePlanId,
  root: string,
  patterns?: readonly string[],
): Promise<string[]> {
  if (suite === "runtime:node" || suite === "runtime:bun") {
    const runtime = suite === "runtime:node" ? "node" : "bun";
    const files = listTestFiles(
      [...patterns?.length ? patterns : RUNTIME_PATTERNS[runtime]],
      root,
    );
    const relativePaths = files.map((path) =>
      normalizeRelativePath(root, path)
    );
    await assertOwnedPaths(relativePaths);
    return relativePaths;
  }

  if (patterns?.length) {
    throw new SuitePlannerError(
      2,
      `${suite} does not accept pattern arguments`,
    );
  }

  const discovery = await discoverTests({ root });
  if (discovery.violations.length > 0) {
    throw new SuitePlannerError(
      3,
      discovery.violations.map(({ path, reason }) => `${path}: ${reason}`).join(
        "\n",
      ),
    );
  }
  return discovery.inventory.map((entry) => entry.path);
}

async function selectProfileFiles(
  suite: SuitePlanId,
  candidates: readonly string[],
  root: string,
): Promise<string[]> {
  switch (suite) {
    case "unit:parallel":
      return candidates.filter((path) =>
        startsWithAny(path, UNIT_ROOTS) && isTsTest(path) &&
        !isIntegrationTest(path) &&
        !path.startsWith("src/workflow/__tests__/") &&
        !UNIT_PARALLEL_EXCLUSIONS.has(path)
      );
    case "unit:serial":
      return candidates.filter((path) => UNIT_SERIAL_FILES.includes(path));
    case "unit:cwd":
      return candidates.filter((path) => UNIT_CWD_FILES.includes(path));
    case "unit:cwd-exclusion":
      return candidates.filter((path) =>
        UNIT_CWD_EXCLUSION_FILES.includes(path)
      );
    case "integration:legacy-source-roots":
      return candidates.filter((path) =>
        startsWithAny(path, UNIT_ROOTS) && isTsTest(path) &&
        isIntegrationTest(path)
      );
    case "integration:legacy-tests-root":
    case "coverage:integration":
      return candidates.filter((path) =>
        path.startsWith("tests/") && isDenoDiscoveredTest(path) &&
        !path.startsWith("tests/bun/") &&
        !path.startsWith("tests/e2e/") &&
        !E2E_BINARY_FILES.includes(path)
      );
    case "e2e:rsc-browser":
      return candidates.filter((path) => E2E_RSC_BROWSER_FILES.includes(path));
    case "e2e:binary":
      return candidates.filter((path) => E2E_BINARY_FILES.includes(path));
    case "integration:cli":
      return candidates.filter((path) =>
        path.startsWith("cli/") && /\.integration\.test\.tsx?$/.test(path)
      );
    case "coverage:unit":
      return candidates.filter((path) =>
        startsWithAny(path, UNIT_ROOTS) && isTsTest(path) &&
        !isIntegrationTest(path) &&
        !path.startsWith("src/workflow/__tests__/")
      );
    case "runtime:node":
      return await selectRuntimeFiles("node", candidates, root);
    case "runtime:bun":
      return await selectRuntimeFiles("bun", candidates, root);
  }
}

async function selectRuntimeFiles(
  runtime: "node" | "bun",
  candidates: readonly string[],
  root: string,
): Promise<string[]> {
  const filtered = filterTestFiles(
    candidates.map((path) => resolve(root, path)),
    { exclude: [...RUNTIME_EXCLUSIONS[runtime]] },
    root,
  );
  const files: string[] = [];
  for (const path of filtered) {
    const source = await Deno.readTextFile(path);
    if (isDenoDependentTestSource(source)) continue;
    files.push(normalizeRelativePath(root, path));
  }
  return files;
}

async function assertOwnedPaths(paths: readonly string[]): Promise<void> {
  const discovery = await discoverTests({ paths });
  if (discovery.violations.length > 0) {
    throw new SuitePlannerError(
      3,
      discovery.violations.map(({ path, reason }) => `${path}: ${reason}`).join(
        "\n",
      ),
    );
  }
}

function isTsTest(path: string): boolean {
  return /\.test\.tsx?$/.test(path);
}

function isIntegrationTest(path: string): boolean {
  return /\.integration\.test\.tsx?$/.test(path);
}

function isDenoDiscoveredTest(path: string): boolean {
  return /(?:^|\/)(?:[^/]+[._]test|test)\.(?:js|mjs|ts|mts|jsx|tsx)$/.test(
    path,
  );
}

function startsWithAny(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => path.startsWith(root));
}

function normalizeRelativePath(root: string, path: string): string {
  return relative(root, resolve(root, path)).replaceAll("\\", "/");
}

function sortedUnique(paths: readonly string[]): string[] {
  return [
    ...new Set(
      paths.map((path) => path.replaceAll("\\", "/").replace(/^\.\//, "")),
    ),
  ].sort(compareOrdinal);
}

function compareOrdinal(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

class SuitePlannerError extends Error {
  constructor(readonly exitCode: number, message: string) {
    super(message);
  }
}

if (import.meta.main) {
  try {
    const [command, ...rawArgs] = Deno.args;
    if (command !== "plan") {
      throw new SuitePlannerError(
        2,
        "Usage: run-suite.ts plan --suite=<id>",
      );
    }
    const separator = rawArgs.indexOf("--");
    const optionArgs = separator === -1 ? rawArgs : rawArgs.slice(0, separator);
    const patterns = separator === -1 ? [] : rawArgs.slice(separator + 1);
    const flags = parseArgs(optionArgs, {
      string: ["suite", "root", "include", "exclude", "shard"],
      collect: ["include", "exclude"],
    });
    if (!flags.suite || !(flags.suite in RUNNERS)) {
      throw new SuitePlannerError(2, `Unknown suite: ${flags.suite ?? ""}`);
    }
    const plan = await planSuiteFiles({
      suite: flags.suite as SuitePlanId,
      ...(flags.root ? { root: flags.root } : {}),
      ...(patterns.length ? { patterns } : {}),
      ...(flags.include?.length ? { include: flags.include } : {}),
      ...(flags.exclude?.length ? { exclude: flags.exclude } : {}),
      ...(flags.shard ? { shard: parseShard(flags.shard) } : {}),
    });
    await Deno.stdout.write(new TextEncoder().encode(formatSuitePlan(plan)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    Deno.exit(error instanceof SuitePlannerError ? error.exitCode : 3);
  }
}

function parseShard(value: string): SuiteShard {
  const match = /^(\d+)\/(\d+)$/.exec(value);
  if (!match) throw new SuitePlannerError(2, `Invalid shard: ${value}`);
  return { index: Number(match[1]), total: Number(match[2]) };
}
