import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import { describe, it } from "#veryfront/testing/bdd";
import { parseCliArgs } from "../../../../cli/shared/args.ts";
import { runProjectRuns, RUNS_COMMANDS } from "../../../../cli/commands/project/runs.ts";
import { createRunsSdk, type RunsOperationId } from "#veryfront/runs/target/client.ts";
import { RUNS_OPERATIONS } from "#veryfront/runs/target/operations.ts";
import {
  createFixtureTransport,
  CURRENT_RUN_STREAM_FRAME,
  fixtureResponse,
  RUNS_OPERATION_FIXTURES,
} from "#veryfront/runs/target/client.test-helpers.ts";

function argv(id: RunsOperationId): string[] {
  const fixture = RUNS_OPERATION_FIXTURES[id];
  const input = fixture.input as {
    path?: Record<string, string>;
    query?: unknown;
    headers?: Record<string, string>;
    body?: unknown;
  };
  const args = ["project", "runs", RUNS_COMMANDS[id]];
  for (const [name, value] of Object.entries(input.path ?? {})) {
    args.push(`--${name.replaceAll("_", "-")}`, String(value));
  }
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    args.push(`--${name.toLowerCase()}`, String(value));
  }
  if (input.query) args.push("--query", JSON.stringify(input.query));
  if (input.body !== undefined) args.push("--body", JSON.stringify(input.body));
  return args;
}

async function execute(args: string[], responses: Response[], token = "user-token") {
  const fixture = createFixtureTransport(responses, () => token);
  const output: unknown[] = [];
  await runProjectRuns(
    parseCliArgs(args),
    createRunsSdk({ transport: fixture.transport }),
    (data) => {
      output.push(data);
      return Promise.resolve();
    },
  );
  return { output, requests: fixture.requests };
}

describe("project runs CLI fixture mapping", () => {
  for (const type of ["agent", "workflow", "task"] as const) {
    it(`keeps a custom ${type} title through CLI create and get`, async () => {
      const title = `Named ${type} CLI run`;
      const resource = {
        ...RUNS_OPERATION_FIXTURES.getRun.response.body,
        target: { type, id: "named-definition" },
        title,
      };
      const body = {
        project_id: "00000000-0000-4000-8000-000000000001",
        target: resource.target,
        title,
      };
      const created = await execute([
        "project",
        "runs",
        "create",
        "--idempotency-key",
        `title-${type}`,
        "--body",
        JSON.stringify(body),
      ], [Response.json(resource, { status: 201 })]);
      assertEquals(JSON.parse(await created.requests[0]!.text()), body);
      assertEquals(created.output, [resource]);
      const read = await execute([
        "project",
        "runs",
        "get",
        "--run-id",
        resource.id,
      ], [Response.json(resource)]);
      assertEquals(new URL(read.requests[0]!.url).pathname, `/runs/${resource.id}`);
      assertEquals(read.output, [resource]);
    });
  }

  it("accepts a detached dispatch only with the heartbeat flag", async () => {
    const { requests } = await execute(
      [...argv("createRunHeartbeat"), "--accept-dispatch"],
      [fixtureResponse("createRunHeartbeat")],
      "execution-token",
    );
    assertEquals(requests[0]!.headers.get("X-Veryfront-Run-Dispatch-Acceptance"), "true");
    const ordinary = await execute(argv("createRunHeartbeat"), [
      fixtureResponse("createRunHeartbeat"),
    ]);
    assertEquals(ordinary.requests[0]!.headers.has("X-Veryfront-Run-Dispatch-Acceptance"), false);
    await assertRejects(
      () => execute([...argv("getRun"), "--accept-dispatch"], [fixtureResponse("getRun")]),
      VeryfrontError,
      "Only heartbeat accepts --accept-dispatch.",
    );
  });

  it("maps all 33 target operations through the SDK with exact wire bodies and headers", async () => {
    assertEquals(Object.keys(RUNS_COMMANDS).sort(), Object.keys(RUNS_OPERATIONS).sort());
    assertEquals(new Set(Object.values(RUNS_COMMANDS)).size, 33);
    for (const id of Object.keys(RUNS_COMMANDS) as RunsOperationId[]) {
      const { output, requests } = await execute(argv(id), [fixtureResponse(id)]);
      const fixture = RUNS_OPERATION_FIXTURES[id];
      assertEquals(requests.length, 1, id);
      const [request] = requests;
      assert(request);
      assertEquals(request.url, `https://api.example.test${fixture.url}`, id);
      assertEquals(request.method, RUNS_OPERATIONS[id].method, id);
      assertEquals(request.headers.get("Authorization"), "Bearer user-token", id);
      const input = fixture.input as { headers?: Record<string, string>; body?: unknown };
      for (const [header, value] of Object.entries(input.headers ?? {})) {
        assertEquals(request.headers.get(header), String(value), id);
      }
      assertEquals(
        await request.text(),
        input.body === undefined ? "" : JSON.stringify(input.body),
        id,
      );
      if (id === "streamRunEvents") {
        assert(output.length > 0);
      } else {
        assertEquals(output, [fixture.response.body ?? null], id);
      }
    }
  });

  it("forwards query types and follows pagination only with --all", async () => {
    const page = RUNS_OPERATION_FIXTURES.listRuns.response.body;
    const args = ["project", "runs", "list", "--query", '{"limit":2,"root_only":false}', "--all"];
    const { output, requests } = await execute(args, [
      Response.json({ ...page, page_info: { next: "next/page" } }),
      fixtureResponse("listRuns"),
    ]);
    assertEquals(output, [[...page.data, ...page.data]]);
    assert(requests[0]);
    assert(requests[1]);
    assertEquals(new URL(requests[0].url).searchParams.get("root_only"), "false");
    assertEquals(new URL(requests[1].url).searchParams.get("cursor"), "next/page");
    const single = await execute(args.slice(0, -1), [fixtureResponse("listRuns")]);
    assertEquals(single.output, [page]);
  });

  it("uses scoped execution credentials for runtime mutations", async () => {
    for (
      const id of [
        "finalizeRun",
        "createRunHeartbeat",
        "createRunEventToken",
        "appendRunEvents",
      ] as const
    ) {
      const { requests } = await execute(argv(id), [fixtureResponse(id)], "execution-token");
      assert(requests[0]);
      assertEquals(requests[0].headers.get("Authorization"), "Bearer execution-token");
    }
  });

  it("streams SDK frames and resumes after the supplied event ID", async () => {
    const { output, requests } = await execute([
      ...argv("streamRunEvents"),
      "--last-event-id",
      "cursor-7",
    ], [fixtureResponse("streamRunEvents")]);
    assert(requests[0]);
    assertEquals(requests[0].headers.get("Last-Event-ID"), "cursor-7");
    assert(output.length > 0);
    assertEquals((output[0] as { id: string }).id, "42");
  });

  it("follows an accepted remote run using the SDK stream", async () => {
    const created = RUNS_OPERATION_FIXTURES.createRun.response.body;
    assert("id" in created);
    const { requests, output } = await execute([
      ...argv("createRun"),
      "--follow",
    ], [fixtureResponse("createRun"), fixtureResponse("streamRunEvents")]);
    assertEquals(requests.length, 2);
    assert(requests[1]);
    assertEquals(
      requests[1].url,
      `https://api.example.test/runs/${created.id}/stream`,
    );
    assert(output.length > 1);
  });

  it("follows a creation receipt when the server grants stream access", async () => {
    const receipt = { run_id: "11111111-1111-4111-8111-111111111111", status: "pending" };
    const { requests, output } = await execute(
      [...argv("createRun"), "--follow"],
      [Response.json(receipt, { status: 202 }), fixtureResponse("streamRunEvents")],
    );
    assertEquals(output, [receipt, { id: "42", event: CURRENT_RUN_STREAM_FRAME }]);
    assertEquals(requests.length, 2);
    assert(requests[1]);
    assertEquals(new URL(requests[1].url).pathname, `/runs/${receipt.run_id}/stream`);
    assertEquals(requests[1].headers.get("Authorization"), "Bearer user-token");
  });

  it("follows a creation receipt through ordinary stream authorization", async () => {
    const receipt = { run_id: "11111111-1111-4111-8111-111111111111", status: "pending" };
    const { transport, requests } = createFixtureTransport([
      Response.json(receipt, { status: 202 }),
      Response.json(
        { type: "about:blank", title: "Forbidden", status: 403, code: "RUN_FORBIDDEN" },
        {
          status: 403,
          headers: { "Content-Type": "application/problem+json" },
        },
      ),
    ]);
    const output: unknown[] = [];
    const error = await assertRejects(() =>
      runProjectRuns(
        parseCliArgs([...argv("createRun"), "--follow"]),
        createRunsSdk({ transport }),
        (value) => {
          output.push(value);
          return Promise.resolve();
        },
      )
    );
    assert(error instanceof VeryfrontError);
    assertEquals(error.status, 403);
    assertEquals(output, [receipt]);
    assertEquals(requests.length, 2);
    assert(requests[1]);
    assertEquals(new URL(requests[1].url).pathname, `/runs/${receipt.run_id}/stream`);
    assertEquals(requests[1].headers.get("Authorization"), "Bearer user-token");
  });

  it("forwards schedule creation unchanged instead of creating a CLI execution policy", async () => {
    const body = {
      project_id: "00000000-0000-4000-8000-000000000001",
      source: { type: "schedule", id: "22222222-2222-4222-8222-222222222222" },
    };
    const { requests } = await execute([
      "project",
      "runs",
      "create",
      "--idempotency-key",
      "schedule-request",
      "--body",
      JSON.stringify(body),
    ], [fixtureResponse("createRun")]);
    assert(requests[0]);
    assertEquals(JSON.parse(await requests[0].text()), body);
  });

  it("rejects a missing follow run ID before sending a stream request", async () => {
    const fixture = createFixtureTransport([Response.json({ status: "pending" })]);
    const error = await assertRejects(
      () =>
        runProjectRuns(
          parseCliArgs([...argv("createRun"), "--follow"]),
          createRunsSdk({ transport: fixture.transport }),
          () => Promise.resolve(),
        ),
      Error,
      "does not include a run ID",
    );
    assert(error instanceof VeryfrontError);
    assertEquals(error.status, 502);
    assertEquals(fixture.requests.length, 1);
  });

  it("accepts the router's global no-animation flag", async () => {
    const result = await execute([...argv("getRun"), "--no-animation"], [
      fixtureResponse("getRun"),
    ]);
    assertEquals(result.requests.length, 1);
  });

  it("takes the project from --project, -p or --project-slug as the help lists", async () => {
    for (const flag of ["--project", "-p", "--project-slug"]) {
      const { requests } = await execute(
        ["project", "runs", "project-list", flag, "my-project"],
        [fixtureResponse("listProjectRuns")],
      );
      assertEquals(requests[0]!.url, "https://api.example.test/projects/my-project/runs", flag);
    }
    const { requests } = await execute(
      [
        "project",
        "runs",
        "project-list",
        "--project",
        "my-project",
        "--project-reference",
        "my-project",
      ],
      [fixtureResponse("listProjectRuns")],
    );
    assertEquals(requests[0]!.url, "https://api.example.test/projects/my-project/runs");
  });

  it("rejects a project flag that disagrees or that the command cannot use", async () => {
    const cases: Array<[string[], string]> = [
      [
        ["project", "runs", "project-list", "--project", "a", "--project-reference", "b"],
        "--project and --project-reference name different projects.",
      ],
      [
        ["project", "runs", "list", "--project", "my-project"],
        "veryfront project runs project-list --project <slug>",
      ],
      [
        ["project", "runs", "list", "-p", "my-project"],
        "veryfront project runs project-list --project <slug>",
      ],
      [["project", "runs", "get", "--run-id", "r1", "-x"], "Unknown option -x."],
    ];
    for (const [args, message] of cases) {
      const fixture = createFixtureTransport([]);
      await assertRejects(
        () =>
          runProjectRuns(
            parseCliArgs(args),
            createRunsSdk({ transport: fixture.transport }),
            () => Promise.resolve(),
          ),
        VeryfrontError,
        message,
      );
      assertEquals(fixture.requests.length, 0);
    }
  });

  it("rejects usage mistakes before any SDK request", async () => {
    for (
      const args of [
        ["project", "runs", "get"],
        ["project", "runs", "create", "--body", "{}"],
        ["project", "runs", "list", "--query", "[]"],
        ["project", "runs", "list", "--query", '{"limit":{}}'],
        ["project", "runs", "list", "--unknown"],
        ["project", "runs", "event-token", "--run-id", "r1", "--body", "{}"],
        ["project", "runs", "get", "--run-id", "r1", "--all"],
        ["project", "runs", "list", "--follow"],
        ["project", "runs", "stream", "--run-id", "r1", "--output", "frames.json"],
      ]
    ) {
      const fixture = createFixtureTransport([]);
      await assertRejects(() =>
        runProjectRuns(
          parseCliArgs(args),
          createRunsSdk({ transport: fixture.transport }),
          () => Promise.resolve(),
        )
      );
      assertEquals(fixture.requests.length, 0);
    }
  });
});
