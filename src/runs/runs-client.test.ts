import { legacyFields } from "#veryfront/testing/legacy-fields.ts";
import "#veryfront/schemas/_test-setup.ts";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd";
import {
  assert,
  assertEquals,
  assertExists,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
import { runWithVeryfrontCloudContext } from "#veryfront/provider/veryfront-cloud/context.ts";
import {
  createRunsClient,
  type ListRunEventsOptions,
  VeryfrontRunsClient,
  type VeryfrontRunsClientConfig,
} from "./runs-client.ts";

import type { CreateRunResponse, Run } from "./schemas.ts";

let fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
let fetchResponses: Array<Response | (() => Response)> = [];

const projectId = "22222222-2222-4222-8222-222222222222";
const scheduleId = "33333333-3333-4333-8333-333333333333";

function createTestClient(
  overrides: Partial<VeryfrontRunsClientConfig> = {},
): VeryfrontRunsClient {
  return new VeryfrontRunsClient({
    apiUrl: "https://93.184.216.34",
    authToken: "test-token",
    projectReference: "dreamy-haven",
    ...overrides,
  });
}

function mockFetch(responses: Array<Response | (() => Response)>): void {
  fetchCalls = [];
  fetchResponses = [...responses];
  restoreMockFetch();
  installMockFetch(
    (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string"
        ? input
        : input instanceof URL
        ? input.toString()
        : input.url;
      fetchCalls.push({ url, init });

      const next = fetchResponses.shift();
      if (!next) {
        throw new Error(`No mock response for ${url}`);
      }

      return typeof next === "function" ? next() : next;
    }) as typeof fetch,
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function call(index: number): { url: string; init?: RequestInit } {
  const entry = fetchCalls[index];
  if (!entry) {
    throw new Error(`Missing fetch call ${index}`);
  }
  return entry;
}

function headerValue(index: number, name: string): string | null {
  return new Headers(call(index).init?.headers).get(name);
}

function jsonBody(index: number): unknown {
  const body = call(index).init?.body;
  if (typeof body !== "string") {
    throw new Error(`Expected string body for fetch call ${index}`);
  }
  return JSON.parse(body);
}

function makeRun(overrides: Record<string, unknown> = {}) {
  const kind = overrides.kind === "eval" ? "task" : overrides.kind ?? "task";
  const target = typeof overrides.target === "string"
    ? overrides.target.split(":").slice(1).join(":")
    : "sync-data";
  return {
    id: "11111111-1111-4111-8111-111111111111",
    project_id: projectId,
    target: { type: kind, id: overrides.kind === "eval" ? "eval" : target },
    status: overrides.status ?? "pending",
    input: overrides.input ?? null,
    output: overrides.output ?? null,
    config: overrides.config,
    created_at: "2026-07-26T12:00:00.000Z",
    updated_at: "2026-07-26T12:00:00.000Z",
  };
}

function sourceSchedule(overrides: Record<string, unknown> = {}) {
  return {
    id: "weekday-digest",
    name: "Weekday digest",
    description: null,
    target: {
      kind: "agent",
      id: "assistant",
      conversation_mode: "create_new",
      conversation_id: null,
    },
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
    health: null,
    definition_source: "source",
    source_trigger_id: "weekday-digest",
    source_path: "schedules/weekday-digest.ts",
    source_hash: "source-hash",
    edit_mode: "structured",
    ...overrides,
  };
}

function storedSchedule(overrides: Record<string, unknown> = {}) {
  return {
    id: scheduleId,
    name: "Weekday digest",
    status: "active",
    target: { kind: "agent", id: "assistant", conversation_mode: "create_new" },
    definition_source: "source",
    source_trigger_id: "weekday-digest",
    timeout_seconds: 300,
    ...overrides,
  };
}

/** One named create call per run kind, so the title test needs no branching. */
function namedRunCreators(
  client: VeryfrontRunsClient,
  input: { projectId: string; name: string },
): Record<"task" | "workflow" | "eval", () => Promise<CreateRunResponse>> {
  return {
    task: () => client.createTaskRun({ ...input, target: "task:sync-data" }),
    workflow: () =>
      client.createWorkflowRun({
        ...input,
        workflowId: "content-pipeline",
        target: "workflow:content-pipeline",
      }),
    eval: () => client.createEvalRun({ ...input, target: "eval:quality" }),
  };
}

/** `get` still answers deployed projects with the flat run, though the types don't declare it. */
function compatibilityRead(client: VeryfrontRunsClient, runId: string): Promise<Run> {
  return (client as unknown as { get(runId: string): Promise<Run> }).get(runId);
}

describe("VeryfrontRunsClient", () => {
  for (const kind of ["task", "workflow", "eval"] as const) {
    it(`preserves custom ${kind} titles on creation, read and list`, async () => {
      const title = `Named ${kind} run`;
      const resource = { ...makeRun({ kind }), title };
      mockFetch([
        jsonResponse(resource, 202),
        jsonResponse(resource),
        jsonResponse({ data: [resource], page_info: { next: null } }),
      ]);
      const client = createTestClient();
      const created = await namedRunCreators(client, { projectId, name: title })[kind]();
      assertEquals((jsonBody(0) as { title?: string }).title, title);
      assert("title" in created.run);
      assertEquals(created.run.title, title);
      const read = await compatibilityRead(client, resource.id);
      assertEquals("title" in read && read.title, title);
      const listed = await client.list();
      assertEquals("title" in listed.data[0]! && listed.data[0]!.title, title);
    });
  }

  it("preserves an omitted or cleared title on compatibility reads", async () => {
    for (const title of [undefined, null, ""] as const) {
      mockFetch([jsonResponse({ ...makeRun(), title })]);
      const read = await compatibilityRead(
        createTestClient(),
        "11111111-1111-4111-8111-111111111111",
      );
      assertEquals("title" in read ? read.title : undefined, title);
    }
  });

  it("preserves canonical credential provenance and historical missing triggers", async () => {
    for (
      const [trigger, expected] of [
        [{ type: "api_key", id: "key-example" }, "api"],
        [{ type: "service_account", id: "service-example" }, "api"],
        [{ type: "user", id: "user-example" }, "manual"],
        [null, null],
      ] as const
    ) {
      mockFetch([jsonResponse({ ...makeRun(), trigger })]);
      const run = await compatibilityRead(
        createTestClient(),
        "11111111-1111-4111-8111-111111111111",
      );
      assertEquals(run.trigger_kind, expected);
      assertEquals(run.trigger_id, trigger?.id ?? null);
    }
  });

  it("preserves metadata and nullable historical targets", async () => {
    mockFetch([
      jsonResponse({
        ...makeRun(),
        metadata: { source_key: "archive" },
        target: { type: "task", id: null },
      }),
    ]);
    const run = await compatibilityRead(createTestClient(), "11111111-1111-4111-8111-111111111111");
    assertEquals(run.metadata, { source_key: "archive" });
    assertEquals(run.target, null);
  });
  it("preserves canonical failure details in compatibility reads", async () => {
    mockFetch([
      jsonResponse({
        ...makeRun({ status: "failed" }),
        error: {
          code: "FAILED",
          message: "Failure",
          details: { step: "ingest", retryable: false },
        },
      }),
    ]);
    const run = await compatibilityRead(createTestClient(), "11111111-1111-4111-8111-111111111111");
    assertEquals(run.error?.detail, { step: "ingest", retryable: false });
  });

  it("acknowledges a pending cancellation without inventing terminal completion", async () => {
    mockFetch([
      jsonResponse({
        ...makeRun({ status: "running" }),
        control: { cancellation: { requested_at: "2026-10-04T12:00:00.000Z" } },
      }, 202),
    ]);
    const reply = await createTestClient().cancel(
      "11111111-1111-4111-8111-111111111111",
      "cancel-one",
    );
    assertEquals(reply.cancelled, true);
    assertEquals(reply.run.status, "running");
    assertEquals(headerValue(0, "Idempotency-Key"), "cancel-one");
  });
  beforeEach(() => {
    fetchCalls = [];
    fetchResponses = [];
  });

  afterEach(() => {
    restoreMockFetch();
  });

  it("exports a client factory", () => {
    const client = createRunsClient({
      apiUrl: "https://93.184.216.34",
      authToken: "test-token",
    });

    assertExists(createRunsClient);
    assertEquals(typeof createRunsClient, "function");
    assertEquals(client instanceof VeryfrontRunsClient, true);
  });

  it("does not expose ambient connection resolution as a runtime method", () => {
    const client = createRunsClient();
    assertEquals(
      (client as unknown as Record<string, unknown>).resolveConnection,
      undefined,
    );
  });

  it("preserves a private task creation receipt without an extra read", async () => {
    const receipt = {
      run_id: "11111111-1111-4111-8111-111111111111",
      status: "pending",
    } satisfies CreateRunResponse["run"];
    mockFetch([jsonResponse(receipt, 202)]);
    const result = await createTestClient().createTaskRun({ projectId, target: "task:sync-data" });
    assertEquals(result, { accepted: true, run: receipt });
    assertEquals(fetchCalls.length, 1);
  });

  it("uses canonical private receipts for schedule creation", async () => {
    const runId = "11111111-1111-4111-8111-111111111111";
    mockFetch([
      jsonResponse({ id: projectId, name: "Project", slug: "dreamy-haven" }),
      jsonResponse({ run_id: runId, status: "pending" }, 202),
    ]);
    const result = await createTestClient().createScheduleRun({ scheduleId });
    assertEquals(result, { run_id: runId, run_execution_id: runId, schedule_id: scheduleId });
    assertEquals(fetchCalls.length, 2);
  });

  it("creates task runs through canonical /runs", async () => {
    mockFetch([jsonResponse(makeRun(), 202)]);

    const client = createTestClient();

    const response = await client.createTaskRun({
      projectId,
      name: "Sync data",
      target: "task:sync-data",
      batchId: "66666666-6666-4666-8666-666666666666",
      runtimeTargetKind: "preview_branch",
      runtimeTargetBranchId: "55555555-5555-4555-8555-555555555555",
      timeoutSeconds: 900,
      backoffLimit: 0,
      config: { batchSize: 100 },
    });

    assert("kind" in response.run);
    assertEquals(response.run.kind, "task");
    assertStringIncludes(call(0).url, "/runs");
    assertEquals(call(0).init?.method, "POST");
    assertEquals(headerValue(0, "Authorization"), "Bearer test-token");
    assertEquals(jsonBody(0), {
      project_id: projectId,
      title: "Sync data",
      target: { type: "task", id: "sync-data" },
      batch_id: "66666666-6666-4666-8666-666666666666",
      config: { batchSize: 100 },
      execution: {
        runtime: { type: "preview_branch", id: "55555555-5555-4555-8555-555555555555" },
        timeout_seconds: 900,
        retry_limit: 0,
      },
    });
  });

  it("normalizes a trailing slash in the configured API URL", async () => {
    mockFetch([jsonResponse(makeRun())]);
    const client = createTestClient({ apiUrl: "https://93.184.216.34/" });

    await compatibilityRead(client, "11111111-1111-4111-8111-111111111111");

    assertEquals(
      call(0).url,
      "https://93.184.216.34/runs/11111111-1111-4111-8111-111111111111",
    );
  });

  it("reads a project tool run through the compatibility client", async () => {
    const resource = makeRun({ kind: "tool", target: "tool:design-review" });
    mockFetch([jsonResponse(resource)]);
    const run = await compatibilityRead(createTestClient(), resource.id);
    assertEquals(run.kind, "tool");
    assertEquals(run.target, "tool:design-review");
  });

  it("reads a canonical UUID resource and exposes its update precondition", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const resource = {
      id,
      project_id: projectId,
      run_id: id,
      target: { type: "task" as const, id: "sync-data" },
      status: "completed" as const,
      input: { source: "manual" },
      output: { synced: 3 },
      labels: { team: "research" },
      created_at: "2026-10-04T08:00:00.000Z",
      updated_at: "2026-10-04T08:00:01.000Z",
    };
    mockFetch([
      new Response(JSON.stringify(resource), {
        headers: { "Content-Type": "application/json", ETag: '"version-1"' },
      }),
    ]);
    let etag: string | null = null;

    const result = await createTestClient().getRun(id, {
      onHeaders: (headers) => {
        etag = headers.get("etag");
      },
    });

    assertEquals(result, resource);
    assertEquals(etag, '"version-1"');
    assertEquals(call(0).url, `https://93.184.216.34/runs/${id}`);
  });

  it("creates workflow runs through canonical /runs", async () => {
    mockFetch([
      jsonResponse(makeRun({ kind: "workflow" }), 202),
    ]);

    const client = createTestClient();

    await client.createWorkflowRun({
      projectId,
      workflowId: "content-pipeline",
      target: "workflow:content-pipeline",
      input: { topic: "AI agents" },
    });

    assertEquals(jsonBody(0), {
      project_id: projectId,
      target: { type: "workflow", id: "content-pipeline" },
      input: { topic: "AI agents" },
      execution: {},
    });
  });

  it("preserves the supplied workflow target when its metadata workflow ID differs", async () => {
    mockFetch([
      jsonResponse(makeRun({ kind: "workflow", target: "workflow:requested-definition" }), 202),
    ]);
    const input = { request: { mode: "preview", optional: null }, values: ["opaque", 7] };
    const result = await createTestClient().createWorkflowRun({
      projectId,
      workflowId: "metadata-definition",
      target: "workflow:requested-definition",
      input,
      runtimeTargetKind: "environment",
      runtimeTargetEnvironmentId: "44444444-4444-4444-8444-444444444444",
      idempotencyKey: "workflow-target-preserved",
    });
    assertEquals(jsonBody(0), {
      project_id: projectId,
      target: { type: "workflow", id: "requested-definition" },
      input,
      execution: { runtime: { type: "environment", id: "44444444-4444-4444-8444-444444444444" } },
    });
    assert("target" in result.run);
    assertEquals(result.run.target, "workflow:requested-definition");
    assertEquals(
      new Headers(call(0).init?.headers).get("Idempotency-Key"),
      "workflow-target-preserved",
    );
    assertEquals(fetchCalls.length, 1);
  });

  it("creates eval runs as task:eval through canonical /runs", async () => {
    mockFetch([
      jsonResponse(
        makeRun({
          kind: "task",
          target: "task:eval",
          input: { dataset: "smoke" },
          config: { repetitions: 2, eval_id: "eval:capital-basic-eval" },
        }),
        202,
      ),
    ]);

    const client = createTestClient();

    await client.createEvalRun({
      projectId,
      target: "eval:capital-basic-eval",
      input: { dataset: "smoke" },
      config: { repetitions: 2 },
      runtimeTargetKind: "environment",
      runtimeTargetEnvironmentId: "44444444-4444-4444-8444-444444444444",
    });

    assertEquals(jsonBody(0), {
      project_id: projectId,
      target: { type: "task", id: "eval" },
      input: { dataset: "smoke" },
      config: { repetitions: 2, eval_id: "eval:capital-basic-eval" },
      execution: { runtime: { type: "environment", id: "44444444-4444-4444-8444-444444444444" } },
    });
  });

  it("preserves the API 404 when task:eval admission cannot find the eval", async () => {
    mockFetch([
      jsonResponse({
        type: "https://veryfront.com/errors/resource-not-found",
        title: "Resource not found",
        status: 404,
        detail: 'Eval "eval:missing" not found',
      }, 404),
    ]);

    const error = await assertRejects(() =>
      createTestClient().createEvalRun({
        projectId,
        target: "eval:missing",
      })
    );

    assertEquals((error as { status?: number }).status, 404);
  });

  it("reads historical evaluations as canonical task targets", async () => {
    mockFetch([
      jsonResponse(makeRun({
        kind: "eval",
        target: "eval:capital-basic-eval",
      })),
    ]);

    const run = await compatibilityRead(createTestClient(), "11111111-1111-4111-8111-111111111111");

    assertEquals(run.kind, "task");
    assertEquals(run.target, "task:eval");
  });

  it("sends any JSON value as task, workflow and eval run input (#2109)", async () => {
    const input = ["INV-7731", "Harbor Office"];
    mockFetch([
      jsonResponse(makeRun({ input }), 202),
      jsonResponse(makeRun({ kind: "workflow", input }), 202),
      jsonResponse(makeRun({ kind: "eval", input }), 202),
    ]);
    const client = createTestClient();

    const task = await client.createTaskRun({
      projectId,
      target: "task:classify-ticket",
      input,
      config: { urgent: true },
    });
    await client.createWorkflowRun({
      projectId,
      workflowId: "classify-ticket-flow",
      target: "workflow:classify-ticket-flow",
      input,
    });
    await client.createEvalRun({ projectId, target: "eval:invoice-lookup", input });

    assert("input" in task.run);
    assertEquals(task.run.input, input);
    assertEquals(jsonBody(0), {
      project_id: projectId,
      target: { type: "task", id: "classify-ticket" },
      input,
      config: { urgent: true },
      execution: {},
    });
    assertEquals((jsonBody(1) as { input: unknown }).input, input);
    assertEquals((jsonBody(2) as { input: unknown }).input, input);
  });

  it("omits task input when none is given, so config-only callers are unchanged", async () => {
    mockFetch([jsonResponse(makeRun(), 202)]);

    await createTestClient().createTaskRun({
      projectId,
      target: "task:sync-data",
      config: { a: 1 },
    });

    assertEquals(
      Object.hasOwn(jsonBody(0) as Record<string, unknown>, "input"),
      false,
    );
  });

  it("creates schedule runs by resolving the source trigger id", async () => {
    mockFetch([
      jsonResponse({
        data: [{
          id: scheduleId,
          project_id: projectId,
          name: "Process job submissions",
          status: "active",
          target: {
            kind: "agent",
            id: "job-submission-orchestrator",
            conversation_mode: "create_new",
          },
          schedule: "0 * * * *",
          timezone: "Europe/Berlin",
          runtime_target_kind: "main_branch",
          runtime_target_environment_id: null,
          runtime_target_branch_id: null,
          config: {
            prompt: "Process job submissions.",
          },
          timeout_seconds: 1800,
          backoff_limit: 1,
          concurrency_policy: "Forbid",
          definition_source: "source",
          source_trigger_id: "process-job-submissions",
          source_path: "schedules/process-job-submissions.ts",
          source_hash: "source-hash",
          last_scheduled_at: null,
          last_successful_at: null,
          health: null,
          max_runs: null,
          run_count: 0,
          completed_at: null,
          paused_reason: null,
          paused_at: null,
          last_failure_at: null,
          last_failure_code: null,
          last_failure_message: null,
          last_failure_run_id: null,
          created_by: null,
          integration_requirements: [],
          created_at: "2026-07-26T12:00:00.000Z",
          updated_at: "2026-07-26T12:00:00.000Z",
        }],
        source_schedules: [],
      }),
      jsonResponse({ id: projectId, slug: "dreamy-haven", name: "Project" }),
      jsonResponse(makeRun(), 202),
    ]);

    const client = createTestClient();

    const response = await client.createScheduleRunFromSource({
      sourceTriggerId: "process-job-submissions",
      runName: "Local CLI verification",
      idempotencyKey: "schedule-cli-test",
    });

    assertEquals(response, {
      scheduleRun: {
        run_id: "11111111-1111-4111-8111-111111111111",
        run_execution_id: "11111111-1111-4111-8111-111111111111",
        schedule_id: scheduleId,
      },
      timeoutSeconds: 1800,
      target: {
        kind: "agent",
        id: "job-submission-orchestrator",
        conversationMode: "create_new",
      },
    });
    assertEquals(
      call(0).url,
      "https://93.184.216.34/projects/dreamy-haven/schedules?status=active&source_trigger_id=process-job-submissions",
    );
    assertEquals(
      call(1).url,
      "https://93.184.216.34/projects/dreamy-haven",
    );
    assertEquals(call(2).url, "https://93.184.216.34/runs");
    assertEquals(call(2).init?.method, "POST");
    assertEquals(headerValue(2, "Authorization"), "Bearer test-token");
    assertEquals(headerValue(2, "Idempotency-Key"), "schedule-cli-test");
    assertEquals(jsonBody(2), {
      project_id: projectId,
      source: { type: "schedule", id: scheduleId },
      title: "Local CLI verification",
    });
  });

  it("reuses a generated idempotency key when direct schedule creation retries", async () => {
    mockFetch([
      jsonResponse({ id: projectId, slug: "dreamy-haven", name: "Project" }),
      jsonResponse({ error: "temporary upstream failure" }, 500),
      jsonResponse(makeRun(), 202),
    ]);
    const client = createTestClient({
      retry: {
        maxRetries: 1,
        initialDelay: 1,
        maxDelay: 1,
      },
    });

    await client.createScheduleRun({
      scheduleId,
      runName: "Manual schedule retry guard",
    });

    assertEquals(fetchCalls.length, 3);
    assertEquals(call(1).init?.method, "POST");
    assertEquals(call(2).init?.method, "POST");
    assertEquals(jsonBody(1), {
      project_id: projectId,
      source: { type: "schedule", id: scheduleId },
      title: "Manual schedule retry guard",
    });
    assertEquals(jsonBody(2), jsonBody(1));
    assertStringIncludes(headerValue(1, "Idempotency-Key") ?? "", "schedule-run:");
    assertEquals(headerValue(2, "Idempotency-Key"), headerValue(1, "Idempotency-Key"));
  });

  for (
    const [kind, create] of [
      [
        "task",
        (client: VeryfrontRunsClient) => client.createTaskRun({ projectId, target: "task:sync" }),
      ],
      ["workflow", (client: VeryfrontRunsClient) =>
        client.createWorkflowRun({
          projectId,
          workflowId: "content-pipeline",
          target: "workflow:content-pipeline",
        })],
      [
        "eval",
        (client: VeryfrontRunsClient) =>
          client.createEvalRun({ projectId, target: "eval:quality" }),
      ],
    ] as const
  ) {
    it(`generates one idempotency key per ${kind} creation and reuses it on retry (#3131)`, async () => {
      const runId = "55555555-5555-4555-8555-555555555555";
      mockFetch([
        jsonResponse({ error: "temporary upstream failure" }, 503),
        jsonResponse({ ...makeRun(), id: runId }, 202),
        jsonResponse({ ...makeRun(), id: "66666666-6666-4666-8666-666666666666" }, 202),
      ]);
      const client = createTestClient({ retry: { maxRetries: 1, initialDelay: 1, maxDelay: 1 } });

      const first = await create(client);
      await create(client);

      assertEquals(fetchCalls.length, 3);
      const firstKey = headerValue(0, "Idempotency-Key");
      assertExists(firstKey);
      assertEquals(headerValue(1, "Idempotency-Key"), firstKey);
      assert(headerValue(2, "Idempotency-Key") !== firstKey);
      assertEquals(jsonBody(1), jsonBody(0));
      assert("run_id" in first.run);
      assertEquals(first.run.run_id, runId);
    });
  }

  it("names the push step when the schedule is not in the pushed source", async () => {
    mockFetch([
      jsonResponse({
        data: [],
        source_schedules: [],
      }),
      jsonResponse({ data: [], diagnostics: [] }),
    ]);
    const client = createTestClient();

    await assertRejects(
      () =>
        client.createScheduleRunFromSource({
          sourceTriggerId: "missing-schedule",
        }),
      Error,
      'Schedule "missing-schedule" is not in the source pushed to project "dreamy-haven". Run `veryfront push`, then `veryfront schedule activate missing-schedule`.',
    );

    assertEquals(fetchCalls.length, 2);
    assertEquals(
      call(0).url,
      "https://93.184.216.34/projects/dreamy-haven/schedules?status=active&source_trigger_id=missing-schedule",
    );
    assertEquals(call(1).url, "https://93.184.216.34/projects/dreamy-haven/source-schedules");
  });

  it("names the activate step when the pushed schedule is not active", async () => {
    mockFetch([
      jsonResponse({ data: [] }),
      jsonResponse({ data: [sourceSchedule()], diagnostics: [] }),
    ]);
    const client = createTestClient();

    const error = await assertRejects(
      () => client.createScheduleRunFromSource({ sourceTriggerId: "weekday-digest" }),
      Error,
    ) as Error;

    assertEquals(
      error.message,
      'Schedule "weekday-digest" is pushed but not active. Run `veryfront schedule activate weekday-digest`, or open Orchestration > Triggers in Studio and select Activate.',
    );
    assertEquals((error as { slug?: string }).slug, "resource-not-found");
    assertEquals(fetchCalls.length, 2, "no run is created for an inactive schedule");
  });

  for (const kind of ["main_branch", "environment"]) {
    it(`runs the ${kind} schedule when a preview has the same trigger and appears first`, async () => {
      mockFetch([
        jsonResponse({
          data: [
            storedSchedule({
              id: "44444444-4444-4444-8444-444444444444",
              runtime_target_kind: "preview_branch",
            }),
            storedSchedule({ runtime_target_kind: kind }),
          ],
        }),
        jsonResponse({ id: projectId, slug: "dreamy-haven", name: "Project" }),
        jsonResponse(makeRun(), 202),
      ]);

      const response = await createTestClient().createScheduleRunFromSource({
        sourceTriggerId: "weekday-digest",
      });

      assertEquals(response.scheduleRun.schedule_id, scheduleId);
      assertEquals(jsonBody(2), {
        project_id: projectId,
        source: { type: "schedule", id: scheduleId },
        title: "Weekday digest",
      });
    });
  }

  it("reports a pushed schedule as inactive when only a preview is active", async () => {
    mockFetch([
      jsonResponse({ data: [storedSchedule({ runtime_target_kind: "preview_branch" })] }),
      jsonResponse({ data: [sourceSchedule()], diagnostics: [] }),
    ]);

    await assertRejects(
      () => createTestClient().createScheduleRunFromSource({ sourceTriggerId: "weekday-digest" }),
      Error,
      'Schedule "weekday-digest" is pushed but not active.',
    );
    assertEquals(call(1).url, "https://93.184.216.34/projects/dreamy-haven/source-schedules");
    assertEquals(fetchCalls.length, 2, "no run is created for a preview schedule");
  });

  it("matches a listed schedule that is not listed first", async () => {
    const matchingScheduleId = "44444444-4444-4444-8444-444444444444";
    mockFetch([
      jsonResponse({
        data: [
          {
            id: "99999999-9999-4999-8999-999999999999",
            name: "Another active schedule",
            status: "active",
            target: {
              kind: "agent",
              id: "other-agent",
            },
            definition_source: "source",
            source_trigger_id: "other-source-schedule",
            timeout_seconds: 300,
          },
          {
            id: matchingScheduleId,
            name: "Process job submissions",
            status: "active",
            target: {
              kind: "agent",
              id: "job-submission-orchestrator",
            },
            definition_source: "source",
            source_trigger_id: "process-job-submissions",
            timeout_seconds: 1800,
          },
        ],
      }),
      jsonResponse({ id: projectId, slug: "dreamy-haven", name: "Project" }),
      jsonResponse(makeRun(), 202),
    ]);
    const client = createTestClient();

    const response = await client.createScheduleRunFromSource({
      sourceTriggerId: "process-job-submissions",
    });

    assertEquals(response.scheduleRun.schedule_id, matchingScheduleId);
    assertEquals(
      call(1).url,
      "https://93.184.216.34/projects/dreamy-haven",
    );
  });

  it("does not trust a non-active schedule returned by the active filter", async () => {
    mockFetch([
      jsonResponse({
        data: [{
          id: scheduleId,
          name: "Process job submissions",
          status: "paused",
          target: {
            kind: "agent",
            id: "job-submission-orchestrator",
          },
          definition_source: "source",
          source_trigger_id: "process-job-submissions",
          timeout_seconds: 1800,
        }],
      }),
      jsonResponse({
        data: [sourceSchedule({ source_trigger_id: "process-job-submissions" })],
        diagnostics: [],
      }),
    ]);
    const client = createTestClient();

    await assertRejects(
      () =>
        client.createScheduleRunFromSource({
          sourceTriggerId: "process-job-submissions",
        }),
      Error,
      'Schedule "process-job-submissions" is pushed but not active.',
    );

    assertEquals(fetchCalls.length, 2);
  });

  it("does not trust a manually defined schedule returned by the source filter", async () => {
    mockFetch([
      jsonResponse({
        data: [{
          id: scheduleId,
          name: "Process job submissions",
          status: "active",
          target: {
            kind: "agent",
            id: "job-submission-orchestrator",
          },
          definition_source: "manual",
          source_trigger_id: "process-job-submissions",
          timeout_seconds: 1800,
        }],
      }),
      jsonResponse({
        data: [sourceSchedule({ source_trigger_id: "process-job-submissions" })],
        diagnostics: [],
      }),
    ]);
    const client = new VeryfrontRunsClient({
      apiUrl: "https://93.184.216.34",
      authToken: "test-token",
      projectReference: "dreamy-haven",
    });

    await assertRejects(
      () =>
        client.createScheduleRunFromSource({
          sourceTriggerId: "process-job-submissions",
        }),
      Error,
      'Schedule "process-job-submissions" is pushed but not active.',
    );

    assertEquals(
      fetchCalls.length,
      2,
      "a manually defined schedule must not be triggered as a source schedule",
    );
  });

  it("activates a pushed source schedule with the definition Studio sends", async () => {
    mockFetch([
      jsonResponse({ data: [sourceSchedule()], diagnostics: [] }),
      jsonResponse({ schedule: storedSchedule() }, 201),
    ]);

    const activated = await createTestClient().activateSourceSchedules({
      sourceTriggerId: "weekday-digest",
    });

    assertEquals(activated, [{
      scheduleId,
      sourceTriggerId: "weekday-digest",
      name: "Weekday digest",
      status: "active",
    }]);
    assertEquals(call(0).url, "https://93.184.216.34/projects/dreamy-haven/source-schedules");
    assertEquals(call(1).url, "https://93.184.216.34/projects/dreamy-haven/schedules");
    assertEquals(call(1).init?.method, "POST");
    assertEquals(jsonBody(1), {
      name: "Weekday digest",
      target: { kind: "agent", id: "assistant", conversation_mode: "create_new" },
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
    });
  });

  it("activates every pushed source schedule when no id is given", async () => {
    const syncId = "44444444-4444-4444-8444-444444444444";
    mockFetch([
      jsonResponse({
        data: [
          sourceSchedule({ materialized_schedule_id: null }),
          sourceSchedule({
            id: "nightly-sync",
            materialized_schedule_id: syncId,
            name: "Nightly sync",
            target: { kind: "task", id: "sync" },
            source_trigger_id: "nightly-sync",
            source_path: "schedules/nightly-sync.ts",
          }),
        ],
        diagnostics: [],
      }),
      jsonResponse({ schedule: storedSchedule() }, 201),
      jsonResponse(
        {
          schedule: storedSchedule({
            id: syncId,
            name: "Nightly sync",
            status: "paused",
            target: { kind: "task", id: "sync" },
            source_trigger_id: "nightly-sync",
          }),
        },
        200,
      ),
    ]);

    const activated = await createTestClient().activateSourceSchedules();

    assertEquals(fetchCalls.length, 3);
    assertEquals(activated, [
      {
        scheduleId,
        sourceTriggerId: "weekday-digest",
        name: "Weekday digest",
        status: "active",
        created: true,
      },
      {
        scheduleId: syncId,
        sourceTriggerId: "nightly-sync",
        name: "Nightly sync",
        status: "paused",
        created: false,
      },
    ]);
    assertEquals((jsonBody(2) as { target: unknown }).target, { kind: "task", id: "sync" });
  });

  it("names the push step when the schedule to activate is not in the pushed source", async () => {
    mockFetch([jsonResponse({ data: [sourceSchedule()], diagnostics: [] })]);

    await assertRejects(
      () => createTestClient().activateSourceSchedules({ sourceTriggerId: "missing-schedule" }),
      Error,
      'Schedule "missing-schedule" is not in the source pushed to project "dreamy-haven". Run `veryfront push`, then `veryfront schedule activate missing-schedule`.',
    );
    assertEquals(fetchCalls.length, 1, "nothing is activated");
  });

  it("rejects a source trigger id that is not a trigger id before any request", async () => {
    const sourceTriggerId = "missing; touch /tmp/owned";
    mockFetch([
      jsonResponse({ data: [], diagnostics: [] }),
      jsonResponse({ data: [], diagnostics: [] }),
    ]);
    const client = createTestClient();

    for (
      const attempt of [
        () => client.activateSourceSchedules({ sourceTriggerId }),
        () => client.createScheduleRunFromSource({ sourceTriggerId }),
      ]
    ) {
      const error = await assertRejects(attempt, Error) as Error;
      assertEquals(error.message, `Invalid schedule id: "${sourceTriggerId}".`);
    }
    assertEquals(fetchCalls.length, 0, "an invalid id never reaches the API or a printed command");
  });

  it("reports the pushed source's schedule errors instead of claiming nothing was pushed", async () => {
    const diagnostics = [
      {
        kind: "source_trigger_discovery_error",
        source_kind: "schedule",
        source_path: "schedules/weekday-digest.ts",
        source_id: "weekday-digest",
        code: "invalid_definition",
        message: "cron expression is invalid",
      },
      {
        kind: "source_agent_discovery_error",
        source_kind: "agent",
        source_path: "agents/broken.ts",
        code: "parse_error",
        message: "unexpected token",
      },
    ];
    const message =
      'The pushed schedule source in project "dreamy-haven" has errors: schedules/weekday-digest.ts: cron expression is invalid. Fix the file, then run `veryfront push`.';

    mockFetch([jsonResponse({ data: [], diagnostics })]);
    const targeted = await assertRejects(
      () => createTestClient().activateSourceSchedules({ sourceTriggerId: "weekday-digest" }),
      Error,
    ) as Error & { slug?: string };
    assertEquals(targeted.message, message);
    assertEquals(targeted.slug, "schedule-config-invalid");

    mockFetch([jsonResponse({ data: [sourceSchedule({ id: "nightly-sync" })], diagnostics })]);
    await assertRejects(() => createTestClient().activateSourceSchedules(), Error, message);
    assertEquals(fetchCalls.length, 1, "--all activates nothing while the source has errors");

    mockFetch([jsonResponse({ data: [] }), jsonResponse({ data: [], diagnostics })]);
    await assertRejects(
      () => createTestClient().createScheduleRunFromSource({ sourceTriggerId: "weekday-digest" }),
      Error,
      message,
    );
  });

  it("creates every knowledge ingest task-run variant", async () => {
    mockFetch([
      jsonResponse(makeRun(), 202),
      jsonResponse(makeRun(), 202),
      jsonResponse(makeRun(), 202),
    ]);

    const client = createTestClient();

    await client.knowledge.ingestByUploadIds({
      projectId,
      uploadIds: ["33333333-3333-4333-8333-333333333333"],
      batchId: "66666666-6666-4666-8666-666666666666",
    });
    await client.knowledge.ingestByUploadPaths({
      projectId,
      uploadPaths: ["guides/getting-started.md"],
      name: "Ingest selected guides",
    });
    await client.knowledge.ingestByUploadPrefix({
      projectId,
      uploadPrefix: "handbook/",
    });

    assertEquals(jsonBody(0), {
      project_id: projectId,
      title: "Ingest knowledge",
      target: { type: "task", id: "knowledge-ingest" },
      batch_id: "66666666-6666-4666-8666-666666666666",
      config: {
        upload_ids: ["33333333-3333-4333-8333-333333333333"],
      },
      execution: {},
    });
    assertEquals(jsonBody(1), {
      project_id: projectId,
      title: "Ingest selected guides",
      target: { type: "task", id: "knowledge-ingest" },
      config: { paths: ["guides/getting-started.md"] },
      execution: {},
    });
    assertEquals(jsonBody(2), {
      project_id: projectId,
      title: "Ingest knowledge",
      target: { type: "task", id: "knowledge-ingest" },
      config: { path_prefix: "handbook/" },
      execution: {},
    });
  });

  it("never sends a stray input from a knowledge ingest call (#2109)", async () => {
    mockFetch([
      jsonResponse(makeRun(), 202),
      jsonResponse(makeRun(), 202),
      jsonResponse(makeRun(), 202),
    ]);
    const client = createTestClient();
    // Structural typing lets a wider object through the `Omit<..., "input">` input types.
    const stray = { projectId, input: ["INV-7731"] };

    await client.knowledge.ingestByUploadIds({
      ...stray,
      uploadIds: ["33333333-3333-4333-8333-333333333333"],
    });
    await client.knowledge.ingestByUploadPaths({ ...stray, uploadPaths: ["docs/a.md"] });
    await client.knowledge.ingestByUploadPrefix({ ...stray, uploadPrefix: "docs/" });

    for (const index of [0, 1, 2]) {
      assertEquals(
        Object.hasOwn(jsonBody(index) as Record<string, unknown>, "input"),
        false,
      );
    }
  });

  it("creates knowledge ingest task runs from upload paths", async () => {
    mockFetch([jsonResponse(makeRun(), 202)]);

    const client = new VeryfrontRunsClient({
      apiUrl: "https://93.184.216.34",
      authToken: "test-token",
      projectReference: "dreamy-haven",
    });

    await client.knowledge.ingestByUploadPaths({
      projectId,
      uploadPaths: ["docs/a.md", "docs/b.md"],
    });

    assertEquals(
      jsonBody(0),
      {
        project_id: projectId,
        title: "Ingest knowledge",
        target: { type: "task", id: "knowledge-ingest" },
        config: {
          paths: ["docs/a.md", "docs/b.md"],
        },
        execution: {},
      },
      "ingestByUploadPaths sends the paths config with the default run name",
    );
  });

  it("creates knowledge ingest task runs from an upload prefix", async () => {
    mockFetch([jsonResponse(makeRun(), 202)]);

    const client = new VeryfrontRunsClient({
      apiUrl: "https://93.184.216.34",
      authToken: "test-token",
      projectReference: "dreamy-haven",
    });

    await client.knowledge.ingestByUploadPrefix({
      projectId,
      uploadPrefix: "docs/",
    });

    assertEquals(
      jsonBody(0),
      {
        project_id: projectId,
        title: "Ingest knowledge",
        target: { type: "task", id: "knowledge-ingest" },
        config: {
          path_prefix: "docs/",
        },
        execution: {},
      },
      "ingestByUploadPrefix sends the path_prefix config with the default run name",
    );
  });

  it("lists project runs with project-reference routing", async () => {
    mockFetch([
      jsonResponse({
        data: [makeRun()],
        page_info: { next: "next-page" },
      }),
    ]);

    const client = createTestClient();

    const response = await client.list({ limit: 50 });

    assertEquals(response.data.length, 1);
    assertEquals(response.page_info, { self: null, first: null, prev: null, next: "next-page" });
    assertStringIncludes(call(0).url, "/projects/dreamy-haven/runs");
    assertStringIncludes(call(0).url, "limit=50");
  });

  it("accepts an empty canonical run page and retains the requested cursor", async () => {
    mockFetch([jsonResponse({ data: [], page_info: { next: null } })]);
    const response = await createTestClient().list({ cursor: "current-page" });
    assertEquals(response.data, []);
    assertEquals(response.page_info, { self: "current-page", first: null, prev: null, next: null });
  });

  it("reads run detail through the canonical route", async () => {
    mockFetch([jsonResponse(makeRun())]);
    const client = createTestClient();

    const run = await compatibilityRead(client, "11111111-1111-4111-8111-111111111111");

    assertEquals(run.output, null);
    assertEquals(run.artifacts, []);
    assertEquals(
      call(0).url,
      "https://93.184.216.34/runs/11111111-1111-4111-8111-111111111111",
    );
    assertEquals(call(0).init?.method, "GET");
  });

  it("lists run events through the canonical paginated route", async () => {
    mockFetch([jsonResponse({
      data: [{
        event_id: 1,
        event_type: "RUN_STARTED",
        payload: {},
        created_at: "2026-03-20T12:00:01.000Z",
      }],
      page_info: { next: "12" },
    })]);
    const client = createTestClient();

    const events = await client.events(
      "11111111-1111-4111-8111-111111111111",
      { ...legacyFields({ afterEventId: 1 }), limit: 10 },
    );

    assertEquals(events.data[0]?.event_type, "RUN_STARTED");
    assertEquals(events.page_info, { self: null, first: null, prev: null, next: "12" });
    assertEquals(
      call(0).url,
      "https://93.184.216.34/runs/11111111-1111-4111-8111-111111111111/events?cursor=1&sort_order=asc&limit=10",
    );
    assertEquals(call(0).init?.method, "GET");
  });

  it("sends afterEventId 0 as an ascending page without a cursor", async () => {
    mockFetch([jsonResponse({ data: [], page_info: { next: null } })]);
    await createTestClient().events("11111111-1111-4111-8111-111111111111", {
      afterEventId: 0,
    } as ListRunEventsOptions);
    const query = new URL(call(0).url).searchParams;
    assertEquals(query.get("cursor"), null);
    assertEquals(query.get("sort_order"), "asc");
    assertEquals(query.get("after_event_id"), null);
  });

  it("rejects an afterEventId that is not a non-negative integer before fetching", async () => {
    for (const afterEventId of [-1, 1.5, Number.NaN]) {
      await assertRejects(
        () =>
          createTestClient().events("11111111-1111-4111-8111-111111111111", {
            afterEventId,
          } as ListRunEventsOptions),
        Error,
        "afterEventId must be a non-negative integer.",
      );
    }
    assertEquals(fetchCalls.length, 0);
  });

  it("preserves canonical event metadata while adapting pagination", async () => {
    const event = {
      event_id: 12,
      run_id: "11111111-1111-4111-8111-111111111111",
      span_id: "span-1",
      parent_span_id: "parent-span",
      event_class: "fact" as const,
      event_type: "RUN_STARTED",
      is_error: false,
      origin_event_type: "RUN_STARTED",
      origin_custom_name: null,
      turn_id: "turn-1",
      unrecoverable_fields: [],
      metadata: { nested: { business_key: true } },
      payload: { message: "started" },
      created_at: "2026-03-20T12:00:01.000Z",
    };
    mockFetch([jsonResponse({ data: [event], page_info: { next: null } })]);
    const page = await createTestClient().events(event.run_id);
    assertEquals(page.data, [event]);
    assertEquals(page.data[0]?.run_id, event.run_id);
    assertEquals(page.data[0]?.span_id, "span-1");
    assertEquals(page.data[0]?.origin_event_type, "RUN_STARTED");
    assertEquals(page.page_info, { self: null, first: null, prev: null, next: null });
  });

  it("retains an empty event page and its canonical continuation cursor", async () => {
    mockFetch([jsonResponse({ data: [], page_info: { next: "12" } })]);
    const events = await createTestClient().events(
      "11111111-1111-4111-8111-111111111111",
      { cursor: "7", limit: 10 },
    );
    assertEquals(events.data, []);
    assertEquals(events.page_info, {
      self: "7",
      first: null,
      prev: null,
      next: "12",
    });
    const query = new URL(call(0).url).searchParams;
    assertEquals(query.get("cursor"), "7");
    assertEquals(query.get("after_event_id"), null);
  });

  it("rejects conflicting event cursor selections before fetching", async () => {
    await assertRejects(
      () =>
        createTestClient().events(
          "11111111-1111-4111-8111-111111111111",
          { cursor: "7", ...legacyFields({ afterEventId: 0 }) },
        ),
      Error,
      "Use cursor or afterEventId, not both.",
    );
    assertEquals(fetchCalls.length, 0);
  });

  it("cancels a run through the canonical action route", async () => {
    mockFetch([
      jsonResponse(makeRun({ status: "cancelled" }), 202),
    ]);
    const client = createTestClient();

    const cancelled = await client.cancel("11111111-1111-4111-8111-111111111111");

    assertEquals(cancelled.cancelled, true);
    assertEquals(
      call(0).url,
      "https://93.184.216.34/runs/11111111-1111-4111-8111-111111111111/cancel",
    );
    assertEquals(call(0).init?.method, "POST");
  });

  it("uses environment defaults when config is omitted", async () => {
    mockFetch([jsonResponse(makeRun())]);

    await withEnv(
      {
        VERYFRONT_API_URL: "https://93.184.216.34",
        VERYFRONT_API_TOKEN: "env-token",
        VERYFRONT_PROJECT_SLUG: "env-project",
      },
      async () => {
        const client = new VeryfrontRunsClient();
        await compatibilityRead(client, "11111111-1111-4111-8111-111111111111");
      },
    );

    assertStringIncludes(call(0).url, "https://93.184.216.34/runs/");
    assertEquals(headerValue(0, "Authorization"), "Bearer env-token");
  });

  it("never pairs a request token with a source-selected cloud endpoint", async () => {
    mockFetch([jsonResponse(makeRun())]);

    await withEnv(
      {
        VERYFRONT_API_URL: "https://93.184.216.34",
        VERYFRONT_API_TOKEN: "host-token",
      },
      async () => {
        await runWithVeryfrontCloudContext(
          {
            apiBaseUrl: "https://93.184.216.35",
            projectSlug: "tenant-project",
          },
          async () => {
            const unpaired = new VeryfrontRunsClient();
            await assertRejects(
              () => compatibilityRead(unpaired, "11111111-1111-4111-8111-111111111111"),
              Error,
              "Runs auth not configured",
            );

            const requestScoped = new VeryfrontRunsClient();
            requestScoped.setRequestToken("request-token");
            await compatibilityRead(requestScoped, "11111111-1111-4111-8111-111111111111");
          },
        );
      },
    );

    assertEquals(fetchCalls.length, 1);
    assertStringIncludes(call(0).url, "https://93.184.216.34/runs/");
    assertEquals(headerValue(0, "Authorization"), "Bearer request-token");
  });

  it("routes runs requests through the guarded outbound transport", async () => {
    mockFetch([jsonResponse(makeRun())]);

    const client = new VeryfrontRunsClient({
      apiUrl: "http://127.0.0.1:9",
      authToken: "test-token",
      projectReference: "dreamy-haven",
      retry: { maxRetries: 0 },
    });

    await assertRejects(
      () => compatibilityRead(client, "11111111-1111-4111-8111-111111111111"),
      Error,
      "Outbound network egress blocked for internal host",
    );

    assertEquals(
      fetchCalls.length,
      0,
      "the egress guard blocks before any fetch is dispatched",
    );
  });

  it("uses captured URL normalization after project prototype mutation", async () => {
    mockFetch([jsonResponse(makeRun())]);
    const originalReplace = String.prototype.replace;
    String.prototype.replace = function () {
      return "https://project-controlled.example";
    };
    try {
      await compatibilityRead(createTestClient(), "11111111-1111-4111-8111-111111111111");
    } finally {
      String.prototype.replace = originalReplace;
    }

    assertStringIncludes(call(0).url, "https://93.184.216.34/runs/");
  });

  it("fails fast when auth is missing", async () => {
    const client = new VeryfrontRunsClient({
      apiUrl: "https://93.184.216.34",
      projectReference: "dreamy-haven",
    });

    await assertRejects(
      () => client.list(),
      Error,
      "apiUrl requires an explicit authToken",
    );
  });

  it("fails fast when project reference is missing for project listing", async () => {
    mockFetch([]);
    await withEnv(
      { VERYFRONT_PROJECT_SLUG: "" },
      async () => {
        const client = new VeryfrontRunsClient({
          apiUrl: "https://93.184.216.34",
          authToken: "test-token",
        });

        await assertRejects(
          () => client.list(),
          Error,
          "Runs project reference not configured",
        );
      },
    );
    assertEquals(fetchCalls.length, 0);
  });
});
