import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parse } from "#std/yaml/parse";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";

type YamlRecord = Record<string, unknown>;

const WORKFLOW_PATH = new URL(
  "../../../.github/workflows/pull-request-auto-merge.yml",
  import.meta.url,
);
const REPOSITORY = "veryfront/veryfront-code";
const APP_SLUG = "veryfront-code-auto-merge";

async function loadWorkflow(): Promise<YamlRecord> {
  return parse(await Deno.readTextFile(WORKFLOW_PATH)) as YamlRecord;
}

async function loadJob(): Promise<YamlRecord> {
  const jobs = (await loadWorkflow()).jobs as YamlRecord;
  return jobs["auto-merge"] as YamlRecord;
}

async function loadSteps(): Promise<YamlRecord[]> {
  return (await loadJob()).steps as YamlRecord[];
}

interface PullRequestFixture {
  state?: string;
  isDraft?: boolean;
  baseRefName?: string;
  labels?: readonly string[];
  body?: string;
  armed?: boolean;
  inMergeQueue?: boolean;
}

interface Scenario {
  pr?: PullRequestFixture;
  author?: string;
  authorType?: string;
  headRepo?: string;
}

interface Outcome {
  code: number;
  stdout: string;
  calls: string[];
}

// Runs the step's script with a stub `gh` that records every call.
async function runScript(scenario: Scenario): Promise<Outcome> {
  const steps = await loadSteps();
  const step = steps.find((candidate) => candidate.name === "Arm or hold auto-merge");
  assert(step, "the arm-or-hold step exists");
  const dir = await makeTempDir({ prefix: "pr-auto-merge-" });
  try {
    const bin = `${dir}/bin`;
    await Deno.mkdir(bin);
    const pr = scenario.pr ?? {};
    const view = {
      state: pr.state ?? "OPEN",
      isDraft: pr.isDraft ?? false,
      baseRefName: pr.baseRefName ?? "main",
      labels: (pr.labels ?? []).map((name) => ({ name })),
      body: pr.body ?? "Adds a feature.",
      autoMergeRequest: pr.armed ? { enabledAt: "2026-12-05T00:00:00Z" } : null,
    };
    await Deno.writeTextFile(`${dir}/view.json`, JSON.stringify(view));
    await Deno.writeTextFile(
      `${bin}/gh`,
      [
        "#!/bin/bash",
        `printf '%s\\n' "$*" >> "${dir}/calls"`,
        'if [ "$1 $2" = "pr view" ]; then',
        `  cat "${dir}/view.json"`,
        'elif [ "$1 $2" = "api graphql" ] && printf "%s" "$*" | grep -q isInMergeQueue; then',
        pr.inMergeQueue ? "  echo PR_node" : "  true",
        "fi",
      ].join("\n") + "\n",
    );
    await Deno.chmod(`${bin}/gh`, 0o755);
    const runnerTemp = `${dir}/tmp`;
    await Deno.mkdir(runnerTemp);
    const output = await new Deno.Command("bash", {
      args: ["-c", step.run as string],
      clearEnv: true,
      env: {
        PATH: `${bin}:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin`,
        RUNNER_TEMP: runnerTemp,
        GITHUB_REPOSITORY: REPOSITORY,
        APP_SLUG,
        GH_TOKEN: "token",
        PR: "7",
        PR_AUTHOR: scenario.author ?? "maintainer",
        PR_AUTHOR_TYPE: scenario.authorType ?? "User",
        HEAD_REPO: scenario.headRepo ?? REPOSITORY,
      },
    }).output();
    let calls: string[] = [];
    try {
      calls = (await Deno.readTextFile(`${dir}/calls`)).trim().split("\n").filter(Boolean);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    return { code: output.code, stdout: new TextDecoder().decode(output.stdout), calls };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

function merges(calls: string[]): string[] {
  return calls.filter((call) => call.startsWith("pr merge"));
}

function dequeues(calls: string[]): string[] {
  return calls.filter((call) => call.includes("dequeuePullRequest"));
}

describe("pull request auto-merge workflow", () => {
  it("runs on pull_request_target from main without checking out pull request code", async () => {
    const workflow = await loadWorkflow();
    assertEquals(Object.keys(workflow.on as YamlRecord), ["pull_request_target"]);
    assertEquals(workflow.permissions, {});
    const job = await loadJob();
    assertEquals(job.permissions, {});
    const steps = await loadSteps();
    for (const step of steps) {
      const uses = String(step.uses ?? "");
      assert(!uses.startsWith("actions/checkout"), "no checkout step");
      assert(/@[0-9a-f]{40}\b/.test(uses) || uses === "", `${uses} is pinned to a commit`);
      // Event text reaches the script only through env, never interpolated.
      assert(!String(step.run ?? "").includes("${{"), `${step.name} interpolates no expression`);
    }
  });

  it("never gives a fork pull request the job or its token", async () => {
    const job = await loadJob();
    assertEquals(job.if, "github.event.pull_request.head.repo.full_name == github.repository");
    const fork = await runScript({ headRepo: "outsider/veryfront-code" });
    assertEquals(fork.code, 1);
    assertEquals(fork.calls, []);
  });

  it("arms a ready pull request a person opened", async () => {
    const outcome = await runScript({});
    assertEquals(outcome.code, 0);
    assertEquals(merges(outcome.calls), [`pr merge 7 --repo ${REPOSITORY} --auto`]);
  });

  it("leaves an already armed pull request alone", async () => {
    const outcome = await runScript({ pr: { armed: true } });
    assertEquals(outcome.code, 0);
    assertEquals(merges(outcome.calls), []);
  });

  for (
    const [label, scenario] of [
      ["Dependabot", { author: "dependabot[bot]", authorType: "Bot" }],
      ["an App", { author: "veryfront-code-release[bot]", authorType: "Bot" }],
      ["any other bot", { author: "renovate[bot]", authorType: "Bot" }],
    ] as const
  ) {
    it(`never arms a pull request ${label} opened`, async () => {
      const outcome = await runScript(scenario);
      assertEquals(outcome.code, 0);
      assertEquals(merges(outcome.calls), []);
    });
  }

  for (
    const [reason, pr] of [
      ["a draft", { isDraft: true }],
      ["the blocked label", { labels: ["blocked"] }],
      ["the blocked label among others", { labels: ["ci", "blocked"] }],
    ] as const
  ) {
    it(`holds and dequeues a pull request with ${reason}`, async () => {
      const outcome = await runScript({ pr: { ...pr, armed: true, inMergeQueue: true } });
      assertEquals(outcome.code, 0);
      assertEquals(merges(outcome.calls), [`pr merge 7 --repo ${REPOSITORY} --disable-auto`]);
      assertEquals(dequeues(outcome.calls).length, 1);
    });
  }

  it("neither holds nor releases on the description", async () => {
    // Only GitHub state holds: an edit to the text can neither hold nor release.
    const body = "Do not merge. Hold.\n\nDepends on #123 and merges after veryfront/other#9.";
    const unarmed = await runScript({ pr: { body } });
    assertEquals(unarmed.code, 0);
    assertEquals(merges(unarmed.calls), [`pr merge 7 --repo ${REPOSITORY} --auto`]);
    const armed = await runScript({ pr: { body, armed: true, inMergeQueue: true } });
    assertEquals(armed.code, 0);
    assertEquals(merges(armed.calls), []);
    assertEquals(dequeues(armed.calls), []);
  });

  it("wakes on a retarget but never reads the description", async () => {
    const workflow = await loadWorkflow();
    const trigger = (workflow.on as YamlRecord).pull_request_target as YamlRecord;
    // A retarget to main arrives as `edited`; the run rereads only GitHub state.
    assert((trigger.types as string[]).includes("edited"), "a retarget wakes the workflow");
    const steps = await loadSteps();
    assert(
      steps.every((step) => !/\bbody\b/.test(String(step.run ?? ""))),
      "no step reads the body",
    );
  });

  it("holds a bot pull request too", async () => {
    const outcome = await runScript({
      author: "dependabot[bot]",
      authorType: "Bot",
      pr: { labels: ["blocked"], armed: true },
    });
    assertEquals(merges(outcome.calls), [`pr merge 7 --repo ${REPOSITORY} --disable-auto`]);
  });

  it("does nothing for a closed pull request or another base", async () => {
    for (const pr of [{ state: "MERGED" }, { baseRefName: "maintenance/rc.1" }]) {
      const outcome = await runScript({ pr });
      assertEquals(outcome.code, 0);
      assertEquals(merges(outcome.calls), []);
    }
  });
});
