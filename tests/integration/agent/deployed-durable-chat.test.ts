/** Saved chats of a deployed app, from the route to the API of its host. */
import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertMatch } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { createEphemeralAgent } from "#veryfront/agent";
import { createAgUiHandler } from "#veryfront/agent/ag-ui/handler.ts";
import { runWithApplicationInferenceAdmission } from "#veryfront/agent/runtime/application-inference-admission.ts";
import { FakeDeployedChatApi } from "#veryfront/chat/backend/deployed-api.test-helpers.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import type { ModelRuntime, ModelRuntimeCallOptions } from "#veryfront/provider/types.ts";
import { createHostApplicationChats } from "#veryfront/server/handlers/request/api/application-chats.ts";
import { createHostApplicationInferenceAdmission } from "#veryfront/server/handlers/request/api/application-inference-admission.ts";
import type { HandlerContext } from "#veryfront/types";

const URL_BASE = "http://app.example.test/api/ag-ui";
const ADA = { identity: { issuer: "https://id.example.test", subject: "ada" } };
const BOB = { identity: { issuer: "https://id.example.test", subject: "bob" } };
const VISITOR = { identity: null };
const HOST_ENV: Record<string, string> = {
  VERYFRONT_API_INTERNAL_USER: "host",
  VERYFRONT_API_INTERNAL_PASS: "host-password",
};

type Route = (request: Request, context?: unknown) => Promise<Response>;

interface Server {
  api: FakeDeployedChatApi;
  route: Route;
  /** Text of the prompts that the model received. */
  prompts: string[];
  /** Hold replies after their first word until the returned function is called. */
  hold(): () => void;
}

function hostContext(fields: Partial<HandlerContext> = {}): HandlerContext {
  return {
    projectDir: "/synthetic-project",
    adapter: createMockAdapter(),
    securityConfig: null,
    projectId: "11111111-1111-4111-8111-111111111111",
    projectSlug: "sample",
    releaseId: "22222222-2222-4222-8222-222222222222",
    environmentName: "production",
    resolvedEnvironment: "production",
    proxyToken: "project-token",
    ...fields,
  };
}

async function withServer(
  test: (server: Server) => Promise<void>,
  { context = hostContext(), env = HOST_ENV } = {},
): Promise<void> {
  const api = new FakeDeployedChatApi();
  const prompts: string[] = [];
  let gate = Promise.resolve();
  const model: ModelRuntime<ModelRuntimeCallOptions> = {
    provider: "test",
    modelId: "test/deployed-durable-chat",
    doGenerate: () => Promise.reject(new Error("Expected the streaming path")),
    doStream: (options) => {
      prompts.push(JSON.stringify(options.prompt));
      const signal = options.abortSignal;
      const parts: unknown[] = [
        { type: "text-delta", id: "text", delta: "first " },
        { type: "text-delta", id: "text", delta: "second" },
        { type: "finish", finishReason: "stop" },
      ];
      return Promise.resolve({
        stream: new ReadableStream<unknown>({
          async pull(controller) {
            const part = parts.shift();
            if (!part) return controller.close();
            if (parts.length === 1) {
              const aborted = Promise.withResolvers<void>();
              signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
              await Promise.race([gate, aborted.promise]);
              if (signal?.aborted) return controller.error(signal.reason);
            }
            controller.enqueue(part);
          },
        }, { highWaterMark: 0 }),
      });
    },
  };
  const agent = createEphemeralAgent({
    id: "assistant",
    model: "admitted-alias",
    system: "Help.",
    skills: [],
    resolveModelTransport: () => Promise.resolve({ model }),
  });
  const handler = createAgUiHandler({ agent, durable: true });
  const options = {
    getHostEnv: (key: string) => env[key],
    createOriginBoundFetch: () => api.fetch,
  };
  const route: Route = (request, routeContext) =>
    runWithApplicationInferenceAdmission(
      createHostApplicationInferenceAdmission(request, context, options)!,
      () => handler(request, routeContext),
      request.signal,
      createHostApplicationChats(context, options),
    );
  const hold = () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    gate = promise;
    return resolve;
  };
  await withMockFetch(
    (input, init) => api.fetch(input, init),
    () => test({ api, route, prompts, hold }),
  );
}

function send(text: string, fields: Record<string, unknown> = {}, init: RequestInit = {}) {
  const { id = crypto.randomUUID(), ...body } = fields;
  return new Request(URL_BASE, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      messages: [{ id, role: "user", parts: [{ type: "text", text }] }],
      ...body,
    }),
    ...init,
  });
}

function call(method: string, query = "", headers: HeadersInit = {}): Request {
  return new Request(`${URL_BASE}${query}`, { method, headers });
}

async function onlyChat(route: Route, context: unknown, headers: HeadersInit = {}) {
  const { chats } = await (await route(call("GET", "", headers), context)).json();
  assertEquals(chats.length, 1);
  return await (await route(call("GET", `?threadId=${chats[0].threadId}`, headers), context))
    .json();
}

function textsOf(chat: { messages: { parts: { text: string }[] }[] }): string[] {
  return chat.messages.map(({ parts }) => parts.map(({ text }) => text).join("|"));
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    assert(Date.now() < deadline, "the condition was not met in time");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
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

describe("saved chats of a deployed app", () => {
  it("saves replies and answers from the saved history", async () => {
    await withServer(async ({ api, route, prompts }) => {
      for (const text of ["one", "two", "three"]) {
        const response = await route(send(text, { threadId: "chat" }), ADA);
        assertEquals(response.status, 200);
        assert((await response.text()).includes("RunFinished"));
        // The reply is stored before the stream ends, so the next message is never refused.
        assertEquals(api.runs.at(-1)!.status, "completed");
      }
      const chat = await onlyChat(route, ADA);
      assertEquals(textsOf(chat), [
        "one",
        "first second",
        "two",
        "first second",
        "three",
        "first second",
      ]);
      assertEquals(chat.messages[1].parentId, chat.messages[0].id);
      assertEquals(chat.activeRunId, null);
      const last = prompts.at(-1)!;
      assert(last.indexOf("one") < last.indexOf("first second"));
      assert(last.indexOf("first second") < last.indexOf("two"));
      assert(last.indexOf("two") < last.indexOf("three"));
    });
  });

  it("names the project, environment and user of every call, with the host's credentials", async () => {
    await withServer(async ({ api, route }) => {
      await (await route(send("hi"), ADA)).text();
      await onlyChat(route, ADA);
      const calls = api.requests.filter(({ path }) => /\/chats(\/|$)/.test(path));
      assert(calls.length >= 4);
      for (const { body, headers } of calls) {
        assertEquals(body.project_id, "11111111-1111-4111-8111-111111111111");
        assertEquals([body.project_slug, body.environment_name], ["sample", "production"]);
        assertMatch(String(body.app_user_id), /^[0-9a-f]{64}$/);
        assertEquals(headers.get("x-token"), "project-token");
        assertEquals(headers.get("authorization"), `Basic ${btoa("host:host-password")}`);
      }
      const admission = api.requests.find(({ path }) => path.endsWith("/admissions"))!;
      assertEquals(admission.body.runEventToken, true);
      assertEquals(admission.headers.get("x-token"), "project-token");
      const { appUserId } = admission.body.chat as { appUserId: string };
      assertEquals(appUserId, calls[0]!.body.app_user_id);
    });
  });

  it("keeps users and visitors apart", async () => {
    await withServer(async ({ api, route, hold }) => {
      const release = hold();
      const response = await route(send("secret", { threadId: "same" }), ADA);
      const chat = await onlyChat(route, ADA);
      for (const other of [BOB, VISITOR]) {
        for (const method of ["GET", "DELETE"]) {
          for (const query of [`?threadId=${chat.threadId}`, `?runId=${chat.activeRunId}`]) {
            const refused = await route(call(method, query), other);
            assertEquals([refused.status, (await refused.json()).error], [404, "Chat not found"]);
          }
        }
        assertEquals((await (await route(call("GET"), other)).json()).chats, []);
      }
      assertEquals(api.runs[0]!.status, "running");
      release();
      await response.text();
      await (await route(send("mine", { threadId: "same" }), BOB)).text();
      assertEquals(textsOf(await onlyChat(route, BOB)), ["mine", "first second"]);
      assertEquals(textsOf(await onlyChat(route, ADA)), ["secret", "first second"]);
    });
  });

  it("gives a visitor a secure cookie, also when the proxy forwards plain HTTP", async () => {
    await withServer(async ({ route }) => {
      const response = await route(send("hi"), VISITOR);
      await response.text();
      const setCookie = response.headers.get("Set-Cookie")!;
      assertMatch(setCookie, /^__Host-vf_chat_visitor=[0-9a-f]{64}; Path=\/; HttpOnly; .*Secure$/);
      const cookie = setCookie.split(";")[0]!;
      assertEquals(textsOf(await onlyChat(route, VISITOR, { cookie })), ["hi", "first second"]);
    });
  });

  it("finishes and saves the reply after the browser leaves", async () => {
    await withServer(async ({ api, route, hold }) => {
      const release = hold();
      const browser = new AbortController();
      const response = await route(send("hi", {}, { signal: browser.signal }), ADA);
      const reader = response.body!.getReader();
      await readUntil(reader, "first ");
      browser.abort();
      await reader.cancel();
      assertEquals(api.runs[0]!.status, "running");
      release();
      await until(() => api.runs[0]!.status !== "running");
      assertEquals(textsOf(await onlyChat(route, ADA)), ["hi", "first second"]);
    });
  });

  it("answers a stored message when the browser leaves before the reply starts", async () => {
    for (const moment of ["/messages", "/admissions"]) {
      await withServer(async ({ api, route }) => {
        const browser = new AbortController();
        api.onRequest = (path) => {
          if (path.endsWith(moment)) browser.abort();
        };
        const response = await route(send("hi", {}, { signal: browser.signal }), ADA);
        await response.body!.cancel();
        await until(() => api.runs[0]?.status === "completed");
        assertEquals(textsOf(await onlyChat(route, ADA)), ["hi", "first second"]);
      });
    }
  });

  it("follows a reply from the start or after an event, without gaps or repeats", async () => {
    await withServer(async ({ api, route, hold }) => {
      const release = hold();
      const response = await route(send("hi"), ADA);
      const { activeRunId, threadId } = await onlyChat(route, ADA);
      const followed = route(call("GET", `?runId=${activeRunId}`), ADA);
      release();
      const all = await (await followed).text();
      await response.text();
      const deltas = (text: string) =>
        [...text.matchAll(/"delta":"([^"]+)"/g)].map((match) => match[1]).join("");
      assertEquals(deltas(all), "first second");
      assertEquals(all.match(/"type":"RUN_STARTED"/g)?.length, 1);
      assertEquals(all.match(/"type":"RUN_FINISHED"/g)?.length, 1);
      assert(all.includes(threadId));

      const { id } = api.runs[0]!.events.find(({ type }) => type === "TEXT_MESSAGE_CONTENT")!;
      const rest = await route(
        call("GET", `?runId=${activeRunId}`, { "Last-Event-ID": id }),
        ADA,
      );
      const later = await rest.text();
      assertEquals(deltas(all).endsWith(deltas(later)), true);
      assert(deltas(later).length < "first second".length);
      assertEquals(later.includes("RUN_STARTED"), false);
      assertEquals(later.match(/"type":"RUN_FINISHED"/g)?.length, 1);
    });
  });

  it("stops a reply, keeps its text and tells the browser", async () => {
    await withServer(async ({ api, route, hold }) => {
      hold();
      const response = await route(send("hi", { threadId: "chat" }), ADA);
      const reader = response.body!.getReader();
      await readUntil(reader, "first ");
      const busy = await route(send("more", { threadId: "chat" }), ADA);
      const { code, runId } = await busy.json();
      assertEquals([busy.status, code], [409, "CHAT_BUSY"]);

      const stopped = await route(call("DELETE", `?runId=${runId}`), ADA);
      assertEquals(await stopped.json(), { runId, status: "cancelled" });
      assert((await readUntil(reader, "RunError")).includes("CANCELLED"));
      assertEquals((await reader.read()).done, true);
      const chat = await onlyChat(route, ADA);
      assertEquals(textsOf(chat), ["hi", "first "]);
      assertEquals(chat.messages[1].status, "cancelled");
      // Following the stopped reply ends too.
      const followed = await (await route(call("GET", `?runId=${runId}`), ADA)).text();
      assertEquals(followed.match(/"type":"RUN_ERROR"/g)?.length, 1);

      const deleted = await route(call("DELETE", `?threadId=${chat.threadId}`), ADA);
      assertEquals(deleted.status, 204);
      assertEquals(api.chats, []);
    });
  });

  it("closes a stopped reply only after it is stored", async () => {
    await withServer(async ({ api, route, hold }) => {
      hold();
      const response = await route(send("hi", { threadId: "chat" }), ADA);
      const reader = response.body!.getReader();
      await readUntil(reader, "first ");
      api.onRequest = (path) =>
        path.endsWith("/finalize") ? new Promise((resolve) => setTimeout(resolve, 50)) : undefined;
      const stopping = route(call("DELETE", `?runId=${api.runs[0]!.id}`), ADA);
      await readUntil(reader, "RunError");
      assertEquals(api.runs[0]!.status, "cancelled");
      await stopping;
    });
  });

  it("keeps the ending of a reply that is stopped while it is being stored", async () => {
    await withServer(async ({ api, route }) => {
      const storing = Promise.withResolvers<void>();
      const stored = Promise.withResolvers<void>();
      api.onRequest = (path) => {
        if (!path.endsWith("/finalize")) return;
        storing.resolve();
        return stored.promise;
      };
      const text = (await route(send("hi"), ADA)).text();
      await storing.promise;
      const stopping = route(call("DELETE", `?runId=${api.runs[0]!.id}`), ADA);
      await new Promise((resolve) => setTimeout(resolve, 20));
      stored.resolve();
      assertEquals((await (await stopping).json()).status, "completed");
      const events = [...(await text).matchAll(/^event: (Run(?:Started|Finished|Error))/gm)].map((
        match,
      ) => match[1]);
      assertEquals(events, ["RunStarted", "RunFinished"]);
    });
  });

  it("stops working when another server stopped the reply", async () => {
    await withServer(async ({ api, route, hold }) => {
      const release = hold();
      const response = await route(send("hi"), ADA);
      const run = api.runs[0]!;
      api.end(run.id, "cancelled");
      await until(() => api.requests.some(({ path }) => path.endsWith("/events")));
      await new Promise((resolve) => setTimeout(resolve, 20));
      release();
      const text = await response.text();
      assert(text.includes("RunError"));
      assertEquals(text.includes("RunFinished"), false);
      assertEquals(run.status, "cancelled");
    });
  });

  it("answers a repeated message once, and again after a failed reply", async () => {
    await withServer(async ({ api, route, prompts }) => {
      const message = { id: "m1", threadId: "chat" };
      await (await route(send("one", message), ADA)).text();
      const repeated = await route(send("one", message), ADA);
      assertEquals([repeated.status, (await repeated.json()).code], [
        409,
        "MESSAGE_ALREADY_ANSWERED",
      ]);
      // A reply whose text did not reach the API has failed, so the user can ask again.
      api.refusals.set("/events", 403);
      const second = { id: "m2", threadId: "chat" };
      await (await route(send("two", second), ADA)).text();
      assertEquals(api.runs[1]!.status, "failed");
      api.refusals.clear();
      await (await route(send("two", second), ADA)).text();
      assertEquals(prompts.length, 3);
      assertEquals(textsOf(await onlyChat(route, ADA)), [
        "one",
        "first second",
        "two",
        "first second",
      ]);
    });
  });

  it("says what went wrong without naming internals", async () => {
    await withServer(async ({ api, route, prompts }) => {
      for (
        const [path, status, answered, code] of [
          ["/admissions", 409, 409, "CHAT_CHANGED"],
          ["/admissions", 404, 404, "NOT_FOUND"],
          ["/messages", 409, 409, "CHAT_CHANGED"],
          ["/chats", 404, 404, "NOT_FOUND"],
        ] as const
      ) {
        api.refusals.clear();
        api.refusals.set(path, status);
        const refused = await route(send("hi"), ADA);
        assertEquals([refused.status, (await refused.json()).code], [answered, code], path);
      }
      for (const path of ["/admissions", "/chats"]) {
        for (const status of [401, 500]) {
          api.refusals.clear();
          api.refusals.set(path, status);
          const failed = await route(send("hi"), ADA);
          assert(failed.status >= 500, `${path} ${status} gave ${failed.status}`);
          const text = await failed.text();
          for (const secret of ["internal detail", "api.veryfront.com", "host-password"]) {
            assertEquals(text.includes(secret), false, text);
          }
        }
      }
      api.refusals.clear();
      api.withoutEventToken = true;
      assert((await route(send("hi"), ADA)).status >= 500);
      assertEquals(prompts, []);
    });
  });

  it("does not run a chat that the host cannot save", async () => {
    for (
      const options of [
        { env: {} },
        { context: hostContext({ proxyToken: undefined }) },
      ]
    ) {
      await withServer(async ({ api, route, prompts }) => {
        for (const request of [send("hi"), call("GET")]) {
          const response = await route(request, ADA);
          assertEquals([response.status, (await response.json()).code], [
            501,
            "DURABLE_CHAT_UNAVAILABLE",
          ]);
        }
        assertEquals([api.requests.length, prompts.length], [0, 0]);
      }, options);
    }
  });
});
