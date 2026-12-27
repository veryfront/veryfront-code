---
title: "Repeat workflow steps"
description: "Choose a conditional loop, fixed repetition, or per-item workflow step."
order: 360
---

Add repetition to a [working workflow](./workflows.md) when a task must retry a refinement, poll for a result, or process a collection.

## Loops

Repeat steps based on conditions. The `reviewer` agent in this example declares an `outputSchema` with a numeric `score`; its structured result is in `data`. The `statusChecker` tool returns `{ done: boolean }`:

```ts
import { delay, doWhile, loop, map, step, times } from "veryfront/workflow";

// Repeat while condition is true
loop("refine", {
  while: (ctx) => ((ctx["refine/review"] as { data?: { score?: number } } | undefined)?.data?.score ?? 0) < 0.9,
  steps: [
    step("rewrite", { agent: "writer" }),
    step("review", { agent: "reviewer" }),
  ],
});

// Execute once, then repeat until the condition is true
doWhile("poll", {
  until: (ctx) => Boolean((ctx["poll/check"] as { done?: boolean } | undefined)?.done),
  steps: [
    step("check", { tool: "statusChecker" }),
    delay("wait", "5s"),
  ],
});

// Fixed iterations
times("generate", 3, [
  step("variant", { agent: "writer" }),
]);

// Map over array items
map("process", {
  items: (ctx) => (ctx.input as { urls: string[] }).urls,
  processor: step("scrape", { tool: "webScraper" }),
});
```

`loop` checks the condition before each iteration. `doWhile` runs the body once,
then repeats until its condition is true. Nested step outputs use `<loop>/<step>` keys, such as `refine/review` and `poll/check`. `times` runs a fixed number of
iterations. `map` runs the processor once per item in an array.


## Verify it worked

Test an input that enters the loop and an input that stops it. Inspect node state and the final status. For a fixed repetition or collection, confirm the expected number of iterations. Set an overall workflow timeout when a condition depends on an external result that may never arrive.

## Related

- [Workflow configuration](./workflows.md#workflow-configuration): Timeouts and retries.
