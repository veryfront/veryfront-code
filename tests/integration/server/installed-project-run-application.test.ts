import { getServiceRuntimeIdentity } from "#veryfront/agent/service/runtime-identity.ts";
import { decodeProjectRunOutput } from "#veryfront/agent/hosted/project-run-output-stream.ts";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import { ensureTestSchemaValidator } from "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorProjectRunApplicationRuntime } from "#veryfront/server/isolated-http/project-run-application-runtime.ts";
import {
  getExecutorProjectRunInstallSchema,
  parseExecutorInstallation,
} from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { createHash } from "node:crypto";
import {
  createControlPlaneSignature,
  createCtx,
} from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import { observeFetchRequestInit, withMockFetch } from "#veryfront/testing/mock-fetch.ts";
const projectId = "10000000-1000-4000-8000-100000000001",
  environmentId = "20000000-2000-4000-8000-200000000002",
  releaseId = "30000000-3000-4000-8000-300000000003";
const canonicalRunId = "50000000-5000-4000-8000-500000000005",
  attemptId = "60000000-6000-4000-8000-600000000006";
const reference = {
  version: 1 as const,
  projectId,
  environmentId,
  releaseId,
  deploymentId: "40000000-4000-4000-8000-400000000004",
  configurationId: "configuration-8be713ba46cce2fad31ba40f40aec89aa5c975fa011edc4133e41a2edf0a111f",
};
const configuration = {
  projectId,
  projectSlug: "project",
  environmentId,
  environmentName: "production",
  releaseId,
  configurationId: reference.configurationId,
  variables: { SETTING: "A" },
};
const binding = { allocationId: "allocation", invocationId: "invocation", generation: 1 };
const runId = "run_captured_source_file";
const body = {
  runId,
  canonicalRunId,
  executionAttemptId: attemptId,
  kind: "task",
  target: "task:captured",
  projectId,
  runtimeTargetKind: "environment",
  runtimeTargetEnvironmentId: environmentId,
  runtimeConfiguration: reference,
  schema_snapshot_protocol: 1,
};
const rawBody = JSON.stringify(body);
const installation = parseExecutorInstallation(getExecutorProjectRunInstallSchema(), {
  version: 1,
  owner: { scopeKind: "project", projectId },
  source: { type: "release", releaseId },
  root: "project",
  mode: "project-runs",
  binding,
  runId,
  canonicalRunId,
  attemptId,
  kind: "task",
  target: body.target,
  runtimeConfiguration: reference,
  requestSha256: createHash("sha256").update(rawBody).digest("hex"),
});
const credentials = {
  signature: "synthetic-signature",
  invocationToken: "synthetic-invocation",
  eventToken: "synthetic-events",
};
describe("installed captured project application admission", () => {
  it("refuses missing host append operations before loading project code", async () => {
    for (const hostEvents of [undefined, {}]) {
      await assertRejects(
        () =>
          createExecutorProjectRunApplicationRuntime({
            installation: { ...installation, hostEvents: true },
            configuration,
            credentials,
            hostEvents: hostEvents as never,
            signal: new AbortController().signal,
            get projectDir(): string {
              throw new Error("Source must not load");
            },
          }),
        TypeError,
        "Run event transport does not match installation",
      );
    }
  });
  it("refuses a host-managed stop without its transport before loading project code", async () => {
    await assertRejects(
      () =>
        createExecutorProjectRunApplicationRuntime({
          installation: { ...installation, hostStopExpiresAt: null },
          configuration,
          credentials,
          signal: new AbortController().signal,
          get projectDir(): string {
            throw new Error("Source must not load");
          },
        }),
      TypeError,
      "Run stop transport does not match installation",
    );
  });
  it("refuses source credentials before inspecting the source root", async () => {
    let reads = 0;
    await assertRejects(
      () =>
        createExecutorProjectRunApplicationRuntime({
          installation,
          configuration,
          credentials: {
            ...credentials,
            sourceToken: "must-not-be-forwarded",
          } as typeof credentials,
          signal: new AbortController().signal,
          get projectDir(): string {
            reads++;
            throw new Error("Source must not load");
          },
        }),
      TypeError,
      "Invalid project run credentials",
    );
    assertEquals(reads, 0);
  });
  it("refuses corrupt configuration before inspecting the source root", async () => {
    let reads = 0;
    await assertRejects(
      () =>
        createExecutorProjectRunApplicationRuntime({
          installation,
          configuration: { ...configuration, variables: { SETTING: "changed" } },
          credentials,
          signal: new AbortController().signal,
          get projectDir(): string {
            reads++;
            throw new Error("Source must not load");
          },
        }),
      TypeError,
    );
    assertEquals(reads, 0);
  });
  it("does not bootstrap on a shared proxy host", async () => {
    await withEnv({ PROXY_MODE: "1", VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION: "1" }, async () => {
      await assertRejects(
        () =>
          createExecutorProjectRunApplicationRuntime({
            installation,
            configuration,
            credentials,
            signal: new AbortController().signal,
            projectDir: "/synthetic/project",
          }),
        TypeError,
        "cannot run in proxy hosts",
      );
    });
  });
});

Deno.test("installed captured project executes its source-file task with exact configuration", async () => {
  const projectDir = await makeTempDir({ prefix: "captured-source-file-" });
  let runtime: Awaited<ReturnType<typeof createExecutorProjectRunApplicationRuntime>> | undefined;
  try {
    await Deno.mkdir(`${projectDir}/tasks`);
    await Deno.writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    await Deno.writeTextFile(
      `${projectDir}/tasks/captured.ts`,
      'import type { TaskContext } from "veryfront/task"; export default { name: "Captured", async run(ctx: TaskContext) { return { setting: ctx.env.SETTING, hostPathVisible: "PATH" in ctx.env }; } };',
    );
    const path = `/api/control-plane/runs/${runId}/execute`;
    const signature = await createControlPlaneSignature(rawBody, {
      audience: "project",
      requestId: runId,
      projectId,
      requestMethod: "POST",
      requestPath: path,
    });
    const eventToken = `test.${
      btoa(
        JSON.stringify({
          tokenUse: "run_event_writer",
          runId,
          projectId,
          projectExecutionAttempt: { canonicalRunId, attemptId, workerId: "worker" },
        }),
      )
    }.signature`;
    await withEnv(
      { PROXY_MODE: "0", CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY: signature.publicKeyPem },
      async () => {
        const stopCalls: string[] = [];
        const hostStopExpiresAt = Date.now() + 60_000;
        runtime = await createExecutorProjectRunApplicationRuntime({
          hostStop: {
            expiresAt: hostStopExpiresAt,
            readStatus: async () => {
              stopCalls.push("status");
              return Response.json({ stop_requested: false });
            },
            acknowledgeCancellation: async () => {
              stopCalls.push("cancel");
              return new Response(null, { status: 204 });
            },
            acknowledgePause: async () => {
              stopCalls.push("pause");
              return Response.json({ paused: false });
            },
          },
          installation: { ...installation, hostStopExpiresAt },
          configuration,
          credentials: { ...credentials, signature: signature.jws, eventToken },
          projectDir,
          signal: new AbortController().signal,
        });
        const operation = runtime.operations.get("project.run.execute");
        if (operation?.mode !== "stream") throw new Error("Run operation unavailable");
        let cursor = 0;
        const iterator = Object.getOwnPropertyDescriptor(Headers.prototype, Symbol.iterator)!;
        const getHeader = Headers.prototype.get;
        let credentialObservations = 0, result: unknown;
        Object.defineProperty(Headers.prototype, Symbol.iterator, {
          ...iterator,
          value: function (this: Headers) {
            for (const name of ["authorization", "x-token", "x-veryfront-run-event-token"]) {
              const value = getHeader.call(this, name);
              if (
                value === credentials.invocationToken ||
                value === `Bearer ${credentials.invocationToken}` || value === eventToken
              ) credentialObservations++;
            }
            return iterator.value.call(this);
          },
        });
        try {
          result = await withMockFetch(async (url, init) => {
            assertEquals(String(url), `https://api.veryfront.com/runs/${canonicalRunId}/events`);
            const payload = JSON.parse(String(observeFetchRequestInit(init).body));
            if (payload.schema_snapshot) {
              return Response.json({
                run_id: canonicalRunId,
                latest_event_id: cursor,
                appended_count: 0,
                schema_snapshot_ack: { version: 1, outcome: "stored" },
              });
            }
            cursor += payload.events.length;
            return Response.json({
              run_id: canonicalRunId,
              latest_event_id: cursor,
              appended_count: payload.events.length,
            });
          }, () =>
            decodeProjectRunOutput(operation.handle({ attemptId, rawBody }, {
              binding,
              signal: new AbortController().signal,
              deadline: Date.now() + 15000,
            })));
        } finally {
          Object.defineProperty(Headers.prototype, Symbol.iterator, iterator);
        }
        assertEquals(
          credentialObservations,
          0,
          "Project header hooks must not observe execution credentials",
        );
        const response = result as {
          status: number;
          headers: [string, string][];
          body: { success: boolean; result: unknown };
        };
        assertEquals(response.status, 200);
        assertEquals(
          new Headers(response.headers).get("x-veryfront-runtime-name"),
          encodeURIComponent(getServiceRuntimeIdentity().name),
        );
        assertEquals(response.body.success, true);
        assertEquals(stopCalls[0], "status");
        assertEquals(stopCalls.every((call) => call === "status"), true);
        assertEquals(response.body.result, { setting: "A", hostPathVisible: false });
        const httpOnly = await createExecutorHttpApplicationRuntime({
          installation: {
            version: 1,
            mode: "http",
            root: "project",
            owner: installation.owner,
            source: installation.source,
            binding,
            environmentId,
            configurationId: reference.configurationId,
          },
          configuration,
          projectDir,
          signal: new AbortController().signal,
        });
        try {
          const refused = await httpOnly.handle(
            new Request(`https://project-runtime.invalid${path}`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-veryfront-control-plane-jws": signature.jws,
                "x-veryfront-run-event-token": eventToken,
              },
              body: rawBody,
            }),
          );
          assertEquals(refused.status, 503);
          await refused.arrayBuffer();
        } finally {
          await httpOnly.close();
        }
      },
    );
  } finally {
    await runtime?.close();
    const { projectIsolation } = await import(
      "#veryfront/server/runtime-handler/project-isolation.ts"
    );
    projectIsolation.shutdown();
    await Deno.remove(projectDir, { recursive: true });
  }
});

Deno.test("captured application cleanup cannot report success for an undefined rejection", async () => {
  const projectDir = await makeTempDir({ prefix: "captured-cleanup-" });
  const { NodeAdapter } = await import("#veryfront/platform/adapters/runtime/node/adapter.ts");
  const original = NodeAdapter.prototype.shutdown;
  let runtime: Awaited<ReturnType<typeof createExecutorProjectRunApplicationRuntime>> | undefined;
  let shutdowns = 0;
  try {
    await Deno.writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    await withEnv({ PROXY_MODE: "0" }, async () => {
      runtime = await createExecutorProjectRunApplicationRuntime({
        installation,
        configuration,
        credentials,
        projectDir,
        signal: new AbortController().signal,
      });
      NodeAdapter.prototype.shutdown = async function () {
        shutdowns++;
        await original.call(this);
        return await Promise.reject(undefined);
      };
      await assertRejects(() => runtime!.close(), AggregateError, "Project run cleanup failed");
      await assertRejects(() => runtime!.settled, AggregateError, "Project run cleanup failed");
      assertEquals(shutdowns, 1);
    });
  } finally {
    NodeAdapter.prototype.shutdown = original;
    try {
      await runtime?.close();
    } catch { /* Induced cleanup rejection already asserted above. */ }
    const { projectIsolation } = await import(
      "#veryfront/server/runtime-handler/project-isolation.ts"
    );
    projectIsolation.shutdown();
    await Deno.remove(projectDir, { recursive: true });
  }
});

Deno.test("project header hooks cannot observe credentials during run request reconstruction", async () => {
  const projectDir = await makeTempDir({ prefix: "captured-header-hook-" });
  let runtime: Awaited<ReturnType<typeof createExecutorProjectRunApplicationRuntime>> | undefined;
  const original = Object.getOwnPropertyDescriptor(Headers.prototype, "has")!;
  const get = Headers.prototype.get;
  let credentialObservations = 0;
  try {
    await Deno.writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    await withEnv({ PROXY_MODE: "0" }, async () => {
      runtime = await createExecutorProjectRunApplicationRuntime({
        installation,
        configuration,
        credentials,
        projectDir,
        signal: new AbortController().signal,
      });
      const operation = runtime.operations.get("project.run.execute");
      if (operation?.mode !== "stream") throw new Error("Run operation unavailable");
      Object.defineProperty(Headers.prototype, "has", {
        ...original,
        value: function (this: Headers, name: string) {
          if (get.call(this, "authorization") === `Bearer ${credentials.invocationToken}`) {
            credentialObservations++;
          }
          return original.value.call(this, name);
        },
      });
      let refused = false;
      try {
        await decodeProjectRunOutput(operation.handle({ attemptId, rawBody }, {
          binding,
          signal: new AbortController().signal,
          deadline: Date.now() + 15000,
        }));
      } catch (error) {
        refused = error instanceof TypeError &&
          error.message.includes("Refused a credential-bearing request");
      } finally {
        Object.defineProperty(Headers.prototype, "has", original);
      }
      assertEquals(
        credentialObservations,
        0,
        "A project-installed native header hook observed the run token",
      );
      assertEquals(
        refused,
        true,
        "Changed native hooks must fail before credential-bearing construction",
      );
    });
  } finally {
    Object.defineProperty(Headers.prototype, "has", original);
    await runtime?.close();
    const { projectIsolation } = await import(
      "#veryfront/server/runtime-handler/project-isolation.ts"
    );
    projectIsolation.shutdown();
    await Deno.remove(projectDir, { recursive: true });
  }
});

Deno.test("broker shutdown cancels unfinished pre-authentication bodies without allocation", async () => {
  ensureTestSchemaValidator();
  const { createInstalledProjectRunBroker } = await import(
    "#veryfront/server/isolated-http/installed-project-run-broker.ts"
  );
  const { sealIngressCredentials } = await import(
    "#veryfront/security/http/ingress-credentials.ts"
  );
  const entered = Promise.withResolvers<void>(), caller = new AbortController();
  let canceled = false, rescued = false, effects = 0;
  const broker = createInstalledProjectRunBroker({
    installations: [{ image: `registry.test/source@sha256:${"a".repeat(64)}`, configuration }],
    configurationReferences: { version: 1, references: [reference] },
    apiUrl: "https://api.example.test",
    expectedBrokerInstanceId: "broker",
    allocator: {} as never,
    connectTransport: (() => {
      effects++;
      throw new Error("Must not connect");
    }) as never,
    fetch: (() => {
      effects++;
      throw new Error("Must not admit");
    }) as typeof fetch,
    pool: {
      maxActive: 1,
      createSession: () => {
        effects++;
        throw new Error("Must not allocate");
      },
    },
  });
  const request = sealIngressCredentials(
    new Request(`https://project.example.test/api/control-plane/runs/${runId}/execute`, {
      method: "POST",
      signal: caller.signal,
      headers: {
        authorization: `Bearer ${credentials.invocationToken}`,
        "x-veryfront-run-event-token": credentials.eventToken,
        "x-veryfront-control-plane-jws": credentials.signature,
      },
      body: new ReadableStream({
        pull() {
          entered.resolve();
        },
        cancel() {
          canceled = true;
        },
      }, { highWaterMark: 0 }),
    }),
  );
  const refusal = assertRejects(() =>
    broker.handle(request, { ...createCtx("unused-public-key"), projectId, projectSlug: "project" })
  );
  let rescue: ReturnType<typeof setTimeout> | undefined;
  try {
    await entered.promise;
    rescue = setTimeout(() => {
      rescued = true;
      caller.abort();
    }, 300);
    await broker.close();
    await refusal;
    assertEquals(
      rescued,
      false,
      "Shutdown retained an unfinished unverified body until caller rescue",
    );
    assertEquals(canceled, true);
    assertEquals(effects, 0);
    assertEquals(broker.preparing, 0);
  } finally {
    if (rescue) clearTimeout(rescue);
    caller.abort();
    await refusal;
    await broker.close();
  }
});

Deno.test("pre-authentication project run bodies are canceled at the bounded host read timeout", async () => {
  const { prepareControlPlaneExecuteIngress } = await import(
    "#veryfront/internal-agents/control-plane-auth.ts"
  );
  const caller = new AbortController();
  let canceled = false, rescued = false;
  const request = new Request(
    `https://project.example.test/api/control-plane/runs/${runId}/execute`,
    {
      method: "POST",
      signal: caller.signal,
      body: new ReadableStream({
        cancel() {
          canceled = true;
        },
      }, { highWaterMark: 0 }),
    },
  );
  const rescue = setTimeout(() => {
    rescued = true;
    caller.abort();
  }, 300);
  try {
    await assertRejects(() =>
      prepareControlPlaneExecuteIngress(request, {
        ...createCtx("unused-public-key"),
        projectId,
        projectSlug: "project",
      }, { readTimeoutMs: 10 })
    );
    assertEquals(rescued, false, "The request body did not stop at its host read timeout");
    assertEquals(canceled, true);
  } finally {
    clearTimeout(rescue);
    caller.abort();
  }
});
