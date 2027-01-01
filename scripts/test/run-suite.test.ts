import integrationDurations from "./integration-durations.json" with {
  type: "json",
};
import { walk } from "#std/fs/walk";
import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { relative } from "node:path";
import { DENO_ONLY_TESTS } from "../../tests/deno-only-tests.mjs";
import {
  filterTestFiles,
  isDenoDependentTestSource,
  listTestFiles,
} from "../../tests/test-file-utils.mjs";
import {
  buildDenoSuiteCommandArgs,
  buildDenoSuiteProcessEnv,
  createDenoFailureDetector,
  DENO_SUITE_PROFILES,
  handleDenoSuiteStatus,
  LOOPBACK_ALLOW_NET,
  parseDenoSuiteArgs,
} from "./run-deno-suite.ts";
import {
  LEAF_TEST_SUITES,
  partitionDenoSuiteFiles,
  PROVIDER_EGRESS_DENY_NET,
  shouldRunDenoBatchInParallel,
} from "./suites.ts";
import { classifyTestPath } from "./test-layout.ts";
import {
  estimateIntegrationProfileSeconds,
  formatSuitePlan,
  planIntegrationShard,
  planSuiteFiles,
  selectDurationShard,
  selectOrdinalShard,
  type SuitePlanId,
} from "./run-suite.ts";

const UNIT_CWD_FILES = [
  "cli/auth/login.test.ts",
  "cli/commands/build/embedded-preset-flags.test.ts",
  "cli/commands/schedule/handler.test.ts",
  "cli/commands/skills/validate.test.ts",
  "src/platform/compat/process.test.ts",
  "src/testing/cwd.test.ts",
];

const WORKER_POOL_UNIT_FILES = [
  "src/data/server-data-fetcher.test.ts",
  "src/routing/api/handler.test.ts",
  "src/routing/api/module-loader/loader.test.ts",
  "src/routing/api/route-executor.test.ts",
  "src/security/sandbox/route-request-stream.test.ts",
  "src/security/sandbox/worker-pool.test.ts",
  "src/server/handlers/request/api/pages-api-handler.test.ts",
];

const UNIT_SERIAL_FILES = [
  "extensions/ext-bundler-esbuild/src/esbuild-bundler.test.ts",
  "src/agent/child-run/result-summary.test.ts",
  ...WORKER_POOL_UNIT_FILES,
  "src/platform/adapters/runtime/deno/filesystem-adapter.test.ts",
  "src/platform/compat/process/command.test.ts",
  "src/transforms/mdx/esm-module-loader/utils/source-spans.test.ts",
];

const UNIT_CWD_EXCLUSION_FILES = [
  "src/testing/cwd-exclusion-a.test.ts",
  "src/testing/cwd-exclusion-b.test.ts",
];

describe("child-run CPU measurement isolation", () => {
  it("runs the summary guard alone in unit and coverage batches", () => {
    const summaryTest = "src/agent/child-run/result-summary.test.ts";
    assertEquals(
      partitionDenoSuiteFiles(
        ["src/a.test.ts", summaryTest, "src/b.test.ts"],
        null,
      ),
      [["src/a.test.ts"], [summaryTest], ["src/b.test.ts"]],
    );
    for (const suite of ["unit:serial", "coverage:unit"] as const) {
      assertEquals(
        buildDenoSuiteCommandArgs(suite, [summaryTest], {
          parallel: shouldRunDenoBatchInParallel(true, [summaryTest]),
        }).includes("--parallel"),
        false,
      );
    }
  });
});

describe("native filesystem watcher measurement isolation", () => {
  it("runs native watcher assertions alone without dropping unit or coverage ownership", async () => {
    const watcherTest =
      "src/platform/adapters/runtime/deno/filesystem-adapter.test.ts";
    const files = ["src/a.test.ts", watcherTest, "src/b.test.ts"];
    for (const limit of [50, null]) {
      assertEquals(
        partitionDenoSuiteFiles(files, limit),
        files.map((file) => [file]),
      );
    }
    const parallel = await planSuiteFiles({ suite: "unit:parallel" });
    const serial = await planSuiteFiles({ suite: "unit:serial" });
    const coverage = await planSuiteFiles({ suite: "coverage:unit" });
    assertEquals(parallel.files.includes(watcherTest), false);
    assertEquals(serial.files.filter((file) => file === watcherTest).length, 1);
    assertEquals(
      coverage.files.filter((file) => file === watcherTest).length,
      1,
    );
    for (const suite of ["unit:serial", "coverage:unit"] as const) {
      assertEquals(
        buildDenoSuiteCommandArgs(suite, [watcherTest], {
          parallel: shouldRunDenoBatchInParallel(true, [watcherTest]),
        }).includes("--parallel"),
        false,
      );
    }
  });
});

describe("repository source audit scheduling", () => {
  it("keeps the cwd audit apart from temporary CLI source copies", () => {
    const audit = "tests/integration/ci/process-isolated-cwd.test.ts";
    const fixtures = [
      "tests/integration/cli/diagnostics-startup.test.ts",
      "tests/integration/cli/ndjson-startup.test.ts",
      "tests/integration/cli/mcp-startup-output.test.ts",
    ];
    for (const fixture of fixtures) {
      for (const files of [[audit, fixture], [fixture, audit]]) {
        for (const limit of [50, 100, null]) {
          assertEquals(
            partitionDenoSuiteFiles(files, limit),
            files.map((file) => [file]),
          );
        }
      }
    }
    for (
      const suite of [
        "integration:legacy-tests-root",
        "coverage:integration",
      ] as const
    ) {
      assertEquals(
        buildDenoSuiteCommandArgs(suite, [audit], {
          parallel: shouldRunDenoBatchInParallel(true, [audit]),
        }).includes("--parallel"),
        false,
      );
    }
  });
});

describe("framework source preparation", () => {
  it("runs the project code marker alone and stops at its first failure", () => {
    const marker = "tests/integration/security/project-code-marker.test.ts";
    const route = "tests/integration/security/runner-api-route.test.ts";
    const run = "tests/integration/security/runner-project-run.test.ts";
    for (
      const suite of [
        "integration:legacy-tests-root",
        "coverage:integration",
      ] as const
    ) {
      const profile = DENO_SUITE_PROFILES[suite];
      const batches = partitionDenoSuiteFiles(
        [route, marker, run],
        profile.maxFilesPerProcess,
      );
      assertEquals(batches, [[route], [marker], [run]]);
      const args = buildDenoSuiteCommandArgs(suite, [marker], {
        parallel: shouldRunDenoBatchInParallel(profile.parallel, [marker]),
      });
      assertEquals(args.includes("--parallel"), false);
      assertEquals(args.filter((arg) => arg === "--fail-fast"), [
        "--fail-fast",
      ]);
    }
    assertEquals(
      buildDenoSuiteCommandArgs("integration:legacy-tests-root", [route])
        .includes("--fail-fast"),
      false,
    );
  });

  it("keeps rebuilds apart from worker read audits and each other", () => {
    const marker = "tests/integration/security/project-code-marker.test.ts";
    const capture =
      "tests/integration/transforms/framework-capture-binary.test.ts";
    const proxy = "tests/integration/vfs-proxy-mode-e2e.test.ts";
    const runner = "tests/integration/security/runner-api-route.test.ts";
    for (const limit of [50, 100, null]) {
      assertEquals(
        partitionDenoSuiteFiles([marker, capture, proxy, runner], limit),
        [[marker], [capture], [proxy], [runner]],
      );
    }
  });
});

describe("worker memory accounting", () => {
  it("isolates workers from peer RSS growth in unit, integration and coverage", () => {
    // Real in-process workers with short busy windows on the default 512 MiB budget.
    const shortBusyWindows = [
      "tests/integration/rendering/isolated-page-check.test.ts",
      "tests/integration/rendering/isolated-server-surfaces.test.ts",
      "tests/integration/rendering/isolated-stored-pages.test.ts",
      "tests/integration/rendering/template-pages-worker-isolation.test.ts",
      "tests/integration/rendering/worker-npm-imports.test.ts",
      "tests/integration/security/application-auth/application-auth.integration.test.ts",
      "tests/integration/security/project-process-modules.test.ts",
    ];
    const errorPages =
      "tests/integration/rendering/isolated-error-pages.test.ts";
    const frameworkImports =
      "tests/integration/rendering/isolated-page-framework-imports.test.ts";
    const packages =
      "tests/integration/rendering/isolated-page-packages.test.ts";
    const render = "tests/integration/rendering/isolated-page-render.test.ts";
    const pipeline =
      "tests/integration/rendering/pipeline-worker-isolation.test.ts";
    const admitted =
      "tests/integration/security/isolated-admitted-agent-api-route.test.ts";
    const streaming =
      "tests/integration/security/isolated-streaming-api-route.test.ts";
    const agent = "tests/integration/security/isolated-agent-api-route.test.ts";
    const work = "tests/integration/security/project-work.test.ts";
    const tools = "tests/integration/security/isolated-agent-tools.test.ts";
    const lists = "tests/integration/security/isolated-agent-lists.test.ts";
    const inline =
      "tests/integration/security/isolated-inline-agent-api-route.test.ts";
    const ragStore =
      "tests/integration/security/isolated-rag-store-api-route.test.ts";
    const handoff =
      "tests/integration/security/isolated-route-agent-handoff.test.ts";
    const evals = "tests/integration/security/isolated-eval-runs.test.ts";
    const tasks = "tests/integration/security/isolated-task-runs.test.ts";
    const workflows =
      "tests/integration/security/isolated-workflow-runs.test.ts";
    const limits =
      "tests/integration/security/sandbox/worker-pool-limits.test.ts";
    const peer = "tests/integration/runs/canonical-v1-read.test.ts";
    const isolated = [
      ...WORKER_POOL_UNIT_FILES,
      ...shortBusyWindows,
      errorPages,
      frameworkImports,
      packages,
      render,
      pipeline,
      admitted,
      agent,
      tools,
      streaming,
      evals,
      tasks,
      workflows,
      work,
      lists,
      inline,
      ragStore,
      handoff,
      limits,
    ];
    for (const limit of [50, 100, null]) {
      assertEquals(
        partitionDenoSuiteFiles(
          [peer, ...isolated, "other.test.ts"],
          limit,
        ),
        [
          [peer],
          ...isolated.map((file) => [file]),
          ["other.test.ts"],
        ],
      );
    }
    for (const file of isolated) {
      assertEquals(shouldRunDenoBatchInParallel(true, [file]), false);
    }
  });
});

describe("native command deadline measurement isolation", () => {
  it("runs native command latency assertions alone in unit and coverage batches", () => {
    const commandTest = "src/platform/compat/process/command.test.ts";
    assertEquals(
      partitionDenoSuiteFiles(
        ["src/a.test.ts", commandTest, "src/b.test.ts"],
        100,
      ),
      [["src/a.test.ts"], [commandTest], ["src/b.test.ts"]],
    );
    for (const suite of ["unit:serial", "coverage:unit"] as const) {
      assertEquals(
        buildDenoSuiteCommandArgs(suite, [commandTest], {
          parallel: shouldRunDenoBatchInParallel(true, [commandTest]),
        }).includes("--parallel"),
        false,
      );
    }
  });
});

describe("knowledge ingest test ownership", () => {
  it("assigns the Deno knowledge ingest executor tests to unit and coverage suites", async () => {
    const testFile =
      "src/server/handlers/request/project-run/knowledge-ingest.test.ts";
    for (const suite of ["unit:parallel", "coverage:unit"] as const) {
      const plan = await planSuiteFiles({ suite });
      assert(
        plan.files.includes(testFile),
        `${suite} must execute the ingest tests`,
      );
    }
    for (const suite of ["runtime:node", "runtime:bun"] as const) {
      const plan = await planSuiteFiles({ suite });
      assertEquals(plan.files.includes(testFile), false);
    }
  });
});

describe("suite planning parity", () => {
  it("preserves every legacy command inventory", async () => {
    const expected: Record<SuitePlanId, string[]> = {
      "unit:parallel": await legacyUnitParallelFiles(),
      "unit:serial": UNIT_SERIAL_FILES,
      "unit:cwd": UNIT_CWD_FILES,
      "unit:cwd-exclusion": UNIT_CWD_EXCLUSION_FILES,
      "integration:legacy-source-roots": await legacySourceIntegrationFiles(),
      "integration:legacy-tests-root": await legacyIntegrationRootFiles(),
      "integration:cli": await legacyCliIntegrationFiles(),
      "coverage:unit": await legacyUnitCoverageFiles(),
      "coverage:integration": await legacyIntegrationRootFiles(),
      "e2e:rsc-browser": [
        "tests/e2e/regressions/2026-07-27-legacy-router-hydration.test.ts",
        "tests/e2e/regressions/2026-07-27-release-asset-page-island-hydration.test.ts",
        "tests/e2e/regressions/2026-08-14-server-layout-spa-fallback.test.ts",
        "tests/e2e/regressions/dev-ui-browser-bundle.test.ts",
        "tests/e2e/regressions/release-module-lists.test.ts",
        "tests/e2e/regressions/rsc-proxy-hydration.test.ts",
      ],
      "e2e:binary": [
        "tests/integration/compiled-binary-e2e.memory-recycle.test.ts",
        "tests/integration/compiled-binary-e2e.module-load-guard.test.ts",
        "tests/integration/compiled-binary-e2e.zod.test.ts",
        "tests/integration/compiled-binary-e2e.shard-1.test.ts",
        "tests/integration/compiled-binary-e2e.shard-2.test.ts",
        "tests/integration/compiled-binary-e2e.shard-3.test.ts",
      ],
      "runtime:node": await legacyRuntimeFiles("node"),
      "runtime:bun": await legacyRuntimeFiles("bun"),
    };

    for (const [suite, files] of Object.entries(expected)) {
      const plan = await planSuiteFiles({ suite: suite as SuitePlanId });
      assertEquals(plan.files, sorted(files), suite);
    }
  });

  it("keeps the isolated full Deno inventory complete and disjoint", async () => {
    const suites: SuitePlanId[] = [
      "unit:parallel",
      "unit:serial",
      "unit:cwd",
      "unit:cwd-exclusion",
      "integration:legacy-source-roots",
      "integration:legacy-tests-root",
    ];
    const planned = (await Promise.all(
      suites.map(async (suite) => (await planSuiteFiles({ suite })).files),
    )).flat();
    const expected = sorted([
      ...await collectLegacyTestFiles(LEGACY_UNIT_ROOTS),
      ...await legacyIntegrationRootFiles(),
    ]);

    assertEquals(planned.length, new Set(planned).size, "full suite overlap");
    assertEquals(sorted(planned), expected);
  });

  it("runs every root the unit suite claims to own", async () => {
    // Regression guard. suites.ts, deno.json's test.include and
    // suites.test.ts all place extensions/ and react/ in the unit suite, but
    // UNIT_ROOTS omitted them, so 90 extension test files never executed while
    // extensions/*/src/** still counted toward the 80% coverage gate.
    const plan = await planSuiteFiles({ suite: "coverage:unit" });

    for (const root of LEGACY_UNIT_ROOTS) {
      assert(
        plan.files.some((path) => path.startsWith(`${root}/`)),
        `the unit suite owns ${root}/ but planned no test file from it`,
      );
    }
  });

  it("keeps process-global tests out of parallel unit batches", async () => {
    const parallel = await planSuiteFiles({ suite: "unit:parallel" });
    const config = JSON.parse(
      await Deno.readTextFile(new URL("../../deno.json", import.meta.url)),
    );

    for (const serialTest of UNIT_SERIAL_FILES) {
      assertEquals(parallel.files.includes(serialTest), false);
    }
    assert(
      (config.tasks["test:unit"] as string | undefined)?.includes(
        "deno task test:unit:serial",
      ),
      "unit verification must run process-global tests in a serial lane",
    );
  });

  it("keeps runtime-guarded Deno references eligible for Node", async () => {
    // `tests/test-file-utils.mjs` owns which sources count as Deno-dependent,
    // and a file opting out with the runtime-guarded header runs on Node. A
    // second copy of that rule inside the planner would drop the file again
    // while every runner still reported a pass, so the plan is asserted here
    // rather than the predicate.
    const plan = await planSuiteFiles({ suite: "runtime:node" });

    assert(
      plan.files.includes("src/routing/api/module-loader/loader.test.ts"),
      "the Node plan must keep runtime-guarded module-loader coverage",
    );
  });

  it("includes the SSR snapshot boundary in both native runtime suites", async () => {
    for (const suite of ["runtime:node", "runtime:bun"] as const) {
      const plan = await planSuiteFiles({ suite });
      assert(
        plan.files.includes(
          "src/server/handlers/request/ssr/ssr-snapshot.test.ts",
        ),
        `${suite} must execute the SSR snapshot boundary regressions`,
      );
    }
  });

  it("keeps the relocated preview tool scope fixture in both native runtime suites", async () => {
    const fixture =
      "tests/integration/semantic-unit-boundary/internal-agents/run-stream-preview-context.test.ts";
    for (const suite of ["runtime:node", "runtime:bun"] as const) {
      const plan = await planSuiteFiles({ suite });
      assert(
        plan.files.includes(fixture),
        `${suite} must retain preview tool scope coverage`,
      );
      assertEquals(
        plan.files.includes(
          "src/internal-agents/run-stream-preview-context.test.ts",
        ),
        false,
      );
    }
  });

  it("keeps the Deno unit-preload transport test out of external runtimes", async () => {
    const denoOnlyFile = "src/testing/offline-react-transport.test.ts";

    for (const suite of ["runtime:node", "runtime:bun"] as const) {
      const plan = await planSuiteFiles({ suite });
      assertEquals(
        plan.files.includes(denoOnlyFile),
        false,
        `${suite} must leave the Deno unit-preload fixture to the unit suite`,
      );
    }
  });

  it("runs the sandbox runtime guard in the Node and Bun suites", async () => {
    const guardFile =
      "tests/integration/security/sandbox-runtime-guard.test.ts";

    for (const suite of ["runtime:node", "runtime:bun"] as const) {
      const plan = await planSuiteFiles({ suite });
      assert(
        plan.files.includes(guardFile),
        `${suite} must select the sandbox runtime guard coverage`,
      );
    }
  });

  it("runs render generation integration coverage in Node and Bun", async () => {
    for (const suite of ["runtime:node", "runtime:bun"] as const) {
      const plan = await planSuiteFiles({ suite });
      for (
        const file of [
          "tests/integration/transforms/mdx-module-preparation.test.ts",
          "tests/integration/transforms/http-module-capture.test.ts",
          "tests/integration/renderer/render-generation.test.ts",
          "tests/integration/renderer/render-generation-pool.test.ts",
        ]
      ) {
        assert(plan.files.includes(file), `${suite} must select ${file}`);
      }
    }
  });

  it("runs the non-Deno compat integrations in the Node and Bun suites", async () => {
    // Both files assert behavior that only exists off Deno: the KV polyfill
    // installs `globalThis.Deno.openKv` nowhere else, and `runCommand` only
    // resolves a spawn-error result on the `node:child_process` lane. Naming
    // them here is what keeps those branches executed rather than merely
    // present.
    const nonDenoFiles = [
      "tests/integration/runtime/compat/kv-polyfill.test.ts",
      "tests/integration/runtime/compat/spawn-missing-executable.test.ts",
    ];

    for (const suite of ["runtime:node", "runtime:bun"] as const) {
      const plan = await planSuiteFiles({ suite });
      for (const file of nonDenoFiles) {
        assert(
          plan.files.includes(file),
          `${suite} must select ${file} so its non-Deno branch executes`,
        );
      }
    }
  });

  it("retains relocated adapter intrinsic coverage in every original runtime", async () => {
    for (
      const suite of [
        "integration:legacy-tests-root",
        "runtime:node",
        "runtime:bun",
      ] as const
    ) {
      const plan = await planSuiteFiles({ suite });
      assert(
        plan.files.includes(
          "tests/integration/security/eval-agent-service-failure-intrinsics.test.ts",
        ),
        `${suite} must retain the relocated adapter intrinsic regression`,
      );
    }
    const unit = await planSuiteFiles({ suite: "unit:parallel" });
    assert(
      unit.files.includes("src/eval/agent-service/failure-diagnostic.test.ts"),
    );
  });

  it("keeps service attribution intrinsics in Node and Bun runtime suites", async () => {
    const fixture =
      "tests/integration/semantic-unit-boundary/src/agent/service/runtime-attribution-intrinsics.test.ts";
    for (const suite of ["runtime:node", "runtime:bun"] as const) {
      const plan = await planSuiteFiles({ suite });
      assert(
        plan.files.includes(fixture),
        `${suite} must retain service attribution intrinsic coverage`,
      );
      assert(
        plan.files.includes(
          "tests/integration/semantic-unit-boundary/server/handlers/request/response-cleanup-intrinsics.test.ts",
        ),
        `${suite} must retain response cleanup intrinsic coverage`,
      );
      assert(
        plan.files.includes(
          "tests/integration/semantic-unit-boundary/src/utils/header-identity-intrinsics.test.ts",
        ),
        `${suite} must retain header identity intrinsic coverage`,
      );
      assert(
        plan.files.includes(
          "tests/integration/semantic-unit-boundary/src/agent/service/runtime-identity-startup.test.ts",
        ),
        `${suite} must retain standalone identity startup coverage`,
      );
      assert(
        plan.files.includes(
          "tests/integration/semantic-unit-boundary/src/agent/service/runtime-identity-process-target-startup.test.ts",
        ),
        `${suite} must retain processTarget identity startup coverage`,
      );
      assert(
        plan.files.includes(
          "tests/integration/semantic-unit-boundary/src/agent/service/runtime-identity-env-file-startup.test.ts",
        ),
        `${suite} must retain env-file identity startup coverage`,
      );
    }
  });

  it("keeps hosted executor intrinsics in Node and Bun runtime suites", async () => {
    const fixture =
      "tests/integration/semantic-unit-boundary/src/agent/hosted/executor-model-dispatch-intrinsics.test.ts";
    for (const suite of ["runtime:node", "runtime:bun"] as const) {
      const plan = await planSuiteFiles({ suite });
      assert(
        plan.files.includes(fixture),
        `${suite} must retain hosted executor intrinsic coverage`,
      );
    }
  });

  it("keeps the cross-runtime SSR pipeline fixture in Node and Bun", async () => {
    const fixture =
      "tests/integration/semantic-unit-boundary/src/transforms/pipeline/__fixtures__/fixture-runner-ssr.test.ts";
    for (const suite of ["runtime:node", "runtime:bun"] as const) {
      const plan = await planSuiteFiles({ suite });
      assert(
        plan.files.includes(fixture),
        `${suite} must retain cross-runtime SSR pipeline coverage`,
      );
    }
  });

  it("keeps Bun-owned tests out of Deno integration plans", async () => {
    for (
      const suite of [
        "integration:legacy-tests-root",
        "coverage:integration",
      ] as const
    ) {
      const plan = await planSuiteFiles({ suite });
      assertEquals(
        plan.files.some((path) => path.startsWith("tests/bun/")),
        false,
        `${suite} must leave tests/bun to runtime:bun`,
      );
    }
  });

  for (
    const [suite, total] of [["coverage:unit", 16], [
      "runtime:node",
      4,
    ]] as const
  ) {
    it(`keeps all ${suite} files exactly once across ${total} nonempty shards`, async () => {
      const original = await planSuiteFiles({ suite });
      const shards = Array.from(
        { length: total },
        (_, index) =>
          selectOrdinalShard(original.files, { index: index + 1, total }),
      );
      const flattened = shards.flat();
      assertEquals(sorted(flattened), original.files);
      assertEquals(new Set(flattened).size, flattened.length);
      for (const shard of shards) {
        assert(shard.length > 0);
        assertEquals(shard, sorted(shard));
      }
    });
  }

  it("balances recorded durations deterministically without dropping files", () => {
    const files = ["a", "b", "c", "d", "e", "new"];
    const durations = { a: 106, b: 95, c: 75, d: 34, e: 31 };
    const shards = [1, 2, 3].map((index) =>
      selectDurationShard(files, { index, total: 3 }, durations)
    );
    assertEquals(sorted(shards.flat()), sorted(files));
    assertEquals(new Set(shards.flat()).size, files.length);
    const loads = shards.map((paths) =>
      paths.reduce(
        (sum, path) => sum + (durations[path as keyof typeof durations] ?? 1),
        0,
      )
    );
    assert(Math.max(...loads) / Math.min(...loads) <= 1.3);
    for (const [offset, shard] of shards.entries()) {
      assertEquals(shard, sorted(shard));
      assertEquals(
        selectDurationShard([...files].reverse(), {
          index: offset + 1,
          total: 3,
        }, durations),
        shard,
      );
    }
    assertThrows(() =>
      selectDurationShard(files, { index: 0, total: 3 }, durations)
    );
  });

  it("keeps all integration and CLI files exactly once with their original profiles", async () => {
    const suites = [
      "integration:legacy-tests-root",
      "integration:cli",
    ] as const;
    const original = await Promise.all(
      suites.map((suite) => planSuiteFiles({ suite })),
    );
    const shards = await Promise.all(
      [1, 2, 3, 4, 5, 6].map((index) =>
        planIntegrationShard({ index, total: 6 })
      ),
    );
    for (const [offset, suite] of suites.entries()) {
      const files = shards.flatMap((plans) =>
        plans.find((plan) => plan.suite === suite)!.files
      );
      assertEquals(sorted(files), original[offset]!.files);
      assertEquals(new Set(files).size, files.length);
    }
  });

  it("predicts observed integration batches within thirty seconds", async () => {
    const measurements = JSON.parse(
      await Deno.readTextFile(
        new URL("./integration-batch-measurements.json", import.meta.url),
      ),
    );
    for (const batches of measurements.shards) {
      let estimate = 0;
      let observed = 0;
      for (const batch of batches) {
        // Recreate the measured work and critical path without coupling this
        // historical fixture to the current file inventory or timing table.
        const files = Array.from(
          { length: batch.count },
          (_, i) =>
            batch.count === 1
              ? "tests/integration/rendering/isolated-error-pages.test.ts"
              : `file-${i}.test.ts`,
        );
        const durations = Object.fromEntries(files.map((file, i) => [
          file,
          i === 0
            ? batch.longest
            : (batch.work - batch.longest) / (batch.count - 1),
        ]));
        const predicted = estimateIntegrationProfileSeconds(
          files,
          durations,
          50,
        );
        assert(
          Math.abs(predicted - batch.wallSeconds) <= 30,
          JSON.stringify({ predicted, batch }),
        );
        estimate += predicted;
        observed += batch.wallSeconds;
      }
      assert(
        Math.abs(estimate - observed) <= 40,
        JSON.stringify({ estimate, observed }),
      );
    }
  });

  it("accounts for the longest parallel file and serial batch barriers", () => {
    const isolated = "tests/integration/rendering/isolated-error-pages.test.ts";
    assertEquals(
      estimateIntegrationProfileSeconds(
        [
          "tests/integration/rendering/a.test.ts",
          isolated,
          "tests/integration/rendering/z.test.ts",
        ],
        {
          "tests/integration/rendering/a.test.ts": 213,
          [isolated]: 27,
          "tests/integration/rendering/z.test.ts": 20,
        },
        50,
      ),
      263,
    );
    assertEquals(
      estimateIntegrationProfileSeconds(
        ["a.test.ts", "b.test.ts", "c.test.ts"],
        { "a.test.ts": 10, "b.test.ts": 10, "c.test.ts": 10 },
        2,
      ),
      22,
    );
  });

  it("balances current integration measurements within one minute", async () => {
    const plans = await Promise.all(
      [1, 2, 3, 4, 5, 6].map((index) =>
        planIntegrationShard({ index, total: 6 })
      ),
    );
    assertEquals(DENO_SUITE_PROFILES["integration:cli"].maxFilesPerProcess, 25);
    assertEquals(
      DENO_SUITE_PROFILES["integration:legacy-tests-root"].maxFilesPerProcess,
      50,
    );
    const durations: Readonly<Record<string, number>> = integrationDurations;
    const loads = plans.map((profiles) =>
      profiles.reduce((sum, plan) =>
        sum + estimateIntegrationProfileSeconds(
          plan.files,
          durations,
          plan.suite === "integration:cli" ? 25 : 50,
        ), 0)
    );
    assert(
      Math.max(...loads) - Math.min(...loads) <= 60,
      JSON.stringify(loads),
    );
  });

  it("uses locale-independent ordinal ordering for shard membership", () => {
    assertEquals(
      selectOrdinalShard(
        ["src/a.test.ts", "src/Z.test.ts"],
        { index: 1, total: 1 },
      ),
      ["src/Z.test.ts", "src/a.test.ts"],
    );
  });

  it("fails closed when an unfiltered profile selects no files", async () => {
    const root = await Deno.makeTempDir();
    try {
      await assertRejects(
        () => planSuiteFiles({ suite: "unit:parallel", root }),
        Error,
        "selected no test files",
      );
      await assertRejects(
        () => planSuiteFiles({ suite: "runtime:bun", root }),
        Error,
        "selected no test files",
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });

  it("rejects runtime-only patterns for Deno suites", async () => {
    await assertRejects(
      () =>
        planSuiteFiles({
          suite: "unit:parallel",
          patterns: ["src/example.test.ts"],
        }),
      Error,
      "does not accept pattern arguments",
    );
  });

  it("returns filtered empty Node plans for the runtime adapter to reject", async () => {
    const root = await Deno.makeTempDir();
    try {
      assertEquals(
        await planSuiteFiles({
          suite: "runtime:node",
          root,
          include: ["src/does-not-exist.test.ts"],
        }),
        {
          version: 1,
          suite: "runtime:node",
          runner: "node",
          files: [],
        },
      );
      await assertRejects(
        () =>
          planSuiteFiles({
            suite: "runtime:bun",
            root,
            include: ["src/does-not-exist.test.ts"],
          }),
        Error,
        "selected no test files",
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });

  it("formats a stable machine-readable planner contract", async () => {
    const plan = await planSuiteFiles({
      suite: "coverage:unit",
      paths: ["src/z.test.ts", "src/a.test.ts"],
    });

    assertEquals(JSON.parse(formatSuitePlan(plan)), plan);
  });
});

describe("integration batch shutdown", () => {
  it("recognizes split ANSI results without treating logged failures as verdicts", () => {
    const failed = createDenoFailureDetector();
    const chunk = (text: string) => failed(new TextEncoder().encode(text));
    assert(!chunk("------- output -------\nrender ... FAILED (1ms)\n"));
    assert(!chunk("----- output end -----\nrender ... ok (1ms)\n"));
    assert(
      !chunk(
        "./render.test.ts => Concurrent Renders ... different pages ... \x1b[31mFAI",
      ),
    );
    assert(chunk("LED\x1b[0m \x1b[38;5;245m(21s)\x1b[0m\n"));
  });

  it("recognizes failures after an output end marker joined to partial text", () => {
    const failed = createDenoFailureDetector();
    const chunk = (text: string) => failed(new TextEncoder().encode(text));
    assert(!chunk("------- output -------\npartial----- output end -----\n"));
    assert(chunk("render ... FAILED (1ms)\n"));
  });
});

describe("migration command surface", () => {
  it("preserves Deno launch flags while passing files as argv elements", () => {
    const parallel = buildDenoSuiteCommandArgs("unit:parallel", [
      "src/a test.test.ts",
    ]);
    const cwd = buildDenoSuiteCommandArgs("unit:cwd", [
      "src/testing/cwd.test.ts",
    ]);
    const integration = buildDenoSuiteCommandArgs(
      "integration:legacy-tests-root",
      ["tests/routes.test.ts"],
    );
    const cliIntegration = buildDenoSuiteCommandArgs(
      "integration:cli",
      [
        "cli/routes.integration.test.ts",
      ],
    );

    assert(parallel.includes("--parallel"));
    assert(parallel.includes("--trace-leaks"));
    assertEquals(parallel.includes("--allow-all"), false);
    assert(parallel.includes(LOOPBACK_ALLOW_NET));
    assertEquals(parallel.some((arg) => arg.startsWith("--deny-net=")), false);
    assertEquals(parallel.at(-1), "src/a test.test.ts");
    assertEquals(cwd.includes("--parallel"), false);
    assert(integration.includes("--parallel"));
    // Every integration lane must inherit the profile's isolation flags.
    assert(integration.some((arg) => arg.startsWith("--deny-net=")));
    assert(integration.includes("--trace-leaks"));
    assert(cliIntegration.includes("--preload=src/testing/preload.ts"));
    assert(cliIntegration.some((arg) => arg.startsWith("--deny-net=")));
    assert(cliIntegration.includes("--trace-leaks"));
    assertEquals(cliIntegration.at(-1), "cli/routes.integration.test.ts");
  });

  it("gives process-sensitive fixtures their own process without serializing peers", () => {
    const mutators = [
      ...UNIT_CWD_FILES,
      "cli/commands/dev/dev-output.integration.test.ts",
      "tests/integration/adapters/shell-adapter.test.ts",
      "tests/integration/cli/mcp/standalone-auth-scaffold.test.ts",
      "tests/integration/semantic-unit-boundary/cli/scaffold/missing-parent-race.test.ts",
    ];
    const peers = [
      "cli/app/state.test.ts",
      "tests/docs/error-docs-links.test.ts",
    ];
    for (const limit of [2, 50, null]) {
      const batches = partitionDenoSuiteFiles([...peers, ...mutators], limit);
      assertEquals(batches.flat().sort(), [...peers, ...mutators].sort());
      for (const mutator of mutators) {
        assertEquals(batches.find((batch) => batch.includes(mutator)), [
          mutator,
        ]);
      }
      assert(
        batches.some((batch) => peers.every((peer) => batch.includes(peer))),
      );
    }
  });

  it("keeps the cross-file cwd exclusion probe concurrent", () => {
    assertEquals(
      DENO_SUITE_PROFILES["unit:cwd-exclusion"].env.DENO_JOBS,
      "2",
      "the two-file exclusion probe must overlap even when the parent suite uses DENO_JOBS=1",
    );
  });

  it("runs the binary e2e files together unless the caller bounds DENO_JOBS", () => {
    assertEquals(buildDenoSuiteProcessEnv("e2e:binary", {}).DENO_JOBS, "4");
    assertEquals(
      buildDenoSuiteProcessEnv("e2e:binary", { DENO_JOBS: "1" }).DENO_JOBS,
      "1",
    );
    assertEquals(
      buildDenoSuiteProcessEnv("unit:cwd-exclusion", { DENO_JOBS: "1" })
        .DENO_JOBS,
      "2",
    );
  });

  it("gives every binary e2e invocation its own run id", () => {
    const first = buildDenoSuiteProcessEnv("e2e:binary", {
      VERYFRONT_BINARY_E2E_RUN_ID: "inherited",
    }).VERYFRONT_BINARY_E2E_RUN_ID;
    const second = buildDenoSuiteProcessEnv("e2e:binary", {})
      .VERYFRONT_BINARY_E2E_RUN_ID;
    assert(first && second && first !== second && first !== "inherited");
    assertEquals(
      buildDenoSuiteProcessEnv("unit:serial", {}).VERYFRONT_BINARY_E2E_RUN_ID,
      undefined,
    );
  });

  it("declares every isolation decision explicitly on every Deno suite", () => {
    // A field with a default is a field that can drift silently; the profile
    // type keeps them required and this pins the shape at runtime too.
    for (const [suite, profile] of Object.entries(DENO_SUITE_PROFILES)) {
      for (
        const field of [
          "preload",
          "denyNet",
          "traceLeaks",
          "parallel",
          "heap",
          "coverage",
        ] as const
      ) {
        assertEquals(
          typeof profile[field],
          "boolean",
          `${suite} must declare ${field} explicitly`,
        );
      }
      assert(
        profile.network === "loopback" || profile.network === "provider-deny",
        `${suite} must declare its network profile explicitly`,
      );
      assert(
        profile.maxFilesPerProcess === null ||
          (Number.isInteger(profile.maxFilesPerProcess) &&
            profile.maxFilesPerProcess > 0),
        `${suite} must declare a valid process file bound`,
      );
      assert(Array.isArray(profile.extraFlags), `${suite} extraFlags`);
      assert(
        profile.env !== undefined && typeof profile.env === "object",
        `${suite} env`,
      );
    }
  });

  it("partitions large suites without dropping or repeating files", () => {
    const files = [
      "a.test.ts",
      "b.test.ts",
      "c.test.ts",
      "d.test.ts",
      "e.test.ts",
    ];

    assertEquals(partitionDenoSuiteFiles(files, 2), [
      ["a.test.ts", "b.test.ts"],
      ["c.test.ts", "d.test.ts"],
      ["e.test.ts"],
    ]);
    assertEquals(partitionDenoSuiteFiles(files, null), [files]);
  });

  it("isolates process-wide CPU measurements inside coverage batches", () => {
    const scannerTest =
      "src/transforms/mdx/esm-module-loader/utils/source-spans.test.ts";

    assertEquals(
      partitionDenoSuiteFiles(
        ["src/a.test.ts", scannerTest, "src/b.test.ts"],
        null,
      ),
      [["src/a.test.ts"], [scannerTest], ["src/b.test.ts"]],
    );
    assertEquals(
      buildDenoSuiteCommandArgs("coverage:unit", [scannerTest], {
        parallel: shouldRunDenoBatchInParallel(true, [scannerTest]),
      })
        .includes("--parallel"),
      false,
    );
  });

  it("keeps unit lanes loopback-only and provider-enabled lanes deny-listed", () => {
    for (const [suite, profile] of Object.entries(DENO_SUITE_PROFILES)) {
      const args = buildDenoSuiteCommandArgs(
        suite as Parameters<typeof buildDenoSuiteCommandArgs>[0],
        ["src/example.test.ts"],
      );
      if (profile.network === "loopback") {
        assertEquals(args.includes("--allow-all"), false, suite);
        assertEquals(
          args.some((arg) => arg.startsWith("--allow-import")),
          false,
          suite,
        );
        assert(args.includes(LOOPBACK_ALLOW_NET), suite);
        assertEquals(args.includes(PROVIDER_EGRESS_DENY_NET), false, suite);
      } else if (profile.denyNet) {
        assert(args.includes("--allow-all"), suite);
        assert(
          args.includes(PROVIDER_EGRESS_DENY_NET),
          `${suite} must render the provider deny-net flag`,
        );
      } else {
        assert(
          typeof profile.denyNetOptOutReason === "string" &&
            profile.denyNetOptOutReason.length > 0,
          `${suite} opts out of deny-net without a reason`,
        );
      }
    }
  });

  it("keeps the CI coverage lane on the local unit lane's execution contract", () => {
    // coverage:unit and unit:parallel already share planSuiteFiles selection;
    // this keeps their execution environment from splitting apart too.
    const coverage = DENO_SUITE_PROFILES["coverage:unit"];
    const unit = DENO_SUITE_PROFILES["unit:parallel"];

    assertEquals(coverage.env, unit.env);
    assertEquals(coverage.preload, unit.preload);
    assertEquals(coverage.denyNet, unit.denyNet);
    assertEquals(coverage.network, "loopback");
    assertEquals(unit.network, "loopback");
    assertEquals(unit.env.VERYFRONT_TEST_OFFLINE_REACT, "1");
  });

  it("forwards task-level Deno flags before selected files", () => {
    const parsed = parseDenoSuiteArgs([
      "--suite=integration:legacy-tests-root",
      "--no-lock",
    ]);
    assertEquals(parsed, {
      suite: "integration:legacy-tests-root",
      passthroughArgs: ["--no-lock"],
    });

    const args = buildDenoSuiteCommandArgs(
      "integration:legacy-tests-root",
      ["tests/routes.test.ts"],
      parsed,
    );

    assertEquals(args.slice(-2), ["--no-lock", "tests/routes.test.ts"]);
  });

  it("rejects task-level permission overrides", () => {
    for (
      const permissionFlag of [
        "--allow-all",
        "--allow-import=https://example.com",
        "--allow-net=api.openai.com",
        "--deny-net=localhost",
        "-A",
        "-N",
      ]
    ) {
      assertThrows(
        () =>
          buildDenoSuiteCommandArgs(
            "unit:parallel",
            ["src/foo.test.ts"],
            { passthroughArgs: [permissionFlag] },
          ),
        Error,
        "Deno suite profiles do not accept forwarded permission flags",
      );
    }
  });

  it("routes affected compatibility tasks through declared suite profiles", async () => {
    const config = JSON.parse(
      await Deno.readTextFile(new URL("../../deno.json", import.meta.url)),
    );
    const tasks = config.tasks as Record<string, string | { command: string }>;
    const expectedProfiles: Record<string, SuitePlanId> = {
      "test:unit:parallel": "unit:parallel",
      "test:unit:serial": "unit:serial",
      "test:unit:cwd": "unit:cwd",
      "test:unit:cwd-exclusion": "unit:cwd-exclusion",
      "test:integration:source": "integration:legacy-source-roots",
      "test:integration:root": "integration:legacy-tests-root",
      "test:integration:cli": "integration:cli",
      "test:coverage:unit": "coverage:unit",
      "test:coverage:integration": "coverage:integration",
      "test:e2e:rsc-browser": "e2e:rsc-browser",
      "test:e2e:binary": "e2e:binary",
      "test:e2e:binary:fresh": "e2e:binary",
      "test:node": "runtime:node",
      "test:bun": "runtime:bun",
    };

    for (const [task, suite] of Object.entries(expectedProfiles)) {
      const value = tasks[task];
      const command = typeof value === "string" ? value : value?.command;
      assert(command, `${task} must remain a supported task`);
      assert(command.includes(suite), `${task} must route through ${suite}`);
      assertEquals(/\bwarn(?:ing)?\b/i.test(command), false);
      // Task-local environment prefixes would override the shared suite record.
      assertEquals(
        command.includes("DENO_TESTING="),
        false,
        `${task} must inherit its env from the suite record`,
      );
      if (command.includes("run-deno-suite.ts")) {
        assert(
          command.includes("--allow-env"),
          `${task} must let the suite runner sanitize its inherited environment`,
        );
      }
    }

    for (
      const alias of [
        "test",
        "test:unit",
        "test:integration",
        "coverage:ci:shard",
        "coverage:ci:merge",
        "test:node",
        "test:bun",
        "test:e2e",
        "test:e2e:binary",
      ]
    ) {
      assert(tasks[alias], `${alias} compatibility alias must remain defined`);
    }
  });

  it("runs full Deno verification through isolated suite processes", async () => {
    const config = JSON.parse(
      await Deno.readTextFile(new URL("../../deno.json", import.meta.url)),
    );
    const task = config.tasks.test as string | undefined;

    assert(task, "test compatibility alias must remain defined");
    assertEquals(
      /(?:^|&&)\s*[^&]*\bdeno test\b/.test(task),
      false,
      "the full test task must not retain every module in one Deno process",
    );
    for (
      const isolatedTask of [
        "test:unit:parallel",
        "test:unit:serial",
        "test:unit:cwd",
        "test:unit:cwd-exclusion",
        "test:integration:source",
        "test:integration:root",
      ]
    ) {
      assert(
        task.includes(`deno task ${isolatedTask}`),
        `the full test task must execute ${isolatedTask}`,
      );
    }
  });

  it("keeps pre-push aligned with an existing E2E task", async () => {
    const config = JSON.parse(
      await Deno.readTextFile(new URL("../../deno.json", import.meta.url)),
    );
    const hook = await Deno.readTextFile(
      new URL("../../scripts/hooks/pre-push", import.meta.url),
    );
    const match = /deno task (test:e2e:[a-z-]+)/.exec(hook);

    assert(match, "pre-push must invoke a named E2E task");
    assert(config.tasks[match[1]], `${match[1]} must exist in deno.json`);
  });

  it("runs the CLI integration suite in CI", async () => {
    const workflow = await Deno.readTextFile(
      new URL("../../.github/workflows/cicd.yml", import.meta.url),
    );

    assert(
      workflow.includes("planIntegrationShard({ index, total: 6 })") &&
        workflow.includes("buildDenoSuiteCommandArgs(suite, files"),
      "CI must execute the CLI integration suite",
    );
  });

  it("routes the Dev UI browser bundle test through the browser E2E lane", async () => {
    const config = JSON.parse(
      await Deno.readTextFile(new URL("../../deno.json", import.meta.url)),
    );
    const task = config.tasks["test:e2e:rsc-browser"] as string | undefined;
    const browserBundleTest =
      "tests/e2e/regressions/dev-ui-browser-bundle.test.ts";

    assert(task, "browser E2E task must remain defined");
    assert(
      task.includes("--suite=e2e:rsc-browser"),
      "the browser E2E task must route through the e2e:rsc-browser suite",
    );
    const plan = await planSuiteFiles({ suite: "e2e:rsc-browser" });
    assert(
      plan.files.includes(browserBundleTest),
      "the Chromium-backed Dev UI bundle test needs an explicit browser-capable runner",
    );
    assertEquals(classifyTestPath(browserBundleTest), {
      kind: "canonical",
      path: browserBundleTest,
      level: "e2e",
      suite: "e2e",
      runner: "deno",
    });
  });
});

// Read from the suite registry rather than restated here. A second hand-kept
// copy of the roots is what let ownership and execution drift in the first
// place: it would keep passing while a newly owned root went unplanned.
// scripts/ is excluded for the reason documented on UNPLANNABLE_UNIT_ROOTS in
// run-suite.ts -- deno.json's root `exclude` hides it from the main config.
const LEGACY_UNIT_ROOTS = (LEAF_TEST_SUITES
  .find((suite) => suite.id === "unit")?.pathSelectors ?? [])
  .filter((root) => root !== "scripts/")
  .map((root) => root.replace(/\/$/, ""));

async function legacyUnitParallelFiles(): Promise<string[]> {
  const files = await collectLegacyTestFiles(LEGACY_UNIT_ROOTS);
  const excluded = new Set([
    ...UNIT_SERIAL_FILES,
    ...UNIT_CWD_FILES,
    ...UNIT_CWD_EXCLUSION_FILES,
  ]);
  return sorted(
    files.filter((path) =>
      !path.includes(".integration.test.ts") &&
      !path.includes(".integration.test.tsx") &&
      !path.startsWith("src/workflow/__tests__/") &&
      !excluded.has(path)
    ),
  );
}

async function legacyCliIntegrationFiles(): Promise<string[]> {
  return sorted(
    (await collectLegacyTestFiles(["cli"]))
      .filter((path) => /\.integration\.test\.tsx?$/.test(path)),
  );
}

async function legacySourceIntegrationFiles(): Promise<string[]> {
  return sorted(
    (await collectLegacyTestFiles(LEGACY_UNIT_ROOTS))
      .filter((path) => /\.integration\.test\.tsx?$/.test(path)),
  );
}

async function legacyUnitCoverageFiles(): Promise<string[]> {
  return sorted(
    (await collectLegacyTestFiles(LEGACY_UNIT_ROOTS))
      .filter((path) => !/\.integration\.test\.tsx?$/.test(path))
      .filter((path) => !path.startsWith("src/workflow/__tests__/")),
  );
}

async function legacyIntegrationRootFiles(): Promise<string[]> {
  return sorted(
    (await collectLegacyTestFiles(["tests"], true))
      .filter((path) => !path.startsWith("tests/bun/"))
      .filter((path) => !path.startsWith("tests/e2e/"))
      .filter((path) =>
        !path.startsWith("tests/integration/compiled-binary-e2e.")
      ),
  );
}

async function collectLegacyTestFiles(
  roots: readonly string[],
  denoExtensions = false,
): Promise<string[]> {
  const files: string[] = [];
  const pattern = denoExtensions
    ? /(?:^|\/)(?:[^/]+[._]test|test)\.(?:js|mjs|ts|mts|jsx|tsx)$/
    : /\.test\.tsx?$/;

  for (const root of roots) {
    for await (
      const entry of walk(root, {
        includeDirs: false,
        skip: [/(^|\/)node_modules(\/|$)/, /(^|\/)npm(\/|$)/],
      })
    ) {
      const path = entry.path.replaceAll("\\", "/").replace(/^\.\//, "");
      if (pattern.test(path)) files.push(path);
    }
  }
  return sorted(files);
}

async function legacyRuntimeFiles(runtime: "node" | "bun"): Promise<string[]> {
  const patterns = runtime === "node"
    ? [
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
      "tests/integration/semantic-unit-boundary/internal-agents/run-stream-preview-context.test.ts",
      "tests/integration/semantic-unit-boundary/src/agent/hosted/executor-model-dispatch-intrinsics.test.ts",
      "tests/integration/semantic-unit-boundary/src/transforms/pipeline/__fixtures__/fixture-runner-ssr.test.ts",
    ]
    : [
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
      "tests/integration/semantic-unit-boundary/internal-agents/run-stream-preview-context.test.ts",
      "tests/integration/semantic-unit-boundary/src/agent/hosted/executor-model-dispatch-intrinsics.test.ts",
      "tests/integration/semantic-unit-boundary/src/transforms/pipeline/__fixtures__/fixture-runner-ssr.test.ts",
    ];
  const incompatible = runtime === "node"
    ? [
      "src/issues/**",
      ...DENO_ONLY_TESTS,
      "src/proxy/handler.test.ts",
      "src/proxy/oauth-client.test.ts",
      "src/proxy/token-priority.test.ts",
      "src/server/project-env/fetcher.test.ts",
    ]
    : [
      ...DENO_ONLY_TESTS,
      "src/config/env.test.ts",
      "src/proxy/handler.test.ts",
      "src/proxy/oauth-client.test.ts",
      "src/proxy/token-priority.test.ts",
      "src/server/project-env/fetcher.test.ts",
      "src/routing/api/module-loader/loader.test.ts",
    ];
  const files = filterTestFiles(listTestFiles(patterns), {
    exclude: incompatible,
  });
  const portable: string[] = [];
  for (const absolutePath of files) {
    const source = await Deno.readTextFile(absolutePath);
    // Deliberately the shared predicate rather than a copy of it: a second
    // copy agrees with a stale planner and reports parity while the runtime
    // suite has already shrunk.
    if (isDenoDependentTestSource(source)) continue;
    portable.push(relative(Deno.cwd(), absolutePath).replaceAll("\\", "/"));
  }
  return sorted(portable);
}

function sorted(paths: readonly string[]): string[] {
  return [...paths].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0
  );
}

describe("Deno suite child termination diagnostics", () => {
  for (
    const status of [
      { success: false, code: 1, signal: null },
      { success: false, code: 137, signal: "SIGKILL" },
    ] as const
  ) {
    it(`reports batch, code and ${status.signal} before exiting`, () => {
      const events: (string | number)[] = [];
      const stopped = new Error("parent exit");
      assertThrows(
        () =>
          handleDenoSuiteStatus(status, "unit:parallel", 19, 25, {
            report: (message) => events.push(message),
            exit: (code) => {
              events.push(code);
              throw stopped;
            },
          }),
        Error,
        "parent exit",
      );
      assertEquals(events, [
        `[test-suite] unit:parallel batch 19/25 failed: exit code=${status.code}, signal=${status.signal}`,
        status.code,
      ]);
    });
  }

  it("continues successful batches without failure output or exit", () => {
    const events: (string | number)[] = [];
    handleDenoSuiteStatus(
      { success: true, code: 0, signal: null },
      "unit:serial",
      1,
      1,
      {
        report: (message) => events.push(message),
        exit: (code) => {
          events.push(code);
          throw new Error("unexpected parent exit");
        },
      },
    );
    assertEquals(events, []);
  });
});

describe("suite mutable Error tracing", () => {
  it("preserves the suite profile while omitting optional hostile-global tracing", () => {
    for (const suite of ["unit:parallel", "unit:serial", "unit:cwd"] as const) {
      const args = buildDenoSuiteCommandArgs(suite, [
        "src/server/handlers/request/project-run-execute.handler.test.ts",
      ]);
      assertEquals(args.includes("--trace-leaks"), false);
      assertEquals(args.includes("--preload=src/testing/preload.ts"), true);
      assertEquals(args.some((arg) => arg.includes("sanitize")), false);
    }
  });
});
