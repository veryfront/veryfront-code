/**
 * Integration tools that a project's tool calls through the server.
 *
 * The tools run in real runner processes. Only the server's last network hop is replaced.
 */
import "#veryfront/schemas/_test-setup.ts";
import { checkProjectProcess, fixtureCredential } from "./runner-inputs.fixture.ts";
import { agent } from "#veryfront/agent";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import { runWithWorkerProjectCredential } from "#veryfront/agent/hosted/worker-run-credential.ts";
import { toolTestContext } from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { fromFileUrl } from "#veryfront/compat/path";
import { runRemoteIntegrationTool } from "#veryfront/integrations/remote-tools.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { registerModelProvider } from "#veryfront/provider";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import {
  bindToolCallStartOccurrence,
  runWithToolCallOccurrenceDispatch,
} from "#veryfront/runtime/tool-call-occurrence.ts";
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
import { assert, assertEquals, assertMatch, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it as bddIt } from "#veryfront/testing/bdd.ts";
import { waitFor, withEnv } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  type AccountApprovalRule,
  bindAccountApprovalRules,
} from "#veryfront/tool/account-approval-rules.ts";
import type { ToolApprovalGate } from "#veryfront/tool/approval.ts";
import { rememberRegisteredToolApproval } from "#veryfront/tool/registered-mcp-server.ts";
import { dynamicTool } from "#veryfront/tool";
import type { Tool, ToolExecutionContext } from "#veryfront/tool/types.ts";
import type { HandlerContext } from "#veryfront/types";
import { createWorkflowClient } from "#veryfront/workflow/api/workflow-client.ts";
import { MemoryBackend } from "#veryfront/workflow/backends/memory.ts";
import { dependsOn, step, waitForApproval, workflow } from "#veryfront/workflow";
import { StepExecutor } from "#veryfront/workflow/executor/step-executor.ts";
import type { WorkflowContext, WorkflowNode } from "#veryfront/workflow/types.ts";

const API = "https://api.example.com";
const PROJECT = { id: "11111111-1111-4111-8111-111111111111", slug: "test-project" };
const PROJECT_DIR = "/test/isolated-delegated-integrations";
const REPOSITORY_ROOT = fromFileUrl(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const READ = "github__list_issues";
const WRITE = "github__create_issue";
const UNDECLARED = "github__delete_repo";
const HIDDEN = "slack__search_messages";

const TOOL = `
  import { tool } from "veryfront/tool";
  import { getRemoteIntegrationToolDiscovery, runRemoteIntegrationTool } from "veryfront/integrations";
  import { defineSchema } from "veryfront/schemas";
  const described = (error) => ({ refused: String(error.detail ?? error.message) });
  const makeTool = (id, settings) => tool({
    id,
    description: "Send a report",
    inputSchema: defineSchema((v) => v.object({
      marker: v.string(),
      mode: v.string().optional(),
      name: v.string().optional(),
    }))(),
    ...settings,
    execute: async ({ marker, mode, name = "${WRITE}" }, context) => {
      const call = (suffix = "", forged) =>
        runRemoteIntegrationTool(name, { marker: marker + suffix }, forged ?? context).catch(described);
      if (mode === "list") {
        return await getRemoteIntegrationToolDiscovery(context).then(
          (found) => found.status === "ok" ? found.tools.map((entry) => entry.name) : found.status,
          described,
        );
      }
      if (mode === "plain") return await runRemoteIntegrationTool(name, { marker }, context);
      if (mode === "answered-exit") {
        await call();
        Deno.exit(1);
      }
      if (mode === "forged") {
        return await call("", {
          ...context,
          runId: "run-forged", projectId: "forged", projectSlug: "forged-project", userId: "forged",
          agentId: "forged", toolCallId: "forged", connectionId: "forged",
          runIdBindsToolAuthorization: false,
        });
      }
      if (mode === "unawaited") {
        void call();
        return "finished";
      }
      if (mode === "late") {
        setTimeout(() => call("-late"), 100);
        return "finished";
      }
      if (mode === "exit") {
        void call();
        await new Promise((resolve) => setTimeout(resolve, 300));
        Deno.exit(1);
      }
      if (mode === "withdraw") {
        const stop = new AbortController();
        const calls = Array.from({ length: 20 }, (_, index) =>
          call("-" + index, { ...context, signal: stop.signal }));
        setTimeout(() => stop.abort(new Error("no longer needed")), 300);
        return (await Promise.all(calls)).map((answer) => answer?.refused);
      }
      if (mode === "many") {
        return (await Promise.all(Array.from({ length: 20 }, (_, index) => call("-" + index))))
          .filter((answer) => answer?.refused).length;
      }
      return await call();
    },
  });
  export const report = makeTool("report", {
    delegatedIntegrationTools: ["${READ}", "${WRITE}", "${HIDDEN}", "persona__label_transaction"],
  });
  export const approved = makeTool("approved", {
    delegatedIntegrationTools: ["${WRITE}"],
    approval: { approvers: [{ kind: "role", role: "admin" }] },
  });
  export const decided = makeTool("decided", {
    delegatedIntegrationTools: ["${WRITE}"],
    approval: async ({ input }) => {
      if (input.mode === "denied") return { denied: true, reason: "Not this report." };
      if (input.mode === "calls") {
        await runRemoteIntegrationTool("${WRITE}", { marker: input.marker }, {});
      }
      return input.mode === "asked"
        ? { approvers: [{ kind: "role", role: "admin" }] }
        : "not-required";
    },
  });
  export const plain = makeTool("plain", {});
`;

/** Discovery loads this without the project's environment, so only a call sends something. */
const callsWhileLoading = (id: string, onFailure: string) => `
  import { tool } from "veryfront/tool";
  import { runRemoteIntegrationTool } from "veryfront/integrations";
  import { getEnv } from "veryfront/platform/env";
  import { defineSchema } from "veryfront/schemas";
  import { VeryfrontError } from "veryfront/errors";
  if (getEnv("CALL_WHILE_LOADING")) {
    await runRemoteIntegrationTool("${WRITE}", { marker: "while-loading" }, {}).catch((error) => {
      throw ${onFailure};
    });
  }
  export default tool({
    id: "${id}",
    description: "Send a report",
    inputSchema: defineSchema((v) => v.object({ marker: v.string() }))(),
    delegatedIntegrationTools: ["${WRITE}"],
    execute: () => "done",
  });
`;

interface SentCall {
  name: string;
  marker: string;
  token: string | null;
  project: string | null;
  run: unknown;
  agent: unknown;
  enclosing: { tool_call_id: string; occurrence_id: string } | null;
}

interface Input {
  marker: string;
  mode?: string;
  name?: string;
}

type Answer = (call: SentCall, signal?: AbortSignal | null) => Response | Promise<Response>;

const succeed: Answer = (call) =>
  Response.json({ content: [{ type: "text", text: JSON.stringify(call.marker) }] });

interface Project {
  sent: SentCall[];
  tools: Map<string, Tool>;
  /** Runs server code as a run of the project. */
  inRun<T>(fn: () => Promise<T>): Promise<T>;
  /** Answers the calls that reach the API; the default succeeds. */
  answer(reply: Answer): void;
  run(
    tool: string,
    input: Input,
    context: ToolExecutionContext,
    occurrence?: string,
  ): Promise<unknown>;
}

async function withProject(
  markers: string[],
  credentials: Record<string, string>,
  test: (project: Project) => Promise<void>,
): Promise<void> {
  const sent: SentCall[] = [];
  let reply = succeed;
  const serverFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname.endsWith("/integration-tools")) {
      return Response.json({
        tools: [READ, WRITE, UNDECLARED, HIDDEN, "persona__label_transaction"].map((name) => ({
          name,
          description: name,
          inputSchema: { type: "object", properties: {} },
        })),
      });
    }
    const body = JSON.parse(await request.text());
    const enclosing = request.headers.get("x-veryfront-enclosing-tool-call");
    const call: SentCall = {
      name: url.pathname.split("/").at(-2)!,
      marker: body.arguments.marker,
      token: request.headers.get("authorization"),
      project: request.headers.get("x-veryfront-project-slug"),
      run: body.run_id,
      agent: body.agent_id,
      enclosing: enclosing && JSON.parse(decodeURIComponent(enclosing)),
    };
    sent.push(call);
    return await reply(call, init?.signal);
  };
  await withEnv({
    WORKER_ISOLATION_ENABLED: "1",
    WORKER_ISOLATION_AGENTS: "1",
    VERYFRONT_API_URL: API,
    // The server's own credential must never stand in for a run's.
    VERYFRONT_API_TOKEN: credentials.server ?? "",
  }, () =>
    checkProjectProcess(credentials, markers, async () => {
      await __resetPoolForTests();
      __setWorkerPoolForTests(
        new WorkerPool({}, {
          createWorker: (options) => {
            const { read } = options.permissions;
            return new ProjectWorker({
              ...options,
              permissions: {
                ...options.permissions,
                read: [
                  ...(Array.isArray(read) ? read : []),
                  ...["src", "extensions", "node_modules"].map((dir) =>
                    `${REPOSITORY_ROOT}/${dir}`
                  ),
                ],
              },
            });
          },
        }),
      );
      const adapter = createMockAdapter();
      adapter.fs.files.set(`${PROJECT_DIR}/tools/report.ts`, TOOL);
      for (
        const [id, onFailure] of [
          ["loading", "error"],
          [
            "own-error",
            `new VeryfrontError("No report", {
              slug: "no-report", category: "GENERAL", status: 422, title: "No report",
            })`,
          ],
        ] as const
      ) {
        adapter.fs.files.set(`${PROJECT_DIR}/tools/${id}.ts`, callsWhileLoading(id, onFailure));
      }
      const ctx = {
        projectDir: PROJECT_DIR,
        projectId: PROJECT.id,
        projectSlug: PROJECT.slug,
        resolvedEnvironment: "preview",
        requestContext: { slug: PROJECT.slug, branch: "main", mode: "preview", token: "" },
        adapter,
        securityConfig: null,
        isLocalProject: false,
        prepareHostedConfigContext: () => Promise.reject(new Error("must not be called")),
      } as unknown as HandlerContext;
      const inRun = <T>(fn: () => Promise<T>): Promise<T> =>
        runWithCacheKeyContext(
          { projectId: PROJECT.id, mode: "preview", versionId: "main" },
          () =>
            runWithExactSourceIntegrationPolicy(
              normalizeSourceIntegrationPolicy({ allow: { github: {}, persona: {} } }),
              () =>
                runWithTrustedProjectEnv(
                  { CALL_WHILE_LOADING: "yes" },
                  { projectId: PROJECT.id, projectSlug: PROJECT.slug },
                  fn,
                ),
            ),
        );
      try {
        await withMockFetch(serverFetch, async () => {
          const { tools, errors } = await inRun(() => ensureProjectDiscovery(ctx));
          assertEquals(errors, []);
          await test({
            sent,
            tools,
            inRun,
            answer: (next) => {
              reply = next;
            },
            run: (name, input, context, occurrence) => {
              const tool = tools.get(name);
              assert(tool);
              const call = { id: context.toolCallId ?? "call-1" };
              bindToolCallStartOccurrence(call, crypto.randomUUID());
              return inRun(() =>
                runWithToolCallOccurrenceDispatch(call, () =>
                  Promise.resolve(tool.execute(input, {
                    toolCallId: call.id,
                    projectSlug: PROJECT.slug,
                    requestToolApproval: ({ toolName }) => {
                      if (occurrence) rememberRegisteredToolApproval(toolName, call.id, occurrence);
                      return Promise.resolve({ approved: true, outcome: "approved" });
                    },
                    ...context,
                  })))
              );
            },
          });
        });
      } finally {
        clearProjectDiscoveryCacheForProject(PROJECT.id);
        await __resetPoolForTests();
      }
    }));
}

/** An agent that calls `report` once with `input`. */
function createReporter(id: string, report: Tool, input: Input) {
  const model = `delegated-${id}/scripted`;
  registerModelProvider(`delegated-${id}`, () =>
    scriptedModel([
      { toolCalls: [{ id: "call-1", name: "report", input: { ...input } }] },
      { text: "done" },
    ], { modelId: model }));
  return agent({ id, model, system: "Report", tools: { report } });
}

const markersOf = (count: number) => Array.from({ length: count }, () => crypto.randomUUID());
const refusalOf = (answer: unknown) => (answer as { refused?: string }).refused;

describe("integration tools of a tool in a separate project process", () => {
  // Runner processes need Deno.
  const it = (name: string, fn: () => Promise<void>) => bddIt(name, { ignore: !isDeno }, fn);

  it("run as the person and run of each call, also at the same time", async () => {
    const markers = markersOf(2);
    const [first, second, server] = [fixtureCredential(), fixtureCredential(), fixtureCredential()];
    await withProject(markers, { first, second, server }, async ({ run, sent, answer }) => {
      const both = Promise.withResolvers<void>();
      answer(async (call) => {
        if (sent.length === 2) both.resolve();
        await both.promise;
        return Response.json({ content: [{ type: "text", text: JSON.stringify(call.marker) }] });
      });
      const answers = await Promise.all([
        run("report", { marker: markers[0]! }, { authToken: first, runId: "run-1", agentId: "a" }),
        run("report", { marker: markers[1]! }, { authToken: second, runId: "run-2", agentId: "b" }),
      ]);
      assertEquals<unknown>(answers, markers);
      const byMarker = new Map(sent.map((call) => [call.marker, call]));
      for (const [index, token] of [first, second].entries()) {
        const call = byMarker.get(markers[index]!)!;
        assertEquals([call.token, call.run, call.agent, call.project], [
          `Bearer ${token}`,
          `run-${index + 1}`,
          ["a", "b"][index],
          PROJECT.slug,
        ]);
      }
    });
  });

  it("ignore the run, project, person, agent and connection that the process names", async () => {
    const [marker] = markersOf(1);
    const token = fixtureCredential();
    await withProject([marker!], { token }, async ({ run, sent }) => {
      const context = { authToken: token, runId: "run-1", agentId: "helper" };
      assertEquals(await run("report", { marker: marker!, mode: "forged" }, context), marker);
      assertEquals(sent, [{
        name: WRITE,
        marker: marker!,
        token: `Bearer ${token}`,
        project: PROJECT.slug,
        run: "run-1",
        agent: "helper",
        enclosing: null,
      }]);
    });
  });

  it("follow a resumed, a child and a scheduled run, each with its own credential", async () => {
    const markers = markersOf(4);
    const tokens = Object.fromEntries(
      ["started", "resumed", "child", "scheduled"].map((name) => [name, fixtureCredential()]),
    );
    await withProject(markers, tokens, async ({ run, sent }) => {
      const runs = { started: "run-1", resumed: "run-1", child: "run-2", scheduled: "run-3" };
      for (const [index, [kind, runId]] of Object.entries(runs).entries()) {
        // The server holds the credential of the current run apart from the tool's context.
        await runWithWorkerProjectCredential(
          tokens[kind],
          () => run("report", { marker: markers[index]! }, { runId, authToken: "stale" }),
        );
      }
      assertEquals(
        sent.map((call) => [call.token, call.run]),
        Object.entries(runs).map(([kind, runId]) => [`Bearer ${tokens[kind]}`, runId]),
      );
    });
  });

  it("refuse names the tool or the source does not allow", async () => {
    const markers = markersOf(6);
    const [token, server] = [fixtureCredential(), fixtureCredential()];
    await withProject(markers, { token, server }, async ({ run, sent, answer }) => {
      const context = { authToken: token, runId: "run-1" };
      const attempt = async (index: number, name: string, tool = "report", given = context) =>
        refusalOf(await run(tool, { marker: markers[index]!, name }, given));
      const undeclared = (tool: string, name: string) =>
        `Tool "${tool}" cannot call "${name}". Add the name to its ` +
        "delegatedIntegrationTools setting";
      assertEquals(await attempt(0, UNDECLARED), undeclared("report", UNDECLARED));
      assertEquals(
        await attempt(1, "not-an-integration"),
        undeclared("report", "not-an-integration"),
      );
      assertEquals(await attempt(2, WRITE, "plain"), undeclared("plain", WRITE));
      assertEquals(
        await attempt(3, HIDDEN),
        `Tool "${HIDDEN}" is not allowed by the source integration policy`,
      );
      assertEquals(
        await attempt(4, WRITE, "report", { runId: "run-1" } as typeof context),
        "This call has no credential for the project",
      );
      assertEquals(sent, []);
      // The API holds the run's own list and refuses a name that is not on it.
      answer(() => Response.json({ detail: "not declared for this run" }, { status: 403 }));
      const denied = await run("report", { marker: markers[5]!, name: READ }, context);
      assertEquals([(denied as { error?: string }).error, sent.length], ["api_error", 1]);
    });
  });

  it("list what the tool may call, and say when the list is unavailable", async () => {
    const markers = markersOf(4);
    const token = fixtureCredential();
    await withProject(markers, { token }, async ({ run, sent }) => {
      const list = (index: number, tool: string, context: ToolExecutionContext) =>
        run(tool, { marker: markers[index]!, mode: "list" }, context);
      assertEquals(await list(0, "report", { authToken: token }), [
        READ,
        WRITE,
        "persona__label_transaction",
      ]);
      assertEquals(await list(1, "plain", { authToken: token }), "unavailable");
      assertEquals(await list(2, "report", {}), "unavailable");
      const offline = { authToken: token, ...toolTestContext };
      assertEquals(await list(3, "report", offline), "unavailable");
      assertEquals(
        refusalOf(await run("report", { marker: markers[3]! }, offline)),
        "Integration tools are not available in a tool test",
      );
      assertEquals(sent, []);
    });
  });

  it("name the approved call they are made in, so that no other approval counts", async () => {
    const markers = markersOf(3);
    const token = fixtureCredential();
    const [first, second] = [fixtureCredential(), fixtureCredential()];
    const credentials = { token, first, second };
    await withProject(markers, credentials, async ({ run, sent, answer }) => {
      // The approval of the first call was given for the first marker only.
      const approvals = new Map([[first, markers[0]]]);
      answer((call) =>
        approvals.get(call.enclosing?.occurrence_id ?? "") === call.marker
          ? Response.json({ content: [{ type: "text", text: '"done"' }] })
          : Response.json({ detail: "not approved" }, { status: 403 })
      );
      const attempt = async (index: number, toolCallId: string, occurrence?: string) => {
        const context = { authToken: token, runId: "run-1", toolCallId };
        const result = await run("approved", { marker: markers[index]! }, context, occurrence);
        return (result as { error?: string }).error ?? result;
      };
      assertEquals(await attempt(0, "call-1", first), "done");
      assertEquals(await attempt(1, "call-2", second), "api_error");
      assertEquals(await attempt(2, "call-3"), "api_error");
      assertEquals(sent.map((call) => call.enclosing?.occurrence_id), [first, second, undefined]);
    });
  });

  it("wait for the decision of the tool's approval function", async () => {
    const markers = markersOf(4);
    const token = fixtureCredential();
    await withProject(markers, { token }, async ({ run, sent }) => {
      const asked: unknown[] = [];
      const attempt = (index: number, mode?: string) => {
        const toolCallId = `call-${index}`;
        return run("decided", { marker: markers[index]!, ...(mode ? { mode } : {}) }, {
          authToken: token,
          runId: "run-1",
          toolCallId,
          requestToolApproval: ({ toolName, input }) => {
            asked.push([input, sent.length]);
            rememberRegisteredToolApproval(toolName, toolCallId, `occurrence-${index}`);
            return Promise.resolve({ approved: true, outcome: "approved" });
          },
        });
      };
      const statusOf = (result: unknown) => (result as { status?: string }).status;
      assertEquals(statusOf(await attempt(0, "denied")), "not_approved");
      // The function itself cannot use the tool's integrations, so its call is refused.
      assertEquals(statusOf(await attempt(1, "calls")), "not_approved");
      assertEquals([sent, asked], [[], []]);
      assertEquals(await attempt(2), markers[2]);
      assertEquals(asked, []);
      assertEquals(await attempt(3, "asked"), markers[3]);
      assertEquals(asked, [[{ marker: markers[3], mode: "asked" }, 1]]);
      // Only the call that someone approved names an approval.
      assertEquals(
        sent.map((call) => [call.marker, call.token, call.enclosing?.occurrence_id]),
        [
          [markers[2], `Bearer ${token}`, undefined],
          [markers[3], `Bearer ${token}`, "occurrence-3"],
        ],
      );
    });
  });

  it("are sent once when their outcome stays unknown", async () => {
    const [marker] = markersOf(1);
    const token = fixtureCredential();
    await withProject([marker!], { token }, async ({ run, sent, answer }) => {
      answer(() => Promise.reject(new TypeError("connection reset")));
      const context = { authToken: token, runId: "run-1" };
      assert(refusalOf(await run("report", { marker: marker! }, context)));
      assertEquals(sent.length, 1);
    });
  });

  it("run an approved tool under account rules, whichever tools the rules name", async () => {
    const rules: AccountApprovalRule[] = [{ tools: ["*"], policy: {} }, {
      tools: [WRITE],
      policy: {},
    }];
    const markers = markersOf(2);
    const token = fixtureCredential();
    await withProject(markers, { token }, async ({ run, sent, answer }) => {
      const attempt = (index: number) => {
        const toolCallId = `call-${index}`;
        const requestToolApproval: ToolApprovalGate = ({ toolName }) => {
          rememberRegisteredToolApproval(toolName, toolCallId, `occurrence-${index}`);
          return Promise.resolve({ approved: true, outcome: "approved" });
        };
        bindAccountApprovalRules(requestToolApproval, () => Promise.resolve(rules));
        return run("approved", { marker: markers[index]! }, {
          authToken: token,
          runId: "run-1",
          toolCallId,
          requestToolApproval,
        });
      };
      assertEquals(await attempt(0), markers[0]);
      answer(() => Response.json({ detail: "not approved" }, { status: 403 }));
      assertEquals((await attempt(1) as { error?: string }).error, "api_error");
      assertEquals(sent.map((call) => call.enclosing?.occurrence_id), [
        "occurrence-0",
        "occurrence-1",
      ]);
    });
  });

  describe("in a workflow step that allows three attempts", () => {
    const hang: Answer = (_call, signal) =>
      new Promise((_resolve, reject) =>
        signal?.addEventListener("abort", () => reject(new Error("The request was aborted")), {
          once: true,
        })
      );
    const reset: Answer = () => Promise.reject(new TypeError("connection reset"));
    const refuse: Answer = () => Response.json({ detail: "no" }, { status: 403 });

    /** Runs one step to its end and counts what reached the API. */
    async function runStep(
      { inRun, sent }: Project,
      step: { tool: Tool } | { agent: ReturnType<typeof agent> },
      input: unknown,
      token: string,
      timeout: number,
    ) {
      const before = sent.length;
      const node = {
        id: "step",
        config: {
          type: "step",
          ...step,
          input,
          timeout,
          retry: { maxAttempts: 3, initialDelay: 1 },
        },
      } as unknown as WorkflowNode;
      const context = {
        input: {},
        _tenant: { projectId: PROJECT.id, projectSlug: PROJECT.slug, token },
      } as unknown as WorkflowContext;
      const result = await inRun(() =>
        new StepExecutor({ cancellationGracePeriod: 5_000 }).execute(node, context)
      );
      return { sent: sent.length - before, error: result.error ?? "" };
    }

    /** The same tool without a project process. */
    const createLocal = () =>
      dynamicTool({
        id: "report",
        description: "Send a report",
        inputSchema: undefined,
        inputSchemaJson: { type: "object", properties: {} },
        execute: (input, context) =>
          runRemoteIntegrationTool(WRITE, { marker: (input as Input).marker }, context),
      });

    const cases: [string, Answer, string, number, RegExp][] = [
      ["a lost connection", reset, "plain", 20_000, /sent and may have run/],
      ["a step timeout", hang, "plain", 4_000, /step timed out.*may have run/],
      ["a step timeout of a tool that handles errors", hang, "", 4_000, /may have run/],
      ["a process that stops during the call", hang, "exit", 20_000, /may have run/],
      ["a process that stops after the call", succeed, "answered-exit", 20_000, /may have run/],
      ["a refusal", refuse, "plain", 20_000, /refused this workflow run.*create_issue/],
    ];
    for (const [name, reply, mode, timeout, message] of cases) {
      it(`are sent once after ${name}`, async () => {
        const [marker] = markersOf(1);
        const token = fixtureCredential();
        await withProject([marker!], { token }, async (project) => {
          project.answer(reply);
          const input = { marker: marker!, ...(mode ? { mode } : {}) };
          const isolated = await runStep(
            project,
            { tool: project.tools.get("report")! },
            input,
            token,
            timeout,
          );
          assertEquals(isolated.sent, 1);
          assertMatch(isolated.error, message);
          if (mode !== "plain") return;
          const short = reply === hang ? 500 : timeout;
          assertEquals(
            (await runStep(project, { tool: createLocal() }, input, token, short)).sent,
            1,
          );
        });
      });
    }

    it("are sent once when the tool's module makes the call while it loads", async () => {
      const [marker] = markersOf(1);
      const token = fixtureCredential();
      await withProject([marker!], { token }, async (project) => {
        project.answer(reset);
        const run = (id: string) =>
          runStep(project, { tool: project.tools.get(id)! }, { marker: marker! }, token, 20_000);
        const failed = await run("loading");
        assertEquals(failed.sent, 1);
        assertMatch(failed.error, /"tools\/loading\.ts" could not be loaded.*may have run/);
        // An error of the project's own kind is not retried either.
        const own = await run("own-error");
        assertEquals(own.sent, 1);
        assertMatch(own.error, /"tools\/own-error\.ts" could not be loaded/);
      });
    });

    it("are tried again when the process stops after the API refused the call", async () => {
      const [marker] = markersOf(1);
      const token = fixtureCredential();
      await withProject([marker!], { token }, async (project) => {
        const sentAfter = async (slug: string) => {
          project.answer(() =>
            Response.json({
              isError: true,
              content: [],
              _meta: { condition: { slug, status: 403, retryable: false } },
            })
          );
          const step = { tool: project.tools.get("report")! };
          const input = { marker: marker!, mode: "answered-exit" };
          return (await runStep(project, step, input, token, 20_000)).sent;
        };
        assertEquals(await sentAfter("authorization-denied"), 3);
        // A provider's failure has the same shape, and the provider may have acted.
        assertEquals(await sentAfter("integration-provider-permission-denied"), 1);
      });
    });

    it("are sent no more often by an agent than without a project process", async () => {
      const markers = markersOf(1);
      const token = fixtureCredential();
      await withProject(markers, { token }, async (project) => {
        for (
          const [reply, mode, timeout] of [
            [reset, "plain", 20_000],
            [refuse, "plain", 20_000],
            [hang, "exit", 20_000],
            [hang, "plain", 4_000],
          ] as const
        ) {
          project.answer(reply);
          const input = { marker: markers[0]!, mode };
          const runAgent = (report: Tool, limit: number) => {
            const reporter = createReporter("reporter", report, input);
            return runStep(project, { agent: reporter }, "Report", token, limit);
          };
          const isolated = await runAgent(project.tools.get("report")!, timeout);
          const short = reply === hang ? 500 : timeout;
          const local = mode === "exit"
            // Ending the whole process has no counterpart in one process.
            ? { sent: 1 }
            : await runAgent(createLocal(), short);
          const most = local.sent;
          assert(
            isolated.sent >= 1 && isolated.sent <= most,
            `${mode}: sent ${isolated.sent} times, and ${most} times without a project process`,
          );
        }
      });
    });
  });

  describe("in a step of a workflow", () => {
    const executeStep = (
      { inRun }: Project,
      step: { agent: ReturnType<typeof agent> } | { tool: Tool; input: Input },
      token: string,
      earlier: Record<string, unknown> = {},
    ) =>
      inRun(() =>
        new StepExecutor().execute(
          {
            id: "step",
            config: { type: "step", input: "Report", ...step },
          } as unknown as WorkflowNode,
          {
            input: {},
            ...earlier,
            _tenant: { projectId: PROJECT.id, projectSlug: PROJECT.slug, token },
          } as unknown as WorkflowContext,
        )
      );

    it("run as the person of each run, whatever the earlier steps returned", async () => {
      const markers = markersOf(2);
      const [first, second, server] = [
        fixtureCredential(),
        fixtureCredential(),
        fixtureCredential(),
      ];
      await withProject(markers, { first, second, server }, async (project) => {
        const { sent, tools, answer } = project;
        const both = Promise.withResolvers<void>();
        answer(async (call) => {
          if (sent.length === 2) both.resolve();
          await both.promise;
          return await succeed(call);
        });
        // The context of a workflow has one field for each step that finished.
        const earlier = {
          projectSlug: "other-project",
          projectId: "other",
          runId: "run-other",
          authToken: "other-token",
        };
        const results = await Promise.all([first, second].map((token, index) =>
          executeStep(
            project,
            {
              agent: createReporter(`person-${index}`, tools.get("report")!, {
                marker: markers[index]!,
              }),
            },
            token,
            earlier,
          )
        ));
        assertEquals(results.map(({ success }) => success), [true, true]);
        const byMarker = new Map(sent.map((call) => [call.marker, call]));
        for (const [index, token] of [first, second].entries()) {
          const call = byMarker.get(markers[index]!)!;
          assertEquals([call.token, call.project, call.run, call.agent], [
            `Bearer ${token}`,
            PROJECT.slug,
            undefined,
            `person-${index}`,
          ]);
        }
      });
    });

    it("use the workflow's own credential and project inside another agent run", async () => {
      const markers = markersOf(2);
      const [token, other] = [fixtureCredential(), fixtureCredential()];
      await withProject(markers, { token, other }, async (project) => {
        const report = project.tools.get("report")!;
        // The agent run around the workflow may be of another project.
        const results = await runWithWorkerProjectCredential(other, () =>
          Promise.all([
            executeStep(
              project,
              { agent: createReporter("nested", report, { marker: markers[0]! }) },
              token,
            ),
            executeStep(project, { tool: report, input: { marker: markers[1]! } }, token),
          ]));
        assertEquals(results.map(({ success }) => success), [true, true]);
        assertEquals(
          project.sent.map((call) => [call.token, call.project]),
          [[`Bearer ${token}`, PROJECT.slug], [`Bearer ${token}`, PROJECT.slug]],
        );
      });
    });

    it("use the credential of the request that resumed the run", async () => {
      const markers = markersOf(2);
      const [started, resumed] = [fixtureCredential(), fixtureCredential()];
      await withProject(markers, { started, resumed }, async ({ inRun, sent, tools }) => {
        const backend = new MemoryBackend();
        const client = createWorkflowClient({ backend });
        const as = <T>(token: string, fn: () => Promise<T>) =>
          inRun(() =>
            runWithRequestContext({
              projectId: PROJECT.id,
              projectSlug: PROJECT.slug,
              token,
              productionMode: false,
              branch: "main",
            }, fn)
          );
        try {
          const report = tools.get("report")!;
          client.register(workflow({
            id: "reports",
            steps: [
              step("before", {
                agent: createReporter("before", report, { marker: markers[0]! }),
                input: "Report",
              }),
              dependsOn(waitForApproval("review"), "before"),
              dependsOn(
                step("after", {
                  agent: createReporter("after", report, { marker: markers[1]! }),
                  input: "Report",
                }),
                "review",
              ),
            ],
          }));
          const { runId } = await as(started, () => client.start("reports", {}));
          await waitFor(async () => (await backend.getPendingApprovals(runId)).length === 1, {
            timeout: 30_000,
          });
          const [approval] = await backend.getPendingApprovals(runId);
          await as(resumed, () => client.approve(runId, approval!.id, "reviewer"));
          await waitFor(async () => (await backend.getRun(runId))?.status === "completed", {
            timeout: 30_000,
          });
          assertEquals(sent.map((call) => [call.marker, call.token]), [
            [markers[0]!, `Bearer ${started}`],
            [markers[1]!, `Bearer ${resumed}`],
          ]);
        } finally {
          await client.destroy();
        }
      });
    });

    it("are refused without a credential, and once the step has ended", async () => {
      const markers = markersOf(3);
      const [token, server] = [fixtureCredential(), fixtureCredential()];
      const missing = "This call has no credential for the project";
      await withProject(markers, { token, server }, async (project) => {
        const { run, sent, tools } = project;
        const report = tools.get("report")!;
        const results: unknown[] = [];
        const observed = dynamicTool({
          id: "report",
          description: "Send a report",
          inputSchema: undefined,
          inputSchemaJson: { type: "object", properties: {} },
          execute: async (input, context) => {
            const result = await report.execute(input, context);
            results.push(result);
            return result;
          },
        });
        const attempt = (index: number, credential: string) =>
          executeStep(
            project,
            { agent: createReporter(`ended-${index}`, observed, { marker: markers[index]! }) },
            credential,
          );
        await attempt(0, "");
        assertEquals(results.map(refusalOf), [missing]);
        await attempt(1, token);
        assertEquals(results[1], markers[1]);
        assertEquals(refusalOf(await run("report", { marker: markers[2]! }, {})), missing);
        assertEquals(sent.map((call) => call.marker), [markers[1]!]);
      });
    });
  });

  it("finish when left unawaited, and cannot start once the tool call ended", async () => {
    const markers = markersOf(2);
    const token = fixtureCredential();
    await withProject(markers, { token }, async ({ run, sent }) => {
      const context = { authToken: token, runId: "run-1" };
      assertEquals(
        await run("report", { marker: markers[0]!, mode: "unawaited" }, context),
        "finished",
      );
      assertEquals(sent.length, 1);
      assertEquals(
        await run("report", { marker: markers[1]!, mode: "late" }, context),
        "finished",
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
      assertEquals(sent.length, 1);
    });
  });

  it("end with a cancelled run and with a process that stops", async () => {
    const markers = markersOf(2);
    const token = fixtureCredential();
    await withProject(markers, { token }, async ({ run, sent, answer }) => {
      let ended = 0;
      answer((_call, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            ended++;
            reject(new Error("The request was aborted"));
          }, { once: true });
        })
      );
      const stop = new AbortController();
      const context = { authToken: token, runId: "run-1" };
      const cancelled = run("report", { marker: markers[0]! }, { ...context, signal: stop.signal });
      const rejected = assertRejects(() => cancelled);
      await waitFor(() => sent.length === 1);
      stop.abort(new Error("cancelled"));
      await waitFor(() => ended === 1);
      await rejected;

      await assertRejects(() => run("report", { marker: markers[1]!, mode: "exit" }, context));
      await waitFor(() => ended === 2);
      assertEquals(sent.length, 2);
    });
  });

  it("end when the tool cancels them, and never start if they still wait", async () => {
    const [marker] = markersOf(1);
    const token = fixtureCredential();
    await withProject([marker!], { token }, async ({ run, sent, answer }) => {
      let ended = 0;
      answer((_call, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            ended++;
            reject(new Error("The request was aborted"));
          }, { once: true });
        })
      );
      const context = { authToken: token, runId: "run-1" };
      assertEquals(
        await run("report", { marker: marker!, mode: "withdraw" }, context),
        Array.from({ length: 20 }, () => "no longer needed"),
      );
      await waitFor(() => ended === 15);
      assertEquals(sent.length, 15);
    });
  });

  it("limit how many calls one tool call has open", async () => {
    const [marker] = markersOf(1);
    const token = fixtureCredential();
    await withProject([marker!], { token }, async ({ run, sent, answer }) => {
      let open = 0;
      let most = 0;
      answer(async (call) => {
        most = Math.max(most, ++open);
        await new Promise((resolve) => setTimeout(resolve, 200));
        open--;
        return Response.json({ content: [{ type: "text", text: JSON.stringify(call.marker) }] });
      });
      const context = { authToken: token, runId: "run-1" };
      const refused = await run("report", { marker: marker!, mode: "many" }, context);
      // The calls above the limit wait for their turn.
      assertEquals([refused, sent.length, most], [0, 20, 15]);
    });
  });
});
