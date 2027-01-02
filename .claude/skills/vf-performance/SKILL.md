---
name: vf-performance
description: Use when reviewing code for performance issues, profiling hot paths, benchmarking before/after changes, or optimizing runtime, build, request latency, or bundle size
---

# Veryfront Performance Review & Benchmark

## Overview

This skill covers performance analysis across all layers of veryfront: runtime hot paths, request latency, build/compile time, and bundle size. Use it to identify regressions before they ship and to measure the impact of optimizations.

**Core principle:** Measure first, optimize second. Never optimize without a baseline.

## When to Use

- Before merging performance-sensitive PRs
- When investigating latency complaints or slowdowns
- After adding new middleware, transforms, or rendering paths
- When modifying hot paths (SSR, data fetching, API routing, transforms)
- When adding dependencies or changing build configuration

---

## Part 1: Performance Review Checklist

Run through this checklist when reviewing code for performance. Flag items that apply.

### Runtime Hot Paths

| Pattern | Risk | Where to Check |
|---------|------|----------------|
| Sync I/O in request path | Blocks event loop | API handlers, middleware, SSR |
| `await` in a loop (N+1) | Multiplied latency | Data fetchers, module loaders |
| Unbounded `Promise.all` | Memory spike | Batch operations, parallel fetches |
| Missing cache / cache miss storm | Redundant work | `FileCache`, module cache, transform cache |
| Regex on untrusted input | ReDoS potential | Route matching, content parsing |
| Large JSON.stringify/parse | CPU spike per request | Request/response serialization, SSR props |
| Module re-import on each request | Startup cost repeated | Worker script, dynamic imports |
| Unnecessary cloning | Memory churn | `request.clone()`, deep copies |

### Memory & Allocation

| Pattern | Risk | Where to Check |
|---------|------|----------------|
| Growing Map/Set without eviction | Memory leak | Caches, registries, module maps |
| Holding large buffers across requests | Heap pressure | SSR streams, file uploads |
| Closures capturing request scope | Prevents GC | Event handlers, callbacks |
| `new TextEncoder()` per call | Allocation churn | Use module-level singleton |
| Accumulating strings via `+=` | O(n^2) copying | HTML building, log formatting |

### Build & Compile

| Pattern | Risk | Where to Check |
|---------|------|----------------|
| New `--include` in compile args | Binary size increase | `compile-binary.ts` |
| Heavy dependency added | Compile time + size | `deno.json`, import maps |
| Unused imports in hot modules | Tree-shaking bloat | Barrel exports, re-exports |
| Type-only imports without `type` keyword | Runtime bundle inclusion | Missing `import type` |

### Request Latency

| Pattern | Risk | Where to Check |
|---------|------|----------------|
| Serial awaits that could parallelize | Wasted wall time | Data fetching, layout loading |
| Middleware running on static assets | Unnecessary overhead | Security, auth, CORS checks |
| Cold-start penalty per worker | First-request latency | Worker pool, module loading |
| DNS/TCP for every external call | Connection overhead | API clients, data fetchers |

---

## Part 2: Benchmarking

### Start with the harness

Use `deno task perf` for framework work. It measures without the profiler, captures CPU profiles in a separate pass, and compares against a baseline. See [the performance workflow](../../../scripts/perf/README.md) for scenarios and limits. The harness runs only on the Deno version in `.tool-versions`.

```bash
deno task perf --scenario=http-ssr --label=before --json
# Make one focused change and run its tests.
deno task perf --scenario=http-ssr --label=after --baseline=.cache/perf/before/results.json --json
```

Read `.cache/perf/after/summary.md` first. Open `index.html` for flamegraphs. Keep everything under `.cache/perf/`, which is ignored.

If no scenario reproduces the complaint, fix the reproduction before you optimize. The harness does not cover browser hydration, heap growth, or concurrent load. Use `deno task bench` for the `*.bench.ts` microbenchmarks.

### Change loop

1. State the metric, the target, and the tests that must stay green.
2. Name the limiter from a profile. Do not infer it from source.
3. Choose the cheapest fix that meets the target, in this order: remove the work, do it once, do it less often, do it later, do it concurrently, make it cheaper.
4. Make one change.
5. Measure again and run the tests.
6. Keep the change only if the delta exceeds the trial spread and the tests pass. Otherwise revert all of it.
7. Record each attempt, kept or reverted, in `.cache/perf/decisions.tsv`: hypothesis, before, after, verdict.

### Check the number before you report it

- **Limiter:** Which resource or function bounds the result?
- **Configuration:** Do both sides use production mode, the same data, and the same cache state?
- **Plausibility:** Removing work that takes 10% of a run saves at most 10%. Treat a larger gain as a measurement error.
- **Errors:** Did every request succeed with correct output? Failures are often fast.
- **Repeatability:** Use at least 5 trials per side. Repeat in reverse order. A delta within the spread is inconclusive.
- **Relevance:** What share of the full request does this change affect?
- **Work done:** Did the work run inside the timed region, and was its result used?

### Profile a process directly

Use this when the harness has no matching scenario.

```bash
# CPU profile. Writes .cache/perf/manual/*.cpuprofile when the process exits.
deno run --allow-all --cpu-prof --cpu-prof-dir=.cache/perf/manual <ENTRYPOINT>

# Heap snapshot. Open chrome://inspect, then the Memory tab.
deno run --allow-all --inspect <ENTRYPOINT>
```

Load a `.cpuprofile` in Chrome DevTools, or parse its JSON. For a leak, compare snapshots taken before and after repeating the operation, then follow the retainers of the objects that grew. Heap snapshots can contain secrets and customer data. Do not share or commit them.

### Load testing

```bash
# Simple load test with hey
hey -n 1000 -c 50 http://localhost:3000/

# Resident memory in KB during the load test
while sleep 1; do ps -o rss= -p <SERVER_PID>; done
```

Check the status code distribution in the `hey` output before you read the latency.

### Binary Size Tracking

```bash
# Check binary size before and after
ls -lh bin/veryfront | awk '{print $5}'

# Detailed size breakdown (what's in the binary)
deno info --json cli/main.ts | deno eval 'const d=JSON.parse(await new Response(Deno.stdin.readable).text()); console.log("Modules:", d.modules.length, "Size:", (d.modules.reduce((a,m)=>a+(m.size||0),0)/1024/1024).toFixed(1)+"MB")'
```

---

## Part 3: Common Veryfront Performance Patterns

### Cache Effectively

```typescript
// BAD: Compute on every request
function getConfig() {
  return JSON.parse(Deno.readTextFileSync("config.json"));
}

// GOOD: Cache with TTL
let cached: Config | null = null;
let cachedAt = 0;
function getConfig(): Config {
  if (cached && Date.now() - cachedAt < 60_000) return cached;
  cached = JSON.parse(Deno.readTextFileSync("config.json"));
  cachedAt = Date.now();
  return cached;
}
```

### Parallelize Independent Work

```typescript
// BAD: Serial awaits
const user = await getUser(id);
const posts = await getPosts(id);
const comments = await getComments(id);

// GOOD: Parallel
const [user, posts, comments] = await Promise.all([
  getUser(id),
  getPosts(id),
  getComments(id),
]);
```

### Avoid Unnecessary Serialization

```typescript
// BAD: Clone via JSON round-trip
const copy = JSON.parse(JSON.stringify(obj));

// GOOD: structuredClone (if needed) or spread
const copy = structuredClone(obj);
const shallow = { ...obj };
```

### Stream Large Responses

```typescript
// BAD: Buffer entire response
const html = await renderToString(element);
return new Response(html);

// GOOD: Stream
const stream = await renderToReadableStream(element);
return new Response(stream);
```

### Use Singleton Instances

```typescript
// BAD: New encoder per call
function encode(s: string) {
  return new TextEncoder().encode(s);
}

// GOOD: Module-level singleton
const encoder = new TextEncoder();
function encode(s: string) {
  return encoder.encode(s);
}
```

---

## Part 4: Performance Review Report Format

When reporting performance findings, use this structure:

```markdown
## Performance Review: [PR/Feature Name]

### Summary
- [One-line verdict: "No regressions" or "N issues found"]

### Hot Path Analysis
| Location | Issue | Impact | Severity |
|----------|-------|--------|----------|
| file:line | Description | Estimated impact | High/Med/Low |

### Benchmark Results (if applicable)
| Metric | Before | After | Delta |
|--------|--------|-------|-------|
| p50 latency | Xms | Yms | +/-Z% |
| p99 latency | Xms | Yms | +/-Z% |
| Memory (RSS) | XMB | YMB | +/-Z% |
| Binary size | XMB | YMB | +/-Z% |

### Recommendations
1. [Actionable fix with code reference]
```

---

## Quick Reference: Performance Budgets

| Metric | Budget | Measurement |
|--------|--------|-------------|
| SSR render (p95) | < 100ms | `withSpan("ssr.*")` traces |
| API route (p95) | < 50ms | Request tracker logs |
| Data fetch (p95) | < 200ms | `data.fetch_server` spans |
| Module load | < 500ms | `render.load_modules` spans |
| Cold start (first request) | < 3s | Time to first 200 |
| Binary size | < 1.2GB | `ls -lh bin/veryfront` |
| Build time (compile) | < 3min | `time deno task build` |
| Memory (idle) | < 200MB RSS | `Deno.memoryUsage()` |
| Memory (under load) | < 1GB RSS | Load test + monitoring |
