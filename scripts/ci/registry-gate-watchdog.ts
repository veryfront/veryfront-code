/** Recover only an RC release job that never started. All release gates stay intact. */
export interface Run {
  id: number;
  run_number: number;
  run_attempt: number;
  event: string;
  head_branch: string;
  path: string;
  head_sha: string;
  status: string;
  created_at: string;
}
export interface Job {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  started_at: string | null;
  steps: { name: string; conclusion: string | null }[];
}
export interface Inspection {
  run: Run;
  jobs: Job[];
}
/** A production deployment for the run's commit with its statuses. */
export interface Deployment {
  id: number;
  created_at: string;
  /** Actions statuses link the job that owns the deployment. */
  statuses: { state: string; log_url?: string; target_url?: string }[];
}
export interface RecoveryIntent {
  runId: number;
  attempt: number;
  sha: string;
  /** Id of the recovered job; the name is kept for persisted intents. */
  gateId: number;
}
export interface WatchdogClient {
  recoveryIntent(run: Run): Promise<RecoveryIntent | undefined>;
  remember(candidate: Inspection): Promise<void>;
  inspect(id: number): Promise<Inspection>;
  others(run: Run): Promise<Inspection[]>;
  deployments(run: Run): Promise<Deployment[]>;
  cancel(id: number): Promise<void>;
  completed(id: number): Promise<Job[]>;
  rerunFailed(id: number): Promise<void>;
  comment(run: Run, message: string): Promise<void>;
}
const GATE = "quality gate (registry)";
const PUBLISH = "publish-public-release";
// Jobs that can only be created after the target job finished. A name ending
// in "(" matches every matrix entry of that job.
const GATE_DOWNSTREAM = [
  "Publish current release record",
  "Publish platform component",
  "Dispatch framework pin (",
];
const TARGETS = new Map<string, readonly string[]>([
  [GATE, GATE_DOWNSTREAM],
  [PUBLISH, [GATE, "update-homebrew", ...GATE_DOWNSTREAM]],
]);
const SAFE_RESULTS = new Set(["success", "skipped", "neutral"]);
const DISPATCH_STEPS = new Set([
  "Trigger server deploy",
  "Trigger job-runner deploy",
  "Trigger sandbox deploy",
]);
// A deployment created this long before its job still belongs to it.
const DEPLOYMENT_SKEW_MS = 5_000;
const JOB_URL = /\/actions\/runs\/(\d+)\/job\/(\d+)(?:[/?#]|$)/;

/** The single allowlisted job that is queued without any execution step. */
export function selectTarget(jobs: Job[]): Job | undefined {
  const queued = jobs.filter((job) =>
    TARGETS.has(job.name) && job.status === "queued" && job.steps.length === 0
  );
  return queued.length === 1 ? queued[0] : undefined;
}

function isDownstream(target: string, job: Job): boolean {
  return (TARGETS.get(target) ?? []).some((name) =>
    name.endsWith("(") ? job.name.startsWith(name) : job.name === name
  );
}

/** A downstream job that never ran a step, before or after cancellation. */
function unstartedDownstream(target: string, job: Job, cancelled: boolean) {
  if (!isDownstream(target, job) || job.steps.length !== 0) return false;
  return cancelled
    ? job.status === "completed" &&
      ["cancelled", "skipped"].includes(job.conclusion ?? "")
    : job.status !== "completed";
}

// The target's production deployment is created with the job. A healthy job
// moves it from `waiting` to `queued` and `in_progress` within seconds; a
// stalled one leaves it with only `waiting`. Approval waits are excluded by
// the job's own `waiting` status. Any other state, and missing or unparseable
// evidence, never authorizes recovery.
//
// The SHA query also returns deployments of other runs and other workflows for
// the same commit. A status links its deployment to one job
// (`/actions/runs/<run>/job/<job>`), so deployments linked to any other job are
// ignored. A deployment created since the target with no linked status cannot
// be attributed to any job, so it means no action.
function deploymentUnstarted(run: Run, target: Job, deployments: Deployment[]) {
  const since = Date.parse(target.created_at) - DEPLOYMENT_SKEW_MS;
  if (!Number.isFinite(since)) return false;
  const own = `${run.id}/${target.id}`;
  let evidence = 0;
  for (const deployment of deployments) {
    const created = Date.parse(deployment.created_at);
    if (!Number.isFinite(created)) return false;
    const jobs = new Set(
      deployment.statuses.flatMap((status) =>
        [status.log_url, status.target_url].flatMap((url) => {
          const match = url && JOB_URL.exec(url);
          return match ? [`${match[1]}/${match[2]}`] : [];
        })
      ),
    );
    if (jobs.size === 0) {
      if (created < since) continue;
      return false;
    } else if (!jobs.has(own)) {
      continue;
    } else if (jobs.size > 1) {
      return false;
    }
    if (!deployment.statuses.every((status) => status.state === "waiting")) {
      return false;
    }
    evidence++;
  }
  return evidence > 0;
}

export function decideRecovery(
  candidate: Inspection,
  others: Inspection[],
  now: number,
  deployments?: Deployment[],
) {
  return decide(candidate, others, now, deployments ?? []);
}

// `deployments` is null only when resuming a persisted intent: the check ran
// before cancellation, and cancellation itself adds a deployment status.
function decide(
  candidate: Inspection,
  others: Inspection[],
  now: number,
  deployments: Deployment[] | null,
) {
  const { run, jobs } = candidate;
  const target = selectTarget(jobs);
  const no = (message: string) => ({ recover: false, message, minutes: 0 });
  if (
    run.event !== "push" || run.head_branch !== "main" ||
    run.path.split("@")[0] !== ".github/workflows/cicd.yml" ||
    run.status === "completed" || !target
  ) return no("healthy, no action");
  const minutes = (now - Date.parse(target.created_at)) / 60_000;
  if (!Number.isFinite(minutes) || minutes <= 15) {
    return no("healthy, no action");
  }
  // A successful prerelease identifies the RC path, excluding stable release work.
  if (
    !jobs.some((job) =>
      job.name === "prerelease" && job.conclusion === "success"
    )
  ) {
    return no("not an RC release, no action");
  }
  if (
    jobs.some((job) =>
      job.id !== target.id &&
      (job.status !== "completed" || !SAFE_RESULTS.has(job.conclusion ?? "")) &&
      !unstartedDownstream(target.name, job, false)
    )
  ) {
    return no("other unfinished or failed jobs, no action");
  }
  const publish = target.name === PUBLISH && otherPublish(run, others);
  if (publish) return no(`${publish}, no action`);
  for (const other of others) {
    if (other.run.id === run.id) continue;
    const otherGate = other.jobs.find((job) => job.name === GATE);
    if (!otherGate) continue;
    // Include other branches: they use the same dispatch lock.
    if (otherGate.status !== "completed") {
      return no("another gate holds or queues the lock, no action");
    }
    if (hasNewerDispatch(run, [other])) {
      return no("newer main gate dispatched, no action");
    }
  }
  if (
    target.name === PUBLISH && deployments !== null &&
    !deploymentUnstarted(run, target, deployments)
  ) {
    return no("production deployment started or is missing, no action");
  }
  return { recover: true, message: "stuck, no holder, would recover", minutes };
}

function hasNewerDispatch(run: Run, others: Inspection[]): boolean {
  return others.some((other) =>
    other.run.id !== run.id && other.run.head_branch === "main" &&
    other.run.run_number > run.run_number &&
    other.jobs.some((job) =>
      job.name === GATE &&
      job.steps.some((step) =>
        DISPATCH_STEPS.has(step.name) && step.conclusion === "success"
      )
    )
  );
}

const NEWER_PUBLISHED = "newer main release published";
const PUBLISH_ACTIVE = "another release in progress";

// A newer main run already published its RC: rerunning this older publish job
// would create its GitHub release out of order. Any other run's publish job
// that is not finished (queued, waiting or running, older or newer) would run
// concurrently with the rerun. A finished older publish, or a failed or
// cancelled newer one, does not block recovery.
function otherPublish(run: Run, others: Inspection[]) {
  let result: typeof NEWER_PUBLISHED | typeof PUBLISH_ACTIVE | undefined;
  for (const other of others) {
    if (other.run.id === run.id) continue;
    for (const job of other.jobs) {
      if (job.name !== PUBLISH) continue;
      if (job.status !== "completed") result = PUBLISH_ACTIVE;
      else if (
        job.conclusion === "success" && other.run.head_branch === "main" &&
        other.run.run_number > run.run_number
      ) return NEWER_PUBLISHED;
    }
  }
  return result;
}

async function finishRecovery(
  client: WatchdogClient,
  candidate: Inspection,
  target: string,
  minutes: number,
) {
  const { run } = candidate;
  const others = await client.others(run);
  const publish = target === PUBLISH && otherPublish(run, others);
  if (publish === PUBLISH_ACTIVE) {
    // Keep the pending intent: a later scan re-checks once that job finished.
    return `Run ${run.id}: cancelled; ${publish}, recovery stays pending`;
  }
  const newer = hasNewerDispatch(run, others)
    ? "newer main gate dispatched"
    : publish || undefined;
  if (newer) {
    const message = `Run ${run.id}: cancelled; ${newer}, no action`;
    await client.comment(run, message);
    return message;
  }
  await client.rerunFailed(run.id);
  const message =
    `Recovered ${target} in run ${run.id}, queued without starting for ${
      Math.floor(minutes)
    } min. Cancelled the run and reran only its cancelled jobs; no failed check was retried.`;
  await client.comment(run, message);
  return message;
}

type RecoveryState =
  | { kind: "message"; message: string }
  | { kind: "cancelled"; target: string; minutes: number };

function inspectRecoveryIntent(
  candidate: Inspection,
  intent: RecoveryIntent | undefined,
  id: number,
  now: () => number,
): RecoveryState | undefined {
  if (!intent) return undefined;
  if (intent.sha !== candidate.run.head_sha || intent.runId !== id) {
    return undefined;
  }
  if (candidate.run.run_attempt > intent.attempt) {
    const message =
      `Run ${id}: recovery already accepted as attempt ${candidate.run.run_attempt}, no action`;
    return { kind: "message", message };
  }
  const cancelledTarget = candidate.jobs.find((job) =>
    job.id === intent.gateId
  );
  if (
    candidate.run.status === "completed" &&
    candidate.run.run_attempt === intent.attempt &&
    cancelledTarget?.conclusion === "cancelled"
  ) {
    // A durable intent authorizes only the same zero-step cancellation. All
    // other original checks must still be successful, never failed/cancelled;
    // only downstream jobs that never ran a step may be cancelled with it.
    const projected = {
      run: { ...candidate.run, status: "in_progress" },
      jobs: candidate.jobs.map((job) =>
        job.id === intent.gateId
          ? { ...job, status: "queued", conclusion: null }
          : unstartedDownstream(cancelledTarget.name, job, true)
          ? { ...job, status: "pending", conclusion: null }
          : job
      ),
    };
    const resumed = decide(projected, [], now(), null);
    if (resumed.recover && selectTarget(projected.jobs)?.id === intent.gateId) {
      return {
        kind: "cancelled",
        target: cancelledTarget.name,
        minutes: resumed.minutes,
      };
    }
  }
  if (
    candidate.run.status === "completed" &&
    candidate.run.run_attempt === intent.attempt
  ) {
    const message = `Run ${id}: original attempt finished with ${
      cancelledTarget?.conclusion ?? "missing gate"
    }, no action`;
    return { kind: "message", message };
  }
  return undefined;
}

// Deployment evidence is read only for a target that needs it.
function deploymentsFor(client: WatchdogClient, candidate: Inspection) {
  return selectTarget(candidate.jobs)?.name === PUBLISH
    ? client.deployments(candidate.run)
    : Promise.resolve(undefined);
}

export async function recoverGate(
  client: WatchdogClient,
  id: number,
  options: { dryRun: boolean; now?: () => number },
) {
  const now = options.now ?? Date.now;
  let candidate = await client.inspect(id);
  const intent = await client.recoveryIntent(candidate.run);
  const prior = inspectRecoveryIntent(candidate, intent, id, now);
  if (prior?.kind === "message") {
    if (!options.dryRun) await client.comment(candidate.run, prior.message);
    return prior.message;
  }
  if (prior?.kind === "cancelled") {
    if (options.dryRun) {
      return "verified cancelled job with pending recovery, would rerun";
    }
    return await finishRecovery(client, candidate, prior.target, prior.minutes);
  }
  // Cheap pre-filter without other runs or deployments.
  let decision = decide(candidate, [], now(), null);
  if (!decision.recover) return decision.message;
  decision = decideRecovery(
    candidate,
    await client.others(candidate.run),
    now(),
    await deploymentsFor(client, candidate),
  );
  if (!decision.recover || options.dryRun) return decision.message;
  const remembered = candidate;
  const target = selectTarget(remembered.jobs)!;
  // Persist intent first, then re-read holders, deployments and the target
  // last, so a job that starts or a holder that appears during the write is
  // never cancelled.
  await client.remember(remembered);
  const holders = await client.others(remembered.run);
  const deployments = target.name === PUBLISH
    ? await client.deployments(remembered.run)
    : undefined;
  candidate = await client.inspect(id);
  decision = decideRecovery(candidate, holders, now(), deployments);
  const sameTarget = selectTarget(candidate.jobs);
  if (
    !decision.recover ||
    candidate.run.run_attempt !== remembered.run.run_attempt ||
    candidate.run.head_sha !== remembered.run.head_sha ||
    sameTarget?.id !== target.id
  ) {
    const message = `Run ${id}: ${
      decision.recover
        ? `${target.name} changed before cancellation`
        : decision.message
    }; recovery intent closed without cancelling`;
    await client.comment(candidate.run, message);
    return message;
  }
  await client.cancel(id);
  const cancelled = await client.completed(id);
  const cancelledTarget = cancelled.find((job) => job.id === target.id);
  const original = new Set(candidate.jobs.map((job) => job.id));
  // GitHub fills started_at on cancellation even for a job with no steps.
  // Compare steps instead, and permit only the target job and downstream jobs
  // that never ran a step to be cancelled.
  if (
    cancelledTarget?.conclusion !== "cancelled" ||
    cancelledTarget.steps.length !== 0 ||
    candidate.jobs.some((job) => !cancelled.some((c) => c.id === job.id)) ||
    cancelled.some((job) =>
      job.id !== target.id && !unstartedDownstream(target.name, job, true) &&
      (!original.has(job.id) || !SAFE_RESULTS.has(job.conclusion ?? ""))
    )
  ) {
    throw new Error(
      `Run ${id}: cancellation changed other work; refusing rerun`,
    );
  }
  // A durable intent survives a failed post-cancel read or rerun response.
  // A later scan verifies the attempt before trying the unstarted work again.
  return await finishRecovery(client, candidate, target.name, decision.minutes);
}

export async function scanGates(
  client: WatchdogClient,
  ids: number[],
  options: { dryRun: boolean; now?: () => number },
) {
  const lines: string[] = [];
  let failed = false;
  for (const id of ids) {
    try {
      lines.push(`Run ${id}: ${await recoverGate(client, id, options)}`);
    } catch (error) {
      failed = true;
      lines.push(
        `Run ${id}: ERROR: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  if (!lines.length) lines.push("healthy, no action");
  return { lines, failed };
}

type FetchLike = (url: URL, init: RequestInit) => Promise<Response>;
export function createWatchdogClient(
  repository: string,
  token: string,
  fetchImpl: FetchLike = fetch,
) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error("Invalid repository");
  }
  const base = `https://api.github.com/repos/${repository}`;
  const pendingHeading = "Registry gate watchdog pending recovery";
  interface Comment {
    id: number;
    body: string;
    user: { login: string };
  }
  const marker = (id: number) => `<!-- registry-gate-watchdog:${id} -->`;
  const trusted = (comment: Comment) =>
    comment.user.login === "github-actions[bot]";
  async function request<T>(
    path: string,
    method = "GET",
    body?: unknown,
  ): Promise<T> {
    const response = await fetchImpl(
      new URL(
        path.startsWith("/search/")
          ? "https://api.github.com" + path
          : base + path,
      ),
      {
        method,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "x-github-api-version": "2022-11-28",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );
    if (!response.ok) {
      throw new Error(`GitHub API ${method} ${path}: ${response.status}`);
    }
    const text = await response.text();
    return text ? JSON.parse(text) as T : undefined as T;
  }
  async function list<T>(path: string, key?: string): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; page <= 10; page++) {
      const data = await request<T[] | Record<string, T[]>>(
        `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
      );
      if (
        path.startsWith("/search/") &&
        (data as unknown as Record<string, unknown>).incomplete_results === true
      ) {
        throw new Error("GitHub search is incomplete; refusing recovery scan");
      }
      const batch = key ? (data as Record<string, T[]>)[key]! : data as T[];
      items.push(...batch);
      if (batch.length < 100) return items;
    }
    throw new Error(
      "GitHub listing reached 1000 items; refusing an incomplete decision",
    );
  }
  const listRuns = (query: string) =>
    list<Run>(`/actions/workflows/cicd.yml/runs?${query}`, "workflow_runs");
  async function activeRuns() {
    const runs = await Promise.all(
      ["queued", "in_progress", "waiting", "pending", "requested"].map((
        status,
      ) => listRuns(`status=${status}`)),
    );
    return [...new Map(runs.flat().map((run) => [run.id, run])).values()];
  }
  async function inspect(id: number): Promise<Inspection> {
    const run = await request<Run>(`/actions/runs/${id}`);
    // The attempt endpoint avoids a previous attempt's failed/cancelled jobs.
    const jobs = await list<Job>(
      `/actions/runs/${id}/attempts/${run.run_attempt}/jobs`,
      "jobs",
    );
    return { run, jobs };
  }
  async function mergedPull(run: Run) {
    const pulls = await list<{ number: number; merged_at: string | null }>(
      `/commits/${run.head_sha}/pulls`,
    );
    return pulls.find((pull) => pull.merged_at)?.number;
  }
  async function recoveryComment(run: Run) {
    const pull = await mergedPull(run);
    if (!pull) return { pull, comment: undefined };
    const comments = await list<Comment>(`/issues/${pull}/comments`);
    return {
      pull,
      comment: comments.find((comment) =>
        trusted(comment) && comment.body.startsWith(marker(run.id))
      ),
    };
  }
  function parseIntent(comment: Comment): RecoveryIntent | undefined {
    if (!trusted(comment) || !comment.body.includes(pendingHeading)) {
      return undefined;
    }
    const match = /<!-- intent:(.+) -->/.exec(comment.body);
    if (!match) return undefined;
    const intent = JSON.parse(match[1]!) as RecoveryIntent;
    if (
      ![intent.runId, intent.attempt, intent.gateId].every((n) =>
        Number.isSafeInteger(n) && n > 0
      ) || !/^[a-f0-9]{40}$/.test(intent.sha) ||
      !comment.body.startsWith(marker(intent.runId))
    ) throw new Error("Invalid persisted recovery intent");
    return intent;
  }
  async function writeComment(run: Run, body: string) {
    const { pull, comment } = await recoveryComment(run);
    if (!pull) {
      throw new Error(
        `Run ${run.id}: no merged PR for durable recovery intent`,
      );
    }
    await request(
      comment ? `/issues/comments/${comment.id}` : `/issues/${pull}/comments`,
      comment ? "PATCH" : "POST",
      { body: marker(run.id) + "\n" + body },
    );
  }
  async function pendingRuns() {
    const query = encodeURIComponent(
      `repo:${repository} is:pr is:merged in:comments "${pendingHeading}"`,
    );
    const pulls = await list<{ number: number }>(
      `/search/issues?q=${query}`,
      "items",
    );
    const ids: number[] = [];
    for (const pull of pulls) {
      const comments = await list<Comment>(`/issues/${pull.number}/comments`);
      for (const comment of comments) {
        const intent = parseIntent(comment);
        if (intent) ids.push(intent.runId);
      }
    }
    return ids;
  }
  const client: WatchdogClient = {
    recoveryIntent: async (run) => {
      const { comment } = await recoveryComment(run);
      return comment ? parseIntent(comment) : undefined;
    },
    remember: async (candidate) => {
      const target = selectTarget(candidate.jobs);
      if (!target) {
        throw new Error(`Run ${candidate.run.id}: no recovery target`);
      }
      const intent: RecoveryIntent = {
        runId: candidate.run.id,
        attempt: candidate.run.run_attempt,
        sha: candidate.run.head_sha,
        gateId: target.id,
      };
      await writeComment(
        candidate.run,
        `${pendingHeading}\n<!-- intent:${
          JSON.stringify(intent)
        } -->\nRun ${intent.runId}: cancellation and recovery not yet confirmed.`,
      );
    },
    inspect,
    deployments: async (run) => {
      const deployments = await list<{ id: number; created_at: string }>(
        `/deployments?sha=${encodeURIComponent(run.head_sha)}` +
          "&environment=production",
      );
      const result: Deployment[] = [];
      for (const deployment of deployments) {
        const statuses = await list<Deployment["statuses"][number]>(
          `/deployments/${deployment.id}/statuses`,
        );
        result.push({
          id: deployment.id,
          created_at: deployment.created_at,
          statuses: statuses.map(({ state, log_url, target_url }) => ({
            state,
            ...(typeof log_url === "string" ? { log_url } : {}),
            ...(typeof target_url === "string" ? { target_url } : {}),
          })),
        });
      }
      return result;
    },
    others: async (run) => {
      const runs = [
        ...await activeRuns(),
        ...await listRuns(
          `branch=main&created=${encodeURIComponent(">=" + run.created_at)}`,
        ),
      ];
      const ids = [...new Set(runs.map((other) => other.id))].filter((id) =>
        id !== run.id
      );
      const inspections: Inspection[] = [];
      for (const id of ids) inspections.push(await inspect(id));
      return inspections;
    },
    cancel: (id) => request(`/actions/runs/${id}/cancel`, "POST"),
    completed: async (id) => {
      for (let attempt = 0; attempt < 12; attempt++) {
        const inspected = await inspect(id);
        if (inspected.run.status === "completed") return inspected.jobs;
        await new Promise((resolve) => setTimeout(resolve, 5_000));
      }
      throw new Error(`Run ${id}: cancellation did not finish; refusing rerun`);
    },
    rerunFailed: (id) =>
      request(`/actions/runs/${id}/rerun-failed-jobs`, "POST"),
    comment: (run, message) =>
      writeComment(
        run,
        `${message}\n\nhttps://github.com/${repository}/actions/runs/${run.id}`,
      ),
  };
  async function candidates() {
    const active = (await activeRuns()).filter((run) =>
      run.event === "push" && run.head_branch === "main"
    ).map((run) => run.id);
    return [...new Set([...await pendingRuns(), ...active])];
  }
  return { client, activeRuns, candidates };
}

if (import.meta.main) {
  const dryRun = Deno.args.includes("--dry-run");
  const runId = Deno.args.find((arg) => arg.startsWith("--run-id="))?.split(
    "=",
  )[1];
  const snapshot = Deno.args.find((arg) => arg.startsWith("--snapshot="))
    ?.slice("--snapshot=".length);
  let lines: string[];
  let failed = false;
  if (snapshot) {
    if (!dryRun) throw new Error("Historical snapshots require --dry-run");
    const data = JSON.parse(await Deno.readTextFile(snapshot)) as {
      candidate: Inspection;
      others: Inspection[];
      deployments?: Deployment[];
      now: string;
    };
    lines = [
      `Historical snapshot, run ${data.candidate.run.id}: ${
        decideRecovery(
          data.candidate,
          data.others,
          Date.parse(data.now),
          data.deployments,
        ).message
      }`,
    ];
  } else {
    const repository = Deno.env.get("GITHUB_REPOSITORY");
    const token = Deno.env.get("GH_TOKEN");
    if (!repository || !token) {
      throw new Error("GITHUB_REPOSITORY and GH_TOKEN are required");
    }
    const { client, candidates } = createWatchdogClient(repository, token);
    if (runId && !/^[1-9]\d*$/.test(runId)) {
      throw new Error("Invalid run id");
    }
    const runs = runId ? [Number(runId)] : await candidates();
    ({ lines, failed } = await scanGates(client, runs, { dryRun }));
  }
  for (const line of lines) console.log(line);
  const summary = Deno.env.get("GITHUB_STEP_SUMMARY");
  if (summary) {
    await Deno.writeTextFile(summary, lines.join("\n") + "\n", {
      append: true,
    });
  }
  if (failed) Deno.exit(1);
}
