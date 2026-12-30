---
title: "veryfront/task"
description: "Source-defined tasks for Veryfront projects."
order: 40
status: stable
---

## Import

```ts
import {
  discoverProjectTaskRuntime,
  findProjectRuntimeTask,
  formatProjectRuntimeDiscoveryErrors,
  isTaskDefinition,
  listProjectRuntimeTasks,
  runTask,
} from "veryfront/task";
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

| Name                                  | Description                                                                                                           | Source                                                                                      |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `discoverProjectTaskRuntime`          | **Beta.** Discover project tasks and the colocated runtime primitives they may use.                                   | [source](https://github.com/veryfront/veryfront-code/blob/main/src/task/project-runtime.ts) |
| `findProjectRuntimeTask`              | **Beta.** Find one task by its stable project-runtime ID.                                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/task/project-runtime.ts) |
| `formatProjectRuntimeDiscoveryErrors` | **Beta.** Format project-runtime discovery failures for CLI and operator diagnostics.                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/task/project-runtime.ts) |
| `isTaskDefinition`                    | Return true only when the runnable and every declared task metadata field match the public `TaskDefinition` contract. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/task/types.ts)           |
| `listProjectRuntimeTasks`             | **Beta.** List project-runtime tasks in deterministic ID order.                                                       | [source](https://github.com/veryfront/veryfront-code/blob/main/src/task/project-runtime.ts) |
| `runTask`                             | **Beta.** Run a task with the given options                                                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/task/runner.ts)          |

### Classes

| Name             | Description                                            | Source                                                                             |
| ---------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `RetryableError` | Throw from a task to ask the platform to run it again. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/task/errors.ts) |

### Types

| Name                          | Description                                                                           | Source                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `ProjectTaskRuntimeDiscovery` | **Beta.** Project runtime discovery result used by task lookup and execution helpers. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/task/project-runtime.ts) |
| `ProjectTaskRuntimeOptions`   | **Beta.** Options for discovering tasks through the unified project runtime.          | [source](https://github.com/veryfront/veryfront-code/blob/main/src/task/project-runtime.ts) |
| `RunnableTask`                | **Beta.**                                                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/task/runner.ts)          |
| `RunTaskOptions`              | **Beta.** Options for running a task                                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/task/runner.ts)          |
| `TaskChildRequest`            | A durable child invocation under the current project Task.                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/task/types.ts)           |
| `TaskContext`                 | Context passed to a task run function.                                                | [source](https://github.com/veryfront/veryfront-code/blob/main/src/task/types.ts)           |
| `TaskDefinition`              | Task definition exported from a tasks/ file                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/task/types.ts)           |
| `TaskRunResult`               | **Beta.** Result of running a task                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/task/runner.ts)          |
