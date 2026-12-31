import { stripVTControlCharacters } from "node:util";
import { parseArgs } from "#std/flags";
import type { SuitePlanId } from "./run-suite.ts";
import {
  buildTestProcessEnv,
  DENO_TEST_ENV,
  hasDenoPermissionFlag,
  LOOPBACK_TEST_PERMISSIONS,
  partitionDenoSuiteFiles,
  PROJECT_CODE_MARKER_TEST,
  PROVIDER_EGRESS_DENY_NET,
  shouldRunDenoBatchInParallel,
  UNIT_DENO_TEST_ENV,
} from "./suites.ts";

export { LOOPBACK_ALLOW_NET } from "./suites.ts";

type DenoSuitePlanId = Exclude<
  SuitePlanId,
  "runtime:node" | "runtime:bun"
>;

/**
 * How one Deno suite executes. Every flag decision is an explicit field so a
 * new lane cannot silently inherit less isolation than the others: the prior
 * hand-written flag branches had already drifted (integration:cli ran with no
 * preload, no deny-net, and no trace-leaks; the legacy tests root skipped
 * deny-net; coverage skipped trace-leaks) and nothing noticed.
 */
export interface DenoSuiteProfile {
  /** Merged over the parent env after provider credentials are removed. */
  readonly env: Readonly<Record<string, string>>;
  /** Network authority rendered for this lane. */
  readonly network: "loopback" | "provider-deny";
  /** Install src/testing/preload.ts (test isolation + unpinned transport). */
  readonly preload: boolean;
  /** Deny egress to live inference providers. */
  readonly denyNet: boolean;
  /** Required when denyNet is false: why this lane may reach live services. */
  readonly denyNetOptOutReason?: string;
  /** Leaks are load-dependent; the first failure must carry the stack. */
  readonly traceLeaks: boolean;
  readonly parallel: boolean;
  /** Raise the V8 old-space ceiling for memory-heavy lanes. */
  readonly heap: boolean;
  /** Collect coverage into --coverage-dir (default "coverage"). */
  readonly coverage: boolean;
  /** Start a fresh Deno process after this many files; null keeps one process. */
  readonly maxFilesPerProcess: number | null;
  /** Genuinely suite-specific flags, rendered before the file list. */
  readonly extraFlags: readonly string[];
}

const UNIT_PROFILE: DenoSuiteProfile = {
  env: UNIT_DENO_TEST_ENV,
  network: "loopback",
  preload: true,
  denyNet: true,
  traceLeaks: true,
  parallel: true,
  heap: true,
  coverage: false,
  maxFilesPerProcess: 100,
  extraFlags: [],
};

export const DENO_SUITE_PROFILES: Readonly<
  Record<DenoSuitePlanId, DenoSuiteProfile>
> = Object.freeze({
  "unit:parallel": UNIT_PROFILE,
  // These tests deliberately mutate process-global adapter state.
  "unit:serial": {
    ...UNIT_PROFILE,
    parallel: false,
    maxFilesPerProcess: null,
  },
  // Working-directory assertions cannot share a process with parallel peers.
  "unit:cwd": {
    ...UNIT_PROFILE,
    parallel: false,
    maxFilesPerProcess: null,
  },
  // This two-file regression only observes cross-isolate overlap when both
  // participants run together, even if the parent suite is memory-limited.
  "unit:cwd-exclusion": {
    ...UNIT_PROFILE,
    env: { ...DENO_TEST_ENV, DENO_JOBS: "2" },
  },
  "integration:legacy-source-roots": {
    env: DENO_TEST_ENV,
    network: "provider-deny",
    preload: true,
    denyNet: true,
    traceLeaks: true,
    parallel: true,
    heap: false,
    coverage: false,
    maxFilesPerProcess: 25,
    extraFlags: [],
  },
  "integration:legacy-tests-root": {
    env: DENO_TEST_ENV,
    network: "provider-deny",
    preload: true,
    denyNet: true,
    traceLeaks: true,
    parallel: true,
    heap: false,
    coverage: false,
    maxFilesPerProcess: 50,
    // Belt and braces: the planner already excludes these, and the ignore
    // keeps a stray positional path from pulling them back in.
    extraFlags: [
      "--ignore=tests/bun,tests/e2e," +
      "tests/integration/compiled-binary-e2e.memory-recycle.test.ts," +
      "tests/integration/compiled-binary-e2e.module-load-guard.test.ts," +
      "tests/integration/compiled-binary-e2e.shard-1.test.ts," +
      "tests/integration/compiled-binary-e2e.shard-2.test.ts," +
      "tests/integration/compiled-binary-e2e.shard-3.test.ts",
    ],
  },
  "integration:cli": {
    env: DENO_TEST_ENV,
    network: "provider-deny",
    preload: true,
    denyNet: true,
    traceLeaks: true,
    parallel: true,
    heap: false,
    coverage: false,
    maxFilesPerProcess: 25,
    extraFlags: [],
  },
  "coverage:unit": {
    ...UNIT_PROFILE,
    coverage: true,
    maxFilesPerProcess: null,
    extraFlags: ["--fail-fast", "--ignore=tests,src/workflow/__tests__"],
  },
  "coverage:integration": {
    env: DENO_TEST_ENV,
    network: "provider-deny",
    preload: true,
    denyNet: true,
    traceLeaks: true,
    parallel: true,
    heap: true,
    coverage: true,
    maxFilesPerProcess: null,
    extraFlags: ["--fail-fast"],
  },
  // Spawns real servers and a Chromium page per test; not parallel and not
  // memory-bound, but the harness itself is a framework test process.
  "e2e:rsc-browser": {
    env: DENO_TEST_ENV,
    network: "provider-deny",
    preload: true,
    denyNet: true,
    traceLeaks: true,
    parallel: false,
    heap: false,
    coverage: false,
    maxFilesPerProcess: null,
    extraFlags: [],
  },
  // The compiled binary under test inherits this process env, and the lane
  // has always exercised it with a clean production-like environment, so the
  // shared test prefix stays off. VERYFRONT_BINARY* passthrough still works
  // because the spawned `deno test` inherits the parent env. The preload and
  // deny-net apply to the harness process only, never to the binary.
  // The shard files run in parallel against one compiled binary; see
  // DENO_SUITE_DEFAULT_ENV for the worker count.
  "e2e:binary": {
    env: {},
    network: "provider-deny",
    preload: true,
    denyNet: true,
    traceLeaks: true,
    parallel: true,
    heap: false,
    coverage: false,
    maxFilesPerProcess: null,
    extraFlags: [],
  },
});

/**
 * Env defaults a caller's own environment may override, unlike a profile's
 * `env`. e2e:binary runs its four files (three shards sized for the 4 vCPU CI
 * runner, see COMPILED_BINARY_E2E_SHARD_COUNT, plus the memory-recycle file)
 * at once; a caller-set DENO_JOBS still bounds that, and the files then share
 * the one compiled binary one after another.
 */
const DENO_SUITE_DEFAULT_ENV: Readonly<
  Partial<Record<DenoSuitePlanId, Readonly<Record<string, string>>>>
> = Object.freeze({
  "e2e:binary": { DENO_JOBS: "4" },
});

/**
 * The child env for a suite: defaults, then the caller's env, then the profile.
 * e2e:binary also gets a new run id per invocation, which its files share to
 * reuse the one binary compiled for this run (see ensureBinaryCompiled).
 */
export function buildDenoSuiteProcessEnv(
  suite: DenoSuitePlanId,
  parentEnv: Readonly<Record<string, string>>,
): Record<string, string> {
  return buildTestProcessEnv(
    { ...DENO_SUITE_DEFAULT_ENV[suite], ...parentEnv },
    suite === "e2e:binary"
      ? {
        ...DENO_SUITE_PROFILES[suite].env,
        VERYFRONT_BINARY_E2E_RUN_ID: crypto.randomUUID(),
      }
      : DENO_SUITE_PROFILES[suite].env,
  );
}

interface DenoSuiteCommandOptions {
  readonly coverageDir?: string;
  readonly parallel?: boolean;
  readonly passthroughArgs?: readonly string[];
}

interface ParsedDenoSuiteArgs extends DenoSuiteCommandOptions {
  readonly suite?: string;
  readonly passthroughArgs: readonly string[];
}

export function parseDenoSuiteArgs(
  args: readonly string[],
): ParsedDenoSuiteArgs {
  const adapterArgs: string[] = [];
  const passthroughArgs: string[] = [];

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--suite" || arg === "--coverage-dir") {
      adapterArgs.push(arg);
      if (index + 1 < args.length) adapterArgs.push(args[++index]);
    } else if (
      arg.startsWith("--suite=") || arg.startsWith("--coverage-dir=")
    ) {
      adapterArgs.push(arg);
    } else {
      passthroughArgs.push(arg);
    }
  }

  const flags = parseArgs(adapterArgs, {
    string: ["suite", "coverage-dir"],
  });
  return {
    ...(flags.suite ? { suite: flags.suite } : {}),
    ...(flags["coverage-dir"] ? { coverageDir: flags["coverage-dir"] } : {}),
    passthroughArgs,
  };
}

export function buildDenoSuiteCommandArgs(
  suite: DenoSuitePlanId,
  files: readonly string[],
  options: DenoSuiteCommandOptions = {},
): string[] {
  const profile = DENO_SUITE_PROFILES[suite];
  const parallel = options.parallel ?? profile.parallel;
  const passthroughArgs = options.passthroughArgs ?? [];
  if (hasDenoPermissionFlag(passthroughArgs)) {
    throw new Error(
      "Deno suite profiles do not accept forwarded permission flags",
    );
  }
  return [
    "test",
    ...(profile.preload ? ["--preload=src/testing/preload.ts"] : []),
    "--no-check",
    ...(profile.traceLeaks ? ["--trace-leaks"] : []),
    ...(parallel ? ["--parallel"] : []),
    ...(profile.network === "loopback" ? LOOPBACK_TEST_PERMISSIONS : [
      "--allow-all",
      ...(profile.denyNet ? [PROVIDER_EGRESS_DENY_NET] : []),
    ]),
    ...(profile.heap ? ["--v8-flags=--max-old-space-size=8192"] : []),
    ...(profile.coverage
      ? [`--coverage=${options.coverageDir ?? "coverage"}`]
      : []),
    ...profile.extraFlags,
    // Starting the remaining marker servers outlasts the batch monitor's
    // grace period. Let Deno print the first assertion before it interrupts.
    ...(files.length === 1 && files[0] === PROJECT_CODE_MARKER_TEST &&
        !profile.extraFlags.includes("--fail-fast") &&
        !passthroughArgs.some((arg) =>
          arg === "--fail-fast" || arg.startsWith("--fail-fast=")
        )
      ? ["--fail-fast"]
      : []),
    "--unstable-worker-options",
    "--unstable-net",
    ...passthroughArgs,
    ...files,
  ];
}

/** Match the pretty reporter's result lines, excluding captured test output. */
export function createDenoFailureDetector() {
  const decoder = new TextDecoder();
  let pending = "";
  let inOutput = false;
  return (chunk: Uint8Array): boolean => {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split(
      "\n",
    );
    // Only the result suffix matters. Do not retain arbitrarily long log lines.
    pending = lines.pop()!.slice(-512);
    for (const raw of lines) {
      const line = stripVTControlCharacters(raw).trimEnd();
      const marker =
        /^-+ (?:pre-test |post-test )?output -+$|-{5} (?:pre-test |post-test )?output( end) -{5}$/
          .exec(
            line,
          );
      if (marker) inOutput = !marker[1];
      if (
        !inOutput &&
        / \.\.\. FAILED (?:\(due to \d+ failed steps?\) )?\(\d[^)]*\)$/.test(
          line,
        )
      ) {
        return true;
      }
    }
    return false;
  };
}

/**
 * Deno reports nested failures before the enclosing suite finishes. Even
 * --fail-fast waits for running suites, so a blocked sibling can prevent the
 * shard from ever receiving a status. Give normal failures time to print
 * their stacks, then ask Deno to list pending tests and exit.
 */
export async function waitForIntegrationBatch(
  child: Deno.ChildProcess,
  { output = Deno.stdout.writable, graceMs = 30_000 }: {
    output?: WritableStream<Uint8Array>;
    graceMs?: number;
  } = {},
): Promise<Deno.CommandStatus> {
  const failed = createDenoFailureDetector();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let exited = false;
  let interrupted = false;

  function interrupt() {
    interrupted = true;
    console.error(
      "[integration] Batch did not exit after a failed test. Interrupting Deno.",
    );
    child.kill("SIGINT");
    // A worker can install its own signal handler.
    timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
  }

  const monitor = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      if (!exited && timer === undefined && failed(chunk)) {
        timer = setTimeout(interrupt, graceMs);
      }
    },
  });
  const [status] = await Promise.all([
    child.status.then((status) => {
      exited = true;
      clearTimeout(timer);
      return status;
    }),
    child.stdout.pipeThrough(monitor).pipeTo(output, { preventClose: true }),
  ]);
  if (interrupted && status.success) {
    throw new Error("Integration batch reported a failure before interruption");
  }
  return status;
}

/** Report the raw child termination before preserving its failure exit code. */
export function handleDenoSuiteStatus(
  status: Deno.CommandStatus,
  suite: DenoSuitePlanId,
  batch: number,
  totalBatches: number,
  effects: {
    report: (message: string) => void;
    exit: (code: number) => never;
  } = { report: (message) => console.error(message), exit: Deno.exit },
): void {
  if (status.success) return;
  effects.report(
    `[test-suite] ${suite} batch ${batch}/${totalBatches} failed: exit code=${status.code}, signal=${status.signal}`,
  );
  effects.exit(status.code);
}

if (import.meta.main) {
  const flags = parseDenoSuiteArgs(Deno.args);
  if (!flags.suite || !(flags.suite in DENO_SUITE_PROFILES)) {
    console.error("Usage: run-deno-suite.ts --suite=<Deno suite profile>");
    Deno.exit(2);
  }

  const suite = flags.suite as DenoSuitePlanId;
  if (hasDenoPermissionFlag(flags.passthroughArgs)) {
    console.error(
      "Deno suite profiles do not accept forwarded permission flags",
    );
    Deno.exit(2);
  }
  const { planSuiteFiles } = await import("./run-suite.ts");
  const plan = await planSuiteFiles({ suite });
  const profile = DENO_SUITE_PROFILES[suite];
  const batches = partitionDenoSuiteFiles(
    plan.files,
    profile.maxFilesPerProcess,
  );

  for (const [index, files] of batches.entries()) {
    if (batches.length > 1) {
      console.log(
        `[test-suite] ${suite} batch ${
          index + 1
        }/${batches.length} (${files.length} files)`,
      );
    }
    const child = new Deno.Command("deno", {
      args: buildDenoSuiteCommandArgs(suite, files, {
        ...(flags.coverageDir ? { coverageDir: flags.coverageDir } : {}),
        parallel: shouldRunDenoBatchInParallel(profile.parallel, files),
        passthroughArgs: flags.passthroughArgs,
      }),
      clearEnv: true,
      env: buildDenoSuiteProcessEnv(suite, Deno.env.toObject()),
      stdin: "inherit",
      stdout: "piped",
      stderr: "inherit",
    }).spawn();
    const status = await waitForIntegrationBatch(child);
    handleDenoSuiteStatus(status, suite, index + 1, batches.length);
  }
}
