import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { withMockHostTransport } from "#veryfront/testing/mock-fetch.ts";
import { agent } from "#veryfront/agent/factory.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import { getRuntimeRemoteToolSources } from "#veryfront/agent/runtime/mcp-server-tool-sources.ts";
import type {
  Agent,
  AgentHttpMcpServerConfig,
  AgentMcpServerConfig,
} from "#veryfront/agent/types.ts";
import { SERVICE_OVERLOADED } from "#veryfront/errors/error-registry/server.ts";
import { clearModelProviders, registerModelProvider } from "#veryfront/provider";
import { __subscribeLogRecordEmitter, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import { assertWorkerAgentSupported, loadWorkerAgentModule } from "./worker-agent-stand-ins.ts";
import { runWorkerAgentWork } from "./worker-agent-work.ts";
import type { WorkerAgentWorkInput } from "./worker-agent-work-protocol.ts";

const URL_OF = "https://docs.example.test/mcp";

function define(mcpServers: AgentMcpServerConfig[]): Agent {
  return agent({
    id: "worker-mcp-agent",
    model: "mcp/model",
    system: "Start.",
    skills: false,
    mcpServers,
  });
}

/** Loads `authored` as the server does. Everything that crosses does so as JSON. */
async function loadStandIn(
  authored: Agent,
  works: WorkerAgentWorkInput[] = [],
  called = authored,
  onAsk: (timeoutMs: number | undefined) => void = () => {},
): Promise<Agent> {
  const loaded = await loadWorkerAgentModule(async (work, options) => {
    works.push(work);
    if (work.op === "resolve-mcp-values") onAsk(options?.timeoutMs);
    const output = await runWorkerAgentWork({
      module: { authored: work.op === "describe-module" ? authored : called },
      moduleId: "mcp",
      input: JSON.parse(JSON.stringify(work)),
      signal: options?.signal ?? new AbortController().signal,
    });
    return JSON.parse(JSON.stringify(output));
  });
  return loaded.authored as Agent;
}

type Seen = [method: string, url: string, authorization: string | null, key: string | null];

function serve(seen: Seen[]): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init as RequestInit);
    const { id, method } = await request.json();
    const { headers, url } = request;
    seen.push([method, url, headers.get("Authorization"), headers.get("X-Key")]);
    const result = method === "tools/list"
      ? { tools: [{ name: "search", description: "", inputSchema: { type: "object" } }] }
      : { content: [{ type: "text", text: "found" }] };
    return Response.json({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result } });
  };
}

const withToken = (token: unknown, id = "docs") =>
  ({
    id,
    transport: { type: "http", url: URL_OF },
    auth: { type: "bearer", token },
  }) as AgentHttpMcpServerConfig;

const withHeaders = (headers: unknown) =>
  ({
    id: "docs",
    transport: { type: "http", url: URL_OF },
    auth: { type: "headers", headers },
  }) as AgentHttpMcpServerConfig;

/** Lists the tools of the agent's only server, with what was sent to it. */
async function list(target: Agent, context?: Record<string, unknown>) {
  const seen: Seen[] = [];
  const [source] = getRuntimeRemoteToolSources(target.config)!;
  const outcome = await withMockHostTransport(
    serve(seen),
    () => source!.listTools(context).then(() => "listed", (error) => String(error.message)),
  );
  return { seen, outcome };
}

describe("functions in the MCP servers of agents in the project worker", () => {
  afterEach(() => clearModelProviders());

  it("calls them when and as one process does", async () => {
    const observe = async (load: (authored: Agent) => Promise<Agent>) => {
      const asked: unknown[] = [];
      const target = await load(define([
        {
          id: "docs",
          transport: {
            type: "http",
            url: async (context) => {
              asked.push(["url", context?.agentId, context?.runId, context?.userId]);
              return await Promise.resolve(URL_OF);
            },
          },
          auth: {
            type: "headers",
            headers: (context) => {
              asked.push(["headers", context?.agentId, context?.runId, context?.userId]);
              return new Headers({ Authorization: `For ${context?.userId}`, "X-Key": "synthetic" });
            },
          },
          toolPolicy: { deny: ["remove"] },
        },
      ]));
      assertWorkerAgentSupported(target);
      registerModelProvider("mcp", () =>
        scriptedModel([
          { toolCalls: [{ id: "call-1", name: "search", input: {} }] },
          { text: "done" },
        ], { modelId: "mcp/model" }));
      const seen: Seen[] = [];
      const answer = await withMockHostTransport(
        serve(seen),
        () => target.generate({ input: "Go", context: { runId: "run-1", userId: "user-1" } }),
      );
      return { asked, seen, text: answer.text, result: answer.toolCalls[0]?.result };
    };
    const expected = await observe((authored) => Promise.resolve(authored));
    assertEquals(expected.result, "found");
    assertEquals(new Set(expected.seen.map(([method]) => method)).size, 2);
    assertEquals(await observe((authored) => loadStandIn(authored)), expected);
  });

  it("keeps fixed values next to functions", async () => {
    const standIn = await loadStandIn(define([withHeaders({ "X-Key": "synthetic" }), {
      id: "other",
      transport: { type: "http", url: () => URL_OF },
    }]));
    assertWorkerAgentSupported(standIn);
    const [fixed, other] = standIn.config.mcpServers as AgentHttpMcpServerConfig[];
    assertEquals(fixed, withHeaders({ "X-Key": "synthetic" }));
    assertEquals([typeof other!.transport.url, Object.hasOwn(other!, "auth")], ["function", false]);
  });

  const named = (index: number, token: unknown) =>
    ({
      ...withToken(token, `docs-${index}`),
      transport: { type: "http", url: () => `https://docs-${index}.example.test/mcp` },
    }) as AgentHttpMcpServerConfig;

  /** One tool for each server, named after it. */
  const serveNamed = (seen: Seen[]): typeof fetch => async (input, init) => {
    const response = await serve(seen)(input, init);
    const body = await response.json();
    for (const tool of body.result.tools ?? []) tool.name = new URL(seen.at(-1)![1]).hostname[5];
    return Response.json(body);
  };

  it("asks all servers of a listing together, and a call only its own server", async () => {
    const works: WorkerAgentWorkInput[] = [];
    let given = 0;
    const standIn = await loadStandIn(
      define([0, 1, 2].map((index) => named(index, () => `${index}-${++given}`))),
      works,
    );
    registerModelProvider("mcp", () =>
      scriptedModel([
        { toolCalls: [{ id: "call-1", name: "2", input: {} }] },
        { text: "done" },
      ], { modelId: "mcp/model" }));
    const seen: Seen[] = [];
    const answer = await withMockHostTransport(
      serveNamed(seen),
      () => standIn.generate({ input: "Go" }),
    );
    assertEquals(answer.toolCalls.map(({ result }) => result), ["found"]);
    // A step lists, a call looks for the server of its tool and then goes there, and a step lists.
    assertEquals(
      works.flatMap((work) =>
        work.op === "resolve-mcp-values"
          ? [work.calls.map(({ server, field }) => `${server} ${field}`)]
          : []
      ),
      [[0, 1, 2], [0, 1, 2], [2], [0, 1, 2]].map((servers) =>
        servers.flatMap((server) => [`${server} transport.url`, `${server} auth.token`])
      ),
    );
    // No credential serves two requests.
    const credentials = seen.map(([, , authorization]) => authorization);
    assertEquals(new Set(credentials).size, credentials.length);
    assertEquals(credentials.length, 10);
  });

  it("drops only the server whose function fails or gives something invalid", async () => {
    const standIn = await loadStandIn(define([
      named(0, () => Promise.reject(new Error("private"))),
      named(1, () => "two\nlines"),
      named(2, () => "x".repeat(20_000_000)),
      named(3, () => ""),
      named(4, () => "synthetic"),
      named(5, "fixed\nvalue"),
      named(6, "fixed"),
      {
        ...named(7, ""),
        auth: { type: "headers", headers: () => ({ ["k".repeat(20_000)]: "v" }) },
      },
    ]));
    assertWorkerAgentSupported(standIn);
    const model = scriptedModel([{ text: "done" }], { modelId: "mcp/model" });
    registerModelProvider("mcp", () => model);
    const logged: LogEntry[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((entry) => logged.push(entry));
    await withMockHostTransport(serveNamed([]), () => standIn.generate({ input: "Go" }))
      .finally(unsubscribe);
    assertEquals(model.toolNames(0), ["4", "6"]);
    const text = JSON.stringify(logged);
    assertEquals(text.includes('The auth.token of MCP server \\"docs-5\\" cannot be sent'), true);
    assertEquals(
      ["private", "lines", "value\\n", "fixed"].filter((word) => text.includes(word)),
      [],
    );
  });

  it("counts only the time of the functions, for a whole listing", async () => {
    const works: WorkerAgentWorkInput[] = [];
    const limits: (number | undefined)[] = [];
    const now = performance.now;
    let skipped = 0;
    performance.now = () => now.call(performance) + skipped;
    try {
      const fixed = (index: number) =>
        ({
          ...named(index, "fixed"),
          transport: { type: "http", url: `https://docs-${index}.example.test/mcp` },
        }) as AgentHttpMcpServerConfig;
      const standIn = await loadStandIn(
        agent({
          id: "worker-mcp-agent",
          model: "mcp/model",
          system: "Start.",
          skills: false,
          tools: true,
          knowledge: true,
          mcpServers: [fixed(0), fixed(1), named(2, () => "a"), named(3, () => "b")],
        }),
        works,
        undefined,
        (timeoutMs) => {
          limits.push(timeoutMs);
          skipped += 20_000;
        },
      );
      const model = scriptedModel([
        {
          toolCalls: [{ id: "call-1", name: "veryfront__search_knowledge", input: { query: "a" } }],
        },
        { text: "done" },
      ], { modelId: "mcp/model" });
      registerModelProvider("mcp", () => model);
      const seen: Seen[] = [];
      const respond = serveNamed(seen);
      await withMockHostTransport(async (input, init) => {
        // A slow server.
        skipped += 40_000;
        return await respond(input, init);
      }, () => standIn.generate({ input: "Go" }));
      // Both listings reach every server, however slow the ones before it are.
      assertEquals(
        seen.slice(0, 8).map(([, url]) => new URL(url).hostname[5]).join(""),
        "01230123",
      );
    } finally {
      performance.now = now;
    }
    // The agent's knowledge lists the servers first, and then the step lists them.
    assertEquals(limits.slice(0, 2).map((limit) => Math.round(limit! / 1000)), [60, 40]);
    // A search also asks for all servers at once.
    assertEquals(
      works.flatMap((work) => work.op === "resolve-mcp-values" ? [work.calls.length] : [])
        .filter((count) => count !== 4),
      [],
    );
  });

  it("names overload as the reason when no worker was free", async () => {
    const authored = define([withToken(() => "synthetic")]);
    const loaded = await loadWorkerAgentModule(async (work, options) => {
      if (work.op !== "describe-module") throw SERVICE_OVERLOADED.create({ detail: "queue" });
      return JSON.parse(JSON.stringify(
        await runWorkerAgentWork({
          module: { authored },
          moduleId: "mcp",
          input: work,
          signal: options?.signal ?? new AbortController().signal,
        }),
      ));
    });
    const { seen, outcome } = await list(loaded.authored as Agent);
    assertEquals([seen, outcome.includes("workers are overloaded")], [[], true], outcome);
  });

  it("repeats no error of the worker, which can hold a credential", async () => {
    const authored = define([withToken(() => "synthetic")]);
    const loaded = await loadWorkerAgentModule(async (work) => {
      // The module runs again in each worker, and now reads the environment.
      if (work.op !== "describe-module") throw new SyntaxError('Unexpected token, "private"...');
      return JSON.parse(JSON.stringify(
        await runWorkerAgentWork({
          module: { authored },
          moduleId: "mcp",
          input: work,
          signal: new AbortController().signal,
        }),
      ));
    });
    const { seen, outcome } = await list(loaded.authored as Agent);
    assertEquals(seen, []);
    assertEquals(
      outcome.includes('The auth.token function of MCP server "docs" gave no answer'),
      true,
      outcome,
    );
    assertEquals(outcome.includes("private"), false, outcome);
  });

  it("describes a function without calling it", async () => {
    let called = 0;
    const standIn = await loadStandIn(define([withToken(() => `synthetic-${++called}`)]));
    assertWorkerAgentSupported(standIn);
    assertEquals([called, JSON.stringify(standIn.config).includes("synthetic")], [0, false]);
  });

  it("sends no credential of the run, and no context where there is none", async () => {
    const works: WorkerAgentWorkInput[] = [];
    const received: unknown[] = [];
    const standIn = await loadStandIn(
      define([withToken((context?: Record<string, unknown>) => {
        received.push(context && [context.userId, "authToken" in context, "private" in context]);
        return "synthetic";
      })]),
      works,
    );
    await list(standIn);
    await list(standIn, { userId: "user-1", authToken: "private-value", private: true });
    assertEquals(received, [undefined, ["user-1", false, false]]);
    assertEquals(JSON.stringify(works).includes("private"), false);
  });

  it("keeps the values of concurrent requests apart", async () => {
    const all = Promise.withResolvers<void>();
    let waiting = 0;
    const standIn = await loadStandIn(define([withToken(async (context?: { userId?: string }) => {
      if (++waiting === 3) all.resolve();
      await all.promise;
      return `for-${context?.userId}`;
    })]));
    const seen: Seen[] = [];
    await withMockHostTransport(serve(seen), () =>
      Promise.all(
        [0, 1, 2].map((index) =>
          getRuntimeRemoteToolSources(standIn.config)![0]!.listTools({ userId: `user-${index}` })
        ),
      ));
    assertEquals(
      seen.map(([, , authorization]) => authorization).toSorted(),
      [0, 1, 2].map((index) => `Bearer for-user-${index}`),
    );
  });

  const LONG = "x".repeat(16_385);
  for (
    const [name, field, server] of [
      ["an unset token", "auth.token", withToken(() => undefined)],
      ["an empty token", "auth.token", withToken(() => " ")],
      ["a token that is no text", "auth.token", withToken(() => ({ private: 1 }))],
      ["a token that is a function", "auth.token", withToken(() => () => "private")],
      ["a token of two lines", "auth.token", withToken(() => "private\nvalue")],
      ["a long token", "auth.token", withToken(() => LONG)],
      ["no headers", "auth.headers", withHeaders(() => undefined)],
      ["empty headers", "auth.headers", withHeaders(() => ({}))],
      ["a header that is not set", "auth.headers", withHeaders(() => ({ "X-Key": undefined }))],
      [
        "a Headers object with a value that is not set",
        "auth.headers",
        withHeaders(() => new Headers({ "X-Key": undefined! })),
      ],
      ["a header of two lines", "auth.headers", withHeaders(() => ({ "X-Key": "private\nvalue" }))],
      [
        "too many headers",
        "auth.headers",
        withHeaders(() => Array.from({ length: 65 }, (_, index) => [`X-${index}`, "private"])),
      ],
      [
        "no URL",
        "transport.url",
        { id: "docs", transport: { type: "http", url: () => undefined } } as never,
      ],
    ] as [string, string, AgentMcpServerConfig][]
  ) {
    it(`refuses ${name} from a function by name`, async () => {
      const { seen, outcome } = await list(await loadStandIn(define([server])));
      assertEquals(seen, []);
      assertEquals(
        outcome.includes(`The ${field} function of MCP server "docs" gave a value that is not`),
        true,
        outcome,
      );
      assertEquals(outcome.includes("private"), false);
    });
  }

  for (const url of ["file:///etc/hosts", "https://name:private@docs.example.test/mcp", "docs"]) {
    it(`refuses the URL ${url} as one process does`, async () => {
      const authored = define([{ id: "docs", transport: { type: "http", url: () => url } }]);
      const expected = await list(authored);
      assertEquals(expected.seen, []);
      assertEquals(await list(await loadStandIn(authored)), expected);
    });
  }

  it("goes on without a server whose function fails, and repeats no error of it", async () => {
    const authored = define([
      withToken(() => Promise.reject(new Error("no access with private-value"))),
    ]);
    const standIn = await loadStandIn(authored);
    const logged: LogEntry[] = [];
    for (const target of [authored, standIn]) {
      logged.length = 0;
      const unsubscribe = __subscribeLogRecordEmitter((entry) => logged.push(entry));
      const model = scriptedModel([{ text: "done" }], { modelId: "mcp/model" });
      registerModelProvider("mcp", () => model);
      const answer = await withMockHostTransport(serve([]), () => target.generate({ input: "Go" }))
        .finally(unsubscribe);
      assertEquals([answer.text, model.toolNames(0)], ["done", []]);
    }
    // The log of the run in the worker names the function that failed.
    for (const text of [JSON.stringify(logged), (await list(standIn)).outcome]) {
      assertEquals(text.includes("The auth.token function of MCP server"), true, text);
      assertEquals(text.includes("private-value"), false);
    }
  });

  it("does not take the function of another server", async () => {
    const standIn = await loadStandIn(
      define([withToken(() => "synthetic")]),
      [],
      define([withToken(() => "private-value", "other")]),
    );
    const { seen, outcome } = await list(standIn);
    assertEquals(seen, []);
    assertEquals(outcome.includes("is not there when it is called"), true, outcome);
  });

  it("does not call the server with an answer the worker made up", async () => {
    const value = { value: "a" };
    for (
      const output of [
        value,
        null,
        { answers: [] },
        { answers: [value, value] },
        { answers: [{ ...value, more: true }] },
        { answers: [{ value: 1 }] },
      ]
    ) {
      const loaded = await loadWorkerAgentModule((work) =>
        Promise.resolve(
          work.op === "describe-module"
            ? {
              items: [{
                kind: "agent",
                exportNames: ["default"],
                config: {
                  id: "worker-mcp-agent",
                  system: "Start.",
                  skills: false,
                  mcpServers: [withToken({ function: true })],
                },
                systemFunction: false,
                inlineTools: {},
                unsupported: [],
              }],
            }
            : output,
        )
      );
      const { seen, outcome } = await list(loaded.default as Agent);
      assertEquals([seen, outcome.includes("not set or not valid")], [[], true]);
    }
  });

  it("passes the cancellation of the run to a function", async () => {
    const cancel = new AbortController();
    const called = Promise.withResolvers<void>();
    const standIn = await loadStandIn(define([
      withToken((context?: { signal?: AbortSignal }) =>
        new Promise((_, reject) => {
          context?.signal?.addEventListener("abort", () => reject(new Error("stopped")));
          called.resolve();
        })
      ),
    ]));
    const [source] = getRuntimeRemoteToolSources(standIn.config)!;
    const listing = source!.listTools({ signal: cancel.signal });
    await called.promise;
    cancel.abort();
    await assertRejects(() => listing, Error, "failed");
  });
});
