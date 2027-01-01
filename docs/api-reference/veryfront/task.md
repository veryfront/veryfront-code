---
title: "veryfront/task"
description: "Source-defined tasks for Veryfront projects."
order: 40
status: stable
---

## Import

```ts
import { isTaskDefinition, RetryableError } from "veryfront/task";
```

## Examples

### Define a task in tasks/sync-data.ts

```ts
import type { TaskContext } from "veryfront/task";

export default {
  name: "Sync external data",
  async run(ctx: TaskContext) {
    return { synced: 42 };
  },
};
```

## Exports

### Functions

| Name               | Description                                                                                                           | Source                                                                            |
| ------------------ | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `isTaskDefinition` | Return true only when the runnable and every declared task metadata field match the public `TaskDefinition` contract. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/task/types.ts) |

### Classes

| Name             | Description                                            | Source                                                                             |
| ---------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `RetryableError` | Throw from a task to ask the platform to run it again. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/task/errors.ts) |

### Types

| Name               | Description                                                | Source                                                                            |
| ------------------ | ---------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `TaskChildRequest` | A durable child invocation under the current project Task. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/task/types.ts) |
| `TaskContext`      | Context passed to a task run function.                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/task/types.ts) |
| `TaskDefinition`   | Task definition exported from a tasks/ file                | [source](https://github.com/veryfront/veryfront-code/blob/main/src/task/types.ts) |
