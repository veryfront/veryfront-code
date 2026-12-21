import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertInstanceOf, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import { PersonActionError } from "#veryfront/tool/as-person.ts";
import type { ToolExecutionContext, ToolExecutionDataEvent } from "#veryfront/tool/types.ts";
import {
  createProjectPersonActionReceiver,
  handleProjectPersonAction,
  type HostedPersonAction,
  PROJECT_PERSON_ACTION_REQUEST,
  PROJECT_PERSON_ACTION_RESULT,
} from "./project-person-action.ts";

const binding = {
  allocationId: "person-allocation",
  invocationId: "person-invocation",
  generation: 1,
};
const operationContext = (signal = new AbortController().signal) => ({
  binding,
  signal,
  deadline: Date.now() + 30_000,
});

/** The request's rejection, which must be a `PersonActionError`. */
async function failure(run: () => Promise<unknown>): Promise<PersonActionError> {
  const error = await assertRejects(run);
  assertInstanceOf(error, PersonActionError);
  return error;
}

function unary(
  operation: ReturnType<typeof createProjectPersonActionReceiver>["requestOperation"],
) {
  if (operation.mode !== "unary") throw new Error("Expected a unary operation");
  return operation;
}

/** The project receiver, wired to the host handler the way the tool stream wires them. */
function fixture(input: {
  act?: HostedPersonAction;
  declared?: string[];
  hostDeclared?: string[] | null;
} = {}) {
  const lifetime = new AbortController();
  const receiver = createProjectPersonActionReceiver({
    binding,
    signal: lifetime.signal,
    assertActive() {},
  });
  const acted: Parameters<HostedPersonAction>[0][] = [];
  const published: ToolExecutionDataEvent[] = [];
  const act: HostedPersonAction = input.act ?? ((request) => {
    acted.push(request);
    return Promise.resolve({ ok: true, status: 200, body: { data: [{ id: "p-1" }] } });
  });
  const declared = input.declared ?? ["projects.search"];
  const hostDeclared = input.hostDeclared === null
    ? undefined
    : new Set(input.hostDeclared ?? declared);
  const sentChanges = new Set<string>();
  const context: ToolExecutionContext = {
    toolCallId: "call-1",
    publishDataEvent: async (event) => {
      published.push(event);
      const handled = await handleProjectPersonAction(event, {
        toolName: "find-projects",
        toolCallId: "call-1",
        declared: hostDeclared,
        act,
        sentChanges,
        signal: lifetime.signal,
        channel: {
          request: async (operation, value, options) => {
            const target = operation === PROJECT_PERSON_ACTION_REQUEST
              ? receiver.requestOperation
              : receiver.resultOperation;
            assertEquals(
              [PROJECT_PERSON_ACTION_REQUEST, PROJECT_PERSON_ACTION_RESULT].includes(operation),
              true,
            );
            return await unary(target).handle(value, operationContext(options?.signal));
          },
        },
      });
      assertEquals(handled, true);
    },
  };
  const call = receiver.forCall("find-projects", context, declared as never);
  return { receiver, lifetime, call, acted, published, context };
}

describe("project person actions", () => {
  it("sends a declared request to the host and returns the route's status and body", async () => {
    const f = fixture();
    const response = await f.call!.client.request({
      capability: "projects.search",
      method: "GET",
      path: "/projects",
      query: "q=docs",
    });
    assertEquals(response, { status: 200, body: { data: [{ id: "p-1" }] } });
    assertEquals(f.acted, [{
      toolName: "find-projects",
      toolCallId: "call-1",
      action: { capability: "projects.search", method: "GET", path: "/projects", query: "q=docs" },
    }]);
    assertEquals(f.call!.client.capabilities, ["projects.search"]);
    // The stream notice carries identifiers only, never the request itself.
    assertEquals(Object.keys(f.published[0]!).sort(), [
      "personActionRequestId",
      "toolCallId",
      "toolName",
      "type",
    ]);
    f.call!.close();
  });

  it("gives no client to a tool that declared nothing", () => {
    const receiver = createProjectPersonActionReceiver({
      binding,
      signal: new AbortController().signal,
      assertActive() {},
    });
    assertEquals(receiver.forCall("plain", { toolCallId: "call-1" }, undefined), undefined);
    assertEquals(receiver.forCall("plain", { toolCallId: "call-1" }, []), undefined);
  });

  it("refuses an undeclared capability in the project before anything is sent", async () => {
    const f = fixture();
    const error = await failure(
      () => f.call!.client.request({ capability: "schedules.pause", method: "POST", path: "/x" }),
    );
    assertEquals(error.code, "PERSON_ACTION_NOT_DECLARED");
    assertEquals(f.published, []);
    assertEquals(f.acted, []);
  });

  it("refuses a capability the host did not record for the tool, without calling the API", async () => {
    const f = fixture({ declared: ["projects.search"], hostDeclared: [] });
    const error = await failure(
      () => f.call!.client.request({ capability: "projects.search", method: "GET", path: "/p" }),
    );
    assertEquals(error.code, "PERSON_ACTION_NOT_DECLARED");
    assertEquals(f.acted, []);
  });

  for (
    const [name, request] of [
      ["a body on GET", { method: "GET", path: "/projects", body: { a: 1 } }],
      ["a path with a query", { method: "GET", path: "/projects?q=1" }],
      ["a relative path", { method: "GET", path: "projects" }],
      ["a dot-dot segment", { method: "GET", path: "/projects/../accounts" }],
      ["a dot segment", { method: "GET", path: "/projects/./p-1" }],
      ["an empty segment", { method: "GET", path: "/projects//p-1" }],
      ["a query with its leading ?", { method: "GET", path: "/projects", query: "?q=1" }],
      ["an unknown method", { method: "TRACE", path: "/projects" }],
      ["a non-JSON body", { method: "POST", path: "/projects", body: () => 1 }],
    ] as const
  ) {
    it(`refuses ${name} in the project`, async () => {
      const f = fixture();
      const error = await failure(
        () => f.call!.client.request({ capability: "projects.search", ...request } as never),
      );
      assertEquals(error.code, "PERSON_ACTION_INVALID");
      assertEquals(f.published, []);
    });
  }

  it("sends each change once per tool call, while reads may repeat", async () => {
    const f = fixture({ declared: ["projects.search", "projects.create"] });
    const read = { capability: "projects.search", method: "GET", path: "/projects" } as const;
    const create = {
      capability: "projects.create",
      method: "POST",
      path: "/projects",
      body: { name: "Docs" },
    } as const;
    await f.call!.client.request(read);
    await f.call!.client.request(read);
    await f.call!.client.request(create);
    const error = await failure(() =>
      f.call!.client.request({ ...create, body: { name: "Other" } })
    );
    assertEquals(error.code, "PERSON_ACTION_INVALID");
    assertEquals(f.acted.map(({ action }) => action.method), ["GET", "GET", "POST"]);
  });

  it("reports a busy API as unavailable with its status", async () => {
    const f = fixture({
      act: () => Promise.resolve({ ok: false, code: "unavailable", status: 503 }),
    });
    const error = await failure(() =>
      f.call!.client.request({ capability: "projects.search", method: "GET", path: "/p" })
    );
    assertEquals([error.code, error.status], ["PERSON_ACTION_UNAVAILABLE", 503]);
  });

  it("reports a refusal with its API status", async () => {
    const f = fixture({
      act: () =>
        Promise.resolve({
          ok: false,
          code: "refused",
          status: 403,
          reason: "Veryfront refused to act for the person (403): no consent",
        }),
    });
    const error = await failure(
      () => f.call!.client.request({ capability: "projects.search", method: "GET", path: "/p" }),
    );
    assertEquals([error.code, error.status, error.message], [
      "PERSON_ACTION_REFUSED",
      403,
      "Veryfront refused to act for the person (403): no consent",
    ]);
  });

  it("fails the tool call when a notice arrives on a call the host opened nothing for", async () => {
    const event = {
      type: "veryfront.person-action.request.v1",
      personActionRequestId: crypto.randomUUID(),
      toolName: "find-projects",
      toolCallId: "call-1",
    } as unknown as ToolExecutionDataEvent;
    let reads = 0;
    const input = {
      toolName: "find-projects",
      toolCallId: "call-1",
      declared: new Set(["projects.search"]),
      sentChanges: new Set<string>(),
      signal: new AbortController().signal,
      channel: {
        request: () => {
          reads++;
          return Promise.resolve(null as JsonValue);
        },
      },
    };
    await assertRejects(() => handleProjectPersonAction(event, { ...input, act: undefined }));
    await assertRejects(() =>
      handleProjectPersonAction({ ...event, toolCallId: "call-2" }, {
        ...input,
        act: () => Promise.resolve({ ok: true, status: 200, body: null }),
      })
    );
    assertEquals(reads, 0);
    assertEquals(
      await handleProjectPersonAction({ type: "other" }, { ...input, act: undefined }),
      false,
    );
  });

  it("refuses a stale or forged answer, and ends pending requests when the call closes", async () => {
    const lifetime = new AbortController();
    const receiver = createProjectPersonActionReceiver({
      binding,
      signal: lifetime.signal,
      assertActive() {},
    });
    const emitted = Promise.withResolvers<ToolExecutionDataEvent>();
    const call = receiver.forCall("find-projects", {
      toolCallId: "call-1",
      publishDataEvent: (event) => {
        emitted.resolve(event);
      },
    }, ["projects.search"])!;
    const waiting = call.client.request({
      capability: "projects.search",
      method: "GET",
      path: "/projects",
    });
    const event = (await emitted.promise) as unknown as { personActionRequestId: string };
    const result = (id: string, otherBinding = binding) =>
      unary(receiver.resultOperation).handle(
        { personActionRequestId: id, outcome: { ok: true, status: 200, body: null } },
        { ...operationContext(), binding: otherBinding },
      );
    // Another invocation, or a request id nobody asked, cannot answer.
    await assertRejects(async () =>
      await result(event.personActionRequestId, { ...binding, generation: 2 })
    );
    await assertRejects(async () => await result(crypto.randomUUID()));
    call.close();
    const error = await failure(() => waiting);
    assertEquals(error.code, "PERSON_ACTION_UNAVAILABLE");
    await assertRejects(async () => await result(event.personActionRequestId));
    const ended = await failure(
      () => call.client.request({ capability: "projects.search", method: "GET", path: "/p" }),
    );
    assertEquals(ended.code, "PERSON_ACTION_UNAVAILABLE");
  });
});
