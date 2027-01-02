import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { type ApiConfig, type ApiResult, callOperation } from "./client.ts";
import apiContract from "./contract/openapi.sdk.json" with { type: "json" };
import { createProjectsApi } from "./projects.generated.ts";
import type { TransportRequestInit } from "#veryfront/platform/adapters/veryfront-api-transport.ts";

function recorder() {
  const calls: { path: string; init?: TransportRequestInit }[] = [];
  const config: ApiConfig = {
    transport: {
      request(path, init) {
        calls.push({ path, init });
        return Promise.resolve({ id: "test" });
      },
    },
  };
  return { calls, config };
}
describe("generated API request transport", () => {
  it("patches individual resources and replaces the full upload grant list with PUT", async () => {
    const { createAgentsApi } = await import("./agents.generated.ts");
    const { config, calls } = recorder();
    const agents = createAgentsApi(config);
    const projects = createProjectsApi(config);
    const project = { project_reference: "demo" };
    const description = { description: "Updated" };
    const upload = { ...project, upload_path: "report" };

    await agents.updateAgent({ path: { ...project, agent_id: "agent" }, body: description });
    await agents.updateTool({ path: { ...project, tool_id: "tool" }, body: description });
    await agents.updatePrompt({
      path: { ...project, prompt_id: "prompt" },
      body: { content: "Hi" },
    });
    await agents.updateSkill({ path: { ...project, skill_id: "skill" }, body: description });
    await agents.updateProjectResource({
      path: { ...project, resource_id: "resource" },
      body: description,
    });
    await projects.updateUploadGrant({
      path: { ...upload, user_id: "reader" },
      body: { permission: "write" },
    });
    await projects.updateUploadGrants({ path: upload, body: { grants: [] } });

    assertEquals(
      calls.map(({ path, init }) => [init?.method, path, JSON.parse(String(init?.body))]),
      [
        ["PATCH", "/projects/demo/agents/agent", description],
        ["PATCH", "/projects/demo/tools/tool", description],
        ["PATCH", "/projects/demo/prompts/prompt", { content: "Hi" }],
        ["PATCH", "/projects/demo/skills/skill", description],
        ["PATCH", "/projects/demo/resources/resource", description],
        ["PATCH", "/projects/demo/uploads/grants/report/reader", { permission: "write" }],
        ["PUT", "/projects/demo/uploads/grants/report", { grants: [] }],
      ],
    );
  });

  it("lists keys with the served filters and request usage", async () => {
    const { createAccountsAccessApi } = await import("./accounts-access.generated.ts");
    const { config, calls } = recorder();
    config.transport = {
      request(path, init) {
        calls.push({ path, init });
        return Promise.resolve({ data: [{ requests_30d: 12 }] });
      },
    };
    const api = createAccountsAccessApi(config);
    const query = {
      search: "release reader",
      permission: ["read", "files:write"],
      expires: "never" as const,
      sort_by: "expires_at" as const,
    };
    const page = await api.listApiKeys({ query });
    const requests: number | null | undefined = page.data[0]?.requests_30d;
    assertEquals(requests, 12);
    await api.listAccountApiKeys({
      path: { account_id: "55555555-5555-4555-8555-555555555555" },
      query,
    });
    for (
      const [index, path] of [
        "/api-keys",
        "/accounts/55555555-5555-4555-8555-555555555555/api-keys",
      ].entries()
    ) {
      const url = new URL(calls[index]!.path, "https://example.test");
      assertEquals(url.pathname, path);
      assertEquals(url.searchParams.get("search"), query.search);
      assertEquals(url.searchParams.getAll("permission"), query.permission);
      assertEquals(url.searchParams.get("expires"), "never");
      assertEquals(url.searchParams.get("sort_by"), "expires_at");
      assertEquals(calls[index]?.init?.method, "GET");
    }
  });

  it("sends execution fences on both worker renewals and session updates", async () => {
    const { createRunsAutomationApi } = await import("./runs-automation.generated.ts");
    const { config, calls } = recorder();
    const api = createRunsAutomationApi(config);
    const path = { worker_id: "22222222-2222-4222-8222-222222222222", run_id: "run-1" };
    const execution_id = "77777777-7777-4777-8777-777777777777";
    await api.renewAgentWorkerRunLease({
      path,
      body: { execution_id, lease_duration_seconds: 60 },
    });
    await api.renewExactAgentWorkerRunLease({ path, body: { execution_id } });
    await api.updateAgentWorkerRunSession({
      path,
      body: { execution_id, session_key: "worker-session" },
    });
    // Older servers can still receive requests without an execution fence.
    await api.renewAgentWorkerRunLease({ path, body: { lease_duration_seconds: 60 } });
    await api.renewExactAgentWorkerRunLease({ path });
    await api.updateAgentWorkerRunSession({ path, body: { session_key: "worker-session" } });
    assertEquals(calls.map(({ init }) => init?.body), [
      JSON.stringify({ execution_id, lease_duration_seconds: 60 }),
      JSON.stringify({ execution_id }),
      JSON.stringify({ execution_id, session_key: "worker-session" }),
      JSON.stringify({ lease_duration_seconds: 60 }),
      undefined,
      JSON.stringify({ session_key: "worker-session" }),
    ]);
  });

  it("declares typed 429 problems on worker claims, renewals and keep-alive", () => {
    type Operations = import("./contract/api.generated.ts").operations;
    const problem = { type: "about:blank", title: "Too Many Requests", status: 429 } satisfies
      & Operations["claimAgentWorkerRun"]["responses"][429]["content"]["application/problem+json"]
      & Operations["claimExactAgentWorkerRun"]["responses"][429]["content"][
        "application/problem+json"
      ]
      & Operations["renewAgentWorkerRunLease"]["responses"][429]["content"][
        "application/problem+json"
      ]
      & Operations["renewExactAgentWorkerRunLease"]["responses"][429]["content"][
        "application/problem+json"
      ]
      & Operations["heartbeatAgentWorker"]["responses"][429]["content"]["application/problem+json"];
    const routes = [
      "/agent-workers/workers/{worker_id}/claim",
      "/agent-workers/workers/{worker_id}/claim/exact",
      "/agent-workers/workers/{worker_id}/runs/{run_id}/lease",
      "/agent-workers/workers/{worker_id}/runs/{run_id}/lease/exact",
      "/agent-workers/workers/{worker_id}/heartbeat",
    ] as const;
    for (const route of routes) {
      assert("429" in apiContract.paths[route].post.responses, route);
    }
    assertEquals(problem.status, 429);
  });

  it("reads the calling key metadata without a secret", async () => {
    const { createAccountsAccessApi } = await import("./accounts-access.generated.ts");
    const record = {
      id: "22222222-2222-4222-8222-222222222222",
      project_id: null,
      user_id: "33333333-3333-4333-8333-333333333333",
      account_id: null,
      name: "Read-only key",
      key_prefix: "vf_example",
      last_used_at: null,
      expires_at: null,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "active",
      revoked_at: null,
      scopes: ["read"],
      scope: "account",
    } satisfies ApiResult<"getApiKeySelf", false>;
    const { config, calls } = recorder();
    config.transport = {
      request(path, init) {
        calls.push({ path, init });
        return Promise.resolve(record);
      },
    };
    const result = await createAccountsAccessApi(config).getApiKeySelf();
    assertEquals(calls[0]?.path, "/api-keys/self");
    assertEquals(calls[0]?.init?.method, "GET");
    assertEquals(result, record);
    assertEquals("key" in result, false);
  });

  it("sends the creation idempotency header and accepts metadata-only replay", async () => {
    const { createAccountsAccessApi } = await import("./accounts-access.generated.ts");
    const { config, calls } = recorder();
    const body = { name: "Build key", scopes: ["read"] };
    const api = createAccountsAccessApi(config);
    await api.createApiKey({ body, headers: { "idempotency-key": "create-build-key-1" } });
    assertEquals(calls[0]?.path, "/api-keys");
    assertEquals(calls[0]?.init?.method, "POST");
    assertEquals(calls[0]?.init?.body, JSON.stringify(body));
    assertEquals(new Headers(calls[0]?.init?.headers).get("idempotency-key"), "create-build-key-1");
    // The first response has a secret; retries return only the original metadata.
    type Responses = import("./contract/api.generated.ts").operations["createApiKey"]["responses"];
    const replay = {
      id: "22222222-2222-4222-8222-222222222222",
      project_id: null,
      user_id: "33333333-3333-4333-8333-333333333333",
      scope: "account",
      name: body.name,
      key_prefix: "vf_example",
      created_at: "2026-01-01T00:00:00.000Z",
      expires_at: null,
      scopes: body.scopes,
    } satisfies Responses[200]["content"]["application/json"];
    config.transport = { request: () => Promise.resolve(replay) };
    assertEquals(
      await api.createApiKey({ body, headers: { "idempotency-key": "create-build-key-1" } }),
      replay,
    );
    type Conflict = Responses[409]["content"]["application/problem+json"];
    const conflict: Conflict = { type: "about:blank", title: "Conflict", status: 409 };
    const problem = Object.assign(new Error("Conflict"), { problem: conflict });
    config.transport = { request: () => Promise.reject(problem) };
    const error = await assertRejects(
      () => api.createApiKey({ body, headers: { "idempotency-key": "create-build-key-1" } }),
      Error,
      "Conflict",
    );
    assertEquals(error, problem);
    const created = {
      ...replay,
      key: "vf_example_secret",
    } satisfies Responses[201]["content"]["application/json"];
    config.transport = { request: () => Promise.resolve(created) };
    const result = await api.createApiKey({ body });
    if (!("key" in result)) throw new Error("First issuance must return the secret");
    assertEquals(result.key, created.key);
  });

  it("reads linked, unlinked and older source schedules through the REST client", async () => {
    const { createRunsAutomationApi } = await import("./runs-automation.generated.ts");
    type Entry = ApiResult<"listSourceSchedules", false>["data"][number];
    const base = {
      id: "daily",
      name: "Daily report",
      description: null,
      target: { kind: "task" as const, id: "report" },
      schedule: "0 8 * * *",
      cron: "0 8 * * *",
      timezone: "UTC",
      runtime_target_kind: "main_branch" as const,
      runtime_target_environment_id: null,
      runtime_target_branch_id: null,
      config: {},
      timeout_seconds: 30,
      backoff_limit: 0,
      concurrency_policy: "Forbid",
      max_runs: null,
      health: { max_staleness_seconds: 86400 },
      definition_source: "source" as const,
      source_trigger_id: "daily",
      source_path: "schedules/daily.ts",
      source_hash: "example",
      edit_mode: "structured" as const,
    };
    const data: Entry[] = [
      { ...base, materialized_schedule_id: "22222222-2222-4222-8222-222222222222" },
      { ...base, materialized_schedule_id: null },
      base,
    ];
    const api = createRunsAutomationApi({
      transport: { request: () => Promise.resolve({ data }) },
    });
    const page = await api.listSourceSchedules({ path: { project_reference: "example" } });
    assertEquals(page.data.map((entry) => entry.materialized_schedule_id), [
      "22222222-2222-4222-8222-222222222222",
      null,
      undefined,
    ]);
    assertEquals(page.data[0]?.cron, base.schedule);
    assertEquals(page.data[0]?.health?.max_staleness_seconds, 86400);
  });

  it("describes no operation or name that the API has removed", () => {
    type Operation = { parameters: { name?: string }[]; requestBody?: unknown };
    const paths = apiContract.paths as unknown as Record<string, Record<string, Operation>>;
    for (
      const path of [
        "/agent-labels",
        "/marketplace-agents",
        "/projects/{project_reference}/agent-cards",
        "/projects/{project_reference}/agent-tool-references",
        "/projects/{project_reference}/connected-agents",
        "/projects/{project_reference}/environments/{environment_id}/servers",
      ]
    ) {
      assertEquals(paths[path], undefined, path);
    }
    const names = (path: string, method: string) =>
      JSON.stringify(paths[path]?.[method]?.requestBody);
    const uploads = names("/projects/{project_reference}/uploads", "post");
    assert(uploads.includes('"size_bytes"') && !uploads.includes('"file_path":'));
    const create = names("/conversations", "post");
    assert(create.includes('"project_reference"'));
    const list = (paths["/conversations"]?.get?.parameters ?? []).map((parameter) =>
      parameter.name
    );
    assert(list.includes("project_reference") && !list.includes("project_id"));
    // Shared response types keep their current fields when a list around them is renamed.
    const schemas = apiContract.components.schemas;
    assertEquals(["id", "key", "value"].filter((key) => !(key in schemas.Label.properties)), []);
    assert("input_eur_per_1m" in schemas.PublicCatalogProviderPricing.properties);
  });

  it("sends the exact environment name with the pagination cursor", async () => {
    const { createProjectsApi } = await import("./projects.generated.ts");
    const { config, calls } = recorder();
    await createProjectsApi(config).listEnvironments({
      path: { project_reference: "my-project" },
      query: { name: "QA + Preview", cursor: "page-2" },
    });
    assertEquals(
      calls[0]?.path,
      "/projects/my-project/environments?cursor=page-2&name=QA+%2B+Preview",
    );
  });

  it("lists environments by search and visibility with the matching total", async () => {
    const { createProjectsApi } = await import("./projects.generated.ts");
    const { config, calls } = recorder();
    config.transport = {
      request(path, init) {
        calls.push({ path, init });
        return Promise.resolve({
          data: [],
          page_info: { self: null, first: null, next: null, prev: null, total: 3 },
        });
      },
    };
    const page = await createProjectsApi(config).listEnvironments({
      path: { project_reference: "my-project" },
      query: { search: "stag", protected: "true" },
    });
    const total: number = page.page_info.total;
    assertEquals(total, 3);
    assertEquals(
      calls[0]?.path,
      "/projects/my-project/environments?search=stag&protected=true",
    );
    // Existing callers that send only the earlier filters keep compiling.
    await createProjectsApi(config).listEnvironments({
      path: { project_reference: "my-project" },
      query: { name: "preview", sort_by: "updated_at" },
    });
  });

  it("reads conversation records without a category or responder across the chat API", async () => {
    const { createChatApi } = await import("./chat.generated.ts");
    type Conversation =
      & ApiResult<"createConversation", false>
      & ApiResult<"listConversations", false>["data"][number]
      & ApiResult<"getConversation", false>
      & ApiResult<"updateConversation", false>;
    const record = {
      id: "22222222-2222-4222-8222-222222222222",
      status: "active",
      message_count: 1,
      created_by: null,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      participants: [],
      project: null,
      agent: { id: "researcher", name: "Researcher", avatar_url: null, can_run: true },
      metadata: { type: "ticket" },
      initial_message_id: null,
    } satisfies Conversation;
    const api = createChatApi({
      transport: {
        request: (path, init) =>
          Promise.resolve(
            path === "/conversations" && init?.method === "GET" ? { data: [record] } : record,
          ),
      },
    });
    const path = { conversation_id: record.id };
    const created = await api.createConversation({ body: { metadata: record.metadata } });
    const page = await api.listConversations();
    const found = await api.getConversation({ path });
    const updated = await api.updateConversation({ path, body: { title: "Confirmed" } });
    assert(page.data[0]);
    for (const result of [created, page.data[0], found, updated]) {
      assertEquals(result.agent?.id, "researcher");
      assertEquals(result.metadata?.type, "ticket");
    }
  });

  it("preserves absent and human requesters in schedule and child run summaries", async () => {
    const { createRunsAutomationApi } = await import("./runs-automation.generated.ts");
    type Requester = Pick<
      & ApiResult<"listScheduleAgentRunSummaries", false>["data"][number]
      & ApiResult<"listConversationChildAgentRunSummaries", false>["data"][number]
      & ApiResult<"listAllConversationChildAgentRunSummaries", false>["data"][number],
      "requested_by_user_id"
    >;
    const userId = "22222222-2222-4222-8222-222222222222";
    const data: Requester[] = [
      { requested_by_user_id: null },
      { requested_by_user_id: userId },
    ];
    const api = createRunsAutomationApi({
      transport: { request: () => Promise.resolve({ data }) },
    });
    const path = { conversation_id: "conversation" };
    const pages = await Promise.all([
      api.listScheduleAgentRunSummaries({
        path: { project_reference: "project", schedule_id: "schedule" },
      }),
      api.listConversationChildAgentRunSummaries({ path }),
      api.listAllConversationChildAgentRunSummaries({ path, query: { parent_run_id: "parent" } }),
    ]);
    for (const page of pages) {
      assertEquals(page.data.map((run) => run.requested_by_user_id), [null, userId]);
    }
  });

  it("accepts a source tool target on the runs and automation API", async () => {
    const { createRunsAutomationApi } = await import("./runs-automation.generated.ts");
    const { config, calls } = recorder();
    const body = {
      project_id: "22222222-2222-4222-8222-222222222222",
      target: { type: "tool" as const, id: "design-review" },
      input: { surface: "payments desk" },
    };
    await createRunsAutomationApi(config).createRun({ body });
    assertEquals(calls[0]?.path, "/runs");
    assertEquals(calls[0]?.init?.body, JSON.stringify(body));
  });

  it("routes a generated method through the host transport and encodes path segments", async () => {
    const { config, calls } = recorder();
    const api = createProjectsApi(config);
    const signal = new AbortController().signal;
    await api.getProject({ path: { project_reference: "account/project ?#" } }, {
      signal,
      maxResponseBytes: 1024,
    });
    assert(calls[0]);
    assertEquals(calls[0].path, "/projects/account%2Fproject%20%3F%23");
    assertEquals(calls[0].init?.method, "GET");
    assertEquals(calls[0].init?.signal, signal);
    assertEquals(calls[0].init?.maxResponseBytes, 1024);
  });
  it("rejects missing path inputs and dot segments before dispatch", async () => {
    const { config, calls } = recorder();
    const api = createProjectsApi(config);
    // Runtime checks also protect JavaScript callers.
    await assertRejects(() => api.getProject({ path: {} } as never), TypeError, "Missing");
    await assertRejects(
      () => api.getProject({ path: { project_reference: ".." } }),
      TypeError,
      "Invalid",
    );
    assertEquals(calls.length, 0);
  });
  it("serializes repeated query values, false and zero, and contract headers", async () => {
    const { config, calls } = recorder();
    await callOperation(
      config,
      {
        route: "/example",
        method: "GET",
        bodyRequired: false,
        media: [],
        raw: false,
        parameters: [
          { in: "query", name: "scope[]", explode: true },
          { in: "query", name: "enabled" },
          { in: "query", name: "offset" },
          { in: "query", name: "absent" },
          { in: "header", name: "If-Match", required: true },
        ],
      },
      {
        query: { "scope[]": ["a", "b"], enabled: false, offset: 0, absent: null },
        headers: { "If-Match": '"v1"' },
      } as never,
    );
    assert(calls[0]);
    assertEquals(calls[0].path, "/example?scope%5B%5D=a&scope%5B%5D=b&enabled=false&offset=0");
    assertEquals(new Headers(calls[0].init?.headers).get("If-Match"), '"v1"');
  });
  it("sends JSON bodies and rejects missing bodies and invalid media types", async () => {
    const { config, calls } = recorder();
    const descriptor = {
      route: "/example",
      method: "POST",
      parameters: [],
      bodyRequired: true,
      media: ["application/json"],
      raw: false,
    };
    await callOperation(config, descriptor, { body: { text: "hello" } } as never);
    assert(calls[0]);
    assertEquals(calls[0].init?.body, '{"text":"hello"}');
    assertEquals(new Headers(calls[0].init?.headers).get("Content-Type"), "application/json");
    await assertRejects(
      () => callOperation(config, descriptor),
      TypeError,
      "Missing API request body",
    );
    await assertRejects(
      () => callOperation(config, descriptor, { body: "x", contentType: "text/plain" } as never),
      TypeError,
      "Unsupported",
    );
  });
  it("preserves binary bodies and exposes streams only through an explicit response transport", async () => {
    const { config, calls } = recorder();
    const descriptor = {
      route: "/example",
      method: "POST",
      parameters: [],
      bodyRequired: true,
      media: ["application/octet-stream"],
      raw: true,
    };
    const bytes = new Uint8Array([0, 255]);
    const input = { body: bytes, contentType: "application/octet-stream" } as never;
    await assertRejects(
      () => callOperation(config, descriptor, input),
      TypeError,
      "responseTransport",
    );
    assertEquals(calls.length, 0);
    const response = new Response("data: hello\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
    config.responseTransport = {
      request(_path, init) {
        assertEquals(init?.body, bytes);
        return Promise.resolve(response);
      },
    };
    assertEquals(await callOperation(config, descriptor, input), response);
    assertEquals(response.bodyUsed, false);
    await response.body?.cancel();
  });
  it("preserves transport errors and empty success bodies", async () => {
    const { config } = recorder();
    const descriptor = {
      route: "/example",
      method: "DELETE",
      parameters: [],
      bodyRequired: false,
      media: [],
      raw: false,
    };
    config.transport = {
      request() {
        return Promise.resolve(undefined);
      },
    };
    assertEquals(await callOperation(config, descriptor), undefined);
    const error = new Error("host transport refusal");
    config.transport = {
      request() {
        return Promise.reject(error);
      },
    };
    assertEquals(await assertRejects(() => callOperation(config, descriptor)), error);
  });
});

// Compile-time request and response checks run in the SDK CI lane.
function checkTypes(config: ApiConfig) {
  const projects = createProjectsApi(config);
  // @ts-expect-error A path parameter is required by the contract.
  projects.getProject();
  // @ts-expect-error A misspelled query parameter is not in the contract.
  projects.listProjects({ query: { limti: 1 } });
  // @ts-expect-error A project body requires its name when supplied.
  projects.createProject({ body: { description: "missing name" } });
  const runtime = createProjectsApi(config);
  const path = {
    project_reference: "example",
    environment_id: "22222222-2222-4222-8222-222222222222",
  };
  runtime.listEnvironmentVariables({ path });
  runtime.listEnvironmentVariables({
    path,
    query: { cursor: "33333333-3333-4333-8333-333333333333", limit: 20, sort_by: "key" },
  });
  runtime.listEnvironmentVariables({
    path,
    query: { keys: "DATABASE_URL,CACHE_URL", sort_by: "updated_at", sort_order: "asc" },
  });
  runtime.listEnvironmentVariables({
    path,
    query: { keys: "DATABASE_URL", sort_by: "updated_at", sort_order: "desc" },
  });
  // @ts-expect-error The list filter is comma-separated text, not an array.
  runtime.listEnvironmentVariables({ path, query: { keys: ["DATABASE_URL"] } });
  // @ts-expect-error Only the contracted sort fields are accepted.
  runtime.listEnvironmentVariables({ path, query: { sort_by: "created_at" } });
  // @ts-expect-error Only ascending and descending orders are accepted.
  runtime.listEnvironmentVariables({ path, query: { sort_order: "ascending" } });
  const result = projects.getProject({ path: { project_reference: "example" } });
  const id: Promise<string> = result.then((project) => project.id);
  return id;
}
void checkTypes;

// Exercise the canonical decoder boundary rather than a transport that already decoded emptiness.
describe("contract response decoding", () => {
  it("reads typed outcomes from exact worker claim and lease renewal responses", async () => {
    const { readVeryfrontApiResponse } = await import(
      "#veryfront/platform/adapters/veryfront-api-transport.ts"
    );
    const { createRunsAutomationApi } = await import("./runs-automation.generated.ts");
    const path = { worker_id: "22222222-2222-4222-8222-222222222222", run_id: "run-1" };
    const replies = [
      { run: null, outcome: "idle" },
      { run: null, outcome: "lease_lost" },
      { run: null, outcome: "run_terminal" },
    ];
    const calls: string[] = [];
    const api = createRunsAutomationApi({
      transport: {
        request(route, init = {}) {
          calls.push(route);
          return readVeryfrontApiResponse(
            Response.json(replies.shift()),
            init,
            "https://api.veryfront.org" + route,
          );
        },
      },
    });
    const claim = await api.claimExactAgentWorkerRun({ path });
    const claimOutcome: ApiResult<"claimAgentWorkerRun", false>["outcome"] = claim.outcome;
    assertEquals(claimOutcome, "idle");
    assertEquals(claim.run, null);
    for (const expected of ["lease_lost", "run_terminal"]) {
      const renewal = await api.renewExactAgentWorkerRunLease({ path });
      const renewalOutcome: ApiResult<"renewAgentWorkerRunLease", false>["outcome"] =
        renewal.outcome;
      assertEquals(renewalOutcome, expected);
      assertEquals(renewal.run, null);
    }
    assertEquals(calls, [
      `/agent-workers/workers/${path.worker_id}/claim/exact`,
      `/agent-workers/workers/${path.worker_id}/runs/${path.run_id}/lease/exact`,
      `/agent-workers/workers/${path.worker_id}/runs/${path.run_id}/lease/exact`,
    ]);
  });

  type Timestamps = {
    created_at: string;
    claimed_at: string | null;
    last_heartbeat_at: string | null;
    finished_at: string | null;
  };
  type WorkerRun = NonNullable<ApiResult<"claimAgentWorkerRun", false>["run"]>;
  async function decodeWorkerLeases(
    timestamps: Timestamps,
    request_snapshot: WorkerRun["request_snapshot"],
  ) {
    const { readVeryfrontApiResponse } = await import(
      "#veryfront/platform/adapters/veryfront-api-transport.ts"
    );
    const { createRunsAutomationApi } = await import("./runs-automation.generated.ts");
    const worker_id = "22222222-2222-4222-8222-222222222222";
    const run_id = "run-1";
    const run = {
      run_id,
      conversation_id: "33333333-3333-4333-8333-333333333333",
      message_id: "44444444-4444-4444-8444-444444444444",
      project_id: null,
      agent_id: "researcher",
      status: "running",
      request_snapshot,
      latest_event_id: 1,
      latest_external_event_sequence: 0,
      lease_owner: worker_id,
      lease_expires_at: "2026-01-01T00:01:00.000Z",
      worker_session: null,
      ...timestamps,
    } satisfies NonNullable<
      & ApiResult<"claimAgentWorkerRun", false>["run"]
      & ApiResult<"renewAgentWorkerRunLease", false>["run"]
    >;
    const exact = {
      ...run,
      latest_event_id: "1",
      event_id_encoding: "postgres-bigint-decimal-v1",
    } satisfies NonNullable<
      & ApiResult<"claimExactAgentWorkerRun", false>["run"]
      & ApiResult<"renewExactAgentWorkerRunLease", false>["run"]
    >;
    const api = createRunsAutomationApi({
      transport: {
        request(path, init = {}) {
          const response = path.endsWith("/exact")
            ? { run: exact, outcome: path.endsWith("/claim/exact") ? "claimed" : "renewed" }
            : { run, outcome: path.endsWith("/claim") ? "claimed" : "renewed" };
          return readVeryfrontApiResponse(
            Response.json(response),
            init,
            "https://api.veryfront.org" + path,
          );
        },
      },
    });
    const path = { worker_id, run_id };
    return [
      await api.claimAgentWorkerRun({ path }),
      await api.claimExactAgentWorkerRun({ path }),
      await api.renewAgentWorkerRunLease({ path }),
      await api.renewExactAgentWorkerRunLease({ path }),
    ];
  }

  it("decodes stored run timestamps on numeric and exact worker claims and renewals", async () => {
    const created_at = "2026-01-01T00:00:00.123Z";
    const cases: Timestamps[] = [
      {
        created_at,
        claimed_at: "2026-01-01T00:00:01.234Z",
        last_heartbeat_at: "2026-01-01T00:00:02.345Z",
        finished_at: "2026-01-01T00:00:03.456Z",
      },
      { created_at, claimed_at: null, last_heartbeat_at: null, finished_at: null },
    ];
    for (const timestamps of cases) {
      for (const [index, result] of (await decodeWorkerLeases(timestamps, null)).entries()) {
        assertEquals(result.outcome, index < 2 ? "claimed" : "renewed");
        assert(result.run);
        const { created_at, claimed_at, last_heartbeat_at, finished_at }: Timestamps = result.run;
        assertEquals({ created_at, claimed_at, last_heartbeat_at, finished_at }, timestamps);
      }
    }
  });

  it("lists filtered environment variables with either updated_at order and existing paging options", async () => {
    const { config, calls } = recorder();
    const api = createProjectsApi(config);
    const path = {
      project_reference: "my-project",
      environment_id: "22222222-2222-4222-8222-222222222222",
    };
    const base = `/projects/my-project/environments/${path.environment_id}/variables`;
    for (const sort_order of ["asc", "desc"] as const) {
      await api.listEnvironmentVariables({
        path,
        query: {
          keys: "DATABASE_URL,CACHE_URL",
          sort_by: "updated_at",
          sort_order,
          cursor: "33333333-3333-4333-8333-333333333333",
          limit: 2,
        },
      });
      const call = calls.at(-1)!;
      const url = new URL(call.path, "https://api.veryfront.test");
      assertEquals(url.pathname, base);
      assertEquals(Object.fromEntries(url.searchParams), {
        keys: "DATABASE_URL,CACHE_URL",
        sort_by: "updated_at",
        sort_order,
        cursor: "33333333-3333-4333-8333-333333333333",
        limit: "2",
      });
      assertEquals(call.init?.method, "GET");
    }
    await api.listEnvironmentVariables({ path });
    assertEquals(calls.at(-1)?.path, base);
    await api.listEnvironmentVariables({
      path,
      query: { limit: 20, sort_by: "key", sort_order: "asc" },
    });
    assertEquals(calls.at(-1)?.path, `${base}?limit=20&sort_by=key&sort_order=asc`);
  });

  it("reads masked environment variable metadata and reports missing lookup keys", async () => {
    const { readVeryfrontApiResponse } = await import(
      "#veryfront/platform/adapters/veryfront-api-transport.ts"
    );
    const { createProjectsApi } = await import("./projects.generated.ts");
    const variable = {
      id: "33333333-3333-4333-8333-333333333333",
      key: "DATABASE_URL",
      value: "********",
      has_value: true,
      secret: true,
      created_at: "2026-01-01T10:00:00.000Z",
      updated_at: "2026-01-02T10:00:00.000Z",
    } satisfies ApiResult<"getEnvironmentVariable", false>;
    const lookup = {
      data: [variable],
      missing: ["CACHE_URL"],
    } satisfies ApiResult<"lookupEnvironmentVariables", false>;
    const path = {
      project_reference: "my-project",
      environment_id: "22222222-2222-4222-8222-222222222222",
    };
    const base = `/projects/my-project/environments/${path.environment_id}`;
    const api = createProjectsApi({
      transport: {
        request(route, init = {}) {
          assertEquals(init.method, "GET");
          const single = route === `${base}/variables/DATABASE_URL`;
          if (!single) assertEquals(route, `${base}/variable-keys?keys=DATABASE_URL%2CCACHE_URL`);
          return readVeryfrontApiResponse(
            Response.json(single ? variable : lookup),
            init,
            "https://api.veryfront.org" + route,
          );
        },
      },
    });
    const found = await api.getEnvironmentVariable({ path: { ...path, key: variable.key } });
    const result = await api.lookupEnvironmentVariables({
      path,
      query: { keys: "DATABASE_URL,CACHE_URL" },
    });
    assertEquals(found, variable);
    assertEquals(result.data, [variable]);
    assertEquals(result.missing, ["CACHE_URL"]);
  });

  it("preserves both snapshot spellings and native payloads on worker claims and renewals", async () => {
    const timestamps = {
      created_at: "2026-01-01T00:00:00.123Z",
      claimed_at: null,
      last_heartbeat_at: null,
      finished_at: null,
    };
    const legacy = {
      messages: [{ id: "m1", role: "user", parts: [], createdAt: timestamps.created_at }],
      tools: [{ name: "lookup", inputSchema: { type: "object" } }],
      context: [{ type: "resource", uri: "file:///example", mimeType: "text/plain" }],
      agentSource: { type: "environment", environmentName: "test", releaseId: "r1" },
      integrationConnectionBindings: [],
      forwardedProps: { exampleKey: true },
      traceContext: { traceId: "trace", spanId: "span", traceFlags: 1 },
    } satisfies NonNullable<WorkerRun["request_snapshot"]>;
    const config = {
      id: "researcher",
      name: "Researcher",
      description: "",
      instructions: "Research the topic.",
      toolApproval: [{ approvers: [{ kind: "role", role: "owner" }], expiresInSeconds: 60 }],
    } satisfies NonNullable<WorkerRun["request_snapshot"]>["agent_config"];
    const dual = {
      ...legacy,
      agentConfig: config,
      agent_config: config,
      agent_source: legacy.agentSource,
      integration_connection_bindings: legacy.integrationConnectionBindings,
      forwarded_props: legacy.forwardedProps,
      trace_context: legacy.traceContext,
    } satisfies NonNullable<WorkerRun["request_snapshot"]>;
    for (const snapshot of [legacy, dual]) {
      for (const result of await decodeWorkerLeases(timestamps, snapshot)) {
        const decoded = result.run?.request_snapshot;
        assert(decoded);
        assertEquals(decoded, snapshot);
        assertEquals(decoded.agent_source, snapshot === dual ? legacy.agentSource : undefined);
        assertEquals(decoded.trace_context?.traceId, snapshot === dual ? "trace" : undefined);
        assertEquals(
          decoded.agent_config?.toolApproval?.[0]?.expiresInSeconds,
          snapshot === dual ? 60 : undefined,
        );
      }
    }
  });

  it("decodes schedule health and keeps nested values alongside the flat fields", async () => {
    const { readVeryfrontApiResponse } = await import(
      "#veryfront/platform/adapters/veryfront-api-transport.ts"
    );
    const { createRunsAutomationApi } = await import("./runs-automation.generated.ts");
    // Selected fields from a schedule response with a staleness budget configured.
    const record = {
      schedule: "0 6 * * *",
      cron: "0 6 * * *",
      runtime_target_kind: "environment",
      runtime_target_environment_id: "22222222-2222-4222-8222-222222222222",
      runtime_target_branch_id: null,
      runtime_target: {
        kind: "environment",
        environment_id: "22222222-2222-4222-8222-222222222222",
        branch_id: null,
      },
      concurrency_policy: "Forbid",
      concurrency: { policy: "Forbid" },
      health: { max_staleness_seconds: 86400 },
      health_status: {
        state: "healthy",
        evaluated_at: "2026-12-27T13:42:06.732Z",
        age_seconds: null,
        last_run_at: "2026-12-27T06:00:24.636244Z",
      },
      next_run_at: "2026-12-28T06:00:00.000Z",
    } as const;
    let createStatus = 201;
    const api = createRunsAutomationApi({
      transport: {
        request(path, init = {}) {
          const created = init.method === "POST";
          const readBody = path.endsWith("/schedules") ? { data: [record] } : record;
          const body = created ? { schedule: record } : readBody;
          return readVeryfrontApiResponse(
            Response.json(body, { status: created ? createStatus : 200 }),
            init,
            "https://api.veryfront.org" + path,
          );
        },
      },
    });
    const project = { project_reference: "project" };
    const path = { ...project, schedule_id: "schedule" };
    const page = await api.listSchedules({ path: project });
    const found = await api.getSchedule({ path });
    const updated = await api.updateSchedule({ path, body: { schedule: record.schedule } });
    const created = await api.createSchedule({
      path: project,
      body: { name: "Daily", target: { kind: "task", id: "daily" }, schedule: record.schedule },
    });
    createStatus = 200;
    const reused = await api.createSchedule({
      path: project,
      body: { name: "Daily", target: { kind: "task", id: "daily" }, schedule: record.schedule },
    });
    assert(page.data[0]);
    for (const result of [page.data[0], found, updated, created.schedule, reused.schedule]) {
      assertEquals(result.cron, result.schedule);
      assertEquals(result.runtime_target.kind, result.runtime_target_kind);
      assertEquals(result.runtime_target.environment_id, result.runtime_target_environment_id);
      assertEquals(result.runtime_target.branch_id, result.runtime_target_branch_id);
      assertEquals(result.concurrency.policy, result.concurrency_policy);
      assert(result.health);
      assertEquals(result.health.max_staleness_seconds, 86400);
      assertEquals(result.health_status, record.health_status);
      assertEquals(result.next_run_at, record.next_run_at);
    }
  });

  it("accepts bodyless 200 successes with the canonical decoder", async () => {
    const { readVeryfrontApiResponse } = await import(
      "#veryfront/platform/adapters/veryfront-api-transport.ts"
    );
    const { createAccountsAccessApi } = await import("./accounts-access.generated.ts");
    const config: ApiConfig = {
      transport: {
        request(path, init = {}) {
          const response = new Response(null, { status: 200 });
          return (init.onResponse ?? readVeryfrontApiResponse)(
            response,
            init,
            "https://api.veryfront.org" + path,
          );
        },
      },
    };
    assertEquals(
      await createAccountsAccessApi(config).probeMagicLink(
        { query: { token: "example" } } as never,
      ),
      undefined,
    );
  });
  it("accepts concrete types for wildcard asset bodies and rejects literal ranges", async () => {
    const { createInternalApi } = await import("./internal.generated.ts");
    const { config, calls } = recorder();
    const api = createInternalApi(config);
    const path = { artifact_id: "example", attempt_count: 1, content_hash: "example" };
    await api.writeDependencyArtifactAsset(
      { path, contentType: "text/javascript", body: "export {};" },
    );
    assertEquals(new Headers(calls[0]?.init?.headers).get("Content-Type"), "text/javascript");
    await api.writeDependencyArtifactAsset({
      path,
      contentType: "application/json",
      body: '{"asset":true}',
    });
    assertEquals(calls[1]?.init?.body, '{"asset":true}');
    await assertRejects(
      () => api.writeDependencyArtifactAsset({ path, contentType: "*/*", body: "x" } as never),
      TypeError,
      "Unsupported",
    );
  });
  it("exposes ETag for a contract-required If-Match update", async () => {
    const { readVeryfrontApiResponse } = await import(
      "#veryfront/platform/adapters/veryfront-api-transport.ts"
    );
    const { createRunsAutomationApi } = await import("./runs-automation.generated.ts");
    const calls: TransportRequestInit[] = [];
    const config: ApiConfig = {
      transport: {
        request(path, init = {}) {
          calls.push(init);
          const response = new Response("{}", {
            headers: { "content-type": "application/json", etag: '"v1"' },
          });
          return (init.onResponse ?? readVeryfrontApiResponse)(
            response,
            init,
            "https://api.veryfront.org" + path,
          );
        },
      },
    };
    const api = createRunsAutomationApi(config);
    let etag = "";
    await api.getRun({ path: { run_id: "example" } }, {
      onHeaders: (headers: Headers) => {
        etag = headers.get("etag") ?? "";
      },
    });
    assertEquals(etag, '"v1"');
    await api.updateRun({ path: { run_id: "example" }, headers: { "If-Match": etag }, body: {} });
    assertEquals(new Headers(calls[1]?.headers).get("If-Match"), etag);
  });
});

describe("generated API failures", () => {
  it("tells the transport that the caller receives every error", async () => {
    const { config, calls } = recorder();
    await createProjectsApi(config).getProject({ path: { project_reference: "example" } });
    assertEquals(calls[0]?.init?.errorResponseMode, "problem");
  });
});

describe("contract query scope and response negotiation", () => {
  it("keeps explicit-main embedding reads distinct from project-wide reads", async () => {
    const { createProjectsApi } = await import("./projects.generated.ts");
    const { config, calls } = recorder();
    const api = createProjectsApi(config);
    const path = { project_reference: "example", chunk_id: "chunk" };
    await api.listEmbeddings({ path, query: { dimension: "768", branch_id: null } });
    await api.getChunkEmbedding({ path, query: { dimension: "768", branch_id: null } });
    await api.listEmbeddings({ path, query: { dimension: "768" } });
    await api.getChunkEmbedding({
      path,
      query: { dimension: "768", environment: "PREVIEW", branch_id: null },
    });
    await api.getChunkEmbedding({ path, query: { dimension: "768", branch_id: "branch" } });
    for (const index of [0, 1, 3]) {
      const query = new URL("https://example.test" + calls[index]!.path).searchParams;
      assertEquals(query.get("environment"), "PREVIEW");
      assertEquals(query.has("branch_id"), false);
    }
    assertEquals(
      new URL("https://example.test" + calls[2]!.path).searchParams.has("environment"),
      false,
    );
    assertEquals(
      new URL("https://example.test" + calls[4]!.path).searchParams.get("branch_id"),
      "branch",
    );
  });
});

describe("environment serving metadata responses", () => {
  it("declares the served deployment and domain fields in the environment contract", async () => {
    const { default: contract } = await import("./contract/openapi.sdk.json", {
      with: { type: "json" },
    });
    const schema = contract.components.schemas.Environment;
    for (const field of ["active_deployment", "hostname", "domain_metadata"]) {
      assert(field in schema.properties, `Environment is missing ${field}`);
      assert(schema.required.includes(field), `Environment must require ${field}`);
    }
  });

  it("decodes deployment and domain metadata on every environment response", async () => {
    const { createProjectsApi } = await import("./projects.generated.ts");
    const { readVeryfrontApiResponse } = await import(
      "#veryfront/platform/adapters/veryfront-api-transport.ts"
    );
    type Environment =
      & ApiResult<"listEnvironments", false>["data"][number]
      & ApiResult<"getEnvironment", false>
      & ApiResult<"createEnvironment", false>
      & ApiResult<"updateEnvironment", false>;
    const projectId = "2b4c6d8e-1f3a-4b5c-8d9e-0a1b2c3d4e5f";
    const environmentId = "00c9c35d-bd1f-425a-836a-536b21b0662f";
    const record = {
      id: environmentId,
      project_id: projectId,
      name: "preview",
      protected: false,
      domains: ["preview.example.test"],
      environment_variables: [],
      deployment: null,
      created_at: "2026-01-01T00:00:00.123Z",
      updated_at: "2026-01-01T00:00:00.123Z",
      active_deployment: {
        id: "11111111-1111-4111-8111-111111111111",
        environment_id: environmentId,
        release_id: "22222222-2222-4222-8222-222222222222",
        status: "deployed",
      },
      hostname: "preview.example.test",
      domain_metadata: [{
        id: "33333333-3333-4333-8333-333333333333",
        domain: "preview.example.test",
        environment_id: environmentId,
        project_id: projectId,
        created_at: null,
        updated_at: null,
      }],
    } satisfies Environment;
    for (
      const data of [record, {
        ...record,
        active_deployment: null,
        hostname: null,
        domain_metadata: [],
      }]
    ) {
      const api = createProjectsApi({
        transport: {
          request(path, init = {}) {
            const body = init.method === "GET" && path.endsWith("/environments")
              ? { data: [data], page_info: { has_next_page: false, end_cursor: null } }
              : data;
            const response = Response.json(body);
            return (init.onResponse ?? readVeryfrontApiResponse)(
              response,
              init,
              "https://api.veryfront.org" + path,
            );
          },
        },
      });
      const path = { project_reference: "example", environment_id: environmentId };
      const page = await api.listEnvironments({ path });
      const results = [
        page.data[0]!,
        await api.getEnvironment({ path }),
        await api.createEnvironment({ path, body: { name: "preview" } }),
        await api.updateEnvironment({ path, body: { name: "preview" } }),
      ];
      for (const result of results) {
        assertEquals(result.active_deployment, data.active_deployment);
        assertEquals(result.hostname, data.hostname);
        assertEquals(result.domain_metadata, data.domain_metadata);
      }
    }
  });
});
