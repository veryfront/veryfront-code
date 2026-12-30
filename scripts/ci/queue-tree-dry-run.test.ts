import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { auditQueueTrees } from "./queue-tree-audit.ts";
import { formatQueueTreeNotice, measureQueueTree } from "./queue-tree-dry-run.ts";

const TREE = "a".repeat(40);
const HEAD = "b".repeat(40);
function fixture(
  overrides: {
    tree?: string;
    run?: Record<string, unknown>;
    artifacts?: unknown[];
    status?: number;
  } = {},
) {
  const paths: string[] = [];
  const options = {
    repository: "veryfront/veryfront-code",
    headRef: `gh-readonly-queue/main/pr-123-${HEAD}`,
    tree: TREE,
    token: "test-token",
    fetch: (url: URL, init?: RequestInit) => {
      paths.push(url.pathname + url.search);
      assertEquals(url.origin, "https://api.github.com");
      assertEquals(
        new Headers(init?.headers).get("authorization"),
        "Bearer test-token",
      );
      const body = url.pathname.endsWith("/pulls/123")
        ? { head: { sha: HEAD } }
        : url.pathname.endsWith("/artifacts")
        ? {
          artifacts: overrides.artifacts ??
            [{ name: `tested-tree-${overrides.tree ?? TREE}`, expired: false }],
        }
        : url.pathname.endsWith("/actions/workflows/cicd.yml/runs")
        ? {
          workflow_runs: [{
            id: 456,
            event: "pull_request",
            head_sha: HEAD,
            status: "completed",
            conclusion: "success",
            run_attempt: 1,
            pull_requests: [{ number: 123 }],
            ...overrides.run,
          }],
        }
        : {};
      return Promise.resolve(
        new Response(JSON.stringify(body), { status: overrides.status ?? 200 }),
      );
    },
  };
  return { options, paths };
}

describe("queue tree dry run", () => {
  it("logs the successful same-workflow PR run when its tested tree matches", async () => {
    const { options, paths } = fixture();
    assertEquals(
      await measureQueueTree(options),
      `would reuse run 456 (tree ${TREE}); dry run, full pipeline retained`,
    );
    assertEquals(paths, [
      "/repos/veryfront/veryfront-code/pulls/123",
      `/repos/veryfront/veryfront-code/actions/workflows/cicd.yml/runs?event=pull_request&head_sha=${HEAD}&per_page=1`,
      "/repos/veryfront/veryfront-code/actions/runs/456/artifacts?per_page=100",
    ]);
  });
  it("misses when the tested tree differs", async () => {
    assertStringIncludes(
      await measureQueueTree(fixture({ tree: "c".repeat(40) }).options),
      "tree differs",
    );
  });
  for (
    const run of [
      { status: "in_progress", conclusion: null },
      // The newest run on the head failed: an older green run cannot vouch for it.
      { conclusion: "failure" },
      // Green only after a re-run hides a failed first attempt.
      { run_attempt: 2 },
      { event: "merge_group" },
      { head_sha: "c".repeat(40) },
      { pull_requests: [] },
    ]
  ) {
    it(`does not use an ineligible latest PR run: ${JSON.stringify(run)}`, async () => {
      const { options, paths } = fixture({ run });
      assertStringIncludes(
        await measureQueueTree(options),
        "latest PR run is not eligible",
      );
      assertEquals(paths.length, 2);
    });
  }
  for (
    const artifacts of [[], [{ name: `tested-tree-${TREE}`, expired: true }], [{
      name: `tested-tree-${TREE}`,
      expired: false,
    }, { name: `tested-tree-${"c".repeat(40)}`, expired: false }], [{
      name: "tested-tree-invalid",
      expired: false,
    }]]
  ) {
    it(`misses absent or ambiguous tree evidence: ${JSON.stringify(artifacts)}`, async () => {
      assertStringIncludes(
        await measureQueueTree(fixture({ artifacts }).options),
        "missing or ambiguous tested tree",
      );
    });
  }
  it("fails to a measurement miss on API errors", async () => {
    assertStringIncludes(
      await measureQueueTree(fixture({ status: 403 }).options),
      "GitHub lookup unavailable (HTTP 403)",
    );
  });
  it("rejects malformed repository, queue ref and tree before any request", async () => {
    for (
      const change of [{ repository: "../other" }, { headRef: "main" }, {
        tree: "bad",
      }]
    ) {
      const { options, paths } = fixture();
      assertStringIncludes(
        await measureQueueTree({ ...options, ...change }),
        "unsupported queue identity",
      );
      assertEquals(paths, []);
    }
  });
  it("does not use an empty run list", async () => {
    const { options } = fixture();
    options.fetch = () =>
      Promise.resolve(
        Response.json({ head: { sha: HEAD }, workflow_runs: [] }),
      );
    assertStringIncludes(
      await measureQueueTree(options),
      "latest PR run is not eligible",
    );
  });
  it("does not echo an unvalidated tree into the miss line", async () => {
    const { options } = fixture();
    const message = await measureQueueTree({
      ...options,
      tree: "bad\n::error::forged",
    });
    assertEquals(
      message,
      "would not reuse: unsupported queue identity; full pipeline retained",
    );
  });
  it("escapes the notice so a message cannot start another workflow command", () => {
    assertEquals(
      formatQueueTreeNotice("50% done\r\n::error::forged"),
      "::notice title=Queue tree dry run::50%25 done%0D%0A::error::forged",
    );
  });
});

const hit = `would reuse run 51054946669 (tree ${TREE}); dry run, full pipeline retained`;
const miss = `would not reuse (tree ${TREE}): tree differs; full pipeline retained`;

function run(id: number, conclusion = "success") {
  return { id, check_suite_node_id: `suite-${id}`, conclusion, run_attempt: 1 };
}

function suite(id: number, messages: string[], failed = false) {
  return {
    id: `suite-${id}`,
    observation: {
      nodes: [{
        conclusion: "SUCCESS",
        annotations: {
          nodes: messages.map((message) => ({
            title: "Queue tree dry run",
            message,
          })),
          pageInfo: { hasNextPage: false },
        },
      }],
    },
    failures: { nodes: failed ? [{ databaseId: 157649715798 }] : [] },
  };
}

function weekFixture(
  runs: ReturnType<typeof run>[],
  suites: (ReturnType<typeof suite> | null)[],
  total = runs.length,
) {
  return (args: string[]) => {
    if (args[0] === "graphql") {
      assertStringIncludes(args.join(" "), "conclusions: [FAILURE, TIMED_OUT");
      for (const r of runs) {
        assertEquals(args.includes(`ids[]=${r.check_suite_node_id}`), true);
      }
      return Promise.resolve({ data: { nodes: suites } });
    }
    assertStringIncludes(
      args.join(" "),
      "/actions/workflows/cicd.yml/runs?event=merge_group&created=2026-12-16..2026-12-22",
    );
    assertEquals(args.includes("--paginate"), true);
    return Promise.resolve([{ total_count: total, workflow_runs: runs }]);
  };
}

const day = new Date("2026-12-23T09:30:00Z");
describe("weekly queue tree audit", () => {
  it("counts failed checks even when fail-fast cancelled the run, but only on hits", async () => {
    const report = await auditQueueTrees(
      day,
      weekFixture(
        [run(1), run(2, "failure"), run(3, "cancelled"), run(4, "failure")],
        [
          suite(4, [miss], true),
          suite(1, [hit]),
          suite(3, [hit], true),
          suite(2, [hit]),
        ],
      ),
    );
    assertEquals(report.hitRatePercent, 75);
    assertEquals(report.passedHits, 1);
    assertEquals(report.failedHits.map((entry) => entry.run), [2, 3]);
    assertEquals(report.failedHits[1]?.job, 157649715798);
    assertEquals(report.verdict, "blocked");
  });

  it("requires a completed matching run and unambiguous evidence", async () => {
    for (
      const [entry, messages] of [
        [run(1, "cancelled"), [hit]],
        [run(1, "in_progress"), [hit]],
        [{ ...run(1), run_attempt: 2 }, [hit]],
        [run(1), []],
        [run(1), [hit, miss]],
        [run(1), ["would reuse run 42"]],
        [run(1), [miss]],
      ] as const
    ) {
      const report = await auditQueueTrees(
        day,
        weekFixture([entry], [suite(1, [...messages])]),
      );
      assertEquals(report.verdict, "inconclusive");
    }
  });

  it("identifies a missing suite even when GraphQL returns a null node", async () => {
    await assertRejects(
      () => auditQueueTrees(day, weekFixture([run(7)], [null])),
      Error,
      "Missing check suite for run 7",
    );
  });

  it("keeps incomplete evidence separate from a passing hit", async () => {
    const report = await auditQueueTrees(
      day,
      weekFixture(
        [run(1), run(2, "cancelled"), { ...run(3), run_attempt: 2 }],
        [suite(1, [hit]), suite(2, [hit]), suite(3, [miss])],
      ),
    );
    assertEquals(report.hits, 2);
    assertEquals(report.passedHits, 1);
    assertEquals(report.inconclusive, [2, 3]);
    assertEquals(report.verdict, "inconclusive");
  });

  it("keeps a failed hit on a later page and in a later check suite batch", async () => {
    const runs = Array.from({ length: 101 }, (_, i) => run(i + 1));
    const report = await auditQueueTrees(day, (args) => {
      if (args[0] !== "graphql") {
        return Promise.resolve(
          [runs.slice(0, 100), runs.slice(100)].map((page) => ({
            total_count: runs.length,
            workflow_runs: page,
          })),
        );
      }
      const nodes = runs.filter((r) => args.includes(`ids[]=${r.check_suite_node_id}`))
        .map((r) => suite(r.id, [hit], r.id === 101));
      return Promise.resolve({ data: { nodes } });
    });
    assertEquals(report.passedHits, 100);
    assertEquals(report.failedHits.map((entry) => entry.run), [101]);
    assertEquals(report.verdict, "blocked");
  });

  it("splits capped searches into disjoint windows and retains a failed hit", async () => {
    const runs = Array.from({ length: 1102 }, (_, i) => run(i + 1));
    const windows: string[] = [];
    const report = await auditQueueTrees(day, (args) => {
      if (args[0] === "graphql") {
        return Promise.resolve({
          data: {
            nodes: runs.filter((r) => args.includes(`ids[]=${r.check_suite_node_id}`))
              .map((r) => suite(r.id, [hit], r.id === 1102)),
          },
        });
      }
      const window = /created=([^&]+)/.exec(args[0]!)![1]!;
      windows.push(window);
      if (windows.length === 1) {
        return Promise.resolve([
          { total_count: 1102, workflow_runs: runs.slice(0, 1000) },
          { total_count: 0, workflow_runs: [] },
        ]);
      }
      const selected = windows.length === 2 ? runs.slice(0, 551) : runs.slice(551);
      return Promise.resolve([{ total_count: 551, workflow_runs: selected }]);
    });
    assertEquals(windows, [
      "2026-12-16..2026-12-22",
      "2026-12-16T00:00:00Z..2026-12-19T11:59:59Z",
      "2026-12-19T12:00:00Z..2026-12-22T23:59:59Z",
    ]);
    assertEquals(report.total, 1102);
    assertEquals(report.passedHits, 1101);
    assertEquals(report.failedHits.map((entry) => entry.run), [1102]);
    assertEquals(report.verdict, "blocked");
  });

  it("rejects incomplete or overlapping split results", async () => {
    for (
      const right of [[run(1000)], [run(1000), run(1)], [{
        ...run(1000),
        check_suite_node_id: "suite-1",
      }, run(1001)]]
    ) {
      let calls = 0;
      await assertRejects(
        () =>
          auditQueueTrees(day, () => {
            calls++;
            if (calls === 1) return Promise.resolve([{ total_count: 1001, workflow_runs: [] }]);
            const entries = calls === 2 ? Array.from({ length: 999 }, (_, i) => run(i + 1)) : right;
            return Promise.resolve([{ total_count: entries.length, workflow_runs: entries }]);
          }),
        Error,
        "Incomplete or duplicated workflow run list",
      );
    }
  });

  it("fails closed if a single second still reaches the search cap", async () => {
    let calls = 0;
    await assertRejects(
      () =>
        auditQueueTrees(day, () => {
          calls++;
          return Promise.resolve([{ total_count: 1001, workflow_runs: [] }]);
        }),
      Error,
      "Workflow search cap reached within one second",
    );
    assertEquals(calls < 25, true);
  });

  it("rejects partial, duplicated or mismatched results", async () => {
    await assertRejects(() => auditQueueTrees(day, weekFixture([run(1)], [suite(1, [hit])], 2)));
    await assertRejects(() =>
      auditQueueTrees(day, weekFixture([run(1), run(1)], [suite(1, [hit])]))
    );
    await assertRejects(() => auditQueueTrees(day, weekFixture([run(1)], [suite(2, [hit])])));
  });

  it("accepts a week with only green hits and keeps mismatches in the denominator", async () => {
    const matching = await measureQueueTree(fixture().options);
    const differing = await measureQueueTree(
      fixture({ tree: "c".repeat(40) }).options,
    );
    const report = await auditQueueTrees(
      day,
      weekFixture(
        [run(1), run(2, "failure")],
        [suite(1, [matching]), suite(2, [differing], true)],
      ),
    );
    assertEquals(report.verdict, "clean");
    assertEquals(report.hitRatePercent, 50);
    assertEquals(report.failedHits, []);
  });
});
