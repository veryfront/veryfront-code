/**
 * Agent middleware under `WORKER_ISOLATION_AGENTS`.
 *
 * The middleware runs in a real project worker for the whole turn, while the
 * server runs the model and other workers run the tools.
 */
import "#veryfront/schemas/_test-setup.ts";
import { checkProjectProcess, fixtureCredential } from "./runner-inputs.fixture.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterAll, afterEach, beforeEach, describe, it as bddIt } from "#veryfront/testing/bdd.ts";
import type { Agent } from "#veryfront/agent/types.ts";
import { assertWorkerAgentSupported } from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";
import { generateAgentRequest, streamAgentRequest } from "#veryfront/agent/factory.ts";
import {
  scriptedModel,
  type ScriptedTurnScript,
} from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { fromFileUrl } from "#veryfront/compat/path";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { exists } from "#veryfront/platform/compat/fs.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { registerModelProvider } from "#veryfront/provider";
import { __setProjectBuildLimiterForTests } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { ProjectWorker } from "#veryfront/security/sandbox/project-worker.ts";
import {
  __resetPoolForTests,
  __setWorkerPoolForTests,
  WorkerPool,
} from "#veryfront/security/sandbox/worker-pool.ts";
import {
  clearProjectDiscoveryCacheForProject,
  ensureProjectDiscovery,
} from "#veryfront/server/handlers/request/api/project-discovery.ts";
import { runWithTrustedProjectEnv } from "#veryfront/server/project-env/storage.ts";
import type { HandlerContext } from "#veryfront/types";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";

function it(name: string, fn: () => Promise<void>): void {
  // Project workers are Deno Workers.
  bddIt(name, { ignore: !isDeno }, fn);
}

const PROJECT_DIR = "/test/isolated-agent-middleware";
const PROJECTS = ["isolated-middleware-one", "isolated-middleware-two"] as const;
const REPOSITORY_ROOT = fromFileUrl(new URL("../../../", import.meta.url)).replace(/\/$/, "");

const agentSource = (id: string, middleware: string, settings = "") => `
  import { agent } from "veryfront/agent";
  globalThis.__vfProjectCodeRan = true;
  let turns = 0;
  export default agent({
    id: ${JSON.stringify(id)},
    model: "isolated-middleware/scripted",
    system: "Agent ${id}.",
    skills: false,
    maxSteps: 4,
    ${settings}
    middleware: ${middleware},
  });
`;

const LOOKUP = `
  import { tool } from "veryfront/tool";
  import { defineSchema } from "veryfront/schemas";
  export default tool({
    id: "lookup",
    description: "Looks up",
    inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
    execute: async ({ query }) => "found " + query,
  });
`;

/** Adds who asked to the input, and the turn's number in this process to the answer. */
const COUNTING = `[async (context, next) => {
  const turn = ++turns;
  const user = context.data.userId;
  context.input = [...context.input, {
    id: "added", role: "user", parts: [{ type: "text", text: "asked by " + user }],
  }];
  const response = await next();
  const results = response.toolCalls.map((call) => call.result).join();
  return { ...response, text: [user, turn, results, response.text].join("|") };
}]`;

function createContext(files: Record<string, string>, projectId: string): HandlerContext {
  const adapter = createMockAdapter();
  for (const [path, source] of Object.entries(files)) {
    adapter.fs.files.set(`${PROJECT_DIR}/${path}`, source);
  }
  return {
    projectDir: PROJECT_DIR,
    projectId,
    projectSlug: projectId,
    resolvedEnvironment: "preview",
    requestContext: { slug: projectId, branch: "main", mode: "preview", token: "" },
    adapter,
    securityConfig: null,
    isLocalProject: false,
    // Marks a server that many projects share.
    prepareHostedConfigContext: () => Promise.reject(new Error("must not be called")),
  } as unknown as HandlerContext;
}

function inRun<T>(fn: () => Promise<T>, projectId: string = PROJECTS[0]): Promise<T> {
  return runWithCacheKeyContext(
    { projectId, mode: "preview", versionId: "main" },
    () =>
      runWithExactSourceIntegrationPolicy(
        normalizeSourceIntegrationPolicy({ allow: {} }),
        () => runWithTrustedProjectEnv({}, { projectId, projectSlug: projectId }, fn),
      ),
  );
}

async function discoverAgent(
  id: string,
  files: Record<string, string>,
  projectId: string = PROJECTS[0],
): Promise<Agent> {
  const { agents } = await inRun(
    () => ensureProjectDiscovery(createContext(files, projectId)),
    projectId,
  );
  const found = agents.get(id)!;
  assertWorkerAgentSupported(found);
  return found;
}

const workers: ProjectWorker[] = [];

/** A source run also needs the framework's source, which a compiled worker embeds. */
async function useWorkers(
  limits: ConstructorParameters<typeof WorkerPool>[0] = {},
): Promise<void> {
  await __resetPoolForTests();
  workers.length = 0;
  const candidates = ["src", "extensions", "node_modules", "npm/node_modules"]
    .map((dir) => `${REPOSITORY_ROOT}/${dir}`);
  const present = await Promise.all(candidates.map((root) => exists(root)));
  const frameworkRoots = candidates.filter((_, index) => present[index]);
  __setWorkerPoolForTests(
    new WorkerPool(limits, {
      createWorker: (options) => {
        const { read } = options.permissions;
        const worker = new ProjectWorker({
          ...options,
          permissions: {
            ...options.permissions,
            read: [...(Array.isArray(read) ? read : []), ...frameworkRoots],
          },
        });
        workers.push(worker);
        return worker;
      },
    }),
  );
}

function script(...turns: ScriptedTurnScript[]) {
  const model = scriptedModel(turns, {
    modelId: "isolated-middleware/scripted",
    repeatLastTurn: true,
  });
  registerModelProvider("isolated-middleware", () => model);
  return model;
}

/** Calls the tool once in each turn, whichever turns run at the same time. */
function scriptToolTurns() {
  return script(({ prompt }) => {
    const text = JSON.stringify(prompt);
    const user = /asked by (user-[a-z])/.exec(text)?.[1] ?? "nobody";
    return text.includes("found ")
      ? { text: `answer for ${user}` }
      : { toolCalls: [{ id: `call-${user}`, name: "lookup", input: { query: user } }] };
  });
}

const PASS = `[(_context, next) => next()]`;

describe("agent middleware in the project worker", () => {
  beforeEach(async () => {
    setEnv("WORKER_ISOLATION_ENABLED", "1");
    setEnv("WORKER_ISOLATION_AGENTS", "1");
    await useWorkers({ maxPoolSize: 5 });
  });

  afterEach(async () => {
    deleteEnv("WORKER_ISOLATION_ENABLED");
    deleteEnv("WORKER_ISOLATION_AGENTS");
    for (const projectId of PROJECTS) clearProjectDiscoveryCacheForProject(projectId);
    await __resetPoolForTests();
    const ran = (globalThis as Record<string, unknown>).__vfProjectCodeRan;
    assertEquals(ran, undefined, "project code ran in the server");
  });

  afterAll(async () => {
    __setProjectBuildLimiterForTests(undefined)?.close();
    await stopEsbuild();
  });

  const counting = {
    "agents/counter.ts": agentSource("counter", COUNTING, "tools: { lookup: true },"),
    "tools/lookup.ts": LOOKUP,
  };

  it("runs turns of two projects with tool calls at the same time, and keeps them apart", async () => {
    const authToken = fixtureCredential();
    // A run with a credential asks the platform which integration tools it has.
    const noTools = () => Promise.resolve(Response.json({ tools: [] }));
    const run = async () => {
      const one = await discoverAgent("counter", counting);
      const two = await discoverAgent("counter", counting, PROJECTS[1]);
      scriptToolTurns();
      const ask = (target: Agent, userId: string, projectId: string) =>
        inRun(async () => {
          const context = { userId, projectId, authToken };
          return (await generateAgentRequest(target, { input: "Go", context })).text;
        }, projectId);
      const answers = await Promise.all([
        ask(one, "user-a", PROJECTS[0]),
        ask(one, "user-b", PROJECTS[0]),
        ask(two, "user-c", PROJECTS[1]),
      ]);
      const parts = answers.map((answer) => answer.split("|"));
      assertEquals(
        parts.map(([user, _turn, found, answer]) => [user, found, answer]),
        ["user-a", "user-b", "user-c"].map((user) => [user, `found ${user}`, `answer for ${user}`]),
      );
      // Turns of one project share the state of their middleware. Other projects do not.
      assertEquals([parts[0]![1], parts[1]![1]].sort(), ["1", "2"]);
      assertEquals(parts[2]![1], "1");
      assertEquals((await ask(one, "user-d", PROJECTS[0])).split("|")[1], "3");
    };
    await checkProjectProcess(
      { authToken },
      ["asked by user-a"],
      () => withMockFetch(noTools, run),
    );
  });

  it("gives middleware the platform APIs with the credential of its run", async () => {
    const opener = await discoverAgent("opener", {
      "agents/opener.ts": agentSource(
        "opener",
        `[async (_context, next) => {
          const { Sandbox } = await import("veryfront/sandbox");
          const { id } = await Sandbox.create();
          return { ...await next(), text: id };
        }]`,
      ),
    });
    script({ text: "done" });
    const requests: string[] = [];
    const respond = (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (!pathname.endsWith("/sandboxes")) return Promise.resolve(Response.json({ tools: [] }));
      requests.push(`${request.method} ${request.headers.get("authorization")}`);
      return Promise.resolve(
        Response.json({ id: "sandbox-1", status: "running", endpoint: "" }),
      );
    };
    const open = (context: Record<string, unknown>) =>
      withMockFetch(
        respond,
        () => inRun(() => generateAgentRequest(opener, { input: "Go", context })),
      );
    assertEquals((await open({ authToken: "run-token" })).text, "sandbox-1");
    await assertRejects(() => open({}), Error, "no credential");
    assertEquals(requests, ["POST Bearer run-token"]);
  });

  it("finishes as many turns at once as a project may have, each with a tool call", async () => {
    const counter = await discoverAgent("counter", counting);
    scriptToolTurns();
    const users = [..."abcdefgh"].map((letter) => `user-${letter}`);
    const answers = await Promise.all(
      users.map((userId) =>
        inRun(() => generateAgentRequest(counter, { input: "Go", context: { userId } }))
      ),
    );
    assertEquals(
      answers.map(({ text }) => text.split("|").at(-1)),
      users.map((user) => `answer for ${user}`),
    );
  });

  it("streams a turn with a tool call", async () => {
    const counter = await discoverAgent("counter", counting);
    scriptToolTurns();
    const text = await inRun(async () => {
      const context = { userId: "user-a" };
      const stream = await streamAgentRequest(counter, { input: "Go", context });
      return await stream.toDataStreamResponse().text();
    });
    assertStringIncludes(text, "found user-a");
    assertStringIncludes(text, "answer for");
  });

  it("runs an agent and its delegate, each with middleware", async () => {
    const wrap = (name: string) =>
      `[async (_context, next) => {
        const response = await next();
        return { ...response, text: "${name}(" + response.text + ")" };
      }]`;
    const lead = await discoverAgent("lead", {
      "agents/lead.ts": agentSource("lead", wrap("lead"), `delegates: ["helper"],`),
      "agents/helper.ts": agentSource("helper", wrap("helper")),
    });
    const model = script(({ prompt }) => {
      const text = JSON.stringify(prompt);
      if (text.includes("Agent helper.")) return { text: "helped" };
      return text.includes("helper(helped)") ? { text: "done" } : {
        toolCalls: [{ id: "call-1", name: "agent_helper", input: { input: "Help" } }],
      };
    });
    const { text } = await inRun(() => generateAgentRequest(lead, { input: "Go" }));
    assertEquals([text, model.callCount], ["lead(done)", 3]);
  });

  it("ends a turn that finds no free place with a clear error, and runs none of it", async () => {
    await useWorkers({ maxPoolSize: 5, maxActiveRequestsPerProject: 1, queueTimeoutMs: 300 });
    const waiter = await discoverAgent("waiter", {
      "agents/waiter.ts": agentSource("waiter", PASS),
    });
    const started = Promise.withResolvers<void>();
    const model = script(() => {
      started.resolve();
      return { hangUntilAbort: true };
    });
    const cancel = new AbortController();
    const first = inRun(() => waiter.generate({ input: "Go", signal: cancel.signal }));
    await started.promise;
    const error = await assertRejects(() => inRun(() => waiter.generate({ input: "Go" })));
    assertEquals((error as { slug?: string }).slug, "service-overloaded");
    assertEquals(model.callCount, 1);
    cancel.abort(new Error("cancelled by the caller"));
    await assertRejects(() => first, Error, "cancelled by the caller");
  });

  it("ends a turn whose worker is lost, without a second tool call", async () => {
    const counter = await discoverAgent("counter", counting);
    let toolTurns = 0;
    const model = script(({ prompt }) => {
      if (!JSON.stringify(prompt).includes("found ")) {
        toolTurns++;
        return { toolCalls: [{ id: "call-1", name: "lookup", input: { query: "a" } }] };
      }
      // The tool has run, and only the middleware still waits in a worker.
      for (const worker of workers) worker.terminate();
      return { hangUntilAbort: true };
    });
    const error = await assertRejects(() =>
      inRun(() => counter.generate({ input: "Go", context: { userId: "user-a" } }))
    );
    assertStringIncludes((error as { detail: string }).detail, "so it was not repeated");
    assertEquals([toolTurns, model.callCount], [1, 2]);
    // The next turn gets a new worker.
    scriptToolTurns();
    const next = await inRun(() =>
      counter.generate({ input: "Go", context: { userId: "user-b" } })
    );
    assertStringIncludes(next.text, "answer for user-b");
  });

  // A process reports its CPU time, so a loop with pauses is found too. Without one, only code
  // that never gives way is.
  for (
    const { name, loop, inPlace } of [
      {
        name: "process",
        loop: `const end = (at) => { while (performance.now() < at); };
          while (true) {
            end(performance.now() + 20);
            await new Promise((resolve) => setTimeout(resolve, 30));
          }`,
        inPlace: (work: () => Promise<void>) => checkProjectProcess({}, [], work),
      },
      {
        name: "thread",
        loop: "while (true);",
        inPlace: (work: () => Promise<void>) => work(),
      },
    ]
  ) {
    it(`stops a ${name} that computes while its turns only wait for the model`, async () => {
      await inPlace(async () => {
        const busy = await discoverAgent("busy", {
          "agents/busy.ts": agentSource(
            "busy",
            `[async (context, next) => {
              const response = next();
              if (context.data.userId !== "user-a") return await response;
              await new Promise((resolve) => setTimeout(resolve, 200));
              ${loop}
            }]`,
          ),
        });
        const model = script({ hangUntilAbort: true });
        const ask = (userId: string) =>
          inRun(() => busy.generate({ input: "Go", context: { userId } }));
        for (const result of await Promise.allSettled([ask("user-a"), ask("user-b")])) {
          const { detail } = (result as PromiseRejectedResult).reason as { detail: string };
          assertStringIncludes(detail, "kept computing");
          assertStringIncludes(detail, "so it was not repeated");
        }
        assert(model.calls.every(({ abortSignal }) => abortSignal!.aborted));
      });
    });
  }

  it("keeps the answer of middleware that does not wait for the model", async () => {
    const hasty = await discoverAgent("hasty", {
      "agents/hasty.ts": agentSource(
        "hasty",
        `[(_context, next) => Promise.race([
          next(),
          new Promise((resolve) => setTimeout(() => resolve({
            text: "fallback", messages: [], toolCalls: [], status: "completed",
          }), 200)),
        ])]`,
      ),
    });
    const model = script({ hangUntilAbort: true });
    const { text } = await inRun(() => hasty.generate({ input: "Go" }));
    assertEquals(text, "fallback");
    assert(model.calls.every(({ abortSignal }) => abortSignal!.aborted));
  });

  it("ends middleware that hangs when its run is cancelled", async () => {
    const stuck = await discoverAgent("stuck", {
      "agents/stuck.ts": agentSource("stuck", `[() => { while (true); }]`),
    });
    const model = script({ text: "not reached" });
    const cancel = new AbortController();
    const started = performance.now();
    const timer = setTimeout(() => cancel.abort(new Error("cancelled by the caller")), 2_000);
    try {
      await assertRejects(
        () => inRun(() => stuck.generate({ input: "Go", signal: cancel.signal })),
        Error,
        "cancelled by the caller",
      );
    } finally {
      clearTimeout(timer);
    }
    assert(performance.now() - started < 30_000);
    assertEquals(model.callCount, 0);
  });
});
