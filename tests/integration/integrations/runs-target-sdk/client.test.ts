import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import type { components, operations, paths } from "#veryfront/runs/contract/runs-api.generated.ts";
import {
  type CanonicalRunStreamFrame,
  createRunsSdk,
  type RunsDeleteAcknowledgement,
  type RunsInput,
  type RunsOperationId,
  type RunsOutput,
  type RunsPaginatedOperationId,
  type RunsProblem,
  runsProblemOf,
  type RunsResult,
  type RunStreamFrame,
} from "#veryfront/runs/target/client.ts";
import {
  createFixtureTransport,
  fixtureResponse,
  RUNS_OPERATION_FIXTURES,
} from "#veryfront/runs/target/client.test-helpers.ts";
import { RUNS_OPERATIONS } from "#veryfront/runs/target/operations.ts";
import { createCanonicalVeryfrontApiTransport } from "#veryfront/platform/adapters/veryfront-api-transport.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";

type Schemas = components["schemas"];
type Expect<T extends true> = T;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true
  : false;
type Routes = typeof RUNS_OPERATIONS;
type ContractOperation<K extends RunsOperationId> =
  paths[Routes[K]["path"]][Lowercase<Routes[K]["method"]> & keyof paths[Routes[K]["path"]]];
type IsEventStream<K extends RunsOperationId> = operations[K]["responses"] extends
  { 200: { content: { "text/event-stream": string } } } ? true : false;

// Compile-time checks: `deno check` and the CI test typecheck (`lint:test-typecheck`) enforce them.
export type RunsSdkTypeChecks = [
  // Every route resolves to exactly its operation in the pinned `paths`.
  Expect<
    Equal<{ [K in RunsOperationId]: ContractOperation<K> }, Pick<operations, RunsOperationId>>
  >,
  // Only the event-stream operation is flagged as a stream.
  Expect<
    Equal<
      { [K in RunsOperationId]: IsEventStream<K> },
      { [K in RunsOperationId]: Routes[K] extends { stream: true } ? true : false }
    >
  >,
  Expect<Equal<RunsOutput<"getRun">, Schemas["Run"]>>,
  Expect<Equal<RunsOutput<"createRun">, Schemas["CreateRunResult"]>>,
  Expect<Equal<RunsOutput<"deleteRun">, RunsDeleteAcknowledgement | undefined>>,
  Expect<
    Equal<
      RunsOutput<"getRun" | "deleteRun">,
      Schemas["Run"] | RunsDeleteAcknowledgement | undefined
    >
  >,
  Expect<Equal<RunsResult<"streamRunEvents">, AsyncIterable<RunStreamFrame>>>,
  Expect<Equal<RunStreamFrame["event"], CanonicalRunStreamFrame>>,
  Expect<Equal<RunStreamFrame["event"]["event_id"], number | null>>,
  Expect<Equal<RunStreamFrame["event"]["payload"]["type"], string>>,
  Expect<Equal<RunsInput<"createRun">["body"], Schemas["CreateRunRequest"]>>,
  Expect<Equal<RunsInput<"createRun">["headers"], { "Idempotency-Key": string }>>,
  Expect<
    Equal<
      RunsInput<"createRunHeartbeat">["headers"],
      {
        "x-veryfront-run-dispatch-acceptance"?: "true";
        "x-veryfront-run-credential-rotation"?: "v2";
      } | undefined
    >
  >,
  Expect<
    Equal<
      RunsPaginatedOperationId,
      | "listRuns"
      | "listProjectRuns"
      | "listConversationRuns"
      | "listRunEvents"
      | "listRunInputRequests"
      | "listConversationInputRequests"
      | "listProjectWebhookRuns"
      | "listEvalRuns"
      | "listRunChildRuns"
      | "listConversationChildRuns"
    >
  >,
];

const BASE_URL = "https://api.example.test";
const RUN_ID = "11111111-1111-4111-8111-111111111111";

const FIXTURE_INPUTS = {
  createRun: RUNS_OPERATION_FIXTURES.createRun.input,
  finalizeRun: RUNS_OPERATION_FIXTURES.finalizeRun.input,
};
const FIXTURE_RUN = RUNS_OPERATION_FIXTURES.getRun.response.body;

function sdkWith(responses: Response[]) {
  const fixture = createFixtureTransport(responses);
  return {
    sdk: createRunsSdk({ transport: fixture.transport }),
    ...fixture,
  };
}

/** The `VeryfrontError` that `fn` rejects with. */
async function rejection(fn: () => Promise<unknown>): Promise<VeryfrontError> {
  return await assertRejects(fn, VeryfrontError) as VeryfrontError;
}

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const collected: T[] = [];
  for await (const item of items) collected.push(item);
  return collected;
}

function problemResponse(problem: RunsProblem): Response {
  return new Response(JSON.stringify(problem), {
    status: problem.status,
    headers: { "Content-Type": "application/problem+json" },
  });
}

// Stream fixtures use the canonical five-field frame served by the API.
function canonicalFrame(
  payload: { type: string; [key: string]: unknown },
  id: number,
): CanonicalRunStreamFrame {
  return {
    event_id: id,
    event_type: payload.type,
    payload,
    is_error: false,
    created_at: "2026-10-04T20:00:00.000Z",
  };
}

function streamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
}

/** An SDK over a canonical transport that retries `maxRetries` times with a per-attempt timeout. */
function retryingSdkWith(responses: Response[], maxRetries: number, timeoutMs: number) {
  const queue = [...responses];
  let requests = 0;
  const canonical = createCanonicalVeryfrontApiTransport(BASE_URL, () => "user-token", {
    maxRetries,
    initialDelay: 0,
    maxDelay: 0,
  });
  const sdk = createRunsSdk({
    transport: {
      request: (path, init) =>
        withMockFetch(() => {
          requests++;
          const response = queue.shift();
          return response ? Promise.resolve(response) : Promise.reject(new Error("no response"));
        }, () => canonical.request(path, { ...init, timeoutMs })),
    },
  });
  return { sdk, requests: () => requests };
}

/** A body that sends `bytes` and then neither closes nor errors. */
function stalledBody(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
    },
  });
}

/** Rejects with "hung" when `promise` has not settled within `ms`, so a hang fails the test. */
async function settlesWithin<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hung = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("hung")), ms);
  });
  try {
    return await Promise.race([promise, hung]);
  } finally {
    clearTimeout(timer);
  }
}

describe("Runs target SDK", () => {
  it("submits a project tool directly with the supplied arguments", async () => {
    const { transport, requests } = createFixtureTransport([fixtureResponse("createRun")]);
    const body = {
      project_id: "22222222-2222-4222-8222-222222222222",
      target: { type: "tool" as const, id: "design-review" },
      input: { surface: "payments desk" },
    };
    await createRunsSdk({ transport }).createRun({
      body,
      headers: { "Idempotency-Key": "try-design-review" },
    });
    assertEquals(await requests[0]!.json(), body);
  });

  it("sends dispatch acceptance using execution authority and case-insensitive headers", async () => {
    const { transport, requests } = createFixtureTransport([
      fixtureResponse("createRunHeartbeat"),
      fixtureResponse("createRunHeartbeat"),
    ], () => "execution-renewal-token");
    const sdk = createRunsSdk({ transport });
    const input: RunsInput<"createRunHeartbeat"> = {
      ...RUNS_OPERATION_FIXTURES.createRunHeartbeat.input,
      headers: { "x-veryfront-run-dispatch-acceptance": "true" },
    };
    await sdk.createRunHeartbeat(input);
    // JavaScript runtime consumers use the documented HTTP header spelling.
    await sdk.createRunHeartbeat({
      ...input,
      headers: Object.fromEntries([
        ["X-Veryfront-Run-Dispatch-Acceptance", "true"],
      ]),
    });
    for (const request of requests) {
      assertEquals(request.headers.get("X-Veryfront-Run-Dispatch-Acceptance"), "true");
      assertEquals(request.headers.get("Authorization"), "Bearer execution-renewal-token");
      assertEquals(await request.json(), input.body);
    }
  });

  it("sends explicit terminal outcomes using ordinary caller credentials", async () => {
    const succeeded = RUNS_OPERATION_FIXTURES.succeedRun.response.body;
    const failed = RUNS_OPERATION_FIXTURES.failRun.response.body;
    const { transport, requests } = createFixtureTransport([
      fixtureResponse("succeedRun"),
      fixtureResponse("failRun"),
    ], () => "ordinary-user-token");
    assertEquals(succeeded.status, "completed");
    assertEquals(failed.status, "failed");
    assertEquals(failed.output, null);
    assertEquals(failed.error, {
      code: "TASK_FAILED",
      message: "The task could not be completed.",
    });
    const sdk = createRunsSdk({ transport });
    const output = { nested: { nullable: null, values: [false, 0, ""] } };
    const error = { code: "TASK_FAILED", message: "Task failed", details: { nullable: null } };
    assertEquals(
      await sdk.succeedRun({
        path: { run_id: RUN_ID },
        headers: { "Idempotency-Key": "success-key" },
        body: { output },
      }),
      succeeded,
    );
    assertEquals(
      await sdk.failRun({
        path: { run_id: RUN_ID },
        headers: { "Idempotency-Key": "failure-key" },
        body: { error },
      }),
      failed,
    );
    assertEquals(requests.map((request) => [request.method, request.url]), [
      ["POST", `${BASE_URL}/runs/${RUN_ID}/succeed`],
      ["POST", `${BASE_URL}/runs/${RUN_ID}/fail`],
    ]);
    assertEquals(await Promise.all(requests.map((request) => request.json())), [{ output }, {
      error,
    }]);
    assertEquals(requests.map((request) => request.headers.get("Idempotency-Key")), [
      "success-key",
      "failure-key",
    ]);
    for (const request of requests) {
      assertEquals(request.headers.get("Authorization"), "Bearer ordinary-user-token");
      assertEquals(request.headers.has("X-Veryfront-Run-Terminal-Token"), false);
    }
  });

  it("exposes one method per contract operation", () => {
    const { sdk } = sdkWith([]);
    const operationIds = Object.keys(RUNS_OPERATIONS).sort();
    assertEquals(operationIds.length, 33);
    assertEquals(Object.keys(RUNS_OPERATION_FIXTURES).sort(), operationIds);
    for (const operationId of operationIds) {
      assertEquals(typeof sdk[operationId as RunsOperationId], "function", operationId);
    }
  });

  it("serializes every operation's fixture request and returns its typed response", async () => {
    for (const [operationId, fixture] of Object.entries(RUNS_OPERATION_FIXTURES)) {
      const id = operationId as RunsOperationId;
      const response = id === "streamRunEvents"
        ? streamResponse([`id: 42\ndata: ${
          JSON.stringify(canonicalFrame({
            type: "MODEL_CALL_COMPLETED",
            usage: { business_null: null },
          }, 42))
        }\n\n`])
        : fixtureResponse(id);
      const { sdk, requests } = sdkWith([response]);
      const method = sdk[id] as (input: unknown) => unknown;
      const result = method(fixture.input);
      const received = "stream" in RUNS_OPERATIONS[id]
        ? await collect(result as AsyncIterable<RunStreamFrame>)
        : await result;

      assertEquals(requests.length, 1, operationId);
      const [request] = requests;
      assert(request, operationId);
      assertEquals(request.method, RUNS_OPERATIONS[id].method, operationId);
      assertEquals(request.url, `${BASE_URL}${fixture.url}`, operationId);
      assertEquals(request.headers.get("Authorization"), "Bearer user-token", operationId);
      const input = fixture.input as { headers?: Record<string, string>; body?: unknown };
      for (const [name, value] of Object.entries(input.headers ?? {})) {
        assertEquals(request.headers.get(name), value, `${operationId} ${name}`);
      }
      if (input.body === undefined) {
        assertEquals(request.body, null, operationId);
      } else {
        assertEquals(request.headers.get("Content-Type"), "application/json", operationId);
        assertEquals(await request.json(), input.body, operationId);
      }

      if (typeof fixture.response.body === "string") {
        const [frame] = received as RunStreamFrame[];
        assertEquals(frame?.id, "42", operationId);
        assertEquals(frame?.event.payload.type, "MODEL_CALL_COMPLETED", operationId);
      } else {
        assertEquals(received, fixture.response.body, operationId);
      }
    }
  });

  it("repeats array query parameters and omits unset ones", async () => {
    const { sdk, requests } = sdkWith([fixtureResponse("listRuns")]);
    await sdk.listRuns({
      query: {
        status: ["running", "waiting"],
        target_type: ["task"],
        root_only: "true",
        limit: 50,
        cursor: undefined,
      },
    });
    assertEquals(
      requests[0]?.url,
      `${BASE_URL}/runs?status=running&status=waiting&target_type=task&root_only=true&limit=50`,
    );
  });

  it("encodes path parameters and tolerates a trailing slash on the base URL", async () => {
    const fixture = createFixtureTransport(
      [fixtureResponse("listProjectRuns")],
      undefined,
      `${BASE_URL}/`,
    );
    const sdk = createRunsSdk({ transport: fixture.transport });
    await sdk.listProjectRuns({ path: { project_reference: "team/a b" } });
    assertEquals(fixture.requests[0]?.url, `${BASE_URL}/projects/team%2Fa%20b/runs`);
  });

  it("leaves credential selection to the host-owned transport", async () => {
    let token = "user-token";
    const { transport, requests } = createFixtureTransport(
      [fixtureResponse("getRun"), fixtureResponse("finalizeRun")],
      () => token,
    );
    const sdk = createRunsSdk({ transport });
    await sdk.getRun({ path: { run_id: RUN_ID } });
    token = "execution-token";
    await sdk.finalizeRun(FIXTURE_INPUTS.finalizeRun);
    assertEquals(requests.map((request) => request.headers.get("Authorization")), [
      "Bearer user-token",
      "Bearer execution-token",
    ]);
  });

  it("uses the canonical transport's fail-closed redirect policy", async () => {
    const keyed = createFixtureTransport([fixtureResponse("getRun"), fixtureResponse("getRun")]);
    await createRunsSdk({
      transport: keyed.transport,
    }).getRun({ path: { run_id: RUN_ID } });
    await createRunsSdk({
      transport: keyed.transport,
    }).getRun({ path: { run_id: RUN_ID } });
    assertEquals(keyed.requests.map((request) => request.redirect), ["error", "error"]);
  });

  it("rejects an already-aborted request before transport I/O", async () => {
    const { sdk, requests } = sdkWith([fixtureResponse("getRun")]);
    const controller = new AbortController();
    await sdk.getRun({ path: { run_id: RUN_ID } }, { signal: controller.signal });
    assertEquals(requests[0]?.signal.aborted, false);
    controller.abort();
    await assertRejects(() =>
      sdk.getRun({ path: { run_id: RUN_ID } }, { signal: controller.signal })
    );
    assertEquals(requests.length, 1);
  });

  it("accepts a deleteRun acknowledgement body as well as an empty 204", async () => {
    const { sdk, requests } = sdkWith([
      fixtureResponse("deleteRun"),
      new Response(null, { status: 204 }),
    ]);
    const acknowledged: RunsOutput<"deleteRun"> = await sdk.deleteRun({ path: { run_id: RUN_ID } });
    const empty: RunsOutput<"deleteRun"> = await sdk.deleteRun({ path: { run_id: RUN_ID } });
    assertEquals(acknowledged, { ok: true });
    assertEquals(empty, undefined);
    assertEquals(requests.map((request) => request.method), ["DELETE", "DELETE"]);
  });

  it("hands success headers to onHeaders so a getRun ETag can guard updateRun", async () => {
    const { sdk, requests } = sdkWith([
      Response.json(FIXTURE_RUN, { headers: { ETag: '"run-version-7"' } }),
      fixtureResponse("updateRun"),
    ]);
    let etag: string | null = null;
    await sdk.getRun({ path: { run_id: RUN_ID } }, {
      onHeaders: (headers) => etag = headers.get("ETag"),
    });
    assert(etag);
    await sdk.updateRun({
      path: { run_id: RUN_ID },
      headers: { "If-Match": etag },
      body: { title: "Renamed" },
    });
    assertEquals(requests[1]?.headers.get("If-Match"), '"run-version-7"');
  });

  it("maps a malformed success body or stream frame to an API client error", async () => {
    const { sdk } = sdkWith([
      new Response("<html>", { status: 200 }),
      streamResponse(["id: 1\ndata: {not json\n\n"]),
    ]);
    const bodyError = await rejection(() => sdk.getRun({ path: { run_id: RUN_ID } }));
    assertEquals(bodyError.status, 502);
    const frameError = await rejection(() =>
      collect(sdk.streamRunEvents({ path: { run_id: RUN_ID } }))
    );
    assertEquals(frameError.status, 502);
  });

  it("rejects malformed canonical envelopes and contradictory SSE metadata", async () => {
    const valid = canonicalFrame({ type: "TEXT_MESSAGE_CONTENT", delta: "x" }, 7);
    const invalid: unknown[] = [
      {},
      { ...valid, event_id: -1 },
      { ...valid, event_id: 1.5 },
      { ...valid, event_type: "" },
      { ...valid, payload: null },
      { ...valid, payload: { type: "WRONG" } },
      { ...valid, is_error: "false" },
      { ...valid, created_at: 123 },
    ];
    const wires = invalid.map((event) => `data: ${JSON.stringify(event)}\n\n`);
    wires.push(`id: 999\nevent: ${valid.event_type}\ndata: ${JSON.stringify(valid)}\n\n`);
    wires.push(`id: 7\nevent: WRONG\ndata: ${JSON.stringify(valid)}\n\n`);
    for (const wire of wires) {
      const { sdk } = sdkWith([streamResponse([wire])]);
      const error = await rejection(() =>
        collect(sdk.streamRunEvents({ path: { run_id: RUN_ID } }))
      );
      assertEquals(error.status, 502);
    }
  });

  it("preserves canonical transient frames and opaque payload extensions without SSE metadata", async () => {
    const frame = {
      ...canonicalFrame({ type: "CUSTOM", value: { nested: null }, future: [1, 2] }, 7),
      event_id: null,
      created_at: null,
    };
    const { sdk } = sdkWith([
      streamResponse([`event: CUSTOM\ndata: ${JSON.stringify(frame)}\n\n`]),
    ]);
    assertEquals(await collect(sdk.streamRunEvents({ path: { run_id: RUN_ID } })), [{
      id: null,
      event: frame,
    }]);
  });

  it("follows page_info.next with unchanged filters until it is null", async () => {
    const run = FIXTURE_RUN;
    const { sdk, requests } = sdkWith([
      Response.json({ data: [{ ...run, id: "run-1" }], page_info: { next: "run-1" } }),
      Response.json({ data: [{ ...run, id: "run-2" }], page_info: { next: null } }),
    ]);
    const items = await collect(
      sdk.paginate("listRuns", { query: { status: ["running"], limit: 1 } }),
    );
    assertEquals(items.map((item) => item.id), ["run-1", "run-2"]);
    assertEquals(requests.map((request) => new URL(request.url).search), [
      "?status=running&limit=1",
      "?status=running&limit=1&cursor=run-1",
    ]);
  });

  it("stops paginating when the server returns an already used cursor", async () => {
    const { sdk } = sdkWith([
      Response.json({ data: [], page_info: { next: "same" } }),
    ]);
    const error = await rejection(() =>
      collect(
        sdk.paginate("listRunChildRuns", { path: { run_id: RUN_ID }, query: { cursor: "same" } }),
      )
    );
    assertEquals(error.status, 502);
  });

  it("stops paginating when the cursors cycle", async () => {
    const page = (next: string) => Response.json({ data: [], page_info: { next } });
    const { sdk, requests } = sdkWith([page("b"), page("a")]);
    const error = await rejection(() =>
      collect(
        sdk.paginate("listRunChildRuns", { path: { run_id: RUN_ID }, query: { cursor: "a" } }),
      )
    );
    assertEquals(error.status, 502);
    assertEquals(requests.length, 2);
  });

  it("detects cursor cycles after a non-cyclic prefix with bounded cursor state", async () => {
    const cursors = ["prefix", "a", "b", "c", "a", "b", "c", "a", "b", "c", "a"];
    const { sdk, requests } = sdkWith(
      cursors.map((next, index) =>
        Response.json({
          data: [{ id: index === 0 ? "initial" : cursors[index - 1] }],
          page_info: { next },
        })
      ),
    );
    const output: unknown[] = [];
    const error = await rejection(async () => {
      for await (const item of sdk.paginate("listRunChildRuns", { path: { run_id: RUN_ID } })) {
        output.push(item);
      }
    });
    assertEquals(error.status, 502);
    assert(requests.length < cursors.length);
    assertEquals(output.length, requests.length - 1);
    assertEquals(new Set(output.map((item) => (item as { id: string }).id)).size, output.length);
  });

  it("parses event-stream frames split across chunks, CRLF line ends and keep-alive comments", async () => {
    const first = JSON.stringify(
      canonicalFrame({ type: "RUN_STARTED", threadId: "t", runId: RUN_ID }, 7),
    );
    const second = JSON.stringify(canonicalFrame({ type: "STEP_STARTED", stepName: "plan" }, 8));
    const { sdk, requests } = sdkWith([
      streamResponse([
        `: keep-alive\r\n\r\nid: 7\r\ndata: ${first.slice(0, 10)}`,
        `${first.slice(10)}\r`,
        `\n\r\n`,
        `id: 8\ndata: ${second}\n\n`,
      ]),
    ]);
    const frames = await collect(
      sdk.streamRunEvents({ path: { run_id: RUN_ID }, headers: { "Last-Event-ID": "6" } }),
    );
    assertEquals(requests[0]?.headers.get("Last-Event-ID"), "6");
    assertEquals(requests[0]?.headers.get("Accept"), "text/event-stream");
    assertEquals(frames, [
      { id: "7", event: JSON.parse(first) },
      { id: "8", event: JSON.parse(second) },
    ]);
  });

  it("parses an event stream that ends its lines with a bare CR", async () => {
    const event = JSON.stringify(
      canonicalFrame({ type: "RUN_STARTED", threadId: "t", runId: RUN_ID }, 1),
    );
    const { sdk } = sdkWith([streamResponse([`id: 1\rdata: ${event}\r`, `\r`])]);
    const frames = await collect(sdk.streamRunEvents({ path: { run_id: RUN_ID } }));
    assertEquals(frames, [{ id: "1", event: JSON.parse(event) }]);
  });

  it("rejects an unterminated event-stream frame over the frame cap", async () => {
    const chunk = `data: ${"x".repeat(1024 * 1024)}`;
    const chunks = Array.from({ length: 9 }, () => chunk);
    const { sdk } = sdkWith([streamResponse(chunks)]);
    const error = await rejection(() => collect(sdk.streamRunEvents({ path: { run_id: RUN_ID } })));
    assertEquals(error.status, 502);
    assertEquals((error.context as { operationId?: string }).operationId, "streamRunEvents");
  });

  it("rejects a complete event-stream frame over the frame cap", async () => {
    const mib = "x".repeat(1024 * 1024);
    const { sdk } = sdkWith([streamResponse([`data: "${mib.repeat(4)}`, `${mib.repeat(5)}"\n\n`])]);
    const error = await rejection(() => collect(sdk.streamRunEvents({ path: { run_id: RUN_ID } })));
    assertEquals(error.status, 502);
  });

  it("maps a problem response to an error that keeps the domain code and status", async () => {
    const problem: RunsProblem = {
      type: "https://veryfront.com/problems/conflict",
      title: "Conflict",
      status: 409,
      code: "IDEMPOTENCY_KEY_REUSED",
      detail: "The idempotency key was used with a different request.",
      instance: "/runs",
    };
    const { sdk } = sdkWith([problemResponse(problem)]);
    const error = await rejection(() => sdk.createRun(FIXTURE_INPUTS.createRun));
    assertEquals(error.status, 409);
    assertEquals(error.message, problem.detail);
    assertEquals(runsProblemOf(error), problem);
    assertEquals((error.context as { operationId?: string }).operationId, "createRun");
  });

  it("maps a stream error and a non-problem error body to problems", async () => {
    const { sdk } = sdkWith([
      problemResponse({ type: "about:blank", title: "Forbidden", status: 403, code: "FORBIDDEN" }),
      new Response("upstream unavailable", { status: 502, statusText: "Bad Gateway" }),
    ]);
    const streamError = await rejection(() =>
      collect(sdk.streamRunEvents({ path: { run_id: RUN_ID } }))
    );
    assertEquals(runsProblemOf(streamError)?.code, "FORBIDDEN");

    const gatewayError = await rejection(() => sdk.getRun({ path: { run_id: RUN_ID } }));
    assertEquals(runsProblemOf(gatewayError), {
      type: "about:blank",
      title: "Bad Gateway",
      status: 502,
      code: "UNEXPECTED_RESPONSE",
    });
    assertEquals(runsProblemOf(new Error("other")), undefined);
  });

  it("downloads a run artifact as a Blob from its canonical route", async () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    const { sdk, requests } = sdkWith([
      new Response(bytes, { headers: { "Content-Type": "application/octet-stream" } }),
    ]);
    const blob: Blob = await sdk.readRunArtifact({
      path: { run_id: RUN_ID, artifact_id: "report/v1.json" },
    });
    assert(blob instanceof Blob);
    assertEquals(blob.type, "application/octet-stream");
    assertEquals(new Uint8Array(await blob.arrayBuffer()), bytes);
    assertEquals(requests.length, 1);
    assertEquals(requests[0]?.method, "GET");
    assertEquals(
      requests[0]?.url,
      `${BASE_URL}/runs/${RUN_ID}/artifacts/report%2Fv1.json`,
    );
    assertEquals(requests[0]?.headers.get("Accept"), "*/*");
  });

  it("maps a run artifact problem response to an error with its code and status", async () => {
    const problem: RunsProblem = {
      type: "about:blank",
      title: "Not Found",
      status: 404,
      code: "RUN_NOT_FOUND",
    };
    const { sdk } = sdkWith([problemResponse(problem)]);
    const error = await rejection(() =>
      sdk.readRunArtifact({ path: { run_id: RUN_ID, artifact_id: "missing" } })
    );
    assertEquals(error.status, 404);
    assertEquals(runsProblemOf(error), problem);
    assertEquals((error.context as { operationId?: string }).operationId, "readRunArtifact");
  });

  it("rejects a run artifact over maxResponseBytes", async () => {
    const { sdk } = sdkWith([
      new Response(streamResponse(["abcd", "efgh"]).body),
      new Response("abcdefgh", { headers: { "Content-Length": "8" } }),
    ]);
    const input = { path: { run_id: RUN_ID, artifact_id: "big" } };
    const streamed = await rejection(() => sdk.readRunArtifact(input, { maxResponseBytes: 6 }));
    assertEquals(streamed.status, 502);
    const declared = await rejection(() => sdk.readRunArtifact(input, { maxResponseBytes: 6 }));
    assertEquals(declared.status, 502);
  });

  it("times out a run artifact body that stalls after the headers", async () => {
    const { sdk, requests } = retryingSdkWith(
      [new Response(stalledBody(new Uint8Array([1, 2])))],
      0,
      20,
    );
    const error = await settlesWithin(
      rejection(() => sdk.readRunArtifact({ path: { run_id: RUN_ID, artifact_id: "slow" } })),
      2_000,
    );
    assert(error instanceof VeryfrontError);
    assertEquals(requests(), 1);
  });

  it("rejects a pending run artifact read when the caller aborts", async () => {
    const { sdk } = retryingSdkWith([new Response(stalledBody(new Uint8Array([1])))], 0, 60_000);
    const controller = new AbortController();
    const reason = new Error("caller stopped");
    const download = sdk.readRunArtifact(
      { path: { run_id: RUN_ID, artifact_id: "slow" } },
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(reason), 10);
    const error = await settlesWithin(download.then(() => undefined, (e: unknown) => e), 2_000);
    assertEquals(error, reason);
  });

  it("retries a run artifact whose body fails mid-download", async () => {
    const bytes = new Uint8Array([7, 8, 9]);
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([7]));
        controller.error(new TypeError("connection reset"));
      },
    });
    const { sdk, requests } = retryingSdkWith(
      [new Response(broken), new Response(bytes)],
      1,
      60_000,
    );
    const blob = await sdk.readRunArtifact({ path: { run_id: RUN_ID, artifact_id: "a" } });
    assertEquals(new Uint8Array(await blob.arrayBuffer()), bytes);
    assertEquals(requests(), 2);
  });

  it("does not retry a run artifact over maxResponseBytes", async () => {
    const { sdk, requests } = retryingSdkWith(
      [new Response("abcdefgh"), new Response("abcdefgh")],
      1,
      60_000,
    );
    const error = await rejection(() =>
      sdk.readRunArtifact({ path: { run_id: RUN_ID, artifact_id: "big" } }, {
        maxResponseBytes: 6,
      })
    );
    assertEquals(error.status, 502);
    assertEquals(requests(), 1);
  });

  it("rejects an invalid artifact byte limit from a custom transport before reading", async () => {
    for (const maxResponseBytes of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
      let bodyRead = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          bodyRead = true;
          controller.enqueue(new Uint8Array([1, 2, 3]));
          controller.close();
        },
      }, { highWaterMark: 0 });
      const sdk = createRunsSdk({
        transport: {
          // A host transport that forwards the limit without normalizing it.
          request: async (_path, init) =>
            await init!.onResponse!(
              new Response(body),
              { ...init, maxResponseBytes },
              "https://api.example.test/runs/r/artifacts/a",
            ),
        },
      });
      await assertRejects(
        () => sdk.readRunArtifact({ path: { run_id: RUN_ID, artifact_id: "a" } }),
        RangeError,
        "maxResponseBytes",
      );
      assertEquals(bodyRead, false);
    }
  });

  it("rejects a run artifact body that yields non-byte chunks", async () => {
    const body = new ReadableStream<unknown>({
      start(controller) {
        controller.enqueue("abcdefgh");
        controller.close();
      },
    }) as ReadableStream<Uint8Array>;
    const sdk = createRunsSdk({
      transport: {
        request: async (_path, init) =>
          await init!.onResponse!(
            new Response(body),
            { ...init, maxResponseBytes: 4 },
            "https://api.example.test/runs/r/artifacts/a",
          ),
      },
    });
    const error = await rejection(() =>
      sdk.readRunArtifact({ path: { run_id: RUN_ID, artifact_id: "a" } })
    );
    assertEquals(error.status, 502);
  });

  it("counts run artifact bytes even when byteLength is replaced", async () => {
    const sdkFor = (makeChunk: () => Uint8Array) =>
      createRunsSdk({
        transport: {
          request: async (_path, init) =>
            await init!.onResponse!(
              new Response(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(makeChunk());
                    controller.close();
                  },
                }),
              ),
              { ...init, maxResponseBytes: 4 },
              "https://api.example.test/runs/r/artifacts/a",
            ),
        },
      });
    const input = { path: { run_id: RUN_ID, artifact_id: "a" } };

    const ownGetter = sdkFor(() => {
      const chunk = new Uint8Array(8);
      Object.defineProperty(chunk, "byteLength", { get: () => 1 });
      return chunk;
    });
    assertEquals((await rejection(() => ownGetter.readRunArtifact(input))).status, 502);

    const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
    const original = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")!;
    const patched = sdkFor(() => new Uint8Array(8));
    Object.defineProperty(typedArrayPrototype, "byteLength", { ...original, get: () => 1 });
    try {
      assertEquals((await rejection(() => patched.readRunArtifact(input))).status, 502);
    } finally {
      Object.defineProperty(typedArrayPrototype, "byteLength", original);
    }
  });

  it("rejects a run artifact chunk over the byte budget before copying it", async () => {
    // A resizable buffer cannot be copied, so reaching the copy would report a non-byte chunk.
    const buffer: ArrayBuffer = Reflect.construct(ArrayBuffer, [8, { maxByteLength: 16 }]);
    assert(buffer.resizable);
    const sdk = createRunsSdk({
      transport: {
        request: async (_path, init) =>
          await init!.onResponse!(
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new Uint8Array(buffer));
                  controller.close();
                },
              }),
            ),
            { ...init, maxResponseBytes: 4 },
            "https://api.example.test/runs/r/artifacts/a",
          ),
      },
    });
    const error = await rejection(() =>
      sdk.readRunArtifact({ path: { run_id: RUN_ID, artifact_id: "a" } })
    );
    assertEquals(error.status, 502);
    assert(error.message.includes("over 4 bytes"), error.message);
  });

  it("rejects a run artifact call that is missing artifact_id before sending it", async () => {
    const { sdk, requests } = sdkWith([]);
    await assertRejects(
      // @ts-expect-error artifact_id is required.
      () => sdk.readRunArtifact({ path: { run_id: RUN_ID } }),
      TypeError,
      "artifact_id",
    );
    assertEquals(requests.length, 0);
  });

  it("rejects a call that is missing a path parameter before sending it", async () => {
    const { sdk, requests } = sdkWith([]);
    // @ts-expect-error run_id is required by the contract.
    await assertRejects(() => sdk.getRun({ path: {} }), TypeError, "run_id");
    assertEquals(requests.length, 0);
  });
});
