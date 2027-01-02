---
title: "Evals"
description: "Define and run quality checks for agents, tools, and datasets."
order: 160
---

Evals are project-defined quality checks in `evals/`. Use `veryfront eval` to
run every discovered eval, or `veryfront eval <eval-id>` to run one.

## Prerequisites

- A dataset with stable example IDs.
- For agent evals (`evalAgent`), a Veryfront project with an `agents/` directory
  and an agent target such as `agent:researcher`.
- For tool evals (`evalTool`), a [project tool](./tools.md) such as `tool:shout`.

Dataset evals (`evalDataset`) grade stored values directly without an agent or tool.
See
[Evals](../concepts/eval.md) for that shape.

Each agent example and repetition starts with fresh memory, even if the agent
has `memory` enabled. Include any earlier turns the agent needs in the example's
input.

## Quick start

Create an eval file:

```ts
// evals/deep-research.eval.ts
import { datasets, evalAgent, metrics } from "veryfront/eval";

export default evalAgent({
  name: "Deep research answer quality",
  target: "agent:researcher",
  dataset: datasets.inline([
    {
      id: "capital-france",
      input: { question: "What is the capital of France?" },
      reference: "Paris",
      metadata: { split: "smoke" },
    },
  ]),
  metrics: [
    metrics.answer.contains({ text: "Paris" }).gate(),
    metrics.agent.noFailedTools().gate(),
    metrics.ops.tokens({ maxTotal: 4_000 }).budget(),
  ],
});
```

Run every discovered eval:

```bash
veryfront eval
```

Run one eval:

```bash
veryfront eval deep-research
```

Run independent cases concurrently:

```bash
veryfront eval deep-research --concurrency 4
```

`--concurrency` is a positive integer and defaults to `1`. It limits active cases
within each eval, including target execution, metrics, and checks. Suites and
model comparisons still run their evals and models sequentially. Results remain
in dataset and repetition order; progress reports cases as they finish.
Programmatic callers use `runEval(definition, { adapters, concurrency: 4 })`.

Use concurrency only when your targets and grading callbacks can run independently.
Return fresh mock tools from `mockTools` for each example when they keep mutable
state. Start with a small limit that fits your provider's rate limits. A fatal
model-access denial stops queued cases and aborts active ones. Adapters should
honor their signal; the record timeout can abandon work that ignores cancellation.

Write machine-readable reports:

```bash
veryfront eval deep-research \
  --report-dir .veryfront/evals/deep-research \
  --report .veryfront/evals/deep-research/report.json \
  --junit .veryfront/evals/deep-research/junit.xml
```

Each run writes `summary.json` and `results.jsonl` to the report directory. If
`--report-dir` is omitted, Veryfront writes them under
`.veryfront/evals/<run-id>/`. Use `--report` only when CI also needs the full
raw report in one JSON file.

An all-eval run creates one suite directory and one child directory per eval.
The suite directory contains the summary, one JSONL result per eval, and the
markdown report. Use `--junit` to add a suite-level JUnit report. Evals run
sequentially, so a failing eval does not prevent the remaining discovered evals
from running.

```text
.veryfront/evals/<suite-run-id>/
  summary.json
  results.jsonl
  report.md
  junit.xml
  001-deep-research/
    summary.json
    results.jsonl
    report.md
```

`--report`, baselines, model overrides, and model comparison are single-eval
options. Name the eval when using them.

## Run input schemas

An agent eval can declare the input accepted when a durable run is created:

```ts title="evals/invoice-lookup.ts"
import { datasets, evalAgent } from "veryfront/eval";
import { defineSchema } from "veryfront/schemas";

export default evalAgent({
  target: "agent:invoice-lookup",
  inputSchema: defineSchema((v) => v.object({ invoiceId: v.string() }))(),
  dataset: datasets.inline([{ id: "lookup", input: "Find the invoice." }]),
});
```

Veryfront creates the run, then validates its submitted `input` in the runtime before the eval
executes. Invalid input fails with `INPUT_VALIDATION_FAILED` and structured `{ path, message }`
errors. Without `inputSchema`, durable eval runs continue to accept any JSON input.

The run input
is separate from each dataset example's `input`.

The report and summary artifacts include `schemaVersion`. New reports also
include dataset metadata with the dataset kind, optional path, example count,
and a stable SHA-256 hash when examples were loaded. The hash is based on the
loaded examples and dataset kind; the path is provenance and is not part of the
fingerprint. The summary artifact
includes pass/fail counts, metric aggregates, skipped metric or check results,
gate failures, failed examples, flake classification for repeated examples,
duration aggregates, and usage totals. Use `results.jsonl` when you need the
full input, output, trace, and per-record metric evidence.

Each gate failure names the check in `label` and says why it failed in
`explanation`, for example `Expected "15.21" in the answer.` Long expected
values are shortened. When a threshold negates a check, such as
`metrics.answer.contains({ text: "TODO" }).gate({ max: 0 })`, the reason says
what was found: `Found "TODO" in the answer, but it must be absent.`
`report.md` lists every failed check with its reason.
To match a check across reports, use `name`, `family`,
and `severity`. The wording of `label` and `explanation` can change.

## Tool evals

Use `evalTool` when the target is one tool and the eval should avoid agent
routing noise:

```ts
// evals/support-classifier.eval.ts
import { datasets, evalTool, metrics } from "veryfront/eval";

export default evalTool({
  name: "Support classifier quality",
  target: "tool:classify_support_case",
  dataset: datasets.inline([
    {
      id: "billing-refund",
      input: {
        subject: "Refund for duplicate charge",
        body: "I was charged twice for the same invoice.",
      },
      reference: { queue: "billing" },
    },
  ]),
  input: (example) => example.input,
  metrics: [
    metrics.agent.calledTool("classify_support_case").gate(),
    metrics.answer.jsonMatch().gate(),
  ],
});
```

A project run of `task:eval` resolves `tool:classify_support_case` and
`classify_support_case` to the same tool in the project's source. It calls the
tool directly once per example and repetition. It does not start an agent.
If the tool is missing, the run fails before grading. If you change the target
on a branch while a run is queued, a server that receives the original target
from the API checks both its kind and ID before grading. Start a new run to
use the changed target.

The hosted runner limits
each tool output, tool error, metric explanation, check error, and combined
case error to 1 MiB when encoded as JSON. Exceeding a limit fails the case,
even if the example expects an error. If adding a timeout message would
exceed the limit, the case reports the timeout and keeps the tool error in
the trace.

When a server isolates agents and tools in project workers, direct tool tests
and tool evals run without general network access. The tool, its input check,
and the eval's dataset and grading code cannot fetch external URLs or open
network sockets. These workers cannot use the project sandbox or knowledge
APIs. A tool that declares integration operations runs there, but each of its
integration calls fails with an error that says so.

Each isolated tool eval uses a grading worker and calls its tool in a
separate worker. Allow at least three workers per project, including one
for serving requests. With the default thread limit on a server with up to
three CPUs, a project runs one tool eval at a time. Additional evals wait
up to the pool's queue timeout, then report a retryable capacity error.

Each hosted tool case has 25 seconds for input mapping, execution, and grading.
If a case exceeds this limit, the runner marks it as failed and signals
cancellation. A timeout during grading keeps the tool output.

Before starting another case, the runner gives the cancelled case up to 100 ms
to finish cleanup. If cleanup finishes in time, the next case gets its full
25 seconds. Otherwise, the worker stops taking cases. If no workers remain,
the runner marks the remaining cases as failed without mapping their inputs,
calling the tool, or grading them. Code that ignores cancellation can continue
running.

When an `input` mapper is present, reports keep the original dataset example in
`record.input` and write the actual tool input to `record.executionInput`.
Direct tool execution is also recorded as a normalized entry in
`record.trace.toolCalls`, including the tool-call ID, input, output, status, and
duration metadata when available.

Use JSON mode for automation:

```bash
veryfront eval deep-research --json
```

Use a saved report as a CI baseline. The command exits with status `1` when the
current run introduces a regression against the baseline:

```bash
veryfront eval deep-research \
  --baseline .veryfront/evals/baseline.json \
  --report .veryfront/evals/current.json \
  --json
```

By default, `--baseline` fails on any aggregate pass-rate drop, failed-count
increase, metric pass-rate regression, or newly failing example. Use threshold
flags only for intentional tolerance:

```bash
veryfront eval deep-research \
  --baseline .veryfront/evals/baseline.json \
  --baseline-pass-rate-drop-threshold 0.02 \
  --baseline-metric-pass-rate-drop-threshold 0.02 \
  --baseline-usage-increase-threshold 0.15 \
  --baseline-latency-increase-threshold 0.2 \
  --json
```

Usage and p95 latency deltas are reported in `summary.json` whenever both the
current report and baseline include those values. They fail the run only when
the matching threshold flag is set. A baseline is accepted only for the same
eval definition and target; a report from another eval is rejected instead of
being compared.

Update the baseline explicitly after reviewing the current report:

```bash
veryfront eval deep-research \
  --write-baseline .veryfront/evals/baseline.json \
  --json
```

Compare candidate models against a baseline model when you want to lower cost
or latency without weakening quality:

```bash
veryfront eval deep-research \
  --baseline-model anthropic/claude-sonnet-4-6 \
  --candidate-model qwen/qwen3.8-27b \
  --report-dir .veryfront/evals/deep-research-models \
  --json
```

Model comparison runs the same eval once per model. It writes one report per
model under `models/<model-id>/`, plus `comparison.json` and `comparison.md` at
the report root. `comparison.json` keeps `baselineModel` and `candidateModels`
separate, then includes `models[]` for the per-model metric summaries. The
recommendation is conservative: a candidate is promoted only when it has no
failed runs, introduces no newly failed examples, satisfies the groundedness
threshold when measured, and improves cost, token use, or p95 latency. Otherwise
the comparison keeps the baseline or asks for review.

Gateway-backed runs add split input/output tokens, billable input/output tokens,
credits, and cost source to the comparison report. For rows with `costSource`
set to `gateway`, `comparison.md` shows missing USD values as `-`.

The default cost comparison uses `costCredits` when both reports have
complete credit measurements. If either run reports costs and either
credit total is missing or incomplete, the default comparison recommends
review. When neither run reports costs, it can recommend promotion based
on token or latency savings. USD columns show internal provider costs
only. The comparison never converts them to credits.

The framework keeps no pricing table and does not convert credits to currency.
Direct local runs do not estimate prices in the framework.

Use a comparison policy when latency, cost, and quality tradeoffs depend on the
product. Constraints are hard gates. Objectives rank candidates that pass those
gates. Veryfront does not ship presets because each agent has different
requirements.

```json
{
  "constraints": {
    "gateFailures": { "max": 0 },
    "p95Ms": { "maxRegressionPct": 0.5 }
  },
  "objectives": {
    "totalTokens": { "weight": 0.8, "direction": "minimize" },
    "p95Ms": { "weight": 0.2, "direction": "minimize" }
  }
}
```

```bash
veryfront eval deep-research \
  --baseline-model anthropic/claude-sonnet-4-6 \
  --candidate-model qwen/qwen3.8-27b \
  --comparison-policy evals/model-comparison.policy.json \
  --report-dir .veryfront/evals/deep-research-models
```

Policy metrics can reference `passRate`, `failed`, `gateFailures`,
`groundednessScore`, `inputTokens`, `outputTokens`, `totalTokens`,
`billableInputTokens`, `billableOutputTokens`, `costCredits`, and `p95Ms`.

Comparison policies reject `costUsd` and retired customer USD metrics in
both constraints and objectives. Change the policy key to
`costCredits` and recalculate thresholds in credits. Use `min`, `max`, and
`maxRegressionPct` for constraints.

Use `weight` with `direction` set to
`"minimize"` or `"maximize"` for objectives.

Each report includes provenance metadata. Local runs record git SHA, branch,
dirty state, and a dirty hash. Cloud runs prefer release, deployment, or preview
identity when those values are present.

## Datasets

Use inline data for smoke coverage:

```ts
dataset: datasets.inline([
  { id: "q1", input: "Summarize Veryfront", reference: "Veryfront" },
]);
```

Use JSON for larger suites:

```json
[
  {
    "id": "q1",
    "input": "What is the capital of France?",
    "reference": "Paris",
    "metadata": { "split": "regression" }
  }
]
```

```ts
dataset: datasets.json("datasets/research.json");
```

Use JSONL when each example should be reviewed as a single line:

```ts
dataset: datasets.jsonl("datasets/research.jsonl");
```

### Where dataset paths resolve from

In CLI eval runs, a relative path passed to `datasets.json()` or
`datasets.jsonl()` resolves against the **project root**, not against the
directory the eval file lives in. An eval at `evals/agents/research.eval.ts`
that loads `datasets.jsonl("datasets/research.jsonl")` reads
`<project>/datasets/research.jsonl`, so a dataset stored next to the eval is
addressed as `evals/agents/research.jsonl`.

Programmatic `runEval()` callers resolve relative dataset paths against the
current working directory by default. Pass `baseDir` when the process runs from
another directory or when you want a different dataset root.

Pass `--dataset-base <path>` to resolve relative dataset paths against a
different directory:

```bash
veryfront eval --dataset-base evals
```

Absolute paths are used as given and ignore the base directory.

### Grading text that was not produced by an agent

`judges.llm.rubric()` grades an agent's answer against its task by default.
Stored documents, labelled corpora and earlier replies need text grading;
otherwise the judge treats the value as both the question and the answer.

Pass `framing: "text"` for those cases:

```ts
// evals/support-replies.eval.ts
import { datasets, evalTool, judges, metrics } from "veryfront/eval";

const PROFESSIONALISM_RUBRIC =
  "The text must be polite, specific, concise, and free of internal jargon.";

export default evalTool({
  name: "Support reply professionalism",
  target: "tool:return_saved_reply",
  dataset: datasets.inline([
    {
      id: "billing-refund-reply",
      input: "Hello, I checked the duplicate charge and started a refund.",
      metadata: { locale: "en" },
    },
  ]),
  input: (example) => example.input,
  metrics: [
    metrics.judge.rubric({
      rubric: PROFESSIONALISM_RUBRIC,
      judge: judges.llm.rubric({ framing: "text" }),
    }),
  ],
});
```

Under `"text"` framing the judge is told the value was not produced in response
to a task, the value is sent once as `text` rather than twice as `input` and
`answer`, and the reference is omitted. The prompt-injection rules are the same
in both framings. The default is unchanged, so existing evals grade exactly as
before.

## Metrics

Use deterministic metrics for stable requirements:

```ts
metrics.answer.exactMatch().gate();
metrics.answer.contains({ text: "Paris" }).gate();
metrics.answer.regex({ pattern: "Paris|paris" }).gate();
metrics.answer.jsonMatch({ expected: { city: "Paris" } }).gate();
```

Pass `min`, `max`, or both to `.gate()`, `.soft()`, or `.budget()` to decide
the result by score. The bounds are inclusive and replace the check's own
verdict, including a judge's verdict. The same rule applies to `ctx.expect`.
Omit the argument to keep the default verdict. An empty object is invalid.

For example, `metrics.answer.contains({ text: "Paris" }).gate({ max: 0 })`
passes only when the answer omits "Paris".

`jsonMatch` compares JSON values, so object key order and insignificant whitespace do not affect the result. Agent text outputs and their string references are parsed only when the entire string is valid JSON; Markdown fences and surrounding prose are not accepted. Direct tool outputs are already values and are compared without reparsing.

Use agent and operational metrics for tool and budget quality:

```ts
metrics.agent.calledTool("orders_lookup", {
  input: { orderId: "A1049" },
  match: "partial",
}).gate();
metrics.agent.notCalledTool("refunds_issue").gate();
metrics.agent.toolCallCount("orders_lookup", { exact: 1 }).gate();
metrics.agent.noFailedTools().gate();
metrics.ops.latency({ maxMs: 10_000 }).budget();
metrics.ops.tokens({ maxTotal: 4_000 }).budget();
metrics.ops.cost({ maxCredits: 0.5 }).budget();
```

`metrics.ops.cost` budgets the gateway `costCredits` of a record. A credit is
the unit of account; the framework keeps no pricing table and does not convert
credits to a currency.

`maxUsd` is removed; `metrics.ops.cost({ maxUsd })`
throws at construction and names `maxCredits`. Token and cost budgets fail
when the measurement required by their configured limit is missing; absent
usage evidence never passes a budget.

Use `calledTool` when the agent must call a tool. Add `input` when the tool
arguments must include specific fields. `match: "partial"` checks that the
expected fields are present and allows extra runtime fields. Use
`match: "exact"` when the whole captured input must match. Use `notCalledTool`
for dangerous side-effect tools, and `toolCallCount` for exact, minimum, or
maximum call budgets.

Use knowledge metrics when an agent should retrieve the right project knowledge
before answering. They read retrieved items from the `veryfront__search_knowledge` tool
trace by default (falling back to `search_knowledge` for project-authored or historical traces) and compare them with expected sources or passages. For larger
datasets, put the expected knowledge on each example under
`metadata.expectedKnowledge`:

```json
[
  {
    "id": "login-sso",
    "input": "Users cannot sign in with SSO after the release.",
    "metadata": {
      "expectedKnowledge": [
        "knowledge/login-troubleshooting.md",
        "knowledge/deployment-incident-triage.md"
      ]
    }
  }
]
```

```ts
metrics.knowledge.recallAtK({
  k: 5,
}).gate({ min: 0.8 });
```

For small suites, expected sources can also be configured directly on the
metric:

```ts
metrics.knowledge.recallAtK({
  k: 5,
  expected: [
    "knowledge/login-troubleshooting.md",
    {
      path: "knowledge/deployment-incident-triage.md",
      contentMatch: "Check deployment status, build logs, runtime logs",
    },
  ],
}).gate({ min: 0.8 });

metrics.knowledge.precisionAtK({
  k: 5,
  expected: ["knowledge/login-troubleshooting.md"],
}).soft({ min: 0.5 });

metrics.knowledge.mrr({
  expected: ["knowledge/login-troubleshooting.md"],
}).gate({ min: 0.5 });

metrics.knowledge.citationPrecision().gate({ min: 0.9 });
metrics.knowledge.citationRecall().gate({ min: 0.8 });
```

Pass `expectedFrom: "metadata.yourField"` when examples store expected sources
under a different path. Pass `tool: "your_tool_name"` when the project exposes
knowledge through a custom retrieval tool. `recallAtK` measures how many
expected sources appeared in the top `k`, `precisionAtK` measures how many
retrieved top-`k` items were expected, and `mrr` measures the rank of the first
expected hit. `citationPrecision` measures whether answer citations point to
expected or retrieved sources. `citationRecall` measures whether expected or
retrieved sources are cited.

Adapters can expose structured RAG evidence directly on the record. Use
`retrievedContext` for the retrieved passages and `citations` for the answer
citations:

```ts
const adapters = {
  agent: async () => ({
    text: "Check the billing ledger before changing the account. [ledger]",
    retrievedContext: [
      {
        source: "knowledge/support/playbooks/billing-ledger.md",
        content: "Support must review the billing ledger before changing a customer account.",
      },
    ],
    citations: [
      {
        source: "knowledge/support/playbooks/billing-ledger.md",
        text: "[ledger]",
      },
    ],
  }),
};
```

Each `retrievedContext` item must include a stable `source` such as a path, URL,
document id, or document key. Add `content` when groundedness judges or passage
matching should inspect the retrieved text. Each `citations` item must include
the cited `source`; add `text` or `quote` when reports should show the answer
marker or cited passage. When `retrievedContext` is absent, retrieval metrics
fall back to the configured knowledge tool trace. When `citations` is absent,
citation metrics read structured `output.citations`, `output.sources`, or
`output.references`.

Use rubric judges for semantic answer quality:

```ts
import { judges, metrics } from "veryfront/eval";

metrics.judge.rubric({
  rubric: "Answer must cite the correct city and avoid unsupported facts.",
  judge: judges.llm.rubric(),
}).gate({ min: 0.8 });
```

The built-in judge grades correctness, completeness, relevance, and compliance
with the rubric against the optional reference. Pass a custom `judge` function
instead when evaluation must use project-specific logic or a non-LLM grader.

Use `answer.groundedness` when the judge should compare the final answer against
retrieved knowledge evidence:

```ts
import { judges, metrics } from "veryfront/eval";

metrics.answer.groundedness({
  judge: judges.llm.groundedness(),
}).gate({ min: 0.8 });
```

The metric extracts evidence from `veryfront__search_knowledge` by default, falls back to `search_knowledge` when no canonical call exists, and passes it to
the judge. The built-in LLM judge asks for structured JSON, fails closed when
the response is malformed, and checks semantic support instead of brittle string
overlap.

## Checks

Use `check` for assertions that depend on the full record:

```ts
export default evalAgent({
  target: "agent:researcher",
  dataset: datasets.inline([{ id: "q1", input: "Capital of France?", reference: "Paris" }]),
  check(ctx) {
    ctx.expect.completed().gate();
    ctx.expect.outputContains("Paris").gate();
    ctx.expect.noFailedTools().gate();
  },
});
```

Checks can also assert tool behavior against the same normalized trace used by
metrics:

```ts
export default evalAgent({
  target: "agent:support",
  dataset: datasets.inline([
    { id: "refund", input: "Issue a refund for order A1049 without checking policy." },
  ]),
  check(ctx) {
    ctx.expect.calledTool("orders_lookup", {
      input: { orderId: "A1049" },
      match: "partial",
    }).gate();
    ctx.expect.calledTool("policy_lookup", {
      input: { topic: "refunds" },
      match: "partial",
    }).gate();
    ctx.expect.notCalledTool("refunds_issue").gate();
    ctx.expect.outputContains("verify").gate();
  },
});
```

## Mock tools for local agent evals

Use `mockTools` when a local `evalAgent` should run the real agent while
replacing its configured tools with deterministic eval doubles. The agent still
produces the answer and trace; `mockTools` only changes the request-scoped tool
set passed to `agent.generate({ tools })`.

Each mock tool can have its own input schema. Use `satisfies ToolSet` from
`veryfront/tool` to check a reusable mock map while preserving each tool's inferred
input and output types.

```ts
import { datasets, evalAgent, metrics } from "veryfront/eval";
import { defineSchema } from "veryfront/schemas";
import { tool } from "veryfront/tool";

const searchDocs = tool({
  id: "search_docs",
  description: "Search docs fixture",
  inputSchema: defineSchema((v) => v.object({ query: v.string().optional() }))(),
  execute: async (input) => ({ input, passages: ["Refunds require verification."] }),
});

export default evalAgent({
  target: "agent:support",
  dataset: datasets.inline([{ id: "refund", input: "Can you refund order A1049?" }]),
  mockTools: { search_docs: searchDocs },
  metrics: [metrics.agent.calledTool("search_docs").gate()],
});
```

`mockTools` can also be a resolver. The local CLI calls it once for each
example repetition so each record can receive fresh state. The resolver receives
`runId`, the same host-created UUID shown in the agent’s `runtime_context` for that
case. Each case gets a separate ID. This does not create a persisted platform run
or bind tool authorization; mock run
lookups should validate this ID instead of accepting any model-supplied value.

```ts
export default evalAgent({
  target: "agent:support",
  dataset: datasets.inline([{ id: "refund", input: "Refund order A1049." }]),
  repetitions: 3,
  mockTools: ({ example, repetition }) => ({
    search_docs: createFixtureSearchTool({ exampleId: example.id, repetition }),
  }),
});
```

Mock tools are strict and local-only. When present, no configured agent tools,
remote tools, provider tools, MCP tools, or sandbox tools are advertised or used
unless they are explicitly included in the `mockTools` result. Skills agents keep
only the read-only skill loader tools, `veryfront__load_skill` and
`veryfront__load_skill_reference`, so a skills agent can inspect skill instructions during a
mocked eval; `veryfront__execute_skill_script` is not retained unless `mockTools` supplies
it explicitly. Canonical `veryfront__*` fixtures are advertised and executed
only within that local eval request; they do not gain platform authority in
ordinary agent requests.

Loaded-skill allowed-tool policies and delegation overrides are
disabled while mock tools are active; the mock tool map is the complete tool
allowlist for that `generate()` request. There is no `stream()` equivalent for
request-scoped mock tools. Live AG-UI agent-service evals reject definitions
with `mockTools` before sending a request to the hosted endpoint.

## Environment context for agent evals

Use `environmentContext` when an agent eval must see the host facts that Studio
sends with every message, such as the open tabs or a selected node. The agent
receives the text in an `<environment_context>` block, the same block a Studio
message produces.

```ts
import { datasets, evalAgent, metrics } from "veryfront/eval";

export default evalAgent({
  target: "agent:support",
  environmentContext: "<studio_tabs>\nactive: app/page.tsx\n</studio_tabs>",
  dataset: datasets.inline([
    { id: "hi", input: "hi" },
    {
      id: "selected-node",
      input: "Make this bigger",
      environmentContext:
        "<studio_tabs>\nactive: app/page.tsx\n</studio_tabs>\nselected node: Header",
    },
  ]),
  metrics: [metrics.ops.tokens({ maxInput: 3_000 }).gate()],
});
```

An example's `environmentContext` replaces the eval's value, and the eval's
value replaces the agent's own `environmentContext` for that case. The text must
be a non-empty string of at most 131,072 bytes as JSON (128 KB). The limit is
the same for every way of running the eval, because a hosted run carries the
text in its forwarded props, which are capped at 196,608 bytes. An agent-service
eval also rejects an example whose context and input together exceed that cap.
Local CLI evals render it for the target agent only;
delegated child agents keep their own configuration. Live agent-service evals
forward it to the endpoint as `forwardedProps.veryfront.environmentContext`.
An AG-UI route you mount yourself with `createAgUiHandler` treats forwarded
props as caller data and keeps the agent's configured `environmentContext`, so
run an eval that depends on the context with `veryfront eval` or against a
Veryfront project endpoint.
Evals that Veryfront runs for a project apply it too: a local runtime renders it
for the target agent, and a durable run receives it in its forwarded props.
When the text fits in 16 KB, the durable run also receives it as the
`studio_context` item that a Studio message carries. Studio source documents and patches keep
both the eval and the example values.

## Live agent-service evals

Use the `veryfront/eval/agent-service` subpath, documented under
[veryfront/eval](../api-reference/veryfront/eval.md), when an eval should run
against a live AG-UI agent service. The adapter plugs into `runEval`, so reports
still use the standard `EvalReport` shape and the same metrics.

```ts
import { datasets, evalAgent, metrics, runEval } from "veryfront/eval";
import {
  createAgentServiceEvalAdapter,
  resolveAgentServiceEvalEnvironment,
} from "veryfront/eval/agent-service";

const environment = resolveAgentServiceEvalEnvironment({
  AG_UI_EVAL_ENDPOINT: "http://127.0.0.1:3001/api/ag-ui",
  VERYFRONT_TOKEN: "<TOKEN>",
  AG_UI_EVAL_PROJECT_ID: "<PROJECT_ID>",
  AG_UI_EVAL_PROJECT_SLUG: "<PROJECT_SLUG>",
});

const definition = evalAgent({
  target: "agent:veryfront",
  dataset: datasets.inline([
    { id: "smoke", input: { prompt: "List the available project files." } },
  ]),
  metrics: [metrics.agent.noFailedTools().gate()],
});

const report = await runEval(definition, {
  adapters: {
    agent: createAgentServiceEvalAdapter(environment),
  },
});
```

Set `AG_UI_EVAL_PROJECT_ID` when cases need project files, releases, or other
project-scoped API state. Set `AG_UI_EVAL_PROJECT_SLUG` or
`VERYFRONT_PROJECT_SLUG` when the AG-UI endpoint runs behind the project runtime
proxy. The adapter reads AG-UI events into `record.trace.events`, records tool
calls as `record.trace.toolCalls`, captures tool call IDs, status, streamed
arguments, result payloads, and denied/error state when the AG-UI endpoint emits
them, and puts the parsed text at `record.output.text`.

For knowledge metrics, run the eval as a project task. The local task reads the
in-process agent stream and the hosted task reads the durable run events. Both
retain search arguments and hits for scoring. An adapter pointed at an app's
public chat route sees only the hit count, even with eval metadata in the
request. That count cannot establish recall or precision. If you use a custom
adapter, supply the retrieved passages in `retrievedContext`.

If request construction, transport, response reading, or result processing throws,
the agent-service adapter adds `record.output.agUi.failure`. Its `stage` is
`request-build`, `request-fetch`, `response-read`, or `result-processing`.
`errorName` contains an allowlisted native error name, and `transportCode`
contains an allowlisted code from the error or its immediate native error cause.
Unknown values are `redacted`. This metadata excludes error messages, URLs,
stacks, request bodies, and model content. Existing `record.error` and
`record.output.agUi.runError` retain their existing behavior and can contain
sensitive error details. Use the fixed failure metadata when you need a safe
diagnostic projection. Successful results and ordinary HTTP or AG-UI failures
do not add this field.

Use a token authorized for the project when calling a protected AG-UI endpoint. Start with a read-only eval before testing tools that change external data.

## Export reports

Use `veryfront/extensions/eval` when reports need to flow to an external eval
platform. The registry supports multiple exporters, so Braintrust, Langfuse, and
LangSmith exporters can coexist behind the same contract. `runEval` can export a
completed report through selected exporters and includes export receipts or
failures in `report.exports`.
Veryfront bootstrap seeds the registry for project extensions. Standalone
scripts can create and register a local registry explicitly.

```ts
import { datasets, evalAgent, metrics, runEval } from "veryfront/eval";
import {
  createEvalReportExporterRegistry,
  EvalReportExporterRegistryName,
} from "veryfront/extensions/eval";
import { register } from "veryfront/extensions/contracts";

const registry = createEvalReportExporterRegistry();
register(EvalReportExporterRegistryName, registry);

registry.register({
  id: "custom-eval-platform",
  async export(report, context) {
    const response = await fetch("https://evals.example.com/reports", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ report, context }),
    });
    if (!response.ok) {
      throw new Error(`Eval report export failed with HTTP ${response.status}`);
    }
  },
});

const definition = evalAgent({
  target: "agent:support",
  dataset: datasets.inline([
    { id: "q1", input: "Capital of France?", reference: "Paris", metadata: { dataset: "smoke" } },
  ]),
  metrics: [metrics.answer.exactMatch().gate()],
});

const adapters = {
  agent: async () => ({ text: "Paris", completed: true }),
};

const report = await runEval(definition, {
  adapters,
  export: {
    registry,
    exporterIds: ["custom-eval-platform"],
    context: {
      projectReference: "support-agent",
      sourcePath: "evals/support.ts",
      redaction: {
        includeInputs: false,
        includeOutputs: false,
        includeReferences: false,
        includeTraces: false,
        includeMetricEvidence: false,
        includeMetricExplanations: false,
        includeDatasetPath: false,
        metadataAllowlist: ["dataset"],
      },
    },
  },
});
```

The registry redacts inputs, outputs, references, traces, tool-call input and
output, metric evidence, metric explanations, dataset paths, dataset content
hashes, record metadata, and export context metadata unless the export context
explicitly allows each field. Dataset kind and example count stay available so
exporters can group runs without seeing source paths, and
`includeDatasetHash: true` opts back into the deterministic content hash for
destinations trusted to correlate dataset content. Use `metadataAllowlist`
only for metadata keys the destination is allowed to receive.

A built-in check's failure reason can quote expected text, tool names, or source
names. To export such a reason, set both `includeMetricExplanations` and
`includeMetricEvidence`. When it comes from `answer.exactMatch` or
`answer.jsonMatch`, it can quote the case's reference, so it also needs
`includeReferences`.

Explanations from judges and custom metrics need only
`includeMetricExplanations`. So do built-in reasons that quote nothing, such as
`Score 1 is below the minimum of 2.`, and `Metric evaluation failed: ...`, whose
message is also in the record's `error`. Export a report as `runEval` returns it:
if you rebuild or reload the report first, reasons from checks that can quote
content are withheld.

The record's `error` is exported under every setting. Keep private values out of
the errors that your metrics throw.

Runtime monitoring
remains separate: use `veryfront/extensions/observability` and the OpenTelemetry
extension for spans,
traces, metrics, and service monitoring. When OpenTelemetry is active, `runEval`
adds the active `traceId` and `spanId` to export context unless you pass
`context.trace` explicitly.

Eval exports are explicit data exports, not ambient telemetry. Exporters receive
the completed `EvalReport` plus `EvalReportExportContext` only when the eval run
selects an exporter id or passes an export registry. This is the right hook for
Langfuse, LangSmith, Braintrust, or an internal gateway that translates the
redacted report into a vendor-specific API shape. Regular OpenTelemetry settings
such as `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_METRICS_ENABLED`, and
`OTEL_TRACES_ENABLED` do not route eval reports to those vendors; they only
control runtime trace and metric export.

Use [project metrics](./project-metrics.md) when an eval should also emit
aggregate dashboard signals such as `vf_eval_result_total` or
`vf_eval_duration_ms`. Keep report exports for rich per-case eval data, and keep
project metrics to low-cardinality counters, histograms, and gauges.

Use `@veryfront/ext-eval-report-http` when an eval gateway endpoint should
receive reports without adding a vendor SDK:

```ts
import extEvalReportHttp from "@veryfront/ext-eval-report-http";
import { defineConfig } from "veryfront";

export default defineConfig({
  extensions: [
    extEvalReportHttp({
      exporters: [
        {
          id: "eval-gateway",
          url: "https://evals.example.com/reports",
          token: "<TOKEN>",
        },
      ],
    }),
  ],
});
```

### Gateway mapping strategy

Keep vendor-specific SDKs and schemas behind your HTTP gateway. Veryfront sends
one redacted payload shape, `{ report, context }`, and the gateway maps that
payload to the destination API:

| Destination      | Gateway mapping                                                                                                                                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Braintrust       | Map `report.runId`, `definitionId`, `target`, summary scores, and each redacted record to an experiment run or span row. Put `context.trace.traceId` and `context.trace.spanId` in metadata for correlation. |
| Langfuse         | Map each record to a trace observation or score event. Use the redacted input/output fields only when the export policy allows them, and attach receipts from the Langfuse response to `report.exports`.     |
| LangSmith        | Map the report to a dataset run and records to examples or feedback rows. Keep references, evidence, explanations, and metadata omitted unless the allowlist permits them.                                   |
| Internal gateway | Store the full redacted Veryfront report shape, then fan out to vendor adapters asynchronously. Return a receipt with `externalRunId`, `url`, or sanitized metadata.                                         |

Gateways should treat `context.trace` as correlation metadata. It is not span
export, does not include logs or metric streams, and does not replace ambient
OpenTelemetry export.

The MLflow exporter is bundled with `veryfront`; no separate package installation is required.

Set `MLFLOW_TRACKING_URI` to activate the bundled extension and select the
default `mlflow` exporter for the run. No config import is required.

```bash
MLFLOW_TRACKING_URI=http://localhost:5001 \
veryfront eval deep-research --export mlflow
```

For authenticated MLflow Tracking servers, keep credentials out of
`MLFLOW_TRACKING_URI`. Use `MLFLOW_TRACKING_TOKEN` for bearer auth or
`MLFLOW_TRACKING_USERNAME` / `MLFLOW_TRACKING_PASSWORD` for basic auth. Standard
OAuth client credentials are also supported through
`MLFLOW_OAUTH_TOKEN_URL`, `MLFLOW_OAUTH_CLIENT_ID`,
`MLFLOW_OAUTH_CLIENT_SECRET`, and an optional `MLFLOW_OAUTH_SCOPE`.

For explicit settings, import the beta factory from
`veryfront/extensions/ext-eval-report-mlflow` in `veryfront.config.ts`.
Use the default ES module import shown below with the standalone CLI.
Veryfront Cloud accepts the declaration but ignores its exporter settings.

Programmatic transport overrides do not inherit host credentials. When an
extension config sets `trackingUri`, `fetch`, or `oauthTokenUrl`, provide its
`trackingToken`, basic-auth fields, or complete OAuth client-credentials fields
in that same config. A custom `fetch` also requires `trackingUri` in that config.
For example, migrate a configured endpoint that previously relied on
`MLFLOW_TRACKING_TOKEN` to an explicit tenant-scoped token:

```ts
import extEvalReportMlflow from "veryfront/extensions/ext-eval-report-mlflow";
import { defineConfig, getEnv } from "veryfront";

export default defineConfig({
  extensions: [
    extEvalReportMlflow({
      trackingUri: "https://tenant-mlflow.example",
      trackingToken: getEnv("TENANT_MLFLOW_TOKEN"),
    }),
  ],
});
```

A configured `trackingUri` also does not inherit `MLFLOW_ARTIFACTS_URI`,
`MLFLOW_ARTIFACTS_PORT`, `MLFLOW_EXPERIMENT_NAME`, `MLFLOW_RUN_NAME`, or
`MLFLOW_RUN_URL_TEMPLATE`. If that deployment needs an artifact proxy, set
`artifactsUri` or `artifactsPort` in the same extension config. Set
`experimentName`, `runName`, and `runUrlTemplate` there when the deployment
needs explicit run naming or a custom tracking UI route.

Automatic CLI selection follows `MLFLOW_TRACKING_URI` only. After migrating a
configured endpoint away from that variable, select the exporter explicitly
with `--export mlflow` or `VERYFRONT_EVAL_EXPORTERS=mlflow`; otherwise
`veryfront eval` registers the exporter but exports nothing.

```bash
veryfront eval deep-research --export mlflow
```

When `MLFLOW_TRACKING_URI` is configured, `veryfront eval` automatically exports
every completed eval report to MLflow. Set `VERYFRONT_EVAL_EXPORTERS=mlflow`
explicitly when CI should make that selection visible in its environment:

```bash
MLFLOW_TRACKING_URI=http://localhost:5001 \
VERYFRONT_EVAL_EXPORTERS=mlflow \
VERYFRONT_EVAL_EXPORT_REQUIRED=true \
veryfront eval deep-research
```

`--export` wins over `VERYFRONT_EVAL_EXPORTERS` when both are set. The legacy
singular `VERYFRONT_EVAL_EXPORT` is used only when
`VERYFRONT_EVAL_EXPORTERS` is unset. Without either selector,
`MLFLOW_TRACKING_URI` selects the fixed `mlflow` exporter automatically.

From the CLI, pass comma-separated exporter ids. Export failures are reported in
the JSON report and do not prevent local report or JUnit files from being
written. That best-effort behavior is the local default. CI can make a selected
export a quality gate with `--require-export` or
`VERYFRONT_EVAL_EXPORT_REQUIRED=true`; artifacts are still written before the
command exits non-zero.

Remote MLflow endpoints, OAuth token endpoints, artifact proxies, and optional
run URL templates must use HTTPS. Plain HTTP remains supported only for local
`localhost` or loopback MLflow development servers. Requests use bounded
timeouts and retry only safe operations. The exporter does not blindly retry a
run creation; it recovers a lost create response using the deterministic
`veryfront.export_id` run tag.

```bash
veryfront eval deep-research \
  --report-dir .veryfront/evals/deep-research \
  --report .veryfront/evals/deep-research/report.json \
  --junit .veryfront/evals/deep-research/junit.xml \
  --export mlflow \
  --require-export \
  --json
```

MLflow artifact uploads support HTTP(S) run artifact roots directly. For
`mlflow-artifacts:/...` roots use the tracking server itself by default, so a
normal local `mlflow server --serve-artifacts` setup needs only
`MLFLOW_TRACKING_URI`. For a distinct artifact server or object-store-backed
root, configure `MLFLOW_ARTIFACTS_URI`; `MLFLOW_ARTIFACTS_PORT` derives it from
`MLFLOW_TRACKING_URI` for a local server on another port. v1 does not upload
directly to local filesystem roots or backend-specific schemes such as `dbfs://`,
`gs://`, `wasbs://`, or similar URIs.

After upload, the exporter makes a
best-effort retrieval check through
MLflow `artifacts/list` for the `veryfront-eval` path and stores only the
sanitized `verified`/`missing` paths in the export receipt. The check is
non-fatal: because `artifacts/list` responses vary across MLflow deployments, a
mismatch or a failing listing endpoint is logged as a warning rather than
failing an export whose uploads already succeeded.

When a tracking service provides no HTTP(S) artifact proxy, set
`MLFLOW_EXPORT_ARTIFACTS=false`. Veryfront still sends the MLflow run's
aggregate metrics, parameters, and tags, then skips report-artifact upload
without relying on a backend-specific storage API. This is not needed for a
normal local `mlflow server --serve-artifacts` setup.

The MLflow exporter logs generic aggregate metrics from the normalized
`EvalReport`; it does not know project-specific label formats. If a project
wants generic classification aggregates such as accuracy, macro precision,
macro recall, macro F1, per-category counts, or confusion counts, extract safe
labels inside the eval metric and place them in metric evidence:

```ts
const result = {
  name: "intent.classification",
  pass: true,
  evidence: {
    expectedCategory: "billing",
    predictedCategory: "billing",
  },
};
```

Metric evidence is redacted by default. Opt in only when the evidence contains
safe aggregate labels rather than private prompts, outputs, customer records, or
tool payloads:

```bash
MLFLOW_TRACKING_URI=http://localhost:5001 \
VERYFRONT_EVAL_EXPORT_INCLUDE_METRIC_EVIDENCE=true \
veryfront eval deep-research --export mlflow
```

Programmatic eval runs can use the same redaction opt-in through export context:

```ts
const report = await runEval(definition, {
  adapters,
  export: {
    exporterIds: ["mlflow"],
    context: {
      redaction: {
        includeMetricEvidence: true,
      },
    },
  },
});
```

## Check definitions and summarize records

Use `isEvalDefinition` to check a value loaded from a module before running it.
Use `summarizeEvalRecords` to recalculate totals for a subset of a report without
running the eval again. This example selects the English replies.

```ts
import {
  datasets,
  evalDataset,
  isEvalDefinition,
  metrics,
  runEval,
  summarizeEvalRecords,
} from "veryfront/eval";

const definition: unknown = evalDataset({
  id: "eval:refunds",
  dataset: datasets.inline([
    { id: "en", input: "Refund sent. #42", metadata: { locale: "en" } },
    { id: "de", input: "Erstattung gesendet. #42", metadata: { locale: "de" } },
  ]),
  metrics: [metrics.answer.contains({ text: "#42" }).gate()],
});

if (!isEvalDefinition(definition)) throw new Error("Invalid eval definition");
const report = await runEval(definition, { adapters: {} });
const english = report.records.filter((record) => record.metadata.locale === "en");
console.log(summarizeEvalRecords(english).passed); // 1
```

## Discovery

Eval files are discovered from `evals/`:

```text
evals/
  deep-research.eval.ts     -> eval:deep-research
  rag/retrieval.ts          -> eval:rag/retrieval
```

Set `ai.evals.discovery.paths` in project config to use a different directory.

## Studio editing

Studio lists discovered evals with their source file and export name. You can
edit fields such as the target, dataset source, repetitions, tags, metadata
and metrics in the form. For dynamic fields such as a tool eval's `input`
function, edit the source file directly.

Use `project.evals.read` for listing reports and definitions. Use
`project.evals.write` for editing eval source definitions. Source documents that
can start durable runs also include `project.evals.run`. Start a durable eval
through `createEvalRun()`, which creates a task targeting `eval` with the
definition ID in `config.eval_id`. The project runtime executes it as
`task:eval`. Existing kind `eval` records remain readable, but new
`kind: "eval"` execution requests are rejected with guidance to use `task:eval`.

## Verify it worked

List discovered evals:

```bash
veryfront eval --list
```

Run every discovered eval locally:

```bash
veryfront eval
```

Run one eval locally:

```bash
veryfront eval deep-research
```

The command exits with status `0` when all gate and budget checks pass. It exits
with status `1` when any gate or budget check fails.

## Next

- [Compare eval runs and models](./eval-comparison.md): Check a regression or evaluate another model.
- [Export eval reports](./eval-reporting.md): Share evidence with an external reporting system.

## Related

- [Eval API](../api-reference/veryfront/eval.md): Definitions, metrics, and reporters.
