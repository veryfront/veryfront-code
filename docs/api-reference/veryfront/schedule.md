---
title: "veryfront/schedule"
description: "Source-defined recurring schedules for Veryfront projects."
order: 35
status: stable
---

## Import

```ts
import { isScheduleDefinition, schedule } from "veryfront/schedule";
```

## Examples

### Run a workflow every weekday morning

```ts
import { schedule } from "veryfront/schedule";

export default schedule({
  id: "daily-support-triage",
  schedule: "0 9 * * 1-5",
  timezone: "Europe/Stockholm",
  target: { kind: "workflow", id: "escalate-ticket" },
  input: { severity: "high" },
  health: { maxStalenessSeconds: 1800 },
});
```

## Exports

### Functions

| Name                   | Description                                                               | Source                                                                                  |
| ---------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `isScheduleDefinition` | Return true only when every schedule field and nested invariant is valid. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/schedule/types.ts)   |
| `schedule`             | Validate and normalize a source-defined schedule configuration.           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/schedule/factory.ts) |

### Types

| Name                                   | Description                                                                   | Source                                                                                |
| -------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `AgentScheduleConfig`                  | Configures an agent schedule with an optional prompt.                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/schedule/types.ts) |
| `ScheduleAgentMessage`                 | Contains the prompt that a schedule sends to an agent target.                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/schedule/types.ts) |
| `ScheduleConcurrencyPolicy`            | Behavior when a scheduled occurrence overlaps an active run.                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/schedule/types.ts) |
| `ScheduleConfig`                       | Author-facing recurring schedule configuration.                               | [source](https://github.com/veryfront/veryfront-code/blob/main/src/schedule/types.ts) |
| `ScheduleDefinition`                   | Validated, canonical source definition for one recurring schedule.            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/schedule/types.ts) |
| `ScheduleHealth`                       | Marks a schedule unhealthy when it has not succeeded within the given budget. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/schedule/types.ts) |
| `ScheduleIntegrationRequirement`       | Canonical integration access required before a scheduled run can start.       | [source](https://github.com/veryfront/veryfront-code/blob/main/src/schedule/types.ts) |
| `ScheduleIntegrationRequirementConfig` | Author-facing integration requirement; omitted collections default to empty.  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/schedule/types.ts) |
| `ScheduleIntegrationResource`          | Integration resource optionally scoped beneath a parent resource.             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/schedule/types.ts) |
| `ScheduleIntegrationResourceIdentity`  | Stable integration resource key used for source-owned access requirements.    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/schedule/types.ts) |
