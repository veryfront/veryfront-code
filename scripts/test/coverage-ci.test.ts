import { fromFileUrl, join } from "#std/path";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  annotateLcovWorkspace,
  buildCoverageCommandArgs,
  buildDenoTestCommandArgs,
  describeDenoExit,
  lastReportedTestFile,
  LOOPBACK_ALLOW_NET,
  mergeLcovReports,
  normalizeLcovArtifacts,
  normalizeLcovSourcePaths,
  runShardBatches,
} from "./coverage-ci.ts";

/**
 * The `--exclude` values as regexes, the way `deno coverage` reads them. Kept as
 * literal substrings so JavaScript and Rust regex syntax cannot diverge here.
 */
function coverageExcludePatterns(): RegExp[] {
  return buildCoverageCommandArgs(["coverage-shard-1"])
    .filter((arg) => arg.startsWith("--exclude="))
    .map((arg) => new RegExp(arg.slice("--exclude=".length)));
}

const providerDenyNet =
  "--deny-net=api.veryfront.com,api.veryfront.org,api.openai.com,api.anthropic.com,generativelanguage.googleapis.com,api.mistral.ai,api.groq.com,api.deepseek.com,openrouter.ai,mcp.context7.com";

describe("coverage CI command", () => {
  it("runs coverage shards with loopback-only network permission", () => {
    const args = buildDenoTestCommandArgs({
      coverageDir: "coverage-shard-1",
      files: ["src/provider/model-registry.test.ts"],
    });

    assertEquals(args.includes("--allow-all"), false);
    assertEquals(args.includes(providerDenyNet), false);
    assert(args.includes(LOOPBACK_ALLOW_NET));
  });

  it("can isolate process-wide measurements without dropping coverage", () => {
    const args = buildDenoTestCommandArgs({
      coverageDir: "coverage-shard-1",
      files: [
        "src/transforms/mdx/esm-module-loader/utils/source-spans.test.ts",
      ],
      parallel: false,
    });

    assertEquals(args.includes("--parallel"), false);
    assert(args.includes("--coverage=coverage-shard-1"));
  });

  it("reports on cli/ as well as src/", () => {
    const args = buildCoverageCommandArgs(["coverage-shard-1"]);

    // The unit suite runs cli/ tests on every shard; before cli/ was included
    // here that coverage was collected and then dropped at report time.
    const patterns = args.filter((arg) => arg.startsWith("--include="))
      .map((arg) => new RegExp(arg.slice("--include=".length)));
    const root = new URL("../../", import.meta.url).href;
    assert(patterns.some((pattern) => pattern.test(`${root}src/task.ts`)));
    assert(patterns.some((pattern) => pattern.test(`${root}cli/router.ts`)));
    assert(
      !patterns.some((pattern) => pattern.test("file:///cache/src/task.ts")),
    );
  });

  it("keeps published modules whose name contains 'tests'", () => {
    // `deno coverage --exclude` takes a regex over the file URL. A bare `tests`
    // matched this path, so bringing cli/ into the report would otherwise have
    // silently dropped the module behind the `vf_run_tests` MCP tool.
    const published = "file:///repo/cli/mcp/tools/run-tests-tool.ts";

    for (const pattern of coverageExcludePatterns()) {
      assert(
        !pattern.test(published),
        `${pattern.source} must not exclude ${published}`,
      );
    }
  });

  it("keeps both test directories out of the report", () => {
    const excluded = [
      "file:///repo/tests/integration/thing.test.ts",
      "file:///repo/src/html/styles-builder/__tests__/css-processor-setup.ts",
    ];

    for (const path of excluded) {
      assert(
        coverageExcludePatterns().some((pattern) => pattern.test(path)),
        `${path} must be excluded from coverage`,
      );
    }
  });

  it("keeps the merge task loadable with npm disabled", async () => {
    const repoRoot = fromFileUrl(new URL("../../", import.meta.url));
    const output = await new Deno.Command(Deno.execPath(), {
      args: ["task", "coverage:ci:merge"],
      cwd: repoRoot,
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stderr = new TextDecoder().decode(output.stderr);

    assertEquals(output.success, false);
    assert(stderr.includes("At least one LCOV file or directory is required."));
    assertEquals(stderr.includes("npm specifiers were requested"), false);
  });
});

describe("buildDenoTestCommandArgs leak tracing", () => {
  it("traces leaks, so the first failure names the source", () => {
    // These leaks are load-dependent and do not reproduce on demand. Without
    // the flag the run reports only "run again with --trace-leaks", advice that
    // cannot be taken for a failure that will not recur.
    assert(
      buildDenoTestCommandArgs({ coverageDir: "cov", files: ["a.test.ts"] })
        .includes("--trace-leaks"),
    );
  });
});

describe("mergeLcovReports", () => {
  it("sums branch hits across reports and preserves uncovered branches", () => {
    const merged = mergeLcovReports([
      "SF:src/task.ts\nDA:10,2\nBRDA:10,0,0,2\nBRDA:10,0,1,-\nBRDA:10,1,0,-\nBRF:3\nBRH:1\nend_of_record",
      "SF:src/task.ts\nDA:10,3\nBRDA:10,0,0,1\nBRDA:10,0,1,3\nBRDA:10,1,0,0\nBRF:3\nBRH:2\nend_of_record",
    ]);
    assertEquals(
      merged,
      [
        "SF:src/task.ts",
        "DA:10,5",
        "LH:1",
        "LF:1",
        "BRDA:10,0,0,3",
        "BRDA:10,0,1,3",
        "BRDA:10,1,0,0",
        "BRF:3",
        "BRH:2",
        "end_of_record",
      ].join("\n"),
    );
  });

  it("merges the same condition when Deno assigns different block ids", () => {
    const merged = mergeLcovReports([
      "SF:src/nested.ts\nDA:6,1\nBRDA:6,3,0,1\nBRDA:6,3,1,-\nend_of_record",
      "SF:src/nested.ts\nDA:6,1\nBRDA:6,2,0,-\nBRDA:6,2,1,1\nend_of_record",
    ]);

    assertEquals(
      merged,
      [
        "SF:src/nested.ts",
        "DA:6,2",
        "LH:1",
        "LF:1",
        "BRDA:6,0,0,1",
        "BRDA:6,0,1,1",
        "BRF:2",
        "BRH:2",
        "end_of_record",
      ].join("\n"),
    );
  });

  it("keeps emitted block ids when a report omits a block on the line", () => {
    const merged = mergeLcovReports([
      "SF:src/nested.ts\nDA:6,1\nBRDA:6,2,0,1\nBRDA:6,2,1,-\nBRDA:6,3,0,-\nBRDA:6,3,1,1\nend_of_record",
      "SF:src/nested.ts\nDA:6,1\nBRDA:6,3,0,1\nBRDA:6,3,1,-\nend_of_record",
    ]);

    assertEquals(
      merged,
      [
        "SF:src/nested.ts",
        "DA:6,2",
        "LH:1",
        "LF:1",
        "BRDA:6,2,0,1",
        "BRDA:6,2,1,0",
        "BRDA:6,3,0,1",
        "BRDA:6,3,1,1",
        "BRF:4",
        "BRH:3",
        "end_of_record",
      ].join("\n"),
    );
  });

  it("keeps emitted block ids when the branch shapes on the line differ", () => {
    const merged = mergeLcovReports([
      "SF:src/nested.ts\nDA:6,1\nBRDA:6,2,0,1\nBRDA:6,2,1,-\nend_of_record",
      "SF:src/nested.ts\nDA:6,1\nBRDA:6,3,0,-\nBRDA:6,3,1,1\nBRDA:6,3,2,1\nend_of_record",
    ]);

    assertEquals(
      merged,
      [
        "SF:src/nested.ts",
        "DA:6,2",
        "LH:1",
        "LF:1",
        "BRDA:6,2,0,1",
        "BRDA:6,2,1,0",
        "BRDA:6,3,0,0",
        "BRDA:6,3,1,1",
        "BRDA:6,3,2,1",
        "BRF:5",
        "BRH:3",
        "end_of_record",
      ].join("\n"),
    );
  });

  it("keeps line-only reports unchanged and isolates files", () => {
    assertEquals(
      mergeLcovReports([
        "SF:b.ts\nDA:2,0\nDA:1,2\nend_of_record\nSF:a.ts\nDA:1,1\nend_of_record",
        "SF:b.ts\nDA:1,3\nend_of_record",
      ]),
      [
        "SF:a.ts",
        "DA:1,1",
        "LH:1",
        "LF:1",
        "end_of_record",
        "SF:b.ts",
        "DA:1,5",
        "DA:2,0",
        "LH:1",
        "LF:2",
        "end_of_record",
      ].join("\n"),
    );
  });

  it("keeps branch totals when only some reports carry branch data", () => {
    assertEquals(
      mergeLcovReports([
        "SF:src/task.ts\nDA:118,1\nBRDA:118,0,0,1\nBRDA:118,0,1,-\nend_of_record",
        "SF:src/task.ts\nDA:118,2\nend_of_record",
        "SF:src/task.ts\nDA:118,0\nBRDA:118,0,1,4\nend_of_record",
      ]),
      [
        "SF:src/task.ts",
        "DA:118,3",
        "LH:1",
        "LF:1",
        "BRDA:118,0,0,1",
        "BRDA:118,0,1,4",
        "BRF:2",
        "BRH:2",
        "end_of_record",
      ].join("\n"),
    );
  });

  it("orders branches numerically by line, block, then branch", () => {
    assertEquals(
      mergeLcovReports([
        "SF:a.ts\nBRDA:10,2,0,1\nBRDA:9,10,0,1\nBRDA:9,2,1,0\nBRDA:9,2,0,1\nend_of_record",
      ]),
      [
        "SF:a.ts",
        "LH:0",
        "LF:0",
        "BRDA:9,2,0,1",
        "BRDA:9,2,1,0",
        "BRDA:9,10,0,1",
        "BRDA:10,2,0,1",
        "BRF:4",
        "BRH:3",
        "end_of_record",
      ].join("\n"),
    );
  });

  it("ignores records between end_of_record and the next SF", () => {
    assertEquals(
      mergeLcovReports([
        "SF:a.ts\nDA:1,1\nend_of_record\nDA:2,1\nBRDA:2,0,0,1\nSF:b.ts\nDA:1,0\nend_of_record",
      ]),
      [
        "SF:a.ts",
        "DA:1,1",
        "LH:1",
        "LF:1",
        "end_of_record",
        "SF:b.ts",
        "DA:1,0",
        "LH:0",
        "LF:1",
        "end_of_record",
      ].join("\n"),
    );
  });
});

describe("coverage source paths", () => {
  it("maps verified checkout files across producer roots without changing coverage records", () => {
    const roots = [
      "/home/runner/work/veryfront-code/veryfront-code",
      "/home/runner/_work/veryfront-code/veryfront-code",
      "C:\\runner\\veryfront-code",
    ];
    const records =
      "\nFN:10,run\nFNDA:2,run\nDA:10,2\nBRDA:10,0,0,2\nBRDA:10,0,1,-\nend_of_record\n";
    for (const root of roots) {
      const separator = root.includes("\\") ? "\\" : "/";
      const report = `SF:${root}${separator}src${separator}task.ts${records}`;
      assertEquals(
        normalizeLcovSourcePaths(
          report,
          roots,
          (path) => path === "src/task.ts",
        ),
        `SF:src/task.ts${records}`,
      );
    }
  });

  it("recognizes only supported legacy runner roots and retains extension records", () => {
    for (
      const root of [
        "/home/runner/work/veryfront-code/veryfront-code",
        "/home/runner/_work/veryfront-code/veryfront-code",
        "D:/a/veryfront-code/veryfront-code",
      ]
    ) {
      const source =
        "extensions/ext-document-kreuzberg/src/node-native-extraction.ts";
      const records = "\nDA:10,2\nBRDA:10,0,0,2\nend_of_record\n";
      assertEquals(
        normalizeLcovSourcePaths(`SF:${root}/${source}${records}`, [
          "/aggregator/repo",
        ], (path) => path === source),
        `SF:${source}${records}`,
      );
    }
  });

  it("coalesces the same source across checkout roots without losing hits", () => {
    const roots = ["/hosted/repo", "/self-hosted/repo"];
    const reports = roots.map((root, index) =>
      `SF:${root}/src/task.ts\r\nDA:10,${index + 1}\r\nBRDA:10,0,0,${
        index + 1
      }\r\nend_of_record\r\n`
    );
    const normalized = reports.map((report) =>
      normalizeLcovSourcePaths(report, roots, (path) => path === "src/task.ts")
    );
    assert(normalized.every((report) => report.includes("\r\n")));
    const merged = mergeLcovReports(normalized);
    assertEquals(merged.match(/^SF:/gm)?.length, 1);
    assert(merged.includes("DA:10,3\n"));
    assert(merged.includes("BRDA:10,0,0,3\n"));
  });

  it("maps GitHub checkout roots without producer provenance", () => {
    const report = [
      "SF:/home/runner/work/veryfront-code/veryfront-code/scripts/test/coverage-ci.ts",
      "DA:10,2",
      "BRDA:10,0,0,1",
      "end_of_record",
      "SF:/home/runner/_work/veryfront-code/veryfront-code/scripts/test/coverage-ci.ts",
      "DA:10,3",
      "BRDA:10,0,1,2",
      "end_of_record",
    ].join("\n");

    assertEquals(
      normalizeLcovSourcePaths(
        report,
        ["/local/checkout"],
        (path) => path === "scripts/test/coverage-ci.ts",
      ),
      [
        "SF:scripts/test/coverage-ci.ts",
        "DA:10,2",
        "BRDA:10,0,0,1",
        "end_of_record",
        "SF:scripts/test/coverage-ci.ts",
        "DA:10,3",
        "BRDA:10,0,1,2",
        "end_of_record",
      ].join("\n"),
    );
  });

  it("drops generated Veryfront cache records without dropping source records", () => {
    const report = [
      "SF:/home/runner/.cache/veryfront/veryfront-mdx-esm/v0-1-1271/id-project/src/app/page.tsx.v0-1-1271.12345678.mjs",
      "DA:1,99",
      "BRDA:1,0,0,99",
      "end_of_record",
      "SF:/home/runner/.cache/veryfront/src/app/page.tsx.mjs",
      "DA:2,7",
      "BRDA:2,0,0,7",
      "end_of_record",
      "SF:src/eval/runner.ts",
      "DA:3,3",
      "BRDA:3,0,0,1",
      "end_of_record",
    ].join("\n");

    assertEquals(
      normalizeLcovSourcePaths(
        report,
        ["/local/checkout"],
        (path) => path === "src/eval/runner.ts",
      ),
      [
        "SF:src/eval/runner.ts",
        "DA:3,3",
        "BRDA:3,0,0,1",
        "end_of_record",
      ].join("\n"),
    );
  });

  it("keeps sources of a producer checkout located under a cache-shaped path", () => {
    const report = [
      "SF:/home/runner/.cache/veryfront/checkout/src/server/entry.mjs",
      "DA:1,4",
      "end_of_record",
      "SF:/home/runner/.cache/veryfront/checkout/.cache/veryfront/src/page.tsx.mjs",
      "DA:2,5",
      "end_of_record",
    ].join("\n");

    assertEquals(
      normalizeLcovSourcePaths(
        report,
        ["/home/runner/.cache/veryfront/checkout"],
        (path) => path === "src/server/entry.mjs",
      ),
      ["SF:src/server/entry.mjs", "DA:1,4", "end_of_record"].join("\n"),
    );
  });

  it("rejects checkout escapes before classifying generated cache records", () => {
    for (
      const source of [
        "/checkout/../.cache/veryfront/hidden.mjs",
        "/checkout/.cache/veryfront/../../../.cache/veryfront/hidden.mjs",
        "C:\\checkout\\..\\.cache\\veryfront\\hidden.mjs",
      ]
    ) {
      assertThrows(
        () =>
          normalizeLcovSourcePaths(`SF:${source}\nDA:1,4\nend_of_record`, [
            "/checkout",
            "C:/checkout",
          ], () => false),
        Error,
        "LCOV source path escapes the project",
      );
    }
  });

  it("rejects escapes in legacy checkout paths without producer provenance", () => {
    for (
      const source of [
        "/home/runner/work/code/code/../.cache/veryfront/hidden.mjs",
        "C:/a/code/code/../.cache/veryfront/hidden.mjs",
      ]
    ) {
      assertThrows(
        () =>
          normalizeLcovSourcePaths(`SF:${source}\nDA:1,4\nend_of_record`, [
            "/aggregator",
          ], () => false),
        Error,
        "LCOV source path escapes the project",
      );
    }
  });

  it("classifies cache paths only after resolving in-checkout dot segments", () => {
    const report =
      "SF:/checkout/.cache/veryfront/../../src/main.mjs\nDA:1,4\nend_of_record";
    assertEquals(
      normalizeLcovSourcePaths(
        report,
        ["/checkout"],
        (path) => path === "src/main.mjs",
      ),
      "SF:src/main.mjs\nDA:1,4\nend_of_record",
    );
  });

  it("uses the most-specific verified producer root regardless of root ordering", () => {
    for (
      const roots of [["/checkout", "/checkout/.cache/veryfront/producer"], [
        "/checkout/.cache/veryfront/producer",
        "/checkout",
      ]]
    ) {
      const report = [
        "SF:/checkout/.cache/veryfront/producer/src/main.mjs",
        "DA:1,4",
        "end_of_record",
        "SF:/checkout/.cache/veryfront/producer/.cache/veryfront/generated.mjs",
        "DA:2,5",
        "end_of_record",
      ].join("\n");
      assertEquals(
        normalizeLcovSourcePaths(
          report,
          roots,
          (path) => path === "src/main.mjs",
        ),
        "SF:src/main.mjs\nDA:1,4\nend_of_record",
      );
      assertThrows(
        () =>
          normalizeLcovSourcePaths(
            "SF:/checkout/.cache/veryfront/producer/src/missing.ts\nDA:1,4",
            roots,
            () => false,
          ),
        Error,
        "LCOV source path does not exist",
      );
    }
  });

  it("drops generated cache records across runner homes and path separators", () => {
    for (
      const cacheRoot of [
        "/home/veryfront/.cache/veryfront",
        "/Users/developer/.cache/veryfront",
        "C:\\Users\\runner\\.cache\\veryfront",
      ]
    ) {
      const report = [
        `SF:${cacheRoot}/veryfront-mdx-esm/build/page.tsx.mjs`,
        "DA:1,99",
        "end_of_record",
        `SF:${cacheRoot}/src/app/page.tsx.mjs`,
        "DA:2,7",
        "end_of_record",
        "SF:src/task.ts",
        "DA:3,3",
        "end_of_record",
      ].join("\n");
      assertEquals(
        normalizeLcovSourcePaths(
          report,
          ["/local/checkout"],
          (path) => path === "src/task.ts",
        ),
        "SF:src/task.ts\nDA:3,3\nend_of_record",
      );
    }
  });

  it("preserves verified relative paths and rejects foreign or nonexistent sources", () => {
    const root = "/home/runner/_work/veryfront-code/veryfront-code";
    const exists = (path: string) => path === "src/task.ts";
    const relative = "SF:src/task.ts\nDA:10,2\nend_of_record\n";
    assertEquals(normalizeLcovSourcePaths(relative, [root], exists), relative);
    for (
      const source of [
        "/home/runner/.cache/veryfront/src/task.ts",
        "/home/runner/.cache/work/veryfront-code/veryfront-code/src/task.ts",
        "/home/runner/.cache/_work/veryfront-code/veryfront-code/src/task.ts",
        "/foreign/src/task.ts",
        "/home/veryfront/.cache/veryfront/src/task.ts",
        "/home/veryfront/.cache/veryfront-other/src/task.mjs",
        "src/.cache/veryfront/task.mjs",
        `${root}-other/src/task.ts`,
        `${root}/src/missing.ts`,
        `${root}/../outside.ts`,
        "../src/task.ts",
      ]
    ) {
      assertThrows(
        () =>
          normalizeLcovSourcePaths(`SF:${source}\nDA:10,2\n`, [root], exists),
        Error,
        "LCOV source",
      );
    }
  });

  it("fails closed when checkout source paths cannot be verified", () => {
    const root = "/home/runner/_work/veryfront-code/veryfront-code";

    assertThrows(
      () =>
        normalizeLcovSourcePaths(
          `SF:${root}/src/missing.ts\nDA:10,2\nend_of_record\n`,
          [root],
          (path) => path === "src/task.ts",
        ),
      Error,
      "LCOV source path does not exist in the project: src/missing.ts",
    );

    assertThrows(
      () =>
        normalizeLcovSourcePaths(
          `SF:${root}/../outside.ts\nDA:10,2\nend_of_record\n`,
          [root],
          () => true,
        ),
      Error,
      "LCOV source path escapes the project",
    );
  });
});

describe("coverage artifact producer provenance", () => {
  it("uses the actual custom producer workspace for primary and nested reports only", () => {
    const root = "/custom/runner/checkouts/repo";
    const record =
      `SF:${root}/src/task.ts\nDA:10,2\nBRDA:10,0,0,2\nend_of_record\n`;
    const reports = [
      {
        path: "coverage-profiles/shard-1/lcov.info",
        content: annotateLcovWorkspace(record, root),
      },
      { path: "coverage-profiles/shard-1/history/lcov.info", content: record },
      { path: "coverage-profiles/shard-1/cli/lcov.info", content: record },
      { path: "coverage-profiles/shard-10/lcov.info", content: record },
    ];
    const normalized = normalizeLcovArtifacts(
      reports.slice(0, 3),
      "/aggregator/repo",
      (source) => source === "src/task.ts",
    );
    for (const report of normalized.slice(0, 3)) {
      assert(
        report.includes(
          "SF:src/task.ts\nDA:10,2\nBRDA:10,0,0,2\nend_of_record\n",
        ),
      );
    }
    assertThrows(
      () =>
        normalizeLcovArtifacts(
          reports,
          "/aggregator/repo",
          (source) => source === "src/task.ts",
        ),
      Error,
      "LCOV source",
    );
  });
  it("rejects invalid or conflicting provenance without borrowing sibling roots", () => {
    const root = "/custom/checkouts/repo";
    for (
      const invalid of [
        "/",
        "C:/",
        "relative/repo",
        "/custom/../repo",
        "C:\\runner\\..\\repo",
      ]
    ) {
      assertThrows(
        () => annotateLcovWorkspace("SF:src/task.ts\n", invalid),
        Error,
        "Invalid",
      );
    }
    assertThrows(
      () =>
        normalizeLcovArtifacts(
          [
            {
              path: "artifacts/shard/lcov.info",
              content: "# veryfront-coverage-workspace: invalid-json\n",
            },
          ],
          "/aggregator/repo",
          () => true,
        ),
      Error,
      "Invalid",
    );
    assertThrows(
      () =>
        normalizeLcovArtifacts(
          [
            {
              path: "artifacts/shard/lcov.info",
              content: annotateLcovWorkspace("", root),
            },
            {
              path: "artifacts/shard/history/lcov.info",
              content: annotateLcovWorkspace("", "/different/repo"),
            },
          ],
          "/aggregator/repo",
          () => true,
        ),
      Error,
      "Conflicting",
    );
    const native = "SF:src/native.ts\nDA:2,4\nend_of_record\n";
    assertEquals(
      normalizeLcovArtifacts(
        [
          { path: "artifacts/native/lcov.info", content: native },
        ],
        "/aggregator/repo",
        (source) => source === "src/native.ts",
      ),
      [native],
    );
  });
});

describe("coverage shard runtime crash", () => {
  it("reports a signal exit as a runtime crash naming the last passing file", () => {
    const output = [
      "running 3 tests from ./src/rendering/app-route-resolver.test.ts",
      "./src/rendering/app-route-resolver.test.ts => resolves nested routes ... ok (81ms)",
      "",
    ].join("\n");
    const last = lastReportedTestFile(output);
    assertEquals(last, "./src/rendering/app-route-resolver.test.ts");
    for (
      const status of [{ code: 139, signal: null }, {
        code: 139,
        signal: "SIGSEGV" as Deno.Signal,
      }]
    ) {
      const message = describeDenoExit(["test", "--coverage"], status, last);
      assertStringIncludes(message, "Deno runtime crash");
      assertStringIncludes(message, "SIGSEGV (exit 139)");
      assertStringIncludes(
        message,
        "after ./src/rendering/app-route-resolver.test.ts passed",
      );
      assertStringIncludes(
        message,
        "not a test failure or a coverage shortfall",
      );
    }
  });

  it("keeps an ordinary failing exit as a plain failure", () => {
    assertEquals(
      describeDenoExit(["test"], { code: 1, signal: null }),
      "deno test exited with 1",
    );
    assertEquals(lastReportedTestFile("no progress lines"), undefined);
  });
});

describe("coverage shard stall diagnostics", () => {
  it("names a stuck file after partial results while excluding files that finished", async () => {
    const fixture = await Deno.makeTempDir();
    const passed = join(fixture, "a-passed.test.ts");
    const empty = join(fixture, "b-empty.test.ts");
    const stalled = join(fixture, "z-stalled.test.ts");
    const ready = join(fixture, "stalled.ready");
    await Deno.writeTextFile(passed, 'Deno.test("passes", () => {});');
    await Deno.writeTextFile(empty, "export {};");
    await Deno.writeTextFile(
      stalled,
      `
      Deno.test("passes first", () => {});
      Deno.test("stalls", async () => {
        Deno.writeTextFileSync(new URL("./stalled.ready", import.meta.url), "");
        await new Promise<void>(() => setInterval(() => {}, 1_000));
      });
    `,
    );
    let child: Deno.ChildProcess | undefined;
    let diagnostic: string | undefined;
    let lastDiagnostic: string | undefined;
    let childStderr = "";
    let progressDir: string | undefined;
    let runs = 0;
    try {
      await assertRejects(
        () =>
          runShardBatches(
            join(fixture, "coverage"),
            [[passed, empty, stalled]],
            async (args, env) => {
              runs++;
              progressDir = env?.VERYFRONT_COVERAGE_PROGRESS_DIR;
              assert(progressDir, "Expected a per-batch progress directory");
              const preload = args.find((arg) =>
                arg === "--preload=scripts/test/coverage-progress-preload.ts"
              );
              assert(preload, "Expected the coverage progress preload");
              child = new Deno.Command(Deno.execPath(), {
                args: [
                  "test",
                  "--no-config",
                  "--no-check",
                  "--parallel",
                  `--allow-write=${fixture},${progressDir}`,
                  "--allow-env=VERYFRONT_COVERAGE_PROGRESS_DIR",
                  preload,
                  passed,
                  empty,
                  stalled,
                ],
                env,
                stdout: "piped",
                stderr: "piped",
              }).spawn();
              const deadline = setTimeout(() => child?.kill("SIGTERM"), 10_000);
              try {
                const result = await child.output();
                childStderr = new TextDecoder().decode(result.stderr);
                assertEquals(result.success, false);
                assertStringIncludes(
                  new TextDecoder().decode(result.stdout),
                  "passes first",
                );
                throw new Error("fixture terminated");
              } finally {
                clearTimeout(deadline);
                child = undefined;
              }
            },
            () =>
              Promise.reject(
                new Error("Must not report coverage after a failed child"),
              ),
            {
              intervalMs: 25,
              warn: (message: string) => {
                lastDiagnostic = message;
                if (
                  !child || diagnostic || !message.includes(stalled) ||
                  message.includes(passed) || message.includes(empty)
                ) return;
                try {
                  Deno.statSync(ready);
                } catch (error) {
                  if (error instanceof Deno.errors.NotFound) return;
                  throw error;
                }
                diagnostic = message;
                child.kill("SIGTERM");
              },
            },
          ),
        Error,
        "fixture terminated",
      );
      assert(
        diagnostic,
        `Expected just the stalled file before child exit. Last diagnostic: ${lastDiagnostic}; stderr: ${childStderr}`,
      );
      assertEquals(runs, 1);
      assert(progressDir);
      await assertRejects(() => Deno.stat(progressDir!), Deno.errors.NotFound);
    } finally {
      await Deno.remove(fixture, { recursive: true });
    }
  });
});
