---
title: "Project metrics"
description: "Emit project-scoped counters, histograms, and gauges from app and eval code."
order: 170
---

Project metrics are custom application and eval measurements scoped to one
project. You read them back through the Veryfront API, as shown in
[Verify it worked](#verify-it-worked). They are separate from runtime traces and logs:
the runtime installs the OpenTelemetry meter provider, while project code emits
named instruments through `veryfront/metrics`.

For runtime observability APIs and OTLP setup, see
[veryfront/observability](../api-reference/veryfront/observability.md).

## Emit metrics

Use the SDK hook from app, agent, tool, task, workflow, and eval code:

```ts
import { metrics } from "veryfront/metrics";

metrics.counter("signup_total", 1, {
  plan: "pro",
  source: "checkout",
});

metrics.histogram("checkout_duration_seconds", 1.24, {
  step: "payment",
});

metrics.gauge("queue_depth", 42, {
  queue: "email",
});
```

Use counters for totals, histograms for durations and sizes, and gauges for
current values. Names that start with `vf_` or `ai_gateway_` are reserved for
platform metrics: the SDK does not export them from project code and logs a
warning, and the platform drops them. The one exception is `vf_eval_`, which
eval runners use.

When code runs inside Veryfront, the SDK adds request-scoped labels for
`project_id`, `project_slug`, `environment`, and `branch` for preview requests.
Preview requests without an explicit branch use `branch="main"`. User code
should not provide or trust those labels for isolation; the platform-owned
request context wins.

## Emit eval metrics

Eval definitions still use `veryfront/eval` metrics for pass/fail, scores, and
reports. Add project metrics when you also want aggregate counts that you can
query over time:

```ts
import { datasets, evalAgent, metrics as evalMetrics } from "veryfront/eval";
import { metrics } from "veryfront/metrics";

export default evalAgent({
  target: "agent:support",
  dataset: datasets.inline([
    { id: "q1", input: "Capital of France?", reference: "Paris" },
  ]),
  metrics: [evalMetrics.answer.exactMatch().gate()],
  async check(ctx) {
    const passed = ctx.record.output.text?.includes("Paris") === true;

    metrics.counter("vf_eval_result_total", 1, {
      eval_id: "support",
      metric: "answer.exactMatch",
      outcome: passed ? "pass" : "fail",
    });

    metrics.histogram("vf_eval_duration_ms", ctx.record.durationMs, {
      eval_id: "support",
    });
  },
});
```

## Label policy

Metric labels become query dimensions. Keep them low-cardinality and safe:

| Good labels                                                                                      | Avoid                                                                                    |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `environment`, `branch`, `service`, `route`, `status`, `outcome`, `model`, `provider`, `eval_id` | User IDs, email addresses, prompts, outputs, request IDs, session IDs, raw URLs, secrets |

Use a small allowlist per metric. Do not put tenant identity, project identity,
credentials, or personally identifiable data into user-supplied labels.
Project, environment, and preview branch labels are injected by the platform.

You can emit any low-cardinality label, but a query can filter only on a fixed
set of label names, such as `environment`, `branch`, `status`, `route`,
`outcome`, `model`, `provider`, and `eval_id`. Labels such as `plan`, `source`,
`step`, or `queue` from the examples above are stored with the metric, but a
query that filters on them is rejected. The error message lists the label names
you can filter on.

## Relationship to OpenTelemetry

`veryfront/metrics` writes to the active OpenTelemetry metrics API. Export
routing is owned by the runtime process:

- Shared Veryfront runtimes use platform-owned OTel env vars and filter
  project-supplied telemetry routing keys.
- Dedicated project runtimes may use deployment environment variables because
  they run in their own process boundary.
- Local or customer-cloud deployments can use any Prometheus-compatible backend
  that the runtime config points at; Studio should treat the backend as an
  implementation detail.

Regular OpenTelemetry traces and metrics describe runtime behavior. Project
metrics describe product, app, and eval behavior inside one project.

## Relationship to eval exporters

Langfuse, LangSmith, Braintrust, and similar systems should use explicit eval
report exporters from `veryfront/extensions/eval`. Those exporters receive the
completed, redacted `EvalReport` only when an eval run selects them.

Project metrics are aggregate signals that you query over time. They are not
the report transport and should not include eval inputs, outputs, traces, or
judge evidence.

## MCP posture

Do not expose arbitrary raw metric writes over MCP. Agents that need to create
metrics should call project code or a typed project tool that uses
`veryfront/metrics`; that keeps project scoping, label policy, rate limits, and
redaction in one framework path.

## Verify it worked

Deploy or run the code path that emits the metric, then query the metric name
through the Veryfront API. Studio does not have a metrics view yet.

The same project metrics query is available on three surfaces. Each one needs
the `project.metrics.read` permission:

- REST: `POST /projects/{project_reference}/metrics/query`
- GraphQL: `Query.projectMetrics`
- MCP: the `veryfront__query_project_metrics` tool

The query takes these fields:

| Field         | Description                                                                                                                                           |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `metric`      | Required. The Prometheus metric name. Raw PromQL is not accepted.                                                                                     |
| `start`       | Optional RFC 3339 start time. Defaults to one hour ago.                                                                                               |
| `end`         | Optional RFC 3339 end time. Defaults to now.                                                                                                          |
| `step`        | Optional query step, for example `60s`. Defaults to `60s`.                                                                                            |
| `aggregation` | Optional. One of `none`, `sum`, `avg`, `min`, `max`, or `count`. Defaults to `none`.                                                                  |
| `labels`      | Optional label filters, such as `environment`, `eval_id`, or `outcome`. Filters on other label names are rejected; see [Label policy](#label-policy). |

For example, this REST request body sums the failed-result counter from the
eval above:

```json
{
  "metric": "vf_eval_result_total",
  "aggregation": "sum",
  "labels": {
    "eval_id": "support",
    "outcome": "fail"
  }
}
```

If no series appears, check that metrics export is enabled for the runtime
environment and that the query's `start` and `end` include the emitted sample. In
shared Veryfront runtimes, platform telemetry env vars control export. In
dedicated runtimes, check the deployment environment variables for the project
runtime process.
