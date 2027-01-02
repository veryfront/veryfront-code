/**
 * Integration calls that a project's tools make from a process of their own.
 *
 * The tools run in real runner processes. Only the server's last network hop is replaced.
 */
import "#veryfront/schemas/_test-setup.ts";
import { checkProjectProcess, fixtureCredential } from "./runner-inputs.fixture.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { fromFileUrl } from "#veryfront/compat/path";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import {
  bindToolCallStartOccurrence,
  runWithToolCallOccurrenceDispatch,
} from "#veryfront/runtime/tool-call-occurrence.ts";
import {
  ProjectWorker,
  type ProjectWorkerOptions,
} from "#veryfront/security/sandbox/project-worker.ts";
import {
  __resetPoolForTests,
  __setWorkerPoolForTests,
  WorkerPool,
} from "#veryfront/security/sandbox/worker-pool.ts";
import type { WorkerRequest } from "#veryfront/security/sandbox/worker-types.ts";
import { ensureProjectDiscovery } from "#veryfront/server/handlers/request/api/project-discovery.ts";
import { runWithTrustedProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it as bddIt } from "#veryfront/testing/bdd.ts";
import { waitFor, withEnv } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { rememberRegisteredToolApproval } from "#veryfront/tool/registered-mcp-server.ts";
import type { Tool } from "#veryfront/tool/types.ts";
import type { HandlerContext } from "#veryfront/types";

const API = "https://api.example.com";
const PROJECT = { id: "11111111-1111-4111-8111-111111111111", slug: "test-project" };
const PROJECT_DIR = "/test/isolated-integration-calls";
const REPOSITORY_ROOT = fromFileUrl(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const ENCLOSING = "x-veryfront-enclosing-tool-call";
const REGISTERED = "x-veryfront-registered-tool-call";

const TOOL = `
  import { tool } from "veryfront/tool";
  import { createIntegrationClient } from "veryfront/integrations";
  import { defineSchema } from "veryfront/schemas";
  const call = async (marker, apiUrl = "${API}") => {
    const client = await createIntegrationClient({
      apiUrl, authToken: "project-token", projectReference: "${PROJECT.slug}",
    });
    return (await client.runTool("github__create_issue", { marker })).status;
  };
  export default tool({
    id: "send_report",
    description: "Send a report",
    inputSchema: defineSchema((v) => v.object({
      marker: v.string(), claim: v.string().optional(), late: v.boolean().optional(),
      again: v.boolean().optional(),
      url: v.string().optional(),
      api: v.string().optional(),
    }))(),
    approval: { approvers: [{ kind: "role", role: "admin" }] },
    execute: async ({ marker, claim, late, again, url, api }) => {
      if (api) return await call(marker, api).catch((error) => error.kind);
      if (again) {
        await call(marker + "-first");
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (late) {
        setTimeout(() => call(marker + "-late"), 200);
        return "ended";
      }
      if (!claim && !url) return await call(marker);
      const response = await fetch(url ?? "${API}/integration-tools/github__create_issue/run", {
        method: "POST",
        headers: claim ? { "${ENCLOSING}": claim, "${REGISTERED}": claim } : {},
        body: JSON.stringify({ arguments: { marker } }),
      });
      return response.status;
    },
  });
`;

interface SentCall {
  marker: string;
  origin: string;
  enclosing: unknown;
  registered: string | null;
}

interface Input {
  marker: string;
  claim?: string;
  late?: boolean;
  again?: boolean;
  url?: string;
  api?: string;
}

/** Runs `test` with the project's tool, and with what the server sends for it. */
async function withProjectTool(
  markers: string[],
  occurrences: Record<string, string>,
  test: (project: {
    sent: SentCall[];
    /** Holds every integration call until this many have arrived. */
    holdUntil(count: number): void;
    run(callId: string, input: Input, occurrence?: string): Promise<unknown>;
    /** A worker that stays after its first request, and the requests of earlier calls. */
    createWorker(): ProjectWorker;
    requests: WorkerRequest[];
  }) => Promise<void>,
): Promise<void> {
  const sent: SentCall[] = [];
  const requests: WorkerRequest[] = [];
  let workerOptions: ProjectWorkerOptions | undefined;
  let expected = 0;
  let arrived = Promise.withResolvers<void>();
  const projectFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (!url.hostname.endsWith("example.com") || url.hostname.startsWith("down.")) {
      throw new TypeError("connection closed");
    }
    if (url.pathname === `/projects/${PROJECT.slug}`) return Response.json(PROJECT);
    const projectHeaders = { "x-veryfront-project-id": PROJECT.id };
    if (url.pathname === "/integration-tools") {
      return Response.json({ tools: [] }, { headers: projectHeaders });
    }
    const headers = new Headers(init?.headers);
    const enclosing = headers.get(ENCLOSING);
    const body = JSON.parse(await new Response(init?.body).text());
    sent.push({
      marker: body.arguments.marker,
      origin: url.origin,
      enclosing: enclosing && JSON.parse(decodeURIComponent(enclosing)),
      registered: headers.get(REGISTERED),
    });
    if (sent.length >= expected) arrived.resolve();
    await arrived.promise;
    return Response.json({ content: [] }, { headers: projectHeaders });
  };
  await withEnv({
    WORKER_ISOLATION_ENABLED: "1",
    WORKER_ISOLATION_AGENTS: "1",
    VERYFRONT_API_URL: "",
    VERYFRONT_API_BASE_URL: API,
  }, () =>
    checkProjectProcess(occurrences, markers, async () => {
      await __resetPoolForTests();
      __setWorkerPoolForTests(
        new WorkerPool({}, {
          createWorker: (options) => {
            const { read } = options.permissions;
            workerOptions = {
              ...options,
              egressResolveHost: () => Promise.resolve(["93.184.216.34"]),
              permissions: {
                ...options.permissions,
                read: [
                  ...(Array.isArray(read) ? read : []),
                  ...["src", "extensions", "node_modules"].map((dir) =>
                    `${REPOSITORY_ROOT}/${dir}`
                  ),
                ],
              },
            };
            const worker = new ProjectWorker(workerOptions);
            const execute = worker.execute.bind(worker);
            worker.execute = (request, executeOptions) => {
              requests.push(request);
              return execute(request, executeOptions);
            };
            return worker;
          },
        }),
      );
      const adapter = createMockAdapter();
      adapter.fs.files.set(`${PROJECT_DIR}/tools/send-report.ts`, TOOL);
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
              normalizeSourceIntegrationPolicy({ allow: {} }),
              () =>
                runWithTrustedProjectEnv(
                  {},
                  { projectId: PROJECT.id, projectSlug: PROJECT.slug },
                  fn,
                ),
            ),
        );
      await withMockFetch(projectFetch, async () => {
        const { tools, errors } = await inRun(() => ensureProjectDiscovery(ctx));
        assertEquals(errors, []);
        const tool: Tool | undefined = tools.get("send_report");
        assert(tool);
        await test({
          sent,
          requests,
          holdUntil: (count) => {
            expected = count;
            arrived = Promise.withResolvers<void>();
          },
          createWorker: () => {
            assert(workerOptions);
            return new ProjectWorker(workerOptions);
          },
          run: (id, input, occurrence) => {
            const call = { id };
            bindToolCallStartOccurrence(call, crypto.randomUUID());
            return inRun(() =>
              runWithToolCallOccurrenceDispatch(call, () =>
                Promise.resolve(tool.execute(input, {
                  toolCallId: id,
                  requestToolApproval: ({ toolName }) => {
                    if (occurrence) rememberRegisteredToolApproval(toolName, id, occurrence);
                    return Promise.resolve({ approved: true, outcome: "approved" });
                  },
                })))
            );
          },
        });
      }).finally(() => __resetPoolForTests());
    }));
}

const identity = (id: string, occurrence: string) => ({
  tool_name: "send_report",
  tool_call_id: id,
  occurrence_id: occurrence,
});

describe("integration calls from a separate project process", () => {
  // Runner processes need Deno.
  const it = (name: string, fn: () => Promise<void>) => bddIt(name, { ignore: !isDeno }, fn);

  it("name the approved tool call they are made in", async () => {
    const marker = crypto.randomUUID();
    // The fixture also checks that the process never receives the occurrence.
    const occurrence = fixtureCredential();
    await withProjectTool([marker], { occurrence }, async ({ run, sent }) => {
      assertEquals(await run("call-1", { marker }, occurrence), "success");
      assertEquals(sent, [
        { marker, origin: API, enclosing: identity("call-1", occurrence), registered: null },
      ]);
    });
  });

  it("name no call without a recorded approval, and ignore what the process claims", async () => {
    const [plain, claimed, approved, elsewhere] = Array.from(
      { length: 4 },
      () => crypto.randomUUID(),
    ) as [string, string, string, string];
    const occurrence = fixtureCredential();
    const claim = encodeURIComponent(JSON.stringify(identity("call-9", crypto.randomUUID())));
    await withProjectTool(
      [plain, claimed, approved, elsewhere],
      { occurrence },
      async (project) => {
        const { run, sent } = project;
        assertEquals(await run("call-1", { marker: plain }), "success");
        assertEquals(await run("call-2", { marker: claimed, claim }), 200);
        assertEquals(await run("call-3", { marker: approved, claim }, occurrence), 200);
        const url = "https://other.example.com/integration-tools/github__create_issue/run";
        assertEquals(await run("call-4", { marker: elsewhere, url }, occurrence), 200);
        assertEquals(sent, [
          { marker: plain, origin: API, enclosing: null, registered: null },
          { marker: claimed, origin: API, enclosing: null, registered: null },
          {
            marker: approved,
            origin: API,
            enclosing: identity("call-3", occurrence),
            registered: null,
          },
          {
            marker: elsewhere,
            origin: "https://other.example.com",
            enclosing: null,
            registered: null,
          },
        ]);
      },
    );
  });

  it("keep the identities of concurrent calls apart", async () => {
    const markers = [crypto.randomUUID(), crypto.randomUUID()] as [string, string];
    const first = fixtureCredential();
    const second = fixtureCredential();
    await withProjectTool(markers, { first, second }, async ({ run, sent, holdUntil }) => {
      holdUntil(2);
      await Promise.all([
        run("call-1", { marker: markers[0] }, first),
        run("call-1", { marker: markers[1] }, second),
      ]);
      const named = new Map(sent.map(({ marker, enclosing }) => [marker, enclosing]));
      assertEquals(named.get(markers[0]), identity("call-1", first));
      assertEquals(named.get(markers[1]), identity("call-1", second));
    });
  });

  it("tell a refused address from a failed connection", async () => {
    const marker = crypto.randomUUID();
    await withProjectTool([marker], {}, async ({ run, sent }) => {
      const refused = await run("call-1", { marker, api: "https://10.0.0.1" });
      const failed = await run("call-2", { marker, api: "https://down.example.com" });
      assertEquals([refused, failed], ["egress_blocked", "transport"]);
      assertEquals(sent, []);
    });
  });

  it("name no call once it ended or was cancelled, or when several share a process", async () => {
    const markers = Array.from({ length: 5 }, () => crypto.randomUUID());
    await withProjectTool(markers, {}, async ({ run, sent, requests, createWorker, holdUntil }) => {
      // Take the request of a real call. The pool would stop its worker when the call ends.
      await run("call-1", { marker: markers[0]! });
      const template = requests.at(-1)!;
      assert(template.type === "run-work");
      const execute = (worker: ProjectWorker, input: Input, signal?: AbortSignal) =>
        worker.execute({
          ...template,
          id: crypto.randomUUID(),
          input: JSON.stringify({ ...JSON.parse(template.input), input }),
        }, { signal, nameToolCall: () => encodeURIComponent(JSON.stringify(input.marker)) });
      const enclosing = (marker: string) => sent.find((call) => call.marker === marker)?.enclosing;

      const ended = createWorker();
      const cancelled = createWorker();
      const shared = createWorker();
      const single = createWorker();
      try {
        single.start();
        sent.length = 0;
        await execute(single, { marker: markers[0]! });
        assertEquals(enclosing(markers[0]!), markers[0]);

        ended.start();
        sent.length = 0;
        holdUntil(1);
        const late = execute(ended, { marker: markers[1]!, late: true });
        assertEquals((await late).type, "work-result");
        await waitFor(() => sent.length > 0);
        assertEquals(enclosing(`${markers[1]}-late`), null);

        cancelled.start();
        sent.length = 0;
        const stop = new AbortController();
        const stopped = execute(cancelled, { marker: markers[4]!, again: true }, stop.signal);
        const rejected = assertRejects(() => stopped);
        await waitFor(() => sent.length === 1);
        stop.abort(new Error("cancelled"));
        await waitFor(() => sent.length === 2);
        await rejected;
        assertEquals(enclosing(`${markers[4]}-first`), markers[4]);
        assertEquals(enclosing(markers[4]!), null);

        shared.start();
        sent.length = 0;
        holdUntil(2);
        await Promise.all([
          execute(shared, { marker: markers[2]! }),
          execute(shared, { marker: markers[3]! }),
        ]);
        assertEquals([enclosing(markers[2]!), enclosing(markers[3]!)], [null, null]);
      } finally {
        single.terminate();
        ended.terminate();
        cancelled.terminate();
        shared.terminate();
      }
    });
  });
});
