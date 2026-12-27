# Registry gate watchdog

The scheduled workflow checks every 10 minutes for an RC release job queued for
more than 15 minutes without starting. It recovers only two named jobs:
`quality gate (registry)` and `publish-public-release`. It cancels and reruns
only that unstarted job when every other job finished without failure, no other
registry gate holds or queues the dispatch lock, and no newer main gate
dispatched. Jobs that need the target job (the registry gate, current release
record, framework pin dispatch, platform component and Homebrew jobs) may still
be waiting, but only if they never ran a step. A job waiting for environment
approval is never recovered. Stable releases stay manual. The existing RC tag,
merged coverage, environment, and dispatch checks run unchanged. API errors
never authorize recovery. A failed inspection is reported while the scan
continues with other runs; any error fails the watchdog after writing its
summary. A queued job must have no execution steps, because GitHub can populate
`started_at` before execution. After verified cancellation, a newly active
holder can queue the rerun. A newer successful dispatch suppresses that obsolete
rerun and is reported on the merged PR.

`publish-public-release` has no concurrency group, so the watchdog also reads
the commit's `production` deployments. It recovers the job only if at least one
deployment was created with it (from 5 seconds before the job) and none of those
deployments has a status other than `waiting`. A healthy job moves its
deployment from `waiting` to `queued` and `in_progress` within seconds; a
stalled job can leave it with only `waiting`. A job waiting for environment
approval has the job status `waiting` and is excluded before this check. Any
other deployment state, a missing deployment or a failed read means no action.

The commit query also returns deployments of other runs and of other workflows
that use the `production` environment for the same commit. Each Actions
deployment status links its job (`/actions/runs/<run>/job/<job>`), so a
deployment linked to another job is ignored and never counts as evidence. A
deployment created since the target with no linked status (no status at all, or
statuses without a job link) cannot be attributed, so the watchdog takes no
action. A stalled job whose deployment never received a status is therefore left
for manual recovery. A deployment with a missing or malformed `created_at`, or
linked to more than one job, also means no action.

A newer main run whose `publish-public-release` succeeded suppresses recovery,
so an older RC is never published after a newer one. Any other run's
`publish-public-release` that has not finished (queued, waiting or running,
older or newer) also blocks recovery, before cancellation and again before the
rerun, so two publish jobs never run concurrently. If it appears only after
cancellation, the recovery intent stays pending and a later scan reruns once
that job finished; if it was a newer successful publish, the intent closes
without a rerun. A finished older publish, or a failed or cancelled newer one,
does not block it.

Before cancellation, the watchdog records the exact run, attempt, commit and
unstarted job in one bot-owned comment on the merged PR. It then re-reads lock
holders, deployments and the target run last, and cancels only if the same
attempt, commit and job are still eligible; otherwise it closes the intent
without cancelling. After cancellation it checks that only the target and its
never-started downstream jobs were cancelled. Later scans discover pending
comments and resume a verified cancellation if a GitHub API operation failed;
the deployment check is not repeated then, because cancellation itself gives the
deployment an `error` status. They never repeat a rerun already accepted as a
newer attempt, even if that attempt failed. The same comment is updated when
recovery finishes. Manually cancelled runs without this intent are never
resumed.

A second step keeps the newest RC on npm (`scripts/ci/rc-publication-queue.ts`),
because `npm RC publication` lets a waiting run give way to a newer one. It
reruns that job, and only that job with its npm validation, when the newest
publication failed (once), was kept off npm by an unsettled earlier RC (hourly),
or failed twice or was cancelled (then for the newest run that gave way). It
does nothing while a newer run can still publish, and waits an hour after
another job of the run was cancelled, because the recovery above may still rerun
it. The same kill switch and `dry_run` apply.

Use **Registry gate watchdog** in Actions with `dry_run: true` and a run id to
inspect a live run. An empty run id scans active main runs. Scheduled runs
enable recovery. Manual recovery runs only from `main`. Set the repository
Actions variable `REGISTRY_WATCHDOG_DISABLED` to `true` to stop scheduled and
manual recovery immediately; remove it or set it to `false` to resume.

Source contracts run on relevant pull requests and main pushes. Scheduled and
manual scans use the checked-in main implementation without repeating those
source checks on every tick. A failed source contract never permits recovery in
the same run.

For a local live dry-run, supply a read-only GitHub token through `GH_TOKEN`:

```sh
GITHUB_REPOSITORY=veryfront/veryfront-code deno run --no-config \
  --allow-net=api.github.com --allow-env=GITHUB_REPOSITORY,GH_TOKEN,GITHUB_STEP_SUMMARY \
  scripts/ci/registry-gate-watchdog.ts --dry-run --run-id=<RUN_ID>
```

A completed historical run reports `healthy, no action`. To reproduce an
incident that GitHub has since cancelled, use a saved JSON snapshot with
`candidate` (`run` and `jobs`), `others` (other run/job inspections),
`deployments` (for `publish-public-release`: `id`, `created_at` and `statuses`),
and `now` (an ISO timestamp). Label reconstructed snapshots with their evidence
source; do not present them as live API data. Snapshots support dry-run only:

```sh
deno run --no-config --allow-read=<SNAPSHOT_FILE> --allow-env=GITHUB_STEP_SUMMARY \
  scripts/ci/registry-gate-watchdog.ts --dry-run --snapshot=<SNAPSHOT_FILE>
```

The 15-minute threshold and 10-minute schedule give a nominal detection window
of 15 to 25 minutes after the gate enters its queue. GitHub schedule delays and
the subsequent gate and deployment execution can extend the time to a server
pin.
