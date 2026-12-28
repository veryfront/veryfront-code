import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { parse } from "#std/yaml/parse";

type Step = { name?: string; run?: string; env?: Record<string, string>; uses?: string };
type Job = {
  if?: string;
  permissions?: Record<string, string>;
  environment?: string;
  steps: Step[];
};

const decoder = new TextDecoder();

async function readWorkflow(
  name: string,
): Promise<{ on: Record<string, unknown>; jobs: Record<string, Job> }> {
  return parse(
    await Deno.readTextFile(new URL(`../../../.github/workflows/${name}`, import.meta.url)),
  ) as { on: Record<string, unknown>; jobs: Record<string, Job> };
}

function step(job: Job, name: string): Step {
  const found = job.steps.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`missing step ${name}`);
  return found;
}

// gh stub: answers `issue list` from OPEN_ISSUES and logs every call.
const GH_STUB = [
  "gh() {",
  '  printf "%s\\n" "$*" >> "$GH_LOG"',
  '  if [ "$1 $2" = "issue list" ]; then printf "%s\\n" "$OPEN_ISSUES"; fi',
  "  return 0",
  "}",
].join("\n");

async function runIssueStep(
  holds: unknown[],
  openIssues: unknown[],
  assignee = "release-owner",
): Promise<{ code: number; calls: string[]; stdout: string }> {
  const job = (await readWorkflow("npm-hold-watch.yml")).jobs.watch;
  const run = String(step(job, "Open or close npm hold issues").run);
  return await withTempDir(async (dir) => {
    await Deno.writeTextFile(
      `${dir}/holds.jsonl`,
      holds.map((hold) => JSON.stringify(hold)).join("\n") + (holds.length ? "\n" : ""),
    );
    const output = await new Deno.Command("bash", {
      args: ["-c", `${GH_STUB}\n${run}`],
      env: {
        PATH: Deno.env.get("PATH") ?? "",
        RUNNER_TEMP: dir,
        GH_LOG: `${dir}/gh.log`,
        OPEN_ISSUES: JSON.stringify(openIssues),
        ASSIGNEE: assignee,
        RUN_URL: "https://example.invalid/run/1",
        BLOCK_WORKFLOW_URL: "https://example.invalid/workflows/npm-block.yml",
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    const log = await Deno.readTextFile(`${dir}/gh.log`).catch(() => "");
    return {
      code: output.code,
      calls: log.trim().split("\n").filter(Boolean),
      stdout: decoder.decode(output.stdout) + decoder.decode(output.stderr),
    };
  });
}

describe("npm hold watch", () => {
  it("runs every 30 minutes on main of the public repository only", async () => {
    const workflow = await readWorkflow("npm-hold-watch.yml");
    assertEquals(workflow.on.schedule, [{ cron: "*/30 * * * *" }]);
    assertEquals(
      workflow.jobs.watch.if,
      "github.repository == 'veryfront/veryfront-code' && github.ref == 'refs/heads/main'",
    );
    assertEquals(workflow.jobs.watch.permissions, {
      actions: "read",
      contents: "read",
      issues: "write",
    });
    assertStringIncludes(
      String(step(workflow.jobs.watch, "Report npm holds").run),
      "publish-npm-packages.sh rc-hold-report",
    );
  });

  it("opens an assigned issue for a new hold", async () => {
    const result = await runIssueStep(
      [{
        version: "0.1.2-rc.7",
        run_id: "9",
        recorded_at: "2026-12-08T10:00:00Z",
        missing: ["@veryfront/ext-react-ssr", "@veryfront/ext-yaml"],
        details: [
          "@veryfront/ext-react-ssr: npm does not show 0.1.2-rc.7",
          "@veryfront/ext-yaml: rc is behind 0.1.2-rc.7",
        ],
      }],
      [],
    );
    assertEquals(result.code, 0, result.stdout);
    const create = result.calls.find((call) => call.startsWith("issue create"));
    assertStringIncludes(String(create), "--title npm has not published 0.1.2-rc.7");
    assertStringIncludes(String(create), "--assignee release-owner");
    assertStringIncludes(
      result.calls.join("\n"),
      "- @veryfront/ext-react-ssr: npm does not show 0.1.2-rc.7\n- @veryfront/ext-yaml: rc is behind 0.1.2-rc.7",
    );
    assertStringIncludes(
      result.calls.join("\n"),
      "[Record an npm block](https://example.invalid/workflows/npm-block.yml)",
    );
  });

  it("tells a failed publication apart from a hold and links the publishing run", async () => {
    const result = await runIssueStep(
      [{
        version: "0.1.2-rc.7",
        run_id: "9",
        recorded_at: "2026-12-08T10:00:00Z",
        publication_failed: true,
        missing: ["@veryfront/ext-yaml"],
        details: ["@veryfront/ext-yaml: npm does not show 0.1.2-rc.7"],
      }],
      [],
    );
    assertEquals(result.code, 0, result.stdout);
    const create = result.calls.find((call) => call.startsWith("issue create"));
    assertStringIncludes(String(create), "--title npm has not published 0.1.2-rc.7");
    const calls = result.calls.join("\n");
    assertStringIncludes(calls, "failed before every package reached npm");
    assertStringIncludes(calls, "[the publishing run](https://example.invalid/run/9)");
    assertEquals(calls.includes("Record an npm block"), false);
  });

  it("updates an open issue instead of opening another", async () => {
    const result = await runIssueStep(
      [{
        version: "0.1.2-rc.7",
        run_id: "9",
        recorded_at: "2026-12-08T10:00:00Z",
        missing: ["veryfront"],
        details: ["veryfront: the npm packument could not be read"],
      }],
      [{ number: 41, title: "npm has not published 0.1.2-rc.7" }],
    );
    assertEquals(result.code, 0, result.stdout);
    assertEquals(result.calls.some((call) => call.startsWith("issue create")), false);
    assert(result.calls.some((call) => call.startsWith("issue edit 41")));
    assertEquals(result.calls.some((call) => call.startsWith("issue close")), false);
  });

  it("closes the issue of a hold no longer reported", async () => {
    const result = await runIssueStep(
      [],
      [
        { number: 41, title: "npm has not published 0.1.2-rc.7" },
        { number: 42, title: "unrelated" },
      ],
    );
    assertEquals(result.code, 0, result.stdout);
    assertEquals(
      result.calls.filter((call) => call.startsWith("issue close")).map((call) =>
        call.split(" ")[2]
      ),
      ["41"],
    );
  });

  it("fails before touching issues without a valid assignee", async () => {
    for (const assignee of ["", "bad name", "-leading"]) {
      const result = await runIssueStep(
        [{
          version: "0.1.2-rc.7",
          run_id: "9",
          recorded_at: "x",
          missing: ["veryfront"],
          details: ["veryfront: x"],
        }],
        [],
        assignee,
      );
      assertEquals(result.code, 1, assignee);
      assertEquals(result.calls, []);
      assertStringIncludes(result.stdout, "NPM_HOLD_ASSIGNEE");
    }
  });
});

describe("npm block record", () => {
  it("runs by hand on main under the production environment", async () => {
    const workflow = await readWorkflow("npm-block.yml");
    assertEquals(Object.keys(workflow.on), ["workflow_dispatch"]);
    assertEquals(workflow.jobs.record.environment, "production");
    assertEquals(
      workflow.jobs.record.if,
      "github.repository == 'veryfront/veryfront-code' && github.ref == 'refs/heads/main'",
    );
  });

  it("writes a block record only for a release version", async () => {
    const job = (await readWorkflow("npm-block.yml")).jobs.record;
    const run = String(step(job, "Write the block record").run);
    for (
      const [version, code] of [
        ["0.1.1290-rc.27476", 0],
        ["1.2.3", 0],
        ["1.2", 1],
        ["0.1.0-rc.1/../x", 1],
        ["01.2.3", 1],
      ] as const
    ) {
      await withTempDir(async (dir) => {
        const output = await new Deno.Command("bash", {
          args: ["-c", run],
          env: {
            PATH: Deno.env.get("PATH") ?? "",
            RUNNER_TEMP: dir,
            VERSION: version,
            ACTOR: "someone",
            RUN_URL: "https://example.invalid/run/1",
          },
          stdout: "piped",
          stderr: "piped",
        }).output();
        assertEquals(output.code, code, `${version}: ${decoder.decode(output.stderr)}`);
        if (code !== 0) return;
        const record = JSON.parse(
          await Deno.readTextFile(`${dir}/veryfront-${version}.npm-blocked.json`),
        );
        assertEquals(record.schema_version, 1);
        assertEquals(record.version, version);
        assertEquals(record.npm_blocked, true);
        assertEquals(record.recorded_by, "someone");
      });
    }
  });

  async function runAttach(existing: string[]): Promise<{ code: number; calls: string[] }> {
    const job = (await readWorkflow("npm-block.yml")).jobs.record;
    const run = String(step(job, "Attach the block record to the release").run);
    return await withTempDir(async (dir) => {
      await Deno.writeTextFile(`${dir}/assets`, existing.map((name) => `${name}\n`).join(""));
      const stub = [
        "gh() {",
        '  printf "%s\\n" "$*" >> "$GH_LOG"',
        '  case "$1 $2" in',
        '    "release view") cat "$ASSETS" ;;',
        '    "release upload") printf "%s\\n" "${4##*/}" >> "$ASSETS" ;;',
        "  esac",
        "}",
      ].join("\n");
      const output = await new Deno.Command("bash", {
        args: ["-c", `${stub}\n${run}`],
        env: {
          PATH: Deno.env.get("PATH") ?? "",
          RUNNER_TEMP: dir,
          GH_LOG: `${dir}/gh.log`,
          ASSETS: `${dir}/assets`,
          VERSION: "0.1.2-rc.7",
        },
        stdout: "piped",
        stderr: "piped",
      }).output();
      const calls = (await Deno.readTextFile(`${dir}/gh.log`)).trim().split("\n");
      return { code: output.code, calls };
    });
  }

  it("attaches the record to the public release without replacing one, and reads it back", async () => {
    const { code, calls } = await runAttach(["veryfront-0.1.2-rc.7.tgz"]);
    assertEquals(code, 0);
    const upload = calls.filter((call) => call.startsWith("release upload"));
    assertEquals(upload.length, 1);
    assertStringIncludes(upload[0], "--repo veryfront/veryfront");
    assertEquals(upload[0].includes("--clobber"), false);
    assertEquals(calls.at(-1)?.startsWith("release view"), true);
  });

  it("keeps an existing block record instead of replacing it", async () => {
    const { code, calls } = await runAttach(["veryfront-0.1.2-rc.7.npm-blocked.json"]);
    assertEquals(code, 0);
    assertEquals(calls.some((call) => call.startsWith("release upload")), false);
  });
});
