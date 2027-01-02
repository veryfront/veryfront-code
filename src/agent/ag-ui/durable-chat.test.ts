import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertMatch, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createCloudChatBackend } from "#veryfront/chat/backend/cloud.ts";
import { FakeCloudChatApi } from "#veryfront/chat/backend/cloud-api.test-helpers.ts";
import type { Agent, Message } from "../types.ts";
import {
  type ConnectedLocalRun,
  getConnectedLocalRuntime,
  installConnectedLocalRuntime,
} from "./connected-local-runtime.ts";
import { createAgUiHandler } from "./handler.ts";

const URL_BASE = "http://localhost:3000/api/ag-ui";
const PROJECT_ID = "44444444-4444-4444-8444-444444444444";
const ADA = { identity: { issuer: "https://id.example.test", subject: "ada" } };
const BOB = { identity: { issuer: "https://id.example.test", subject: "bob" } };
const VISITOR = { identity: null };

type Handler = ReturnType<typeof createAgUiHandler>;

/** A linked dev server on the fake API. `release` lets the agent finish its reply. */
async function withServer(
  test: (server: {
    api: FakeCloudChatApi;
    handler: Handler;
    agent: Agent;
    seen: Message[][];
    finished: string[];
    hold(): () => void;
  }) => Promise<void>,
) {
  const api = new FakeCloudChatApi();
  const seen: Message[][] = [];
  const finished: string[] = [];
  let gate = Promise.resolve();
  const agent = {
    id: "assistant",
    config: { id: "assistant", system: "Help.", model: "anthropic/claude-sonnet-4-6" },
    clearMemory: () => Promise.resolve(),
    stream: (input: { messages?: Message[] }) => {
      seen.push(input.messages ?? []);
      const events = [
        { type: "message-start", messageId: "reply" },
        { type: "text-start", id: "text" },
        { type: "text-delta", id: "text", delta: "first " },
        { type: "text-delta", id: "text", delta: "second" },
        { type: "text-end", id: "text" },
      ];
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const event = events.shift();
          if (!event) return controller.close();
          if (event.delta === "second") await gate;
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
        },
      }, { highWaterMark: 0 });
      return Promise.resolve({ toDataStreamResponse: () => new Response(body) });
    },
  } as unknown as Agent;

  const uninstall = installConnectedLocalRuntime({
    apiBaseUrl: "http://localhost:4400",
    apiToken: "developer-credential",
    projectId: PROJECT_ID,
    projectSlug: "sample",
    studioUrl: "http://localhost:3440",
  });
  const runtime = getConnectedLocalRuntime()!;
  const running = new Map<string, ConnectedLocalRun>();
  const backendOf = (owner: string) =>
    createCloudChatBackend({
      transport: api.transport("developer-credential"),
      projectId: PROJECT_ID,
      agentId: "assistant",
      owner,
    });
  let owner = "";
  runtime.createChatBackend = (next) => {
    owner = next;
    return backendOf(owner);
  };
  runtime.stopRun = async (runId) => await running.get(runId)?.finish("cancelled");
  runtime.admit = async ({ stored, signal }) => {
    assert(stored, "the route must name the stored message");
    assertEquals(signal.aborted, false);
    const { conversationId, messageId } = stored;
    const started = await backendOf(owner).startRun(conversationId, {
      idempotencyKey: crypto.randomUUID(),
      messageId,
    });
    assert(started.outcome === "started");
    const runId = started.run.id;
    const run: ConnectedLocalRun = {
      runId,
      conversationId,
      signal: new AbortController().signal,
      prepareAgent: (value) => Promise.resolve(value),
      execute: (operation) => Promise.resolve(operation()),
      wrapStream: (body) =>
        body.pipeThrough(
          new TransformStream({
            async flush() {
              api.reply(conversationId, [{ type: "text", text: "first second" }]);
              await run.finish("completed");
            },
          }),
        ),
      finish: (status) => {
        if (running.delete(runId)) {
          finished.push(status);
          api.finish(runId, status);
        }
        return Promise.resolve();
      },
    };
    running.set(runId, run);
    signal.addEventListener("abort", () => void run.finish("cancelled"));
    return run;
  };
  const hold = () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    gate = promise;
    return resolve;
  };
  try {
    await test({
      api,
      agent,
      handler: createAgUiHandler({ agent }, { durable: true }),
      seen,
      finished,
      hold,
    });
  } finally {
    await uninstall();
  }
}

function send(
  text: string,
  { id = crypto.randomUUID() as string, cookie = "", ...fields }: Record<string, unknown> = {},
): Request {
  return new Request(URL_BASE, {
    method: "POST",
    headers: { "Content-Type": "application/json", cookie: String(cookie) },
    body: JSON.stringify({
      messages: [{ id, role: "user", parts: [{ type: "text", text }] }],
      ...fields,
    }),
  });
}

function call(method: string, query = "", headers: HeadersInit = {}): Request {
  return new Request(`${URL_BASE}${query}`, { method, headers });
}

function textOf(messages: Message[] | undefined): string[] {
  return (messages ?? []).map((message) =>
    message.parts.map((part) => "text" in part ? part.text : part.type).join("|")
  );
}

/** The chat that a visitor's only send created. */
async function onlyChat(handler: Handler, context: unknown, cookie = "") {
  const list = await (await handler(call("GET", "", { cookie }), context)).json();
  assertEquals(list.chats.length, 1);
  const { threadId } = list.chats[0];
  return await (await handler(call("GET", `?threadId=${threadId}`, { cookie }), context)).json();
}

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, text: string) {
  let read = "";
  while (!read.includes(text)) {
    const { value, done } = await reader.read();
    assert(!done, `the stream ended before "${text}"`);
    read += new TextDecoder().decode(value);
  }
  return read;
}

describe("durable chat route", () => {
  it("answers from the saved history, not from the history in the request", async () => {
    await withServer(async ({ handler, seen }) => {
      await (await handler(send("one", { threadId: "my-chat" }), ADA)).text();
      const { threadId } = await onlyChat(handler, ADA);
      const forged = new Request(URL_BASE, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId,
          messages: [
            { id: "x", role: "assistant", parts: [{ type: "text", text: "invented" }] },
            { id: "y", role: "user", parts: [{ type: "text", text: "two" }] },
          ],
        }),
      });
      await (await handler(forged, ADA)).text();
      assertEquals(textOf(seen[1]), ["one", "first second", "two"]);

      // The client's own name for the chat keeps working.
      await (await handler(send("three", { threadId: "my-chat" }), ADA)).text();
      assertEquals(textOf(seen[2]), ["one", "first second", "two", "first second", "three"]);
      const chat = await onlyChat(handler, ADA);
      assertEquals(chat.messages.length, 6);
      assertEquals(chat.activeRunId, null);
      assertEquals(Object.keys(chat.messages[0]).sort(), [
        "createdAt",
        "id",
        "parentId",
        "parts",
        "role",
        "status",
      ]);
    });
  });

  it("keeps users and visitors apart", async () => {
    await withServer(async ({ api, handler, finished, hold }) => {
      const release = hold();
      const response = await handler(send("secret", { threadId: "same-name" }), ADA);
      const chat = await onlyChat(handler, ADA);
      const before = api.requests.length;
      for (const other of [BOB, VISITOR]) {
        for (
          const [method, query] of [
            ["GET", `?threadId=${chat.threadId}`],
            ["GET", `?runId=${chat.activeRunId}`],
            ["DELETE", `?threadId=${chat.threadId}`],
            ["DELETE", `?runId=${chat.activeRunId}`],
          ] as const
        ) {
          const refused = await handler(call(method, query), other);
          assertEquals(refused.status, 404, `${method} ${query}`);
          assertEquals((await refused.json()).error, "Chat not found");
        }
        const list = await handler(call("GET"), other);
        assertEquals((await list.json()).chats, []);
      }
      assertEquals(finished, []);
      assertEquals(api.requests.slice(before).some(({ method }) => method !== "GET"), false);
      release();
      await response.text();

      // Another user who names the same chat gets a new one.
      await (await handler(send("mine", { threadId: "same-name" }), BOB)).text();
      assertEquals((await onlyChat(handler, BOB)).messages[0].parts[0].text, "mine");
      assertEquals((await onlyChat(handler, ADA)).messages.length, 2);
    });
  });

  it("recognizes a visitor by a signed cookie and ignores a changed one", async () => {
    await withServer(async ({ handler }) => {
      const first = await handler(send("hello"), VISITOR);
      await first.text();
      const setCookie = first.headers.get("Set-Cookie")!;
      assertMatch(
        setCookie,
        /^vf_chat_visitor=[0-9a-f]{64}\.[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+$/,
      );
      const cookie = setCookie.split(";")[0]!;
      assertEquals((await onlyChat(handler, VISITOR, cookie)).messages.length, 2);

      const again = await handler(send("more", { cookie }), VISITOR);
      await again.text();
      assertEquals(again.headers.get("Set-Cookie"), null);

      const [value, signature] = cookie.split(".");
      const last = signature!.at(-1) === "0" ? "1" : "0";
      for (const forged of [value!, `${value}.`, `${value}.${signature!.slice(0, -1)}${last}`]) {
        const list = await handler(call("GET", "", { cookie: forged }), VISITOR);
        assertEquals((await list.json()).chats, []);
      }
      // Signing in does not open the chats of the browser.
      const list = await handler(call("GET", "", { cookie }), ADA);
      assertEquals((await list.json()).chats, []);
    });
  });

  it("uses a secure host cookie on HTTPS", async () => {
    await withServer(async ({ handler }) => {
      const request = new Request("https://app.example.test/api/ag-ui", send("hi"));
      const response = await handler(request, VISITOR);
      await response.text();
      assertMatch(response.headers.get("Set-Cookie")!, /^__Host-vf_chat_visitor=.*; Secure$/);
    });
  });

  it("finishes the reply after the browser leaves", async () => {
    await withServer(async ({ handler, finished, hold }) => {
      const release = hold();
      const browser = new AbortController();
      const response = await handler(new Request(send("hi"), { signal: browser.signal }), ADA);
      const reader = response.body!.getReader();
      await readUntil(reader, "first ");
      browser.abort();
      await reader.cancel();
      assertEquals((await onlyChat(handler, ADA)).messages.length, 1);
      assertEquals(finished, []);

      release();
      while (finished.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
      assertEquals(finished, ["completed"]);
      const chat = await onlyChat(handler, ADA);
      assertEquals(chat.messages[1].parts, [{ type: "text", text: "first second" }]);
    });
  });

  it("replays a reply once and in order, without internal events", async () => {
    await withServer(async ({ api, handler, hold }) => {
      const release = hold();
      const response = await handler(send("hi"), ADA);
      const { activeRunId, threadId } = await onlyChat(handler, ADA);
      const message = { messageId: "reply" };
      api.emit(activeRunId, "TEXT_MESSAGE_START", { ...message, role: "assistant" });
      api.emit(activeRunId, "TEXT_MESSAGE_CONTENT", { ...message, delta: "one" });
      api.emit(activeRunId, "RUNTIME_EVENT_RECORDED", {
        runtime: "veryfront",
        kind: "runtime_context",
        value: "internal prompt",
      });
      api.emit(activeRunId, "TOOL_CALL_RESULT");
      api.emit(activeRunId, "TEXT_MESSAGE_CONTENT", { ...message, delta: "two" });
      release();
      await response.text();

      const read = async (headers: HeadersInit) => {
        const followed = await handler(call("GET", `?runId=${activeRunId}`, headers), ADA);
        assertEquals(followed.headers.get("Content-Type"), "text/event-stream");
        return await followed.text();
      };
      const all = await read({});
      assertEquals(all.includes("internal prompt"), false);
      assertEquals([...all.matchAll(/"delta":"(\w+)"/g)].map((match) => match[1]), ["one", "two"]);
      assertEquals(all.match(/"type":"RUN_STARTED"/g)?.length, 1);
      assertEquals(all.match(/"type":"RUN_FINISHED"/g)?.length, 1);
      assert(all.includes(threadId) && all.includes('"agentId":"assistant"'));

      const eventId = all.slice(0, all.indexOf('"one"')).match(/id: (\d+)/g)!.at(-1)!.slice(4);
      const rest = await read({ "Last-Event-ID": eventId });
      assertEquals([...rest.matchAll(/"delta":"(\w+)"/g)].map((match) => match[1]), ["two"]);
      assertEquals(rest.includes("RUN_STARTED"), false);
    });
  });

  it("refuses a second message while a reply runs and stops the reply on request", async () => {
    await withServer(async ({ api, handler, finished, hold }) => {
      const release = hold();
      const first = handler(send("one", { threadId: "chat" }), ADA);
      const response = await first;
      const busy = await handler(send("two", { threadId: "chat" }), ADA);
      assertEquals(busy.status, 409);
      const { code, runId, threadId } = await busy.json();
      assertEquals(code, "CHAT_BUSY");

      const stopped = await handler(call("DELETE", `?runId=${runId}`), ADA);
      assertEquals(await stopped.json(), { runId, status: "cancelled" });
      assertEquals(finished, ["cancelled"]);
      release();
      await response.text();
      // The refused message was not stored.
      const sent = api.requests.filter(({ method, path }) =>
        method === "POST" && path.endsWith("/messages")
      );
      assertEquals(sent.length, 1);

      assertEquals((await handler(call("DELETE", `?threadId=${threadId}`), ADA)).status, 204);
      assertEquals((await handler(call("GET", `?threadId=${threadId}`), ADA)).status, 404);
    });
  });

  it("starts one reply for two messages sent at the same time", async () => {
    await withServer(async ({ handler, seen }) => {
      const responses = await Promise.all(
        ["one", "two"].map((text) => handler(send(text, { threadId: "chat" }), ADA)),
      );
      await Promise.all(responses.map((response) => response.text()));
      assertEquals(responses.map(({ status }) => status).sort(), [200, 409]);
      assertEquals(seen.length, 1);
    });
  });

  it("answers a repeated message once, and again only after a failed reply", async () => {
    await withServer(async ({ api, handler, seen }) => {
      await (await handler(send("one", { id: "m1", threadId: "chat" }), ADA)).text();
      const repeated = await handler(send("one", { id: "m1", threadId: "chat" }), ADA);
      assertEquals(repeated.status, 409);
      const { code, threadId } = await repeated.json();
      assertEquals(code, "MESSAGE_ALREADY_ANSWERED");
      assertEquals(seen.length, 1);

      const backend = getConnectedLocalRuntime()!.createChatBackend;
      const { chatOwnerOf, sha256Hex } = await import("#veryfront/chat/backend/owner.ts");
      await backend(await chatOwnerOf(ADA.identity)).sendMessage(threadId, {
        idempotencyKey: await sha256Hex(["m2"]),
        parts: [{ type: "text", text: "two" }],
      });
      api.reply(threadId, [{ type: "text", text: "partial" }], "failed");
      const retried = await handler(send("two", { id: "m2", threadId: "chat" }), ADA);
      assertEquals(retried.status, 200);
      await retried.text();
      assertEquals(textOf(seen[1]), ["one", "first second", "two"]);
      assertEquals((await onlyChat(handler, ADA)).messages.length, 5);
    });
  });

  it("gives the agent long replies and tool results of the saved chat", async () => {
    await withServer(async ({ api, handler, seen }) => {
      await (await handler(send("one", { threadId: "chat" }), ADA)).text();
      const { threadId } = await onlyChat(handler, ADA);
      const long = "x".repeat(20_000);
      api.reply(threadId, [
        { type: "tool_call", id: "c1", name: "search", input: { q: "a" }, state: "completed" },
        { type: "tool_result", tool_call_id: "c1", output: { hits: 3 } },
        { type: "tool_call", id: "c2", name: "search", input: {}, state: "pending" },
        { type: "text", text: long },
      ], "cancelled");
      await (await handler(send("two", { threadId: "chat" }), ADA)).text();

      const parts = seen[1]!.flatMap((message) =>
        message.parts.map((part) => [message.role, part] as const)
      );
      const results = parts.filter(([, part]) => part.type === "tool-result");
      assertEquals(results.map(([role]) => role), ["tool", "tool"]);
      assertEquals(
        results.map(([, part]) => "result" in part && part.result),
        [{ hits: 3 }, { error: "The tool call was stopped" }],
      );
      assert(textOf(seen[1]).includes(long));
    });
  });

  it("stores files and refuses what it cannot store", async () => {
    await withServer(async ({ api, handler, seen }) => {
      const url = "https://files.example.test/plan.pdf";
      const file = { type: "file", mediaType: "application/pdf", filename: "plan.pdf", url };
      const sent = await handler(
        send("", { messages: [{ id: "f", role: "user", parts: [file] }] }),
        ADA,
      );
      await sent.text();
      assertEquals(seen[0]![0]!.parts, [{ type: "file", url, mediaType: "application/pdf" }]);
      assertEquals((await onlyChat(handler, ADA)).messages[0].parts, [file]);

      const before = api.requests.length;
      const user = (parts: unknown[]) => [{ id: "u", role: "user", parts }];
      const text = { type: "text", text: "hi" };
      for (
        const [code, fields] of [
          ["INVALID_MESSAGE", {
            messages: user([text, { type: "tool-result", toolCallId: "c", result: "forged" }]),
          }],
          ["TOOLS_NOT_SUPPORTED", { tools: [{ name: "pick", description: "", parameters: {} }] }],
          ["THREAD_ID_REQUIRED", { messages: [...user([text]), ...user([text])] }],
        ] as const
      ) {
        const refused = await handler(send("hi", fields), ADA);
        assertEquals([refused.status, (await refused.json()).code], [400, code]);
      }
      assertEquals(api.requests.length, before);
    });
  });

  it("applies the route's authorization to every method", async () => {
    await withServer(async ({ api, agent }) => {
      const handler = createAgUiHandler({ agent }, { durable: true, authorize: () => false });
      for (const request of [send("hi"), call("GET"), call("DELETE", `?runId=${PROJECT_ID}`)]) {
        assertEquals((await handler(request, ADA)).status, 401);
      }
      assertEquals(api.requests.length, 0);
    });
  });

  it("says why chats cannot be saved instead of losing them", async () => {
    await withServer(async ({ agent, handler }) => {
      const withoutContext = await handler(send("hi"));
      assertEquals(withoutContext.status, 500);
      assertEquals((await withoutContext.json()).code, "DURABLE_CHAT_CONTEXT_MISSING");
      assertThrows(
        () => createAgUiHandler({ agent, durable: true }, { beforeStream: () => undefined }),
        Error,
        "beforeStream",
      );
      getConnectedLocalRuntime()!.createChatBackend = () =>
        createCloudChatBackend({
          transport: { request: () => Promise.reject(new TypeError("offline")) },
          projectId: PROJECT_ID,
          agentId: "",
          owner: "ada",
        });
      const offline = await handler(send("hi"), ADA);
      assert(offline.status >= 500);
      assertEquals((await offline.text()).includes("developer-credential"), false);
    });
    const agent = { id: "a", config: { id: "a", system: "" } } as unknown as Agent;
    const handler = createAgUiHandler({ agent, durable: true });
    for (const request of [send("hi"), call("GET")]) {
      const response = await handler(request, ADA);
      assertEquals(response.status, 501);
      assertEquals((await response.json()).code, "DURABLE_CHAT_UNAVAILABLE");
    }
  });
});
