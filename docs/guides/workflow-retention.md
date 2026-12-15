---
title: "Remove old workflow runs"
description: "Configure a retention process for terminal workflow runs and verify deletion boundaries."
order: 380
---

Remove old execution records from a persistent workflow backend after the retention period you choose.

## Before you start

Use an existing persistent backend shared with your workflow workers. Workers can keep running while retention runs.

## Remove old terminal workflow runs

Use `reapTerminalRuns` from a periodic maintenance process to delete old
completed, failed, and cancelled workflow runs. Waiting and active runs are
never eligible. The cutoff is exclusive, and each call deletes at most `limit`
runs. The sweep does not modify workflow definitions, schedules, tasks,
webhooks, or prompts.

Run the sweep on a schedule. It can run beside live workers, and several
processes can run it against the same store at once.

```ts
import { reapTerminalRuns, RedisBackend } from "veryfront/workflow";

const redisUrl = Deno.env.get("REDIS_URL");
if (!redisUrl) throw new Error("Set REDIS_URL before running workflow retention");

const backend = new RedisBackend({ url: redisUrl });
const retentionAgeMs = 30 * 24 * 60 * 60 * 1000;
const sweepIntervalMs = 24 * 60 * 60 * 1000;

async function runSweep(): Promise<void> {
  const completedBefore = new Date(Date.now() - retentionAgeMs);
  while (true) {
    const result = await reapTerminalRuns(backend, {
      completedBefore,
      limit: 100,
    });
    if (!result.supported) {
      throw new Error("The configured workflow backend does not support terminal-run retention");
    }
    if (!result.hasMore) break;
  }
}

async function runScheduler(): Promise<never> {
  while (true) {
    await runSweep();
    await new Promise<void>((resolve) => setTimeout(resolve, sweepIntervalMs));
  }
}

try {
  await runScheduler();
} finally {
  await backend.destroy();
}
```

The backend verifies the run identity, terminal status, completion time, and
mutation revision in the same operation that deletes its state. A failed run
that starts retrying, or receives another state patch after the sweep reads it,
is retained. A failed run with accepted retry work still queued or pending is
not selected. In that case, or when Redis must resume bounded queue cleanup,
`hasMore` is `false` so the loop does not immediately reselect the refreshed
run. The next scheduled maintenance invocation can retry it. After deletion,
reads return the existing not-found result; this retention API does not create
tombstones.

Redis stores a completion-time index and reads at most `limit + 1` candidate
records per sweep without hydrating run input, output, or context. Completion
times use numeric Redis scores, so ordering stays chronological for every valid
JavaScript `Date`. One deletion script cleans at most 100 indexed stream
messages for a run, then defers final deletion if more remain. During repair,
each call reads one page of about 100 run ids from the store's own run set with
`SSCAN`, so repair cost follows the store's run count rather than the size of
the database, and reads at most 100 queue entries. Redis completes both repair cycles before
returning candidates. The queue cycle uses a fixed stream high-water mark, so
current queue traffic does not keep the one-time repair open forever.

Redis records repair progress in the store, so the repair runs once per store,
not once per process, and resumes where it stopped after a restart. An `SSCAN`
cursor is only valid on the Redis server process that issued it, so the run
cycle starts again from the beginning after a failover or Redis restart. A process reads the progress again after it takes the repair lock. During
repair, `hasMore` can be `true` even when one sweep examines no eligible runs.
A per-store lock lets one process advance the repair at a time. A sweep that
finds the lock held returns no candidates with `hasMore` set to `false`, and
the next scheduled sweep continues.

After the repair, every sweep also checks one page of pending Redis deliveries,
so a delivery that was still fresh during the repair is freed once its consumer
stops for good. This check uses only commands available since Redis 5. The repair and these checks requeue a pending Redis delivery
owned by another consumer only when all of these hold:

- Redis reports the delivery idle for at least 2 minutes, twice the default
  stalled-run threshold.
- No process holds the run's lock or stalled-run claim.
- The run is not `running` or `waiting`.

The workflow executor holds the run lock only while it executes the run, and
only when locking is enabled. It releases the lock while a run waits, so the
run status, not the lock, protects a waiting run. A consumer that holds a
delivery for more than 2 minutes, without the run lock, for a run that is
`pending` or finished can have it requeued. A pending delivery that does not
meet all three conditions stays pending and keeps its run out of retention
until the worker acknowledges it.

## Verify the sweep

Check that an old terminal run is no longer readable while recent, waiting, and active runs remain available. Inspect the sweep result for backend support and whether more batches remain.

## Related

- [Define and execute workflows](./workflows.md): Application behavior and execution.
