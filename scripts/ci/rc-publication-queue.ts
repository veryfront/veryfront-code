/**
 * Keeps the npm RC queue short: a waiting publication gives way to a newer
 * waiting one, and the newest RC is published again when that one failed.
 * Only main pushes take part. See scripts/ci/npm-hold.md.
 */
export interface QueueRun {
  id: number;
  run_number: number;
  run_attempt: number;
  event: string;
  head_branch: string;
  head_sha: string;
  status: string;
}
export interface QueueJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  steps?: { name: string; conclusion: string | null }[];
}
export interface QueueClient {
  /** Main push runs of cicd.yml, newest first. */
  runs(): Promise<QueueRun[]>;
  /** Jobs of the run's latest attempt. */
  jobs(run: number): Promise<QueueJob[]>;
  /** Jobs of every attempt of the run. */
  allJobs(run: number): Promise<QueueJob[]>;
  /** Whether commit `newer` contains commit `older`. */
  contains(newer: string, older: string): Promise<boolean>;
  rerunJob(job: number): Promise<void>;
}

export const PUBLICATION = "npm RC publication";
/** The step that marks a run that gave way; its result is read from the API. */
export const SUPERSEDED_STEP = "Record superseded RC publication";
/** The step that publishes; a deferred RC skips it. */
export const PUBLISH_STEP = "Publish tested RC npm artifact";
const ADMISSION = "prerelease";
const DEFERRED_RETRY_MS = 60 * 60_000;
// The registry gate recovery scans every 10 minutes and may still have to rerun
// a job it cancelled; a new attempt would end that recovery.
const GATE_RECOVERY_MS = 60 * 60_000;
// GitHub refuses to rerun a run more than 50 times.
const MAX_ATTEMPTS = 45;
// Enough for every job of MAX_ATTEMPTS attempts.
const MAX_JOB_PAGES = 60;

function mainPushes(runs: QueueRun[]): QueueRun[] {
  return runs
    .filter((run) => run.event === "push" && run.head_branch === "main")
    .sort((left, right) => right.run_number - left.run_number);
}

function stepSucceeded(job: QueueJob, name: string): boolean {
  return job.steps?.some((step) =>
    step.name === name && step.conclusion === "success"
  ) === true;
}

/**
 * What a finished publication job did. A job that succeeded without its
 * publish step kept its RC off npm because an earlier one is unsettled.
 */
function outcome(
  job: QueueJob,
): "published" | "superseded" | "deferred" | "failed" {
  if (job.conclusion !== "success") return "failed";
  if (stepSucceeded(job, SUPERSEDED_STEP)) return "superseded";
  return stepSucceeded(job, PUBLISH_STEP) ? "published" : "deferred";
}

/** Admitted (its own checks passed) and still waiting for the npm lock. */
function isWaiting(jobs: QueueJob[]): boolean {
  const publication = jobs.find((job) => job.name === PUBLICATION);
  return publication !== undefined &&
    !["completed", "in_progress"].includes(publication.status) &&
    !publication.steps?.length &&
    jobs.some((job) => job.name === ADMISSION && job.conclusion === "success");
}

/**
 * The newer run this one gives way to, or undefined to publish. The caller
 * holds the npm lock, so nothing it finds waiting can have started.
 */
export async function supersededBy(
  client: QueueClient,
  runId: number,
): Promise<QueueRun | undefined> {
  const runs = mainPushes(await client.runs());
  const own = runs.find((run) => run.id === runId);
  // Not a main push (a maintenance release), or too old to be listed.
  if (!own) return undefined;
  for (const newer of runs) {
    if (newer.run_number <= own.run_number) return undefined;
    if (newer.status === "completed" || newer.head_sha === own.head_sha) {
      continue;
    }
    if (!isWaiting(await client.jobs(newer.id))) continue;
    if (await client.contains(newer.head_sha, own.head_sha)) return newer;
  }
  return undefined;
}

/** False for a missing or malformed time. */
function isOlderThan(time: string | null, age: number, now: number): boolean {
  return Date.parse(time ?? "") + age <= now;
}

/** How often this run tried to publish and failed. */
async function failedAttempts(client: QueueClient, run: number) {
  const failures = (await client.allJobs(run)).filter((job) =>
    job.name === PUBLICATION && outcome(job) === "failed" &&
    // These attempts never tried to publish, or were stopped.
    !["skipped", "cancelled"].includes(job.conclusion ?? "")
  );
  // A job the API copies into a later attempt keeps its start time.
  return new Set(failures.map((job) => job.started_at)).size;
}

/** Why this run cannot be rerun, now or at all; undefined when it can. */
function rerunRefusal(
  run: QueueRun,
  jobs: QueueJob[],
  publication: QueueJob,
  now: number,
): string | undefined {
  if (
    outcome(publication) === "deferred" &&
    !isOlderThan(publication.completed_at, DEFERRED_RETRY_MS, now)
  ) return "waits for an earlier RC on npm, no action yet";
  if (
    jobs.some((job) =>
      job.conclusion === "cancelled" &&
      !isOlderThan(job.completed_at, GATE_RECOVERY_MS, now)
    )
  ) return "may still be recovered, no action yet";
  if (run.run_attempt >= MAX_ATTEMPTS) {
    return `reached ${run.run_attempt} attempts; the next RC publishes instead`;
  }
  // GitHub reruns a job only in a finished run.
  if (run.status !== "completed") return "has not finished, no action yet";
  return undefined;
}

type Verdict =
  | { rerun: QueueJob }
  | { stop: string }
  | "older"
  | "failed twice";

/** What the newest run not yet ruled out means for the runs below it. */
async function judge(
  client: QueueClient,
  run: QueueRun,
  failedTwice: boolean,
  now: number,
): Promise<Verdict> {
  const jobs = await client.jobs(run.id);
  const publication = jobs.find((job) => job.name === PUBLICATION);
  if (run.status !== "completed" && publication?.status !== "completed") {
    return { stop: "can still publish, no action" };
  }
  // Its checks failed, it is a stable release, or a person cancelled it.
  if (
    !publication ||
    ["skipped", "cancelled"].includes(publication.conclusion ?? "")
  ) return "older";
  const result = outcome(publication);
  if (result === "published") {
    return { stop: "published the newest RC, no action" };
  }
  if (result === "failed") {
    // npm refuses more than one commit: rerunning older failures cannot help.
    if (failedTwice) {
      return { stop: "failed before a newer RC did, no action" };
    }
    if (await failedAttempts(client, run.id) > 1) return "failed twice";
  }
  const refusal = rerunRefusal(run, jobs, publication, now);
  return refusal ? { stop: refusal } : { rerun: publication };
}

/**
 * After giving way, a run no longer publishes by itself. When the run it gave
 * way to did not publish, publishes the newest passed commit again: a failed
 * publication once, a deferred one every hour until npm settles the earlier
 * RC, and after a second failure or a cancellation the newest run that gave way.
 */
export async function recoverNewest(
  client: QueueClient,
  options: { dryRun: boolean; now?: number },
): Promise<string> {
  const now = options.now ?? Date.now();
  let failedTwice = false;
  for (const run of mainPushes(await client.runs())) {
    const verdict = await judge(client, run, failedTwice, now);
    if (verdict === "older") continue;
    if (verdict === "failed twice") {
      failedTwice = true;
      continue;
    }
    if ("stop" in verdict) return `run ${run.id} ${verdict.stop}`;
    if (!options.dryRun) await client.rerunJob(verdict.rerun.id);
    return `run ${run.id} (${run.head_sha}): ${
      options.dryRun ? "would publish" : "publishing"
    } again (${outcome(verdict.rerun)}), no newer RC reached npm`;
  }
  return "no RC publication found, no action";
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export function createQueueClient(
  repository: string,
  token: string,
  fetchImpl: FetchLike = fetch,
): QueueClient {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error("Invalid repository");
  }
  async function request<T>(path: string, method = "GET"): Promise<T> {
    const response = await fetchImpl(
      `https://api.github.com/repos/${repository}${path}`,
      {
        method,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "x-github-api-version": "2022-11-28",
        },
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!response.ok) {
      throw new Error(`GitHub API ${method} ${path}: ${response.status}`);
    }
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }
  async function jobs(run: number, filter: "latest" | "all") {
    const found: QueueJob[] = [];
    for (let page = 1; page <= MAX_JOB_PAGES; page++) {
      const data = await request<{ total_count: number; jobs: QueueJob[] }>(
        `/actions/runs/${run}/jobs?filter=${filter}&per_page=100&page=${page}`,
      );
      found.push(...data.jobs);
      if (found.length >= data.total_count) return found;
      if (data.jobs.length === 0) break;
    }
    throw new Error(`Run ${run}: incomplete job list`);
  }
  return {
    runs: async () =>
      (await request<{ workflow_runs: QueueRun[] }>(
        "/actions/workflows/cicd.yml/runs?branch=main&event=push&per_page=100",
      )).workflow_runs,
    jobs: (run) => jobs(run, "latest"),
    allJobs: (run) => jobs(run, "all"),
    contains: async (newer, older) =>
      (await request<{ status: string }>(
        `/compare/${older}...${newer}?per_page=1`,
      )).status === "ahead",
    rerunJob: (job) => request(`/actions/jobs/${job}/rerun`, "POST"),
  };
}

if (import.meta.main) {
  const [command, ...flags] = Deno.args;
  const repository = Deno.env.get("GITHUB_REPOSITORY");
  const token = Deno.env.get("GH_TOKEN");
  if (!repository || !token) {
    throw new Error("GITHUB_REPOSITORY and GH_TOKEN are required");
  }
  const client = createQueueClient(repository, token);
  const append = async (variable: string, line: string) => {
    const path = Deno.env.get(variable);
    if (path) await Deno.writeTextFile(path, `${line}\n`, { append: true });
  };
  if (command === "superseded") {
    let newer: QueueRun | undefined;
    try {
      newer = await supersededBy(client, Number(Deno.env.get("GITHUB_RUN_ID")));
    } catch (error) {
      // Giving way needs proof; without it this run publishes as before.
      console.log(
        `::warning::Could not check for a newer waiting RC, publishing this one: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (newer) await append("GITHUB_OUTPUT", `by=${newer.head_sha}`);
    else console.log("No newer RC is waiting; publishing this one.");
  } else if (command === "recover") {
    const message = await recoverNewest(client, {
      dryRun: flags.includes("--dry-run"),
    });
    console.log(message);
    await append("GITHUB_STEP_SUMMARY", `npm RC publication: ${message}`);
  } else {
    throw new Error("Usage: rc-publication-queue.ts superseded | recover");
  }
}
