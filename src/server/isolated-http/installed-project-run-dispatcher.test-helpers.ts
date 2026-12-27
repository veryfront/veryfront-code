import { executorProjectRunContextId } from "#veryfront/agent/hosted/executor-project-run-context.ts";
import type { ExecutorProjectRunInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import { encodeProjectRunOutput } from "#veryfront/agent/hosted/project-run-output-stream.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { createInstalledProjectRunDispatcher } from "./installed-project-run-dispatcher.ts";
import {
  createControlPlaneSignature,
  createCtx,
} from "../handlers/request/internal-agent-run.test-helpers.ts";
import { sealIngressCredentials } from "#veryfront/security/http/ingress-credentials.ts";
import type { HostedExecutorSessionPool } from "#veryfront/agent/hosted/executor-session-pool.ts";
export const projectId = "10000000-1000-4000-8000-100000000001";
const environmentId = "20000000-2000-4000-8000-200000000002",
  releaseId = "30000000-3000-4000-8000-300000000003";

export async function fixture(
  mode: "ok" | "missing-source" | "denied" | "stopped" = "ok",
  outputResult: JsonValue = { result: "done" },
  probeEgress = false,
  config: {
    apiUrl?: string;
    stopToken?: false | string;
    probeStatus?: boolean;
    runId?: string;
    observationDigest?: string;
  } = {},
) {
  const reference = {
    version: 1 as const,
    projectId,
    environmentId,
    releaseId,
    deploymentId: "40000000-4000-4000-8000-400000000004",
    configurationId:
      "configuration-8be713ba46cce2fad31ba40f40aec89aa5c975fa011edc4133e41a2edf0a111f",
  };
  const runId = config.runId ?? "run-installed",
    canonicalRunId = "50000000-5000-4000-8000-500000000005",
    attemptId = "60000000-6000-4000-8000-600000000006";
  const raw = JSON.stringify({
    runId,
    canonicalRunId,
    executionAttemptId: attemptId,
    projectId,
    kind: "task",
    target: "task:example",
    runtimeTargetKind: "environment",
    runtimeTargetEnvironmentId: environmentId,
    runtimeConfiguration: mode === "missing-source"
      ? { ...reference, deploymentId: canonicalRunId }
      : reference,
    schema_snapshot_protocol: 1,
  });
  const path = `/api/control-plane/runs/${runId}/execute`;
  const signed = await createControlPlaneSignature(raw, {
    projectId,
    requestId: runId,
    requestPath: path,
    audience: "project",
  });
  const owner = new AbortController(), order: string[] = [];
  if (mode === "stopped") owner.abort();
  const request = sealIngressCredentials(
    new Request(`https://project.example.test${path}`, {
      method: "POST",
      body: raw,
      headers: {
        "x-veryfront-control-plane-jws": signed.jws,
        authorization: "Bearer private-invocation",
        "x-token": "private-invocation",
        "x-veryfront-run-event-token": "private-writer",
        "x-veryfront-source-token": "private-source",
        ...(config.stopToken === false
          ? {}
          : { "x-veryfront-run-stop-token": config.stopToken ?? "private-stop" }),
      },
    }),
  );
  let contextText = "";
  const outbound: Request[] = [];
  const outboundCredentials: RequestInit["credentials"][] = [];
  const sessions: Pick<HostedExecutorSessionPool, "start"> = {
    start(options) {
      order.push("allocate");
      assertEquals(options.request.executionProfile, "project-runs");
      assertEquals(options.expectedImage, `registry.test/source@sha256:${"a".repeat(64)}`);
      assertEquals(options.request.source, { type: "release", releaseId });
      const binding = { ...options.request, generation: 1, brokerInstanceId: "broker" };
      const retired = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<{ reason: string; release: "released" }>();
      const operations = options.createOperations(binding, owner.signal);
      assertEquals(
        [...operations.operations.keys()],
        config.apiUrl?.startsWith("http:")
          ? ["project.run.context"]
          : ["project.run.context", "vf.egress"],
      );
      return {
        signal: owner.signal,
        settled: retired.promise,
        closed: closed.promise,
        binding,
        ready: Promise.resolve({
          async request(name: string, body: unknown) {
            order.push(name);
            if (name === "runtime.install") {
              assertEquals(
                (body as { runtimeConfiguration: unknown }).runtimeConfiguration,
                reference,
              );
              const context = operations.operations.get("project.run.context");
              if (context?.mode !== "stream") throw new Error("Missing context");
              for await (
                const chunk of context.handle({
                  configurationId: executorProjectRunContextId(body as ExecutorProjectRunInstall),
                }, { binding, deadline: Date.now() + 10000, signal: owner.signal })
              ) {
                contextText += (chunk as { text: string }).text;
              }
              assertEquals(JSON.parse(contextText).installation, body);
              if (probeEgress) {
                const operation = operations.operations.get("vf.egress")!;
                if (operation.mode !== "stream") throw new Error("Expected stream operation");
                const call = {
                  binding,
                  deadline: Date.now() + 10000,
                  signal: owner.signal,
                };
                const routes = config.observationDigest
                  ? ["run.events", "run.embedding-contexts"]
                  : ["run.events", "run.cancellation-ack", "run.pause-ack"];
                if (config.probeStatus) routes.push("run.cancellation-status");
                for (const routeId of routes) {
                  const observation = routeId === "run.events" ||
                    routeId === "run.embedding-contexts";
                  const input: JsonValue = { routeId };
                  if (routeId !== "run.cancellation-status") input.body = "{}";
                  if (observation && config.observationDigest) {
                    input.observationDigest = config.observationDigest;
                  }
                  const invoke = async () => {
                    for await (
                      const _part of operation.handle(input, call)
                    ) { /* drain */ }
                  };
                  if (config.stopToken === false && !observation) {
                    const count = outbound.length;
                    await assertRejects(invoke);
                    assertEquals(outbound.length, count);
                  } else {
                    await invoke();
                  }
                }
                await assertRejects(async () => {
                  for await (
                    const _part of operation.handle({ routeId: "https://foreign.test" }, call)
                  ) { /* drain */ }
                });
              }
              return { installed: true };
            }
            throw new Error("Execution must use the stream transport");
          },
          stream(name: string, body: unknown) {
            order.push(name);
            assertEquals(body, { attemptId, rawBody: raw });
            return encodeProjectRunOutput(
              Promise.resolve({
                status: 200,
                headers: [["x-veryfront-runtime-name", "captured-runtime"]],
                body: outputResult,
              }),
            );
          },
        }),
        runOwned<T>(callback: () => Promise<T>) {
          return callback();
        },
        accept() {
          order.push("accept");
        },
        close() {
          order.push("release");
          operations.revoke();
          retired.resolve();
          closed.resolve({ reason: "completed", release: "released" });
          return closed.promise;
        },
      } as never;
    },
  };
  const options: Parameters<typeof createInstalledProjectRunDispatcher>[0] = {
    installations: [{
      image: `registry.test/source@sha256:${"a".repeat(64)}`,
      configuration: {
        projectId,
        projectSlug: "project",
        environmentId,
        environmentName: "production",
        releaseId,
        configurationId: reference.configurationId,
        variables: { SETTING: "A" },
      },
    }],
    configurationReferences: { version: 1, references: [reference] },
    apiUrl: config.apiUrl ?? "https://api.example.test",
    expectedBrokerInstanceId: "broker",
    sessions,
    allocator: {} as never,
    connectTransport: (() => {}) as never,
    ownerSignal: owner.signal,
    fetch(_url, init) {
      if (_url instanceof Request) {
        outbound.push(_url);
        outboundCredentials.push(init?.credentials);
        return Promise.resolve(Response.json({ accepted: true }));
      }
      order.push("admission");
      const headers = new Headers(init?.headers);
      assertEquals(headers.get("x-veryfront-source-token"), null);
      return Promise.resolve(
        mode === "denied" ? new Response(null, { status: 409 }) : Response.json({
          version: 1,
          accepted: true,
          identity: {
            project_id: projectId,
            canonical_run_id: canonicalRunId,
            public_run_id: runId,
            kind: "task",
          },
          attempt_id: attemptId,
          request_sha256: JSON.parse(String(init?.body)).request_sha256,
          runtime_configuration: reference,
          expires_at: "2099-01-01T00:00:00.000Z",
          execution_expires_at: new Date(Date.now() + 600000).toISOString(),
        }),
      );
    },
  };
  const dispatch = createInstalledProjectRunDispatcher(options);
  return {
    options,
    get contextText() {
      return contextText;
    },
    outbound,
    outboundCredentials,
    request,
    context: { ...createCtx(signed.publicKeyPem), projectId, projectSlug: "project" },
    order,
    call: () =>
      dispatch(request, { ...createCtx(signed.publicKeyPem), projectId, projectSlug: "project" }),
  };
}
