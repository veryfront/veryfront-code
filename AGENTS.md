# Veryfront code agent guide

This guide governs `veryfront-code/`. Deeper `AGENTS.md` files override it for their subtrees. The `cli/` subtree has its own guide at `cli/AGENTS.md` and that guide is the narrower authority for CLI command work.

Veryfront Code is the Deno-first framework and runtime package for Veryfront. It contains the public `veryfront/*` APIs, the runtime server, SSR/RSC support, agent and workflow primitives, runs, tasks, MCP support, and CLI entrypoints.

## Default working style

- Prefer the smallest viable diff.
- Preserve public API compatibility unless the task explicitly asks for a breaking change.
- For behavior changes, add or update a focused failing test before changing implementation.
- Reuse existing modules, schemas, adapters, and error patterns before adding new abstractions.
- Keep public behavior grounded in code evidence, generated types, and tests.
- Update docs, examples, generated references, and command help when public behavior changes.
- Do not rename, move, or refactor unrelated code.
- Do not add dependencies unless the task explicitly requires them.

## Code Review Rules

- Review the complete branch diff against its base. Identify the changed invariants, then inspect
  every affected caller and sibling path, including failure paths, cache readers/writers and
  invalidation. Use `rg` to check coverage beyond the changed lines.
- Before reporting a defect, check other occurrences of the same root cause. Group those
  occurrences in one finding with the affected paths, a concrete trigger and consequence, and
  regression evidence where available. Do not stop investigating after the first occurrence.
- Distinguish actionable regressions and merge blockers from optional improvements. When revisiting
  feedback, verify the fix across its affected paths; report a recurring defect only with concrete
  evidence that it remains or a distinct path that the fix missed.

## Fixing Review Findings

- Diagnose the violated invariant before patching a reported line. Search all callers and sibling
  paths and fix the same root cause throughout the affected area in one batch.
- Add or update regression tests for the affected behavior, including existing callers and failure
  paths. Demonstrate that a regression test fails without the fix and passes with it.
- Keep pull requests draft while implementing a feedback batch. Complete the related fixes, run
  the repository's narrow affected checks (such as `deno task test:file`), and satisfy the required
  local reviews before pushing the batch and requesting the next GitHub review. Use a local command
  wrapper when the workspace requires one. Preserve all required review and CI gates.
- If another review finds the same violated invariant on a sibling path, reassess its ownership
  boundary and complete the caller sweep before requesting another review.

## Commands

Use Deno commands from this repository root.

```bash
# Command discovery
veryfront schema --json

# MCP server
veryfront mcp

# Run the full test suite
deno task test

# Unit tests only, parallel, excluding integration suites
deno task test:unit

# A single file or directory
deno task test:file src/workflow/executor/dag/index.test.ts
```

For targeted changes, run the narrowest relevant task first (`deno task test:file <path>`), then
broaden only when the change touches shared runtime, public APIs, or cross-cutting behavior.

This repository pins its Deno version in `.tool-versions`, and `mise` or `asdf`
will select it automatically. Match it before regenerating anything: generated
files embed declaration line numbers in padded columns, so a different Deno
rewrites them even when nothing changed, and committing that output turns CI red
for everyone. `deno task docs` refuses to run on the wrong version rather than
producing a plausible-looking diff.

Use these tasks rather than a hand-written `deno test` command; they deny network access to
the LLM provider origins.

To control outbound HTTP in a test, use `src/testing/mock-fetch.ts` -- `withMockFetch(mock, fn)`
where the stub has a callback to scope, or the `installMockFetch` / `restoreMockFetch` pair for
suites that install per test and tear down in `afterEach`. Both move `globalThis.fetch`, the
host transport in `src/security/http/outbound-fetch.ts`, and the egress guard's host resolver
together, so a stubbed request performs no DNS at all. Supplying only a transport is not enough:
the guard resolves the destination before any transport sees the request.

Assigning `globalThis.fetch` by hand controls only code that calls `fetch` directly. Anything
routed through `guardedOutboundFetch` reads the host transport instead, so a hand-assigned stub
is ignored there and the request reaches the live endpoint, failing with a confusing 401 or 405.

## Public copy rules

Apply these rules to CLI output, command help, docs generated from this package, examples, error messages, warnings, logs exposed to users, API descriptions, and public comments.

- Use direct, concise language.
- Address the reader as "you". Use "Veryfront" for the product.
- Avoid first-person plural product voice. Name the product or user role instead.
- Use present tense and active voice.
- Use sentence-case headings.
- Keep paragraphs short.
- Avoid filler phrases, hedging, and marketing language.
- Avoid weak instruction forms. Use "must" for requirements, "use" for actions, and "can" only for options.
- Use "ensure" for verification language.
- Use "select" instead of "click" in UI guidance.
- Do not use em dash or en dash characters. Use commas, periods, colons, parentheses, or ASCII hyphens.
- Code examples must be complete, copyable, and safe to paste.
- Use placeholders such as `<API_KEY>`, `<TOKEN>`, `<PROJECT_ID>`, `<RUN_ID>`, and `<REDACTED>` for sensitive values.

## Concept and terminology rules

Use the same concept names in code, schemas, command help, docs, tests, and errors.

Global event infrastructure uses general names such as `EventRecord`, `EventEnvelope`, `EventType`, and `parseEvent`. Use `Agent` only for agent-specific execution behavior; events can belong to agents, workflows, tasks, or standalone model calls. The protocol name remains Agent Events Protocol. Preserve released names until their migration gates pass.

| Term          | Meaning                                                                            | Do not confuse with                                       |
| ------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Agent         | AI runtime primitive that accepts messages, tools, context, and emits AG-UI events | Workflow or task                                          |
| Tool          | Callable capability used by an agent or workflow step                              | MCP tool unless the surface is explicitly MCP             |
| Workflow      | Step graph or DAG for multi-step execution                                         | Task or schedule                                          |
| Task          | Developer-defined background work target                                           | Run                                                       |
| Run           | Durable execution of an agent, workflow, or task                                   | Definition or schedule                                    |
| Schedule      | One-time or cron-like trigger that creates runs                                    | Run                                                       |
| Agent run     | Conversation-owned execution of an agent                                           | Workflow run or task run                                  |
| Workflow run  | Project-owned canonical run for workflow execution                                 | Agent run                                                 |
| Task run      | Project-owned canonical run for task execution                                     | Task definition                                           |
| AG-UI         | Agent event protocol used for streamed agent output                                | REST or MCP                                               |
| SSE           | Token and AG-UI event streaming transport                                          | WebSocket notification                                    |
| WebSocket     | Realtime notifications, terminal, logs, and Yjs sync                               | Token stream unless the specific code path uses WebSocket |
| MCP           | Tool and resource protocol surface for assistants                                  | REST, AG-UI, or CLI                                       |
| Control plane | Signed management surface between Veryfront services and project runtimes          | Public app route                                          |

When a change adds or changes a concept, update the concept name everywhere it appears. Do not create synonyms such as "agent job" or "workflow task" unless the code has a defined type with that exact name.

## Architecture guardrails

- Respect public exports and import maps in `deno.json`.
- Public imports use `veryfront/*`.
- Internal source imports use `#veryfront/*`.
- CLI imports use `#cli/*` or relative imports inside `cli/`.
- Keep runtime and control-plane boundaries explicit. Do not conflate CLI commands, public application routes, project runtime routes, and service control-plane routes.
- Keep AG-UI streaming, durable run state, and WebSocket notifications separate in naming and docs.
- Keep workflow, task, run, schedule, and runtime-adapter boundaries explicit.
- Keep public schemas close to the runtime behavior they validate.
- When a public schema changes, update the corresponding generated docs, examples, and tests.

## Secret and internal-detail safety

Never place real sensitive values in code examples, docs, logs, error messages, tests, PR descriptions, or final summaries.

Sensitive values include:

- API keys, provider keys, private keys, signing secrets, tokens, cookies, session identifiers, OAuth credentials, database URLs, webhook secrets, and one-time codes
- Customer data, production payloads, provider request bodies, raw prompts, and private model outputs
- Internal infrastructure names, private hostnames, cluster names, deployment contexts, and account identifiers
- Local absolute paths, user home directories, temp directories, and machine-specific filesystem layouts
- Full stack traces in user-facing output unless the command is explicitly a debug command

Use placeholders and redaction markers instead. Repo-relative paths are allowed in internal developer guidance, plans, test output, and code review notes when they are needed for precision. Public docs and user-facing output must not expose internal implementation paths or local machine paths.

## CLI and MCP output rules

Commands that support `--json` use it for machine-readable output. Some help and version paths remain human-readable when the command implementation has no JSON branch.

```bash
veryfront deploy --json
veryfront doctor --json
veryfront whoami --json
```

Use the JSON envelope pattern for commands that support structured output.

```json
{ "success": true, "command": "deploy", "data": {}, "timing": { "duration_ms": 3200 } }
```

```json
{
  "success": false,
  "command": "deploy",
  "error": {
    "code": "PERMISSION_ERROR",
    "slug": "deploy-not-authorized",
    "registrySlug": "deploy-not-authorized",
    "message": "...",
    "context": {}
  }
}
```

- Keep machine-readable output stable and schema-valid.
- `slug` is the stable classification consumers key on. Router failures emit only
  `invalid-arguments` or `command-failed` there; finer error-registry classification
  goes in the optional additive `registrySlug`.
- Do not mix human prose into JSON mode.
- Redact sensitive values before writing logs, errors, or telemetry.
- Put user-actionable messages in `message`. Put sanitized technical detail in structured fields.
- For CLI command layout, help registration, argument parsing, and JSON utilities, follow `cli/AGENTS.md`.

### Global CLI flags and exit codes

Keep common CLI behavior consistent with the command router and `cli/AGENTS.md`.

| Surface          | Meaning                                                       |
| ---------------- | ------------------------------------------------------------- |
| `--json`, `-j`   | Machine-readable output for commands that implement JSON mode |
| `--output`, `-o` | Output destination or format, depending on command support    |
| `--yes`, `-y`    | Non-interactive confirmation for supported prompts            |
| `--quiet`, `-q`  | Reduced human output                                          |
| `--verbose`      | Diagnostic output for supported commands                      |
| `--no-color`     | Disable ANSI color in human output                            |

| Exit code | Meaning                  |
| --------- | ------------------------ |
| `0`       | Success                  |
| `1`       | Runtime or command error |
| `2`       | Usage or argument error  |
| `130`     | Interrupted by user      |

### MCP connection and resources

- Use `veryfront mcp` for stdio MCP sessions.
- In `veryfront dev`, the HTTP MCP server starts on the app port plus `2`.
- `veryfront start` does not start the CLI MCP server or expose `vf_*` tools.
- Prefer `vf_bootstrap` for initial context. It replaces separate project-context lookup calls for normal agent startup.
- MCP help highlights `vf_list_local_projects`, `vf_list_templates`, `vf_list_integrations`, `vf_create_project`, `vf_get_errors`, `vf_preview_route`, `vf_scaffold`, `vf_list_routes`, and `vf_trigger_hmr`.
- The standalone MCP runtime also exposes tools such as `vf_bootstrap`, `vf_get_project_context`, `vf_get_conventions`, `vf_get_status`, `vf_get_logs`, `vf_run_tests`, `vf_run_lint`, `vf_build`, and `vf_trigger_deploy`.
- Key MCP resources include `veryfront://schema`, `veryfront://agents-md`, and `veryfront://skills`.

## Agent workflows

For framework performance work, use `deno task perf --help`. Capture a baseline
with `deno task perf --label=before --json`, make one focused change, then run
`deno task perf --label=after --baseline=".cache/perf/before/results.json" --json`.
Read the generated `summary.md` or `results.json`; open `index.html` for flamegraphs.
Run focused correctness tests before keeping an optimization. Report absolute
cost and repeated unprofiled measurements alongside percentage changes.
Keep generated profiles, benchmark results, and experiment notes in the ignored
`.cache/perf/` directory. Do not commit them.
See [the performance workflow](scripts/perf/README.md) for workload scope and CI.

Call `vf_bootstrap` once at session start when the Veryfront MCP server is available and project context is needed.

```text
vf_bootstrap()
```

Development loop:

1. Edit code.
2. Trigger HMR for the changed path when browser feedback is needed: `vf_trigger_hmr({ path: "app/page.tsx" })`.
3. Check compile and runtime errors: `vf_get_errors()`.
4. Run focused tests for the touched module: `vf_run_tests({ filter: "page" })`.
5. Run lint or formatting checks when relevant: `vf_run_lint()`.
6. Iterate until verification passes.

Build and release loop:

1. Run focused tests.
2. Run broader tests for shared runtime changes: `vf_run_tests({ parallel: true })`.
3. Run lint or format checks: `vf_run_lint()`.
4. Run a dry build when build output changes: `vf_build({ dryRun: true })`.
5. Run the production build when release behavior changes: `vf_build()`.

Before requesting review, commit your changes and run `git fetch origin main` followed by
`deno task lint:qlty` from a clean working tree. This runs the separate CI check for changed
lines. Fix any findings and rerun it after committing the fixes.

### Pull request merge queue policy

Treat a completed review as an attestation for the exact pull request head SHA. The merge queue
validates that reviewed head against the latest `main` and the pull requests ahead of it by running
the required checks on the generated `merge_group` commit.

- Merge to `main` only through the merge queue. Never merge directly, and never use an admin or
  bypass merge (`gh pr merge --admin`, a ruleset bypass, or a direct push), even when every check
  is green. Never remove a pull request from the queue to merge it directly.
  A direct merge skips the `merge_group` checks, so CI must run the full pipeline on `main`.
  GitHub must also rebuild and retest queued entries based on the previous `main` commit.
- Do not update, rebase, or re-review a clean pull request only because `main` advanced.
- Do not rerun successful pull request checks manually only because `main` advanced. If a pull
  request check fails, diagnose it and rerun the unchanged head after an infrastructure flake;
  change the head and re-review when the failure exposes a real defect.
- Re-review when the pull request head SHA changes, including after a conflict resolution or fix.
- If a merge-group check fails without a code change, diagnose the failure. Requeue the same reviewed
  head after an infrastructure flake. Change the head and re-review it when the failure exposes a real
  incompatibility.
- Do not jump a pull request ahead of other queued entries. Reordering invalidates generated queue
  prefixes and forces GitHub to rebuild them.
- Before queueing, ensure the exact head has the required review, all review threads are resolved, and
  pull request checks pass. Do not mutate the pull request branch while it is queued.
- A ready pull request from a branch in this repository, opened by a person, arms auto-merge by itself
  (`pull-request-auto-merge.yml`), also when it is retargeted to `main`: it joins the queue once the required checks, the automated review
  and thread resolution pass. To hold one, keep it draft or add the `blocked` label; the description
  is never read, so a note there holds nothing. A pull request that must merge after another stays
  draft or `blocked` until its pair has landed. Fork and bot pull requests are never armed; queue
  them by hand.

## Architecture map

```text
src/
├── agent/              # Agent runtime and AG-UI support
├── build/              # Build pipeline
├── channels/           # Control-plane and invoke channels
├── config/             # Configuration resolution
├── errors/             # VeryfrontError registry
├── runs/               # Canonical run client schemas and runtime environment helpers
├── mcp/                # MCP protocol types and runtime support
├── platform/           # Deno and Node compatibility layer
├── provider/           # AI model providers
├── react/              # React, SSR, RSC, and client components
├── server/             # Runtime server and request handlers
├── tool/               # Tool definitions and remote tool support
├── workflow/           # Workflow definitions, execution, and workers
└── ...

cli/                    # CLI layer. See cli/AGENTS.md for subtree rules.
├── router.ts
├── commands/
├── mcp/
├── help/
├── shared/
├── auth/
├── ui/
└── utils/
```

## Implementation conventions

### Error handling

Use the `VeryfrontError` registry pattern for typed errors.

```ts
import { defineError } from "#veryfront/errors";

const MY_ERROR = defineError("my-error-slug", ErrorCode.CONFIG_ERROR, 400);
throw MY_ERROR.create("Describe the user-actionable failure", { detail: "Sanitized detail" });
```

Match errors with `error instanceof VeryfrontError && error.slug === "my-error-slug"`.

### Tests

- Use `describe()` and `it()` from `#veryfront/testing/bdd.ts`.
- Use assertions from `#veryfront/testing/assert.ts`.
- Keep unit tests colocated as `*.test.ts` next to source.
- Keep integration tests under `tests/integration/` and E2E tests under `tests/e2e/`, not next to source.
- Follow `scripts/test/suites.ts` and the semantic test audit when classifying filesystem and
  native-library integration coverage.
- Do not delete tests to force a green run.

### Argument parsing

```ts
import { z } from "zod";
import { CommonArgs, createArgParser } from "#cli/shared/args";

const Schema = z.object({ force: z.boolean().default(false) });
const parseArgs = createArgParser(Schema, { force: CommonArgs.force });
```

## Verification checklist

For changes to `AGENTS.md` only:

```bash
git diff --check
python3 - <<'PY'
from pathlib import Path
text = Path("AGENTS.md").read_text()
for needle in [chr(0x2014), chr(0x2013), "/" + "Users/", "/" + "home/", "/" + "var/folders/"]:
    if needle in text:
        raise SystemExit(f"forbidden literal: {needle!r}")
PY
python3 - <<'PY'
from pathlib import Path
import re
text = Path("AGENTS.md").read_text()
patterns = [r"=[A-Za-z0-9_./+-]{24,}", r"token=[A-Za-z0-9._-]+", ("Bearer" + " ") + r"[A-Za-z0-9._-]+"]
for pattern in patterns:
    if re.search(pattern, text):
        raise SystemExit(f"secret-like literal matched: {pattern}")
named = [
    "ANTHROPIC" + "_API_KEY=",
    "OPENAI" + "_API_KEY=",
    "JWT" + "_PRIVATE_KEY=",
    "auth" + "Token=",
    "Bearer" + " ",
]
for needle in named:
    if needle in text:
        raise SystemExit(f"named secret marker matched: {needle!r}")
PY
```

For code changes, also run the narrowest relevant test command. Add broader test, build, or docs generation commands when the touched code affects shared runtime, public APIs, CLI output, generated references, SSR/RSC behavior, or transport behavior.

Before completion, report the verification commands and their results. If a command cannot run, report the blocker and the safest next step.

For public documentation, also follow [Public copy rules](#public-copy-rules).
For reviews of `docs/guides/`, use [vf-doc-review](.claude/skills/vf-doc-review/SKILL.md).

## Documentation conventions

Apply these conventions when writing or editing repository documentation.

- Use [Diátaxis](https://diataxis.fr/) to organize tutorials, how-to guides,
  reference, and explanation. Keep each document focused on its reader's task.
- Use [ASD-STE100](https://www.asd-ste100.org/) principles for prose. Write short
  sentences, use active voice, and use the same term for the same concept.
  Put one action in each numbered instruction. Retain necessary software terms.
- Use the [Google developer documentation style guide](https://developers.google.com/style)
  for software terminology, formatting, and conventions not covered above.

State the purpose or result first. Include prerequisites before commands and
expected results where readers need to verify success. Distinguish required
steps from optional steps and proposals from implemented behavior.

Each sentence must explain a fact, an action, or a necessary reason. Remove
filler, repeated information, marketing claims, and vague qualifiers. Use simple
words. Add headings, lists, or tables only when they help readers find or compare
information. Preserve technical accuracy when shortening text.

When discussing compliance, describe the prose as based on ASD-STE100
principles. Do not claim full compliance without checking the text against the
complete standard.
