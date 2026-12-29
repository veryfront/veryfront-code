import "#veryfront/schemas/_test-setup.ts";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  assertEquals,
  assertExists,
  assertInstanceOf,
  assertRejects,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { withCwd } from "#veryfront/testing/cwd.ts";
import { makeTempDirWithOptions } from "#veryfront/testing/deno-compat.ts";
import { clearProjectAgentRuntimeRegistries } from "../../../src/agent/project/agent-runtime.ts";
import { _resetEnvironmentConfig } from "#veryfront/config/environment-config.ts";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import { VeryfrontError } from "veryfront/errors";
import type { CreateScheduleRunFromSourceResult, VeryfrontRunsClient } from "veryfront/runs";
import type { ScheduleDefinition } from "veryfront/schedule";
import { cliLogger, isQuiet, setQuietMode } from "#cli/utils";
import { parseCliArgs } from "../../shared/args.ts";
import { setJsonMode } from "../../shared/json-output.ts";
import type { ParsedArgs } from "../../shared/types.ts";
import { scheduleHelp } from "./command-help.ts";
import {
  createLocalScheduleTimeout,
  describeActivatedSchedule,
  formatRemoteScheduleRunOutput,
  handleScheduleCommand,
  normalizeLocalScheduleInput,
  type RemoteScheduleRun,
  resolveRemoteScheduleTarget,
  toScheduleAgentOptions,
  waitForRemoteScheduleRun,
} from "./handler.ts";

const originalExit = Deno.exit;
const originalConsoleLog = console.log;
const environmentNames = [
  "VERYFRONT_API_URL",
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_PROJECT_SLUG",
  "XDG_CONFIG_HOME",
] as const;
const originalEnvironment = Object.fromEntries(
  environmentNames.map((name) => [name, Deno.env.get(name)]),
) as Record<(typeof environmentNames)[number], string | undefined>;

const projectId = "22222222-2222-4222-8222-222222222222";
const scheduleId = "33333333-3333-4333-8333-333333333333";
const runId = "run_11111111-1111-4111-8111-111111111111";
const TEST_PUBLIC_API_ORIGIN = "https://93.184.216.34";

class ExitSentinel extends Error {
  constructor(readonly code: number) {
    super(`exit:${code}`);
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeRun(overrides: Partial<RemoteScheduleRun> = {}): RemoteScheduleRun {
  return {
    id: runId,
    run_id: runId,
    project_id: projectId,
    target: { type: "agent", id: "job-submission-orchestrator" },
    status: "completed",
    root_run_id: runId,
    trigger: { type: "schedule", id: scheduleId },
    execution: {
      runtime: { type: "main_branch" },
      timeout_seconds: 1800,
      retry_limit: 1,
      exit_code: 0,
      duration_ms: 12_345,
    },
    input: null,
    output: {
      scanned: 1,
      succeeded: 1,
      failed: 0,
    },
    artifacts: [],
    updated_at: "2026-07-26T12:00:12.345Z",
    created_at: "2026-07-26T12:00:00.000Z",
    started_at: "2026-07-26T12:00:00.100Z",
    finished_at: "2026-07-26T12:00:12.345Z",
    ...overrides,
  };
}

/** The recorded run timeout lives in the execution group; omit it with `undefined`. */
function withTimeout(timeoutSeconds: number | undefined): Partial<RemoteScheduleRun> {
  const { timeout_seconds: _recorded, ...execution } = makeRun().execution ?? {};
  return {
    execution: timeoutSeconds === undefined
      ? execution
      : { ...execution, timeout_seconds: timeoutSeconds },
  };
}

/** A run in `status` with no `output` key at all. */
function withoutOutput(status: RemoteScheduleRun["status"]): unknown {
  const { output: _output, ...run } = makeRun({ status });
  return run;
}

function makeAcceptedScheduleRun(timeoutSeconds = 5): CreateScheduleRunFromSourceResult {
  return {
    scheduleRun: {
      run_id: runId,
      run_execution_id: runId,
      schedule_id: scheduleId,
    },
    timeoutSeconds,
    target: {
      kind: "agent",
      id: "job-submission-orchestrator",
    },
  };
}

function restoreEnvironment(): void {
  for (const name of environmentNames) {
    const value = originalEnvironment[name];
    if (value === undefined) {
      Deno.env.delete(name);
    } else {
      Deno.env.set(name, value);
    }
  }
}

describe("schedule command", () => {
  afterEach(() => {
    // deno-lint-ignore no-explicit-any
    (Deno as any).exit = originalExit;
    restoreMockFetch();
    console.log = originalConsoleLog;
    setJsonMode(false);
    restoreEnvironment();
    _resetEnvironmentConfig();
    clearProjectAgentRuntimeRegistries();
  });

  it("runs a pushed schedule without importing local runtime source", async () => {
    const canonicalId = "11111111-1111-4111-8111-111111111111";
    const resource = {
      id: canonicalId,
      project_id: "22222222-2222-4222-8222-222222222222",
      target: { type: "agent", id: "job-submission-orchestrator" },
      status: "completed",
      input: null,
      output: { scanned: 1, succeeded: 1, failed: 0 },
      execution: { duration_ms: 12_345 },
      created_at: "2026-07-26T12:00:00.000Z",
      updated_at: "2026-07-26T12:00:01.000Z",
    };
    const projectDir = await Deno.makeTempDir({ prefix: "vf-schedule-remote-" });
    const configHome = await Deno.makeTempDir({ prefix: "vf-schedule-remote-config-home-" });
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const responses = [
      jsonResponse({
        data: [{
          id: scheduleId,
          name: "Process job submissions",
          status: "active",
          target: {
            kind: "agent",
            id: "job-submission-orchestrator",
          },
          definition_source: "source",
          source_trigger_id: "process-job-submissions",
          timeout_seconds: 1800,
        }],
        source_schedules: [],
      }),
      jsonResponse({ id: resource.project_id, name: "Project", slug: "json-only-project" }),
      jsonResponse(resource, 202),
      jsonResponse(resource),
    ];
    const output: string[] = [];

    const sentinelKey = `__vfScheduleConfigExecuted_${crypto.randomUUID().replace(/-/g, "")}`;
    const globals = globalThis as unknown as Record<string, unknown>;

    try {
      await Deno.mkdir(`${projectDir}/schedules`, { recursive: true });
      // Detect execution two ways: an in-process side effect (a global the
      // module sets on evaluation) and a competing projectSlug that would win
      // over veryfront.json if the module were ever imported.
      await Deno.writeTextFile(
        `${projectDir}/veryfront.config.ts`,
        `globalThis[${JSON.stringify(sentinelKey)}] = true;\n` +
          'export default { projectSlug: "module-config-must-not-run" };\n',
      );
      await Deno.writeTextFile(
        `${projectDir}/veryfront.json`,
        JSON.stringify({
          apiUrl: TEST_PUBLIC_API_ORIGIN,
          projectSlug: "json-only-project",
        }) + "\n",
      );
      await Deno.writeTextFile(
        `${projectDir}/schedules/unrelated-broken.ts`,
        "export default nope(",
      );

      Deno.env.set("VERYFRONT_API_URL", TEST_PUBLIC_API_ORIGIN);
      Deno.env.set("VERYFRONT_API_TOKEN", "shell-token");
      Deno.env.delete("VERYFRONT_PROJECT_SLUG");
      Deno.env.set("XDG_CONFIG_HOME", configHome);
      _resetEnvironmentConfig();
      setJsonMode(true);
      console.log = (...args: unknown[]) => output.push(args.map(String).join(" "));
      installMockFetch(
        (async (
          input: string | URL | Request,
          init?: RequestInit,
        ) => {
          const url = typeof input === "string"
            ? input
            : input instanceof URL
            ? input.toString()
            : input.url;
          requests.push({ url, init });
          const response = responses.shift();
          if (!response) throw new Error(`Unexpected request: ${url}`);
          return response;
        }) as typeof fetch,
      );
      // deno-lint-ignore no-explicit-any
      (Deno as any).exit = (code = 0) => {
        throw new ExitSentinel(code);
      };

      let exitCode: number | undefined;
      try {
        await handleScheduleCommand({
          _: ["schedule", "run", "process-job-submissions"],
          "project-dir": projectDir,
          remote: true,
          json: true,
        } as ParsedArgs);
      } catch (error) {
        if (!(error instanceof ExitSentinel)) throw error;
        exitCode = error.code;
      }

      assertEquals(exitCode, 0);
      assertEquals(
        sentinelKey in globals,
        false,
        "remote schedule run must not execute local veryfront.config.ts",
      );
      assertEquals(requests.map((request) => request.url), [
        `${TEST_PUBLIC_API_ORIGIN}/projects/json-only-project/schedules?status=active&source_trigger_id=process-job-submissions`,
        `${TEST_PUBLIC_API_ORIGIN}/projects/json-only-project`,
        `${TEST_PUBLIC_API_ORIGIN}/runs`,
        `${TEST_PUBLIC_API_ORIGIN}/runs/${canonicalId}`,
      ]);
      assertEquals(
        requests.map((request) => new Headers(request.init?.headers).get("Authorization")),
        [
          "Bearer shell-token",
          "Bearer shell-token",
          "Bearer shell-token",
          "Bearer shell-token",
        ],
      );
      const createRunBody = JSON.parse(String(requests[2]?.init?.body));
      assertEquals(createRunBody, {
        project_id: resource.project_id,
        source: { type: "schedule", id: scheduleId },
        title: "Process job submissions",
      });
      assertEquals(typeof new Headers(requests[2]?.init?.headers).get("Idempotency-Key"), "string");
      assertEquals(JSON.parse(output.at(-1) ?? "{}"), {
        success: true,
        command: "schedule",
        data: {
          command: "schedule",
          triggerId: "process-job-submissions",
          target: { kind: "agent", id: "job-submission-orchestrator" },
          output: {
            runId: canonicalId,
            status: "completed",
            result: {
              scanned: 1,
              succeeded: 1,
              failed: 0,
            },
          },
          durationMs: 12_345,
        },
      });
    } finally {
      delete globals[sentinelKey];
      await stopEsbuild();
      await Deno.remove(projectDir, { recursive: true });
      await Deno.remove(configHome, { recursive: true });
    }
  });

  async function assertActivationJson(
    materializedId: string | null | undefined,
    expected: { created?: boolean },
  ) {
    const projectDir = await makeTempDirWithOptions({ prefix: "vf-schedule-activate-" });
    const configHome = await makeTempDirWithOptions({
      prefix: "vf-schedule-activate-config-home-",
    });
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const responses = [
      jsonResponse({
        data: [{
          id: "weekday-digest",
          name: "Weekday digest",
          description: null,
          target: { kind: "agent", id: "assistant" },
          schedule: "0 9 * * 1-5",
          timezone: "UTC",
          runtime_target_kind: "main_branch",
          runtime_target_environment_id: null,
          runtime_target_branch_id: null,
          config: { prompt: "Write the digest." },
          timeout_seconds: 300,
          backoff_limit: 3,
          concurrency_policy: "Forbid",
          max_runs: null,
          definition_source: "source",
          source_trigger_id: "weekday-digest",
          source_path: "schedules/weekday-digest.ts",
          source_hash: "source-hash",
          materialized_schedule_id: materializedId,
        }],
        diagnostics: [],
      }),
      jsonResponse({
        schedule: {
          id: scheduleId,
          name: "Weekday digest",
          status: "active",
          target: { kind: "agent", id: "assistant" },
          definition_source: "source",
          source_trigger_id: "weekday-digest",
          timeout_seconds: 300,
        },
      }, materializedId === scheduleId ? 200 : 201),
    ];
    const output: string[] = [];
    const sentinelKey = `__vfScheduleConfigExecuted_${crypto.randomUUID().replace(/-/g, "")}`;
    const globals = globalThis as unknown as Record<string, unknown>;

    try {
      await Deno.writeTextFile(
        `${projectDir}/veryfront.config.ts`,
        `globalThis[${JSON.stringify(sentinelKey)}] = true;\nexport default {};\n`,
      );
      await Deno.writeTextFile(
        `${projectDir}/veryfront.json`,
        JSON.stringify({
          apiUrl: TEST_PUBLIC_API_ORIGIN,
          projectSlug: "json-only-project",
        }) + "\n",
      );
      Deno.env.set("VERYFRONT_API_URL", TEST_PUBLIC_API_ORIGIN);
      Deno.env.set("VERYFRONT_API_TOKEN", "shell-token");
      Deno.env.delete("VERYFRONT_PROJECT_SLUG");
      Deno.env.set("XDG_CONFIG_HOME", configHome);
      _resetEnvironmentConfig();
      setJsonMode(true);
      console.log = (...args: unknown[]) => output.push(args.map(String).join(" "));
      installMockFetch(
        (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string"
            ? input
            : input instanceof URL
            ? input.toString()
            : input.url;
          requests.push({ url, init });
          const response = responses.shift();
          if (!response) throw new Error(`Unexpected request: ${url}`);
          return response;
        }) as typeof fetch,
      );

      await handleScheduleCommand({
        _: ["schedule", "activate", "weekday-digest"],
        "project-dir": projectDir,
        json: true,
      } as ParsedArgs);

      assertEquals(
        sentinelKey in globals,
        false,
        "activation must not execute veryfront.config.ts",
      );
      assertEquals(requests.map((request) => `${request.init?.method ?? "GET"} ${request.url}`), [
        `GET ${TEST_PUBLIC_API_ORIGIN}/projects/json-only-project/source-schedules`,
        `POST ${TEST_PUBLIC_API_ORIGIN}/projects/json-only-project/schedules`,
      ]);
      assertEquals(JSON.parse(output.at(-1) ?? "{}"), {
        success: true,
        command: "schedule",
        data: {
          action: "activate",
          schedules: [{
            scheduleId,
            sourceTriggerId: "weekday-digest",
            name: "Weekday digest",
            status: "active",
            ...expected,
          }],
        },
      });
    } finally {
      delete globals[sentinelKey];
      await Deno.remove(projectDir, { recursive: true });
      await Deno.remove(configHome, { recursive: true });
    }
  }

  it("activates a pushed schedule without importing local runtime source", async () => {
    await assertActivationJson(undefined, {});
  });

  it("reports a new schedule in activation JSON", async () => {
    await assertActivationJson(null, { created: true });
  });

  it("reports a reused schedule in activation JSON", async () => {
    await assertActivationJson(scheduleId, { created: false });
  });

  const stored = {
    id: scheduleId,
    source_trigger_id: "weekday-digest",
    definition_source: "source",
    runtime_target_kind: "main_branch",
    status: "active",
  };
  const schedulesUrl = `${TEST_PUBLIC_API_ORIGIN}/projects/test-project/schedules`;
  const lookup =
    `GET ${schedulesUrl}?runtime_target_kind=main_branch&limit=200&source_trigger_id=weekday-digest`;

  async function statusCommand(
    action: string,
    responses: unknown[],
    {
      id = "weekday-digest",
      json = false,
      yes = false,
      cursor = undefined as string | undefined,
      flags = [] as string[],
    } = {},
  ) {
    const dir = await makeTempDirWithOptions({ prefix: "vf-schedule-status-" });
    const requests: string[] = [];
    const output: string[] = [];
    const stdout: string[] = [];
    const info = cliLogger.info;
    try {
      await Deno.writeTextFile(
        `${dir}/veryfront.config.ts`,
        'throw new Error("local config executed");',
      );
      Deno.env.set("VERYFRONT_API_URL", TEST_PUBLIC_API_ORIGIN);
      Deno.env.set("VERYFRONT_API_TOKEN", "shell-token");
      Deno.env.set("VERYFRONT_PROJECT_SLUG", "test-project");
      Deno.env.set("XDG_CONFIG_HOME", dir);
      _resetEnvironmentConfig();
      setJsonMode(json);
      console.log = (...args: unknown[]) => {
        const line = args.map(String).join(" ");
        stdout.push(line);
        output.push(line);
      };
      cliLogger.info = (message) => output.push(String(message));
      installMockFetch(
        (async (input: string | URL | Request, init?: RequestInit) => {
          const request = new Request(input, init);
          const body = await request.text();
          requests.push(`${request.method} ${request.url}${body ? " " + body : ""}`);
          if (!responses.length) throw new Error("Unexpected request");
          const response = responses.shift();
          if (response instanceof Error) throw response;
          return response instanceof Response ? response : jsonResponse(response);
        }) as typeof fetch,
      );
      const args = {
        ...parseCliArgs(["schedule", action, id, ...flags]),
        json,
        yes,
        ...(cursor === undefined ? {} : { cursor }),
      };
      if (action === "runs") {
        await withCwd(dir, () => handleScheduleCommand(args));
      } else {
        await handleScheduleCommand({ ...args, "project-dir": dir });
      }
      return { requests, output, stdout };
    } finally {
      cliLogger.info = info;
      await Deno.remove(dir, { recursive: true });
    }
  }

  const detail = {
    ...stored,
    next_run_at: "2026-12-29T08:00:00.000Z",
    name: "Weekday digest",
    cron: "0 9 * * 1-5",
    timezone: "Europe/Berlin",
    runtime_target: { kind: "main_branch", environment_id: null, branch_id: null },
    concurrency: { policy: "Forbid" },
    health_status: { state: "healthy", last_run_at: null },
  };

  for (
    const [flag, field, value] of [
      ["--name", "name", "Updated digest"],
      ["--cron", "schedule", "0 8 * * *"],
      ["--timezone", "timezone", "UTC"],
    ]
  ) {
    it(`updates only ${field} in one request`, async () => {
      const result = await statusCommand("update", [detail], {
        id: scheduleId,
        flags: [flag!, value!],
        json: true,
      });
      assertEquals(result.requests, [
        `PATCH ${schedulesUrl}/${scheduleId} ${JSON.stringify({ [field!]: value })}`,
      ]);
      assertEquals(JSON.parse(result.output.join("\n")), {
        success: true,
        command: "schedule",
        data: detail,
      });
    });
  }

  it("updates all three fields together and prints schedule details", async () => {
    const updated = { ...detail, name: "Morning", cron: "0 8 * * *", timezone: "UTC" };
    const result = await statusCommand("update", [updated], {
      id: scheduleId,
      flags: ["--name", "Morning", "--cron", "0 8 * * *", "--timezone", "UTC"],
    });
    assertEquals(result.requests, [
      `PATCH ${schedulesUrl}/${scheduleId} {"name":"Morning","schedule":"0 8 * * *","timezone":"UTC"}`,
    ]);
    assertEquals(result.output.slice(0, 3), [
      `Morning (${scheduleId})`,
      "Cron: 0 8 * * *",
      "Timezone: UTC",
    ]);
  });

  it("resolves a source ID before updating it", async () => {
    const result = await statusCommand("update", [
      { data: [stored], page_info: { next: null } },
      detail,
    ], { flags: ["--name", "Morning"] });
    assertEquals(result.requests, [
      lookup,
      `PATCH ${schedulesUrl}/${scheduleId} {"name":"Morning"}`,
    ]);
  });

  it("rejects updates without flags before any request", async () => {
    await assertRejects(
      () => statusCommand("update", [], { id: scheduleId }),
      VeryfrontError,
      "Provide at least one of --name, --cron, or --timezone.",
    );
  });

  for (const flag of ["--name", "--cron", "--timezone"]) {
    it(`rejects a missing ${flag} value before any request`, async () => {
      await assertRejects(
        () => statusCommand("update", [], { id: scheduleId, flags: [flag] }),
        VeryfrontError,
        flag,
      );
    });
  }

  for (const action of ["get", "pause", "resume", "run", "activate", "list", "delete"]) {
    it(`rejects update flags on ${action} before any request`, async () => {
      await assertRejects(
        () => statusCommand(action, [], { flags: ["--name", "Morning"] }),
        VeryfrontError,
        "only supported by schedule update",
      );
    });
  }

  it("rejects malformed or mismatched update responses", async () => {
    for (const response of [null, {}, { ...detail, id: projectId }]) {
      await assertRejects(
        () => statusCommand("update", [response], { id: scheduleId, flags: ["--name", "Morning"] }),
        VeryfrontError,
        "Could not confirm the update",
      );
    }
  });

  it("refuses to update a deleting source schedule before PATCH", async () => {
    await assertRejects(
      () =>
        statusCommand("update", [
          { data: [{ ...stored, status: "deleting" }], page_info: { next: null } },
        ], { flags: ["--name", "Morning"] }),
      VeryfrontError,
      'Schedule "weekday-digest" is being deleted. You cannot update it.',
    );
  });

  it("classifies update 404s for both stored and source IDs", async () => {
    for (const id of [scheduleId, "weekday-digest"]) {
      const responses = id === scheduleId ? [] : [
        { data: [stored], page_info: { next: null } },
      ];
      const error = await assertRejects(
        () =>
          statusCommand("update", [...responses, jsonResponse({}, 404)], {
            id,
            flags: ["--name", "Morning"],
          }),
        VeryfrontError,
        `Schedule "${id}" not found`,
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "resource-not-found");
    }
  });

  it("explains how to confirm an update with an unreadable response", async () => {
    for (const response of [new Response("<html>"), jsonResponse({})]) {
      const error = await assertRejects(
        () =>
          statusCommand("update", [response], {
            id: scheduleId,
            flags: ["--name", "Morning"],
          }),
        VeryfrontError,
        `Could not confirm the update of schedule "${scheduleId}". Run \`veryfront schedule get ${scheduleId}\` to check it.`,
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "api-client-error");
    }
  });

  it("preserves the API problem detail when an update is refused", async () => {
    await assertRejects(
      () =>
        statusCommand("update", [jsonResponse({ detail: "Invalid cron expression" }, 422)], {
          id: scheduleId,
          flags: ["--cron", "invalid"],
        }),
      Error,
      "Invalid cron expression",
    );
  });

  it("shows the runtime destination and omits a null timezone warning for a stored UUID", async () => {
    const result = await statusCommand("get", [{
      ...detail,
      timezone_warning: null,
      definition_source: "manual",
      source_trigger_id: null,
      runtime_target_kind: "environment",
      runtime_target: { kind: "environment", environment_id: projectId, branch_id: null },
    }], { id: scheduleId });
    assertEquals(result.requests, [`GET ${schedulesUrl}/${scheduleId}`]);
    assertEquals(result.output, [
      `Weekday digest (${scheduleId})`,
      "Cron: 0 9 * * 1-5",
      "Timezone: Europe/Berlin",
      `Runtime target: environment ${projectId}`,
      "Concurrency: Forbid",
      "Health: healthy",
      "Status: active",
      "Next run: 2026-12-29T08:00:00.000Z",
    ]);
  });

  const pausedDetail = {
    ...detail,
    status: "paused",
    next_run_at: null,
    timezone_warning: "\x1b[31mUnsupported timezone\x1b[0m",
    paused_reason: "\x1b[31mToo many failures\x1b[0m",
    last_failure_at: "2026-12-29T07:00:00.000Z",
    last_failure_code: "\x1b[31mRUN_TIMEOUT\x1b[0m",
    last_successful_at: "2026-12-28T07:00:00.000Z",
  };

  for (const action of ["get", "update"]) {
    it(`sanitizes warnings, pause reasons and failures in schedule ${action}`, async () => {
      const result = await statusCommand(action, [pausedDetail], {
        id: scheduleId,
        flags: action === "update" ? ["--name", pausedDetail.name] : [],
      });
      assertEquals(result.output.filter((line) => line.startsWith("Timezone warning:")), [
        "Timezone warning: Unsupported timezone",
      ]);
      assertEquals(result.output.slice(-2), [
        "Paused: Too many failures",
        "Last failure: 2026-12-29T07:00:00.000Z (RUN_TIMEOUT)",
      ]);
    });
  }

  it("shows the failure time alone when the code and last success are absent", async () => {
    const failure = {
      ...detail,
      last_failure_at: "2026-12-29T07:00:00.000Z",
      last_failure_code: null,
    };
    const noCode = await statusCommand("get", [failure], { id: scheduleId });
    assertEquals(noCode.output.slice(-1), ["Last failure: 2026-12-29T07:00:00.000Z"]);
  });

  for (const success of ["2026-12-29T07:00:00.000Z", "2026-12-29T08:00:00.000Z"]) {
    it(`omits a blank reason and a failure no newer than the success at ${success}`, async () => {
      const result = await statusCommand("get", [{
        ...pausedDetail,
        paused_reason: "  ",
        last_successful_at: success,
      }], { id: scheduleId });
      assertEquals(result.output.some((line) => /^(Paused|Last failure):/.test(line)), false);
    });
  }

  it("prints neither line for a healthy schedule", async () => {
    const result = await statusCommand("get", [{
      ...detail,
      paused_reason: null,
      last_failure_at: null,
      last_failure_code: null,
    }], { id: scheduleId });
    assertEquals(result.output.length, 8);
  });

  it("shows a paused schedule with no next run", async () => {
    const result = await statusCommand("get", [{
      ...detail,
      status: "paused",
      next_run_at: null,
    }], { id: scheduleId });
    assertEquals(result.output, [
      `Weekday digest (${scheduleId})`,
      "Cron: 0 9 * * 1-5",
      "Timezone: Europe/Berlin",
      "Runtime target: main_branch",
      "Concurrency: Forbid",
      "Health: healthy",
      "Status: paused",
      "Next run: none",
    ]);
  });

  for (const status of ["active", "paused"] as const) {
    it(`preserves the original ${status} schedule in JSON output`, async () => {
      const schedule = {
        ...(status === "paused" ? pausedDetail : detail),
        status,
        extra: { retained: true },
      };
      const result = await statusCommand("get", [schedule], { id: scheduleId, json: true });
      assertEquals(result.output.map((line) => JSON.parse(line)), [{
        success: true,
        command: "schedule",
        data: schedule,
      }]);
    });
  }

  it("shows a preview branch and sanitizes terminal output for a stored UUID", async () => {
    const id = "abcd1234-3333-4333-8333-333333333333";
    const result = await statusCommand("get", [{
      ...detail,
      id,
      name: "\x1b[31mDigest\x1b[0m",
      runtime_target_kind: "preview_branch",
      runtime_target: { kind: "preview_branch", branch_id: projectId, environment_id: null },
    }], { id: id.toUpperCase() });
    assertEquals(result.requests, [`GET ${schedulesUrl}/${id}`]);
    assertEquals(result.output[0], `Digest (${id})`);
    assertEquals(result.output[3], `Runtime target: preview_branch ${projectId}`);
  });

  it("resolves a source ID and returns the original schedule in the JSON envelope", async () => {
    const schedule = { ...detail, status: "deleting", extra: { retained: true } };
    const result = await statusCommand("get", [
      { data: [schedule], page_info: { next: null } },
      schedule,
    ], { json: true });
    assertEquals(result.requests, [lookup, `GET ${schedulesUrl}/${scheduleId}`]);
    assertEquals(result.output.map((line) => JSON.parse(line)), [{
      success: true,
      command: "schedule",
      data: schedule,
    }]);
  });

  it("reports missing schedules for empty lookups and detail 404s", async () => {
    const page = { data: [stored], page_info: { next: null } };
    for (
      const [id, responses] of [
        ["weekday-digest", [{ data: [], page_info: { next: null } }]],
        ["weekday-digest", [page, jsonResponse({}, 404)]],
        [scheduleId, [jsonResponse({}, 404)]],
      ] as const
    ) {
      const error = await assertRejects(
        () => statusCommand("get", [...responses], { id }),
        VeryfrontError,
        `Schedule "${id}" not found`,
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "resource-not-found");
    }
  });

  it("keeps a detail refusal distinct from a missing schedule", async () => {
    await assertRejects(
      () =>
        statusCommand("get", [jsonResponse({ detail: "Access denied" }, 403)], { id: scheduleId }),
      Error,
      "Access denied",
    );
  });

  it("rejects malformed or mismatched schedule details", async () => {
    for (
      const response of [
        null,
        new Response("{"),
        { ...detail, id: projectId },
        {
          ...detail,
          health_status: null,
        },
        { ...detail, status: undefined },
        { ...detail, status: 42 },
        {
          ...detail,
          next_run_at: undefined,
        },
        { ...detail, next_run_at: 42 },
      ]
    ) {
      await assertRejects(
        () => statusCommand("get", [response], { id: scheduleId }),
        VeryfrontError,
        `Could not read schedule "${scheduleId}".`,
      );
    }
  });

  const runsUrl =
    `${TEST_PUBLIC_API_ORIGIN}/projects/test-project/runs?schedule_id=${scheduleId}&trigger_type=schedule&trigger_id=${scheduleId}`;

  it("prints scheduled agent, task and workflow runs without following the next page", async () => {
    const result = await statusCommand("runs", [
      { data: [stored], page_info: { next: null } },
      {
        data: [
          {
            run_id: runId,
            target: { type: "agent" },
            status: "completed",
            started_at: "2026-12-28T10:00:00Z",
          },
          { run_id: "run_task", target: { type: "task" }, status: "pending" },
          {
            run_id: "run_workflow",
            target: { type: "workflow" },
            status: "running",
            started_at: "2026-12-28T09:00:00Z",
          },
        ],
        page_info: { next: "another-page" },
      },
    ]);
    assertEquals(result.requests, [
      lookup,
      `GET ${runsUrl}`,
    ]);
    assertEquals(result.output, [
      `2026-12-28T10:00:00Z  completed  ${runId}`,
      "not started  pending  run_task",
      "2026-12-28T09:00:00Z  running  run_workflow",
      "veryfront schedule runs weekday-digest --cursor another-page",
    ]);
  });

  it("reads the next page with the printed status and limit filters", async () => {
    const schedulePage = { data: [stored], page_info: { next: null } };
    const first = await statusCommand("runs", [
      schedulePage,
      { data: [{ run_id: "run_first", status: "failed" }], page_info: { next: "page-two" } },
    ], { flags: ["-d", ".", "--status", "failed", "--status", "cancelled", "--limit", "1"] });
    // A logger prefix would make the copied line invalid in a shell.
    const command = first.stdout.at(-1);
    assertExists(command);
    assertEquals(first.output.at(-1), command);
    assertEquals(
      command,
      "veryfront schedule runs weekday-digest --cursor page-two --status failed,cancelled --limit 1 --dir .",
    );

    const [, , action, id, ...flags] = command.split(" ");
    assertExists(action);
    assertExists(id);
    const second = await statusCommand(action, [
      schedulePage,
      { data: [{ run_id: "run_second", status: "cancelled" }], page_info: { next: null } },
    ], { id, flags });
    assertEquals(second.requests, [
      lookup,
      `GET ${runsUrl}&cursor=page-two&status=failed&status=cancelled&limit=1`,
    ]);
    assertEquals(second.output, ["not started  cancelled  run_second"]);
  });

  for (const flag of ["--dir", "-d", "--project-dir"]) {
    it(`keeps the explicit ${flag} directory in the next-page command`, async () => {
      const result = await statusCommand("runs", [
        { data: [stored], page_info: { next: null } },
        { data: [], page_info: { next: "page-two" } },
      ], { flags: [flag, "project files", "--limit", "3"] });
      assertEquals(
        result.stdout.at(-1),
        "veryfront schedule runs weekday-digest --cursor page-two --limit 3 --dir 'project files'",
      );
    });
  }

  it("suppresses the next-page command in quiet mode", async () => {
    const quiet = isQuiet();
    try {
      setQuietMode(true);
      const result = await statusCommand("runs", [
        { data: [stored], page_info: { next: null } },
        { data: [{ run_id: "run_first", status: "failed" }], page_info: { next: "page-two" } },
      ]);
      assertEquals(result.stdout, []);
    } finally {
      setQuietMode(quiet);
    }
  });

  it("quotes shell punctuation and keeps a leading dash in the cursor value", async () => {
    const result = await statusCommand("runs", [
      { data: [stored], page_info: { next: null } },
      { data: [], page_info: { next: "-page+/=?&'x" } },
    ]);
    assertEquals(
      result.output.at(-1),
      "veryfront schedule runs weekday-digest --cursor='-page+/=?&'\\''x'",
    );
  });

  for (const json of [false, true]) {
    it(`passes the runs cursor in ${json ? "JSON" : "readable"} output`, async () => {
      const page = {
        data: [{ run_id: runId, status: "completed", started_at: null }],
        page_info: { next: null },
      };
      const result = await statusCommand("runs", [
        { data: [stored], page_info: { next: null } },
        page,
      ], { json, cursor: "page+/=?&" });
      assertEquals(result.requests, [
        lookup,
        `GET ${runsUrl}&cursor=page%2B%2F%3D%3F%26`,
      ]);
      if (json) {
        assertEquals(result.output.map((line) => JSON.parse(line)), [{
          success: true,
          command: "schedule",
          data: page,
        }]);
      } else {
        assertEquals(result.output, [`not started  completed  ${runId}`]);
      }
    });
  }

  it("filters by run status without changing the schedule lookup or trigger filters", async () => {
    const result = await statusCommand("runs", [
      { data: [stored], page_info: { next: null } },
      { data: [], page_info: { next: null } },
    ], { flags: ["--status", "failed"] });
    assertEquals(result.requests, [lookup, `GET ${runsUrl}&status=failed`]);
    assertEquals(result.output, [
      'No recent runs found for schedule "weekday-digest" with --status failed.',
    ]);
  });

  for (
    const flags of [
      ["--status", "failed,cancelled"],
      ["--status", "failed", "--status=cancelled"],
      ["--status", "failed, cancelled", "--status", "failed"],
    ]
  ) {
    it(`combines ${flags.join(" ")} with a cursor and preserves the JSON page`, async () => {
      const page = {
        data: [{ run_id: runId, status: "failed", target: { type: "task" } }],
        page_info: { next: "another-page" },
      };
      const result = await statusCommand("runs", [
        { data: [stored], page_info: { next: null } },
        page,
      ], { json: true, cursor: "a+b", flags });
      assertEquals(result.requests, [
        lookup,
        `GET ${runsUrl}&cursor=a%2Bb&status=failed&status=cancelled`,
      ]);
      assertEquals(result.output.map((line) => JSON.parse(line)), [{
        success: true,
        command: "schedule",
        data: page,
      }]);
    });
  }

  for (const limit of [1, 5, 100]) {
    it(`passes --limit ${limit} alongside status and cursor filters`, async () => {
      const result = await statusCommand("runs", [
        { data: [stored], page_info: { next: null } },
        { data: [], page_info: { next: null } },
      ], { flags: ["--limit", String(limit), "--status", "failed", "--cursor", "a+b"] });
      assertEquals(result.requests, [
        lookup,
        `GET ${runsUrl}&cursor=a%2Bb&status=failed&limit=${limit}`,
      ]);
    });
  }

  it("rejects invalid limits before looking up the schedule", async () => {
    for (
      const flags of [
        ["--limit", "0"],
        ["--limit", "101"],
        ["--limit", "500"],
        ["--limit", "nope"],
        ["--limit", "1.5"],
        ["--limit", "-1"],
        ["--limit"],
        ["--limit="],
      ]
    ) {
      const error = await assertRejects(
        () => statusCommand("runs", [], { flags }),
        VeryfrontError,
        `Invalid --limit ${
          JSON.stringify(flags[1] ?? (flags[0] === "--limit=" ? "" : "true"))
        }. Use a whole number from 1 to 100.`,
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "invalid-argument");
    }
  });

  it("refuses --limit outside the runs action", async () => {
    for (
      const action of ["list", "get", "update", "run", "activate", "pause", "resume", "delete"]
    ) {
      const error = await assertRejects(
        () => statusCommand(action, [], { flags: ["--limit", "5"] }),
        VeryfrontError,
        "--limit is only supported by schedule runs",
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "invalid-argument");
    }
  });

  it("documents the runs page size limit", () => {
    assertEquals(scheduleHelp.options?.some((option) => option.flag === "--limit <n>"), true);
    assertEquals(
      scheduleHelp.examples?.includes("veryfront schedule runs daily-triage --limit 5"),
      true,
    );
  });

  it("rejects unknown and missing status values before looking up the schedule", async () => {
    for (
      const [flags, rejected] of [
        [["--status", "failed,done"], "done"],
        [["--status", "failed,unknown"], "unknown"],
        [["--status", "unknown", "--status", "failed"], "unknown"],
        [["--status", "failed", "--status", "done"], "done"],
        [["--status", "failed,"], ""],
        [["--status"], "true"],
        [["--status="], ""],
      ] as const
    ) {
      await assertRejects(
        () => statusCommand("runs", [], { flags: [...flags] }),
        VeryfrontError,
        `Invalid --status ${
          JSON.stringify(rejected)
        }. Choose from pending, running, waiting, completed, failed, cancelled.`,
      );
    }
  });

  it("refuses --status outside the runs action", async () => {
    for (const action of ["list", "get", "run", "activate", "pause", "resume", "delete"]) {
      await assertRejects(
        () => statusCommand(action, [], { flags: ["--status", "failed"] }),
        Error,
        "--status is only supported by schedule runs",
      );
    }
  });

  it("documents the runs status filter", () => {
    assertEquals(scheduleHelp.options?.some((option) => option.flag.startsWith("--status ")), true);
    assertEquals(
      scheduleHelp.examples?.includes("veryfront schedule runs daily-triage --status failed"),
      true,
    );
  });

  it("refuses an empty or whitespace-only runs cursor before making requests", async () => {
    for (const cursor of ["", "   "]) {
      await assertRejects(
        () => statusCommand("runs", [], { cursor }),
        Error,
        "Option --cursor requires a value.",
      );
    }
  });

  it("refuses a cursor outside the runs action", async () => {
    for (const action of ["list", "get", "run", "activate", "pause", "resume", "delete"]) {
      await assertRejects(
        () => statusCommand(action, [], { cursor: "next-page" }),
        Error,
        "--cursor is only supported by schedule runs",
      );
    }
  });

  it("reports no recent runs", async () => {
    const result = await statusCommand("runs", [
      { data: [stored], page_info: { next: null } },
      { data: [], page_info: { next: null } },
    ]);
    assertEquals(result.output, ['No recent runs found for schedule "weekday-digest".']);
  });

  it("does not infer never ran from an empty run page", async () => {
    for (const next of [null, "next-page"]) {
      const result = await statusCommand("runs", [
        {
          data: [{ ...stored, health_status: { last_run_at: "2026-12-28T10:00:00Z" } }],
          page_info: { next: null },
        },
        { data: [], page_info: { next } },
      ]);
      assertEquals(result.output, [
        'No recent runs found for schedule "weekday-digest".',
        ...(next ? ["veryfront schedule runs weekday-digest --cursor next-page"] : []),
      ]);
    }
  });

  it("returns the original project runs page in the JSON envelope", async () => {
    const page = {
      data: [{ run_id: runId, status: "completed", started_at: null, extra: "retained" }],
      page_info: { next: "next-page" },
    };
    const result = await statusCommand("runs", [
      { data: [stored], page_info: { next: null } },
      page,
    ], { json: true });
    assertEquals(result.output.map((line) => JSON.parse(line)), [{
      success: true,
      command: "schedule",
      data: page,
    }]);
  });

  it("rejects malformed run history with a readable error", async () => {
    for (const page of [null, {}, { data: [{}], page_info: { next: null } }]) {
      await assertRejects(
        () =>
          statusCommand("runs", [
            { data: [stored], page_info: { next: null } },
            page,
          ]),
        VeryfrontError,
        'Could not read the run history for "weekday-digest".',
      );
    }
  });

  it("preserves a refusal from the run history endpoint", async () => {
    await assertRejects(
      () =>
        statusCommand("runs", [
          { data: [stored], page_info: { next: null } },
          jsonResponse({ detail: "Access denied" }, 403),
        ]),
      Error,
      "Access denied",
    );
  });

  it("neutralizes terminal controls in human run history", async () => {
    const result = await statusCommand("runs", [
      { data: [stored], page_info: { next: null } },
      {
        data: [{ run_id: "run_1\u001b[31m", status: "completed", started_at: null }],
        page_info: { next: null },
      },
    ]);
    assertEquals(result.output, ["not started  completed  run_1"]);
  });

  it("reports an unknown source schedule before requesting runs", async () => {
    await assertRejects(
      () => statusCommand("runs", [{ data: [], page_info: { next: null } }]),
      VeryfrontError,
      'Schedule "weekday-digest" not found on the main branch.',
    );
  });

  it("pauses only the stored main-branch source schedule and prints its status", async () => {
    const result = await statusCommand("pause", [
      { data: [{ ...stored, status: "deleting" }], page_info: { next: "next" } },
      {
        data: [stored, { ...stored, id: projectId, runtime_target_kind: "preview_branch" }],
        page_info: { next: null },
      },
      { ...stored, status: "paused" },
    ]);
    assertEquals(result.requests, [
      lookup,
      `${lookup}&cursor=next`,
      `PATCH ${schedulesUrl}/${scheduleId} {"status":"paused"}`,
    ]);
    assertEquals(result.output, ['Schedule "weekday-digest" is now paused.']);
  });

  it("resumes a paused schedule and prints just the JSON envelope", async () => {
    const result = await statusCommand("resume", [
      { data: [{ ...stored, status: "paused" }], page_info: { next: null } },
      stored,
    ], { json: true });
    assertEquals(result.requests, [
      lookup,
      `PATCH ${schedulesUrl}/${scheduleId} {"status":"active"}`,
    ]);
    assertEquals(result.output.map((line) => JSON.parse(line)), [{
      success: true,
      command: "schedule",
      data: { action: "resume", scheduleId, sourceTriggerId: "weekday-digest", status: "active" },
    }]);
  });

  it("deletes the stored main-branch schedule by UUID and reports pending cleanup", async () => {
    const result = await statusCommand("delete", [
      {
        data: [stored, { ...stored, id: projectId, runtime_target_kind: "preview_branch" }],
        page_info: { next: null },
      },
      { ok: true },
    ], { yes: true });
    assertEquals(result.requests, [lookup, `DELETE ${schedulesUrl}/${scheduleId}`]);
    assertEquals(result.output, ['Deletion accepted. Schedule "weekday-digest" is being deleted.']);
  });

  it("reports deletion in progress in a single JSON envelope", async () => {
    const result = await statusCommand("delete", [
      { data: [{ ...stored, status: "paused" }], page_info: { next: null } },
      { ok: true },
    ], { json: true, yes: true });
    assertEquals(result.requests, [lookup, `DELETE ${schedulesUrl}/${scheduleId}`]);
    assertEquals(result.output.map((line) => JSON.parse(line)), [{
      success: true,
      command: "schedule",
      data: { action: "delete", scheduleId, sourceTriggerId: "weekday-digest", status: "deleting" },
    }]);
  });

  it("requires explicit confirmation in JSON mode before sending DELETE", async () => {
    await assertRejects(
      () =>
        statusCommand("delete", [
          { data: [stored], page_info: { next: null } },
        ], { json: true }),
      VeryfrontError,
      "--yes",
    );
  });

  it("does not report acceptance without a positive acknowledgement", async () => {
    await assertRejects(
      () =>
        statusCommand("delete", [
          { data: [stored], page_info: { next: null } },
          { ok: false },
        ], { yes: true }),
      VeryfrontError,
      "Could not confirm deletion",
    );
  });

  it("refuses deletion of missing and already-deleting schedules", async () => {
    await assertRejects(
      () => statusCommand("delete", [{ data: [], page_info: { next: null } }], { yes: true }),
      VeryfrontError,
      'Schedule "weekday-digest" not found on the main branch',
    );
    await assertRejects(
      () =>
        statusCommand("delete", [
          { data: [{ ...stored, status: "deleting" }], page_info: { next: null } },
        ], { yes: true }),
      VeryfrontError,
      'Schedule "weekday-digest" is being deleted',
    );
  });

  it("does not claim success if the PATCH returns the old status", async () => {
    await assertRejects(
      () => statusCommand("pause", [{ data: [stored], page_info: { next: null } }, stored]),
      VeryfrontError,
      "Could not confirm the new status",
    );
  });

  it("reports unreadable schedule data before attempting a status change", async () => {
    for (
      const response of [
        { data: [{}], page_info: { next: null } },
        { data: [{ ...stored, id: "invalid" }], page_info: { next: null } },
        new Response("{"),
        new DOMException("Lookup timed out", "TimeoutError"),
      ]
    ) {
      await assertRejects(
        () => statusCommand("pause", [response]),
        VeryfrontError,
        'Could not read the stored schedules for "weekday-digest".',
      );
    }
  });

  it("preserves the API refusal when reading a stored schedule", async () => {
    await assertRejects(
      () => statusCommand("resume", [jsonResponse({ detail: "Access denied" }, 403)]),
      Error,
      "Access denied",
    );
  });

  it("refuses an unknown schedule without creating one", async () => {
    await assertRejects(
      () => statusCommand("pause", [{ data: [], page_info: { next: null } }]),
      VeryfrontError,
      'Schedule "weekday-digest" not found',
    );
  });

  it("refuses to resume a deleting schedule", async () => {
    await assertRejects(
      () =>
        statusCommand("resume", [
          { data: [{ ...stored, status: "deleting" }], page_info: { next: null } },
        ]),
      VeryfrontError,
      'Schedule "weekday-digest" is being deleted',
    );
  });

  it("requires a single schedule id for stored schedule commands", async () => {
    for (const action of ["get", "pause", "resume", "runs", "delete"]) {
      for (
        const args of [
          { _: ["schedule", action] },
          { _: ["schedule", action, "weekday-digest"], all: true },
          { _: ["schedule", action, "weekday-digest"], remote: true },
          { _: ["schedule", action, "weekday-digest"], input: "input.json" },
          { _: ["schedule", action], id: "weekday-digest" },
          { _: ["schedule", action, "weekday-digest", "another"] },
          { _: ["schedule", action, "weekday-digest"], id: "another" },
        ]
      ) {
        await assertRejects(
          () => handleScheduleCommand(args),
          VeryfrontError,
          `Usage: veryfront schedule ${action} <id>`,
        );
      }
    }
  });

  it("lists stored schedule commands in schedule help", () => {
    const notes = scheduleHelp.notes?.join(" ");
    assertEquals(notes?.includes("Timezone warning:"), true);
    assertEquals(notes?.includes("Paused:"), true);
    assertEquals(notes?.includes("Last failure:"), true);
    assertEquals(notes?.includes("the same --status, --limit and --dir values"), true);
    assertEquals(
      scheduleHelp.usage,
      "veryfront schedule <list|get|update|run|runs|activate|pause|resume|delete> [options]",
    );
  });

  it("tells the user what each activation status means", () => {
    const schedule = { scheduleId, sourceTriggerId: "weekday-digest", name: "Weekday digest" };
    assertEquals(
      describeActivatedSchedule({ ...schedule, status: "active", created: true }),
      'Schedule "weekday-digest" is now active.',
    );
    assertEquals(
      describeActivatedSchedule({ ...schedule, status: "active", created: false }),
      'Schedule "weekday-digest" was already active.',
    );
    assertEquals(
      describeActivatedSchedule({ ...schedule, status: "active" }),
      'Schedule "weekday-digest" is active.',
    );
    assertEquals(
      describeActivatedSchedule({ ...schedule, status: "paused", created: false }),
      'Schedule "weekday-digest" was activated before and is paused. Run `veryfront schedule resume weekday-digest` to resume it.',
    );
    assertEquals(
      describeActivatedSchedule({ ...schedule, status: "deleting", created: false }),
      'Schedule "weekday-digest" is being deleted. Run `veryfront schedule activate weekday-digest` after the deletion finishes.',
    );
  });

  it("requires exactly one of a schedule id or --all to activate", async () => {
    for (
      const args of [
        { _: ["schedule", "activate"] },
        { _: ["schedule", "activate", "weekday-digest"], all: true },
      ]
    ) {
      const error = await assertRejects(
        () => handleScheduleCommand(args as ParsedArgs),
        VeryfrontError,
      ) as VeryfrontError;
      assertEquals(error.slug, "invalid-argument");
      assertEquals(
        error.message,
        "Usage: veryfront schedule activate <id>, or veryfront schedule activate --all",
      );
    }
  });

  it("rejects local input overrides before starting a remote run", async () => {
    await assertRejects(
      () =>
        handleScheduleCommand({
          _: ["schedule", "run", "process-job-submissions"],
          remote: true,
          input: "missing.json",
        } as ParsedArgs),
      Error,
      "Remote schedule runs use the source already pushed to Veryfront and do not accept --input.",
    );
  });

  it("propagates a configured local timeout signal to the target", async () => {
    const projectDir = await Deno.makeTempDir({ prefix: "vf-schedule-local-timeout-" });
    const output: string[] = [];

    try {
      await Deno.mkdir(`${projectDir}/schedules`, { recursive: true });
      await Deno.mkdir(`${projectDir}/tasks`, { recursive: true });
      await Deno.writeTextFile(
        `${projectDir}/veryfront.config.ts`,
        "export default {};\n",
      );
      await Deno.writeTextFile(
        `${projectDir}/schedules/timed-task.ts`,
        [
          "export default {",
          '  id: "timed-task",',
          '  schedule: "0 8 * * *",',
          '  target: { kind: "task", id: "signal-aware" },',
          "  timeoutSeconds: 30,",
          "};",
          "",
        ].join("\n"),
      );
      await Deno.writeTextFile(
        `${projectDir}/tasks/signal-aware.ts`,
        [
          "export default {",
          '  name: "Signal aware",',
          "  run({ signal }) {",
          "    return { signalPresent: signal instanceof AbortSignal };",
          "  },",
          "};",
          "",
        ].join("\n"),
      );

      setJsonMode(true);
      console.log = (...args: unknown[]) => output.push(args.map(String).join(" "));
      // deno-lint-ignore no-explicit-any
      (Deno as any).exit = (code = 0) => {
        throw new ExitSentinel(code);
      };

      let exitCode: number | undefined;
      try {
        await handleScheduleCommand({
          _: ["schedule", "run", "timed-task"],
          "project-dir": projectDir,
          json: true,
        } as ParsedArgs);
      } catch (error) {
        if (!(error instanceof ExitSentinel)) throw error;
        exitCode = error.code;
      }

      assertEquals(exitCode, 0);
      assertEquals(JSON.parse(output.at(-1) ?? "{}").data.output, {
        signalPresent: true,
      });
    } finally {
      await stopEsbuild();
      await Deno.remove(projectDir, { recursive: true });
    }
  });
});

describe("remote schedule polling", () => {
  it("falls back to the pushed schedule target when the run target is unavailable", () => {
    const fallback = { kind: "agent" as const, id: "pushed-orchestrator" };
    assertEquals(
      resolveRemoteScheduleTarget(makeRun({ target: { type: "agent", id: null } }), fallback),
      fallback,
    );
    assertEquals(
      resolveRemoteScheduleTarget(
        makeRun({ target: { type: "eval", id: "unsupported" } }),
        fallback,
      ),
      fallback,
    );
    assertEquals(
      resolveRemoteScheduleTarget(
        makeRun({ target: { type: "task", id: "Invalid Target" } }),
        fallback,
      ),
      fallback,
    );
    assertEquals(
      resolveRemoteScheduleTarget(
        makeRun({ target: { type: "task", id: "x".repeat(257) } }),
        fallback,
      ),
      fallback,
    );
    assertThrows(
      () =>
        resolveRemoteScheduleTarget(
          makeRun({ target: { type: "eval", id: "unsupported" } }),
          { kind: "task", id: "Invalid Target" } as never,
        ),
      Error,
      "Remote schedule returned an invalid target.",
    );
  });

  it("preserves fallback conversation addressing when the run target matches", () => {
    const fallback = {
      kind: "agent" as const,
      id: "job-submission-orchestrator",
      conversationMode: "create_new" as const,
    };

    assertEquals(
      resolveRemoteScheduleTarget(
        makeRun({ target: { type: "agent", id: "job-submission-orchestrator" } }),
        fallback,
      ),
      fallback,
    );
    assertEquals(
      resolveRemoteScheduleTarget(
        makeRun({ target: { type: "agent", id: "different-orchestrator" } }),
        fallback,
      ),
      { kind: "agent", id: "different-orchestrator" },
    );
  });

  it("preserves the waiting reason in caller-visible output", () => {
    assertEquals(
      formatRemoteScheduleRunOutput(
        makeRun({
          status: "waiting",
          control: { waiting: { reason: "manual_pause" } },
          output: null,
          finished_at: undefined,
        }),
      ),
      {
        runId,
        status: "waiting",
        waitingReason: "manual_pause",
        result: null,
      },
    );
  });

  it("uses the accepted cloud schedule timeout instead of the local definition", async () => {
    const runs = [
      makeRun({
        status: "pending",
        output: null,
        finished_at: undefined,
        ...withTimeout(undefined),
      }),
      makeRun({
        status: "running",
        output: null,
        finished_at: undefined,
        ...withTimeout(undefined),
      }),
      makeRun(withTimeout(undefined)),
    ];
    const client = {
      getRun: (requestedRunId: string) => {
        assertEquals(requestedRunId, runId);
        const run = runs.shift();
        if (!run) throw new Error("Unexpected poll");
        return Promise.resolve(run);
      },
    } satisfies Pick<VeryfrontRunsClient, "getRun">;
    let now = 0;

    const run = await waitForRemoteScheduleRun(
      client,
      makeAcceptedScheduleRun(1800),
      {
        now: () => now,
        sleep: () => {
          now += 36_000;
          return Promise.resolve();
        },
      },
    );

    assertEquals(run.status, "completed");
  });

  it("rejects invalid cloud timeout metadata before polling", async () => {
    let polls = 0;
    const client = {
      getRun: () => {
        polls++;
        return Promise.resolve(makeRun());
      },
    } satisfies Pick<VeryfrontRunsClient, "getRun">;

    for (const timeoutSeconds of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await assertRejects(
        () =>
          waitForRemoteScheduleRun(
            client,
            makeAcceptedScheduleRun(timeoutSeconds),
          ),
        Error,
        "Remote schedule returned an invalid execution timeout.",
      );
    }
    assertEquals(polls, 0);
  });

  it("does not spend the execution timeout while the remote run is queued", async () => {
    const runs = [
      makeRun({ status: "pending", output: null, finished_at: undefined, started_at: undefined }),
      makeRun({ status: "pending", output: null, finished_at: undefined, started_at: undefined }),
      makeRun({
        status: "running",
        output: null,
        finished_at: undefined,
        started_at: "1970-01-01T00:02:00.000Z",
      }),
      makeRun({
        started_at: "1970-01-01T00:02:00.000Z",
        finished_at: "1970-01-01T00:02:00.500Z",
      }),
    ];
    const client = {
      getRun: (requestedRunId: string) => {
        assertEquals(requestedRunId, runId);
        const run = runs.shift();
        if (!run) throw new Error("Unexpected poll");
        return Promise.resolve(run);
      },
    } satisfies Pick<VeryfrontRunsClient, "getRun">;
    let now = 0;

    const run = await waitForRemoteScheduleRun(client, makeAcceptedScheduleRun(1), {
      now: () => now,
      sleep: () => {
        now += 60_000;
        return Promise.resolve();
      },
    });

    assertEquals(run.status, "completed");
  });

  it("polls pending and running states until the run completes", async () => {
    const runs = [
      makeRun({ status: "pending", output: null, finished_at: undefined }),
      makeRun({ status: "running", output: null, finished_at: undefined }),
      makeRun(),
    ];
    const client = {
      getRun: () => {
        const run = runs.shift();
        if (!run) throw new Error("Unexpected poll");
        return Promise.resolve(run);
      },
    } satisfies Pick<VeryfrontRunsClient, "getRun">;
    let now = 0;

    const run = await waitForRemoteScheduleRun(client, makeAcceptedScheduleRun(), {
      now: () => now,
      sleep: (delayMs) => {
        now += delayMs;
        return Promise.resolve();
      },
    });

    assertEquals(run.status, "completed");
    assertEquals(run.output, {
      scanned: 1,
      succeeded: 1,
      failed: 0,
    });
  });

  it("returns waiting runs for caller-visible human action", async () => {
    const client = {
      getRun: () =>
        Promise.resolve(
          makeRun({
            status: "waiting",
            control: { waiting: { reason: "manual_pause" } },
            finished_at: undefined,
          }),
        ),
    } satisfies Pick<VeryfrontRunsClient, "getRun">;

    const run = await waitForRemoteScheduleRun(client, makeAcceptedScheduleRun());

    assertEquals(run.status, "waiting");
    assertEquals(run.control?.waiting?.reason, "manual_pause");
  });

  it("surfaces the recorded error from failed runs", async () => {
    const client = {
      getRun: () =>
        Promise.resolve(
          makeRun({
            status: "failed",
            error: { code: "AGENT_FAILED", message: "Hosted agent execution failed" },
          }),
        ),
    } satisfies Pick<VeryfrontRunsClient, "getRun">;

    await assertRejects(
      () => waitForRemoteScheduleRun(client, makeAcceptedScheduleRun()),
      Error,
      "Hosted agent execution failed",
    );
  });

  it("rejects a malformed run body on the first poll instead of polling it", async () => {
    const malformed: unknown[] = [
      null,
      { ...makeRun(), id: undefined },
      { ...makeRun(), id: 42 },
      { ...makeRun(), id: "33333333-3333-4333-8333-333333333333" },
      { ...makeRun(), status: undefined },
      { ...makeRun(), status: "finished" },
      { ...makeRun(), started_at: 42 },
      { ...makeRun(), execution: { timeout_seconds: "60" } },
      { ...makeRun(), execution: { ...makeRun().execution, duration_ms: -1 } },
      { ...makeRun(), execution: { ...makeRun().execution, duration_ms: 1.5 } },
      { ...makeRun(), execution: { ...makeRun().execution, duration_ms: "12" } },
      { ...makeRun(), control: "waiting" },
      { ...makeRun(), control: { waiting: { reason: 7 } } },
      withoutOutput("completed"),
      withoutOutput("waiting"),
      { ...makeRun(), status: "failed", error: "boom" },
      { ...makeRun(), status: "failed", error: { code: "AGENT_FAILED", message: 42 } },
    ];
    for (const body of malformed) {
      let polls = 0;
      let sleeps = 0;
      const client = {
        getRun: () => {
          polls += 1;
          return Promise.resolve(body as RemoteScheduleRun);
        },
      } satisfies Pick<VeryfrontRunsClient, "getRun">;

      await assertRejects(
        () =>
          waitForRemoteScheduleRun(client, makeAcceptedScheduleRun(), {
            sleep: () => {
              sleeps += 1;
              return Promise.resolve();
            },
          }),
        Error,
        "Remote schedule returned an invalid run",
      );
      assertEquals(polls, 1);
      assertEquals(sleeps, 0);
    }
  });

  it("reports cancelled runs as failures", async () => {
    const client = {
      getRun: () => Promise.resolve(makeRun({ status: "cancelled" })),
    } satisfies Pick<VeryfrontRunsClient, "getRun">;

    await assertRejects(
      () => waitForRemoteScheduleRun(client, makeAcceptedScheduleRun()),
      Error,
      `Scheduled run was cancelled: ${runId}`,
    );
  });

  it("stops polling at the remote schedule deadline", async () => {
    const client = {
      getRun: () =>
        Promise.resolve(
          makeRun({
            status: "running",
            finished_at: undefined,
            ...withTimeout(undefined),
            started_at: "1970-01-01T00:00:00.000Z",
          }),
        ),
    } satisfies Pick<VeryfrontRunsClient, "getRun">;
    let now = 0;

    await assertRejects(
      () =>
        waitForRemoteScheduleRun(client, makeAcceptedScheduleRun(1), {
          now: () => now,
          sleep: (delayMs) => {
            now += delayMs;
            return Promise.resolve();
          },
        }),
      Error,
      `Timed out waiting for scheduled run: ${runId}`,
    );
  });

  it("uses the timeout recorded on the cloud run once execution starts", async () => {
    const client = {
      getRun: () =>
        Promise.resolve(
          makeRun({
            status: "running",
            finished_at: undefined,
            ...withTimeout(1),
            started_at: "1970-01-01T00:00:00.000Z",
          }),
        ),
    } satisfies Pick<VeryfrontRunsClient, "getRun">;
    let now = 0;

    await assertRejects(
      () =>
        waitForRemoteScheduleRun(client, makeAcceptedScheduleRun(1800), {
          now: () => now,
          sleep: () => {
            now += 32_000;
            return Promise.resolve();
          },
        }),
      Error,
      `Timed out waiting for scheduled run: ${runId}`,
    );
  });

  it("falls back when the cloud run records an unsafe timeout", async () => {
    const client = {
      getRun: () =>
        Promise.resolve(
          makeRun({
            status: "running",
            finished_at: undefined,
            ...withTimeout(Number.MAX_SAFE_INTEGER + 1),
            started_at: "1970-01-01T00:00:00.000Z",
          }),
        ),
    } satisfies Pick<VeryfrontRunsClient, "getRun">;
    let now = 0;

    await assertRejects(
      () =>
        waitForRemoteScheduleRun(client, makeAcceptedScheduleRun(1), {
          now: () => now,
          sleep: () => {
            now += 32_000;
            return Promise.resolve();
          },
        }),
      Error,
      `Timed out waiting for scheduled run: ${runId}`,
    );
  });

  it("stops polling when a remote run never leaves the queue", async () => {
    const client = {
      getRun: () =>
        Promise.resolve(
          makeRun({
            status: "pending",
            output: null,
            finished_at: undefined,
            started_at: undefined,
          }),
        ),
    } satisfies Pick<VeryfrontRunsClient, "getRun">;
    let now = 0;

    await assertRejects(
      () =>
        waitForRemoteScheduleRun(client, makeAcceptedScheduleRun(1), {
          now: () => now,
          sleep: () => {
            now += 60_000;
            return Promise.resolve();
          },
        }),
      Error,
      `Timed out waiting for scheduled run to start: ${runId}`,
    );
  });
});

describe("local schedule execution boundaries", () => {
  it("requires input overrides to contain a JSON object", () => {
    const input = { queue: "priority" };
    assertEquals(normalizeLocalScheduleInput(input), input);

    for (const value of [null, "priority", 42, true, []]) {
      const error = assertThrows(
        () => normalizeLocalScheduleInput(value),
        VeryfrontError,
        "--input JSON file must contain a JSON object.",
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "invalid-argument");
    }
  });

  it("preserves long execution deadlines with bounded timer chunks", () => {
    const callbacks: Array<() => void> = [];
    const delays: number[] = [];
    const timeout = createLocalScheduleTimeout(5, {
      maxDelaySeconds: 2,
      setTimer: (callback, delayMs) => {
        callbacks.push(callback);
        delays.push(delayMs);
        return callbacks.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => {},
    });

    assertEquals(timeout.signal?.aborted, false);
    assertEquals(delays, [2_000]);

    callbacks.shift()?.();
    assertEquals(timeout.signal?.aborted, false);
    assertEquals(delays, [2_000, 2_000]);

    callbacks.shift()?.();
    assertEquals(timeout.signal?.aborted, false);
    assertEquals(delays, [2_000, 2_000, 1_000]);

    callbacks.shift()?.();
    assertEquals(timeout.signal?.aborted, true);
    assertEquals(timeout.signal?.reason instanceof DOMException, true);
    assertEquals(timeout.signal?.reason.name, "TimeoutError");
  });

  it("disposes the active execution timer after completion", () => {
    const cleared: number[] = [];
    const timeout = createLocalScheduleTimeout(30, {
      setTimer: () => 17 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: (timerId) => cleared.push(timerId as unknown as number),
    });

    timeout.dispose();
    timeout.dispose();

    assertEquals(cleared, [17]);
    assertEquals(timeout.signal?.aborted, false);
    assertEquals(createLocalScheduleTimeout(undefined).signal, undefined);
  });
});

describe("schedule/handler agent run options", () => {
  const agentSchedule = {
    id: "triage-new-cases",
    schedule: "*/10 * * * *",
    target: { kind: "agent", id: "case-triage" },
  } as const satisfies ScheduleDefinition;

  it("reads the conversation mode from the canonical target", () => {
    const error = assertThrows(
      () =>
        toScheduleAgentOptions(
          {
            ...agentSchedule,
            target: {
              kind: "agent",
              id: "case-triage",
              conversationMode: "existing",
              conversationId: "11111111-1111-4111-8111-111111111111",
            },
          },
          {},
        ),
      VeryfrontError,
      "Local scheduled agent runs cannot attach to an existing cloud conversation.",
    );
    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "invalid-argument");
  });

  it("still reads the legacy input._schedule_target conversation mode", () => {
    const error = assertThrows(
      () =>
        toScheduleAgentOptions(agentSchedule, {
          _schedule_target: {
            conversationMode: "existing",
            conversationId: "11111111-1111-4111-8111-111111111111",
          },
        }),
      VeryfrontError,
      "Local scheduled agent runs cannot attach to an existing cloud conversation.",
    );
    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "invalid-argument");
  });

  it("rejects a misspelled legacy key in an operator --input file", () => {
    const error = assertThrows(
      () =>
        toScheduleAgentOptions(agentSchedule, {
          _schedule_target: { converstionMode: "existing" },
        }),
      VeryfrontError,
      "Schedule input._schedule_target.converstionMode is not supported.",
    );
    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "invalid-argument");
  });

  it("rejects an unusable legacy conversation mode in an operator --input file", () => {
    const error = assertThrows(
      () =>
        toScheduleAgentOptions(agentSchedule, {
          _schedule_target: { conversationMode: "bogus" },
        }),
      VeryfrontError,
      "Schedule input._schedule_target.conversationMode must be create_new, existing, or none.",
    );
    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "invalid-argument");
  });

  it("keeps a well-formed legacy declaration working", () => {
    const options = toScheduleAgentOptions(agentSchedule, {
      _schedule_target: { conversationMode: "create_new" },
    });

    assertEquals(typeof options.agentInput, "string");
  });

  it("allows every other conversation mode", () => {
    const options = toScheduleAgentOptions(
      {
        ...agentSchedule,
        target: { kind: "agent", id: "case-triage", conversationMode: "create_new" },
      },
      {},
    );

    assertEquals(options.agentInput, "Run scheduled agent case-triage for triage-new-cases");
  });

  // A `--input` file replaces the authored input without passing through
  // `schedule()`, so the agreement both fallbacks rely on is re-established
  // here instead of assumed.
  it("rejects an input prompt that disagrees with the definition prompt", () => {
    const error = assertThrows(
      () =>
        toScheduleAgentOptions(
          { ...agentSchedule, agentMessage: { prompt: "DEFINITION PROMPT" } },
          { prompt: "OPERATOR OVERRIDE" },
        ),
      VeryfrontError,
      "Schedule agentMessage.prompt and input.prompt are both set to different values. Declare it in one place.",
    );
    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "invalid-argument");
  });

  it("rejects an input conversation mode that disagrees with the definition target", () => {
    const error = assertThrows(
      () =>
        toScheduleAgentOptions(
          {
            ...agentSchedule,
            target: { kind: "agent", id: "case-triage", conversationMode: "create_new" },
          },
          {
            _schedule_target: {
              conversationMode: "existing",
              conversationId: "11111111-1111-4111-8111-111111111111",
            },
          },
        ),
      VeryfrontError,
      "Schedule target.conversationMode and input._schedule_target.conversationMode are both set to different values. Declare it in one place.",
    );
    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "invalid-argument");
  });

  it("rejects an input conversation id that disagrees with the definition target", () => {
    const error = assertThrows(
      () =>
        toScheduleAgentOptions(
          {
            ...agentSchedule,
            target: {
              kind: "agent",
              id: "case-triage",
              conversationMode: "existing",
              conversationId: "22222222-2222-4222-8222-222222222222",
            },
          },
          {
            _schedule_target: {
              conversationMode: "existing",
              conversationId: "11111111-1111-4111-8111-111111111111",
            },
          },
        ),
      VeryfrontError,
      "Schedule target.conversationId and input._schedule_target.conversationId are both set to different values. Declare it in one place.",
    );
    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "invalid-argument");
  });

  it("accepts a conversation mode declared identically in both places", () => {
    const options = toScheduleAgentOptions(
      {
        ...agentSchedule,
        target: { kind: "agent", id: "case-triage", conversationMode: "create_new" },
        agentMessage: { prompt: "Triage every open case." },
      },
      {
        _schedule_target: { conversationMode: "create_new" },
        prompt: "Triage every open case.",
      },
    );

    assertEquals(options.agentInput, "Triage every open case.");
  });

  // Reading either copy yields the authored prompt: a disagreement is rejected
  // above, so the fallback can never drop author-supplied content.
  it("reads the prompt from either declaration", () => {
    assertEquals(
      toScheduleAgentOptions(
        { ...agentSchedule, agentMessage: { prompt: "Triage every open case." } },
        { prompt: "Triage every open case." },
      ).agentInput,
      "Triage every open case.",
    );
    assertEquals(
      toScheduleAgentOptions(
        { ...agentSchedule, agentMessage: { prompt: "Triage every open case." } },
        {},
      ).agentInput,
      "Triage every open case.",
    );
    assertEquals(
      toScheduleAgentOptions(agentSchedule, { prompt: "Legacy prompt." }).agentInput,
      "Legacy prompt.",
    );
  });

  it("returns no agent options for non-agent targets", () => {
    assertEquals(
      toScheduleAgentOptions(
        { ...agentSchedule, target: { kind: "workflow", id: "escalate-ticket" } },
        { _schedule_target: { conversationMode: "existing" } },
      ),
      {},
    );
  });
});
