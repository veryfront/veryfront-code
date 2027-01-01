/**
 * Shared environment for every Deno-run test process, keeping task and
 * single-file runners consistent.
 */
export const DENO_TEST_ENV: Readonly<Record<string, string>> = Object.freeze({
  DENO_TESTING: "1",
  VF_DISABLE_LRU_INTERVAL: "1",
  SSR_TRANSFORM_PER_PROJECT_LIMIT: "0",
  REVALIDATION_PER_PROJECT_LIMIT: "0",
  NODE_ENV: "production",
  LOG_FORMAT: "text",
});

/** Bound the number of parallel unit files sharing a Deno process, including coverage. */
export const UNIT_FILES_PER_PROCESS = 100;

/** Unit-only environment enabling the first-party offline React transport. */
export const UNIT_DENO_TEST_ENV: Readonly<Record<string, string>> = Object
  .freeze({
    ...DENO_TEST_ENV,
    VERYFRONT_TEST_OFFLINE_REACT: "1",
  });

export const LOOPBACK_ALLOW_NET =
  "--allow-net=127.0.0.1,localhost,0.0.0.0,[::1],[::]";

export const LOOPBACK_TEST_PERMISSIONS: readonly string[] = Object.freeze([
  "--allow-read",
  "--allow-write",
  "--allow-env",
  // Unit tests are trusted code. Deno does not apply parent network grants to
  // spawned executables, so OS-level child-process egress isolation is a
  // separate boundary; provider credentials are still removed from child env.
  "--allow-run",
  "--allow-sys",
  "--allow-ffi",
  LOOPBACK_ALLOW_NET,
]);

const DENO_PERMISSION_SHORT_FLAGS = new Set([
  "-A",
  "-E",
  "-I",
  "-N",
  "-P",
  "-R",
  "-S",
  "-W",
]);

/** Return whether forwarded Deno arguments can alter process permissions. */
export function hasDenoPermissionFlag(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") return false;
    const name = arg.split("=", 1)[0]!;
    if (
      DENO_PERMISSION_SHORT_FLAGS.has(name) ||
      /^--(?:allow|deny)(?:-|$)/.test(name)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Live inference providers and Veryfront APIs no test process may reach. Lanes
 * that record against live services on purpose (test:record,
 * test:tool-search-live, test:local-inference) do not run through the suite
 * runner and stay exempt. Without a base URL the framework falls back to
 * production's API, so a test with a fixture token (vf_test) would otherwise
 * call it and leave failed API key audits there.
 */
export const PROVIDER_EGRESS_HOSTS: readonly string[] = Object.freeze([
  "api.veryfront.com",
  "api.veryfront.org",
  "api.openai.com",
  "api.anthropic.com",
  "generativelanguage.googleapis.com",
  "api.mistral.ai",
  "api.groq.com",
  "api.deepseek.com",
  "openrouter.ai",
  "mcp.context7.com",
]);

export const PROVIDER_EGRESS_DENY_NET = `--deny-net=${
  PROVIDER_EGRESS_HOSTS.join(",")
}`;

/** Provider credentials and endpoint overrides ordinary test lanes must not inherit. */
export const PROVIDER_ENV_KEYS: readonly string[] = Object.freeze([
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_API_KEY",
  "VERYFRONT_API_BASE_URL",
  "VERYFRONT_API_URL",
  "VERYFRONT_PUBLIC_API_BASE_URL",
  "VERYFRONT_PROJECT_SLUG",
  "AG_UI_EVAL_PROJECT_SLUG",
  "TENANT_PROJECT_SLUG",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "GOOGLE_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GOOGLE_GEMINI_BASE_URL",
  "MISTRAL_API_KEY",
  "MISTRAL_BASE_URL",
  "GROQ_API_KEY",
  "GROQ_BASE_URL",
  "DEEPSEEK_API_KEY",
  "DEEPSEEK_BASE_URL",
  "OPENROUTER_API_KEY",
  "OPENROUTER_BASE_URL",
  "CONTEXT7_API_KEY",
]);

// Git's repository-local environment (git rev-parse --local-env-vars) must not
// follow a pre-push hook into the independent repositories created by tests.
const GIT_REPOSITORY_ENV_KEYS: readonly string[] = Object.freeze([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_CONFIG",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_DIR",
  "GIT_GRAFT_FILE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_INTERNAL_SUPER_PREFIX",
  "GIT_NAMESPACE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_REPLACE_REF_BASE",
  "GIT_SHALLOW_FILE",
  "GIT_WORK_TREE",
]);

// Test hygiene: tests run against loopback servers with no outside proxy. The
// egress guard refuses requests that a matching NO_PROXY would send around its
// proxy, so an inherited NO_PROXY=localhost fails its tests; dropping NO_PROXY
// alone would then send loopback traffic to an inherited HTTP(S)_PROXY.
// Tradeoff: the test process cannot download modules through a proxy, so in a
// proxy-only shell cache dependencies first (`deno install`).
const PROXY_ENV_KEYS: readonly string[] = Object.freeze([
  "ALL_PROXY",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
]);

export function buildTestProcessEnv(
  parentEnv: Readonly<Record<string, string>>,
  overrides: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const env = { ...parentEnv, ...overrides };
  // Windows environment names are case-insensitive, so a credential inherited
  // as OpenAI_Api_Key would survive an exact-case delete. Match by folded name.
  const scrubbed = new Set<string>([
    ...PROVIDER_ENV_KEYS,
    ...GIT_REPOSITORY_ENV_KEYS,
    ...PROXY_ENV_KEYS,
  ]);
  for (const key of Object.keys(env)) {
    const normalizedKey = key.toUpperCase();
    // Hooks export Git repository selectors. Fixture Git commands must discover
    // their own repository from cwd, never reconfigure the checkout being pushed.
    if (
      scrubbed.has(normalizedKey) ||
      /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(normalizedKey)
    ) {
      delete env[key];
    }
  }
  return env;
}

/** Tests that intentionally change the process working directory. */
export const UNIT_CWD_FILES: readonly string[] = Object.freeze([
  "cli/auth/login.test.ts",
  "cli/commands/build/embedded-preset-flags.test.ts",
  "cli/commands/schedule/handler.test.ts",
  "cli/commands/skills/validate.test.ts",
  "src/platform/compat/process.test.ts",
  "src/testing/cwd.test.ts",
]);

/** Two files that share one process on purpose, to prove the cross-file working-directory lock. */
export const UNIT_CWD_EXCLUSION_FILES: readonly string[] = Object.freeze([
  "src/testing/cwd-exclusion-a.test.ts",
  "src/testing/cwd-exclusion-b.test.ts",
]);

/** Tests that require a quiet process because they own process-global lifecycle or measurement. */
export const UNIT_SERIAL_FILES: readonly string[] = Object.freeze([
  "extensions/ext-bundler-esbuild/src/esbuild-bundler.test.ts",
  "src/agent/child-run/result-summary.test.ts",
  // The pool charges process RSS growth from other test files to busy workers.
  "src/data/server-data-fetcher.test.ts",
  "src/routing/api/handler.test.ts",
  "src/routing/api/module-loader/loader.test.ts",
  "src/routing/api/route-executor.test.ts",
  "src/security/sandbox/route-request-stream.test.ts",
  "src/security/sandbox/worker-pool.test.ts",
  "src/server/handlers/request/api/pages-api-handler.test.ts",
  // Native watcher delivery is measured against a fixed deadline. Keep file-writing peers out.
  "src/platform/adapters/runtime/deno/filesystem-adapter.test.ts",
  "src/platform/compat/process/command.test.ts",
  "src/transforms/mdx/esm-module-loader/utils/source-spans.test.ts",
]);

const PROJECT_CODE_MARKER_TEST =
  "tests/integration/security/project-code-marker.test.ts";

const MUTABLE_ERROR_TEST =
  "src/server/handlers/request/project-run-execute.handler.test.ts";

/**
 * Files that need a process of their own.
 *
 * A file that can change the working directory must be listed here, even when
 * it uses `withCwd`. That includes a file that only reaches a change through
 * code it imports, such as a command that changes into the project it creates.
 * `tests/integration/ci/process-isolated-cwd.test.ts` enforces this.
 *
 * The working directory belongs to the whole process, and `withCwd` only
 * orders the files that also take its lock. Any other file can
 * read the working directory while it points at a temporary folder. esbuild,
 * for example, records `process.cwd()` when its module loads and spawns every
 * later service in that folder. Once the folder is removed, every bundle in
 * that file fails.
 */
const PROCESS_ISOLATED_TEST_FILES = new Set([
  MUTABLE_ERROR_TEST,
  // Reads the source tree twice; CLI startup fixtures create and remove source
  // copies there. Finish their batches before this audit walks and reads paths.
  "tests/integration/ci/process-isolated-cwd.test.ts",
  ...UNIT_CWD_FILES,
  ...UNIT_SERIAL_FILES,
  "cli/commands/demo/demo.test.ts",
  "cli/commands/deploy/command.integration.test.ts",
  "cli/commands/dev/dev-output.integration.test.ts",
  "cli/commands/init/handler.test.ts",
  "cli/commands/init/init-command.test.ts",
  "cli/commands/init/init.integration.test.ts",
  "cli/commands/up/command.test.ts",
  "cli/router.test.ts",
  "tests/integration/adapters/shell-adapter.test.ts",
  "tests/integration/cli/commands/init-remote-template.test.ts",
  "tests/integration/cli/commands/knowledge-export.test.ts",
  "tests/integration/cli/commands/unlinked-project.test.ts",
  "tests/integration/cli/integration/error-context.test.ts",
  "tests/integration/cli/integration/exit-after-output.test.ts",
  "tests/integration/cli/integration/init-handler-json.test.ts",
  "tests/integration/cli/integration/interruption.test.ts",
  "tests/integration/cli/merge-preview.integration.test.ts",
  "tests/integration/cli/knowledge-source-origin.test.ts",
  "tests/integration/cli/knowledge-local-allocation.test.ts",
  "tests/integration/cli/studio-config.integration.test.ts",
  "tests/integration/cli/mcp/standalone-auth-scaffold.test.ts",
  "tests/integration/integrations/generation-precondition.test.ts",
  // The worker pool charges process RSS growth to active requests, including allocations by peers.
  // These drive the real pool and hold a worker busy for seconds, so a peer's allocation in
  // that window is attributed to the worker and breaches its 512 MiB budget.
  "tests/integration/rendering/isolated-error-pages.test.ts",
  "tests/integration/data/isolated-data-environment.test.ts",
  "tests/integration/rendering/isolated-app-router.test.ts",
  "tests/integration/rendering/isolated-client-pages.test.ts",
  "tests/integration/rendering/isolated-content-pages.test.ts",
  "tests/integration/rendering/isolated-render-environment.test.ts",
  "tests/integration/rendering/isolated-page-framework-imports.test.ts",
  "tests/integration/rendering/isolated-page-packages.test.ts",
  "tests/integration/rendering/isolated-page-render.test.ts",
  "tests/integration/rendering/overlapping-page-renders.test.ts",
  "tests/integration/rendering/preview-render-stage.test.ts",
  "tests/integration/rendering/preview-render-trial.test.ts",
  "tests/integration/rendering/project-react-version.test.ts",
  "tests/integration/rendering/project-render-stage-target.test.ts",
  "tests/integration/rendering/project-render-trial-outcomes.test.ts",
  "tests/integration/rendering/project-render-trial.test.ts",
  "tests/integration/rendering/page-without-data-function.test.ts",
  "tests/integration/rendering/pipeline-worker-isolation.test.ts",
  // Short busy windows, but the same accounting: a peer allocation during one is charged to it.
  "tests/integration/rendering/isolated-page-check.test.ts",
  "tests/integration/rendering/isolated-server-surfaces.test.ts",
  "tests/integration/rendering/isolated-stored-pages.test.ts",
  "tests/integration/rendering/template-pages-worker-isolation.test.ts",
  "tests/integration/rendering/worker-npm-imports.test.ts",
  "tests/integration/security/application-auth/application-auth.integration.test.ts",
  "tests/integration/security/project-process-modules.test.ts",
  "tests/integration/security/isolated-admitted-agent-api-route.test.ts",
  "tests/integration/security/isolated-agent-api-route.test.ts",
  "tests/integration/security/isolated-agent-lists.test.ts",
  "tests/integration/security/isolated-agent-tools.test.ts",
  "tests/integration/security/isolated-inline-agent-api-route.test.ts",
  "tests/integration/security/isolated-rag-store-api-route.test.ts",
  "tests/integration/security/isolated-route-agent-handoff.test.ts",
  "tests/integration/security/isolated-streaming-api-route.test.ts",
  // The marker starts multiple source runners. Keep their deno cache writes
  // apart from peer read audits and their fail-fast flag local to this file.
  PROJECT_CODE_MARKER_TEST,
  "tests/integration/security/project-worker-environment.test.ts",
  "tests/integration/security/isolated-eval-runs.test.ts",
  "tests/integration/security/isolated-task-runs.test.ts",
  "tests/integration/security/isolated-workflow-runs.test.ts",
  "tests/integration/security/project-work.test.ts",
  "tests/integration/security/sandbox/provisional-page-renders.test.ts",
  "tests/integration/security/sandbox/source-runner-npm.test.ts",
  // Spins a worker for a full second under a 256 MiB budget and expects the wall-time
  // limit to stop it, so a peer's allocation in that second ends it on memory instead.
  "tests/integration/security/sandbox/worker-pool-limits.test.ts",
  // Both rebuild dist/framework-src by removing it first. Source runners
  // audit that tree before starting a worker and reject a disappearing path.
  "tests/integration/transforms/framework-capture-binary.test.ts",
  "tests/integration/vfs-proxy-mode-e2e.test.ts",
  "tests/integration/semantic-unit-boundary/cli/scaffold/missing-parent-race.test.ts",
  "tests/integration/semantic-unit-boundary/cli/shared/project-api-url.test.ts",
]);

/** Keep optional stack capture out of the isolated test that replaces global Error. */
export function denoLeakTraceFlags(files: readonly string[]): string[] {
  // Deno's timer stack capture constructs the mutable global Error after scheduling.
  // A non-callable Error makes tracing throw before the caller can clear its timer.
  return files.length === 1 && files[0] === MUTABLE_ERROR_TEST
    ? []
    : ["--trace-leaks"];
}

/** Whether a test file runs alone in its own Deno process. */
export function isProcessIsolatedTestFile(file: string): boolean {
  return PROCESS_ISOLATED_TEST_FILES.has(file);
}

/** Keep tests with process-wide state in their own process, including in coverage shards. */
export function partitionDenoSuiteFiles(
  files: readonly string[],
  maxFilesPerProcess: number | null,
): string[][] {
  const batches: string[][] = [];
  let parallel: string[] = [];
  for (const file of files) {
    if (PROCESS_ISOLATED_TEST_FILES.has(file)) {
      if (parallel.length > 0) batches.push(parallel);
      parallel = [];
      batches.push([file]);
    } else {
      // Coverage shards can mix the cwd lock probes with ordinary tests. Only
      // the probes may share a process while they change the working directory.
      if (
        parallel.length > 0 &&
        UNIT_CWD_EXCLUSION_FILES.includes(parallel[0]!) !==
          UNIT_CWD_EXCLUSION_FILES.includes(file)
      ) {
        batches.push(parallel);
        parallel = [];
      }
      parallel.push(file);
      if (parallel.length === maxFilesPerProcess) {
        batches.push(parallel);
        parallel = [];
      }
    }
  }
  if (parallel.length > 0 || batches.length === 0) batches.push(parallel);
  return batches;
}

/**
 * Starting all remaining marker servers outlasts the batch monitor's grace
 * period. Let Deno print the first assertion before the monitor interrupts it.
 */
export function denoBatchFailureFlags(
  files: readonly string[],
  flags: readonly string[],
): string[] {
  if (files.length !== 1 || files[0] !== PROJECT_CODE_MARKER_TEST) return [];
  const explicit = flags.some((arg) =>
    arg === "--fail-fast" || arg.startsWith("--fail-fast=")
  );
  return explicit ? [] : ["--fail-fast"];
}

/** Whether a batch may use Deno's parallel module workers. */
export function shouldRunDenoBatchInParallel(
  defaultParallel: boolean,
  files: readonly string[],
): boolean {
  return defaultParallel &&
    !(files.length === 1 && PROCESS_ISOLATED_TEST_FILES.has(files[0]!));
}

export type TestLevel = "unit" | "integration" | "e2e";

export type TestRunner = "deno" | "node" | "bun" | "playwright";

export type LeafTestSuiteId = "unit" | "integration" | "e2e" | "runtime";

export interface RuntimeVariant {
  readonly id: "node" | "bun";
  readonly runner: Exclude<TestRunner, "deno" | "playwright">;
  readonly owner: string;
}

export interface LeafTestSuite {
  readonly id: LeafTestSuiteId;
  readonly level: TestLevel;
  readonly pathSelectors: readonly string[];
  readonly runner: TestRunner;
  readonly prOwner: string;
  readonly scheduledOwner?: string;
  readonly supportExclusions: readonly string[];
  readonly runtimeVariants?: readonly RuntimeVariant[];
}

export interface ResolvedLeafSuiteOwner {
  readonly level: TestLevel;
  readonly suite: LeafTestSuiteId;
  readonly runner: TestRunner;
}

export const TEST_SUPPORT_EXCLUSIONS = Object.freeze([
  "tests/**/fixtures/**",
  "tests/**/support/**",
]);

export const LEAF_TEST_SUITES: readonly LeafTestSuite[] = Object.freeze([
  {
    id: "unit",
    level: "unit",
    pathSelectors: [
      "src/",
      "cli/",
      "extensions/",
      "templates/",
      "scripts/",
      "react/",
    ],
    runner: "deno",
    prOwner: "test-architecture",
    supportExclusions: TEST_SUPPORT_EXCLUSIONS,
  },
  {
    id: "integration",
    level: "integration",
    pathSelectors: ["tests/integration/"],
    runner: "deno",
    prOwner: "test-architecture",
    supportExclusions: TEST_SUPPORT_EXCLUSIONS,
  },
  {
    id: "e2e",
    level: "e2e",
    pathSelectors: ["tests/e2e/"],
    runner: "deno",
    prOwner: "test-architecture",
    supportExclusions: TEST_SUPPORT_EXCLUSIONS,
  },
  {
    id: "runtime",
    level: "unit",
    pathSelectors: [],
    runner: "deno",
    prOwner: "test-architecture",
    scheduledOwner: "runtime-compat",
    supportExclusions: TEST_SUPPORT_EXCLUSIONS,
    runtimeVariants: [
      { id: "node", runner: "node", owner: "runtime-compat" },
      { id: "bun", runner: "bun", owner: "runtime-compat" },
    ],
  },
]);

export function resolveLeafSuiteOwners(
  path: string,
  suites: readonly LeafTestSuite[] = LEAF_TEST_SUITES,
): ResolvedLeafSuiteOwner[] {
  const normalized = normalizeProjectPath(path);
  return suites.flatMap((suite) =>
    suite.pathSelectors
      .map(normalizeSelector)
      .filter((selector) => normalized.startsWith(selector))
      .map(() => ({
        level: suite.level,
        suite: suite.id,
        runner: suite.runner,
      }))
  );
}

export function validateLeafSuiteRegistry(
  suites: readonly LeafTestSuite[] = LEAF_TEST_SUITES,
): void {
  const seenSelectors = new Set<string>();

  for (const suite of suites) {
    readOwnDataProperty(suite, "id");
    readOwnDataProperty(suite, "level");
    readOwnDataProperty(suite, "runner");
    readOwnDataProperty(suite, "prOwner");
    const pathSelectors = readOwnDataProperty(suite, "pathSelectors");
    readOwnDataProperty(suite, "supportExclusions");

    for (const selector of pathSelectors) {
      const normalized = normalizeSelector(selector);
      if (seenSelectors.has(normalized)) {
        throw new Error(
          `Leaf suite registry has duplicate selector ${normalized}`,
        );
      }
      seenSelectors.add(normalized);

      const owners = resolveLeafSuiteOwners(
        `${normalized}owner-probe.test.ts`,
        suites,
      );
      if (owners.length > 1) {
        throw new Error(
          `Leaf suite registry has multiple canonical owners for ${normalized}: ${
            owners.map((owner) => owner.suite).join(", ")
          }`,
        );
      }
    }
  }
}

function readOwnDataProperty<K extends keyof LeafTestSuite>(
  suite: LeafTestSuite,
  key: K,
): LeafTestSuite[K] {
  const descriptor = Object.getOwnPropertyDescriptor(suite, key);
  if (!descriptor || !Object.hasOwn(descriptor, "value")) {
    throw new Error(`Leaf suite record must own ${String(key)}`);
  }
  if (
    (key === "pathSelectors" || key === "supportExclusions") &&
    !Array.isArray(descriptor.value)
  ) {
    throw new Error(`Leaf suite record ${String(key)} must be an array`);
  }
  return descriptor.value as unknown as LeafTestSuite[K];
}

function normalizeSelector(selector: string): string {
  const normalized = normalizeProjectPath(selector);
  if (!normalized.endsWith("/")) {
    throw new Error(`Leaf suite selector must end with /: ${selector}`);
  }
  return normalized;
}

function normalizeProjectPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}
