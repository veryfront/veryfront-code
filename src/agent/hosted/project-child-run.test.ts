import "#veryfront/schemas/_test-setup.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import {
  ProjectChildObservationError,
  type ProjectChildSelection,
  runProjectChild,
} from "./project-child-run.ts";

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

function request(
  selection: ProjectChildSelection,
  admit: (request: Request) => Promise<Response>,
  routes?: { tools?: () => Response; children?: (url: URL) => Response },
) {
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
      if (new URL(req.url).pathname === "/runs/parent/child-runs") {
        return Promise.resolve(
          routes?.children?.(new URL(req.url)) ??
            Response.json({ data: [], page_info: { next: null } }),
        );
      }
      if (req.method === "GET" && new URL(req.url).pathname === "/projects/project/tools") {
        return Promise.resolve(
          routes?.tools?.() ?? Response.json({ data: [{ id: "calculator" }] }),
        );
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

it("rejects invalid forwarded budgets before admission so tool restrictions cannot be lost", async () => {
  for (const budget of [{ thinking: 0.5 }, { max_steps: 40.5 }]) {
    await assertRejects(
      () =>
        request(
          { ...selection, overrides: { tools: ["calculator"], ...budget } },
          () => Promise.resolve(Response.json(child)),
        ),
      Error,
      "Invalid project agent runtime overrides",
    );
  }
});

it("observes the same run through early EOF, stream failure and a nonterminal read", async () => {
  for (const streamStatus of [200, 503]) {
    const paths: string[] = [];
    const result = await request(selection, (req) => {
      paths.push(new URL(req.url).pathname);
      if (req.url.endsWith("/stream")) {
        return Promise.resolve(new Response("", { status: streamStatus }));
      }
      const observedStatus = paths.length === 3 ? "waiting" : "completed";
      return Promise.resolve(Response.json({
        ...child,
        status: paths.length === 1 ? "pending" : observedStatus,
      }));
    });
    assertEquals(paths, [
      "/runs",
      "/runs/" + child.id + "/stream",
      "/runs/" + child.id,
      "/runs/" + child.id,
    ]);
    assertEquals(result?.output, "Done");
  }
});

it("cancels the admitted run independently on abort and preserves its identity", async () => {
  const parent = new AbortController();
  const statuses: string[] = [];
  const result = await request({
    ...selection,
    signal: parent.signal,
    publishParentRunEvents(events) {
      for (const event of events) {
        if (event.type === "CUSTOM" && event.name === "veryfront.invoke_agent.lifecycle") {
          statuses.push((event.value as { status: string }).status);
        }
      }
    },
  }, (req) => {
    if (req.url.endsWith("/cancel")) {
      assertEquals(req.method, "POST");
      assertEquals(req.signal.aborted, false);
      assertEquals(req.headers.get("Idempotency-Key"), "cancel:key");
      return Promise.resolve(Response.json({ ...child, status: "cancelled", output: null }));
    }
    if (req.url.endsWith("/stream")) {
      parent.abort();
      return Promise.reject(parent.signal.reason);
    }
    return Promise.resolve(Response.json({ ...child, status: "running" }));
  });
  assertEquals(result?.canonicalRunId, child.id);
  assertEquals(result?.status, "cancelled");
  assertEquals(statuses, ["pending", "cancelled"]);
});

it("does not consult the project catalog for reserved or provider-only selectors", async () => {
  let lookups = 0;
  const routes = {
    tools: () => {
      lookups++;
      return new Response(null, { status: 503 });
    },
  };
  const unexpected = () => {
    throw new Error("Unexpected admission");
  };
  for (const names of [["web_search"], ["veryfront__read_file"]]) {
    const result = await request(
      {
        ...selection,
        resolveTools: () => Promise.resolve({ names, excluded: ["web_search"] }),
      },
      unexpected,
      routes,
    );
    assertEquals(result, undefined);
  }
  assertEquals(lookups, 0);
  await assertRejects(
    () => request(selection, unexpected, routes),
    Error,
    "Cannot read project tools",
  );
  assertEquals(lookups, 1);
});

it("recovers an inherited admission across pages before resolving mutable tools", async () => {
  const unexpected = () => {
    throw new Error("Unexpected new dispatch");
  };
  const cursors: (string | null)[] = [];
  const result = await request({ ...selection, resolveTools: unexpected }, unexpected, {
    children(url) {
      const cursor = url.searchParams.get("cursor");
      cursors.push(cursor);
      return Response.json({
        data: [{ trigger: { type: "agent", tool_call_id: cursor ? "caller" : "another" } }],
        page_info: { next: cursor ? null : "more" },
      });
    },
  });
  assertEquals(cursors, [null, "more"]);
  assertEquals(result, undefined);
});

it("refuses ambiguous replay evidence without starting a second run", async () => {
  const unexpected = () => {
    throw new Error("Unexpected new dispatch");
  };
  for (
    const [children, message] of [
      [() => new Response(null, { status: 503 }), "Cannot recover"],
      [() => Response.json({}), "Invalid child run page"],
      [() => Response.json({ data: [], page_info: { next: "same" } }), "Invalid child run cursor"],
      [() =>
        Response.json({
          data: [{
            trigger: { type: "agent", tool_call_id: "caller" },
            metadata: { invoke_agent_request: "different" },
          }],
          page_info: { next: null },
        }), "invocation mismatch"],
    ] as const
  ) {
    await assertRejects(() => request(selection, unexpected, { children }), Error, message);
  }
});

it("keeps the committed result when completion wins a cancellation race at the deadline", async () => {
  let cancels = 0;
  const result = await request({
    ...selection,
    observationDeadline: AbortSignal.abort(new DOMException("Deadline reached", "TimeoutError")),
  }, (req) => {
    if (req.url.endsWith("/cancel")) {
      cancels++;
      return Promise.resolve(new Response(null, { status: 409 }));
    }
    return Promise.resolve(
      Response.json(req.method === "GET" ? child : { ...child, status: "waiting" }),
    );
  });
  assertEquals(cancels, 1);
  assertEquals(result?.output, "Done");
  assertEquals(result?.status, "completed");
});

it("retains the admitted IDs when cancellation cannot be confirmed", async () => {
  const active = { ...child, status: "running", output: null };
  const parent = new AbortController();
  const error = await assertRejects(
    () =>
      request({ ...selection, signal: parent.signal }, (req) => {
        if (req.url.endsWith("/stream")) {
          parent.abort();
          return Promise.reject(parent.signal.reason);
        }
        return Promise.resolve(Response.json(active));
      }),
    ProjectChildObservationError,
    "Cancellation unconfirmed",
  );
  assert(error instanceof ProjectChildObservationError);
  assertEquals(error.identifiers, {
    childRunId: child.run_id,
    childCanonicalRunId: child.id,
    childConversationId: child.conversation_id,
    childMessageId: child.output_message_id,
  });
});

for (const extension of [".ts", ".tsx"]) {
  it(`handles an implicit camelCase tool ID from a ${extension} file and ignores an unrelated catalog entry`, async () => {
    const result = await request(
      {
        ...selection,
        resolveTools: () => Promise.resolve({ names: ["myCalculator"], excluded: [] }),
      },
      () => Promise.resolve(Response.json(child)),
      {
        tools: () =>
          Response.json({
            data: [{ id: "other" }, {
              id: "my-calculator",
              source_path: "tools/my-calculator" + extension,
            }],
          }),
      },
    );
    assertEquals(result?.status, "completed");
  });
}

it("collects the admission receipt before cancelling when the parent aborts during POST", async () => {
  const parent = new AbortController();
  const result = await request({ ...selection, signal: parent.signal }, (req) => {
    if (req.url.endsWith("/cancel")) {
      return Promise.resolve(Response.json({ ...child, status: "cancelled", output: null }));
    }
    parent.abort();
    req.signal.throwIfAborted();
    return Promise.resolve(Response.json({ ...child, status: "pending", output: null }));
  });
  assertEquals(result?.status, "cancelled");
  assertEquals(result?.canonicalRunId, child.id);
});

it("forwards only enabled caller stream masking to project children", async () => {
  for (const enabled of [true, false, undefined]) {
    await request({ ...selection, filterStreamedPII: enabled }, async (req) => {
      const body = await req.json();
      assertEquals(
        body.config.forwarded_props.runtimeOverrides,
        enabled === true ? { filterStreamedPII: true } : {},
      );
      return Response.json(child);
    });
  }
});

it("older project runtime schemas ignore inherited masking without refusing the run", () => {
  const legacy = defineSchema((v) =>
    v.object({
      allowedTools: v.array(v.string()).optional(),
      thinking: v.union([v.literal(false), v.number().int().positive()]).optional(),
      maxSteps: v.number().int().positive().optional(),
      maxOutputTokens: v.number().int().positive().optional(),
    }).strip()
  );
  assertEquals(legacy().parse({ allowedTools: ["calculator"], filterStreamedPII: true }), {
    allowedTools: ["calculator"],
  });
});

it("binds inherited masking to child admission while retaining legacy unmasked digests", async () => {
  const digests: string[] = [];
  for (const enabled of [undefined, false, true]) {
    await request({ ...selection, filterStreamedPII: enabled }, async (req) => {
      digests.push((await req.json()).metadata.invoke_agent_request);
      return Response.json(child);
    });
  }
  assertEquals(digests[0], digests[1]);
  assert(digests[0] !== digests[2]);
  await assertRejects(
    () =>
      request({ ...selection, filterStreamedPII: true }, () => {
        throw new Error("Unexpected new admission");
      }, {
        children: () =>
          Response.json({
            data: [{
              ...child,
              trigger: { type: "agent", tool_call_id: "caller" },
              metadata: { invoke_agent_request: digests[0] },
            }],
            page_info: { next: null },
          }),
      }),
    Error,
    "invocation mismatch",
  );
});
