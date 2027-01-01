---
title: "Schedule"
description: "How schedules create runs over time."
order: 26
---

A schedule owns a trigger definition. Platform-managed schedules can create
runs at configured recurring times or at one configured time. Source-defined
`schedule()` configurations are recurring schedules.

The schedule defines when work starts. The target defines what it does.

## Characteristics

- A trigger defines when work starts.
- A target defines what work runs.
- Each trigger creates a run.
- Pausing or deleting the schedule affects future runs, not the task, workflow,
  or agent definition.

## Boundary

Use a schedule when work should start automatically. Put the work in a task or
workflow and let the schedule trigger it.

## Wrong fit

Do not put the work itself in the schedule definition. Use a one-time schedule
through the platform API for delayed one-off work, and a source-defined
cron schedule for recurring work.

For implementation steps, see [Runs](../guides/runs.md).

## Source-defined recurrence

The `schedule` field (or its authoring alias, `cron`) is a five-field POSIX cron
expression:

| Field        |      Accepted range |
| ------------ | ------------------: |
| Minute       |                0-59 |
| Hour         |                0-23 |
| Day of month |                1-31 |
| Month        | 1-12 or `JAN`-`DEC` |
| Day of week  |  0-7 or `SUN`-`SAT` |

Each field accepts `*`, comma-separated values, ranges, and positive steps such
as `*/15` or `1-15/2`. The factory normalizes whitespace and named fields, then
stores the canonical expression in `schedule`.

When `timezone` is present, it must be `UTC` or a supported IANA timezone such
as `Europe/Stockholm`. `timeoutSeconds` bounds local and hosted execution.
`backoffLimit` is a non-negative retry count; set it to `0` to disable retries.

## Select the deployed release

Set `runtimeTargetEnvironmentId` to the UUID of an environment in the project.
Use a static string so Veryfront can read it during deployment. For example,
replace the example UUID with the ID of your Production environment.

```ts
import { schedule } from "veryfront/schedule";

export default schedule({
  id: "daily-report",
  schedule: "0 9 * * *",
  runtimeTargetEnvironmentId: "660e8400-e29b-41d4-a716-446655440001",
  target: { kind: "task", id: "report" },
});
```

Deploy the schedule and its target to that environment before activation.
Hosted runs use its deployed code, variables and secret keys. A deployment
or rollback there changes the release that future runs use. Merging code
alone leaves that release unchanged. Local `veryfront schedule run` still
uses local files.

## Address a scheduled agent

An agent target carries its own conversation addressing. The target says who
runs and how the platform attaches the run to a hosted conversation.
`agentMessage` says what to send. Both are the canonical authoring form.

```ts
import { schedule } from "veryfront/schedule";

export default schedule({
  id: "triage-new-cases",
  schedule: "*/10 * * * *",
  target: { kind: "agent", id: "case-triage", conversationMode: "create_new" },
  agentMessage: { prompt: "Triage every open case created since the last run." },
});
```

| `conversationMode` | What each occurrence does                             |
| ------------------ | ----------------------------------------------------- |
| `create_new`       | Starts a fresh hosted conversation                    |
| `existing`         | Appends to the conversation named by `conversationId` |
| `none`             | Runs standalone with no hosted conversation           |

`none` is the default, and it is the wrong choice for any agent that delegates.
Delegation through `veryfront__invoke_agent` needs a hosted conversation to attach the
child run to, so a scheduled agent that delegates fails on every occurrence
under `none`. Use `create_new` for those agents.

`conversationId` is accepted only with `conversationMode: "existing"`, and
`existing` requires it. Local `veryfront schedule run` executes standalone and
therefore rejects `existing`.

`agentMessage` is supported only for agent targets. Its `prompt` is optional;
the platform generates a default prompt when you omit it.

## The legacy locations

`input._schedule_target` is the legacy location for conversation addressing,
and `input.prompt` is the legacy location for prompt content. Both stay
supported: they are what a hosted platform that predates the canonical form
reads, and `veryfront schedule run` falls back to `input.prompt` whenever
`agentMessage.prompt` is absent.

Declaring a value in both places with the same content is accepted. That is how
one definition spans a platform upgrade: an older platform reads the legacy
location, a newer one reads the canonical location, and both find the value you
wrote.

```ts
import { schedule } from "veryfront/schedule";

export default schedule({
  id: "triage-new-cases",
  schedule: "*/10 * * * *",
  target: { kind: "agent", id: "case-triage", conversationMode: "create_new" },
  agentMessage: { prompt: "Triage every open case created since the last run." },
  input: {
    _schedule_target: { conversationMode: "create_new" },
    prompt: "Triage every open case created since the last run.",
  },
});
```

The two declarations must agree. `schedule()` rejects a disagreement between
`target.conversationMode` and `input._schedule_target.conversationMode`,
between the two `conversationId` fields, or between `agentMessage.prompt` and
`input.prompt` with `schedule-config-invalid` instead of choosing a winner,
because honoring one copy would detach the deployed schedule from what the
other copy names.

When `schedule()` evaluates a definition, it holds `input._schedule_target` to
the same conversation rules as the canonical target: its `conversationMode`
must be `create_new`, `existing`, or `none`, `existing` requires a
`conversationId`, and any other key is rejected. Use the canonical target
fields for new source schedules.

`veryfront schedule run --input <file>` replaces the authored input without
passing back through `schedule()`, so it applies the same agreement rules
itself and rejects an operator file that disagrees with the definition.

## Monitor a schedule

Opt in to schedule health when a delayed or failed recurring job needs an
operator alert. Set the longest acceptable time since a successful run:

```ts
import { schedule } from "veryfront/schedule";

export default schedule({
  id: "daily-support-triage",
  schedule: "0 9 * * 1-5",
  target: { kind: "workflow", id: "escalate-ticket" },
  health: { maxStalenessSeconds: 1_800 },
});
```

The platform reports the schedule as stale when it has not succeeded within
that budget, and as failed after a newer terminal failure. Health settings are
not sent to the target as run input.

## Activate a pushed schedule

A pushed schedule runs on its timer only after you activate it:

```sh
veryfront schedule activate daily-support-triage
```

Use `veryfront schedule activate --all` to activate every schedule in the
pushed source. A schedule activated before keeps its current status, so a
paused schedule stays paused until you resume it.

For active schedules, the CLI tells you whether the schedule is now active
or was already active. With `--json`, each entry in `data.schedules` includes
`created: true` if the source list showed no stored schedule and `created: false`
if it showed an existing one. If the API omits this information, the CLI
reports the status and omits `created`.

## Inspect a stored schedule

Use the stored schedule UUID to read any schedule in your project. For a
schedule activated on the main branch, you can also use its source ID.
The CLI treats a UUID as a stored schedule ID.

```sh
veryfront schedule get daily-support-triage
veryfront schedule get daily-support-triage --json
```

The command shows the cron expression, timezone, runtime target, concurrency
policy, health, status, and next run time in UTC. The next run reads as `none`
when the API reports no next fire, including for a paused schedule.

Both `get` and `update` show `Timezone warning:` below the timezone when Veryfront
reports a warning. They show `Paused:` with the reason when Veryfront provides one.
If the last failure occurred after the last successful run or no run has succeeded,
`Last failure:` shows the failure time and the error code in parentheses when available.

With `--json`, `data` contains the complete schedule returned by the API.
If the schedule is missing, the command exits with an error.

## Update a stored schedule

Use `veryfront schedule update <id>` with a stored schedule UUID or main-branch
source ID to change its `--name`, `--cron`, or `--timezone`. Supply at least one
flag. The CLI sends only the supplied fields and prints the updated schedule;
`--json` returns the API response in the schedule envelope.

```sh
veryfront schedule update daily-support-triage --cron "0 8 * * *" --timezone UTC
veryfront schedule update <SCHEDULE_ID> --name "Morning triage" --json
```

## Pause or resume a stored schedule

Use the same source ID you used to activate the schedule. Pausing stops
future timer runs. Resume the schedule to make it active again.

```sh
veryfront schedule pause daily-support-triage
veryfront schedule resume daily-support-triage --json
```

Both commands update the stored schedule on the main branch. The CLI
prints the resulting status. With `--json`, read `data.status` for `paused`
or `active`. If the schedule is missing or being deleted, the command exits
with an error.

## Read recent schedule runs

Pass the source ID of a stored main-branch schedule to read one page of its
recent agent, task, and workflow runs:

```sh
veryfront schedule runs triage-new-cases
veryfront schedule runs triage-new-cases --status failed,cancelled
veryfront schedule runs triage-new-cases --limit 5
veryfront schedule runs triage-new-cases --json
```

Each line shows the start time, status, and run ID. A run without a start time
shows `not started`. An empty page prints that no recent runs were found.
An unknown source ID exits with a readable error.

Use `--status` to match any of `pending`, `running`, `waiting`, `completed`,
`failed`, or `cancelled`. Repeat the flag or separate values with commas.
Use `--limit <n>` to request 1 to 100 runs per page (default 20).

When another page is available, run the command on the last line to read it.
The command includes the next cursor and keeps your `--status` and `--limit` values.
If you specified a project directory, the command includes it with `--dir`.

With `--json`, `data` contains the project runs page unchanged, including
`data` and `page_info.next`. Pass `page_info.next` with `--cursor <value>`
and keep the same filters to read the next page.

## Delete a stored schedule

Pass the source ID and confirm the prompt to remove the stored schedule
on the main branch. The source file stays in your project.

```sh
veryfront schedule delete daily-support-triage
```

For scripts or JSON output, confirm with `--yes`:

```sh
veryfront schedule delete daily-support-triage --yes --json
```

The API accepts the request and finishes cleanup in the background.
The CLI reports `deleting` in `data.status`. If the schedule is missing or
already being deleted, the command exits with an error.

## Run a pushed schedule on demand

Use remote mode when the schedule needs the same hosted tools, integrations,
delegation, and durable run context as its cloud recurrence:

```sh
veryfront schedule run daily-support-triage --remote --json
```

Push and activate the source schedule first. Remote runs use the pushed definition and do
not execute `veryfront.config.ts`, `veryfront.config.js`, or
`veryfront.config.mjs` from the checkout.
Provide the project reference through `veryfront.json`, the local
`.veryfront/project.json` link, or `VERYFRONT_PROJECT_SLUG`,
`VERYFRONT_PROJECT_ID`, `TENANT_PROJECT_SLUG`, or `TENANT_PROJECT_ID`. Remote
runs can infer the project from `package.json` or the directory name only when
the directory has no `veryfront.config.ts`, `veryfront.config.js`, or
`veryfront.config.mjs`. Remote runs do not accept `--input`; omit `--remote`
when you intentionally want the existing local execution path.
