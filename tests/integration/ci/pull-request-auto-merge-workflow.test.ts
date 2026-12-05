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
      ["a merge order in the description", { body: "Merges after #123." }],
      ["a hold in the description", { body: "Please hold until the release." }],
      ["a bare hold line in the description", { body: "Adds a flag.\n\nHold.\n" }],
      ["an on-hold note in the description", { body: "On hold for the launch." }],
      ["a do-not-merge note in the description", { body: "Do not merge yet." }],
      ["a cross-repository dependency", { body: "Depends on veryfront/veryfront-api#8005." }],
      ["a dependency on a sibling repository", { body: "Merges after veryfront-api#8005." }],
      ["a dependency after a colon", { body: "Depends on: #42" }],
      ["a markdown link dependency", {
        body: "Depends on [#123](https://github.com/veryfront/veryfront-api/pull/123)",
      }],
      ["a wrapped dependency", { body: "This depends on\r\n#123 landing." }],
      ["a merge-first note", { body: "This must merge first." }],
      [
        "a dependency given as a link",
        { body: "Blocked by https://github.com/veryfront/veryfront-api/pull/8005" },
      ],
      ["a wait on a pull request", { body: "Waits for PR #42 to land." }],
      ["a hold for the release", { body: "Hold for the release." }],
      ["a request to hold this pull request", { body: "Please hold this PR until Friday." }],
      ["a please-hold note", { body: "Ready, but please hold." }],
      ["a hold-it note", { body: "Hold it until the API ships." }],
      ["an inline-code dependency", { body: "Depends on `#123`" }],
      ["an inline-code cross-repository dependency", { body: "Blocked by `veryfront-api#45`." }],
      ["an em dash dependency", { body: "Depends on — #123" }],
      ["an en dash dependency", { body: "Merges after – veryfront-api#45" }],
      ["a quoted dependency", { body: 'Waits for "#123" to deploy.' }],
      ["a list-item hold", { body: "Notes:\n- Hold.\n" }],
      ["a bold hold", { body: "**Hold.**" }],
      ["a heading hold", { body: "## Hold\n\nAdds a flag." }],
      ["a hold on the lock", { body: "Hold the lock on this one." }],
      ["an autolink dependency", {
        body: "Depends on <https://github.com/veryfront/veryfront-api/pull/123>",
      }],
      ["a described link dependency", {
        body: "Depends on [API PR](https://github.com/veryfront/veryfront-api/pull/123)",
      }],
      ["a labelled bare number", { body: "Depends on PR 123" }],
      ["a described dependency", { body: "Blocked by upstream PR #45." }],
      ["a merge order with words between", { body: "Merge this PR after veryfront-api#45." }],
      ["a bare after-number order", { body: "Ship after #123." }],
      ["a get-merged order", { body: "This should get merged after #123." }],
      ["a merge order with a described pull request", {
        body: "Must be merged after the upstream PR #123.",
      }],
      ["a land-before order with a described pull request", {
        body: "Land before the API PR #123.",
      }],
    ] as const
  ) {
    it(`holds and dequeues a pull request with ${reason}`, async () => {
      const outcome = await runScript({ pr: { ...pr, armed: true, inMergeQueue: true } });
      assertEquals(outcome.code, 0);
      assertEquals(merges(outcome.calls), [`pr merge 7 --repo ${REPOSITORY} --disable-auto`]);
      assertEquals(dequeues(outcome.calls).length, 1);
    });
  }

  for (
    const body of [
      "This component depends on zod for parsing.",
      "The adapter waits for the worker before it replies.",
      "Holds: drafts stay out of the queue.",
      "The queue holds the job until it finishes.",
      "This behavior emerges first in staging.",
      "The sanitizer must withhold it until validation.",
      "This merges after the cache warms; see pull request 12.",
      "Increase the timeout threshold for batch imports.",
      "The upstream fix was merged with #123.",
      "See [the design](https://github.com/veryfront/veryfront-api/pull/7) for context.",
      "Raises the PR 123 timeout limit.",
      "The reducer merges the lists after sorting them; fixes #123.",
      "Fixes #123 and lands the retry after the timeout change.",
    ]
  ) {
    it(`arms a pull request whose description only says: ${body}`, async () => {
      const outcome = await runScript({ pr: { body } });
      assertEquals(outcome.code, 0);
      assertEquals(merges(outcome.calls), [`pr merge 7 --repo ${REPOSITORY} --auto`]);
    });
  }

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
