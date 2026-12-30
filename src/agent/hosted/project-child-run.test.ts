import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { type ProjectChildSelection, runProjectChild } from "./project-child-run.ts";

const child = {
  id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  run_id: "project-child",
  project_id: "project",
  parent_run_id: "parent",
  target: { type: "agent", id: "assistant" },
  conversation_id: "22222222-2222-4222-a222-222222222222",
  output_message_id: "44444444-4444-4444-8444-444444444444",
  status: "completed",
  output: "Done",
};

function request(selection: ProjectChildSelection, admit: (request: Request) => Promise<Response>) {
  return runProjectChild({
    projectId: "project",
    parentId: "parent",
    agentId: "assistant",
    toolCallId: "caller",
    apiUrl: "https://api.example.com",
    authToken: "fixture",
    prompt: "Test",
    idempotencyKey: "key",
    selection,
    fetch: (input, init) => {
      const req = new Request(input, init);
      if (req.method === "GET" && new URL(req.url).pathname === "/projects/project/tools") {
        return Promise.resolve(Response.json({ data: [{ id: "calculator" }] }));
      }
      return admit(req);
    },
  });
}

const selection: ProjectChildSelection = {
  overrides: {},
  resolveTools: () => Promise.resolve({ names: ["calculator"], excluded: [] }),
};

it("keeps local, absent and excluded tool selections on the inherited path", async () => {
  for (
    const tools of [undefined, { names: ["missing"], excluded: [] }, { names: [], excluded: [] }, {
      excluded: ["calculator"],
    }]
  ) {
    assertEquals(
      await request({ ...selection, resolveTools: () => Promise.resolve(tools) }, () => {
        throw new Error("Unexpected project child admission");
      }),
      undefined,
    );
  }
});

it("narrows explicit overrides and propagates an already failed child without executing again", async () => {
  const error = { code: "TOOL_FAILED", message: "Calculator failed" };
  const result = await request({
    ...selection,
    overrides: { tools: ["calculator", "denied"], thinking: 0, max_steps: 20, model: "model" },
  }, async (req) => {
    assertEquals(req.headers.get("Idempotency-Key"), "key");
    const body = await req.json();
    assertEquals(body.execution.runtime, { type: "main_branch" });
    assertEquals(body.config.forwarded_props, {
      model: "model",
      runtimeOverrides: { allowedTools: ["calculator"], thinking: false, maxSteps: 20 },
    });
    return Response.json({ ...child, status: "failed", error, output: null });
  });
  assertEquals(result?.status, "failed");
  assertEquals(result?.error, error);
  assertEquals(result?.runId, child.run_id);
});

it("refuses an unbound or incomplete project result", async () => {
  for (
    const invalid of [{ parent_run_id: "other" }, { project_id: "other" }, {
      target: { type: "agent", id: "other" },
    }, { output: undefined }]
  ) {
    await assertRejects(() =>
      request(selection, () => Promise.resolve(Response.json({ ...child, ...invalid })))
    );
  }
});

it("does not silently drop a temperature override the project runtime cannot represent", async () => {
  await assertRejects(
    () =>
      request(
        { ...selection, overrides: { temperature: 0 } },
        () => Promise.resolve(Response.json(child)),
      ),
    Error,
    "temperature",
  );
});

it("rejects a different conversation on the final read after streaming", async () => {
  await assertRejects(
    () =>
      request(selection, (req) => {
        if (req.method === "POST") {
          return Promise.resolve(Response.json({ ...child, status: "pending", output: null }));
        }
        if (req.url.endsWith("/stream")) return Promise.resolve(new Response(""));
        return Promise.resolve(
          Response.json({ ...child, conversation_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
        );
      }),
    Error,
    "binding mismatch",
  );
});
