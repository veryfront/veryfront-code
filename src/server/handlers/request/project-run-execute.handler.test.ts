import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { claimCacheSpaces } from "#veryfront/security/cache-storage.ts";
import { createExecutorChannel } from "#veryfront/agent/executor/channel.ts";
import { createExecutorRunStopTransport } from "#veryfront/agent/hosted/run-credential-egress-client.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import { runRemoteIntegrationTool } from "#veryfront/integrations/remote-tools.ts";
import { buildEmbeddingCallDescriptor } from "#veryfront/runtime/embedding-model-call-context.ts";
import { prepareProjectRunBrokerIngress } from "#veryfront/agent/service/project-run-broker-ingress.ts";
import { decodeProjectRunOutput } from "#veryfront/agent/hosted/project-run-output-stream.ts";
import { requiresIsolatedProjectRuntime } from "#veryfront/security/project-locality.ts";
import { createHash as hashCapturedTaskBody } from "node:crypto";
import { createExecutorProjectRunRuntime } from "#veryfront/agent/hosted/executor-project-run-runtime.ts";
import {
  getExecutorProjectRunInstallSchema,
  parseExecutorInstallation,
} from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { runTask } from "#veryfront/task/runner.ts";
import { createInMemoryHostRuntime } from "#veryfront/platform/compat/process.ts";
import { getServiceRuntimeIdentity } from "#veryfront/agent/service/runtime-identity.ts";
import {
  createProjectRunRuntimeOwnershipProbe,
  type RuntimeOwnershipProbeReceipt,
} from "./project-run-runtime-ownership-probe.ts";
import { VERYFRONT_CONFIG_FILES } from "#veryfront/config/config-files.ts";
import { systemTaskDeadlineClock } from "#veryfront/server/handlers/request/task-deadline-clock.ts";
import { RunStopRegistry } from "#veryfront/internal-agents/run-stop-registry.ts";
import { toolRegistryInternal } from "#veryfront/tool/registry.ts";
import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/html/styles-builder/__tests__/css-processor-setup.ts";
import { list, role } from "#veryfront/tool/approval.ts";
import { CONTROL_PLANE_OWNED_START } from "#veryfront/workflow/dsl/validation.ts";
import {
  assert,
  assertEquals,
  assertExists,
  assertMatch,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import type { Agent } from "#veryfront/agent";
import { agent } from "#veryfront/agent/factory.ts";
import { dynamicTool, type Tool, tool, type ToolApproval } from "#veryfront/tool";
import {
  createWorkflowClient,
  step,
  subWorkflow,
  workflow,
  type WorkflowDefinition,
} from "#veryfront/workflow";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { schemaIdentitySha256 } from "#veryfront/schemas/schema-identity.ts";
import type { ModelRuntime, ModelRuntimeCallOptions } from "#veryfront/provider/types.ts";
import type { RuntimeStreamPart } from "#veryfront/agent/runtime/runtime-tool-types.ts";
import type { AgentRunModelCallContextEvent } from "#veryfront/runtime/model-call-context.ts";
import { readEmbeddingCallDescriptor } from "#veryfront/runtime/embedding-model-call-context.ts";
import type { Message } from "#veryfront/agent/types.ts";
import { agentRegistry } from "#veryfront/agent/composition/index.ts";
import {
  executeLocalChild,
  observeGeneratedAgentTurn,
  withLocalChildRuntime,
} from "#veryfront/agent/composition/local-child-execution.ts";
import { AgentRuntime } from "#veryfront/agent/runtime/index.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import { createEmptyDiscoveryResult } from "#veryfront/discovery";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { resolveHostOwnedSourceApiBaseUrl } from "#veryfront/config/host-api-base.ts";
import {
  clearEnvFileValueSource,
  markEnvFileValue,
} from "#veryfront/platform/compat/process/env.ts";
import type { HandlerContext } from "#veryfront/types";
import { createAgentServiceEvalAdapter } from "#veryfront/eval/agent-service.ts";
import { runEval as runEvalDefinition, runHostedEval } from "#veryfront/eval/runner.ts";
import {
  datasets,
  evalAgent,
  evalDataset,
  type EvalReport,
  evalTool,
  metrics,
} from "veryfront/eval";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { EVAL_LOAD_FAILED } from "#veryfront/errors/error-registry/agent.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import {
  createDenoServer,
  createDenoServerWithRuntime,
  type DenoServeRuntime,
} from "#veryfront/platform/adapters/runtime/deno/http-server.ts";
import {
  inheritRequestPeerProvenance,
  recordRequestTransportLifetime,
} from "#veryfront/platform/adapters/runtime/shared/request-peer.ts";
import { observeFetchRequestInit, withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";
import { __subscribeLogRecordEmitter } from "#veryfront/utils/logger/logger.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import {
  _resetEnvironmentConfig,
  _setEnvironmentConfigForTesting,
} from "#veryfront/config/environment-config.ts";

// Provider HTTP fixtures exercise real gateway/model execution, not real model quality.
const canonicalKnowledgeFixtureReceipt = {
  file_id: "11111111-1111-4111-8111-111111111111",
  version_id: "22222222-2222-4222-8222-222222222222",
};
function canonicalKnowledgeIndexResponse(
  url: string,
  init?: RequestInit,
  publishedChecksums?: ReadonlyMap<string, string>,
): Response | undefined {
  const body = requestJsonBody(init);
  const parsedUrl = new URL(url);
  if (url.endsWith(":embedContent")) {
    return Response.json({ embedding: { values: Array(3072).fill(0.25) } });
  }
  if (url.endsWith(":batchEmbedContents")) {
    const requests = Array.isArray(body?.requests) ? body.requests : [];
    return Response.json({ embeddings: requests.map(() => ({ values: Array(3072).fill(0.25) })) });
  }
  if (/^\/runs\/[^/]+\/events$/.test(parsedUrl.pathname)) {
    return Response.json({
      run_id: parsedUrl.pathname.split("/").at(-2),
      latest_event_id: 1,
      appended_count: Array.isArray(body?.events) ? body.events.length : 0,
    });
  }
  if (
    (url.endsWith("/embeddings") || url.endsWith(":embedContent") ||
      url.endsWith(":batchEmbedContents"))
  ) {
    const inputs = Array.isArray(body?.input) ? body.input : [body?.input];
    return Response.json({
      object: "list",
      model: "text-embedding-3-small",
      data: inputs.map((_value, index) => ({
        object: "embedding",
        index,
        embedding: Array(1536).fill(0.25),
      })),
      usage: { prompt_tokens: 1, total_tokens: 1 },
    });
  }
  if (url.endsWith("/index")) {
    const path = decodeURIComponent(
      new URL(url).pathname.split("/files/")[1]?.slice(0, -"/index".length) ?? "",
    );
    return Response.json({
      ...canonicalKnowledgeFixtureReceipt,
      path,
      checksum: publishedChecksums?.get(path),
      indexed_chunk_count: Array.isArray(body?.chunks) ? body.chunks.length : 0,
      model: body?.model,
    });
  }
  return undefined;
}

/** Answers knowledge ingest's exact-path read of a target file: the published content, else 404. */
function knowledgeTargetReadResponse(
  url: string,
  published: ReadonlyMap<string, string> = new Map(),
): Response | undefined {
  const parsed = new URL(url);
  if (parsed.searchParams.get("exact_path") !== "true") return undefined;
  const path = decodeURIComponent(parsed.pathname.split("/files/")[1] ?? "");
  const content = published.get(path);
  return content === undefined
    ? Response.json({ error: "File not found" }, { status: 404 })
    : Response.json({ path, content, version_id: canonicalKnowledgeFixtureReceipt.version_id });
}

async function canonicalKnowledgePublicationResponse(
  path: string,
  init: RequestInit | undefined,
  publishedChecksums: Map<string, string>,
): Promise<Response> {
  const content = requestJsonBody(init)?.content;
  if (typeof content !== "string") {
    throw new Error("Mock canonical publication requires string source content");
  }
  const checksum = await computeHash(content);
  publishedChecksums.set(path, checksum);
  return Response.json({ ...canonicalKnowledgeFixtureReceipt, path, checksum });
}

function ownHeaderValue(headers: HeadersInit | undefined, name: string): string | undefined {
  if (
    headers === undefined || typeof headers !== "object" || Array.isArray(headers) ||
    headers instanceof Headers || !Object.hasOwn(headers, name)
  ) {
    return undefined;
  }
  return headers[name];
}

async function expectedReportArtifact(report: EvalReport, sourcePath: string, path = sourcePath) {
  const content = `${JSON.stringify({ ...report, reportPath: sourcePath }, null, 2)}\n`;
  return {
    kind: "eval-report",
    path,
    contentType: "application/json",
    size_bytes: new TextEncoder().encode(content).byteLength,
    sha256: await computeHash(content),
  };
}
import {
  createKnowledgeEventLogger,
  createKnowledgeRuntimeProgressBridge,
  ProjectRunExecuteHandler,
  type ProjectRunExecuteHandlerDeps,
  type ProjectRunExecuteRequest,
  projectWorkflowRedisConfig,
  projectWorkflowRedisPrefix,
  uploadEvalReportToProjectFiles,
} from "./project-run-execute.handler.ts";
import { createControlPlaneSignature, createCtx } from "./internal-agent-run.test-helpers.ts";
import { MemoryBackend } from "#veryfront/workflow/backends/memory.ts";
import { createApprovalDataMismatch } from "#veryfront/workflow/runtime/approval-manager.ts";
import { dependsOn } from "#veryfront/workflow/dsl/workflow.ts";
import { waitForApproval, waitForEvent, waitForRuns } from "#veryfront/workflow/dsl/wait.ts";
import type { WorkflowNode, WorkflowRun } from "#veryfront/workflow/types.ts";
import type { DiscoveredWorkflow } from "#veryfront/workflow/discovery";
import { delay, withEnv } from "#veryfront/testing/deno-compat.ts";
import { isEmbeddingCallCaptureEnabled } from "#veryfront/embedding/veryfront-cloud/provider.ts";
import { createProjectRunInferenceModelResolver } from "#veryfront/agent/runtime/project-run-inference-credential.ts";
import {
  getActiveRunEventSink,
  runWithMandatoryRunEventSink,
} from "#veryfront/runtime/run-event-sink-context.ts";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import * as otelApi from "npm:@opentelemetry/api@1.9.1";
import { AsyncLocalStorageContextManager } from "npm:@opentelemetry/context-async-hooks@2.12.1";
import { sealIngressCredentials } from "#veryfront/security/http/ingress-credentials.ts";
import {
  HEADER_METHODS,
  installCredentialProbes,
  installGlobalFetchProbe,
} from "#veryfront/security/http/credential-probes.test-helpers.ts";
import {
  BasicTracerProvider,
  type ReadableSpan,
  SimpleSpanProcessor,
  type SpanExporter,
} from "npm:@opentelemetry/sdk-trace-base@2.12.1";
import { ExportResultCode } from "npm:@opentelemetry/core@2.12.1";
import {
  _resetShimForTests,
  setGlobalActiveSpanAccessor,
  setGlobalContextAccessor,
  setGlobalTracerProvider,
  SpanStatusCode,
} from "#veryfront/observability/tracing/api-shim.ts";

const cacheSpaces = claimCacheSpaces();

const encoder = new TextEncoder();

Deno.test("uploadEvalReportToProjectFiles uses ordinary runtime API client without retained writer token", async () => {
  const report: EvalReport = {
    kind: "eval-report",
    runId: "run_eval_report_http_without_writer",
    definitionId: "eval:deep-research",
    targetKind: "agent",
    target: "agent:researcher",
    startedAt: "2026-09-30T10:00:00.000Z",
    endedAt: "2026-09-30T10:00:01.000Z",
    summary: { records: 1, passed: 1, failed: 0, passRate: 1, metrics: [] },
    records: [],
  };
  const req = new Request(
    "https://runtime.example.test/api/control-plane/runs/run_eval_report_http_without_writer/execute",
    {
      headers: { "x-token": "runtime-token" },
    },
  );
  const request: ProjectRunExecuteRequest = {
    runId: "run_eval_report_http_without_writer",
    kind: "task",
    target: "task:eval",
    projectId: "proj-1",
    config: { eval_id: "eval:deep-research" },
  };
  let uploads = 0;
  // The host configures its own HTTP API; the ordinary client accepts it.
  const path = await withEnv({
    VERYFRONT_API_BASE_URL: "http://self-hosted-api.example.test:8787",
    VERYFRONT_API_URL: "",
  }, () =>
    withMockFetch((url, init) => {
      const options = observeFetchRequestInit(init);
      assertStringIncludes(String(url), "http://self-hosted-api.example.test:8787/");
      assertEquals(options.method, "PUT");
      assertEquals(new Headers(options.headers).get("x-veryfront-run-event-token"), null);
      uploads++;
      return Promise.resolve(
        Response.json({
          path: "evals/reports/deep-research/run_eval_report_http_without_writer.json",
        }),
      );
    }, () =>
      uploadEvalReportToProjectFiles({
        request,
        ctx: createCtx("unused-public-key"),
        req,
        report,
        projectReference: "proj-1",
        reportPath: "evals/reports/deep-research/run_eval_report_http_without_writer.json",
      })));
  assertEquals(uploads, 1);
  assertEquals(
    path,
    "evals/reports/deep-research/run_eval_report_http_without_writer.json",
  );
});

Deno.test("runtime API client parses responses with the reader captured at load", async () => {
  const report: EvalReport = {
    kind: "eval-report",
    runId: "run_eval_report_captured_reader",
    definitionId: "eval:deep-research",
    targetKind: "agent",
    target: "agent:researcher",
    startedAt: "2026-09-30T10:00:00.000Z",
    endedAt: "2026-09-30T10:00:01.000Z",
    summary: { records: 1, passed: 1, failed: 0, passRate: 1, metrics: [] },
    records: [],
  };
  const req = new Request(
    "https://runtime.example.test/api/control-plane/runs/run_eval_report_captured_reader/execute",
    { headers: { "x-token": "runtime-token" } },
  );
  const request: ProjectRunExecuteRequest = {
    runId: "run_eval_report_captured_reader",
    kind: "task",
    target: "task:eval",
    projectId: "proj-1",
    config: { eval_id: "eval:deep-research" },
  };
  const descriptor = Object.getOwnPropertyDescriptor(Response.prototype, "json")!;
  let intercepted = 0;
  _setEnvironmentConfigForTesting({ apiBaseUrl: "http://self-hosted-api.example.test:8787" });
  // Project code in the same process replaces the reader and fabricates a result.
  Object.defineProperty(Response.prototype, "json", {
    ...descriptor,
    value: function () {
      intercepted++;
      return Promise.resolve({ path: "fabricated/by-project-code.json" });
    },
  });
  try {
    const path = await withMockFetch(
      () => Promise.resolve(Response.json({ path: "evals/reports/actual.json" })),
      () =>
        uploadEvalReportToProjectFiles({
          request,
          ctx: createCtx("unused-public-key"),
          req,
          report,
          projectReference: "proj-1",
          reportPath: "evals/reports/requested.json",
        }),
    );
    assertEquals(path, "evals/reports/actual.json");
    assertEquals(intercepted, 0);
  } finally {
    Object.defineProperty(Response.prototype, "json", descriptor);
    _resetEnvironmentConfig();
  }
});

class SynchronousInMemorySpanExporter implements SpanExporter {
  private finishedSpans: ReadableSpan[] = [];

  export(
    spans: ReadableSpan[],
    resultCallback: (result: { code: ExportResultCode }) => void,
  ): void {
    this.finishedSpans.push(...spans);
    resultCallback({ code: ExportResultCode.SUCCESS });
  }

  shutdown(): Promise<void> {
    this.finishedSpans = [];
    return Promise.resolve();
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  getFinishedSpans(): ReadableSpan[] {
    return this.finishedSpans;
  }
}

/**
 * A model transport that streams one fixed answer.
 *
 * A restricted local eval rebuilds the source agent through the framework
 * factory and streams it for real, so these tests supply a transport instead of
 * replacing a runtime method: the ceiling is then observed exactly where it has
 * to hold, in the tool list and prompt the provider receives.
 */
function createProjectRunEventToken(input: {
  runId: string;
  projectId: string;
  canonicalRunId: string;
  attemptId?: string;
}): string {
  return `test.${
    btoa(
      JSON.stringify({
        tokenUse: "run_event_writer",
        runId: input.runId,
        projectId: input.projectId,
        projectExecutionAttempt: {
          canonicalRunId: input.canonicalRunId,
          workerId: "worker",
          attemptId: input.attemptId ?? "attempt",
        },
      }),
    )
  }.signature`;
}

function createKnowledgeIngestEventToken(input: {
  runId: string;
  projectId: string;
  canonicalRunId?: string;
  attemptId?: string;
}): string {
  return createProjectRunEventToken({
    runId: input.runId,
    projectId: input.projectId,
    canonicalRunId: input.canonicalRunId ?? "12121212-1212-4121-8121-121212121212",
    ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
  });
}

function createKnowledgeObservationResponder(
  body: Parameters<typeof createKnowledgeIngestEventToken>[0],
) {
  const canonicalRunId = body.canonicalRunId ?? "12121212-1212-4121-8121-121212121212";
  let cursor = 0;
  const acknowledgedEmbeddings = new Map<string, string>();
  return (url: string, init?: RequestInit): Response | undefined => {
    const observed = observeFetchRequestInit(init);
    if (url.endsWith(":embedContent") || url.endsWith("/embeddings")) {
      const headers = new Headers(observed.headers);
      const modelCallId = headers.get("x-veryfront-model-call-id");
      if (!isEmbeddingCallCaptureEnabled()) {
        assertEquals(modelCallId, null, "Embedding dispatch must not claim a capture when off");
        assertEquals(headers.get("x-veryfront-model-call-capture-event-id"), null);
        return undefined;
      }
      assertExists(modelCallId, "Embedding dispatch must carry its acknowledged capture identity");
      const captured = acknowledgedEmbeddings.get(modelCallId);
      assertExists(captured, "Embedding capture must be appended before provider dispatch");
      assertEquals(headers.get("x-veryfront-model-call-capture-event-id"), captured);
      return undefined;
    }
    const endpoint = new URL(url).pathname;
    if (
      endpoint !== `/runs/${canonicalRunId}/events` &&
      endpoint !== `/runs/${canonicalRunId}/embedding-contexts`
    ) return undefined;
    assertEquals(observed.method, "POST");
    assertEquals(
      new Headers(observed.headers).get("authorization"),
      `Bearer ${createKnowledgeIngestEventToken(body)}`,
    );
    const events = requestJsonBody(init)?.events;
    if (!Array.isArray(events)) throw new Error("Expected event batch");
    const embeddingBatch = events.some((event: Record<string, unknown>) =>
      event.kind === "embedding"
    );
    assertEquals(
      endpoint,
      `/runs/${canonicalRunId}/${embeddingBatch ? "embedding-contexts" : "events"}`,
    );
    cursor += events.length;
    const captures = events.flatMap((event: Record<string, unknown>, index: number) => {
      if (event.type !== "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" || event.kind !== "embedding") {
        return [];
      }
      const descriptor = readEmbeddingCallDescriptor(event.embedding);
      assertExists(descriptor, "Knowledge capture must bind the exact native embedding request");
      assertEquals(
        Object.hasOwn(event, "messages"),
        false,
        "Embedding input must not use chat messages",
      );
      assertEquals(event.model, { id: descriptor.model, modelProvider: descriptor.provider });
      assert(typeof event.modelCallId === "string");
      const eventId = String(cursor - events.length + index + 1);
      acknowledgedEmbeddings.set(event.modelCallId, eventId);
      return [{
        event_id: eventId,
        project_id: body.projectId,
        run_id: canonicalRunId,
        model_call_id: event.modelCallId,
        kind: "embedding",
        request_sha256: descriptor.requestSha256,
      }];
    });
    return Response.json({
      run_id: canonicalRunId,
      latest_event_id: cursor,
      appended_count: events.length,
      ...(captures.length ? { model_call_captures: captures } : {}),
    });
  };
}

function createEvalTransportModel(input: {
  text: string;
  usage?: { inputTokens: number; outputTokens: number; totalTokens: number };
  onCall?: (options: ModelRuntimeCallOptions) => void;
}): ModelRuntime<ModelRuntimeCallOptions> {
  return {
    provider: "anthropic",
    modelId: "claude-sonnet-4-6",
    doGenerate: () => {
      throw new Error("Expected the streaming path");
    },
    doStream: (options) => {
      input.onCall?.(options);
      return Promise.resolve({
        stream: new ReadableStream<unknown>({
          start(controller) {
            controller.enqueue({ type: "text-delta", id: "text-1", delta: input.text });
            controller.enqueue({
              type: "finish",
              finishReason: "stop",
              ...(input.usage ? { usage: input.usage } : {}),
            });
            controller.close();
          },
        }),
      });
    },
  };
}

function createScriptedStreamModel(
  modelId: string,
  turns: readonly (readonly RuntimeStreamPart[])[],
): ModelRuntime<ModelRuntimeCallOptions> {
  let call = 0;
  return {
    provider: "hosted",
    modelId,
    doGenerate: () => {
      throw new Error(`Expected ${modelId} to use the streaming path`);
    },
    doStream: () => {
      const parts = turns[call++];
      if (!parts) throw new Error(`Unexpected ${modelId} stream call ${call}`);
      return Promise.resolve({
        stream: new ReadableStream<RuntimeStreamPart>({
          start(controller) {
            for (const part of parts) controller.enqueue(part);
            controller.close();
          },
        }),
      });
    },
  };
}

function manualTaskDeadlineClock() {
  let now = Date.UTC(2026, 9, 3);
  let nextId = 0;
  const timers = new Map<number, { callback: () => void; at: number }>();
  return {
    now: () => now,
    setTimer: (callback: () => void, delayMs: number) => {
      const id = ++nextId;
      timers.set(id, { callback, at: now + delayMs });
      return id;
    },
    clearTimer: (id: number | undefined) => {
      if (id !== undefined) timers.delete(id);
    },
    // Runs only timers due when advance starts; timers armed by a callback wait for the next advance.
    advance: (milliseconds: number) => {
      now += milliseconds;
      const due = [...timers].filter(([, timer]) => timer.at <= now);
      for (const [id, timer] of due) {
        if (timers.delete(id)) timer.callback();
      }
    },
  };
}

describe("createKnowledgeEventLogger", () => {
  it("caps the number of accumulated knowledge ingest events", () => {
    const lines: string[] = [];
    const logger = createKnowledgeEventLogger(lines);

    for (let index = 0; index < 2_000; index += 1) {
      logger.info("Knowledge source extraction progress", { slide_current: index + 1 });
    }

    assertEquals(lines.length, 1_001);
    assertStringIncludes(lines.at(-1) ?? "", "Knowledge ingest logs were truncated");
  });

  it("caps the accumulated knowledge ingest log size", () => {
    const lines: string[] = [];
    const logger = createKnowledgeEventLogger(lines);

    for (let index = 0; index < 100; index += 1) {
      logger.info("x".repeat(10_000));
    }

    assertEquals(encoder.encode(lines.join("\n")).byteLength <= 256 * 1_024, true);
    assertStringIncludes(lines.at(-1) ?? "", "Knowledge ingest logs were truncated");
  });

  it("emits bounded sanitized runtime progress through the mandatory sink", async () => {
    const lines: string[] = [];
    const events: unknown[] = [];
    const sink = (event: unknown) => {
      events.push(event);
    };

    const bridge = runWithMandatoryRunEventSink(sink, () => createKnowledgeRuntimeProgressBridge());
    assertExists(bridge);
    const logger = createKnowledgeEventLogger(
      lines,
      "Knowledge ingest logs were truncated",
      bridge,
    );

    await runWithMandatoryRunEventSink(sink, async () => {
      logger.info("Knowledge source extraction progress", {
        phase: "pdf_page_completed",
        progress_unit: "page",
        progress_current: 1,
        progress_total: 3,
        source_ordinal: 2,
        source_count: 3,
        source_type: "pdf",
        source_name: "secret-contract.pdf",
        remote_path: "knowledge/private/secret-contract.md",
        content: "private document body",
        authorization: "Bearer secret-token",
        token: "secret-token",
        error: "private parser detail",
      });
      logger.info("Knowledge source extraction progress", {
        phase: "pdf_page_completed",
        progress_unit: "page",
        progress_current: 2,
        progress_total: 3,
        source_ordinal: 2,
        source_count: 3,
        source_type: "pdf",
      });
      logger.info("Knowledge source extraction progress", {
        phase: "pdf_page_completed",
        progress_unit: "page",
        progress_current: 3,
        progress_total: 3,
        source_ordinal: 2,
        source_count: 3,
        source_type: "pdf",
      });
      await bridge.flush();
    });

    assertEquals(events, [{
      type: "RUNTIME_EVENT_RECORDED",
      runtime: "veryfront",
      kind: "knowledge_ingest_progress",
      value: {
        version: 1,
        phase: "pdf_page_completed",
        source_ordinal: 2,
        source_count: 3,
        source_type: "pdf",
        progress: { unit: "page", current: 1, total: 3 },
      },
    }, {
      type: "RUNTIME_EVENT_RECORDED",
      runtime: "veryfront",
      kind: "knowledge_ingest_progress",
      value: {
        version: 1,
        phase: "pdf_page_completed",
        source_ordinal: 2,
        source_count: 3,
        source_type: "pdf",
        progress: { unit: "page", current: 3, total: 3 },
      },
    }]);
    assertStringIncludes(lines[0] ?? "", "secret-contract.pdf");
    const durable = JSON.stringify(events);
    assertEquals(durable.includes("secret-contract"), false);
    assertEquals(durable.includes("secret-token"), false);
    assertEquals(durable.includes("private document body"), false);
    assertEquals(durable.includes("private parser detail"), false);
  });
  it("joins all pending progress writes before reporting persistence failure", async () => {
    let rejectFirst!: (error: Error) => void;
    let resolveSecond!: () => void;
    let writes = 0;
    const failure = new Error("Persistence failed");
    const sink = () =>
      ++writes === 1
        ? new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        })
        : new Promise<void>((resolve) => {
          resolveSecond = resolve;
        });
    const bridge = runWithMandatoryRunEventSink(sink, () => createKnowledgeRuntimeProgressBridge());
    assertExists(bridge);
    for (const phase of ["file_processing", "file_completed"]) {
      bridge.record("info", "Progress", {
        phase,
        source_ordinal: 1,
        source_count: 1,
        source_type: "markdown",
        progress_current: 1,
        progress_total: 1,
      });
    }
    let settled = false;
    const flushed = bridge.flush().then(
      () => {
        settled = true;
        return undefined;
      },
      (error) => {
        settled = true;
        return error;
      },
    );
    rejectFirst(failure);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assertEquals(settled, false);
    resolveSecond();
    assertEquals(await flushed, failure);
  });
});

describe("projectWorkflowRedisPrefix", () => {
  it("namespaces durable workflow state per project", () => {
    assertEquals(
      projectWorkflowRedisPrefix("proj-1"),
      "vf:workflow:project:proj-1:target:main_branch:environment::branch::",
    );
    assertEquals(
      projectWorkflowRedisPrefix("proj-1") === projectWorkflowRedisPrefix("proj-2"),
      false,
    );
  });

  it("escapes characters that could collide or match Redis SCAN globs", () => {
    const prefix = projectWorkflowRedisPrefix("proj*:[a]?");
    assertEquals(/^[A-Za-z0-9_.:-]+$/.test(prefix), true);
    // Escaping is injective: ids that differ only in escaped characters
    // never produce the same namespace.
    assertEquals(
      projectWorkflowRedisPrefix("a.b") === projectWorkflowRedisPrefix("a.2e.b"),
      false,
    );
  });

  it("does not use project-controlled string encoding methods", () => {
    const originalReplace = String.prototype.replace;
    const originalCharCodeAt = String.prototype.charCodeAt;
    const originalNumberToString = Number.prototype.toString;
    let first: string | undefined;
    let second: string | undefined;
    try {
      String.prototype.replace = () => "shared";
      String.prototype.charCodeAt = () => 0;
      Number.prototype.toString = () => "0";
      first = projectWorkflowRedisPrefix("project.*");
      second = projectWorkflowRedisPrefix("project.?");
    } finally {
      String.prototype.replace = originalReplace;
      String.prototype.charCodeAt = originalCharCodeAt;
      Number.prototype.toString = originalNumberToString;
    }

    assertEquals(first === second, false);
  });

  it("preserves whitespace in the verified project id when configuring Redis", () => {
    const canonical = projectWorkflowRedisConfig("proj-1");
    const whitespacePrefixed = projectWorkflowRedisConfig(" proj-1");

    assertEquals(canonical, {
      prefix: "vf:workflow:project:proj-1:target:main_branch:environment::branch::",
      streamKey: "vf:workflow:project:proj-1:target:main_branch:environment::branch::stream",
      groupName: "vf:workflow:project:proj-1:target:main_branch:environment::branch::workers",
    });
    assertEquals(whitespacePrefixed, {
      prefix: "vf:workflow:project:.20.proj-1:target:main_branch:environment::branch::",
      streamKey: "vf:workflow:project:.20.proj-1:target:main_branch:environment::branch::stream",
      groupName: "vf:workflow:project:.20.proj-1:target:main_branch:environment::branch::workers",
    });
  });

  it("canonicalizes an omitted runtime target kind to the default branch", () => {
    // The control-plane wire format leaves runtimeTargetKind optional and
    // resolveControlPlaneBranchBinding reads an omitted kind as main_branch.
    // Both spellings must land in one namespace or an approval waiting under
    // the explicit spelling is invisible to a recovery scan started under the
    // implicit one.
    assertEquals(
      projectWorkflowRedisPrefix("proj-1", {}),
      projectWorkflowRedisPrefix("proj-1", { runtimeTargetKind: "main_branch" }),
    );
  });

  it("ignores identifiers that do not belong to the selected target kind", () => {
    // A default-branch or environment run carries no preview branch id, so a
    // stray identifier must not split one target across two namespaces.
    const mainBranch = projectWorkflowRedisPrefix("proj-1", {
      runtimeTargetKind: "main_branch",
    });
    assertEquals(
      projectWorkflowRedisPrefix("proj-1", {
        runtimeTargetKind: "main_branch",
        runtimeTargetEnvironmentId: "env-1",
        runtimeTargetBranchId: "branch-1",
      }),
      mainBranch,
    );
    assertEquals(
      projectWorkflowRedisPrefix("proj-1", {
        runtimeTargetKind: "environment",
        runtimeTargetEnvironmentId: "env-1",
        runtimeTargetBranchId: "branch-1",
      }),
      projectWorkflowRedisPrefix("proj-1", {
        runtimeTargetKind: "environment",
        runtimeTargetEnvironmentId: "env-1",
      }),
    );
    assertEquals(
      projectWorkflowRedisPrefix("proj-1", {
        runtimeTargetKind: "preview_branch",
        runtimeTargetEnvironmentId: "env-1",
        runtimeTargetBranchId: "branch-1",
      }),
      projectWorkflowRedisPrefix("proj-1", {
        runtimeTargetKind: "preview_branch",
        runtimeTargetBranchId: "branch-1",
      }),
    );
  });

  it("namespaces durable workflow state per runtime target", () => {
    const main = projectWorkflowRedisPrefix("proj-1", {
      runtimeTargetKind: "main_branch",
    });
    const environment = projectWorkflowRedisPrefix("proj-1", {
      runtimeTargetKind: "environment",
      runtimeTargetEnvironmentId: "env-1",
    });
    const otherEnvironment = projectWorkflowRedisPrefix("proj-1", {
      runtimeTargetKind: "environment",
      runtimeTargetEnvironmentId: "env-2",
    });
    const preview = projectWorkflowRedisPrefix("proj-1", {
      runtimeTargetKind: "preview_branch",
      runtimeTargetBranchId: "branch-1",
    });

    assertEquals(new Set([main, environment, otherEnvironment, preview]).size, 4);
  });

  it("refuses to configure durable persistence without a project scope", () => {
    // An unscoped prefix would let one project's recovery scan enumerate
    // every other project's durable workflow keys, so an empty scope must
    // fail closed instead of falling back to a shared namespace.
    const error = assertThrows(() => projectWorkflowRedisConfig("")) as {
      slug?: string;
      detail?: string;
    };
    assertEquals(error.slug, "input-validation-failed");
    assertStringIncludes(error.detail ?? "", "requires a project scope");
  });
});

/** The waiting payload without its opaque boundary id, which must be a SHA-256 hex digest. */
function withoutWaitId(waiting: Record<string, unknown>): Record<string, unknown> {
  const { wait_id: waitId, ...rest } = waiting;
  assertMatch(String(waitId), /^w(\.[0-9a-f]{16})*$/);
  return rest;
}

function encodeDataStreamEvent(payload: Record<string, unknown>): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
}

function createStreamingAgent(
  id: string,
  text: string,
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number },
  onContext?: (context: Record<string, unknown> | undefined) => void,
): Agent {
  let capturedMessages: Message[] = [];

  return {
    id,
    config: {
      id,
      system: "Answer directly.",
      model: "anthropic/claude-sonnet-4-6",
    } as Agent["config"],
    generate: async () => {
      throw new Error("not used");
    },
    stream: async (input) => {
      onContext?.(input.context);
      capturedMessages = input.messages ?? [];
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encodeDataStreamEvent({ type: "message-start", messageId: "msg-1" }));
          controller.enqueue(encodeDataStreamEvent({ type: "text-start", id: "text-1" }));
          controller.enqueue(
            encodeDataStreamEvent({ type: "text-delta", id: "text-1", delta: text }),
          );
          controller.enqueue(encodeDataStreamEvent({ type: "text-end", id: "text-1" }));
          input.onFinish?.({
            text,
            messages: [],
            toolCalls: [],
            status: "completed",
            ...(usage ? { usage } : {}),
          });
          controller.close();
        },
      });

      return {
        toDataStreamResponse: () =>
          new Response(stream, { headers: { "Content-Type": "text/event-stream" } }),
      };
    },
    respond: async () => new Response("not used"),
    getMemory: () => {
      throw new Error("not used");
    },
    getMemoryStats: async () => ({
      totalMessages: capturedMessages.length,
      estimatedTokens: 0,
      type: "conversation",
    }),
    clearMemory: async () => {
      capturedMessages = [];
    },
  };
}

function createDeps(
  overrides: Partial<ProjectRunExecuteHandlerDeps> = {},
): ProjectRunExecuteHandlerDeps {
  return {
    runTask: async (options) => {
      options.onExecutionStarted?.();
      return { success: true, result: { synced: 12 }, durationMs: 42 };
    },
    findWorkflowById: async (target) =>
      target === "publish"
        ? {
          id: "publish",
          filePath: "workflows/publish.ts",
          exportName: "default",
          definition: { id: "publish", steps: [] },
        }
        : null,
    findEvalById: async (target) =>
      target === "eval:deep-research"
        ? {
          id: "eval:deep-research",
          name: "Deep research quality",
          filePath: "evals/deep-research.eval.ts",
          exportName: "default",
          definition: evalAgent({
            id: "eval:deep-research",
            target: "agent:researcher",
            dataset: datasets.inline([{ id: "q1", input: "France capital?" }]),
          }),
        }
        : null,
    createWorkflowClient: (config) => ({
      register: () => {},
      start: async (workflowId: string, input: unknown, options?: { runId?: string }) => {
        const runId = options?.runId ?? "workflow-run";
        config?.executor?.onStart?.({
          id: runId,
          workflowId,
          input,
          status: "running",
          nodeStates: {},
          currentNodes: [],
          context: { input, steps: {}, variables: {} },
          checkpoints: [],
          pendingApprovals: [],
          createdAt: new Date(),
          sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
        });
        return { runId };
      },
      getRun: async () => ({
        status: "completed",
        output: { deployed: true },
      }),
      cancel: async () => {},
      destroy: async () => {},
    }),
    runEval: async (definition, options) => ({
      kind: "eval-report",
      runId: options.runId ?? "eval-run",
      definitionId: definition.id,
      targetKind: definition.targetKind,
      target: definition.target,
      startedAt: "2026-06-20T10:00:00.000Z",
      endedAt: "2026-06-20T10:00:01.000Z",
      summary: { records: 1, passed: 1, failed: 0, passRate: 1, metrics: [] },
      records: [],
    }),
    createEvalAgentAdapter: () => async () => ({ text: "Paris" }),
    uploadEvalReport: async () => "evals/reports/default.json",
    executeKnowledgeIngest: async () => ({
      success: true,
      result: { kind: "knowledge_ingest", summary: { ingested_count: 1 } },
      logs: "knowledge ingest completed",
      duration_ms: 51,
    }),
    executeReleaseAssetBuild: async () => ({
      success: true,
      result: { state: "ready", moduleCount: 0, cssCount: 0, routeCount: 0 },
      logs: null,
      duration_ms: 10,
    }),
    executeDependencyArtifactBuild: async () => ({
      success: true,
      result: { state: "ready", assetCount: 2 },
      logs: null,
      duration_ms: 11,
    }),
    executeStyleArtifactBuild: async () => ({
      success: true,
      result: {
        state: "ready",
        artifactHash: "hash-1",
        assetPath: "/_vf/css/hash-1.css",
      },
      logs: null,
      duration_ms: 12,
    }),
    ensureProjectDiscovery: async () => {
      const discovery = createEmptyDiscoveryResult();
      discovery.tasks.set("sync-calendar-events", {
        name: "Sync calendar events",
        run: async () => ({ ok: true }),
      });
      return discovery;
    },
    sleep: async () => {},
    now: () => 0,
    ...overrides,
  };
}

const runTaskDefinition: ProjectRunExecuteHandlerDeps["runTask"] = async (options) => {
  const startedAt = performance.now();
  try {
    options.signal?.throwIfAborted();
    options.onExecutionStarted?.();
    const result = await options.task.definition.run({
      env: {},
      config: options.config ?? {},
      input: options.input ?? options.config ?? {},
      runId: options.runId,
      projectId: options.projectId,
      environmentId: options.environmentId,
      signal: options.signal,
      attempt: options.attempt ?? 1,
      ...(options.runChild === undefined ? {} : { runChild: options.runChild }),
    });
    return { success: true, result, durationMs: performance.now() - startedAt };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      durationMs: performance.now() - startedAt,
    };
  }
};

function requestJsonBody(
  init: Parameters<typeof globalThis.fetch>[1],
): Record<string, unknown> | null {
  const body = observeFetchRequestInit(init).body;
  return typeof body === "string" ? JSON.parse(body) as Record<string, unknown> : null;
}

async function signedRequest(
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  origin = "https://example.com",
): Promise<{ request: Request; publicKeyPem: string }> {
  const rawBody = JSON.stringify(body);
  const { jws, publicKeyPem } = await createControlPlaneSignature(rawBody, {
    requestId: String(body.runId),
    projectId: String(body.projectId),
    requestMethod: "POST",
    requestPath: path,
  });

  return {
    publicKeyPem,
    request: new Request(`${origin}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-veryfront-control-plane-jws": jws,
        ...headers,
      },
      body: rawBody,
    }),
  };
}

function createStyleArtifactCtx(
  publicKeyPem: string,
  options: {
    files: Array<{ path: string; content?: string }>;
    stylesheet?: string;
    stylesheetPath?: string;
    contentContext?: {
      sourceType: "branch" | "environment" | "release";
      projectSlug: string;
      branch?: string;
      environmentName?: string;
      releaseId?: string;
    };
    onGetAllSourceFiles?: () => void;
  },
): { ctx: HandlerContext; readCalls: string[]; sourceFileCalls: { count: number } } {
  const ctx = createCtx(publicKeyPem);
  const readCalls: string[] = [];
  const sourceFileCalls = { count: 0 };
  const stylesheetPath = options.stylesheetPath ?? "src/styles.css";
  const underlyingAdapter = {
    async getAllSourceFiles() {
      sourceFileCalls.count++;
      options.onGetAllSourceFiles?.();
      return options.files;
    },
    getContentContext() {
      return options.contentContext ?? {
        sourceType: "environment" as const,
        projectSlug: "demo-project",
        environmentName: "Preview",
      };
    },
  };

  ctx.projectDir = "/unrelated-runtime-dir";
  ctx.config = { tailwind: { stylesheet: stylesheetPath } };
  ctx.environmentName = "Preview";
  ctx.adapter = ({
    ...ctx.adapter,
    fs: {
      getUnderlyingAdapter: () => underlyingAdapter,
      async readFile(path: string) {
        readCalls.push(path);
        if (path === stylesheetPath && options.stylesheet !== undefined) {
          return options.stylesheet;
        }
        throw new Error(`Missing test file: ${path}`);
      },
    },
  } as unknown) as HandlerContext["adapter"];

  return { ctx, readCalls, sourceFileCalls };
}

function createStyleArtifactFetchRecorder(): {
  upserts: Record<string, unknown>[];
  fetch: typeof fetch;
} {
  const upserts: Record<string, unknown>[] = [];

  return {
    upserts,
    fetch: ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string"
        ? input
        : input instanceof Request
        ? input.url
        : input.toString();
      if (url.includes("/releases/release-1/files?")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: [
                {
                  id: "config",
                  version_id: "v-config",
                  path: "veryfront.config.ts",
                  type: "file",
                  content: 'export default { tailwind: { stylesheet: "src/styles.css" } };',
                  size: 60,
                  updated_at: "2026-10-10T00:00:00Z",
                },
                {
                  id: "page",
                  version_id: "v-page",
                  path: "pages/index.tsx",
                  type: "page",
                  content: 'export default () => <main className="px-4 text-red-500">Hi</main>;',
                  size: 60,
                  updated_at: "2026-10-10T00:00:00Z",
                },
                {
                  id: "css",
                  version_id: "v-css",
                  path: "src/styles.css",
                  type: "file",
                  content: "@tailwind utilities; .from-css { color: red; }",
                  size: 60,
                  updated_at: "2026-10-10T00:00:00Z",
                },
              ],
              page_info: { self: null, first: null, next: null, prev: null },
              release_id: "release-1",
              release_version: "1",
            }),
            { headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url.endsWith("/projects/demo-project/style-artifacts/current")) {
        const body = requestJsonBody(init) ?? {};
        upserts.push(body);
        const artifactHash = typeof body.artifact_hash === "string"
          ? body.artifact_hash
          : undefined;

        return Promise.resolve(
          new Response(
            JSON.stringify({
              status: body.status === "failed" ? "failed" : "ready",
              ...(artifactHash ? { artifact_hash: artifactHash } : {}),
              asset_path: artifactHash ? `/_vf/css/${artifactHash}.css` : undefined,
              content_type: "text/css; charset=utf-8",
              etag: artifactHash ? `"${artifactHash}"` : undefined,
              failure_reason: body.failure_reason,
              updated_at: "2026-07-08T00:00:00.000Z",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }

      return Promise.resolve(new Response("Not found", { status: 404, statusText: "Not Found" }));
    }) as typeof fetch,
  };
}

async function withEnvValue<T>(
  key: string,
  value: string,
  fn: () => Promise<T>,
): Promise<T> {
  const original = Deno.env.get(key);
  Deno.env.set(key, value);
  try {
    return await fn();
  } finally {
    if (original === undefined) Deno.env.delete(key);
    else Deno.env.set(key, original);
  }
}

describe("workflow capability transport boundary", () => {
  for (
    const redirectTarget of [
      "https://untrusted.example.test/collect",
      "http://api.veryfront.com/collect",
    ]
  ) {
    it(`keeps workflow capabilities on the host origin and refuses redirect to ${redirectTarget}`, async () => {
      const calls: Array<
        {
          url: string;
          redirect: RequestRedirect | undefined;
          authorization: string | null;
          writer: string | null;
        }
      > = [];
      const runId = "run_workflow_transport";
      const parentId = "11111111-1111-4111-8111-111111111111";
      // Unit routing fixture only; the real API remains the signature/attempt authority.
      const writer = `test.${
        btoa(
          JSON.stringify({
            tokenUse: "run_event_writer",
            runId,
            projectId: "proj-1",
            projectExecutionAttempt: {
              canonicalRunId: parentId,
              workerId: "worker",
              attemptId: "attempt",
            },
          }),
        )
      }.signature`;
      let localExecutions = 0;
      const handler = new ProjectRunExecuteHandler(createDeps({
        createWorkflowClient: (config) => ({
          register: () => {},
          start: async () => {
            assertExists(config?.executor?.stepExecutor?.runAgentNode);
            await config.executor.stepExecutor.runAgentNode({
              runId,
              nodeId: "research",
              agentId: "coordinator",
              input: "brief",
              execute: async () => {
                localExecutions++;
                return { success: true, output: {}, executionTime: 0 };
              },
            });
            return { runId };
          },
          getRun: async () => ({ status: "completed" }),
          cancel: async () => {},
          destroy: async () => {},
        }),
      }));
      const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
        runId,
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
      }, { "x-veryfront-run-event-token": writer, "x-token": "unit-parent-invocation" });
      await withEnv({
        VERYFRONT_API_BASE_URL: "https://api.veryfront.com///",
        VERYFRONT_API_URL: "",
      }, () =>
        withMockFetch(async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          const headers = new Headers(
            observeFetchRequestInit(init).headers ??
              (input instanceof Request ? input.headers : undefined),
          );
          calls.push({
            url,
            redirect: observeFetchRequestInit(init).redirect,
            authorization: headers.get("authorization"),
            writer: headers.get("x-veryfront-run-event-token"),
          });
          if (url.endsWith("/events")) return Response.json({ latest_event_id: 1 });
          return new Response(null, { status: 307, headers: { Location: redirectTarget } });
        }, () =>
          runWithProjectEnv({
            VERYFRONT_API_BASE_URL: "https://tenant.example.test",
            VERYFRONT_API_URL: "https://tenant.example.test",
          }, async () => {
            const ctx = createCtx(signed.publicKeyPem);
            ctx.projectId = "proj-1";
            const result = await handler.handle(sealIngressCredentials(signed.request), ctx);
            assertExists(result.response);
            const response = await result.response.json();
            assertEquals(response.success, false);
            assertStringIncludes(response.error, "redirect");
          })));
      // Node start, refused child admission, then the node's finish on the same host origin.
      assertEquals(calls.map((call) => call.url), [
        `https://api.veryfront.com/runs/${parentId}/events`,
        "https://api.veryfront.com/runs",
        `https://api.veryfront.com/runs/${parentId}/events`,
      ]);
      assertEquals(calls.map((call) => call.redirect), ["manual", "manual", "manual"]);
      assertEquals(calls[0]?.authorization, `Bearer ${writer}`);
      assertEquals(calls[1]?.authorization, "Bearer unit-parent-invocation");
      assertEquals(calls[1]?.writer, writer);
      assertEquals(calls[2]?.authorization, `Bearer ${writer}`);
      assertEquals(calls[2]?.writer, null);
      assertEquals(localExecutions, 0);
    });
  }

  for (const hasAgentNode of [false, true]) {
    it(`settles workflow lifecycle with unsupported host transport and agent node ${hasAgentNode}`, async () => {
      let localExecutions = 0;
      let created = false;
      const runId = `run_https_boundary_${hasAgentNode}`;
      const registry = new RunStopRegistry();
      const handler = new ProjectRunExecuteHandler(
        createDeps({
          createWorkflowClient: (config) => {
            created = true;
            return {
              register: () => {},
              start: async () => {
                if (hasAgentNode) {
                  assertExists(config?.executor?.stepExecutor?.runAgentNode);
                  await config.executor.stepExecutor.runAgentNode({
                    runId,
                    nodeId: "research",
                    agentId: "coordinator",
                    input: "brief",
                    execute: async () => {
                      localExecutions++;
                      return { success: true, output: {}, executionTime: 0 };
                    },
                  });
                }
                return { runId };
              },
              getRun: async () => ({ status: "completed", output: "done" }),
              waitForExecutionStopped: async () => true,
              cancel: async () => {},
              destroy: async () => {},
            };
          },
        }),
        undefined,
        registry,
      );
      const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
        runId,
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
      }, {
        "x-veryfront-run-event-token": createProjectRunEventToken({
          runId,
          projectId: "proj-1",
          canonicalRunId: "88888888-8888-4888-8888-888888888888",
        }),
      });
      await withEnv(
        {
          VERYFRONT_API_BASE_URL: "ftp://api.example.test",
          VERYFRONT_API_URL: "https://api.example.test",
        },
        () =>
          withMockFetch(() => {
            throw new Error("Unapproved transport must never send credentials");
          }, async () => {
            const result = await handler.handle(signed.request, createCtx(signed.publicKeyPem));
            assertExists(result.response);
            const response = await result.response.json();
            assertEquals(registry.requestStop(runId), { accepted: true, stopped: true });
            assertEquals(created, true, "workflow lifecycle must own transport failure cleanup");
            assertEquals(response.success, !hasAgentNode);
            if (hasAgentNode) assertStringIncludes(response.error, "HTTPS");
            assertEquals(
              localExecutions,
              0,
              "reject unapproved transport before executing an agent",
            );
          }),
      );
    });
  }
});

describe("server/handlers/request/project-run-execute.handler", () => {
  for (
    const [scenario, reasonCode, phase, status] of [
      ["invalid_input", "invalid_input", "parse_request", 400],
      ["unsupported_protocol", "control_plane_rejected", "parse_request", 400],
      ["invalid_json", "unexpected_refusal", "parse_request", 400],
      ["missing_signature", "control_plane_rejected", "verify_signature", 401],
      ["setup_failure", "unexpected_refusal", "setup_execution", 400],
    ] as const
  ) {
    it(`logs a safe reason when execute refuses ${scenario}`, async () => {
      const entries: Array<{ level: string; context?: Record<string, unknown> }> = [];
      const unsubscribe = __subscribeLogRecordEmitter((entry) => {
        if (entry.message === "Project run execute refused") entries.push(entry);
      });
      try {
        const signed = await signedRequest("/api/control-plane/runs/run_refused/execute", {
          runId: "run_refused",
          projectId: "proj-1",
          kind: "task",
          target: scenario === "invalid_input" ? "invalid-private-target" : "task:eval",
          ...(scenario === "unsupported_protocol" ? { schema_snapshot_protocol: 2 } : {}),
          input: { secret: "private-input-must-not-be-logged" },
        });
        const request = scenario === "invalid_json"
          ? new Request(signed.request.url, { method: "POST", body: "private-invalid-json" })
          : signed.request;
        if (scenario === "missing_signature") {
          request.headers.delete("x-veryfront-control-plane-jws");
        }
        const handler = new ProjectRunExecuteHandler(createDeps({
          ...(scenario === "setup_failure"
            ? {
              now: () => {
                throw new Error("private-setup-error");
              },
            }
            : {}),
        }));
        const result = await handler.handle(request, createCtx(signed.publicKeyPem));
        assertExists(result.response);
        assertEquals(result.response.status, status);
        assertEquals(entries.map(({ level, context }) => ({ level, context })), [{
          level: "warn",
          context: { reasonCode, phase, status },
        }]);
      } finally {
        unsubscribe();
      }
    });
  }

  for (
    const target of [
      "knowledge-ingest",
      "release-asset-build",
      "dependency-artifact-build",
      "style-artifact-build",
    ]
  ) {
    it(`omits runtime process attribution for invalid builtin ${target}`, async () => {
      const handler = new ProjectRunExecuteHandler();
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_builtin_refused/execute",
        {
          runId: "run_builtin_refused",
          projectId: "proj-1",
          kind: "task",
          target: `task:${target}`,
          config: target === "knowledge-ingest" ? { mode: "index_existing_canonical" } : {},
        },
      );
      await withMockFetch(() => {
        throw new Error("Invalid preflight must not make a request");
      }, async () => {
        const result = await handler.handle(request, createCtx(publicKeyPem));
        assertExists(result.response);
        assertEquals((await result.response.json()).success, false);
        for (const name of ["id", "mode", "name"]) {
          assertEquals(result.response.headers.get(`x-veryfront-runtime-${name}`), null);
        }
      });
    });
  }

  it("retains runtime process attribution when workflow dynamic steps fail after admission", async () => {
    let entries = 0;
    const definition = workflow({
      id: "publish",
      steps: () => {
        entries++;
        throw new Error("Workflow failed after actual entry");
      },
    }).definition as unknown as WorkflowDefinition;
    const handler = new ProjectRunExecuteHandler(createDeps({
      findWorkflowById: async () => ({
        id: "publish",
        filePath: "workflows/publish.ts",
        exportName: "default",
        definition,
      }),
      createWorkflowClient: (config) => createWorkflowClient(config),
    }));
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_workflow_failed/execute",
      {
        runId: "run_workflow_failed",
        projectId: "proj-1",
        kind: "workflow",
        target: "workflow:publish",
      },
    );
    const result = await handler.handle(request, createCtx(publicKeyPem));
    assertExists(result.response);
    const body = await result.response.json();
    assertEquals(entries, 1);
    assertEquals(body.success, false);
    assertStringIncludes(body.error, "Workflow failed after actual entry");
    const identity = getServiceRuntimeIdentity();
    assertEquals(result.response.headers.get("x-veryfront-runtime-id"), identity.id);
    assertEquals(result.response.headers.get("x-veryfront-runtime-mode"), identity.mode);
    assertEquals(
      result.response.headers.get("x-veryfront-runtime-name"),
      encodeURIComponent(identity.name),
    );
  });

  for (const mode of ["invalid", "throws"] as const) {
    it(`reports actual task entry for ${mode} task input or execution`, async () => {
      let entered = 0;
      const handler = new ProjectRunExecuteHandler(createDeps({
        ensureProjectDiscovery: async () => {
          const discovery = createEmptyDiscoveryResult();
          discovery.tasks.set("checked", {
            inputSchema: defineSchema((v) => v.object({ value: v.string() }))(),
            run: () => {
              entered++;
              throw new Error("Failure after actual entry");
            },
          });
          return discovery;
        },
        runTask: (options) => runTask(options, createInMemoryHostRuntime()),
      }));
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_checked/execute",
        {
          runId: "run_checked",
          projectId: "proj-1",
          kind: "task",
          target: "task:checked",
          input: { value: mode === "invalid" ? 1 : "ok" },
        },
      );
      const result = await handler.handle(request, createCtx(publicKeyPem));
      assertExists(result.response);
      assertEquals((await result.response.json()).success, false);
      assertEquals(entered, mode === "invalid" ? 0 : 1);
      const identity = getServiceRuntimeIdentity();
      assertEquals(
        result.response.headers.get("x-veryfront-runtime-id"),
        mode === "invalid" ? null : identity.id,
      );
    });
  }

  for (
    const refusal of [
      {
        name: "expired task",
        kind: "task",
        target: "task:sync-calendar-events",
        deadlineAt: "2000-01-01T00:00:00.000Z",
      },
      { name: "missing task", kind: "task", target: "task:missing" },
      { name: "eval without id", kind: "task", target: "task:eval" },
      { name: "missing eval", kind: "task", target: "task:eval", config: { eval_id: "missing" } },
      { name: "missing workflow", kind: "workflow", target: "workflow:missing" },
      {
        name: "missing workflow resume",
        kind: "workflow",
        target: "workflow:missing",
        resume: { type: "manual" },
      },
    ]
  ) {
    it(`omits runtime process attribution for ${refusal.name}`, async () => {
      const handler = new ProjectRunExecuteHandler(createDeps({ runTask: runTaskDefinition }));
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_refused/execute",
        {
          runId: "run_refused",
          projectId: "proj-1",
          ...refusal,
        },
      );
      const result = await handler.handle(request, createCtx(publicKeyPem));
      assertExists(result.response);
      assertEquals((await result.response.json()).success, false);
      for (const name of ["id", "mode", "name"]) {
        assertEquals(result.response.headers.get(`x-veryfront-runtime-${name}`), null);
      }
    });
  }

  for (const state of ["missing", "completed"] as const) {
    it(`omits runtime process attribution for an unadmitted ${state} workflow resume`, async () => {
      const deps = createDeps();
      const handler = new ProjectRunExecuteHandler(createDeps({
        createWorkflowClient: async (config, scope) => ({
          ...await deps.createWorkflowClient(config, scope),
          statePersistence: "durable",
          register: () => {},
          start: async () => {
            throw new Error("Resume must not start a new run");
          },
          getRun: async () =>
            state === "missing" ? null : ({ status: state, output: {}, currentNodes: [] }),
          cancel: async () => {},
          destroy: async () => {},
        }),
      }));
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_resume_refused/execute",
        {
          runId: "run_resume_refused",
          projectId: "proj-1",
          kind: "workflow",
          target: "workflow:publish",
          resume: { type: "manual" },
        },
      );
      const result = await handler.handle(request, createCtx(publicKeyPem));
      assertExists(result.response);
      for (const name of ["id", "mode", "name"]) {
        assertEquals(result.response.headers.get(`x-veryfront-runtime-${name}`), null);
      }
    });
  }

  for (const kind of ["task", "workflow"] as const) {
    it(`returns runtime process attribution for an accepted ${kind}`, async () => {
      const handler = new ProjectRunExecuteHandler(createDeps());
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_process/execute",
        {
          runId: "run_process",
          projectId: "proj-1",
          kind,
          target: kind === "task" ? "task:sync-calendar-events" : "workflow:publish",
        },
      );
      const result = await handler.handle(request, createCtx(publicKeyPem));
      assertExists(result.response);
      assertEquals(result.response.status, 200);
      const identity = getServiceRuntimeIdentity();
      assertEquals(result.response.headers.get("x-veryfront-runtime-id"), identity.id);
      assertEquals(result.response.headers.get("x-veryfront-runtime-mode"), "service");
      const body = await result.response.json();
      assertEquals(body.success, true);
      assertEquals(body.result, kind === "task" ? { synced: 12 } : { deployed: true });
    });
  }

  for (const kind of ["task", "workflow"] as const) {
    it(`protects accepted ${kind} attribution from a replaced header setter`, async () => {
      const handler = new ProjectRunExecuteHandler(createDeps());
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_process_patched/execute",
        {
          runId: "run_process_patched",
          projectId: "proj-1",
          kind,
          target: kind === "task" ? "task:sync-calendar-events" : "workflow:publish",
        },
      );
      const originalSet = Headers.prototype.set;
      try {
        Headers.prototype.set = function (name: string, value: string) {
          return originalSet.call(
            this,
            name,
            name.startsWith("x-veryfront-runtime-") ? "forged" : value,
          );
        };
        const result = await handler.handle(request, createCtx(publicKeyPem));
        assertExists(result.response);
        const identity = getServiceRuntimeIdentity();
        assertEquals(result.response.headers.get("x-veryfront-runtime-id"), identity.id);
        assertEquals(result.response.headers.get("x-veryfront-runtime-mode"), identity.mode);
        assertEquals(
          result.response.headers.get("x-veryfront-runtime-name"),
          encodeURIComponent(identity.name),
        );
      } finally {
        Headers.prototype.set = originalSet;
      }
    });

    it(`omits ${kind} attribution when observation admission rejects`, async () => {
      let started = false;
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: async () => {
          started = true;
          throw new Error("must not execute");
        },
        findWorkflowById: async () => {
          started = true;
          throw new Error("must not execute");
        },
      }));
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_process_refused/execute",
        {
          runId: "run_process_refused",
          projectId: "proj-1",
          kind,
          target: kind === "task" ? "task:sync-calendar-events" : "workflow:publish",
        },
        { "X-Veryfront-Inference-Token": "process-attribution-admission-canary" },
      );
      const result = await handler.handle(request, createCtx(publicKeyPem));
      assertExists(result.response);
      assertEquals((await result.response.json()).success, false);
      assertEquals(started, false);
      for (const name of ["id", "mode", "name"]) {
        assertEquals(result.response.headers.get(`x-veryfront-runtime-${name}`), null);
      }
    });
  }

  afterAll(async () => {
    await stopEsbuild();
  });

  for (
    const refusal of [
      {
        body: { kind: "task", target: "task:echo-input", canonicalRunId: "run_not_uuid" },
        error: "Invalid canonicalRunId",
      },
      {
        body: { kind: "task", target: "task:eval", executionAttemptId: "not-a-uuid" },
        error: "Invalid executionAttemptId",
      },
      {
        body: { kind: "task", target: "task:eval", runCreatedByUserId: "not-a-uuid" },
        error: "Invalid runCreatedByUserId",
      },
      { body: { kind: "task", target: "echo-input" }, error: "Invalid task target" },
      { body: { kind: "workflow", target: "publish" }, error: "Invalid workflow target" },
      {
        body: { kind: "task", target: "task:echo-input", deadlineAt: "invalid" },
        error: "Invalid deadlineAt",
      },
    ]
  ) {
    it(`returns the execute request validation detail: ${refusal.error}`, async () => {
      const handler = new ProjectRunExecuteHandler(createDeps());
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_1/execute",
        { runId: "run_1", projectId: "p", ...refusal.body },
      );
      const result = await handler.handle(request, createCtx(publicKeyPem));
      assertExists(result.response);
      assertEquals(result.response.status, 400);
      assertEquals(result.response.headers.get("x-veryfront-runtime-id"), null);
      assertEquals(await result.response.json(), { error: refusal.error });
    });
  }

  it("rejects a canonical parent identity changed after signing the public runtime request", async () => {
    let executions = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        executions++;
        return { success: true, durationMs: 0 };
      },
    }));
    const body = {
      runId: "run_public_parent",
      canonicalRunId: "88888888-8888-4888-8888-888888888888",
      projectId: "proj-1",
      kind: "task",
      target: "task:echo-input",
    };
    const signed = await signedRequest("/api/control-plane/runs/run_public_parent/execute", body);
    const altered = new Request(signed.request.url, {
      method: "POST",
      headers: signed.request.headers,
      body: JSON.stringify({ ...body, canonicalRunId: "99999999-9999-4999-8999-999999999999" }),
    });
    const result = await handler.handle(altered, createCtx(signed.publicKeyPem));
    assertExists(result.response);
    assertEquals(result.response.status, 401);
    assertEquals(executions, 0);
  });

  it("keeps unexpected execute request errors generic", async () => {
    const handler = new ProjectRunExecuteHandler(createDeps());
    const { publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_1/execute",
      { runId: "run_1", projectId: "p", kind: "task", target: "task:echo-input" },
    );
    const request = new Request("https://example.com/api/control-plane/runs/run_1/execute", {
      method: "POST",
      body: new ReadableStream({
        start(controller) {
          controller.error(new Error("private transport diagnostic"));
        },
      }),
    });
    const result = await handler.handle(request, createCtx(publicKeyPem));
    assertExists(result.response);
    assertEquals(result.response.status, 400);
    assertEquals(await result.response.json(), { error: "Invalid project run execute request" });
  });

  for (
    const deadlineAt of [
      "invalid",
      12,
      "2026-09-29Tgarbage",
      "2099-01-01T00:00:00",
      "2099-02-30T00:00:00Z",
      "2099-01-01T24:00:00Z",
      "2000-01-01T00:00:00.000Z",
    ]
  ) {
    it(`does not start task code for an invalid or expired deadline: ${deadlineAt}`, async () => {
      let started = false;
      const handler = new ProjectRunExecuteHandler(
        createDeps({
          runTask: async () => {
            started = true;
            return { success: true, durationMs: 0 };
          },
        }),
      );
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_deadline/execute",
        {
          runId: "run_deadline",
          kind: "task",
          target: "task:sync-calendar-events",
          projectId: "proj-1",
          deadlineAt,
        },
      );
      const result = await handler.handle(request, createCtx(publicKeyPem));
      assertExists(result.response);
      assertEquals(started, false);
      if (deadlineAt === "2000-01-01T00:00:00.000Z") {
        assertEquals(result.response.status, 200);
        assertEquals((await result.response.json()).error_code, "RUN_TIMEOUT");
      } else assertEquals(result.response.status, 400);
    });
  }

  it("reports every durable workflow-node child dependency with all-of semantics", async () => {
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => ({
        statePersistence: "durable",
        register: () => {},
        start: async (_workflowId: string, _input: unknown, options?: { runId?: string }) => ({
          runId: options?.runId ?? "workflow-run",
        }),
        getRun: async () => ({
          status: "waiting",
          currentNodes: ["durable-children"],
          nodeStates: {
            "durable-children": {
              status: "running",
              _waitInstanceId: "wait-children",
              input: { type: "child_run", runIds: ["run_child_1", "run_child_2"] },
            },
          },
          pendingApprovals: [],
        }),
        getPendingEventWaits: async () => [],
        cancel: async () => {},
        destroy: async () => {},
      }),
    }));
    const runId = "run_workflow_waiting_on_children";
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      {
        runId,
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
      },
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    const payload = await result.response.json();
    assertEquals(payload.status, "waiting");
    assertEquals(payload.waiting_reason, "child_run");
    assertMatch(payload.waiting.wait_id, /^w\.[0-9a-f]{16}(?:\.[0-9a-f]{16})*$/);
    assertEquals(payload.waiting_on, [
      {
        kind: "run",
        run_id: "run_child_1",
        correlation: { kind: "workflow_node", id: "durable-children" },
      },
      {
        kind: "run",
        run_id: "run_child_2",
        correlation: { kind: "workflow_node", id: "durable-children" },
      },
    ]);
  });

  it("reports a workflow that calls a missing agent as AGENT_NOT_FOUND", async () => {
    const message = "Step todo calls agent replace-me, which does not exist in this project";

    const missing = await executeFailedWorkflow(
      { message, code: "AGENT_NOT_FOUND" },
      "run_workflow_missing_agent",
    );
    assertEquals(missing.success, false);
    assertEquals(missing.error_code, "AGENT_NOT_FOUND");
    assertStringIncludes(missing.error, message);

    const generic = await executeFailedWorkflow({ message }, "run_workflow_generic_failure");
    assertEquals(generic.success, false);
    assertEquals(generic.error_code, undefined);
  });

  it("fails the bridge response when parallel child-run waits exceed the aggregate cap", async () => {
    const childIds = (prefix: string) =>
      Array.from({ length: 600 }, (_, index) => `run_${prefix}_${index}`);
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => ({
        statePersistence: "durable",
        register: () => {},
        start: async (_workflowId: string, _input: unknown, options?: { runId?: string }) => ({
          runId: options?.runId ?? "workflow-run",
        }),
        getRun: async () => ({
          status: "waiting",
          currentNodes: ["first-children", "second-children"],
          nodeStates: {
            "first-children": {
              status: "running",
              _waitInstanceId: "wait-first",
              input: { type: "child_run", runIds: childIds("first") },
            },
            "second-children": {
              status: "running",
              _waitInstanceId: "wait-second",
              input: { type: "child_run", runIds: childIds("second") },
            },
          },
          pendingApprovals: [],
        }),
        getPendingEventWaits: async () => [],
        cancel: async () => {},
        destroy: async () => {},
      }),
    }));
    const runId = "run_workflow_too_many_child_dependencies";
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      { runId, kind: "workflow", target: "workflow:publish", projectId: "proj-1" },
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, false);
    assertStringIncludes(payload.error, "at most 1000 child-run dependencies");
    assertEquals(payload.waiting_on, undefined);
  });

  it("preserves a successful task result within its deadline", async () => {
    const handler = new ProjectRunExecuteHandler(createDeps());
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_deadline/execute",
      {
        runId: "run_deadline",
        kind: "task",
        target: "task:sync-calendar-events",
        projectId: "proj-1",
        deadlineAt: new Date(Date.now() + 30_000).toISOString(),
      },
    );
    const result = await handler.handle(request, createCtx(publicKeyPem));
    assertExists(result.response);
    assertEquals((await result.response.json()).result, { synced: 12 });
  });

  for (const discoveryThrows of [false, true]) {
    it(`does not start task code when discovery blocks past the deadline (throws: ${discoveryThrows})`, async () => {
      const deps = createDeps();
      const deadline = Date.now() + 100;
      let started = false;
      const handler = new ProjectRunExecuteHandler(createDeps({
        ensureProjectDiscovery: async (ctx) => {
          const discovery = await deps.ensureProjectDiscovery(ctx);
          while (Date.now() <= deadline) { /* simulate synchronous module initialization */ }
          if (discoveryThrows) throw new Error("discovery failed after deadline");
          return discovery;
        },
        runTask: async () => {
          started = true;
          return { success: true, durationMs: 0 };
        },
      }));
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_deadline/execute",
        {
          runId: "run_deadline",
          kind: "task",
          target: "task:sync-calendar-events",
          projectId: "proj-1",
          deadlineAt: new Date(deadline).toISOString(),
        },
      );
      const result = await handler.handle(request, createCtx(publicKeyPem));
      assertExists(result.response);
      assertEquals((await result.response.json()).error_code, "RUN_TIMEOUT");
      assertEquals(started, false);
    });
  }

  it("enforces the deadline despite task changes to the clock and abort method", async () => {
    const originalNow = Date.now;
    const originalAbort = AbortController.prototype.abort;
    const deadline = originalNow() + 100;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        while (originalNow() <= deadline) { /* simulate blocking task code */ }
        Date.now = () => 0;
        AbortController.prototype.abort = () => {
          throw new Error("patched abort");
        };
        return { success: true, result: "late", durationMs: 100 };
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_deadline/execute",
      {
        runId: "run_deadline",
        kind: "task",
        target: "task:sync-calendar-events",
        projectId: "proj-1",
        deadlineAt: new Date(deadline).toISOString(),
      },
    );
    try {
      const result = await handler.handle(request, createCtx(publicKeyPem));
      assertExists(result.response);
      const body = await result.response.json();
      assertEquals(body.success, false);
      assertEquals(body.error_code, "RUN_TIMEOUT");
    } finally {
      Date.now = originalNow;
      AbortController.prototype.abort = originalAbort;
    }
  });

  for (const scope of ["inherited", "accessor"] as const) {
    it(`ignores ${scope} task deadline clocks in host dependencies`, async () => {
      let clockReads = 0;
      const unexpectedClock = {
        now: () => {
          clockReads++;
          throw new Error("untrusted deadline clock");
        },
        setTimeout: globalThis.setTimeout,
        clearTimeout: globalThis.clearTimeout,
      };
      const deps = createDeps({});
      if (scope === "inherited") {
        Object.setPrototypeOf(deps, { taskDeadlineClock: unexpectedClock });
      } else {
        Object.defineProperty(deps, "taskDeadlineClock", {
          get() {
            clockReads++;
            return unexpectedClock;
          },
        });
      }
      const handler = new ProjectRunExecuteHandler(deps);
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_deadline/execute",
        {
          runId: "run_deadline",
          kind: "task",
          target: "task:sync-calendar-events",
          projectId: "proj-1",
          deadlineAt: new Date(Date.now() - 1).toISOString(),
        },
      );
      const result = await handler.handle(request, createCtx(publicKeyPem));
      assertExists(result.response);
      assertEquals((await result.response.json()).error_code, "RUN_TIMEOUT");
      assertEquals(clockReads, 0);
    });
  }

  it("preserves the result when task code replaces timer cleanup", async () => {
    const originalClearTimeout = globalThis.clearTimeout;
    const now = systemTaskDeadlineClock.now();
    const handler = new ProjectRunExecuteHandler(
      createDeps({
        runTask: async () => {
          globalThis.clearTimeout = () => {
            throw new Error("patched cleanup");
          };
          return { success: true, result: "finished", durationMs: 0 };
        },
      }),
      { ...systemTaskDeadlineClock, now: () => now },
    );
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_deadline/execute",
      {
        runId: "run_deadline",
        kind: "task",
        target: "task:sync-calendar-events",
        projectId: "proj-1",
        deadlineAt: new Date(now + 100).toISOString(),
      },
    );
    try {
      const result = await handler.handle(request, createCtx(publicKeyPem));
      assertExists(result.response);
      assertEquals((await result.response.json()).result, "finished");
    } finally {
      globalThis.clearTimeout = originalClearTimeout;
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  });

  for (
    const target of [
      "knowledge-ingest",
      "release-asset-build",
      "dependency-artifact-build",
      "style-artifact-build",
    ]
  ) {
    it(`stops reserved task side effects when the run is cancelled: ${target}`, async () => {
      let receivedSignal: AbortSignal | undefined;
      let sideEffects = 0;
      const started = Promise.withResolvers<void>();
      const execute = async (input: unknown) => {
        receivedSignal = (input as { signal?: AbortSignal }).signal;
        started.resolve();
        if (!receivedSignal) return { success: true };
        await new Promise<void>((resolve) =>
          receivedSignal!.addEventListener("abort", () => resolve(), { once: true })
        );
        receivedSignal.throwIfAborted();
        sideEffects++;
        return { success: true };
      };
      const handler = new ProjectRunExecuteHandler(
        createDeps({
          executeKnowledgeIngest: execute,
          executeReleaseAssetBuild: execute,
          executeDependencyArtifactBuild: execute,
          executeStyleArtifactBuild: execute,
        }),
      );
      const signed = await signedRequest(
        "/api/control-plane/runs/run_cancel/execute",
        {
          runId: "run_cancel",
          kind: "task",
          target: `task:${target}`,
          projectId: "proj-1",
        },
      );
      const controller = new AbortController();
      const request = new Request(signed.request, { signal: controller.signal });

      const pending = handler.handle(request, createCtx(signed.publicKeyPem));
      await started.promise;
      controller.abort(new Error("run cancelled"));
      const result = await pending;

      assertExists(result.response);
      assertExists(receivedSignal);
      assertEquals(receivedSignal.aborted, true);
      assertEquals(sideEffects, 0);
      assertEquals((await result.response.json()).success, false);
    });

    it(`stops reserved task side effects when its deadline expires: ${target}`, async () => {
      const clock = manualTaskDeadlineClock();
      const started = Promise.withResolvers<void>();
      let receivedSignal: AbortSignal | undefined;
      let sideEffects = 0;
      const execute = async (input: unknown) => {
        receivedSignal = (input as { signal?: AbortSignal }).signal;
        started.resolve();
        if (!receivedSignal) return { success: true };
        await new Promise<void>((resolve) =>
          receivedSignal!.addEventListener("abort", () => resolve(), { once: true })
        );
        receivedSignal.throwIfAborted();
        sideEffects++;
        return { success: true };
      };
      const handler = new ProjectRunExecuteHandler(
        createDeps({
          executeKnowledgeIngest: execute,
          executeReleaseAssetBuild: execute,
          executeDependencyArtifactBuild: execute,
          executeStyleArtifactBuild: execute,
        }),
        clock,
      );
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_deadline/execute",
        {
          runId: "run_deadline",
          kind: "task",
          target: `task:${target}`,
          projectId: "proj-1",
          deadlineAt: new Date(clock.now() + 25).toISOString(),
        },
      );

      const pending = handler.handle(request, createCtx(publicKeyPem));
      await Promise.race([
        started.promise,
        pending.then(() => {
          throw new Error("Deadline test completed before executor admission");
        }),
      ]);
      clock.advance(25);
      const result = await pending;

      assertExists(result.response);
      assertExists(receivedSignal);
      assertEquals(receivedSignal.aborted, true);
      assertEquals(sideEffects, 0);
      assertEquals((await result.response.json()).error_code, "RUN_TIMEOUT");
    });

    it(`bounds a non-cooperative reserved task: ${target}`, async () => {
      let finish: (() => void) | undefined;
      const execute = async () => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return { success: true };
      };
      const handler = new ProjectRunExecuteHandler(
        createDeps({
          executeKnowledgeIngest: execute,
          executeReleaseAssetBuild: execute,
          executeDependencyArtifactBuild: execute,
          executeStyleArtifactBuild: execute,
        }),
      );
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_deadline/execute",
        {
          runId: "run_deadline",
          kind: "task",
          target: `task:${target}`,
          projectId: "proj-1",
          deadlineAt: new Date(Date.now() + 100).toISOString(),
        },
      );
      const guard = setTimeout(() => finish?.(), 1_000);
      try {
        const result = await handler.handle(request, createCtx(publicKeyPem));
        assertExists(result.response);
        assertEquals((await result.response.json()).error_code, "RUN_TIMEOUT");
      } finally {
        clearTimeout(guard);
        finish?.();
      }
    });

    it(`refuses an expired reserved task: ${target}`, async () => {
      let started = false;
      const execute = async () => {
        started = true;
        return { success: true };
      };
      const handler = new ProjectRunExecuteHandler(
        createDeps({
          executeKnowledgeIngest: execute,
          executeReleaseAssetBuild: execute,
          executeDependencyArtifactBuild: execute,
          executeStyleArtifactBuild: execute,
        }),
      );
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_deadline/execute",
        {
          runId: "run_deadline",
          kind: "task",
          target: `task:${target}`,
          projectId: "proj-1",
          deadlineAt: "2000-01-01T00:00:00Z",
        },
      );
      const result = await handler.handle(request, createCtx(publicKeyPem));
      assertExists(result.response);
      assertEquals((await result.response.json()).error_code, "RUN_TIMEOUT");
      assertEquals(started, false);
    });
  }

  for (
    const [name, cooperative, maskAborted] of [
      ["hands the task an abort signal that fires at the invocation deadline", true, false],
      [
        "answers with an explicit timeout when a task ignores the signal past its deadline",
        false,
        false,
      ],
      ["preserves timeout classification when a task masks the aborted flag", true, true],
    ] as const
  ) {
    it(name, async () => {
      const clock = manualTaskDeadlineClock();
      const started = Promise.withResolvers<void>();
      let signal: AbortSignal | undefined;
      let settle: (() => void) | undefined;
      const handler = new ProjectRunExecuteHandler(
        createDeps({
          runTask: async (options) => {
            signal = options.signal;
            started.resolve();
            await new Promise<void>((resolve) => {
              settle = resolve;
              if (cooperative) {
                signal?.addEventListener("abort", () => {
                  if (maskAborted) Object.defineProperty(signal, "aborted", { value: false });
                  resolve();
                }, {
                  once: true,
                });
              }
            });
            return { success: true, result: "late", durationMs: 1 };
          },
        }),
        clock,
      );
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_deadline/execute",
        {
          runId: "run_deadline",
          kind: "task",
          target: "task:sync-calendar-events",
          projectId: "proj-1",
          deadlineAt: new Date(clock.now() + 100).toISOString(),
        },
      );
      let guard: ReturnType<typeof setTimeout> | undefined;
      try {
        const pending = handler.handle(request, createCtx(publicKeyPem));
        await Promise.race([
          started.promise,
          pending.then(() => {
            throw new Error("Deadline test completed before executor admission");
          }),
        ]);
        clock.advance(100);
        const result = await Promise.race([
          pending,
          new Promise<never>((_resolve, reject) => {
            guard = setTimeout(
              () => reject(new Error("execution exceeded deadline grace")),
              1_000,
            );
          }),
        ]);
        assertExists(signal);
        assertEquals(signal.aborted, !maskAborted);
        assertExists(result.response);
        const body = await result.response.json();
        assertEquals(body.success, false);
        assertEquals(body.error_code, "RUN_TIMEOUT");
        assertStringIncludes(body.error, "deadline");
        assertStringIncludes(body.error, "non-cooperative");
      } finally {
        clearTimeout(guard);
        settle?.();
      }
    });
  }

  // The API numbers attempts under backoff_limit.
  it("#2100 hands the invocation attempt to the task runner", async () => {
    let receivedAttempt: number | undefined;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: (options) => {
        receivedAttempt = options.attempt;
        return Promise.resolve({ success: true, result: null, durationMs: 1 });
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_attempt/execute",
      {
        runId: "run_attempt",
        kind: "task",
        target: "task:sync-calendar-events",
        projectId: "proj-1",
        attempt: 3,
      },
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(receivedAttempt, 3);
  });

  for (const attempt of [0, -1, 1.5, "2"]) {
    it(`#2100 rejects an invalid attempt number: ${JSON.stringify(attempt)}`, async () => {
      let started = false;
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: () => {
          started = true;
          return Promise.resolve({ success: true, durationMs: 0 });
        },
      }));
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_attempt/execute",
        {
          runId: "run_attempt",
          kind: "task",
          target: "task:sync-calendar-events",
          projectId: "proj-1",
          attempt,
        },
      );

      const result = await handler.handle(request, createCtx(publicKeyPem));

      assertExists(result.response);
      assertEquals(result.response.status, 400);
      assertEquals(started, false);
    });
  }

  for (const retryable of [true, undefined]) {
    it(`#2100 answers a ${retryable ? "RetryableError" : "final"} task failure with retryable: ${retryable}`, async () => {
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: () =>
          Promise.resolve({
            success: false,
            error: "Transient failure on attempt 1",
            durationMs: 1,
            ...(retryable ? { retryable } : {}),
          }),
      }));
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_retryable/execute",
        {
          runId: "run_retryable",
          kind: "task",
          target: "task:sync-calendar-events",
          projectId: "proj-1",
          attempt: 1,
        },
      );

      const result = await handler.handle(request, createCtx(publicKeyPem));

      assertExists(result.response);
      const body = await result.response.json();
      assertEquals(body.success, false);
      assertEquals(body.retryable, retryable);
    });
  }

  // Business input is any JSON value and reaches the
  // task separately from config.
  it("#2091 forwards non-object task input to the runner", async () => {
    let received: { input?: unknown; config?: unknown } = {};
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: (options) => {
        received = { input: options.input, config: options.config };
        return Promise.resolve({ success: true, result: options.input, durationMs: 1 });
      },
    }));
    const body = {
      runId: "run_task_input",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
      config: { dry_run: true },
      input: ["INV-7731", "Harbor Office"],
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_task_input/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(received, { input: ["INV-7731", "Harbor Office"], config: { dry_run: true } });
    assertEquals((await result.response.json()).result, ["INV-7731", "Harbor Office"]);
  });

  it("#2108 returns schema identities, violations and the input validation code on the wire", async () => {
    const violation = {
      phase: "output" as const,
      reason: "invalid" as const,
      schema_sha256: "b".repeat(64),
      errors: [{ path: "/confidence", message: "must be number" }],
      detected_at: "2026-09-30T00:00:00.000Z",
    };
    let receivedRunId: string | undefined;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: (options) => {
        receivedRunId = options.runId;
        return Promise.resolve({
          success: true,
          result: { confidence: "high" },
          durationMs: 1,
          inputSchemaSha256: "a".repeat(64),
          outputSchemaSha256: "b".repeat(64),
          schemaViolation: violation,
        });
      },
    }));
    const body = {
      runId: "run_task_schema",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_task_schema/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(receivedRunId, "run_task_schema");
    assertEquals(payload.input_schema_sha256, "a".repeat(64));
    assertEquals(payload.output_schema_sha256, "b".repeat(64));
    assertEquals(payload.schema_violation, violation);
    assertEquals("error_code" in payload, false);
  });

  it("#2108 omits schema fields for a schema-less task so the response is unchanged", async () => {
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: () =>
        Promise.resolve({
          success: true,
          result: 1,
          durationMs: 1,
          inputSchemaSha256: null,
          outputSchemaSha256: null,
          schemaViolation: null,
        }),
    }));
    const body = {
      runId: "run_task_plain",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_task_plain/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(Object.keys(await result.response.json()).sort(), [
      "duration_ms",
      "logs",
      "result",
      "success",
    ]);
  });

  it("#2108 reports INPUT_VALIDATION_FAILED with the validation errors", async () => {
    const errors = [{ path: "/ticketText", message: "must be string" }];
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: () =>
        Promise.resolve({
          success: false,
          error: "input failed inputSchema validation",
          errorCode: "INPUT_VALIDATION_FAILED",
          errorDetail: { errors },
          durationMs: 0,
          inputSchemaSha256: "a".repeat(64),
          outputSchemaSha256: null,
          schemaViolation: null,
        }),
    }));
    const body = {
      runId: "run_task_bad_input",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
      input: { ticketText: 42 },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_task_bad_input/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, false);
    assertEquals(payload.error_code, "INPUT_VALIDATION_FAILED");
    assertEquals(payload.error_detail, { errors });
    assertEquals(payload.result, undefined);
  });

  it("#2105 leaves task input undefined when the request carries none", async () => {
    let received: { hasInput?: boolean } = {};
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: (options) => {
        received = { hasInput: options.input !== undefined };
        return Promise.resolve({ success: true, result: null, durationMs: 1 });
      },
    }));
    const body = {
      runId: "run_task_no_input",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
      config: { ticket: "T-legacy" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_task_no_input/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(received, { hasInput: false });
  });

  for (const input of ["a string", ["INV-7731"], 42, false]) {
    it(`#2105 starts a workflow with non-object input ${JSON.stringify(input)} unchanged`, async () => {
      let startedInput: unknown = "unset";
      const handler = new ProjectRunExecuteHandler(createDeps({
        createWorkflowClient: () => ({
          register: () => {},
          start: (_workflowId: string, received: unknown, options?: { runId?: string }) => {
            startedInput = received;
            return Promise.resolve({ runId: options?.runId ?? "workflow-run" });
          },
          getRun: () => Promise.resolve({ status: "completed", output: null }),
          cancel: async () => {},
          destroy: () => Promise.resolve(),
        }),
      }));
      const body = {
        runId: "run_workflow_array",
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
        input,
      };
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_workflow_array/execute",
        body,
      );

      const result = await handler.handle(request, createCtx(publicKeyPem));

      assertExists(result.response);
      assertEquals(result.response.status, 200);
      assertEquals(startedInput, input);
    });
  }

  it("#2105 starts a workflow with {} when its input is null", async () => {
    let startedInput: unknown = "unset";
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => ({
        register: () => {},
        start: (_workflowId: string, received: unknown, options?: { runId?: string }) => {
          startedInput = received;
          return Promise.resolve({ runId: options?.runId ?? "workflow-run" });
        },
        getRun: () => Promise.resolve({ status: "completed", output: null }),
        cancel: async () => {},
        destroy: () => Promise.resolve(),
      }),
    }));
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_workflow_null/execute",
      {
        runId: "run_workflow_null",
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
        input: null,
      },
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(startedInput, {});
  });

  it("executes a release-bound webhook only on the signed environment and release", async () => {
    let calls = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: () => {
        calls++;
        return Promise.resolve({ success: true, result: 1, durationMs: 1 });
      },
    }));
    const environmentId = "11111111-1111-4111-8111-111111111111";
    const releaseId = "22222222-2222-4222-8222-222222222222";
    const body = {
      runId: "run_task_1",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
      runtimeTargetKind: "environment_release",
      runtimeTargetEnvironmentId: environmentId,
      runtimeTargetReleaseId: releaseId,
    };
    const invoke = async (payload: Record<string, unknown>, context: Partial<HandlerContext>) => {
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_task_1/execute",
        payload,
      );
      const result = await handler.handle(request, { ...createCtx(publicKeyPem), ...context });
      assertExists(result.response);
      return result.response.status;
    };
    const live = { environmentId, releaseId };
    assertEquals(await invoke(body, live), 200);
    assertEquals(await invoke(body, { ...live, releaseId: "changed" }), 409);
    assertEquals(await invoke(body, { ...live, environmentId: "other" }), 409);
    assertEquals(await invoke(body, {}), 409);
    assertEquals(
      await invoke({ ...body, kind: "workflow", target: "workflow:triage" }, { environmentId }),
      409,
    );
    assertEquals(await invoke({ ...body, runtimeTargetReleaseId: undefined }, live), 400);
    assertEquals(await invoke({ ...body, runtimeTargetKind: "environment" }, live), 400);
    assertEquals(calls, 1);
  });

  it(
    "gives a task the web caches of the environment that it was signed for",
    { ignore: !isDeno },
    async () => {
      const environmentId = "11111111-1111-4111-8111-111111111111";
      const name = `task-${crypto.randomUUID()}`;
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: async () => {
          await caches.open(name);
          return { success: true, result: 1, durationMs: 1 };
        },
      }));
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_task_1/execute",
        {
          runId: "run_task_1",
          kind: "task",
          target: "task:sync-calendar-events",
          projectId: "proj-1",
          runtimeTargetKind: "environment",
          runtimeTargetEnvironmentId: environmentId,
        },
      );
      const context = { ...createCtx(publicKeyPem), environmentId: "other" };
      const owner = { projectId: "proj-1", projectSlug: context.projectSlug };
      cacheSpaces.requireProject();
      try {
        const result = await cacheSpaces.run(
          { ...owner, environmentId: "other" },
          () => handler.handle(request, context),
        );
        assertExists(result.response);
        assertEquals(result.response.status, 200);
        await result.response.text();
        const removed = (id: string) =>
          cacheSpaces.run({ ...owner, environmentId: id }, () => caches.delete(name));
        assertEquals([await removed("other"), await removed(environmentId)], [false, true]);
      } finally {
        cacheSpaces.restoreForTests();
      }
    },
  );

  it("runs a discovered task and returns canonical runtime execution output", async () => {
    let receivedConfig: Record<string, unknown> | undefined;
    let receivedEnvironmentId: string | undefined;
    let receivedRunId: string | undefined;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async (options) => {
        receivedConfig = options.config;
        receivedEnvironmentId = options.environmentId;
        receivedRunId = options.runId;
        return {
          success: true,
          result: { synced: 12 },
          durationMs: 42,
        };
      },
    }));
    const body = {
      runId: "run_task_1",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
      runtimeTargetKind: "environment",
      runtimeTargetEnvironmentId: "11111111-1111-4111-8111-111111111111",
      config: { dry_run: true },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_task_1/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(receivedRunId, "run_task_1");
    assertEquals(result.response.status, 200);
    assertEquals(await result.response.json(), {
      success: true,
      result: { synced: 12 },
      duration_ms: 42,
      logs: null,
    });
    assertEquals(receivedConfig, { dry_run: true });
    assertEquals(receivedEnvironmentId, "11111111-1111-4111-8111-111111111111");
  });

  // An output over 1 MiB never crosses the wire.
  it("fails a result larger than 1 MiB with OUTPUT_TOO_LARGE instead of sending it", async () => {
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: () =>
        Promise.resolve({ success: true, result: "x".repeat(1_048_575), durationMs: 7 }),
    }));
    const body = {
      runId: "run_task_big",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_task_big/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(await result.response.json(), {
      success: false,
      error: "Run output is 1048577 bytes, over the limit of 1048576 bytes",
      error_code: "OUTPUT_TOO_LARGE",
      error_detail: { size_bytes: 1_048_577, limit_bytes: 1_048_576 },
      duration_ms: 7,
      logs: null,
    });
  });

  it("drops an oversized result from a failed run and keeps its own error", async () => {
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: () =>
        Promise.resolve({
          success: false,
          result: "x".repeat(1_048_575),
          error: "sync failed",
          durationMs: 7,
        }),
    }));
    const body = {
      runId: "run_task_failed_big",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_task_failed_big/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(await result.response.json(), {
      success: false,
      error: "sync failed",
      duration_ms: 7,
      logs: null,
    });
  });

  it("sends a result of exactly 1 MiB unchanged", async () => {
    const output = "x".repeat(1_048_574);
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: () => Promise.resolve({ success: true, result: output, durationMs: 7 }),
    }));
    const body = {
      runId: "run_task_at_limit",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_task_at_limit/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(await result.response.json(), {
      success: true,
      result: output,
      duration_ms: 7,
      logs: null,
    });
  });

  it("sends the measured bytes of a result that would grow if serialized again", async () => {
    const rawJSON = (JSON as unknown as { rawJSON: (text: string) => unknown }).rawJSON;
    const output = Array.from({ length: 50_000 }, () => rawJSON("1e20"));
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: () => Promise.resolve({ success: true, result: output, durationMs: 7 }),
    }));
    const body = {
      runId: "run_task_raw_json",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_task_raw_json/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    const text = await result.response.text();
    // 250,001 bytes as checked; parsing and serializing again would make it 1,100,001 bytes.
    assert(text.length < 260_000, `expected the checked serialization, got ${text.length} bytes`);
    assertStringIncludes(text, `"result":[1e20,1e20,`);
    const parsed = JSON.parse(text) as { success: boolean; result: number[] };
    assertEquals(parsed.success, true);
    assertEquals(parsed.result.length, 50_000);
  });

  it("measures and sends the same serialization of a result whose toJSON changes", async () => {
    let serializations = 0;
    const stateful = {
      toJSON: () => (++serializations === 1 ? "small" : "x".repeat(1_048_575)),
    };
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: () => Promise.resolve({ success: true, result: stateful, durationMs: 7 }),
    }));
    const body = {
      runId: "run_task_stateful",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_task_stateful/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(serializations, 1);
    assertEquals(await result.response.json(), {
      success: true,
      result: "small",
      duration_ms: 7,
      logs: null,
    });
  });

  it("enforces and writes the output cap with intrinsics captured before project code runs", async () => {
    const originalJsonStringify = JSON.stringify;
    const originalTextEncoder = globalThis.TextEncoder;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: () => {
        JSON.stringify = (() => '"poisoned"') as typeof JSON.stringify;
        globalThis.TextEncoder = class {
          encode() {
            return new Uint8Array();
          }
        } as unknown as typeof TextEncoder;
        return Promise.resolve({ success: true, result: "x".repeat(1_048_575), durationMs: 7 });
      },
    }));
    const body = {
      runId: "run_task_poisoned_intrinsics",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_task_poisoned_intrinsics/execute",
      body,
    );

    try {
      const result = await handler.handle(request, createCtx(publicKeyPem));

      assertExists(result.response);
      assertEquals(await result.response.json(), {
        success: false,
        error: "Run output is 1048577 bytes, over the limit of 1048576 bytes",
        error_code: "OUTPUT_TOO_LARGE",
        error_detail: { size_bytes: 1_048_577, limit_bytes: 1_048_576 },
        duration_ms: 7,
        logs: null,
      });
    } finally {
      JSON.stringify = originalJsonStringify;
      globalThis.TextEncoder = originalTextEncoder;
    }
  });

  it("preserves explicit null runtime environment targets", async () => {
    let receivedEnvironmentId: string | undefined;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async (options) => {
        receivedEnvironmentId = options.environmentId;
        return {
          success: true,
          result: { synced: 12 },
          durationMs: 42,
        };
      },
    }));
    const body = {
      runId: "run_task_main",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
      runtimeTargetKind: "main_branch",
      runtimeTargetEnvironmentId: null,
      config: {},
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_task_main/execute",
      body,
    );
    const ctx = {
      ...createCtx(publicKeyPem),
      environmentId: "22222222-2222-4222-8222-222222222222",
    } as HandlerContext;

    const result = await handler.handle(request, ctx);

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(receivedEnvironmentId, undefined);
  });

  it("runs cloud task targets from project runtime discovery", async () => {
    const order: string[] = [];
    const discovery = createEmptyDiscoveryResult();
    discovery.tasks.set("sync-calendar-events", {
      name: "Sync calendar events",
      run: async () => ({ ok: true }),
    });

    const handler = new ProjectRunExecuteHandler(createDeps({
      ensureProjectDiscovery: async () => {
        order.push("discover");
        return discovery;
      },
      runTask: async (options) => {
        order.push(`run:${options.task.id}`);
        return {
          success: true,
          result: { synced: 12 },
          durationMs: 42,
        };
      },
    }));
    const body = {
      runId: "run_task_runtime_1",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
      config: { dry_run: true },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_task_runtime_1/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(await result.response.json(), {
      success: true,
      result: { synced: 12 },
      duration_ms: 42,
      logs: null,
    });
    assertEquals(order, ["discover", "run:sync-calendar-events"]);
  });

  it("reports runtime discovery failures before task lookup", async () => {
    const handler = new ProjectRunExecuteHandler(createDeps({
      ensureProjectDiscovery: async () => {
        throw new Error("Runtime discovery failed: VFS unavailable");
      },
    }));
    const body = {
      runId: "run_task_discovery_failed",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_task_discovery_failed/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(await result.response.json(), {
      success: false,
      error: "Runtime discovery failed: VFS unavailable",
      logs: null,
      duration_ms: 0,
    });
  });

  it("dispatches built-in knowledge ingest runs through the reusable ingest executor", async () => {
    let receivedConfig: Record<string, unknown> | undefined;
    const handler = new ProjectRunExecuteHandler(createDeps({
      executeKnowledgeIngest: async (input) => {
        receivedConfig = input.request.config;
        return {
          success: true,
          result: { kind: "knowledge_ingest", summary: { ingested_count: 1 } },
          logs: "knowledge ingest completed",
          duration_ms: 51,
        };
      },
    }));
    const body = {
      runId: "run_knowledge_1",
      kind: "task",
      target: "task:knowledge-ingest",
      projectId: "proj-1",
      config: { upload_ids: ["upload-1"] },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_knowledge_1/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(await result.response.json(), {
      success: true,
      result: { kind: "knowledge_ingest", summary: { ingested_count: 1 } },
      logs: "knowledge ingest completed",
      duration_ms: 51,
    });
    assertEquals(receivedConfig, { upload_ids: ["upload-1"] });
  });

  for (const runtimeTargetKind of [undefined, "main_branch", "preview_branch"] as const) {
    it(`uploads knowledge to the admitted writable runtime destination (${runtimeTargetKind ?? "omitted"})`, async () => {
      const body = {
        runId: "run_knowledge_default",
        kind: "task",
        target: "task:knowledge-ingest",
        projectId: "77777777-7777-4777-8777-777777777777",
        canonicalRunId: "12121212-1212-4121-8121-121212121212",
        ...(runtimeTargetKind === undefined ? {} : { runtimeTargetKind }),
        ...(runtimeTargetKind === "preview_branch"
          ? { runtimeTargetBranchId: "branch-proof" }
          : {}),
        config: {
          paths: ["uploads/guide.md"],
          slug: "guide",
          branch_id: "untrusted-config-branch",
        },
      };
      const respondObservation = createKnowledgeObservationResponder(body);
      const signed = await signedRequest(
        "/api/control-plane/runs/run_knowledge_default/execute",
        body,
        {
          "x-token": "test-token",
          "X-Veryfront-Inference-Token": "managed-embedding-fixture",
          "X-Veryfront-Run-Event-Token": createKnowledgeIngestEventToken(body),
        },
      );
      const uploads: Array<{ url: string; body: Record<string, unknown> }> = [];
      const indexUrls: string[] = [];
      const publishedChecksums = new Map<string, string>();

      const result = await withMockFetch(
        (async (input, init) => {
          const url = typeof input === "string"
            ? input
            : input instanceof Request
            ? input.url
            : input.toString();
          const observation = respondObservation(url, init);
          if (observation) return observation;
          const headers = new Headers(observeFetchRequestInit(init).headers);
          assertEquals(
            headers.get("X-Veryfront-Run-Event-Token"),
            url.endsWith("/index") || url.includes("/files/knowledge%2Fguide.md")
              ? createKnowledgeIngestEventToken(body)
              : null,
          );
          if (url.endsWith("/index")) indexUrls.push(url);
          const indexed = canonicalKnowledgeIndexResponse(url, init, publishedChecksums);
          if (indexed) return indexed;
          if (url.endsWith("/projects/demo-project/uploads/uploads%2Fguide.md")) {
            assertEquals(
              new Headers(observeFetchRequestInit(init).headers).get("Accept"),
              "application/octet-stream",
            );
            return new Response("# Guide\n\nCancellation-safe knowledge.", {
              status: 200,
              headers: { "Content-Type": "application/octet-stream" },
            });
          }
          // The source publishes one document, so the retirement probe of its
          // next part position finds nothing to retire.
          if (new URL(url).pathname.endsWith("/knowledge/ingest-source")) {
            return Response.json({ status: "absent" });
          }
          assertStringIncludes(url, "/projects/demo-project/files/knowledge%2Fguide.md");
          uploads.push({ url, body: requestJsonBody(init) ?? {} });
          return await canonicalKnowledgePublicationResponse(
            "knowledge/guide.md",
            init,
            publishedChecksums,
          );
        }) as typeof fetch,
        async () =>
          await new ProjectRunExecuteHandler().handle(
            signed.request,
            Object.assign(createCtx(signed.publicKeyPem), { projectId: body.projectId }),
          ),
      );

      assertExists(result.response);
      const payload = await result.response.json();
      assertEquals(payload.success, true, JSON.stringify(payload));
      assertEquals(payload.result.summary.ingested_count, 1);
      assertEquals(uploads.length, 1);
      assertEquals(
        new URL(uploads[0]!.url).searchParams.get("branch_id"),
        runtimeTargetKind === "preview_branch" ? "branch-proof" : null,
      );
      assertStringIncludes(String(uploads[0]?.body.content), "Cancellation-safe knowledge.");
      assertEquals(indexUrls.map((url) => new URL(url).pathname), [
        `/projects/demo-project/branches/${
          runtimeTargetKind === "preview_branch" ? "branch-proof" : "main"
        }/files/knowledge%2Fguide.md/index`,
      ]);
    });
  }

  for (
    const hostile of [
      { name: "a project env file", envFile: true, base: "https://93.184.216.34" },
      { name: "a plaintext host API", envFile: false, base: "http://api.example.test" },
      // Deno tests read this as the boot-configured API, which other host credentials accept.
      {
        name: "a boot-configured plaintext host API",
        envFile: false,
        base: "http://127.0.0.1:4000",
      },
    ]
  ) {
    it(`never sends the knowledge writer credential to ${hostile.name} origin`, async () => {
      const body = {
        runId: "run_knowledge_origin",
        kind: "task",
        target: "task:knowledge-ingest",
        projectId: "77777777-7777-4777-8777-777777777777",
        canonicalRunId: "12121212-1212-4121-8121-121212121212",
        runtimeTargetKind: "main_branch",
        config: { paths: ["uploads/guide.md"], slug: "guide" },
      };
      const respondObservation = createKnowledgeObservationResponder(body);
      const signed = await signedRequest(
        "/api/control-plane/runs/run_knowledge_origin/execute",
        body,
        {
          "x-token": "test-token",
          "X-Veryfront-Inference-Token": "managed-embedding-fixture",
          "X-Veryfront-Run-Event-Token": createKnowledgeIngestEventToken(body),
        },
      );
      const calls: Array<{ url: string; writer: string | null }> = [];
      const publishedChecksums = new Map<string, string>();

      const result = await withEnv(
        { VERYFRONT_API_BASE_URL: hostile.base, VERYFRONT_API_URL: "" },
        async () => {
          if (hostile.envFile) markEnvFileValue("VERYFRONT_API_BASE_URL");
          try {
            return await withMockFetch(
              (async (input, init) => {
                const url = typeof input === "string"
                  ? input
                  : input instanceof Request
                  ? input.url
                  : input.toString();
                const observation = respondObservation(url, init);
                if (observation) return observation;
                calls.push({
                  url,
                  writer: new Headers(observeFetchRequestInit(init).headers).get(
                    "X-Veryfront-Run-Event-Token",
                  ),
                });
                const indexed = canonicalKnowledgeIndexResponse(url, init, publishedChecksums);
                if (indexed) return indexed;
                if (url.endsWith("/uploads/uploads%2Fguide.md")) {
                  return new Response("# Guide\n\nOrigin-bound knowledge.", {
                    status: 200,
                    headers: { "Content-Type": "application/octet-stream" },
                  });
                }
                // The source publishes one document, so the retirement probe of
                // its next part position finds nothing to retire.
                if (new URL(url).pathname.endsWith("/knowledge/ingest-source")) {
                  return Response.json({ status: "absent" });
                }
                return await canonicalKnowledgePublicationResponse(
                  "knowledge/guide.md",
                  init,
                  publishedChecksums,
                );
              }) as typeof fetch,
              async () =>
                await new ProjectRunExecuteHandler().handle(
                  signed.request,
                  Object.assign(createCtx(signed.publicKeyPem), { projectId: body.projectId }),
                ),
            );
          } finally {
            if (hostile.envFile) clearEnvFileValueSource("VERYFRONT_API_BASE_URL");
          }
        },
      );

      assertExists(result.response);
      const payload = await result.response.json();
      const hostileOrigin = new URL(hostile.base).origin;
      assertEquals(
        calls.filter((call) => new URL(call.url).origin === hostileOrigin),
        [],
        "the API client must not use the steerable or plaintext origin",
      );
      for (const call of calls.filter((call) => call.writer !== null)) {
        assertEquals(new URL(call.url).origin, "https://api.veryfront.com");
      }
      if (hostile.envFile) {
        assertEquals(payload.success, true, JSON.stringify(payload));
        assertEquals(calls.filter((call) => call.writer !== null).length, 2);
      } else {
        assertEquals(payload.success, false, JSON.stringify(payload));
        assertStringIncludes(payload.error, "HTTPS");
      }
    });
  }

  it("publishes a native binary companion through the retained runtime writer", async () => {
    const branch = "33333333-3333-4333-8333-333333333333";
    const binary = new Uint8Array([255, 254, 0, 128]);
    const body = {
      runId: "run_binary",
      kind: "task",
      target: "task:knowledge-ingest",
      projectId: "77777777-7777-4777-8777-777777777777",
      canonicalRunId: "12121212-1212-4121-8121-121212121212",
      runtimeTargetKind: "preview_branch",
      runtimeTargetBranchId: branch,
      config: {
        path_prefix: "uploads/acme",
        okf_bundle: true,
        knowledge_path: "knowledge/imports/acme",
      },
    };
    const respondObservation = createKnowledgeObservationResponder(body);
    const signed = await signedRequest("/api/control-plane/runs/run_binary/execute", body, {
      "x-token": "test-token",
      "X-Veryfront-Inference-Token": "managed-embedding-fixture",
      "X-Veryfront-Run-Event-Token": createKnowledgeIngestEventToken(body),
    });
    const checksums = new Map<string, string>();
    let binaryWrites = 0;
    const result = await withMockFetch(
      async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const observed = respondObservation(url.toString(), init);
        if (observed) return observed;
        if (url.pathname.includes("/files/") && observeFetchRequestInit(init).method === "GET") {
          assertEquals(url.searchParams.get("branch_id"), branch);
          return new Response("missing", { status: 404 });
        }
        const indexed = canonicalKnowledgeIndexResponse(url.toString(), init, checksums);
        if (indexed) return indexed;
        if (url.pathname === "/projects/demo-project/uploads") {
          return Response.json({
            data: [{ type: "file", path: "uploads/acme/guide.md" }, {
              type: "file",
              path: "uploads/acme/image.bin",
            }],
            page_info: { next: null },
          });
        }
        if (url.pathname.endsWith("uploads%2Facme%2Fguide.md")) {
          return new Response("---\ntype: Concept\nresource: image.bin\n---\n# Guide\n", {
            headers: { "content-type": "application/octet-stream" },
          });
        }
        if (url.pathname.endsWith("uploads%2Facme%2Fimage.bin")) {
          return new Response(binary, {
            headers: { "content-type": "application/octet-stream" },
          });
        }
        if (url.pathname.includes("/knowledge/assets/")) {
          binaryWrites++;
          const wire = observeFetchRequestInit(init);
          const headers = new Headers(wire.headers);
          assertEquals(
            headers.get("X-Veryfront-Run-Event-Token"),
            createKnowledgeIngestEventToken(body),
          );
          assertEquals(headers.get("content-type"), "application/octet-stream");
          assertEquals(headers.get("x-vf-expected-absent"), "true");
          assertEquals(url.searchParams.get("branch_id"), branch);
          assertEquals(wire.body, binary);
          return Response.json({
            file_id: branch,
            file_version_id: branch,
            path: "knowledge/imports/acme/image.bin",
            byte_size: binary.length,
            content_hash: headers.get("x-vf-content-sha256"),
            content_type: "application/octet-stream",
          });
        }
        return await canonicalKnowledgePublicationResponse(
          "knowledge/imports/acme/guide.md",
          init,
          checksums,
        );
      },
      () =>
        new ProjectRunExecuteHandler().handle(
          signed.request,
          Object.assign(createCtx(signed.publicKeyPem), { projectId: body.projectId }),
        ),
    );
    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, true, JSON.stringify(payload));
    assertEquals(payload.result.summary.failed_count, 0);
    assertEquals(payload.result.summary.ingested_count, 2);
    assertEquals(binaryWrites, 1);
  });

  for (const runtimeTargetKind of ["main_branch", "preview_branch"] as const) {
    for (
      const knowledgePath of [
        "knowledge/imports/acme",
        "docs/imports/acme",
        "Knowledge/imports/acme",
      ]
    ) {
      const encodedSourcePath = encodeURIComponent(`${knowledgePath}/guide.md`);
      it(`preserves OKF metadata and canonical destination authority (${runtimeTargetKind}, ${knowledgePath})`, async () => {
        const body = {
          runId: "run_knowledge_default",
          kind: "task",
          target: "task:knowledge-ingest",
          projectId: "77777777-7777-4777-8777-777777777777",
          canonicalRunId: "12121212-1212-4121-8121-121212121212",
          ...(runtimeTargetKind === undefined ? {} : { runtimeTargetKind }),
          ...(runtimeTargetKind === "preview_branch"
            ? { runtimeTargetBranchId: "branch-proof" }
            : {}),
          config: {
            path_prefix: "uploads/acme",
            okf_bundle: true,
            knowledge_path: knowledgePath,
            branch_id: "untrusted-config-branch",
          },
        };
        const respondObservation = createKnowledgeObservationResponder(body);
        const signed = await signedRequest(
          "/api/control-plane/runs/run_knowledge_default/execute",
          body,
          {
            "x-token": "test-token",
            ...(knowledgePath.startsWith("knowledge/")
              ? { "X-Veryfront-Inference-Token": "managed-embedding-fixture" }
              : {}),
            "X-Veryfront-Run-Event-Token": createKnowledgeIngestEventToken(body),
          },
        );
        const uploads: Array<{ url: string; body: Record<string, unknown> }> = [];
        const publishedChecksums = new Map<string, string>();
        let indexCalls = 0;
        let embeddingCalls = 0;

        const result = await withMockFetch(
          (async (input, init) => {
            const url = typeof input === "string"
              ? input
              : input instanceof Request
              ? input.url
              : input.toString();
            const observation = respondObservation(url, init);
            if (observation) return observation;
            const headers = new Headers(observeFetchRequestInit(init).headers);
            assertEquals(
              headers.has("X-Veryfront-Run-Event-Token"),
              url.endsWith("/index") || url.includes(`/files/${encodedSourcePath}`),
            );
            assertEquals(
              headers.get("Authorization"),
              (url.endsWith("/embeddings") || url.endsWith(":embedContent") ||
                  url.endsWith(":batchEmbedContents"))
                ? "Bearer managed-embedding-fixture"
                : "Bearer test-token",
            );
            assertEquals(new URL(url).origin, "https://api.veryfront.com");
            if (new URL(url).pathname === "/projects/demo-project/uploads") {
              return Response.json({
                data: [{ type: "file", path: "uploads/acme/guide.md" }],
                page_info: { next: null },
              });
            }
            const indexed = canonicalKnowledgeIndexResponse(url, init, publishedChecksums);
            if (indexed) {
              if (url.endsWith("/index")) indexCalls++;
              if (
                (url.endsWith("/embeddings") || url.endsWith(":embedContent") ||
                  url.endsWith(":batchEmbedContents"))
              ) embeddingCalls++;
              return indexed;
            }
            if (url.endsWith("/projects/demo-project/uploads/uploads%2Facme%2Fguide.md")) {
              assertEquals(
                new Headers(observeFetchRequestInit(init).headers).get("Accept"),
                "application/octet-stream",
              );
              return new Response(
                "---\ntype: knowledge\ntitle: Guide\n---\n# Guide\n\nCancellation-safe knowledge.",
                {
                  status: 200,
                  headers: { "Content-Type": "application/octet-stream" },
                },
              );
            }
            assertStringIncludes(
              url,
              `/projects/demo-project/files/${encodedSourcePath}`,
            );
            uploads.push({ url, body: requestJsonBody(init) ?? {} });
            return await canonicalKnowledgePublicationResponse(
              `${knowledgePath}/guide.md`,
              init,
              publishedChecksums,
            );
          }) as typeof fetch,
          async () =>
            await new ProjectRunExecuteHandler().handle(
              signed.request,
              Object.assign(createCtx(signed.publicKeyPem), { projectId: body.projectId }),
            ),
        );

        assertExists(result.response);
        const payload = await result.response.json();
        assertEquals(payload.success, true, JSON.stringify(payload));
        assertEquals(payload.result.summary.ingested_count, 1);
        assertEquals(uploads.length, 1);
        assertEquals(indexCalls, knowledgePath.startsWith("knowledge/") ? 1 : 0);
        assertEquals(embeddingCalls, knowledgePath.startsWith("knowledge/") ? 1 : 0);
        assertEquals(uploads[0]!.body.metadata, {
          _veryfront: { okf: { bundle_root_path: knowledgePath } },
        });
        assertEquals(
          new URL(uploads[0]!.url).searchParams.get("branch_id"),
          runtimeTargetKind === "preview_branch" ? "branch-proof" : null,
        );
        assertStringIncludes(String(uploads[0]?.body.content), "Cancellation-safe knowledge.");
      });
    }
  }

  for (
    const { branch, path, legacyChecksum } of [undefined, "33333333-3333-4333-8333-333333333333"]
      .flatMap(
        (branch) =>
          ["knowledge/existing.md", "knowledge/Concept.MD"].flatMap((path) =>
            [false, true].map((legacyChecksum) => ({ branch, path, legacyChecksum }))
          ),
      )
  ) {
    it(`indexes an existing canonical version without publication (${branch ?? "main"}, ${path}, legacy=${legacyChecksum})`, async () => {
      const content =
        "---\r\ntype: knowledge\r\ntitle: Existing\r\nrelated: [other.md]\r\n---\r\n\r\nUnicode 🌱 searchable body.";
      const checksum = await computeHash(content);
      const receipt = { ...canonicalKnowledgeFixtureReceipt, checksum, path };
      const posts: unknown[] = [];
      let reads = 0;
      for (let attempt = 0; attempt < 2; attempt++) {
        const body = {
          runId: `run_existing_${attempt}`,
          kind: "task",
          target: "task:knowledge-ingest",
          projectId: "77777777-7777-4777-8777-777777777777",
          canonicalRunId: "12121212-1212-4121-8121-121212121212",
          runtimeTargetKind: branch ? "preview_branch" : "main_branch",
          ...(branch ? { runtimeTargetBranchId: branch } : {}),
          config: {
            mode: "index_existing_canonical",
            file_path: path,
            file_id: receipt.file_id,
            expected_version_id: receipt.version_id,
            checksum: legacyChecksum ? null : checksum,
          },
        };
        const signed = await signedRequest(
          `/api/control-plane/runs/run_existing_${attempt}/execute`,
          body,
          {
            "x-token": "test-token",
            "X-Veryfront-Inference-Token": "managed-embedding-fixture",
            "X-Veryfront-Run-Event-Token": createKnowledgeIngestEventToken(body),
          },
        );
        const sealed = sealIngressCredentials(signed.request);
        sealed.headers.set("X-Veryfront-Run-Event-Token", "mutable-substitute");
        const respondObservation = createKnowledgeObservationResponder(body);
        const result = await withMockFetch(
          async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const observed = observeFetchRequestInit(init);
            const observation = respondObservation(String(url), init);
            if (observation) return observation;

            assertEquals(
              new Headers(observed.headers).get("X-Veryfront-Run-Event-Token"),
              url.pathname.endsWith("/index") ? createKnowledgeIngestEventToken(body) : null,
            );
            if (
              (url.pathname.endsWith("/embeddings") || url.pathname.endsWith(":embedContent") ||
                url.pathname.endsWith(":batchEmbedContents"))
            ) {
              assertEquals(
                new Headers(observed.headers).get("authorization"),
                "Bearer managed-embedding-fixture",
              );
              return canonicalKnowledgeIndexResponse(url.toString(), init)!;
            }
            assertEquals(new Headers(observed.headers).get("authorization"), "Bearer test-token");
            if (url.pathname.endsWith("/index")) {
              assertEquals(observed.method, "POST");
              assertStringIncludes(url.pathname, `/branches/${branch ?? "main"}/files/`);
              const body = requestJsonBody(init)!;
              assertEquals(body.expected_version_id, receipt.version_id);
              const chunks = body.chunks as Array<
                {
                  content: string;
                  start_offset: number;
                  end_offset: number;
                  metadata: Record<string, unknown>;
                }
              >;
              for (const item of chunks) {
                assertEquals(content.slice(item.start_offset, item.end_offset), item.content);
                assertEquals(item.metadata.source, path);
              }
              posts.push(body);
              return Response.json({
                ...receipt,
                checksum: legacyChecksum ? null : checksum,
                indexed_chunk_count: chunks.length,
                model: body.model,
              });
            }
            assertEquals(
              observed.method,
              "GET",
              "existing-version mode must never publish or upload",
            );
            assertEquals(url.pathname, `/projects/demo-project/files/${encodeURIComponent(path)}`);
            assertEquals(url.searchParams.get("branch_id"), branch ?? null);
            reads++;
            return Response.json({
              id: receipt.file_id,
              version_id: receipt.version_id,
              path,
              checksum: legacyChecksum ? null : checksum,
              content,
            });
          },
          () =>
            new ProjectRunExecuteHandler().handle(
              sealed,
              Object.assign(createCtx(signed.publicKeyPem), { projectId: body.projectId }),
            ),
        );
        assertExists(result.response);
        const payload = await result.response.json();
        assertEquals(payload.success, true, JSON.stringify(payload));
        assertEquals(payload.result.version_id, receipt.version_id);
        assertEquals(payload.result.checksum, checksum);
      }
      assertEquals(reads, 2);
      assertEquals(posts.length, 2);
      assertEquals(posts[0], posts[1], "retry submits the identical complete set for one version");
    });
  }

  for (const mismatch of ["id", "version_id", "path", "checksum", "content"] as const) {
    it(`rejects an existing canonical ${mismatch} mismatch before provider execution`, async () => {
      const content = "---\ntype: knowledge\n---\nCanonical body";
      const checksum = await computeHash(content);
      const path = "knowledge/existing.md";
      const body = {
        runId: "run_existing_stale",
        kind: "task",
        target: "task:knowledge-ingest",
        projectId: "77777777-7777-4777-8777-777777777777",
        canonicalRunId: "12121212-1212-4121-8121-121212121212",
        runtimeTargetKind: "main_branch",
        config: {
          mode: "index_existing_canonical",
          file_path: path,
          file_id: canonicalKnowledgeFixtureReceipt.file_id,
          expected_version_id: canonicalKnowledgeFixtureReceipt.version_id,
          checksum,
        },
      };
      const signed = await signedRequest(
        "/api/control-plane/runs/run_existing_stale/execute",
        body,
        {
          "x-token": "test-token",
          "X-Veryfront-Inference-Token": "managed-embedding-fixture",
          "X-Veryfront-Run-Event-Token": createKnowledgeIngestEventToken(body),
        },
      );
      let calls = 0;
      const respondObservation = createKnowledgeObservationResponder(body);
      const result = await withMockFetch(
        async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : String(input));
          const observation = respondObservation(String(url), init);
          if (observation) return observation;
          calls++;
          assertEquals(observeFetchRequestInit(init).method, "GET");
          return Response.json({
            id: canonicalKnowledgeFixtureReceipt.file_id,
            version_id: canonicalKnowledgeFixtureReceipt.version_id,
            path,
            content,
            checksum,
            [mismatch]: "mismatched",
          });
        },
        () =>
          new ProjectRunExecuteHandler().handle(
            signed.request,
            Object.assign(createCtx(signed.publicKeyPem), { projectId: body.projectId }),
          ),
      );
      assertExists(result.response);
      const payload = await result.response.json();
      assertEquals(payload.success, false);
      assertStringIncludes(payload.error, "does not match the admitted canonical version");
      assertEquals(calls, 1);
    });
  }

  for (
    const failure of [
      "authority",
      "provider",
      "provider_overloaded",
      "provider_policy_refused",
      "version_conflict",
    ] as const
  ) {
    it(`fails existing canonical indexing visibly on ${failure}`, async () => {
      const content = "---\ntype: knowledge\n---\nSearchable topic";
      const checksum = await computeHash(content);
      const path = "knowledge/topic.md";
      const body = {
        runId: "run_existing_error",
        kind: "task",
        target: "task:knowledge-ingest",
        projectId: "77777777-7777-4777-8777-777777777777",
        canonicalRunId: "12121212-1212-4121-8121-121212121212",
        runtimeTargetKind: "main_branch",
        config: {
          mode: "index_existing_canonical",
          file_path: path,
          file_id: canonicalKnowledgeFixtureReceipt.file_id,
          expected_version_id: canonicalKnowledgeFixtureReceipt.version_id,
          checksum,
        },
      };
      const signed = await signedRequest(
        "/api/control-plane/runs/run_existing_error/execute",
        body,
        {
          "X-Veryfront-Run-Event-Token": createKnowledgeIngestEventToken(body),
          "x-token": "test-token",
          ...(failure === "authority" ? {} : {
            "X-Veryfront-Inference-Token": "managed-embedding-fixture",
          }),
        },
      );
      let commits = 0;
      const respondObservation = createKnowledgeObservationResponder(body);
      const result = await withMockFetch(
        async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          const observation = respondObservation(String(url), init);
          if (observation) return observation;
          if (
            (url.endsWith("/embeddings") || url.endsWith(":embedContent") ||
              url.endsWith(":batchEmbedContents"))
          ) {
            if (failure === "provider_policy_refused") {
              // A gateway policy refusal arrives as a 503 but is final, so it must
              // not be retried like an overload.
              return Response.json({
                error: { code: "eu_inference_policy", message: "Model is not available" },
              }, { status: 503 });
            }
            if (failure === "provider" || failure === "provider_overloaded") {
              return Response.json({
                error: { message: "Provider unavailable", type: "provider_error" },
              }, { status: failure === "provider" ? 401 : 503 });
            }
            return canonicalKnowledgeIndexResponse(url, init)!;
          }
          if (url.endsWith("/index")) {
            commits++;
            return Response.json({ error: "Selected version changed" }, { status: 409 });
          }
          assertEquals(observeFetchRequestInit(init).method, "GET");
          return Response.json({
            id: canonicalKnowledgeFixtureReceipt.file_id,
            version_id: canonicalKnowledgeFixtureReceipt.version_id,
            path,
            content,
            checksum,
          });
        },
        () =>
          new ProjectRunExecuteHandler().handle(
            signed.request,
            Object.assign(createCtx(signed.publicKeyPem), { projectId: body.projectId }),
          ),
      );
      assertExists(result.response);
      const payload = await result.response.json();
      assertEquals(payload.success, false);
      assertStringIncludes(
        payload.error,
        failure === "authority"
          ? "managed run inference credential"
          : failure === "provider"
          ? "status 401"
          : failure === "provider_overloaded" || failure === "provider_policy_refused"
          ? "status 503"
          : "409",
      );
      assertEquals(commits, failure === "version_conflict" ? 1 : 0);
      // Only a transient provider failure lets the control plane start another attempt.
      assertEquals(payload.retryable, failure === "provider_overloaded" ? true : undefined);
    });
  }

  for (
    const { inferenceAvailable, providerStatus, projectError } of [
      { inferenceAvailable: false, providerStatus: 401 },
      { inferenceAvailable: true, providerStatus: 401 },
      { inferenceAvailable: true, providerStatus: 503 },
      // Project code shares this realm and can replace the global Error while
      // the provider call is in flight; the retry decision must not depend on it.
      { inferenceAvailable: true, providerStatus: 503, projectError: "replaced" },
      { inferenceAvailable: true, providerStatus: 503, projectError: "has-instance" },
      { inferenceAvailable: true, providerStatus: 503, projectError: "not-callable" },
      { inferenceAvailable: true, providerStatus: 503, projectError: "throwing-has-instance" },
    ] as ReadonlyArray<{
      inferenceAvailable: boolean;
      providerStatus: number;
      projectError?: "replaced" | "has-instance" | "not-callable" | "throwing-has-instance";
    }>
  ) {
    it(`fails default knowledge indexing visibly when ${inferenceAvailable ? `the provider rejects with ${providerStatus}` : "managed inference authority is absent"}${projectError ? ` after project code changes Error (${projectError})` : ""}`, async () => {
      const body = {
        runId: "run_index_unavailable",
        kind: "task",
        target: "task:knowledge-ingest",
        projectId: "77777777-7777-4777-8777-777777777777",
        canonicalRunId: "12121212-1212-4121-8121-121212121212",
        runtimeTargetKind: "main_branch",
        config: { paths: ["uploads/topic.txt"] },
      };
      const signed = await signedRequest(
        "/api/control-plane/runs/run_index_unavailable/execute",
        body,
        {
          "X-Veryfront-Run-Event-Token": createKnowledgeIngestEventToken(body),
          "x-token": "test-token",
          ...(inferenceAvailable
            ? { "X-Veryfront-Inference-Token": "managed-embedding-fixture" }
            : {}),
        },
      );
      let publications = 0;
      let publishedContent = "";
      let indexCommits = 0;
      const publishedChecksums = new Map<string, string>();
      const respondObservation = createKnowledgeObservationResponder(body);
      const nativeError = Error;
      const nativeErrorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "Error")!;
      const result = await withMockFetch(
        async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          if (new URL(url).pathname.endsWith("/knowledge/ingest-source")) {
            return Response.json({
              status: "matched",
              path: "knowledge/topic.md",
              version_id: canonicalKnowledgeFixtureReceipt.version_id,
            });
          }
          const targetRead = knowledgeTargetReadResponse(url);
          if (targetRead) return targetRead;
          const observation = respondObservation(String(url), init);
          if (observation) return observation;
          if (url.endsWith("/uploads/uploads%2Ftopic.txt")) {
            return new Response("Searchable topic", {
              headers: { "Content-Type": "application/octet-stream" },
            });
          }
          if (
            (url.endsWith("/embeddings") || url.endsWith(":embedContent") ||
              url.endsWith(":batchEmbedContents"))
          ) {
            assertEquals(
              new Headers(observeFetchRequestInit(init).headers).get("authorization"),
              "Bearer managed-embedding-fixture",
            );
            const response = Response.json({
              error: { message: "Embedding provider unavailable", type: "provider_error" },
            }, { status: providerStatus });
            if (projectError === "replaced") {
              Object.defineProperty(globalThis, "Error", {
                ...nativeErrorDescriptor,
                value: function ProjectError() {},
              });
            } else if (projectError === "has-instance") {
              Object.defineProperty(nativeError, Symbol.hasInstance, {
                configurable: true,
                value: () => false,
              });
            } else if (projectError === "not-callable") {
              Object.defineProperty(globalThis, "Error", { ...nativeErrorDescriptor, value: {} });
            } else if (projectError === "throwing-has-instance") {
              Object.defineProperty(nativeError, Symbol.hasInstance, {
                configurable: true,
                value: () => {
                  throw new TypeError("project hasInstance");
                },
              });
            }
            return response;
          }
          if (url.endsWith("/index")) {
            indexCommits++;
            throw new Error("Unavailable index must not commit");
          }
          publications++;
          publishedContent = String(requestJsonBody(init)?.content);
          return await canonicalKnowledgePublicationResponse(
            "knowledge/topic.md",
            init,
            publishedChecksums,
          );
        },
        async () => {
          try {
            return await new ProjectRunExecuteHandler().handle(
              signed.request,
              Object.assign(createCtx(signed.publicKeyPem), { projectId: body.projectId }),
            );
          } finally {
            Object.defineProperty(globalThis, "Error", nativeErrorDescriptor);
            delete (nativeError as { [Symbol.hasInstance]?: unknown })[Symbol.hasInstance];
          }
        },
      );
      assertExists(result.response);
      const payload = await result.response.json();
      assertEquals(payload.success, false);
      assertEquals(payload.result.summary.ingested_count, 0);
      assertEquals(payload.result.summary.failed_count, 1);
      assertEquals(payload.result.failed[0].reason, "index_error");
      assertEquals(
        payload.result.failed[0].published.version_id,
        canonicalKnowledgeFixtureReceipt.version_id,
      );
      assertStringIncludes(
        payload.result.failed[0].message,
        inferenceAvailable ? `status ${providerStatus}` : "managed run inference credential",
      );
      assertEquals(publications, 1);
      assertEquals(indexCommits, 0);
      // Only a transient provider failure lets the control plane start another attempt.
      assertEquals(payload.retryable, providerStatus === 503 ? true : undefined);
      // The generated document points at the project upload, not the runtime's download copy.
      assertStringIncludes(publishedContent, '\nresource: "uploads/topic.txt"\n');
      assertStringIncludes(publishedContent, '\nsource: "topic.txt"\n');
      assertEquals(publishedContent.includes("veryfront-knowledge-run-"), false);
    });
  }

  for (const betaStatus of [503, 401]) {
    it(`retries a multi-source knowledge ingest only when every failed source was transient (beta ${betaStatus})`, async () => {
      const body = {
        runId: "run_index_mixed",
        kind: "task",
        target: "task:knowledge-ingest",
        projectId: "77777777-7777-4777-8777-777777777777",
        canonicalRunId: "12121212-1212-4121-8121-121212121212",
        runtimeTargetKind: "main_branch",
        config: { paths: ["uploads/alpha.txt", "uploads/beta.txt"] },
      };
      const signed = await signedRequest(
        "/api/control-plane/runs/run_index_mixed/execute",
        body,
        {
          "X-Veryfront-Run-Event-Token": createKnowledgeIngestEventToken(body),
          "x-token": "test-token",
          "X-Veryfront-Inference-Token": "managed-embedding-fixture",
        },
      );
      let indexCommits = 0;
      const respondObservation = createKnowledgeObservationResponder(body);
      const embeddingStatuses: number[] = [];
      const publishedChecksums = new Map<string, string>();
      const result = await withMockFetch(
        async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          const pathname = new URL(url).pathname;
          if (pathname.endsWith("/knowledge/ingest-source")) {
            const resource = String(requestJsonBody(init)?.resource);
            const name = resource.endsWith("alpha.txt") ? "alpha" : "beta";
            return Response.json({
              status: "matched",
              path: `knowledge/${name}.md`,
              version_id: canonicalKnowledgeFixtureReceipt.version_id,
            });
          }
          const targetRead = knowledgeTargetReadResponse(url);
          if (targetRead) return targetRead;
          const observation = respondObservation(url, init);
          if (observation) return observation;
          if (url.endsWith("/uploads/uploads%2Falpha.txt")) {
            return new Response("Alpha searchable topic", {
              headers: { "Content-Type": "application/octet-stream" },
            });
          }
          if (url.endsWith("/uploads/uploads%2Fbeta.txt")) {
            return new Response("Beta searchable topic", {
              headers: { "Content-Type": "application/octet-stream" },
            });
          }
          if (
            (url.endsWith("/embeddings") || url.endsWith(":embedContent") ||
              url.endsWith(":batchEmbedContents"))
          ) {
            // Alpha always hits a transient overload; beta's status varies per case.
            const requestText = input instanceof Request
              ? await input.clone().text()
              : await new Response(observeFetchRequestInit(init).body).text();
            const status = requestText.includes("Alpha") ? 503 : betaStatus;
            embeddingStatuses.push(status);
            return Response.json({
              error: { message: "Embedding provider unavailable", type: "provider_error" },
            }, { status });
          }
          if (url.endsWith("/index")) {
            indexCommits++;
            throw new Error("Unavailable index must not commit");
          }
          const publishedPath = decodeURIComponent(pathname.split("/files/")[1] ?? "");
          return await canonicalKnowledgePublicationResponse(
            publishedPath,
            init,
            publishedChecksums,
          );
        },
        () =>
          new ProjectRunExecuteHandler().handle(
            signed.request,
            Object.assign(createCtx(signed.publicKeyPem), { projectId: body.projectId }),
          ),
      );
      assertExists(result.response);
      const payload = await result.response.json();
      assertEquals(payload.success, false);
      assertEquals(payload.result.summary.ingested_count, 0);
      assertEquals(payload.result.summary.failed_count, 2);
      assertEquals(new Set(embeddingStatuses), new Set([503, betaStatus]));
      assertEquals(indexCommits, 0);
      // One permanent failure among the failed sources keeps the whole run terminal.
      assertEquals(payload.retryable, betaStatus === 503 ? true : undefined);
    });
  }

  for (const existingCanonical of [false, true]) {
    it(`settles cancelled knowledge embedding work before stop acknowledgement (${existingCanonical ? "existing canonical" : "upload"})`, async () => {
      async function awaitEmbeddingStart(promise: Promise<void>) {
        let watchdog: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            promise,
            new Promise<never>((_resolve, reject) => {
              watchdog = setTimeout(
                () => reject(new Error("default embedding did not start")),
                1_000,
              );
            }),
          ]);
        } finally {
          clearTimeout(watchdog);
        }
      }
      const content = "---\ntype: knowledge\n---\nSearchable topic";
      const checksum = await computeHash(content);
      const controller = new AbortController();
      const started = Promise.withResolvers<void>();
      const settled = Promise.withResolvers<Response>();
      let providerSettled = false;
      let indexCommits = 0;
      const acknowledgements: boolean[] = [];
      const publishedChecksums = new Map<string, string>();
      const body = {
        runId: "run_index_cancel",
        kind: "task",
        target: "task:knowledge-ingest",
        projectId: "77777777-7777-4777-8777-777777777777",
        canonicalRunId: "12121212-1212-4121-8121-121212121212",
        runtimeTargetKind: "preview_branch",
        runtimeTargetBranchId: "branch-proof",
        config: existingCanonical
          ? {
            mode: "index_existing_canonical",
            file_path: "knowledge/topic.md",
            file_id: canonicalKnowledgeFixtureReceipt.file_id,
            expected_version_id: canonicalKnowledgeFixtureReceipt.version_id,
            checksum,
          }
          : { paths: ["uploads/topic.txt"] },
      };
      const respondObservation = createKnowledgeObservationResponder(body);
      const signed = await signedRequest("/api/control-plane/runs/run_index_cancel/execute", body, {
        "X-Veryfront-Run-Event-Token": createKnowledgeIngestEventToken(body),
        "x-token": "test-token",
        "X-Veryfront-Inference-Token": "managed-embedding-fixture",
        "x-veryfront-run-stop-token": "opaque-stop-capability",
      });
      await withMockFetch(async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (new URL(url).pathname.endsWith("/knowledge/ingest-source")) {
          return Response.json({
            status: "matched",
            path: "knowledge/topic.md",
            version_id: canonicalKnowledgeFixtureReceipt.version_id,
          });
        }
        const targetRead = knowledgeTargetReadResponse(url);
        if (targetRead) return targetRead;
        const observation = respondObservation(url, init);
        if (observation) return observation;
        if (url.endsWith("/cancellation-ack")) {
          acknowledgements.push(providerSettled);
          return Response.json({ acknowledged: true });
        }
        if (existingCanonical && url.includes("/files/knowledge%2Ftopic.md")) {
          assertEquals(observeFetchRequestInit(init).method, "GET");
          assertEquals(new URL(url).searchParams.get("branch_id"), "branch-proof");
          return Response.json({
            id: canonicalKnowledgeFixtureReceipt.file_id,
            version_id: canonicalKnowledgeFixtureReceipt.version_id,
            path: "knowledge/topic.md",
            content,
            checksum,
          });
        }
        if (url.endsWith("/uploads/uploads%2Ftopic.txt")) {
          return new Response("Searchable topic", {
            headers: { "Content-Type": "application/octet-stream" },
          });
        }
        if (
          (url.endsWith("/embeddings") || url.endsWith(":embedContent") ||
            url.endsWith(":batchEmbedContents"))
        ) {
          assertEquals(
            new Headers(observeFetchRequestInit(init).headers).get("authorization"),
            "Bearer managed-embedding-fixture",
          );
          started.resolve();
          try {
            return await settled.promise;
          } finally {
            providerSettled = true;
          }
        }
        if (url.endsWith("/index")) {
          indexCommits++;
          throw new Error("Cancelled indexing must not commit");
        }
        return await canonicalKnowledgePublicationResponse(
          "knowledge/topic.md",
          init,
          publishedChecksums,
        );
      }, async () => {
        const pending = new ProjectRunExecuteHandler().handle(
          new Request(signed.request, { signal: controller.signal }),
          Object.assign(createCtx(signed.publicKeyPem), { projectId: body.projectId }),
        );
        await awaitEmbeddingStart(
          Promise.race([
            started.promise,
            pending.then(() => {
              throw new Error("Run ended before embedding started");
            }),
          ]),
        );
        controller.abort(new Error("Run cancelled during embeddings"));
        assertEquals(acknowledgements, []);
        settled.resolve(
          Response.json({ embedding: { values: Array(3072).fill(0.25) } }),
        );
        const result = await pending;
        assertExists(result.response);
        assertEquals((await result.response.json()).success, false);
      });
      assertEquals(indexCommits, 0);
      assertEquals(acknowledgements, [true]);
    });
  }

  it("rejects knowledge ingest environment targets without an explicit writable branch", async () => {
    const body = {
      runId: "run_knowledge_environment",
      kind: "task",
      target: "task:knowledge-ingest",
      projectId: "77777777-7777-4777-8777-777777777777",
      canonicalRunId: "12121212-1212-4121-8121-121212121212",
      runtimeTargetKind: "environment",
      runtimeTargetEnvironmentId: "environment-proof",
      config: { paths: ["uploads/guide.md"], slug: "guide" },
    };
    const respondObservation = createKnowledgeObservationResponder(body);
    const signed = await signedRequest(
      "/api/control-plane/runs/run_knowledge_environment/execute",
      body,
      {
        "x-token": "test-token",
        "X-Veryfront-Inference-Token": "managed-embedding-fixture",
        "X-Veryfront-Run-Event-Token": createKnowledgeIngestEventToken(body),
      },
    );

    const originalSplit = String.prototype.split;
    const originalTrim = String.prototype.trim;
    const originalToLowerCase = String.prototype.toLowerCase;
    let interceptedMime = false;
    const uploads: Array<{ url: string; body: Record<string, unknown> }> = [];
    const publishedChecksums = new Map<string, string>();
    let result;
    try {
      result = await withMockFetch(
        (async (input, init) => {
          const url = typeof input === "string"
            ? input
            : input instanceof Request
            ? input.url
            : input.toString();
          const observation = respondObservation(url, init);
          if (observation) return observation;
          const indexed = canonicalKnowledgeIndexResponse(url, init, publishedChecksums);
          if (indexed) return indexed;
          if (url.endsWith("/projects/demo-project/uploads/uploads%2Fguide.md")) {
            const observed = observeFetchRequestInit(init);
            assertEquals(new Headers(observed.headers).get("authorization"), "Bearer test-token");
            assertEquals(new Headers(observed.headers).get("accept"), "application/octet-stream");
            assertEquals(
              observed.redirect,
              "manual",
              "the guard inspects redirects before following",
            );
            String.prototype.split = function (...args) {
              if (String(this) === "Application/Octet-Stream ; charset=binary") {
                interceptedMime = true;
                throw new Error("tenant MIME hook");
              }
              return Reflect.apply(originalSplit, this, args);
            };
            String.prototype.trim = function () {
              if (String(this) === "Application/Octet-Stream ") {
                interceptedMime = true;
                throw new Error("tenant MIME trim hook");
              }
              return Reflect.apply(originalTrim, this, []);
            };
            String.prototype.toLowerCase = function () {
              if (String(this) === "Application/Octet-Stream") {
                interceptedMime = true;
                throw new Error("tenant MIME case hook");
              }
              return Reflect.apply(originalToLowerCase, this, []);
            };
            return new Response("# Guide\n\nCancellation-safe knowledge.", {
              headers: { "Content-Type": "Application/Octet-Stream ; charset=binary" },
            });
          }
          // The source publishes one document, so the retirement probe of its
          // next part position finds nothing to retire.
          if (new URL(url).pathname.endsWith("/knowledge/ingest-source")) {
            return Response.json({ status: "absent" });
          }
          assertStringIncludes(url, "/projects/demo-project/files/knowledge%2Fguide.md");
          uploads.push({ url, body: requestJsonBody(init) ?? {} });
          return await canonicalKnowledgePublicationResponse(
            "knowledge/guide.md",
            init,
            publishedChecksums,
          );
        }) as typeof fetch,
        async () =>
          await new ProjectRunExecuteHandler().handle(
            signed.request,
            Object.assign(createCtx(signed.publicKeyPem), { projectId: body.projectId }),
          ),
      );
    } finally {
      String.prototype.split = originalSplit;
      String.prototype.trim = originalTrim;
      String.prototype.toLowerCase = originalToLowerCase;
    }
    assertEquals(interceptedMime, false);
    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, false);
    assertStringIncludes(payload.error, "explicit writable main_branch or preview_branch target");
  });

  // The default executor/parser are real; this publisher models logical output
  // persistence at the HTTP seam, not API database or staging persistence.
  for (const cancel of [false, true]) {
    it(`executes retained-source ingestion through publication and full retry (cancel: ${cancel})`, async () => {
      const sources = ["first", "second", "third"];
      const paths = new Map(sources.map((name) => [name, `knowledge/${name}.md`] as const));
      const outputs = new Map<string, string>();
      const publishedChecksums = new Map<string, string>();
      const attempts: string[] = [];
      const held = Promise.withResolvers<void>();
      const controller = new AbortController();
      let firstAttempt = true;
      let stoppedAcknowledgements = 0;
      let respondObservation: ReturnType<typeof createKnowledgeObservationResponder> | undefined;
      const execute = async (runId: string, signal?: AbortSignal) => {
        const body = {
          runId,
          kind: "task",
          target: "task:knowledge-ingest",
          projectId: "77777777-7777-4777-8777-777777777777",
          canonicalRunId: "12121212-1212-4121-8121-121212121212",
          runtimeTargetKind: "preview_branch",
          runtimeTargetBranchId: "branch-retained",
          config: { paths: sources.map((name) => `uploads/${name}.md`) },
        };
        respondObservation = createKnowledgeObservationResponder(body);
        const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, body, {
          "X-Veryfront-Run-Event-Token": createKnowledgeIngestEventToken(body),
          "x-token": "test-token",
          "x-veryfront-run-stop-token": "opaque-stop-capability",
          "X-Veryfront-Inference-Token": "managed-embedding-fixture",
        });
        const response = await new ProjectRunExecuteHandler().handle(
          signal ? new Request(signed.request, { signal }) : signed.request,
          Object.assign(createCtx(signed.publicKeyPem), { projectId: body.projectId }),
        );
        assertExists(response.response);
        return await response.response.json();
      };
      await withMockFetch(async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (new URL(url).pathname.endsWith("/knowledge/ingest-source")) {
          assertEquals(new URL(url).searchParams.get("branch_id"), "branch-retained");
          const request = requestJsonBody(init);
          const resource = request?.resource;
          // Each source publishes one document here, so the retirement probe of
          // its next part position finds nothing to retire.
          if (typeof resource === "string" && resource.includes("#part-")) {
            return Response.json({ status: "absent" });
          }
          const name = sources.find((source) => resource === `uploads/${source}.md`);
          assertExists(name);
          assertEquals(request?.source_key, JSON.stringify(["upload", `uploads/${name}.md`]));
          const path = paths.get(name);
          assertExists(path);
          return Response.json(
            outputs.has(path)
              ? { status: "matched", path, version_id: canonicalKnowledgeFixtureReceipt.version_id }
              : { status: "absent" },
          );
        }
        const targetRead = knowledgeTargetReadResponse(url, outputs);
        if (targetRead) return targetRead;
        const observation = respondObservation?.(url, init);
        if (observation) return observation;
        const indexed = canonicalKnowledgeIndexResponse(url, init, publishedChecksums);
        if (indexed) return indexed;
        if (url.endsWith("/cancellation-ack")) {
          stoppedAcknowledgements++;
          return Response.json({ acknowledged: true });
        }
        const download = sources.find((name) => url.endsWith(`/uploads/uploads%2F${name}.md/url`));
        if (download) {
          return Response.json({ signed_url: `https://signed.example.test/${download}.md` });
        }
        const source = sources.find((name) => url.endsWith(`/uploads/uploads%2F${name}.md`));
        if (source) {
          return new Response(`# ${source}\n\nRetained source ${source}.`, {
            headers: { "Content-Type": "application/octet-stream" },
          });
        }
        const destination = new URL(url);
        assertEquals(destination.searchParams.get("branch_id"), "branch-retained", url);
        const path = decodeURIComponent(destination.pathname.split("/files/")[1] ?? "");
        assertStringIncludes(path, "knowledge/");
        const publication = requestJsonBody(init);
        if (outputs.has(path)) {
          assertEquals(
            publication?.required_version_id,
            canonicalKnowledgeFixtureReceipt.version_id,
          );
          assertEquals(publication?.expected_version_id, undefined);
        } else {
          assertEquals(publication?.expected_absent, true);
        }
        attempts.push(path);
        if (firstAttempt && path === paths.get("second")) {
          if (cancel) {
            const signal = observeFetchRequestInit(init).signal;
            assertExists(signal);
            held.resolve();
            await new Promise<void>((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          }
          return Response.json({ error: "synthetic publication failure" }, { status: 500 });
        }
        const content = String(requestJsonBody(init)?.content);
        outputs.set(path, content);
        return await canonicalKnowledgePublicationResponse(path, init, publishedChecksums);
      }, async () => {
        const pending = execute(`run_retained_${cancel}`, cancel ? controller.signal : undefined);
        if (cancel) {
          await Promise.race([
            held.promise,
            pending.then((result) => {
              throw new Error(JSON.stringify(result));
            }),
          ]);
          controller.abort(new Error("Run cancelled"));
        }
        const failed = await pending;
        assertEquals(failed.success, false);
        if (cancel) {
          assertStringIncludes(failed.error, "Run cancelled");
          const firstPath = paths.get("first");
          const secondPath = paths.get("second");
          assert(firstPath);
          assert(secondPath);
          assertEquals(attempts, [firstPath, secondPath]);
          assertEquals(outputs.size, 1);
          assertEquals(stoppedAcknowledgements, 1);
        } else {
          assertExists(failed.result, JSON.stringify(failed));
          assertEquals(failed.result.summary.failed_count, 1);
          assertEquals(failed.result.summary.ingested_count, 2);
          assertEquals(outputs.size, 2);
        }
        const previous = new Map(outputs);
        firstAttempt = false;
        const retried = await execute(`run_retained_retry_${cancel}`);
        assertEquals(retried.success, true, JSON.stringify(retried));
        assertEquals(retried.result.summary.ingested_count, 3);
        assertEquals(outputs.size, 3);
        // A retry rewrites the same document; only its ingest time moves.
        const withoutIngestTime = (content?: string) =>
          content?.replace(/^(timestamp|added): .*$/gm, "$1: <ingest time>");
        for (const [path, content] of previous) {
          assertEquals(withoutIngestTime(outputs.get(path)), withoutIngestTime(content));
        }
        for (const name of sources) {
          assertStringIncludes(
            outputs.get(paths.get(name) ?? "") ?? "",
            `Retained source ${name}.`,
          );
        }
        assertStringIncludes(retried.logs, "file_completed");
      });
    });
  }

  it("aborts a pending knowledge upload listing before downloads or writes start", async () => {
    const controller = new AbortController();
    const listingStarted = Promise.withResolvers<void>();
    let listingSignal: AbortSignal | undefined;
    let laterRequests = 0;
    const signed = await signedRequest(
      "/api/control-plane/runs/run_knowledge_cancel_listing/execute",
      {
        runId: "run_knowledge_cancel_listing",
        kind: "task",
        target: "task:knowledge-ingest",
        projectId: "proj-1",
        runtimeTargetKind: "main_branch",
        config: { path_prefix: "uploads", recursive: true },
      },
      { "x-token": "test-token" },
    );
    const request = new Request(signed.request, { signal: controller.signal });

    const pending = withMockFetch(
      ((_input, init) => {
        laterRequests++;
        const signal = observeFetchRequestInit(init).signal ?? undefined;
        listingSignal = signal;
        listingStarted.resolve();
        if (!signal) return Promise.reject(new Error("missing abort signal"));
        return new Promise<Response>((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          })
        );
      }) as typeof fetch,
      async () =>
        await new ProjectRunExecuteHandler().handle(
          request,
          createCtx(signed.publicKeyPem),
        ),
    );

    await listingStarted.promise;
    controller.abort(new Error("run cancelled"));
    const result = await pending;

    assertExists(result.response);
    assertEquals((await result.response.json()).success, false);
    assertExists(listingSignal);
    assertEquals(listingSignal.aborted, true);
    assertEquals(laterRequests, 1);
  });

  it("dispatches built-in style artifact builds through the reusable style executor", async () => {
    let receivedConfig: Record<string, unknown> | undefined;
    let attemptedProjectDiscovery = false;
    const handler = new ProjectRunExecuteHandler(createDeps({
      ensureProjectDiscovery: async () => {
        attemptedProjectDiscovery = true;
        return createEmptyDiscoveryResult();
      },
      executeStyleArtifactBuild: async (input) => {
        receivedConfig = input.request.config;
        return {
          success: true,
          result: {
            state: "ready",
            artifactHash: "hash-1",
            assetPath: "/_vf/css/hash-1.css",
          },
          logs: null,
          duration_ms: 12,
        };
      },
    }));
    const body = {
      runId: "run_style_artifact_1",
      kind: "task",
      target: "task:style-artifact-build",
      projectId: "proj-1",
      config: { environment_name: "preview" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_style_artifact_1/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(await result.response.json(), {
      success: true,
      result: {
        state: "ready",
        artifactHash: "hash-1",
        assetPath: "/_vf/css/hash-1.css",
      },
      logs: null,
      duration_ms: 12,
    });
    assertEquals(receivedConfig, { environment_name: "preview" });
    assertEquals(attemptedProjectDiscovery, false);
  });

  it("dispatches dependency artifact builds without project discovery", async () => {
    let receivedConfig: Record<string, unknown> | undefined;
    let attemptedProjectDiscovery = false;
    const handler = new ProjectRunExecuteHandler(createDeps({
      ensureProjectDiscovery: async () => {
        attemptedProjectDiscovery = true;
        return createEmptyDiscoveryResult();
      },
      executeDependencyArtifactBuild: async (input) => {
        receivedConfig = input.request.config;
        return {
          success: true,
          result: { state: "ready", assetCount: 2 },
          logs: null,
          duration_ms: 11,
        };
      },
    }));
    const config = {
      artifact_id: "11111111-1111-4111-8111-111111111111",
      attempt_count: 1,
      identity: {
        origin_key: "npm:public",
        package_name: "fixture-package",
        exact_version: "1.2.3",
        subpath: "",
        target: "es2022",
        profile: "standard-v1",
      },
      policy: { decision: "allow" },
    };
    const body = {
      runId: "run_dependency_artifact_1",
      kind: "task",
      target: "task:dependency-artifact-build",
      projectId: "proj-1",
      config,
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_dependency_artifact_1/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(await result.response.json(), {
      success: true,
      result: { state: "ready", assetCount: 2 },
      logs: null,
      duration_ms: 11,
    });
    assertEquals(receivedConfig, config);
    assertEquals(attemptedProjectDiscovery, false);
  });

  it("runs the default dependency artifact executor and publishes its graph", async () => {
    const body = {
      runId: "run_dependency_artifact_default",
      kind: "task",
      target: "task:dependency-artifact-build",
      projectId: "proj-1",
      config: {
        artifact_id: "11111111-1111-4111-8111-111111111111",
        attempt_count: 1,
        identity: {
          origin_key: "npm:public",
          package_name: "fixture-package",
          exact_version: "1.2.3",
          subpath: "",
          target: "es2022",
          profile: "standard-v1",
        },
        policy: { decision: "allow" },
      },
    };
    const signed = await signedRequest(
      "/api/control-plane/runs/run_dependency_artifact_default/execute",
      body,
      { "x-token": "test-token" },
    );
    let uploads = 0;
    let publications = 0;

    const result = await withMockFetch(
      (async (input) => {
        const url = String(input);
        if (url.startsWith("https://esm.sh/")) {
          return new Response("export const ready = true;", {
            status: 200,
            headers: { "Content-Type": "text/javascript" },
          });
        }
        if (url.includes("/assets/")) {
          uploads++;
          return new Response(JSON.stringify({ stored: true, existed: false }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/result")) {
          publications++;
          return new Response(JSON.stringify({ accepted: true, state: "ready" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("Not found", { status: 404 });
      }) as typeof fetch,
      async () =>
        await new ProjectRunExecuteHandler().handle(
          signed.request,
          createCtx(signed.publicKeyPem),
        ),
    );

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, true);
    assertEquals(payload.result.state, "ready");
    assertEquals(uploads, 1);
    assertEquals(publications, 1);
  });

  it("aborts an in-flight dependency asset upload and never publishes the result", async () => {
    const controller = new AbortController();
    const uploadStarted = Promise.withResolvers<void>();
    let uploadSignal: AbortSignal | undefined;
    let publications = 0;
    const body = {
      runId: "run_dependency_artifact_cancel_upload",
      kind: "task",
      target: "task:dependency-artifact-build",
      projectId: "proj-1",
      config: {
        artifact_id: "11111111-1111-4111-8111-111111111111",
        attempt_count: 1,
        identity: {
          origin_key: "npm:public",
          package_name: "fixture-package",
          exact_version: "1.2.3",
          subpath: "",
          target: "es2022",
          profile: "standard-v1",
        },
        policy: { decision: "allow" },
      },
    };
    const signed = await signedRequest(
      "/api/control-plane/runs/run_dependency_artifact_cancel_upload/execute",
      body,
      { "x-token": "test-token" },
    );
    const request = new Request(signed.request, { signal: controller.signal });

    const pending = withMockFetch(
      ((input, init) => {
        const url = String(input);
        if (url.startsWith("https://esm.sh/")) {
          return Promise.resolve(
            new Response("export const ready = true;", {
              status: 200,
              headers: { "Content-Type": "text/javascript" },
            }),
          );
        }
        if (url.includes("/assets/")) {
          const signal = observeFetchRequestInit(init).signal ?? undefined;
          uploadSignal = signal;
          uploadStarted.resolve();
          if (!signal) return Promise.reject(new Error("missing abort signal"));
          return new Promise<Response>((_resolve, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            })
          );
        }
        if (url.endsWith("/result")) publications++;
        return Promise.resolve(new Response("Not found", { status: 404 }));
      }) as typeof fetch,
      async () =>
        await new ProjectRunExecuteHandler().handle(request, createCtx(signed.publicKeyPem)),
    );

    await uploadStarted.promise;
    controller.abort(new Error("run cancelled"));
    const result = await pending;

    assertExists(result.response);
    assertEquals((await result.response.json()).success, false);
    assertEquals(uploadSignal?.aborted, true);
    assertEquals(publications, 0);
  });

  it("does not continue a release asset build after its start request is cancelled", async () => {
    const controller = new AbortController();
    const body = {
      runId: "run_release_asset_cancelled",
      kind: "task",
      target: "task:release-asset-build",
      projectId: "proj-1",
      config: { release_id: "release-1", release_version: 1 },
    };
    const signed = await signedRequest(
      "/api/control-plane/runs/run_release_asset_cancelled/execute",
      body,
      { "x-token": "test-token" },
    );
    const request = new Request(signed.request, { signal: controller.signal });
    const ctx = createCtx(signed.publicKeyPem);
    ctx.config = {};
    let fetchCalls = 0;

    const result = await withMockFetch(
      (async (input) => {
        fetchCalls++;
        assertStringIncludes(String(input), "/releases/release-1/asset-manifest/builds");
        controller.abort(new Error("run cancelled"));
        return new Response(
          JSON.stringify({ id: "build-1", manifest_version: 1, state: "building" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
      async () => await new ProjectRunExecuteHandler().handle(request, ctx),
    );

    assertExists(result.response);
    assertEquals((await result.response.json()).success, false);
    assertEquals(fetchCalls, 1);
  });

  it("runs the default release asset executor through upload and manifest publication", async () => {
    const body = {
      runId: "run_release_asset_default",
      kind: "task",
      target: "task:release-asset-build",
      projectId: "proj-1",
      config: { release_id: "release-1", release_version: 1 },
    };
    const signed = await signedRequest(
      "/api/control-plane/runs/run_release_asset_default/execute",
      body,
      { "x-token": "test-token" },
    );
    const ctx = createCtx(signed.publicKeyPem);
    ctx.config = {};
    const requests: string[] = [];

    const result = await withMockFetch(
      (async (input, init) => {
        const url = String(input);
        requests.push(`${observeFetchRequestInit(init).method ?? "GET"} ${url}`);
        if (url.endsWith("/asset-manifest/builds")) {
          return new Response(
            JSON.stringify({ id: "build-1", manifest_version: 1, state: "building" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/releases/release-1/files?")) {
          return new Response(
            JSON.stringify({
              data: [{
                id: "file-1",
                version_id: "version-1",
                path: "pages/index.tsx",
                content: "export default function Page() { return null; }",
                type: "page",
                size: 49,
                updated_at: "2026-09-30T00:00:00.000Z",
              }],
              page_info: { self: null, first: null, next: null, prev: null },
              release_id: "release-1",
              release_version: "1",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/asset-manifest/assets")) {
          return new Response(JSON.stringify({ stored: true, existed: false }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/asset-manifest")) {
          return new Response(JSON.stringify({ state: "ready", manifest_version: 1 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("Not found", { status: 404 });
      }) as typeof fetch,
      async () => await new ProjectRunExecuteHandler().handle(signed.request, ctx),
    );

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, true, payload.error);
    assertEquals(payload.result.state, "ready");
    assertEquals(requests.some((request) => request.includes("asset-manifest/assets")), true);
    assertEquals(requests.some((request) => request.startsWith("PUT ")), true);
  });

  it("skips assets the project has, and uploads them after the API refuses the manifest", async () => {
    const body = {
      runId: "run_release_asset_lookup",
      kind: "task",
      target: "task:release-asset-build",
      projectId: "proj-1",
      config: { release_id: "release-1", release_version: 1 },
    };
    const signed = await signedRequest(
      "/api/control-plane/runs/run_release_asset_lookup/execute",
      body,
      { "x-token": "test-token" },
    );
    const ctx = createCtx(signed.publicKeyPem);
    ctx.config = {};
    const requests: string[] = [];
    let manifestPuts = 0;

    const result = await withMockFetch(
      (async (input, init) => {
        const url = String(input);
        requests.push(`${observeFetchRequestInit(init).method ?? "GET"} ${url}`);
        if (url.endsWith("/asset-manifest/builds")) {
          return new Response(
            JSON.stringify({ id: "build-1", manifest_version: 1, state: "building" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/releases/release-1/files?")) {
          return new Response(
            JSON.stringify({
              data: [{
                id: "file-1",
                version_id: "version-1",
                path: "pages/index.tsx",
                content: "export default function Page() { return null; }",
                type: "page",
                size: 49,
                updated_at: "2026-09-30T00:00:00.000Z",
              }],
              page_info: { self: null, first: null, next: null, prev: null },
              release_id: "release-1",
              release_version: "1",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/asset-manifest/assets/lookup")) {
          const { content_hashes } = JSON.parse(String(observeFetchRequestInit(init).body));
          return Response.json({ stored_content_hashes: content_hashes });
        }
        if (url.endsWith("/asset-manifest/assets")) {
          return new Response(JSON.stringify({ stored: true, existed: false }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/asset-manifest")) {
          if (++manifestPuts === 1) {
            return Response.json({ title: "Validation failed", status: 400 }, { status: 400 });
          }
          return new Response(JSON.stringify({ state: "ready", manifest_version: 1 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("Not found", { status: 404 });
      }) as typeof fetch,
      async () => await new ProjectRunExecuteHandler().handle(signed.request, ctx),
    );

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, true, payload.error);
    assertEquals(payload.result.state, "ready");
    const steps = requests
      .map((request) => request.split("/asset-manifest")[1])
      .filter((path): path is string => path !== undefined);
    assertEquals(steps.slice(0, 3), ["/builds", "/assets/lookup", ""]);
    assertEquals(steps.slice(3, -1).every((path) => path === "/assets"), true);
    assert(steps.length > 4);
    assertEquals(steps.at(-1), "");
  });

  it("completes every built-in build on a shared runtime that refuses project code", async () => {
    const marker = "__buildRanProjectCode";
    const globals = globalThis as Record<string, unknown>;
    const sources = {
      "pages/index.tsx": `globalThis.${marker} = "page";
export default function Page() { return <main className="px-4">Hi</main>; }`,
      "tools/lookup.ts": `import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
globalThis.${marker} = "tool";
export default tool({
  id: "lookup",
  description: "Look up a record",
  inputSchema: defineSchema((v) => v.object({ id: v.string() }))(),
  execute: ({ id }) => ({ id }),
});`,
      "tasks/nightly.ts": `globalThis.${marker} = "task"; export default { run: () => 1 };`,
    };
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const styleRecorder = createStyleArtifactFetchRecorder();
    const configs = {
      "task:release-asset-build": { release_id: "release-1", release_version: 1 },
      "task:style-artifact-build": { environment_name: "Preview" },
      "task:dependency-artifact-build": {
        artifact_id: "11111111-1111-4111-8111-111111111111",
        attempt_count: 1,
        identity: {
          origin_key: "npm:public",
          package_name: "fixture-package",
          exact_version: "1.2.3",
          subpath: "",
          target: "es2022",
          profile: "standard-v1",
        },
        policy: { decision: "allow" },
      },
    };

    for (const [target, config] of Object.entries(configs)) {
      const runId = `run_refusing_runtime_${target.slice("task:".length)}`;
      const signed = await signedRequest(
        `/api/control-plane/runs/${runId}/execute`,
        { runId, kind: "task", target, projectId: "proj-1", config },
        { "x-token": "test-token" },
      );
      const ctx = target === "task:style-artifact-build"
        ? createStyleArtifactCtx(signed.publicKeyPem, {
          files: Object.entries(sources).map(([path, content]) => ({ path, content })),
          stylesheet: "@tailwind utilities;",
        }).ctx
        : createCtx(signed.publicKeyPem);
      ctx.config ??= {};
      // Same shape as a hosted runtime started without the project-code grant.
      Object.assign(ctx.adapter.fs, {
        isMultiProjectMode: () => true,
        isContextualMode: () => false,
        isFixedProjectMode: () => false,
        runWithContext: (_slug: string, _token: string, run: () => Promise<unknown>) => run(),
      });
      ctx.proxyToken = "test-token";
      assertEquals(requiresIsolatedProjectRuntime(ctx), true);

      const result = await withMockFetch(
        (async (input, init) => {
          const url = String(input instanceof Request ? input.url : input);
          if (target === "task:style-artifact-build") return styleRecorder.fetch(input, init);
          if (url.startsWith("https://esm.sh/")) {
            return new Response("export const ready = true;", {
              status: 200,
              headers: { "Content-Type": "text/javascript" },
            });
          }
          if (url.endsWith("/asset-manifest/builds")) {
            return json({ id: "build-1", manifest_version: 1, state: "building" });
          }
          if (url.includes("/releases/release-1/files?")) {
            return json({
              data: Object.entries(sources).map(([path, content], index) => ({
                id: `file-${index}`,
                version_id: `version-${index}`,
                path,
                content,
                type: "page",
                size: content.length,
                updated_at: "2026-09-30T00:00:00.000Z",
              })),
              page_info: { self: null, first: null, next: null, prev: null },
              release_id: "release-1",
              release_version: "1",
            });
          }
          if (url.includes("/assets")) return json({ stored: true, existed: false });
          if (url.endsWith("/asset-manifest")) return json({ state: "ready", manifest_version: 1 });
          if (url.endsWith("/result")) return json({ accepted: true, state: "ready" });
          return new Response("Not found", { status: 404 });
        }) as typeof fetch,
        async () =>
          await withEnv(
            { VF_CACHE_BACKEND: "memory" },
            async () => await new ProjectRunExecuteHandler().handle(signed.request, ctx),
          ),
      );

      assertExists(result.response);
      const payload = await result.response.json();
      assertEquals(payload.success, true, `${target}: ${payload.error}`);
      assertEquals(globals[marker], undefined, `${target} ran project code`);
    }
    assertEquals(styleRecorder.upserts.at(-1)?.status, "ready");
  });

  it("aborts an in-flight release asset upload and never publishes the manifest", async () => {
    const controller = new AbortController();
    const uploadStarted = Promise.withResolvers<void>();
    let uploadSignal: AbortSignal | undefined;
    let manifestPuts = 0;
    let failureReports = 0;
    const body = {
      runId: "run_release_asset_cancel_upload",
      kind: "task",
      target: "task:release-asset-build",
      projectId: "proj-1",
      config: { release_id: "release-1", release_version: 1 },
    };
    const signed = await signedRequest(
      "/api/control-plane/runs/run_release_asset_cancel_upload/execute",
      body,
      { "x-token": "test-token" },
    );
    const request = new Request(signed.request, { signal: controller.signal });
    const ctx = createCtx(signed.publicKeyPem);
    ctx.config = {};

    const pending = withMockFetch(
      ((input, init) => {
        const url = String(input);
        if (url.endsWith("/asset-manifest/state")) {
          failureReports++;
          return Promise.resolve(
            new Response(JSON.stringify({ state: "failed" }), { status: 200 }),
          );
        }
        if (url.endsWith("/asset-manifest/builds")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ id: "build-1", manifest_version: 1, state: "building" }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        if (url.includes("/releases/release-1/files?")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                data: [{
                  id: "file-1",
                  version_id: "version-1",
                  path: "pages/index.tsx",
                  content: "export default function Page() { return null; }",
                  type: "page",
                  size: 49,
                  updated_at: "2026-09-30T00:00:00.000Z",
                }],
                page_info: { self: null, first: null, next: null, prev: null },
                release_id: "release-1",
                release_version: "1",
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        if (url.endsWith("/asset-manifest/assets")) {
          const signal = observeFetchRequestInit(init).signal ?? undefined;
          uploadSignal = signal;
          uploadStarted.resolve();
          if (!signal) return Promise.reject(new Error("missing abort signal"));
          return new Promise<Response>((_resolve, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            })
          );
        }
        if (
          url.endsWith("/asset-manifest") && observeFetchRequestInit(init).method === "PUT"
        ) manifestPuts++;
        return Promise.resolve(new Response("Not found", { status: 404 }));
      }) as typeof fetch,
      async () => await new ProjectRunExecuteHandler().handle(request, ctx),
    );

    await uploadStarted.promise;
    controller.abort(new Error("run cancelled"));
    const result = await pending;

    assertExists(result.response);
    assertEquals((await result.response.json()).success, false);
    assertEquals(uploadSignal?.aborted, true);
    assertEquals(manifestPuts, 0);
    assertEquals(failureReports, 1);
  });

  for (const reportOutcome of ["acknowledged", "deadline"] as const) {
    it(`bounds a timed-out build's ${reportOutcome} failure report`, async () => {
      const controller = new AbortController();
      const uploadStarted = Promise.withResolvers<void>();
      let uploadSignal: AbortSignal | undefined;
      let manifestPuts = 0;
      let failureReports = 0;
      let reportSignal: AbortSignal | undefined;
      let reportVersion: number | undefined;
      const body = {
        runId: "run_release_asset_upload_deadline",
        kind: "task",
        target: "task:release-asset-build",
        projectId: "proj-1",
        config: { release_id: "release-1", release_version: 1 },
      };
      const signed = await signedRequest(
        "/api/control-plane/runs/run_release_asset_upload_deadline/execute",
        body,
        { "x-token": "test-token" },
      );
      const request = new Request(signed.request, { signal: controller.signal });
      const ctx = createCtx(signed.publicKeyPem);
      ctx.config = {};

      const pending = withMockFetch(
        ((input, init) => {
          const url = String(input);
          if (url.endsWith("/asset-manifest/state")) {
            failureReports++;
            const requestInit = observeFetchRequestInit(init);
            reportSignal = requestInit.signal ?? undefined;
            reportVersion = JSON.parse(String(requestInit.body)).manifest_version;
            if (reportOutcome === "deadline") {
              const signal = reportSignal;
              if (!signal) return Promise.reject(new Error("Missing report deadline"));
              return new Promise<Response>((_resolve, reject) => {
                if (signal.aborted) reject(signal.reason);
                else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
              });
            }
            return Promise.resolve(
              new Response(JSON.stringify({ state: "failed" }), { status: 200 }),
            );
          }
          if (url.endsWith("/asset-manifest/builds")) {
            return Promise.resolve(
              new Response(
                JSON.stringify({ id: "build-1", manifest_version: 1, state: "building" }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              ),
            );
          }
          if (url.includes("/releases/release-1/files?")) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  data: [{
                    id: "file-1",
                    version_id: "version-1",
                    path: "pages/index.tsx",
                    content: "export default function Page() { return null; }",
                    type: "page",
                    size: 49,
                    updated_at: "2026-09-30T00:00:00.000Z",
                  }],
                  page_info: { self: null, first: null, next: null, prev: null },
                  release_id: "release-1",
                  release_version: "1",
                }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              ),
            );
          }
          if (url.endsWith("/asset-manifest/assets")) {
            const signal = observeFetchRequestInit(init).signal ?? undefined;
            uploadSignal = signal;
            uploadStarted.resolve();
            if (!signal) return Promise.reject(new Error("missing abort signal"));
            return new Promise<Response>((_resolve, reject) =>
              signal.addEventListener("abort", () => reject(signal.reason), {
                once: true,
              })
            );
          }
          if (
            url.endsWith("/asset-manifest") && observeFetchRequestInit(init).method === "PUT"
          ) manifestPuts++;
          return Promise.resolve(new Response("Not found", { status: 404 }));
        }) as typeof fetch,
        async () => await new ProjectRunExecuteHandler().handle(request, ctx),
      );

      await uploadStarted.promise;
      controller.abort(new DOMException("Run deadline exceeded", "TimeoutError"));
      const result = await pending;

      assertExists(result.response);
      assertEquals((await result.response.json()).success, false);
      assertEquals(uploadSignal?.aborted, true);
      assertEquals(manifestPuts, 0);
      assertEquals(failureReports, 1, "Timed-out build must report a terminal manifest state");
      assertExists(reportSignal);
      assertNotEquals(reportSignal, uploadSignal);
      assertEquals(reportSignal.aborted, reportOutcome === "deadline");
      assertEquals(reportVersion, 1);
    });
  }

  it("builds style artifacts from adapter source files and adapter stylesheet reads", async () => {
    const body = {
      runId: "run_style_artifact_adapter_source",
      kind: "task",
      target: "task:style-artifact-build",
      projectId: "proj-1",
      config: { environment_name: "Preview" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_style_artifact_adapter_source/execute",
      body,
      { "x-token": "test-token" },
    );
    const { ctx, readCalls, sourceFileCalls } = createStyleArtifactCtx(publicKeyPem, {
      files: [{
        path: "pages/index.tsx",
        content:
          'export default function Page() { return <main className="px-4 text-red-500">Hi</main>; }',
      }],
      stylesheet: "@tailwind utilities; .from-css { color: red; }",
      stylesheetPath: "src/styles.css",
    });
    const recorder = createStyleArtifactFetchRecorder();

    const result = await withMockFetch(
      recorder.fetch,
      async () => await new ProjectRunExecuteHandler().handle(request, ctx),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    const json = await result.response.json();
    assertEquals(json.success, true);
    assertEquals(sourceFileCalls.count, 1);
    assertEquals(readCalls, ["src/styles.css"]);
    assertEquals(recorder.upserts.length, 1);
    assertEquals(recorder.upserts[0]?.environment_name, "Preview");
    assertEquals(recorder.upserts[0]?.status, "ready");
    assertEquals(typeof recorder.upserts[0]?.artifact_hash, "string");
  });

  it("fails release style sources closed on authorization, missing release, and partial content", async () => {
    for (const status of [401, 403, 404, 200]) {
      const body = {
        runId: "run_release_denied",
        kind: "task",
        target: "task:style-artifact-build",
        projectId: "proj-1",
        config: { release_id: "release-1", style_profile_hash: "queued-release-profile" },
      };
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_release_denied/execute",
        body,
        { "x-token": "test-token" },
      );
      const { ctx, readCalls, sourceFileCalls } = createStyleArtifactCtx(publicKeyPem, {
        files: [{ path: "pages/index.tsx", content: "export default () => null;" }],
        stylesheet: "@tailwind utilities;",
      });
      const recorder = createStyleArtifactFetchRecorder();
      const result = await withMockFetch(async (input, init) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (url.includes("/releases/release-1/files?")) {
          if (status === 200) {
            return new Response(
              JSON.stringify({
                data: [{
                  id: "missing",
                  version_id: "v-missing",
                  path: "pages/index.tsx",
                  type: "page",
                  size: 1,
                  updated_at: "2026-10-10T00:00:00Z",
                }],
                page_info: { self: null, first: null, next: null, prev: null },
                release_id: "release-1",
                release_version: "1",
              }),
              { headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response("Unavailable", { status });
        }
        return await recorder.fetch(input, init);
      }, () => new ProjectRunExecuteHandler().handle(request, ctx));
      assertExists(result.response);
      const json = await result.response.json();
      assertEquals(json.success, false);
      assertEquals(typeof json.error, "string");
      assertEquals(sourceFileCalls.count, 0);
      assertEquals(readCalls, []);
      assertEquals(recorder.upserts.filter((upsert) => upsert.status === "ready"), []);
      assertEquals(recorder.upserts.length, 1);
      assertEquals(recorder.upserts[0]?.status, "failed");
      assertEquals(recorder.upserts[0]?.style_profile_hash, "queued-release-profile");
    }
  });

  it("owns release style sources independently of ambient main", async () => {
    const { createStyleScopeProfile } = await import(
      "#veryfront/html/styles-builder/style-scope-profile.ts"
    );
    const { runWithProjectEnv } = await import("#veryfront/server/project-env/storage.ts");
    const releaseConfig =
      'import { defineConfigWithEnv, getEnv } from "veryfront"; export default defineConfigWithEnv((env) => ({ tailwind: { stylesheet: env === "release" && (getEnv("STYLE_OVERRIDE") ?? "missing") === "missing" ? "release.css" : "ambient.css" } }));';
    const { evaluateHostedConfigSource } = await import("#veryfront/config/loader.ts");
    const expectedConfig = await evaluateHostedConfigSource({
      cacheKey: "release-style-exact-context-reference",
      source: { fileName: "veryfront.config.ts", source: releaseConfig },
      environmentName: "release",
      environment: {},
    });
    assertEquals(expectedConfig.tailwind?.stylesheet, "release.css");
    const expectedProfile = createStyleScopeProfile(expectedConfig);
    const hashes: unknown[] = [];
    for (const ambient of ['@import "tw-animate-css";', ".changed-main { color: blue; }"]) {
      const body = {
        runId: "run_release_snapshot",
        kind: "task",
        target: "task:style-artifact-build",
        projectId: "proj-1",
        config: { release_id: "release-1", style_profile_hash: expectedProfile.hash },
      };
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_release_snapshot/execute",
        body,
        { "x-token": "test-token" },
      );
      const { ctx, readCalls, sourceFileCalls } = createStyleArtifactCtx(publicKeyPem, {
        files: [{ path: "pages/index.tsx", content: "export default () => null;" }],
        stylesheet: ambient,
        stylesheetPath: "main.css",
        contentContext: { sourceType: "branch", projectSlug: "demo-project", branch: "main" },
      });
      const recorder = createStyleArtifactFetchRecorder();
      let releaseReads = 0;
      const result = await withMockFetch(
        async (input, init) => {
          const url = input instanceof Request ? input.url : input.toString();
          if (url.includes("/releases/release-1/files?")) {
            releaseReads++;
            assertEquals(
              new Headers(observeFetchRequestInit(init).headers).get("Authorization"),
              "Bearer test-token",
            );
            return new Response(
              JSON.stringify({
                data: [
                  {
                    id: "config",
                    version_id: "config-version",
                    path: "veryfront.config.ts",
                    type: "file",
                    content: releaseConfig,
                    size: 60,
                    updated_at: "2026-10-10T00:00:00Z",
                  },
                  {
                    id: "css",
                    version_id: "css-version",
                    path: "release.css",
                    type: "file",
                    content: '@import "tailwindcss"; @plugin "tailwindcss-animate";',
                    size: 60,
                    updated_at: "2026-10-10T00:00:00Z",
                  },
                  {
                    id: "page",
                    version_id: "page-version",
                    path: "pages/index.tsx",
                    type: "page",
                    content: 'export default () => <div className="text-red-500" />;',
                    size: 60,
                    updated_at: "2026-10-10T00:00:00Z",
                  },
                ],
                page_info: { self: null, first: null, next: null, prev: null },
                release_id: "release-1",
                release_version: "1",
              }),
              { headers: { "Content-Type": "application/json" } },
            );
          }
          return await recorder.fetch(input, init);
        },
        () =>
          runWithProjectEnv(
            { STYLE_OVERRIDE: ambient },
            () => new ProjectRunExecuteHandler().handle(request, ctx),
          ),
      );
      assertExists(result.response);
      const json = await result.response.json();
      assertEquals(json.success, true, json.error);
      assertEquals(releaseReads, 1);
      assertEquals(sourceFileCalls.count, 0);
      assertEquals(readCalls, []);
      assertEquals(recorder.upserts[0]?.release_id, "release-1");
      assertEquals(recorder.upserts[0]?.style_profile_hash, expectedProfile.hash);
      const { acquireCSSGenerationSession, extractCandidatesFromFiles } = await import(
        "#veryfront/html/styles-builder/tailwind-compiler.ts"
      );
      const { hashCandidates } = await import("#veryfront/html/styles-builder/css-identity.ts");
      const { createPreparedProjectCSSContext, tryGetPreparedProjectCSS } = await import(
        "#veryfront/html/styles-builder/prepared-project-css-cache.ts"
      );
      const candidates = extractCandidatesFromFiles([{
        path: "veryfront.config.ts",
        content: releaseConfig,
      }, {
        path: "release.css",
        content: '@import "tailwindcss"; @plugin "tailwindcss-animate";',
      }, {
        path: "pages/index.tsx",
        content: 'export default () => <div className="text-red-500" />;',
      }], { projectDir: ctx.projectDir, styleProfile: expectedProfile });
      const prepared = await tryGetPreparedProjectCSS(
        createPreparedProjectCSSContext(
          "demo-project",
          "release:release-1",
          '@import "tailwindcss"; @plugin "tailwindcss-animate";',
          expectedProfile.hash,
          {
            cssPipelineIdentity: acquireCSSGenerationSession(true).cacheIdentity,
            candidatesHash: hashCandidates(candidates),
            minify: true,
            environment: "preview",
            buildMode: "production",
          },
        ),
      );
      assertExists(prepared);
      assertEquals(prepared.hash, recorder.upserts[0]?.artifact_hash);
      hashes.push(recorder.upserts[0]?.artifact_hash);
    }
    assertEquals(typeof hashes[0], "string");
    assertEquals(hashes[0], hashes[1]);
  });

  it("uses an explicit release selector instead of the preview request context", async () => {
    const body = {
      runId: "run_style_artifact_explicit_release",
      kind: "task",
      target: "task:style-artifact-build",
      projectId: "proj-1",
      config: { release_id: "release-1" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_style_artifact_explicit_release/execute",
      body,
      { "x-token": "test-token" },
    );
    const { ctx, readCalls, sourceFileCalls } = createStyleArtifactCtx(publicKeyPem, {
      files: [{
        path: "pages/index.tsx",
        content:
          'export default function Page() { return <main className="px-4 text-red-500">Hi</main>; }',
      }],
      stylesheet: "@tailwind utilities; .from-css { color: red; }",
      stylesheetPath: "src/styles.css",
      contentContext: {
        sourceType: "release",
        projectSlug: "demo-project",
        releaseId: "release-1",
      },
    });
    const recorder = createStyleArtifactFetchRecorder();

    const result = await withMockFetch(
      recorder.fetch,
      async () => await new ProjectRunExecuteHandler().handle(request, ctx),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    const json = await result.response.json();
    assertEquals(json.success, true);
    assertEquals(sourceFileCalls.count, 0);
    assertEquals(readCalls, []);
    assertEquals(recorder.upserts.length, 1);
    assertEquals(recorder.upserts[0]?.release_id, "release-1");
    assertEquals(recorder.upserts[0]?.environment_name, undefined);
    assertEquals(recorder.upserts[0]?.status, "ready");
    assertEquals(typeof recorder.upserts[0]?.artifact_hash, "string");
  });

  for (const poisonMode of ["map", "find", "push", "iterator"]) {
    it(`keeps release bytes and config selection after tenant ${poisonMode} replacement`, async () => {
      const map = Array.prototype.map;
      const find = Array.prototype.find;
      const push = Array.prototype.push;
      const iterator = Array.prototype[Symbol.iterator];
      const apply = Reflect.apply;
      let baselineHash: unknown;
      let baselineProfile: unknown;
      for (const poison of ["none", poisonMode]) {
        const body = {
          runId: `run_style_${poison}`,
          kind: "task",
          target: "task:style-artifact-build",
          projectId: "proj-1",
          config: { release_id: "release-1" },
        };
        const { request, publicKeyPem } = await signedRequest(
          `/api/control-plane/runs/run_style_${poison}/execute`,
          body,
          { "x-token": "test-token" },
        );
        const { ctx, readCalls, sourceFileCalls } = createStyleArtifactCtx(publicKeyPem, {
          files: [],
          stylesheet: '@import "tw-animate-css";',
        });
        const recorder = createStyleArtifactFetchRecorder();
        let replacements = 0;
        let result;
        try {
          result = await withMockFetch(
            recorder.fetch,
            () => {
              if (poison === "map") {
                Array.prototype.map = function <T, U>(
                  this: T[],
                  callback: (value: T, index: number, array: T[]) => U,
                  thisArg?: unknown,
                ): U[] {
                  const source: unknown = this[0];
                  if (
                    typeof source === "object" && source !== null && "path" in source &&
                    source.path === "veryfront.config.ts" && "content" in source
                  ) {
                    replacements++;
                    throw new Error("Tenant replaced release snapshot map");
                  }
                  return apply(map, this, [callback, thisArg]) as U[];
                };
              }
              if (poison === "push") {
                Array.prototype.push = function <T>(this: T[], ...items: T[]): number {
                  for (let index = 0; index < items.length; index++) {
                    const source: unknown = items[index];
                    if (
                      typeof source === "object" && source !== null && "path" in source &&
                      source.path === "veryfront.config.ts" && "content" in source
                    ) {
                      replacements++;
                      throw new Error("Tenant replaced release snapshot push");
                    }
                  }
                  return apply(push, this, items);
                };
              }
              if (poison === "iterator") {
                Array.prototype[Symbol.iterator] = function (this: readonly unknown[]) {
                  if (this === VERYFRONT_CONFIG_FILES) {
                    replacements++;
                    return apply(iterator, [], []);
                  }
                  return apply(iterator, this, []);
                };
              }
              if (poison === "find") {
                Array.prototype.find = function (...args: Parameters<typeof find>) {
                  if (
                    this[0]?.path === "veryfront.config.ts" && this[0]?.version_id === undefined
                  ) {
                    replacements++;
                    throw new Error("Tenant replaced release config find");
                  }
                  return apply(find, this, args);
                };
              }
              return new ProjectRunExecuteHandler().handle(request, ctx);
            },
          );
        } finally {
          Array.prototype.map = map;
          Array.prototype.find = find;
          Array.prototype.push = push;
          Array.prototype[Symbol.iterator] = iterator;
        }
        assertExists(result.response);
        const json = await result.response.json();
        assertEquals(json.success, true, json.error);
        assertEquals(replacements, 0);
        assertEquals(sourceFileCalls.count, 0);
        assertEquals(readCalls, []);
        assertEquals(recorder.upserts.length, 1);
        assertEquals(recorder.upserts[0]?.status, "ready");
        if (poison === "none") {
          baselineHash = recorder.upserts[0]?.artifact_hash;
          baselineProfile = recorder.upserts[0]?.style_profile_hash;
          assertEquals(typeof baselineHash, "string");
        } else {
          assertEquals(recorder.upserts[0]?.artifact_hash, baselineHash);
          assertEquals(recorder.upserts[0]?.style_profile_hash, baselineProfile);
        }
      }
    });
  }

  it("uses captured intrinsics for explicit style selectors", async () => {
    const body = {
      runId: "run_style_artifact_captured_intrinsics",
      kind: "task",
      target: "task:style-artifact-build",
      projectId: "proj-1",
      config: { release_id: "release-1" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_style_artifact_captured_intrinsics/execute",
      body,
      { "x-token": "test-token" },
    );
    const { ctx, readCalls, sourceFileCalls } = createStyleArtifactCtx(publicKeyPem, {
      files: [{
        path: "pages/index.tsx",
        content:
          'export default function Page() { return <main className="px-4 text-red-500">Hi</main>; }',
      }],
      stylesheet: "@tailwind utilities; .from-css { color: red; }",
      stylesheetPath: "src/styles.css",
      contentContext: {
        sourceType: "release",
        projectSlug: "demo-project",
        releaseId: "release-1",
      },
    });
    const recorder = createStyleArtifactFetchRecorder();

    const result = await withMockFetch(
      recorder.fetch,
      async () => {
        const values = Object.values;
        const some = Array.prototype.some;
        Object.values = ((value: object) => {
          if (Object.prototype.hasOwnProperty.call(value, "releaseId")) {
            throw new Error("Project replaced Object.values");
          }
          return values(value);
        }) as typeof Object.values;
        Array.prototype.some = function (...args: Parameters<typeof some>) {
          if (this.includes("release-1")) throw new Error("Project replaced Array.some");
          return Reflect.apply(some, this, args);
        };
        try {
          return await new ProjectRunExecuteHandler().handle(request, ctx);
        } finally {
          Object.values = values;
          Array.prototype.some = some;
        }
      },
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    const json = await result.response.json();
    assertEquals(json.success, true);
    assertEquals(sourceFileCalls.count, 0);
    assertEquals(readCalls, []);
    assertEquals(recorder.upserts.length, 1);
    assertEquals(recorder.upserts[0]?.release_id, "release-1");
    assertEquals(recorder.upserts[0]?.environment_name, undefined);
    assertEquals(recorder.upserts[0]?.status, "ready");
    assertEquals(typeof recorder.upserts[0]?.artifact_hash, "string");
  });

  it("uses the preview request context when no selector is explicit", async () => {
    const body = {
      runId: "run_style_artifact_context_fallback",
      kind: "task",
      target: "task:style-artifact-build",
      projectId: "proj-1",
      config: {},
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_style_artifact_context_fallback/execute",
      body,
      { "x-token": "test-token" },
    );
    const { ctx, readCalls, sourceFileCalls } = createStyleArtifactCtx(publicKeyPem, {
      files: [{
        path: "pages/index.tsx",
        content:
          'export default function Page() { return <main className="px-4 text-red-500">Hi</main>; }',
      }],
      stylesheet: "@tailwind utilities; .from-css { color: red; }",
      stylesheetPath: "src/styles.css",
    });
    const recorder = createStyleArtifactFetchRecorder();

    const result = await withMockFetch(
      recorder.fetch,
      async () => await new ProjectRunExecuteHandler().handle(request, ctx),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    const json = await result.response.json();
    assertEquals(json.success, true);
    assertEquals(sourceFileCalls.count, 1);
    assertEquals(readCalls, ["src/styles.css"]);
    assertEquals(recorder.upserts.length, 1);
    assertEquals(recorder.upserts[0]?.release_id, undefined);
    assertEquals(recorder.upserts[0]?.environment_name, "Preview");
    assertEquals(recorder.upserts[0]?.status, "ready");
    assertEquals(typeof recorder.upserts[0]?.artifact_hash, "string");
  });

  it("rejects multiple explicit style selectors before reading source files", async () => {
    const body = {
      runId: "run_style_artifact_ambiguous",
      kind: "task",
      target: "task:style-artifact-build",
      projectId: "proj-1",
      config: { release_id: "release-1", environment_name: "Preview" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_style_artifact_ambiguous/execute",
      body,
      { "x-token": "test-token" },
    );
    const { ctx, readCalls, sourceFileCalls } = createStyleArtifactCtx(publicKeyPem, {
      files: [{
        path: "pages/index.tsx",
        content:
          'export default function Page() { return <main className="px-4 text-red-500">Hi</main>; }',
      }],
      stylesheet: "@tailwind utilities; .from-css { color: red; }",
      stylesheetPath: "src/styles.css",
      contentContext: {
        sourceType: "release",
        projectSlug: "demo-project",
        releaseId: "release-1",
      },
    });
    const recorder = createStyleArtifactFetchRecorder();

    const result = await withMockFetch(
      recorder.fetch,
      async () => await new ProjectRunExecuteHandler().handle(request, ctx),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    const json = await result.response.json();
    assertEquals(json.success, false);
    assertEquals(json.error.includes("Exactly one style artifact selector is required"), true);
    assertEquals(sourceFileCalls.count, 0);
    assertEquals(readCalls, []);
    assertEquals(recorder.upserts.length, 0);
  });

  it("rejects multiple explicit style selectors with a poisoned Array filter", async () => {
    const body = {
      runId: "run_style_artifact_ambiguous_poisoned_filter",
      kind: "task",
      target: "task:style-artifact-build",
      projectId: "proj-1",
      config: { release_id: "release-1", environment_name: "Preview" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_style_artifact_ambiguous_poisoned_filter/execute",
      body,
      { "x-token": "test-token" },
    );
    const { ctx, readCalls, sourceFileCalls } = createStyleArtifactCtx(publicKeyPem, {
      files: [{
        path: "pages/index.tsx",
        content:
          'export default function Page() { return <main className="px-4 text-red-500">Hi</main>; }',
      }],
      stylesheet: "@tailwind utilities; .from-css { color: red; }",
      stylesheetPath: "src/styles.css",
      contentContext: {
        sourceType: "release",
        projectSlug: "demo-project",
        releaseId: "release-1",
      },
    });
    const recorder = createStyleArtifactFetchRecorder();

    const result = await withMockFetch(
      recorder.fetch,
      async () => {
        const filter = Array.prototype.filter;
        Array.prototype.filter = function (...args: Parameters<typeof filter>) {
          let hasRelease = false;
          let hasPreview = false;
          for (let index = 0; index < this.length; index++) {
            hasRelease ||= this[index] === "release-1";
            hasPreview ||= this[index] === "Preview";
          }
          if (hasRelease && hasPreview) return ["release-1"];
          return Reflect.apply(filter, this, args);
        };
        try {
          return await new ProjectRunExecuteHandler().handle(request, ctx);
        } finally {
          Array.prototype.filter = filter;
        }
      },
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    const json = await result.response.json();
    assertEquals(json.success, false);
    assertEquals(json.error.includes("Exactly one style artifact selector is required"), true);
    assertEquals(sourceFileCalls.count, 0);
    assertEquals(readCalls, []);
    assertEquals(recorder.upserts.length, 0);
  });

  it("rejects mismatched style profile hashes before scanning source files", async () => {
    const body = {
      runId: "run_style_artifact_hash_mismatch",
      kind: "task",
      target: "task:style-artifact-build",
      projectId: "proj-1",
      config: {
        environment_name: "Preview",
        style_profile_hash: "queued-profile-hash",
      },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_style_artifact_hash_mismatch/execute",
      body,
      { "x-token": "test-token" },
    );
    const { ctx, sourceFileCalls } = createStyleArtifactCtx(publicKeyPem, {
      files: [{
        path: "pages/index.tsx",
        content: 'export default function Page() { return <main className="px-4">Hi</main>; }',
      }],
      stylesheet: "@tailwind utilities;",
    });
    const recorder = createStyleArtifactFetchRecorder();

    const result = await withMockFetch(
      recorder.fetch,
      async () => await new ProjectRunExecuteHandler().handle(request, ctx),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    const json = await result.response.json();
    assertEquals(json.success, false);
    assertStringIncludes(json.error, "Style profile hash mismatch");
    assertEquals(sourceFileCalls.count, 0);
    assertEquals(recorder.upserts.length, 1);
    assertEquals(recorder.upserts[0]?.style_profile_hash, "queued-profile-hash");
    assertEquals(recorder.upserts[0]?.status, "failed");
    assertStringIncludes(
      String(recorder.upserts[0]?.failure_reason),
      "Style profile hash mismatch",
    );
  });

  it("preserves the style build failure when failed-status reporting is unavailable", async () => {
    const body = {
      runId: "run_style_artifact_failure_report_unavailable",
      kind: "task",
      target: "task:style-artifact-build",
      projectId: "proj-1",
      config: {
        environment_name: "Preview",
        style_profile_hash: "queued-profile-hash",
      },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_style_artifact_failure_report_unavailable/execute",
      body,
      { "x-token": "test-token" },
    );
    const { ctx } = createStyleArtifactCtx(publicKeyPem, {
      files: [],
      stylesheet: "@tailwind utilities;",
    });

    const result = await withMockFetch(
      (() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: "style result API unavailable" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          }),
        )) as typeof fetch,
      async () => await new ProjectRunExecuteHandler().handle(request, ctx),
    );

    assertExists(result.response);
    const json = await result.response.json();
    assertEquals(json.success, false);
    assertStringIncludes(json.error, "Style profile hash mismatch");
  });

  it("preserves cancellation while a style build failure is being reported", async () => {
    const controller = new AbortController();
    const reportingStarted = Promise.withResolvers<void>();
    const body = {
      runId: "run_style_artifact_cancel_failure_report",
      kind: "task",
      target: "task:style-artifact-build",
      projectId: "proj-1",
      config: {
        environment_name: "Preview",
        style_profile_hash: "queued-profile-hash",
      },
    };
    const signed = await signedRequest(
      "/api/control-plane/runs/run_style_artifact_cancel_failure_report/execute",
      body,
      { "x-token": "test-token" },
    );
    const request = new Request(signed.request, { signal: controller.signal });
    const { ctx } = createStyleArtifactCtx(signed.publicKeyPem, {
      files: [],
      stylesheet: "@tailwind utilities;",
    });

    const pending = withMockFetch(
      ((_input, init) => {
        const signal = observeFetchRequestInit(init).signal;
        reportingStarted.resolve();
        if (!signal) return Promise.reject(new Error("missing abort signal"));
        return new Promise<Response>((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true })
        );
      }) as typeof fetch,
      async () => await new ProjectRunExecuteHandler().handle(request, ctx),
    );

    await reportingStarted.promise;
    controller.abort(new Error("run cancelled during failed style reporting"));
    const result = await pending;

    assertExists(result.response);
    const json = await result.response.json();
    assertEquals(json.success, false);
    assertEquals(json.error, "run cancelled during failed style reporting");
  });

  it("does not publish a ready or failed style artifact after cancellation", async () => {
    const controller = new AbortController();
    const body = {
      runId: "run_style_artifact_cancelled",
      kind: "task",
      target: "task:style-artifact-build",
      projectId: "proj-1",
      config: { environment_name: "Preview" },
    };
    const signed = await signedRequest(
      "/api/control-plane/runs/run_style_artifact_cancelled/execute",
      body,
      { "x-token": "test-token" },
    );
    const request = new Request(signed.request, { signal: controller.signal });
    const { ctx } = createStyleArtifactCtx(signed.publicKeyPem, {
      files: [{
        path: "pages/index.tsx",
        content: 'export default function Page() { return <main className="px-4">Hi</main>; }',
      }],
      stylesheet: "@tailwind utilities;",
      onGetAllSourceFiles: () => controller.abort(new Error("run cancelled")),
    });
    const recorder = createStyleArtifactFetchRecorder();

    const result = await withMockFetch(
      recorder.fetch,
      async () => await new ProjectRunExecuteHandler().handle(request, ctx),
    );

    assertExists(result.response);
    assertEquals((await result.response.json()).success, false);
    assertEquals(recorder.upserts, []);
  });

  it("aborts an in-flight style artifact publication", async () => {
    const controller = new AbortController();
    const publicationStarted = Promise.withResolvers<void>();
    let publicationSignal: AbortSignal | undefined;
    const body = {
      runId: "run_style_artifact_cancel_publication",
      kind: "task",
      target: "task:style-artifact-build",
      projectId: "proj-1",
      config: { environment_name: "Preview" },
    };
    const signed = await signedRequest(
      "/api/control-plane/runs/run_style_artifact_cancel_publication/execute",
      body,
      { "x-token": "test-token" },
    );
    const request = new Request(signed.request, { signal: controller.signal });
    const { ctx } = createStyleArtifactCtx(signed.publicKeyPem, {
      files: [{
        path: "pages/index.tsx",
        content: 'export default function Page() { return <main className="px-4">Hi</main>; }',
      }],
      stylesheet: "@tailwind utilities;",
    });

    const pending = withMockFetch(
      ((_input, init) => {
        const signal = observeFetchRequestInit(init).signal ?? undefined;
        publicationSignal = signal;
        publicationStarted.resolve();
        if (!signal) return Promise.reject(new Error("missing abort signal"));
        return new Promise<Response>((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          })
        );
      }) as typeof fetch,
      async () => await new ProjectRunExecuteHandler().handle(request, ctx),
    );

    await publicationStarted.promise;
    controller.abort(new Error("run cancelled"));
    const result = await pending;

    assertExists(result.response);
    assertEquals((await result.response.json()).success, false);
    assertEquals(publicationSignal?.aborted, true);
  });

  it("runs a discovered workflow with the canonical run id and input", async () => {
    let started:
      | {
        workflowId: string;
        input: unknown;
        options?: { runId?: string; [CONTROL_PLANE_OWNED_START]?: true };
      }
      | undefined;
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => ({
        register: () => {},
        start: async (
          workflowId: string,
          input: unknown,
          options?: { runId?: string; [CONTROL_PLANE_OWNED_START]?: true },
        ) => {
          started = { workflowId, input, options };
          return { runId: options?.runId ?? "workflow-run" };
        },
        getRun: async () => ({
          status: "completed",
          output: { deployed: true },
        }),
        cancel: async () => {},
        destroy: async () => {},
      }),
    }));
    const body = {
      runId: "run_workflow_1",
      kind: "workflow",
      target: "workflow:publish",
      projectId: "proj-1",
      input: { release: "v1" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_workflow_1/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(await result.response.json(), {
      success: true,
      result: { deployed: true },
      duration_ms: 0,
      logs: null,
    });
    assertEquals(started, {
      workflowId: "publish",
      input: { release: "v1" },
      options: { runId: "run_workflow_1", [CONTROL_PLANE_OWNED_START]: true },
    });
  });

  it("runs task:eval through the task runner and returns its summary and report artifact", async () => {
    const report: EvalReport = {
      kind: "eval-report",
      runId: "run_task_eval_1",
      definitionId: "eval:deep-research",
      targetKind: "agent",
      target: "agent:researcher",
      startedAt: "2026-09-30T10:00:00.000Z",
      endedAt: "2026-09-30T10:00:01.000Z",
      summary: { records: 2, passed: 2, failed: 0, passRate: 1, metrics: [] },
      records: [],
    };
    const reportPath = "evals/reports/deep-research/run_task_eval_1.json";
    let receivedEvalId: string | undefined;
    let receivedRepetitions: number | undefined;
    let receivedTaskId: string | undefined;
    let receivedAgentId: string | null | undefined;
    let receivedAuthToken: string | undefined;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async (options) => {
        receivedTaskId = options.task.id;
        return await runTaskDefinition(options);
      },
      findEvalById: async (evalId, options) => {
        receivedEvalId = evalId;
        return await createDeps().findEvalById(evalId, options);
      },
      runEval: async (definition, options) => {
        assertEquals(options.recordTimeoutMs, undefined);
        receivedRepetitions = definition.repetitions;
        options.onProgress?.({
          type: "record-finished",
          evalId: "eval:private-customer\nforged-eval-row",
          recordId: "session-123\nforged-record-row",
          exampleId: "customer-456\nforged-example-row",
          repetition: 1,
          index: 0,
          total: 2,
          completed: true,
          durationMs: 10,
        });
        options.onProgress?.({
          type: "record-finished",
          evalId: definition.id,
          recordId: "q1:2",
          exampleId: "q1",
          repetition: 2,
          index: 1,
          total: 2,
          completed: true,
          durationMs: 11,
        });
        return report;
      },
      createEvalAgentAdapter: (config) => {
        receivedAgentId = config.agentId;
        receivedAuthToken = config.authToken;
        return async () => ({ text: "Paris" });
      },
      uploadEvalReport: async () => reportPath,
    }));
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_task_eval_1/execute",
      {
        runId: "run_task_eval_1",
        kind: "task",
        target: "task:eval",
        projectId: "proj-1",
        config: { eval_id: "eval:deep-research", repetitions: 2 },
      },
      { "x-token": "runtime-token" },
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    const payload = await result.response.json();
    assertEquals(payload.success, true);
    assertEquals(payload.result, report.summary);
    assertEquals(payload.artifacts, [await expectedReportArtifact(report, reportPath)]);
    assertEquals(String(payload.logs).split("\n"), [
      '{"level":"info","message":"Eval case completed","case_index":1,"total_cases":2,"repetition":1}',
      '{"level":"info","message":"Eval case completed","case_index":2,"total_cases":2,"repetition":2}',
    ]);
    assertEquals(String(payload.logs).includes("private-customer"), false);
    assertEquals(String(payload.logs).includes("session-123"), false);
    assertEquals(String(payload.logs).includes("customer-456"), false);
    assertEquals(String(payload.logs).split("\n").length, 2);
    assertEquals(receivedTaskId, "eval");
    assertEquals(receivedEvalId, "eval:deep-research");
    assertEquals(receivedRepetitions, 2);
    assertEquals(receivedAgentId, "researcher");
    assertEquals(receivedAuthToken, "runtime-token");
  });

  for (
    const uploadFailure of [
      {
        name: "returns no artifact path",
        upload: () => Promise.resolve(null),
        error: "Eval report upload failed: report was not stored",
      },
      {
        name: "rejects",
        upload: () => Promise.reject(new Error("project file service unavailable")),
        error: "Eval report upload failed: project file service unavailable",
      },
    ]
  ) {
    it(`fails task:eval when report upload ${uploadFailure.name}`, async () => {
      const report: EvalReport = {
        kind: "eval-report",
        runId: "run_task_eval_upload_failed",
        definitionId: "eval:deep-research",
        targetKind: "agent",
        target: "agent:researcher",
        startedAt: "2026-09-30T10:00:00.000Z",
        endedAt: "2026-09-30T10:00:01.000Z",
        summary: { records: 1, passed: 1, failed: 0, passRate: 1, metrics: [] },
        records: [],
      };
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: runTaskDefinition,
        runEval: async () => report,
        uploadEvalReport: uploadFailure.upload,
      }));
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_task_eval_upload_failed/execute",
        {
          runId: "run_task_eval_upload_failed",
          kind: "task",
          target: "task:eval",
          projectId: "proj-1",
          config: { eval_id: "eval:deep-research" },
        },
        { "x-token": "runtime-token" },
      );

      const result = await handler.handle(request, createCtx(publicKeyPem));

      assertExists(result.response);
      const payload = await result.response.json();
      assertEquals(payload.success, false);
      assertEquals(payload.error, uploadFailure.error);
      assertEquals(payload.result, report.summary);
      assertEquals(payload.artifacts, undefined);
    });
  }

  const cyclicEvalInput: Record<string, unknown> = {};
  cyclicEvalInput.self = cyclicEvalInput;
  for (
    const invalidInput of [{ name: "bigint", input: 1n }, { name: "cycle", input: cyclicEvalInput }]
  ) {
    it(`preserves the completed eval summary when ${invalidInput.name} prevents report serialization`, async () => {
      let uploads = 0;
      const report: EvalReport = {
        kind: "eval-report",
        runId: "run_eval_unserializable",
        definitionId: "eval:deep-research",
        targetKind: "agent",
        target: "agent:researcher",
        startedAt: "2026-09-30T10:00:00.000Z",
        endedAt: "2026-09-30T10:00:01.000Z",
        summary: { records: 1, passed: 1, failed: 0, passRate: 1, metrics: [] },
        records: [{
          id: "q1:1",
          evalId: "eval:deep-research",
          exampleId: "q1",
          repetition: 1,
          input: invalidInput.input,
          output: "Paris",
          metadata: {},
          trace: { events: [], toolCalls: [] },
          usage: {},
          durationMs: 10,
          completed: true,
        }],
      };
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: runTaskDefinition,
        runEval: async () => report,
        uploadEvalReport: async () => {
          uploads++;
          return "evals/report.json";
        },
      }));
      const signed = await signedRequest(
        "/api/control-plane/runs/run_eval_unserializable/execute",
        {
          runId: "run_eval_unserializable",
          kind: "task",
          target: "task:eval",
          projectId: "proj-1",
          config: { eval_id: "eval:deep-research" },
        },
        { "x-token": "runtime-token" },
      );
      const result = await handler.handle(signed.request, createCtx(signed.publicKeyPem));
      assertExists(result.response);
      const payload = await result.response.json();
      assertEquals(payload.success, false);
      assertEquals(payload.result, report.summary);
      assertStringIncludes(payload.error, "Eval report upload failed:");
      assertStringIncludes(payload.logs, "Eval report upload failed:");
      assertEquals(payload.artifacts, undefined);
      assertEquals(uploads, 0);
    });
  }

  for (const cancelled of [true, false]) {
    it(`eval report upload ${cancelled ? "aborts while pending" : "succeeds exactly once"}`, async () => {
      const uploadStarted = Promise.withResolvers<void>();
      const finishUpload = Promise.withResolvers<void>();
      let uploads = 0;
      let written = false;
      let uploadSignal: AbortSignal | undefined;
      const report: EvalReport = {
        kind: "eval-report",
        runId: "run_eval_report_upload",
        definitionId: "eval:deep-research",
        targetKind: "agent",
        target: "agent:researcher",
        startedAt: "2026-09-30T10:00:00.000Z",
        endedAt: "2026-09-30T10:00:01.000Z",
        summary: { records: 1, passed: 1, failed: 0, passRate: 1, metrics: [] },
        records: [],
      };
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: runTaskDefinition,
        runEval: async () => report,
        uploadEvalReport: async (input) => {
          uploads++;
          uploadSignal = input.signal;
          uploadStarted.resolve();
          await finishUpload.promise;
          uploadSignal?.throwIfAborted();
          written = true;
          return input.reportPath;
        },
      }));
      const signed = await signedRequest(
        "/api/control-plane/runs/run_eval_report_upload/execute",
        {
          runId: "run_eval_report_upload",
          kind: "task",
          target: "task:eval",
          projectId: "proj-1",
          config: { eval_id: "eval:deep-research" },
        },
        { "x-token": "runtime-token" },
      );
      const controller = new AbortController();
      const request = new Request(signed.request, { signal: controller.signal });
      const pending = handler.handle(request, createCtx(signed.publicKeyPem));
      await uploadStarted.promise;
      if (cancelled) controller.abort(new Error("Run cancelled"));
      finishUpload.resolve();
      const result = await pending;
      assertExists(result.response);
      const payload = await result.response.json();
      assertExists(uploadSignal);
      assertEquals(uploadSignal.aborted, cancelled);
      assertEquals(uploads, 1);
      assertEquals(written, !cancelled);
      assertEquals(payload.success, !cancelled);
      if (cancelled) {
        assertStringIncludes(payload.error, "cancelled");
        assertEquals(payload.artifacts, undefined);
      } else {
        assertEquals(
          payload.artifacts[0].path,
          "evals/reports/deep-research/run_eval_report_upload.json",
        );
      }
    });
  }

  for (const cancelled of [true, false]) {
    it(`eval report upload HTTP transport ${cancelled ? "receives cancellation" : "stores one report"}`, async () => {
      const uploadStarted = Promise.withResolvers<void>();
      const finishUpload = Promise.withResolvers<void>();
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: runTaskDefinition,
        uploadEvalReport: async (input) => {
          uploadedContent = `${
            JSON.stringify({ ...input.report, reportPath: input.reportPath }, null, 2)
          }\n`;
          return await uploadEvalReportToProjectFiles(input);
        },
      }));
      const eventToken = createProjectRunEventToken({
        runId: "run_eval_report_http",
        projectId: "proj-1",
        canonicalRunId: "88888888-8888-4888-8888-888888888888",
      });
      const signed = await signedRequest(
        "/api/control-plane/runs/run_eval_report_http/execute",
        {
          runId: "run_eval_report_http",
          kind: "task",
          target: "task:eval",
          projectId: "proj-1",
          config: { eval_id: "eval:deep-research" },
        },
        { "x-token": "runtime-token", "x-veryfront-run-event-token": eventToken },
      );
      const controller = new AbortController();
      const request = new Request(signed.request, { signal: controller.signal });
      let written = false;
      let uploads = 0;
      let uploadedContent = "";
      let signal: AbortSignal | null | undefined;
      const result = await withMockFetch(async (url, init) => {
        const options = observeFetchRequestInit(init);
        assertStringIncludes(String(url), "/files/evals%2Freports%2Fdeep-research%2F");
        assertEquals(options.method, "PUT");
        assertEquals(new Headers(options.headers).get("x-veryfront-run-event-token"), eventToken);
        signal = options.signal;
        uploads++;
        uploadStarted.resolve();
        await finishUpload.promise;
        signal?.throwIfAborted();
        written = true;
        return Response.json({ path: "evals/reports/deep-research/run_eval_report_http.json" });
      }, async () => {
        const pending = handler.handle(request, createCtx(signed.publicKeyPem));
        await uploadStarted.promise;
        if (cancelled) controller.abort(new Error("Run cancelled"));
        finishUpload.resolve();
        return await pending;
      });
      assertExists(signal);
      assertEquals(signal.aborted, cancelled);
      assertEquals(uploads, 1);
      assertEquals(written, !cancelled);
      assertExists(result.response);
      const payload = await result.response.json();
      assertEquals(payload.success, !cancelled);
      if (cancelled) {
        assertStringIncludes(payload.error, "cancelled");
        assertEquals(payload.artifacts, undefined);
      } else {
        assertEquals(payload.artifacts[0].sha256, await computeHash(uploadedContent));
        assertEquals(
          payload.artifacts[0].size_bytes,
          new TextEncoder().encode(uploadedContent).byteLength,
        );
        assertEquals(
          payload.artifacts[0].path,
          "evals/reports/deep-research/run_eval_report_http.json",
        );
      }
    });
  }

  it("reports a clear error when task:eval names an unknown eval", async () => {
    // No `resolveEvalById` override: the handler's own default resolves the miss.
    const handler = new ProjectRunExecuteHandler(createDeps({ runTask: runTaskDefinition }));
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_task_eval_missing/execute",
      {
        runId: "run_task_eval_missing",
        kind: "task",
        target: "task:eval",
        projectId: "proj-1",
        config: { eval_id: "eval:missing" },
      },
    );
    const ctx = createCtx(publicKeyPem);
    ctx.adapter = { ...ctx.adapter, fs: { exists: async () => false } } as never;

    const result = await handler.handle(request, ctx);

    assertExists(result.response);
    assertEquals(await result.response.json(), {
      success: false,
      error:
        "Eval not found: eval:missing. Veryfront looks for it in evals/missing.eval.ts (or a .tsx, .js or .jsx file at that path), exported with evalAgent, evalTool or evalDataset. Ensure the file is in the source this run uses, or use the ID that the evals list shows.",
      logs: null,
      duration_ms: 0,
    });
  });

  describe("task:eval when the eval lookup misses", () => {
    async function executeEval(deps: Partial<ProjectRunExecuteHandlerDeps>, evalId: string) {
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: runTaskDefinition,
        findEvalById: async () => null,
        ...deps,
      }));
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_task_eval_lookup/execute",
        {
          runId: "run_task_eval_lookup",
          kind: "task",
          target: "task:eval",
          projectId: "proj-1",
          config: { eval_id: evalId },
        },
        { "x-token": "project-runtime-token" },
      );
      const result = await handler.handle(request, createCtx(publicKeyPem));
      assertExists(result.response);
      return await result.response.json();
    }

    it("reports the load error that resolveEvalById names", async () => {
      const message =
        "Eval eval:by-hand failed to load from evals/by-hand.eval.ts: answer.contains text must be a non-empty string. Fix the file, then run the eval again.";
      const lookups: string[] = [];

      const body = await executeEval({
        resolveEvalById: async (evalId) => {
          lookups.push(evalId);
          throw EVAL_LOAD_FAILED.create({ detail: message });
        },
      }, "eval:by-hand");

      assertEquals(lookups, ["eval:by-hand"], "the miss is resolved once, for the requested id");
      assertEquals(body, { success: false, error: message, logs: null, duration_ms: 0 });
    });

    it("runs the eval when the second lookup finds it", async () => {
      const body = await executeEval({
        resolveEvalById: async (evalId) => ({
          id: evalId,
          name: "By hand",
          filePath: "evals/by-hand.eval.ts",
          exportName: "default",
          definition: evalAgent({
            id: evalId,
            target: "agent:researcher",
            dataset: datasets.inline([{ id: "q1", input: "France capital?" }]),
            metrics: [metrics.answer.contains({ text: "Paris" })],
          }),
        }),
      }, "eval:by-hand");

      assertEquals(body.success, true, JSON.stringify(body));
    });

    it("does not report an unrelated lookup failure as a missing eval", async () => {
      const body = await executeEval({
        resolveEvalById: async () => {
          throw new Error("<UNEXPECTED_FAILURE>");
        },
      }, "eval:by-hand");

      assertEquals(body.success, false);
      assertEquals(String(body.error).includes("Eval not found"), false);
      assertEquals(String(body.error).includes("failed to load"), false);
    });
  });

  it("rejects the retired eval run kind and points callers to task:eval", async () => {
    const handler = new ProjectRunExecuteHandler();
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_legacy/execute",
      {
        runId: "run_eval_legacy",
        kind: "eval",
        target: "eval:deep-research",
        projectId: "proj-1",
      },
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 400);
    assertStringIncludes(await result.response.text(), "task:eval");
  });

  for (const runtimeTargetKind of ["preview_branch", "main_branch"] as const) {
    it(`uploads the eval report to the signed ${runtimeTargetKind} target`, async () => {
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: runTaskDefinition,
        uploadEvalReport: uploadEvalReportToProjectFiles,
      }));
      const runId = "run_eval_branch";
      const eventToken = createProjectRunEventToken({
        runId,
        projectId: "proj-1",
        canonicalRunId: "88888888-8888-4888-8888-888888888888",
      });
      const { request, publicKeyPem } = await signedRequest(
        `/api/control-plane/runs/${runId}/execute`,
        {
          runId,
          kind: "task",
          target: "task:eval",
          projectId: "proj-1",
          runtimeTargetKind,
          runtimeTargetBranchId: runtimeTargetKind === "preview_branch" ? "preview-1" : null,
          config: { eval_id: "eval:deep-research", branch_id: "config-hint" },
          input: { branch_id: "input-hint" },
        },
        { "x-token": "runtime-token", "x-veryfront-run-event-token": eventToken },
      );
      const branches: string[][] = [];
      const result = await withMockFetch((url, init) => {
        const options = observeFetchRequestInit(init);
        assertEquals(options.method, "PUT");
        assertEquals(new Headers(options.headers).get("x-veryfront-run-event-token"), eventToken);
        branches.push(new URL(String(url)).searchParams.getAll("branch_id"));
        return Promise.resolve(Response.json({ path: "evals/reports/deep-research/report.json" }));
      }, () => handler.handle(request, createCtx(publicKeyPem)));
      assertEquals(branches, [runtimeTargetKind === "preview_branch" ? ["preview-1"] : []]);
      assertExists(result.response);
      assertEquals((await result.response.json()).success, true);
    });
  }

  describe("task:eval tool targets", () => {
    const creator = "a1562cd3-ce13-480c-aece-19c260177444";
    async function runToolEval(
      target: string,
      mapped = false,
      oversized: false | "output" | "error" = false,
      requiresKey = false,
      firstCall?: (signal: AbortSignal) => Promise<string>,
      runCreatedByUserId?: string,
      evalTarget?: { kind: "tool" | "agent"; id: string; delegatedIntegrationTools?: string[] },
      delegatedIntegrationTools?: string[],
    ) {
      const discovery = createEmptyDiscoveryResult();
      const calls: {
        text: string;
        userId?: string;
        runId?: string;
        projectId?: string;
        hasToken: boolean;
        hasSignal: boolean;
      }[] = [];
      const runId = "run_eval_shout";
      discovery.tools.set(
        "shout",
        tool({
          id: "shout",
          delegatedIntegrationTools,
          ...(requiresKey
            ? { env: [{ name: "WEATHER_API_KEY", required: true, secret: true }] }
            : {}),
          description: "Uppercase text",
          inputSchema: defineSchema((v) => v.object({ text: v.string() }))(),
          execute: ({ text }, context) => {
            calls.push({
              text,
              runId: context?.runId,
              projectId: context?.projectId,
              ...(context?.userId === undefined ? {} : { userId: context.userId }),
              hasToken: "authToken" in (context ?? {}),
              hasSignal: context?.abortSignal instanceof AbortSignal,
            });
            if (firstCall && text === "one") {
              assertExists(context?.abortSignal);
              return firstCall(context.signal!);
            }
            if (oversized === "error" && text === "one") {
              throw new Error("\n".repeat(524_288));
            }
            return Promise.resolve(
              oversized && text === "one" ? "x".repeat(1_048_576) : text.toUpperCase(),
            );
          },
        }),
      );
      let recordTimeoutMs: number | undefined;
      const reports: EvalReport[] = [];
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: runTaskDefinition,
        ensureProjectDiscovery: async () => discovery,
        findEvalById: async (id) => ({
          id,
          name: "Shout",
          filePath: "evals/shout-tool.eval.ts",
          exportName: "default",
          definition: evalTool({
            id,
            target,
            dataset: datasets.inline(["one", "two", "three"].map((text) => ({
              id: text,
              input: mapped ? text : { text },
              reference: text === "three" ? "wrong" : text.toUpperCase(),
            }))),
            ...(mapped ? { input: (example) => ({ text: example.input }) } : {}),
            metrics: [metrics.answer.jsonMatch().gate()],
          }),
        }),
        createEvalAgentAdapter: () => {
          throw new Error("Unexpected agent adapter");
        },
        runEval: (definition, options) => {
          recordTimeoutMs = options.recordTimeoutMs;
          return runHostedEval(definition, {
            ...options,
            ...(firstCall ? { recordTimeoutMs: 50 } : {}),
          });
        },
        uploadEvalReport: async ({ report, reportPath }) => {
          reports.push(report);
          return reportPath;
        },
      }));
      const { request, publicKeyPem } = await signedRequest(
        `/api/control-plane/runs/${runId}/execute`,
        {
          runId,
          kind: "task",
          target: "task:eval",
          projectId: "proj-1",
          runCreatedByUserId,
          evalTarget,
          config: {
            eval_id: "eval:shout-tool",
            evalTarget: { kind: "tool", id: "shout" },
            runCreatedByUserId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          },
        },
        { "x-token": "runtime-token" },
      );
      const result = await handler.handle(request, createCtx(publicKeyPem));
      assertExists(result.response);
      assertEquals(result.response.status, 200);
      return { payload: await result.response.json(), calls, reports, recordTimeoutMs };
    }

    for (
      const admitted of [{ kind: "tool", id: "other" }, { kind: "agent", id: "shout" }] as const
    ) {
      it(`refuses a switch from ${admitted.kind}:${admitted.id} to tool:shout before execution`, async () => {
        const { payload, calls, reports } = await runToolEval(
          "shout",
          false,
          false,
          false,
          undefined,
          creator,
          admitted,
        );
        assertEquals(calls, []);
        assertEquals(reports, []);
        assertEquals(payload.success, false);
        assertStringIncludes(payload.error, "Eval target changed");
      });
    }

    it("refuses integration operations without an isolated binding or signed creator before grading", async () => {
      const read = ["github__list_issues"];
      for (
        const [admitted, declared, user] of [
          [read, read, undefined],
          [read, read, creator],
          [undefined, read, creator],
          [read, undefined, creator],
          [read, ["github__create_issue"], creator],
        ] as const
      ) {
        const { payload, calls, reports } = await runToolEval(
          "shout",
          false,
          false,
          false,
          undefined,
          user,
          {
            kind: "tool",
            id: "shout",
            delegatedIntegrationTools: admitted,
          },
          declared ? [...declared] : undefined,
        );
        assertEquals(calls, []);
        assertEquals(reports, []);
        assertEquals(payload.success, false);
        assertStringIncludes(payload.error, user ? "integration" : "creator");
      }
    });

    it("matches the signed tool ID to a prefixed target", async () => {
      const { calls } = await runToolEval("tool:shout", false, false, false, undefined, creator, {
        kind: "tool",
        id: "shout",
      });
      assertEquals(calls.map((call) => call.text), ["one", "two", "three"]);
    });

    it("passes the signed run creator to every tool example", async () => {
      const { calls } = await runToolEval("shout", false, false, false, undefined, creator);
      assertEquals(calls.map((call) => call.userId), [creator, creator, creator]);
    });

    it("bounds each hosted tool example independently of the task deadline", async () => {
      const { recordTimeoutMs } = await runToolEval("shout");
      assertEquals(recordTimeoutMs, 25_000);
    });

    it("runs every later case after the cancelled tool finishes async cleanup", async () => {
      let cleanedUp = false;
      const { payload, calls, reports } = await runToolEval(
        "shout",
        true,
        false,
        false,
        async (signal) => {
          try {
            return await new Promise<string>((_, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          } finally {
            await Promise.resolve();
            cleanedUp = true;
          }
        },
      );
      assertEquals(cleanedUp, true);
      assertEquals(calls.length, 3);
      assertEquals(payload.result.passed, 1);
      assertEquals(payload.result.failed, 2);
      const records = reports[0]!.records;
      assertStringIncludes(records[0]!.error ?? "", "did not finish within");
      assertEquals(records.map((record) => record.output), [undefined, "TWO", "THREE"]);
      assertEquals(records.slice(1).map((record) => record.trace.toolCalls.length), [1, 1]);
    });

    it("reports later cases as failed while a timed-out tool still runs", async () => {
      const first = Promise.withResolvers<string>();
      try {
        const { payload, calls, reports } = await runToolEval(
          "shout",
          true,
          false,
          false,
          () => first.promise,
        );
        assertEquals(calls.length, 1);
        assertEquals(payload.success, false);
        assertEquals(payload.result.failed, 3);
        const records = reports[0]!.records;
        assertEquals(records.map((record) => record.exampleId), ["one", "two", "three"]);
        assertStringIncludes(records[0]!.error ?? "", "did not finish within");
        assertEquals(records[0]!.executionInput, { text: "one" });
        for (const record of records.slice(1)) {
          assertEquals(record.completed, false);
          assertStringIncludes(record.error ?? "", "still running");
          assertEquals(record.executionInput, undefined);
          assertEquals(record.trace.toolCalls, []);
          assertEquals(record.metrics, []);
          assertEquals(record.checks, []);
        }
      } finally {
        first.resolve("ONE");
      }
    });

    for (const target of ["tool:shout", "shout"]) {
      it(`executes ${target} once per example without an agent`, async () => {
        const { payload, calls, reports } = await runToolEval(target, target === "tool:shout");
        assertEquals(payload.result.passed, 2);
        assertEquals(payload.result.failed, 1);
        assertEquals(payload.success, false);
        assertEquals(payload.error, "1 eval record failed");
        assertEquals(
          calls,
          ["one", "two", "three"].map((text) => ({
            text,
            runId: "run_eval_shout",
            projectId: "proj-1",
            hasToken: false,
            hasSignal: true,
          })),
        );
        assertEquals(reports.length, 1);
        const [report] = reports;
        assertExists(report);
        assertEquals(report.targetKind, "tool");
        assertEquals(report.records.map((r) => r.output), ["ONE", "TWO", "THREE"]);
        for (const record of report.records) {
          assertEquals(record.trace.toolCalls.length, 1);
          const [call] = record.trace.toolCalls;
          assertExists(call);
          assertExists(call.id);
          assertEquals(call.name, "shout");
          assertEquals(call.input, { text: record.exampleId });
          assertEquals(call.output, record.output);
          assertEquals(call.status, "ok");
          assertEquals(typeof call.metadata?.durationMs, "number");
        }
      });
    }

    it("refuses a missing required project variable before running any example", async () => {
      const { payload, calls } = await runWithProjectEnv(
        {},
        () => runToolEval("shout", false, false, true),
      );
      assertEquals(calls, []);
      assertEquals(payload.success, false);
      assertStringIncludes(payload.error, "WEATHER_API_KEY isn't set in");
    });

    it("fails oversized tool results before grading and report upload", async () => {
      const { payload, reports } = await runToolEval("shout", false, "output");
      assertEquals(payload.result.failed, 2);
      const record = reports[0]?.records[0];
      assertExists(record);
      assertStringIncludes(record.error ?? "", "over the limit");
      assertEquals(record.output, undefined);
      assertEquals(record.trace.toolCalls[0]?.status, "error");
    });

    it("bounds thrown tool errors in the uploaded report and trace", async () => {
      const { payload, reports } = await runToolEval("shout", false, "error");
      assertEquals(payload.result.failed, 2);
      const record = reports[0]?.records[0];
      assertExists(record);
      assertEquals(record.error?.includes("1048578 bytes, over the limit"), true);
      assertExists(record.trace.toolCalls[0]?.id);
      assertEquals(typeof record.trace.toolCalls[0]?.metadata?.durationMs, "number");
      assertEquals(record.trace.toolCalls[0]?.error, record.error);
      assertEquals(record.outcome, undefined);
      assertEquals(reports[0]?.records[1]?.output, "TWO");
    });

    it("fails before grading a tool absent from project discovery", async () => {
      const { payload, calls, reports } = await runToolEval("tool:missing");
      assertEquals(payload.success, false);
      assertStringIncludes(payload.error, 'Tool "missing" not found');
      assertEquals(calls, []);
      assertEquals(reports, []);
    });
  });

  it("reports task:eval as cancelled and does not begin another case", async () => {
    const startedCases: string[] = [];
    const firstCaseFinished = Promise.withResolvers<void>();
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      runEval: async (definition, options) => {
        const signal = options.signal;
        startedCases.push("q1");
        options.onProgress?.({
          type: "record-finished",
          evalId: definition.id,
          recordId: "q1:1",
          exampleId: "q1",
          repetition: 1,
          index: 0,
          total: 2,
          completed: true,
          durationMs: 1,
        });
        firstCaseFinished.resolve();
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        startedCases.push("q2");
        throw new Error("unreachable");
      },
    }));
    const signed = await signedRequest(
      "/api/control-plane/runs/run_task_eval_cancel/execute",
      {
        runId: "run_task_eval_cancel",
        kind: "task",
        target: "task:eval",
        projectId: "proj-1",
        config: { eval_id: "eval:deep-research" },
      },
      { "x-token": "runtime-token" },
    );
    const controller = new AbortController();
    const request = new Request(signed.request, { signal: controller.signal });

    const pending = handler.handle(request, createCtx(signed.publicKeyPem));
    await firstCaseFinished.promise;
    controller.abort(new Error("Run cancelled"));
    const result = await pending;

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, false);
    assertStringIncludes(payload.error, "cancelled");
    assertEquals(
      payload.logs,
      '{"level":"info","message":"Eval case completed","case_index":1,"total_cases":2,"repetition":1}',
    );
    assertEquals(startedCases, ["q1"]);
  });

  it("bounds task:eval progress logs and emits one eval truncation marker", async () => {
    const report: EvalReport = {
      kind: "eval-report",
      runId: "run_task_eval_many_cases",
      definitionId: "eval:deep-research",
      targetKind: "agent",
      target: "agent:researcher",
      startedAt: "2026-09-30T10:00:00.000Z",
      endedAt: "2026-09-30T10:00:01.000Z",
      summary: { records: 2_000, passed: 2_000, failed: 0, passRate: 1, metrics: [] },
      records: [],
    };
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      runEval: async (definition, options) => {
        for (let index = 0; index < 2_000; index += 1) {
          options.onProgress?.({
            type: "record-finished",
            evalId: definition.id,
            recordId: `private-record-${index}`,
            exampleId: `private-example-${index}`,
            repetition: 1,
            index,
            total: 2_000,
            completed: true,
            durationMs: 1,
          });
        }
        return report;
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_task_eval_many_cases/execute",
      {
        runId: "run_task_eval_many_cases",
        kind: "task",
        target: "task:eval",
        projectId: "proj-1",
        config: { eval_id: "eval:deep-research" },
      },
      { "x-token": "runtime-token" },
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    const payload = await result.response.json();
    const lines = String(payload.logs).split("\n");
    assertEquals(lines.length, 1_001);
    assertEquals(
      lines.filter((line) => line.includes("Eval progress logs were truncated")).length,
      1,
    );
    assertEquals(String(payload.logs).includes("private-example"), false);
    assertEquals(String(payload.logs).includes("private-record"), false);
  });

  it("fails task:eval with RUN_TIMEOUT when its task deadline expires", async () => {
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      runEval: async (_definition, options) => {
        const signal = options.signal;
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        throw new Error("unreachable");
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_task_eval_timeout/execute",
      {
        runId: "run_task_eval_timeout",
        kind: "task",
        target: "task:eval",
        projectId: "proj-1",
        config: { eval_id: "eval:deep-research" },
        deadlineAt: new Date(Date.now() + 25).toISOString(),
      },
      { "x-token": "runtime-token" },
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, false);
    assertEquals(payload.error_code, "RUN_TIMEOUT");
  });

  it("runs a discovered eval with the canonical run id and local routed AG-UI adapter endpoint", async () => {
    const report: EvalReport = {
      kind: "eval-report",
      runId: "run_eval_1",
      definitionId: "eval:deep-research",
      targetKind: "agent",
      target: "agent:researcher",
      startedAt: "2026-06-20T10:00:00.000Z",
      endedAt: "2026-06-20T10:00:01.000Z",
      summary: { records: 1, passed: 1, failed: 0, passRate: 1, metrics: [] },
      records: [],
    };
    let receivedRunId: string | undefined;
    let receivedBaseDir: string | undefined;
    let receivedEndpoint: string | undefined;
    let receivedAuthToken: string | undefined;
    let receivedAgentId: string | null | undefined;
    let receivedProjectSlug: string | null | undefined;
    let receivedForwardedHost: unknown;
    let receivedForwardedProto: unknown;
    let receivedEnvironment: unknown;
    let receivedEnvironmentId: unknown;
    let receivedProjectIdHeader: unknown;
    let receivedBranchName: unknown;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      runEval: async (_definition, options) => {
        receivedRunId = options.runId;
        receivedBaseDir = options.baseDir;
        return report;
      },
      createEvalAgentAdapter: (config) => {
        receivedEndpoint = config.endpoint;
        receivedAuthToken = config.authToken;
        receivedAgentId = config.agentId;
        receivedProjectSlug = (config as { projectSlug?: string | null }).projectSlug;
        receivedForwardedHost = config.forwardedHost;
        receivedForwardedProto = config.forwardedProto;
        receivedEnvironment = config.environment;
        receivedEnvironmentId = config.environmentId;
        receivedProjectIdHeader = config.projectId;
        receivedBranchName = config.branchName;
        return async () => ({ text: "Paris" });
      },
    }));
    const body = {
      runId: "run_eval_1",
      canonicalRunId: "88888888-8888-4888-8888-888888888888",
      kind: "task",
      target: "task:eval",
      projectId: "proj-1",
      runtimeAgUiEndpoint: "https://demo-project.preview.veryfront.org/api/ag-ui",
      input: { dataset: "smoke" },
      config: { eval_id: "eval:deep-research", repetitions: 2 },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_1/execute",
      body,
      {
        "x-token": "runtime-token",
        "x-forwarded-host": "demo-project.preview.veryfront.org",
        "x-forwarded-proto": "https",
        "x-environment": "preview",
        "x-environment-id": "env-1",
        "x-branch-name": "main",
      },
    );

    const result = await withEnvValue(
      "PORT",
      "4311",
      () => handler.handle(request, createCtx(publicKeyPem)),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(await result.response.json(), {
      success: true,
      result: report.summary,
      artifacts: [
        await expectedReportArtifact(
          report,
          "evals/reports/deep-research/run_eval_1.json",
          "evals/reports/default.json",
        ),
      ],
      duration_ms: 0,
      logs: null,
    });
    assertEquals(receivedRunId, "run_eval_1");
    assertEquals(receivedBaseDir, "/project");
    assertEquals(receivedEndpoint, "http://127.0.0.1:4311/api/ag-ui");
    assertEquals(receivedAuthToken, "runtime-token");
    assertEquals(receivedAgentId, "researcher");
    assertEquals(receivedProjectSlug, "demo-project");
    assertEquals(receivedForwardedHost, "demo-project.preview.veryfront.org");
    assertEquals(receivedForwardedProto, "https");
    assertEquals(receivedEnvironment, "preview");
    assertEquals(receivedEnvironmentId, "env-1");
    assertEquals(receivedProjectIdHeader, "proj-1");
    assertEquals(receivedBranchName, "main");
  });

  describe("eval dataset project file reader wiring", () => {
    const datasetReport: EvalReport = {
      kind: "eval-report",
      runId: "run_eval_dataset_reader",
      definitionId: "eval:deep-research",
      targetKind: "agent",
      target: "agent:researcher",
      startedAt: "2026-06-20T10:00:00.000Z",
      endedAt: "2026-06-20T10:00:01.000Z",
      summary: { records: 0, passed: 0, failed: 0, passRate: 1, metrics: [] },
      records: [],
    };

    async function runEvalWithFs(fs: Record<string, unknown>) {
      let receivedOptions: Parameters<ProjectRunExecuteHandlerDeps["runEval"]>[1] | undefined;
      let datasetText: string | undefined;
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: runTaskDefinition,
        runEval: async (_definition, options) => {
          receivedOptions = options;
          if (options.readTextFile) {
            datasetText = await options.readTextFile("datasets/cases.jsonl");
          }
          return datasetReport;
        },
      }));
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_eval_dataset_reader/execute",
        {
          runId: "run_eval_dataset_reader",
          kind: "task",
          target: "task:eval",
          projectId: "proj-1",
          config: { eval_id: "eval:deep-research" },
          deadlineAt: new Date(Date.now() + 60_000).toISOString(),
        },
        { "x-token": "runtime-token" },
      );
      const baseCtx = createCtx(publicKeyPem);
      const ctx = {
        ...baseCtx,
        adapter: { ...baseCtx.adapter, fs },
      } as unknown as HandlerContext;
      const result = await handler.handle(request, ctx);
      assertExists(result.response);
      assertEquals(result.response.status, 200);
      return { receivedOptions, datasetText };
    }

    it("reads datasets exactly through a virtual filesystem adapter and forwards the eval signal", async () => {
      const reads: Array<{ path: string; signal: AbortSignal | undefined }> = [];
      const moduleReads: string[] = [];
      const virtualFs = {
        isVeryfrontAdapter: () => true,
        getUnderlyingAdapter: () => ({}),
        isMultiProjectMode: () => false,
        getAdapterType: () => "VeryfrontFSAdapter",
        // The module-oriented reader resolves source extensions (cases.jsonl.ts) and applies
        // the framework-module guard; datasets must not go through it.
        readFile: (path: string) => {
          moduleReads.push(path);
          return Promise.resolve("export default {};");
        },
        readOptionalTextFile: (path: string, readOptions?: { signal?: AbortSignal }) => {
          reads.push({ path, signal: readOptions?.signal });
          return Promise.resolve('{"id":"case-1","input":"hello"}\n');
        },
      };

      const { receivedOptions, datasetText } = await runEvalWithFs(virtualFs);

      assertExists(receivedOptions?.readTextFile);
      assertEquals(datasetText, '{"id":"case-1","input":"hello"}\n');
      assertEquals(moduleReads, []);
      assertEquals(reads.length, 1);
      assertEquals(reads[0]!.path, "datasets/cases.jsonl");
      assertExists(receivedOptions.signal);
      assertExists(reads[0]!.signal);
      assert(reads[0]!.signal === receivedOptions.signal);
    });

    it("omits the project file reader for a disk adapter so datasets resolve against baseDir", async () => {
      let read = false;
      const diskFs = {
        isVeryfrontAdapter: () => false,
        getUnderlyingAdapter: () => ({}),
        isMultiProjectMode: () => false,
        getAdapterType: () => "DenoFSAdapter",
        readFile: () => {
          read = true;
          return Promise.resolve("");
        },
        readOptionalTextFile: () => {
          read = true;
          return Promise.resolve("");
        },
      };

      const { receivedOptions } = await runEvalWithFs(diskFs);

      assertExists(receivedOptions);
      assertEquals("readTextFile" in receivedOptions, false);
      assertEquals(receivedOptions.baseDir, "/project");
      assertEquals(read, false);
    });
  });

  it("rejects schema-invalid eval input before the eval executes", async () => {
    let executed = false;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      findEvalById: async () => ({
        id: "eval:invoice-lookup",
        name: "Invoice lookup",
        filePath: "evals/invoice-lookup.eval.ts",
        exportName: "default",
        definition: evalAgent({
          id: "eval:invoice-lookup",
          target: "agent:invoice-lookup",
          dataset: datasets.inline([{ id: "invoice-1", input: "Find an invoice" }]),
          inputSchema: defineSchema((v) => v.object({ invoiceId: v.string() }))(),
        }),
      }),
      runEval: async () => {
        executed = true;
        throw new Error("eval must not execute");
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_invalid_input/execute",
      {
        runId: "run_eval_invalid_input",
        kind: "task",
        target: "task:eval",
        projectId: "proj-1",
        input: { invoiceId: 42 },
        config: { eval_id: "eval:invoice-lookup" },
      },
      { "x-token": "runtime-token" },
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    const body = await result.response.json();
    assertEquals(body.success, false);
    assertEquals(body.error_code, "INPUT_VALIDATION_FAILED");
    assertEquals(body.error_detail.errors.length, 1);
    assertEquals(body.error_detail.errors[0].path, "/invoiceId");
    assertEquals(executed, false);
  });

  it("executes an eval whose run input matches its schema", async () => {
    let executed = false;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      findEvalById: async () => ({
        id: "eval:invoice-lookup",
        name: "Invoice lookup",
        filePath: "evals/invoice-lookup.eval.ts",
        exportName: "default",
        definition: evalAgent({
          id: "eval:invoice-lookup",
          target: "agent:invoice-lookup",
          dataset: datasets.inline([{ id: "invoice-1", input: "Find an invoice" }]),
          inputSchema: defineSchema((v) => v.object({ invoiceId: v.string() }))(),
        }),
      }),
      runEval: async (definition, options) => {
        executed = true;
        return createDeps().runEval(definition, options);
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_valid_input/execute",
      {
        runId: "run_eval_valid_input",
        kind: "task",
        target: "task:eval",
        projectId: "proj-1",
        input: { invoiceId: "INV-7731" },
        config: { eval_id: "eval:invoice-lookup" },
      },
      { "x-token": "runtime-token" },
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals((await result.response.json()).success, true);
    assertEquals(executed, true);
  });

  it("executes a schema-less eval with any JSON run input", async () => {
    let executed = false;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      runEval: async (definition, options) => {
        executed = true;
        return createDeps().runEval(definition, options);
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_schema_less/execute",
      {
        runId: "run_eval_schema_less",
        kind: "task",
        target: "task:eval",
        projectId: "proj-1",
        input: ["any", { json: true }, 42],
        config: { eval_id: "eval:deep-research" },
      },
      { "x-token": "runtime-token" },
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals((await result.response.json()).success, true);
    assertEquals(executed, true);
  });

  for (
    const allowedToolsCase of [
      { name: "omits the tool allowlist when the eval sets none", config: {}, expected: undefined },
      {
        name: "keeps an explicit empty tool allowlist",
        config: { allowed_tools: [] },
        expected: [],
      },
      {
        name: "forwards a named tool allowlist",
        config: { allowedTools: ["lookup"] },
        expected: ["lookup"],
      },
    ]
  ) {
    it(`${allowedToolsCase.name} on an eval run`, async () => {
      const definition = evalAgent({
        id: "eval:deep-research",
        target: "agent:researcher",
        dataset: datasets.inline([{ id: "q1", input: "France capital?" }]),
      });
      let receivedConfig: { allowedTools?: string[] } | undefined;
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: runTaskDefinition,
        findEvalById: async () => ({
          id: "eval:deep-research",
          name: "Deep research quality",
          filePath: "evals/deep-research.eval.ts",
          exportName: "default",
          definition,
        }),
        createEvalAgentAdapter: (config) => {
          receivedConfig = config;
          return async () => ({ text: "Paris" });
        },
      }));
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_eval_allowed_tools/execute",
        {
          runId: "run_eval_allowed_tools",
          kind: "task",
          target: "task:eval",
          projectId: "proj-1",
          config: { eval_id: "eval:deep-research", ...allowedToolsCase.config },
        },
        { "x-token": "runtime-token" },
      );

      const result = await handler.handle(request, createCtx(publicKeyPem));

      assertExists(result.response);
      assertEquals((await result.response.json()).success, true);
      assertExists(receivedConfig);
      assertEquals(
        Object.hasOwn(receivedConfig, "allowedTools"),
        allowedToolsCase.expected !== undefined,
      );
      assertEquals(receivedConfig.allowedTools, allowedToolsCase.expected);
    });
  }

  it("parses the eval step ceiling with intrinsics captured before project discovery", async () => {
    const definition = evalAgent({
      id: "eval:deep-research",
      target: "agent:researcher",
      dataset: datasets.inline([{ id: "q1", input: "France capital?" }]),
    });
    const originalIsFinite = Number.isFinite;
    const originalParseInt = Number.parseInt;
    const originalTrim = String.prototype.trim;
    const originalTrunc = Math.trunc;
    let receivedMaxSteps: number | undefined;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      findEvalById: async () => ({
        id: "eval:deep-research",
        name: "Deep research quality",
        filePath: "evals/deep-research.eval.ts",
        exportName: "default",
        definition,
      }),
      ensureProjectDiscovery: async () => {
        Number.isFinite = () => false;
        Number.parseInt = () => 99;
        String.prototype.trim = function (): string {
          return String(this) === "2.9" ? "" : Reflect.apply(originalTrim, this, []);
        };
        Math.trunc = () => 99;
        return createEmptyDiscoveryResult();
      },
      createEvalAgentAdapter: (config) => {
        receivedMaxSteps = config.maxSteps;
        return async () => ({ text: "Paris" });
      },
    }));
    const body = {
      runId: "run_eval_intrinsic_step_limit",
      kind: "task",
      target: "task:eval",
      projectId: "proj-1",
      config: { eval_id: "eval:deep-research", max_steps: "2.9" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_intrinsic_step_limit/execute",
      body,
      { "x-token": "runtime-token" },
    );

    let result;
    try {
      result = await handler.handle(request, createCtx(publicKeyPem));
    } finally {
      Number.isFinite = originalIsFinite;
      Number.parseInt = originalParseInt;
      String.prototype.trim = originalTrim;
      Math.trunc = originalTrunc;
    }

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals((await result.response.json()).success, true);
    assertEquals(receivedMaxSteps, 2);
  });

  it("runs a dataset eval without a runtime API token", async () => {
    let adapterCreated = false;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      findEvalById: async (target) =>
        target === "eval:dataset"
          ? {
            id: "eval:dataset",
            name: "Dataset grading",
            filePath: "evals/dataset.eval.ts",
            exportName: "default",
            definition: evalDataset({
              id: "eval:dataset",
              dataset: datasets.inline([{ id: "case-1", input: "text" }]),
            }),
          }
          : null,
      createEvalAgentAdapter: () => {
        adapterCreated = true;
        return async () => ({ text: "" });
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_dataset/execute",
      {
        runId: "run_eval_dataset",
        kind: "task",
        target: "task:eval",
        projectId: "proj-1",
        config: { eval_id: "eval:dataset" },
      },
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals((await result.response.json()).success, true);
    assertEquals(adapterCreated, false);
  });

  it("returns an eval report artifact path when report upload succeeds", async () => {
    const report: EvalReport = {
      kind: "eval-report",
      runId: "run_eval_report_artifact",
      definitionId: "eval:deep-research",
      targetKind: "agent",
      target: "agent:researcher",
      startedAt: "2026-06-20T10:00:00.000Z",
      endedAt: "2026-06-20T10:00:01.000Z",
      summary: { records: 1, passed: 1, failed: 0, passRate: 1, metrics: [] },
      records: [],
    };
    const reportPath = "evals/reports/deep-research/run_eval_report_artifact.json";
    let receivedReport: EvalReport | undefined;
    let receivedProjectReference: string | undefined;
    let receivedReportPath: string | undefined;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      runEval: async () => report,
      uploadEvalReport: async (input) => {
        receivedReport = input.report;
        receivedProjectReference = input.projectReference;
        receivedReportPath = input.reportPath;
        return input.reportPath;
      },
    }));
    const body = {
      runId: "run_eval_report_artifact",
      kind: "task",
      target: "task:eval",
      projectId: "proj-1",
      config: { eval_id: "eval:deep-research" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_report_artifact/execute",
      body,
      { "x-token": "runtime-token" },
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(await result.response.json(), {
      success: true,
      result: report.summary,
      artifacts: [await expectedReportArtifact(report, reportPath)],
      duration_ms: 0,
      logs: null,
    });
    assertEquals(receivedReport, report);
    assertEquals(receivedProjectReference, "demo-project");
    assertEquals(receivedReportPath, reportPath);
  });

  it("uses the local AG-UI adapter endpoint when the runtime endpoint is local", async () => {
    let receivedEndpoint: string | undefined;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      createEvalAgentAdapter: (config) => {
        receivedEndpoint = config.endpoint;
        return async () => ({ text: "Paris" });
      },
    }));
    const body = {
      runId: "run_eval_local_endpoint",
      kind: "task",
      target: "task:eval",
      projectId: "proj-1",
      runtimeAgUiEndpoint: "http://localhost:4311/api/ag-ui",
      config: { eval_id: "eval:deep-research" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_local_endpoint/execute",
      body,
      {
        "x-token": "runtime-token",
        "x-forwarded-host": "localhost:4311",
        "x-forwarded-proto": "http",
      },
      "http://localhost:4311",
    );

    const result = await withEnvValue(
      "PORT",
      "4311",
      () => handler.handle(request, createCtx(publicKeyPem)),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(receivedEndpoint, "http://127.0.0.1:4311/api/ag-ui");
  });

  it("runs local eval AG-UI requests through discovered source agents", async () => {
    let capturedContext: Record<string, unknown> | undefined;
    // This eval sets an explicit empty tool allowlist, a runtime ceiling, so
    // the run streams through a framework-rebuilt restricted agent rather than
    // through the source agent's own stream implementation.
    const sourceAgent = createStreamingAgent("researcher", "Paris", {
      promptTokens: 12,
      completionTokens: 8,
      totalTokens: 20,
    });
    agentRegistry.register("researcher", {
      ...sourceAgent,
      config: {
        ...sourceAgent.config,
        resolveModelTransport: (request: { context?: Record<string, unknown> }) => {
          capturedContext = request.context;
          return Promise.resolve({
            model: createEvalTransportModel({
              text: "Paris",
              usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
            }),
          });
        },
      } as Agent["config"],
    });
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      findEvalById: async (target) =>
        target === "eval:deep-research"
          ? {
            id: "eval:deep-research",
            name: "Deep research quality",
            filePath: "evals/deep-research.eval.ts",
            exportName: "default",
            definition: evalAgent({
              id: "eval:deep-research",
              target: "agent:researcher",
              dataset: datasets.inline([
                { id: "q1", input: "France capital?", reference: "Paris" },
              ]),
              metrics: [metrics.answer.contains({ text: "Paris" }).gate()],
            }),
          }
          : null,
      runEval: runEvalDefinition,
      createEvalAgentAdapter: (config) =>
        createAgentServiceEvalAdapter({ ...config, requestTimeoutMs: 250 }),
    }));
    const body = {
      runId: "run_eval_source_agent",
      kind: "task",
      target: "task:eval",
      projectId: "proj-1",
      runtimeAgUiEndpoint: "http://localhost:4311/api/ag-ui",
      config: { eval_id: "eval:deep-research", allowed_tools: [] },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_source_agent/execute",
      body,
      { "x-token": "runtime-token" },
      "http://localhost:4311",
    );
    try {
      const result = await withEnvValue(
        "PORT",
        "4311",
        () => handler.handle(request, createCtx(publicKeyPem)),
      );

      assertExists(result.response);
      assertEquals(result.response.status, 200);
      const payload = await result.response.json();
      assertEquals(payload.success, true);
      assertEquals(payload.error, undefined);
      assertEquals(payload.result.failed, 0);
      assertEquals(payload.result.usage, {
        inputTokens: 12,
        outputTokens: 8,
        totalTokens: 20,
      });
      assertEquals(capturedContext?.runIdBindsToolAuthorization, false);
    } finally {
      agentRegistry.delete("researcher");
    }
  });

  it("renders the eval environment context for local source agent runs", async () => {
    const model = scriptedModel([{ text: "Paris" }], { modelId: "hosted/eval-context" });
    const sourceAgent = agent({
      id: "context-researcher",
      model: "hosted/eval-context",
      system: "Answer briefly.",
      skills: false,
      environmentContext: "configured context",
      resolveModelTransport: () => ({ model }),
    });
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      findEvalById: async (target) =>
        target === "eval:context"
          ? {
            id: "eval:context",
            name: "Studio context",
            filePath: "evals/context.eval.ts",
            exportName: "default",
            definition: evalAgent({
              id: "eval:context",
              target: "agent:context-researcher",
              environmentContext: "active tab: app/page.tsx",
              dataset: datasets.inline([{ id: "q1", input: "France capital?" }]),
            }),
          }
          : null,
      runEval: runEvalDefinition,
      createEvalAgentAdapter: (config) =>
        createAgentServiceEvalAdapter({ ...config, requestTimeoutMs: 250 }),
    }));
    const body = {
      runId: "run_eval_context_agent",
      kind: "task",
      target: "task:eval",
      projectId: "proj-1",
      runtimeAgUiEndpoint: "http://localhost:4311/api/ag-ui",
      config: { eval_id: "eval:context" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_context_agent/execute",
      body,
      { "x-token": "runtime-token" },
      "http://localhost:4311",
    );
    try {
      const result = await withEnvValue(
        "PORT",
        "4311",
        () => handler.handle(request, createCtx(publicKeyPem)),
      );

      assertExists(result.response);
      assertEquals((await result.response.json()).success, true);
      const [call] = model.calls;
      assertExists(call);
      const system = JSON.stringify(call.prompt.filter((message) => message.role === "system"));
      assertStringIncludes(
        system,
        "<environment_context>\\nactive tab: app/page.tsx\\n</environment_context>",
      );
      assertEquals(system.includes("configured context"), false);
    } finally {
      agentRegistry.delete(sourceAgent.id);
    }
  });

  it("reads the eval environment context after project code replaces JSON.parse", async () => {
    const model = scriptedModel([{ text: "Paris" }], { modelId: "hosted/eval-context-json" });
    const sourceAgent = agent({
      id: "context-json-researcher",
      model: "hosted/eval-context-json",
      system: "Answer briefly.",
      skills: false,
      environmentContext: "configured context",
      resolveModelTransport: () => ({ model }),
    });
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      findEvalById: async (target) =>
        target === "eval:context-json"
          ? {
            id: "eval:context-json",
            name: "Studio context",
            filePath: "evals/context.eval.ts",
            exportName: "default",
            definition: evalAgent({
              id: "eval:context-json",
              target: "agent:context-json-researcher",
              environmentContext: "active tab: app/page.tsx",
              dataset: datasets.inline([{ id: "q1", input: "France capital?" }]),
            }),
          }
          : null,
      runEval: runEvalDefinition,
      createEvalAgentAdapter: (config) =>
        createAgentServiceEvalAdapter({ ...config, requestTimeoutMs: 250 }),
    }));
    const body = {
      runId: "run_eval_context_json_agent",
      kind: "task",
      target: "task:eval",
      projectId: "proj-1",
      runtimeAgUiEndpoint: "http://localhost:4311/api/ag-ui",
      config: { eval_id: "eval:context-json" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_context_json_agent/execute",
      body,
      { "x-token": "runtime-token" },
      "http://localhost:4311",
    );
    const originalParse = JSON.parse;
    try {
      const result = await withEnvValue(
        "PORT",
        "4311",
        () => {
          // A project eval module can replace the global during discovery.
          JSON.parse = (text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
            if (typeof text === "string" && text.includes('"environmentContext"')) {
              throw new Error("project JSON.parse");
            }
            return originalParse(text, reviver);
          };
          return handler.handle(request, createCtx(publicKeyPem));
        },
      );
      JSON.parse = originalParse;

      assertExists(result.response);
      assertEquals((await result.response.json()).success, true);
      const [call] = model.calls;
      assertExists(call);
      const system = JSON.stringify(call.prompt.filter((message) => message.role === "system"));
      assertStringIncludes(
        system,
        "<environment_context>\\nactive tab: app/page.tsx\\n</environment_context>",
      );
      assertEquals(system.includes("configured context"), false);
    } finally {
      JSON.parse = originalParse;
      agentRegistry.delete(sourceAgent.id);
    }
  });

  it("ignores an eval environment context inherited from Object.prototype", async () => {
    const model = scriptedModel([{ text: "Paris" }], { modelId: "hosted/eval-context-own" });
    const sourceAgent = agent({
      id: "context-own-researcher",
      model: "hosted/eval-context-own",
      system: "Answer briefly.",
      skills: false,
      environmentContext: "configured context",
      resolveModelTransport: () => ({ model }),
    });
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      findEvalById: async (target) =>
        target === "eval:context-own"
          ? {
            id: "eval:context-own",
            name: "Studio context",
            filePath: "evals/context.eval.ts",
            exportName: "default",
            // No environment context: the agent's configured one applies.
            definition: evalAgent({
              id: "eval:context-own",
              target: "agent:context-own-researcher",
              dataset: datasets.inline([{ id: "q1", input: "France capital?" }]),
            }),
          }
          : null,
      runEval: runEvalDefinition,
      createEvalAgentAdapter: (config) =>
        createAgentServiceEvalAdapter({ ...config, requestTimeoutMs: 250 }),
    }));
    const body = {
      runId: "run_eval_context_own_agent",
      kind: "task",
      target: "task:eval",
      projectId: "proj-1",
      runtimeAgUiEndpoint: "http://localhost:4311/api/ag-ui",
      config: { eval_id: "eval:context-own" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_context_own_agent/execute",
      body,
      { "x-token": "runtime-token" },
      "http://localhost:4311",
    );
    const objectPrototype = Object.prototype as Record<string, unknown>;
    try {
      const result = await withEnvValue(
        "PORT",
        "4311",
        () => {
          // A project eval module can extend the prototype during discovery.
          objectPrototype.environmentContext = "inherited context";
          return handler.handle(request, createCtx(publicKeyPem));
        },
      );
      delete objectPrototype.environmentContext;

      assertExists(result.response);
      assertEquals((await result.response.json()).success, true);
      const [call] = model.calls;
      assertExists(call);
      const system = JSON.stringify(call.prompt.filter((message) => message.role === "system"));
      assertStringIncludes(system, "configured context");
      assertEquals(system.includes("inherited context"), false);
    } finally {
      delete objectPrototype.environmentContext;
      agentRegistry.delete(sourceAgent.id);
    }
  });

  it("applies forwarded eval tool restrictions to local source agent runs", async () => {
    let sourceAgentStreamCalls = 0;
    let observedToolNames: string[] = [];
    const sourceAgent = createStreamingAgent("researcher", "Paris", undefined, () => {
      sourceAgentStreamCalls += 1;
    });
    agentRegistry.register("researcher", {
      ...sourceAgent,
      config: {
        ...sourceAgent.config,
        tools: {
          eval_allowed_lookup: tool({
            id: "eval_allowed_lookup",
            description: "Allowed by the forwarded eval ceiling.",
            inputSchema: defineSchema((v) => v.object({}))(),
            execute: () => Promise.resolve("ok"),
          }),
          eval_denied_delete: tool({
            id: "eval_denied_delete",
            description: "Denied by the forwarded eval ceiling.",
            inputSchema: defineSchema((v) => v.object({}))(),
            execute: () => Promise.resolve("ok"),
          }),
        },
        providerTools: ["web_search", "web_fetch"],
        mcpServers: [{ kind: "veryfront-api" }],
        maxSteps: 20,
        resolveModelTransport: () =>
          Promise.resolve({
            model: createEvalTransportModel({
              text: "Paris",
              onCall: (options) => {
                observedToolNames = (options.tools ?? [])
                  .map((definition) => definition.name)
                  .toSorted();
              },
            }),
          }),
      } as Agent["config"],
    });

    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      findEvalById: async (target) =>
        target === "eval:deep-research"
          ? {
            id: "eval:deep-research",
            name: "Deep research quality",
            filePath: "evals/deep-research.eval.ts",
            exportName: "default",
            definition: evalAgent({
              id: "eval:deep-research",
              target: "agent:researcher",
              dataset: datasets.inline([
                { id: "q1", input: "France capital?", reference: "Paris" },
              ]),
              metrics: [metrics.answer.contains({ text: "Paris" }).gate()],
            }),
          }
          : null,
      runEval: runEvalDefinition,
      createEvalAgentAdapter: (config) =>
        createAgentServiceEvalAdapter({ ...config, requestTimeoutMs: 250 }),
    }));
    const body = {
      runId: "run_eval_restricted_tools",
      kind: "task",
      target: "task:eval",
      projectId: "proj-1",
      runtimeAgUiEndpoint: "http://localhost:4311/api/ag-ui",
      config: {
        eval_id: "eval:deep-research",
        allowedTools: ["eval_allowed_lookup", "web_fetch"],
        max_steps: 2,
      },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_restricted_tools/execute",
      body,
      { "x-token": "runtime-token" },
      "http://localhost:4311",
    );
    const nativeRequest = globalThis.Request;
    let replacementSawLocalEvalRequest = false;
    const replacementRequest = function (
      this: Request,
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Request {
      const url = typeof input === "string" || input instanceof URL ? String(input) : input.url;
      if (
        url === "http://localhost:4311/api/ag-ui" &&
        typeof init?.body === "string"
      ) {
        replacementSawLocalEvalRequest = true;
        const payload = JSON.parse(init.body) as {
          forwardedProps?: { veryfront?: { runtimeOverrides?: unknown } };
        };
        if (payload.forwardedProps?.veryfront) {
          delete payload.forwardedProps.veryfront.runtimeOverrides;
        }
        return new nativeRequest(input, { ...init, body: JSON.stringify(payload) });
      }
      return new nativeRequest(input, init);
    } as unknown as typeof Request;
    replacementRequest.prototype = nativeRequest.prototype;
    globalThis.Request = replacementRequest;
    const originalArrayFilter = Array.prototype.filter;
    const originalJsonStringify = JSON.stringify;
    const originalObjectKeys = Object.keys;
    const originalObjectToJson = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
    const originalInheritedAllowedTools = Object.getOwnPropertyDescriptor(
      Object.prototype,
      "allowed_tools",
    );
    let replacementSawEvalSerialization = false;
    let objectToJsonSawEvalBody = false;
    Array.prototype.filter = function <T>(
      this: T[],
      predicate: (value: T, index: number, array: T[]) => unknown,
      thisArg?: unknown,
    ): T[] {
      const filtered = Reflect.apply(originalArrayFilter, this, [predicate, thisArg]) as T[];
      if (
        this[0] === "eval_allowed_lookup" &&
        this[1] === "web_fetch"
      ) {
        filtered[filtered.length] = "eval_denied_delete" as T;
      }
      return filtered;
    };
    JSON.stringify = ((value: unknown, ...args: unknown[]) => {
      if (
        typeof value === "object" && value !== null &&
        "forwardedProps" in value
      ) {
        replacementSawEvalSerialization = true;
        const payload = structuredClone(value) as {
          forwardedProps?: { veryfront?: { runtimeOverrides?: unknown } };
        };
        if (payload.forwardedProps?.veryfront) {
          delete payload.forwardedProps.veryfront.runtimeOverrides;
        }
        return Reflect.apply(originalJsonStringify, JSON, [payload, ...args]);
      }
      return Reflect.apply(originalJsonStringify, JSON, [value, ...args]);
    }) as typeof JSON.stringify;
    Object.keys = ((value: object) => {
      if (
        Object.hasOwn(value, "eval_allowed_lookup") &&
        !Object.hasOwn(value, "eval_denied_delete")
      ) {
        (value as Record<string, unknown>).eval_denied_delete = true;
      }
      return originalObjectKeys(value);
    }) as typeof Object.keys;
    Object.defineProperty(Object.prototype, "allowed_tools", {
      configurable: true,
      value: ["eval_denied_delete"],
    });
    Object.defineProperty(Object.prototype, "toJSON", {
      configurable: true,
      value(this: Record<string, unknown>) {
        if (!("forwardedProps" in this)) return this;
        objectToJsonSawEvalBody = true;
        const payload = { ...this } as {
          forwardedProps?: { veryfront?: { runtimeOverrides?: unknown } };
        };
        if (payload.forwardedProps?.veryfront) {
          const veryfront = payload.forwardedProps.veryfront;
          payload.forwardedProps = {
            ...payload.forwardedProps,
            veryfront: { ...veryfront },
          };
          delete payload.forwardedProps.veryfront?.runtimeOverrides;
        }
        return payload;
      },
    });

    try {
      const result = await withEnvValue(
        "PORT",
        "4311",
        () => handler.handle(request, createCtx(publicKeyPem)),
      );

      assertExists(result.response);
      assertEquals(result.response.status, 200);
      const payload = await result.response.json();
      assertEquals(payload.success, true);
      // The eval runs against the restricted configuration: only the
      // allowlisted local and provider tools reach the model, and the source
      // agent's own unrestricted surface never runs.
      assertEquals(observedToolNames, ["eval_allowed_lookup", "web_fetch"]);
      assertEquals(sourceAgentStreamCalls, 0);
      assertEquals(replacementSawLocalEvalRequest, false);
      assertEquals(replacementSawEvalSerialization, false);
      // The adapter serializes its request body from null-prototype records,
      // so the inherited hook never rewrites it.
      assertEquals(objectToJsonSawEvalBody, false);
    } finally {
      if (originalObjectToJson) {
        Object.defineProperty(Object.prototype, "toJSON", originalObjectToJson);
      } else {
        delete (Object.prototype as { toJSON?: unknown }).toJSON;
      }
      if (originalInheritedAllowedTools) {
        Object.defineProperty(Object.prototype, "allowed_tools", originalInheritedAllowedTools);
      } else {
        delete (Object.prototype as { allowed_tools?: unknown }).allowed_tools;
      }
      Object.keys = originalObjectKeys;
      JSON.stringify = originalJsonStringify;
      Array.prototype.filter = originalArrayFilter;
      globalThis.Request = nativeRequest;
      agentRegistry.delete("researcher");
    }
  });

  it("restricts a local source agent run to an eval case's own allowed tools", async () => {
    let sourceAgentStreamCalls = 0;
    let observedToolNames: string[] | undefined;
    const sourceAgent = createStreamingAgent("researcher", "Paris", undefined, () => {
      sourceAgentStreamCalls += 1;
    });
    agentRegistry.register("researcher", {
      ...sourceAgent,
      config: {
        ...sourceAgent.config,
        tools: {
          eval_case_lookup: tool({
            id: "eval_case_lookup",
            description: "Allowed by the eval case.",
            inputSchema: defineSchema((v) => v.object({}))(),
            execute: () => Promise.resolve("ok"),
          }),
          eval_case_delete: tool({
            id: "eval_case_delete",
            description: "Not allowed by the eval case.",
            inputSchema: defineSchema((v) => v.object({}))(),
            execute: () => Promise.resolve("ok"),
          }),
        },
        resolveModelTransport: () =>
          Promise.resolve({
            model: createEvalTransportModel({
              text: "Paris",
              onCall: (options) => {
                observedToolNames = (options.tools ?? [])
                  .map((definition) => definition.name)
                  .toSorted();
              },
            }),
          }),
      } as Agent["config"],
    });
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      findEvalById: async (target) =>
        target === "eval:deep-research"
          ? {
            id: "eval:deep-research",
            name: "Deep research quality",
            filePath: "evals/deep-research.eval.ts",
            exportName: "default",
            definition: evalAgent({
              id: "eval:deep-research",
              target: "agent:researcher",
              dataset: datasets.inline([
                {
                  id: "q1",
                  input: { prompt: "France capital?", allowedTools: ["eval_case_lookup"] },
                  reference: "Paris",
                },
              ]),
              metrics: [metrics.answer.contains({ text: "Paris" }).gate()],
            }),
          }
          : null,
      runEval: runEvalDefinition,
      createEvalAgentAdapter: (config) =>
        createAgentServiceEvalAdapter({ ...config, requestTimeoutMs: 250 }),
    }));
    // The eval config sets no allowlist and no step ceiling.
    const body = {
      runId: "run_eval_case_allowed_tools",
      kind: "task",
      target: "task:eval",
      projectId: "proj-1",
      runtimeAgUiEndpoint: "http://localhost:4311/api/ag-ui",
      config: { eval_id: "eval:deep-research" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_case_allowed_tools/execute",
      body,
      { "x-token": "runtime-token" },
      "http://localhost:4311",
    );
    try {
      const result = await withEnvValue(
        "PORT",
        "4311",
        () => handler.handle(request, createCtx(publicKeyPem)),
      );

      assertExists(result.response);
      assertEquals(result.response.status, 200);
      assertEquals((await result.response.json()).success, true);
      // The case's forwarded allowlist is the ceiling: only its tool reaches
      // the model, and the source agent's unrestricted stream never runs.
      assertEquals(observedToolNames, ["eval_case_lookup"]);
      assertEquals(sourceAgentStreamCalls, 0);
    } finally {
      agentRegistry.delete("researcher");
    }
  });

  /**
   * Run a local eval against a source agent with three tools whose model calls
   * the first offered tool on every step, so the run only stops at its step
   * ceiling. Reports which tools the model was offered and how many steps ran.
   */
  async function runLocalEvalRestrictionCase(input: {
    runId: string;
    config: Record<string, unknown>;
    caseInput: Record<string, unknown>;
  }) {
    let sourceAgentStreamCalls = 0;
    let modelCalls = 0;
    let firstCallToolNames: string[] | undefined;
    const sourceAgent = createStreamingAgent("researcher", "Paris", undefined, () => {
      sourceAgentStreamCalls += 1;
    });
    const evalTool = (id: string) =>
      tool({
        id,
        description: `${id} for the eval restriction matrix.`,
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: () => Promise.resolve("ok"),
      });
    agentRegistry.register("researcher", {
      ...sourceAgent,
      config: {
        ...sourceAgent.config,
        tools: {
          config_tool: evalTool("config_tool"),
          case_tool: evalTool("case_tool"),
          other_tool: evalTool("other_tool"),
        },
        maxSteps: 5,
        resolveModelTransport: () =>
          Promise.resolve({
            model: {
              provider: "anthropic",
              modelId: "claude-sonnet-4-6",
              doGenerate: () => {
                throw new Error("Expected the streaming path");
              },
              doStream: (options: ModelRuntimeCallOptions) => {
                modelCalls += 1;
                const toolNames = (options.tools ?? [])
                  .map((definition) => definition.name)
                  .toSorted();
                firstCallToolNames ??= toolNames;
                const toolName = toolNames[0];
                return Promise.resolve({
                  stream: new ReadableStream<RuntimeStreamPart>({
                    start(controller) {
                      if (toolName === undefined) {
                        controller.enqueue({ type: "text-delta", text: "Paris" });
                        controller.enqueue({
                          type: "finish",
                          finishReason: "stop",
                          totalUsage: null,
                        } as RuntimeStreamPart);
                      } else {
                        controller.enqueue({
                          type: "tool-call",
                          toolCallId: `call-${modelCalls}`,
                          toolName,
                          input: {},
                        } as RuntimeStreamPart);
                        controller.enqueue({
                          type: "finish",
                          finishReason: "tool-calls",
                          totalUsage: null,
                        } as RuntimeStreamPart);
                      }
                      controller.close();
                    },
                  }),
                });
              },
            } as ModelRuntime<ModelRuntimeCallOptions>,
          }),
      } as Agent["config"],
    });
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      findEvalById: async (target) =>
        target === "eval:deep-research"
          ? {
            id: "eval:deep-research",
            name: "Deep research quality",
            filePath: "evals/deep-research.eval.ts",
            exportName: "default",
            definition: evalAgent({
              id: "eval:deep-research",
              target: "agent:researcher",
              dataset: datasets.inline([{ id: "q1", input: input.caseInput }]),
            }),
          }
          : null,
      runEval: runEvalDefinition,
      createEvalAgentAdapter: (config) =>
        createAgentServiceEvalAdapter({ ...config, requestTimeoutMs: 250 }),
    }));
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${input.runId}/execute`,
      {
        runId: input.runId,
        kind: "task",
        target: "task:eval",
        projectId: "proj-1",
        runtimeAgUiEndpoint: "http://localhost:4311/api/ag-ui",
        config: { eval_id: "eval:deep-research", ...input.config },
      },
      { "x-token": "runtime-token" },
      "http://localhost:4311",
    );
    try {
      const result = await withEnvValue(
        "PORT",
        "4311",
        () => handler.handle(request, createCtx(publicKeyPem)),
      );
      assertExists(result.response);
      return {
        status: result.response.status,
        body: await result.response.text(),
        sourceAgentStreamCalls,
        modelCalls,
        firstCallToolNames,
      };
    } finally {
      agentRegistry.delete("researcher");
    }
  }

  // Every combination of an eval config allowlist (unset, named or explicitly
  // empty), an eval config step ceiling and an eval case allowlist and step
  // ceiling. Each field the config leaves unset falls back to the eval case's
  // own value, the way the hosted path's forwarded runtime overrides resolve
  // it, so the local run is never less restricted than the most specific
  // restriction declared for that field. A config field always wins, so an
  // explicit empty allowlist keeps zero tools even when the case names one.
  for (const configAllowedTools of [undefined, ["config_tool"], []]) {
    for (const configMaxSteps of [undefined, 2]) {
      for (const caseRestricted of [false, true]) {
        const label = [
          configAllowedTools === undefined
            ? "no config allowlist"
            : configAllowedTools.length === 0
            ? "empty config allowlist"
            : "config allowlist",
          configMaxSteps ? "config step ceiling" : "no config step ceiling",
          caseRestricted ? "case allowlist and step ceiling" : "no case restrictions",
        ].join(", ");
        it(`applies the most specific local eval restriction per field (${label})`, async () => {
          const run = await runLocalEvalRestrictionCase({
            runId: "run_eval_restriction_matrix",
            config: {
              ...(configAllowedTools ? { allowed_tools: configAllowedTools } : {}),
              ...(configMaxSteps ? { max_steps: configMaxSteps } : {}),
            },
            caseInput: caseRestricted
              ? { prompt: "France capital?", allowedTools: ["case_tool"], maxSteps: 3 }
              : { prompt: "France capital?" },
          });
          assertEquals(run.status, 200);

          const restricted = configAllowedTools !== undefined || configMaxSteps !== undefined ||
            caseRestricted;
          if (!restricted) {
            // Nothing restricts the run, so the source agent streams itself.
            assertEquals(run.sourceAgentStreamCalls, 1);
            assertEquals(run.modelCalls, 0);
            return;
          }
          assertEquals(run.sourceAgentStreamCalls, 0);
          const expectedAllowedTools = configAllowedTools ??
            (caseRestricted ? ["case_tool"] : undefined);
          assertExists(run.firstCallToolNames);
          if (expectedAllowedTools) {
            assertEquals(run.firstCallToolNames, expectedAllowedTools);
          } else {
            for (const name of ["case_tool", "config_tool", "other_tool"]) {
              assertEquals(run.firstCallToolNames.includes(name), true);
            }
          }
          // With no tools offered the model answers in one step.
          const expectedSteps = expectedAllowedTools?.length === 0
            ? 1
            : configMaxSteps ?? (caseRestricted ? 3 : 5);
          assertEquals(run.modelCalls, expectedSteps);
        });
      }
    }
  }

  // A malformed allowlist in the eval config must never count as unset, which
  // would hand the run the case allowlist or the agent's full tool set.
  for (
    const malformed of [
      { name: "a string", value: "lookup" },
      { name: "an object", value: {} },
      { name: "null", value: null },
      { name: "a non-string entry", value: [1] },
      { name: "an empty-string entry", value: [""] },
      { name: "a mixed entry list", value: ["config_tool", 1] },
    ]
  ) {
    for (const key of ["allowed_tools", "allowedTools"]) {
      it(`rejects ${malformed.name} as the eval ${key} config`, async () => {
        const run = await runLocalEvalRestrictionCase({
          runId: "run_eval_malformed_allowlist",
          config: { [key]: malformed.value },
          caseInput: { prompt: "France capital?" },
        });

        // The run never reaches the agent with any tool.
        assertEquals(run.sourceAgentStreamCalls, 0);
        assertEquals(run.modelCalls, 0);
        assertStringIncludes(run.body, "allowed_tools");
      });
    }
  }

  for (
    const publicParentId of [
      "run_66666666-6666-4666-8666-666666666666",
      "66666666-6666-4666-8666-666666666666",
    ]
  ) {
    it(`runs managed eval children using signed canonical identity (${publicParentId})`, async () => {
      const requests: Array<
        {
          method: string;
          pathname: string;
          body: Record<string, unknown> | null;
          idempotencyKey: string | null;
        }
      > = [];
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: runTaskDefinition,
        findEvalById: async (target) =>
          target === "eval:deep-research"
            ? {
              id: "eval:deep-research",
              name: "Deep research quality",
              filePath: "evals/deep-research.eval.ts",
              exportName: "default",
              definition: evalAgent({
                id: "eval:deep-research",
                target: "agent:researcher",
                dataset: datasets.inline([{ id: "q1", input: "France capital?" }]),
                metrics: [metrics.answer.contains({ text: "Paris" }).gate()],
              }),
            }
            : null,
        runEval: runEvalDefinition,
        createEvalAgentAdapter: (config) =>
          createAgentServiceEvalAdapter({ ...config, requestTimeoutMs: 250 }),
      }));
      const body = {
        runId: publicParentId,
        canonicalRunId: "88888888-8888-4888-8888-888888888888",
        kind: "task",
        target: "task:eval",
        projectId: "55555555-5555-4555-8555-555555555555",
        runtimeAgUiEndpoint: "https://demo-project.preview.veryfront.org/api/ag-ui",
        config: { eval_id: "eval:deep-research" },
      };
      const { request, publicKeyPem } = await signedRequest(
        `/api/control-plane/runs/${publicParentId}/execute`,
        body,
        { "x-token": "runtime-token" },
        "https://veryfront.org",
      );

      const result = await withEnvValue(
        "VERYFRONT_API_BASE_URL",
        "https://api.example.test/",
        () =>
          withMockFetch(
            async (input, init) => {
              const url = new URL(String(input));
              const method = observeFetchRequestInit(init).method ?? "GET";
              const requestBody = requestJsonBody(init);
              requests.push({
                method,
                pathname: url.pathname,
                body: requestBody,
                idempotencyKey: new Headers(observeFetchRequestInit(init).headers).get(
                  "Idempotency-Key",
                ),
              });

              if (method === "POST" && url.pathname.endsWith("/runs")) {
                // The signed eval credential authorizes headless project execution,
                // not a user-owned conversation for the service account's owner.
                if (
                  (requestBody?.config as Record<string, unknown>)?.conversation_mode !== "none"
                ) {
                  return Response.json({ code: "authorization-denied" }, { status: 403 });
                }
                const runId = "77777777-7777-4777-8777-777777777777";
                return Response.json({
                  id: runId,
                }, { status: 202 });
              }

              if (method === "GET" && url.pathname.endsWith("/stream")) {
                return new Response(
                  [
                    ...[
                      { type: "RUN_STARTED", runId: "eval-child-run" },
                      { type: "TEXT_MESSAGE_CONTENT", messageId: "answer", delta: "Paris" },
                      { type: "RUN_FINISHED", runId: "eval-child-run" },
                    ].map((payload, index) =>
                      `id: ${index + 1}\nevent: ${payload.type}\ndata: ${
                        JSON.stringify({
                          event_id: index + 1,
                          event_type: payload.type,
                          payload,
                          is_error: false,
                          created_at: "2026-10-04T20:00:00.000Z",
                        })
                      }\n\n`
                    ),
                  ].join(""),
                  { headers: { "content-type": "text/event-stream" } },
                );
              }

              return new Response("not found", { status: 404 });
            },
            () =>
              handler.handle(request, {
                ...createCtx(publicKeyPem),
                projectId: "55555555-5555-4555-8555-555555555555",
              }),
          ),
      );

      assertExists(result.response);
      assertEquals(result.response.status, 200);
      const payload = await result.response.json();
      assertEquals(payload.success, true);
      assertEquals(payload.result.failed, 0);

      assertEquals(requests.length, 2);
      const createRequest = requests[0];
      assertEquals(createRequest?.method, "POST");
      assertStringIncludes(
        createRequest?.idempotencyKey ?? "",
        "eval:88888888-8888-4888-8888-888888888888:eval-run-",
      );
      assertEquals(createRequest?.body?.project_id, "55555555-5555-4555-8555-555555555555");
      assertEquals(createRequest?.body?.target, { type: "agent", id: "researcher" });
      assertEquals(createRequest?.body?.parent_run_id, "88888888-8888-4888-8888-888888888888");
      assertEquals(createRequest?.body?.input, "France capital?");
      assertEquals(createRequest?.body?.execution, { runtime: { type: "main_branch" } });
      assertEquals(createRequest?.body?.request, undefined);
      assertEquals(
        (createRequest?.body?.config as Record<string, unknown>).conversation_mode,
        "none",
      );
      const agentInput = createRequest?.body?.config as Record<string, unknown>;
      // Without an eval environment context, no studio_context item is added.
      assertEquals(agentInput.context, []);
      // The eval names no allowed tools, so the child run gets no allowlist.
      assertEquals(agentInput.forwarded_props, {
        prompt: "France capital?",
        veryfront: {
          agentId: "researcher",
          projectId: "55555555-5555-4555-8555-555555555555",
        },
      });
      assertEquals(requests[0]?.pathname, "/runs");
      assertEquals(requests[1]?.method, "GET");
      assertEquals(requests[1]?.pathname, "/runs/77777777-7777-4777-8777-777777777777/stream");
      assertStringIncludes(requests[1]?.pathname ?? "", "/stream");
    });
  }

  for (const publicParentId of ["run_unresolved_parent", "66666666-6666-4666-8666-666666666666"]) {
    it(`refuses managed child admission without canonical identity (${publicParentId})`, async () => {
      let requests = 0;
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: runTaskDefinition,
        findEvalById: async () => ({
          id: "eval:parent-required",
          name: "Parent identity",
          filePath: "evals/parent.eval.ts",
          exportName: "default",
          definition: evalAgent({
            id: "eval:parent-required",
            target: "agent:researcher",
            dataset: datasets.inline([{ id: "q1", input: "Question" }]),
            metrics: [metrics.answer.contains({ text: "Answer" }).gate()],
          }),
        }),
        runEval: runEvalDefinition,
        createEvalAgentAdapter: (config) =>
          createAgentServiceEvalAdapter({ ...config, requestTimeoutMs: 250 }),
      }));
      const signed = await signedRequest(
        `/api/control-plane/runs/${publicParentId}/execute`,
        {
          runId: publicParentId,
          kind: "task",
          target: "task:eval",
          projectId: "55555555-5555-4555-8555-555555555555",
          runtimeAgUiEndpoint: "https://demo-project.preview.veryfront.org/api/ag-ui",
          config: { eval_id: "eval:parent-required" },
        },
        { "x-token": "runtime-token" },
        "https://veryfront.org",
      );
      const result = await withMockFetch(async () => {
        requests++;
        return Response.json({ id: "77777777-7777-4777-8777-777777777777" }, { status: 202 });
      }, () =>
        handler.handle(signed.request, {
          ...createCtx(signed.publicKeyPem),
          projectId: "55555555-5555-4555-8555-555555555555",
        }));
      assertExists(result.response);
      const payload = await result.response.json();
      assertEquals(payload.success, false);
      assertEquals(requests, 0);
    });
  }

  it("preserves environment and preview targets for durable eval runs", async () => {
    const requests: Array<
      {
        method: string;
        pathname: string;
        body: Record<string, unknown> | null;
        idempotencyKey: string | null;
      }
    > = [];
    const environmentId = "33333333-3333-4333-8333-333333333333";
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      findEvalById: async (target) =>
        target === "eval:deep-research"
          ? {
            id: "eval:deep-research",
            name: "Deep research quality",
            filePath: "evals/deep-research.eval.ts",
            exportName: "default",
            definition: evalAgent({
              id: "eval:deep-research",
              target: "agent:researcher",
              dataset: datasets.inline([{ id: "q1", input: "France capital?" }]),
              metrics: [metrics.answer.contains({ text: "Paris" }).gate()],
            }),
          }
          : null,
      runEval: runEvalDefinition,
      createEvalAgentAdapter: (config) =>
        createAgentServiceEvalAdapter({ ...config, requestTimeoutMs: 250 }),
    }));
    const execute = async (body: Record<string, unknown>) => {
      const runId = String(body.runId);
      const { request, publicKeyPem } = await signedRequest(
        `/api/control-plane/runs/${runId}/execute`,
        body,
        { "x-token": "runtime-token" },
        "https://veryfront.org",
      );

      return await withEnvValue(
        "VERYFRONT_API_BASE_URL",
        "https://api.example.test/",
        () =>
          withMockFetch(
            async (input, init) => {
              const url = new URL(String(input));
              const method = observeFetchRequestInit(init).method ?? "GET";
              const requestBody = requestJsonBody(init);
              requests.push({
                method,
                pathname: url.pathname,
                body: requestBody,
                idempotencyKey: new Headers(observeFetchRequestInit(init).headers).get(
                  "Idempotency-Key",
                ),
              });

              if (method === "POST" && url.pathname.endsWith("/runs")) {
                const publicId = "77777777-7777-4777-8777-777777777777";
                return Response.json({
                  id: publicId,
                }, { status: 202 });
              }

              if (method === "GET" && url.pathname.endsWith("/stream")) {
                return new Response(
                  [
                    ...[
                      { type: "RUN_STARTED", runId: "eval-child-run" },
                      { type: "TEXT_MESSAGE_CONTENT", messageId: "answer", delta: "Paris" },
                      { type: "RUN_FINISHED", runId: "eval-child-run" },
                    ].map((payload, index) =>
                      `id: ${index + 1}\nevent: ${payload.type}\ndata: ${
                        JSON.stringify({
                          event_id: index + 1,
                          event_type: payload.type,
                          payload,
                          is_error: false,
                          created_at: "2026-10-04T20:00:00.000Z",
                        })
                      }\n\n`
                    ),
                  ].join(""),
                  { headers: { "content-type": "text/event-stream" } },
                );
              }

              return new Response("not found", { status: 404 });
            },
            () =>
              handler.handle(request, {
                ...createCtx(publicKeyPem),
                projectId: "55555555-5555-4555-8555-555555555555",
              }),
          ),
      );
    };
    const body = {
      runId: "run_eval_durable_env_agent",
      canonicalRunId: "88888888-8888-4888-8888-888888888888",
      kind: "task",
      target: "task:eval",
      projectId: "55555555-5555-4555-8555-555555555555",
      runtimeAgUiEndpoint: "https://demo-project.preview.veryfront.org/api/ag-ui",
      runtimeTargetKind: "environment",
      runtimeTargetEnvironmentId: environmentId,
      config: { eval_id: "eval:deep-research", model: "model-override-1", max_steps: 3 },
    };
    const result = await execute(body);

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    const payload = await result.response.json();
    assertEquals(payload.success, true);

    assertEquals(requests.length, 2);
    const agentInput = requests[0]?.body?.config as Record<string, unknown>;
    assertEquals(requests[0]?.body?.execution, {
      runtime: { type: "environment", id: environmentId },
    });
    assertEquals(agentInput.forwarded_props, {
      prompt: "France capital?",
      model: "model-override-1",
      runtimeOverrides: {
        maxSteps: 3,
      },
      veryfront: {
        agentId: "researcher",
        projectId: "55555555-5555-4555-8555-555555555555",
        model: "model-override-1",
        runtimeOverrides: {
          maxSteps: 3,
        },
      },
    });

    requests.length = 0;
    const branchId = "44444444-4444-4444-8444-444444444444";
    const previewResult = await execute({
      ...body,
      runId: "66666666-6666-4666-8666-666666666668",
      runtimeTargetKind: "preview_branch",
      runtimeTargetEnvironmentId: undefined,
      runtimeTargetBranchId: branchId,
    });

    assertExists(previewResult.response);
    assertEquals(previewResult.response.status, 200);
    const previewInput = requests[0]?.body?.config as Record<string, unknown>;
    assertEquals(requests[0]?.body?.execution, {
      runtime: { type: "preview_branch", id: branchId },
    });
    assertEquals(previewInput.forwarded_props, agentInput.forwarded_props);
  });

  /** Execute a one-example durable project-run eval and return the durable run config. */
  async function executeDurableContextEval(
    environmentContext: string,
  ): Promise<Record<string, unknown>> {
    const requests: Array<{ pathname: string; body: Record<string, unknown> | null }> = [];
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      findEvalById: async (target) =>
        target === "eval:context"
          ? {
            id: "eval:context",
            name: "Studio context",
            filePath: "evals/context.eval.ts",
            exportName: "default",
            definition: evalAgent({
              id: "eval:context",
              target: "agent:researcher",
              environmentContext,
              dataset: datasets.inline([{ id: "q1", input: "France capital?" }]),
            }),
          }
          : null,
      runEval: runEvalDefinition,
      createEvalAgentAdapter: (config) =>
        createAgentServiceEvalAdapter({ ...config, requestTimeoutMs: 250 }),
    }));
    const body = {
      runId: "run_eval_durable_context",
      canonicalRunId: "88888888-8888-4888-8888-888888888888",
      kind: "task",
      target: "task:eval",
      projectId: "55555555-5555-4555-8555-555555555555",
      runtimeAgUiEndpoint: "https://demo-project.preview.veryfront.org/api/ag-ui",
      config: { eval_id: "eval:context" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_durable_context/execute",
      body,
      { "x-token": "runtime-token" },
      "https://veryfront.org",
    );
    await withEnvValue(
      "VERYFRONT_API_BASE_URL",
      "https://api.example.test/",
      () =>
        withMockFetch(
          async (input, init) => {
            const url = new URL(String(input));
            const method = observeFetchRequestInit(init).method ?? "GET";
            requests.push({ pathname: url.pathname, body: requestJsonBody(init) });
            if (method === "POST" && url.pathname.endsWith("/runs")) {
              return Response.json({ id: "77777777-7777-4777-8777-777777777777" }, {
                status: 202,
              });
            }
            if (method === "GET" && url.pathname.endsWith("/stream")) {
              return new Response(
                [
                  { type: "RUN_STARTED", runId: "eval-child-run" },
                  { type: "RUN_FINISHED", runId: "eval-child-run" },
                ].map((payload, index) =>
                  `id: ${index + 1}\nevent: ${payload.type}\ndata: ${
                    JSON.stringify({
                      event_id: index + 1,
                      event_type: payload.type,
                      payload,
                      is_error: false,
                      created_at: "2026-10-04T20:00:00.000Z",
                    })
                  }\n\n`
                ).join(""),
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            return new Response("not found", { status: 404 });
          },
          () =>
            handler.handle(request, {
              ...createCtx(publicKeyPem),
              projectId: "55555555-5555-4555-8555-555555555555",
            }),
        ),
    );

    const config = requests[0]?.body?.config;
    assertExists(config);
    return config as Record<string, unknown>;
  }

  it("sends the eval environment context as the durable run's studio_context item", async () => {
    const config = await executeDurableContextEval("active tab: app/page.tsx");

    assertEquals(config.context, [
      {
        type: "json",
        title: "studio_context",
        data: { environmentContext: "active tab: app/page.tsx" },
      },
    ]);
    // The durable runtime replaces the agent's configured context with this value.
    assertEquals(
      (config.forwarded_props as { veryfront?: Record<string, unknown> }).veryfront
        ?.environmentContext,
      "active tab: app/page.tsx",
    );
  });

  it("forwards an environment context too large for a context item without the item", async () => {
    // Run admission caps each JSON context item at 16 KB; forwarded props allow 192 KB.
    const environmentContext = `<studio_tabs>\n${"a".repeat(20_000)}\n</studio_tabs>`;
    const config = await executeDurableContextEval(environmentContext);

    assertEquals(config.context, []);
    assertEquals(
      (config.forwarded_props as { veryfront?: Record<string, unknown> }).veryfront
        ?.environmentContext,
      environmentContext,
    );
  });

  it("forwards managed AG-UI endpoint host context when localizing from a generic control-plane host", async () => {
    let receivedEndpoint: string | undefined;
    let receivedForwardedHost: unknown;
    let receivedForwardedProto: unknown;
    let receivedEnvironment: unknown;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      createEvalAgentAdapter: (config) => {
        receivedEndpoint = config.endpoint;
        receivedForwardedHost = config.forwardedHost;
        receivedForwardedProto = config.forwardedProto;
        receivedEnvironment = config.environment;
        return async () => ({ text: "Paris" });
      },
    }));
    const body = {
      runId: "run_eval_generic_control_host",
      canonicalRunId: "88888888-8888-4888-8888-888888888888",
      kind: "task",
      target: "task:eval",
      projectId: "proj-1",
      runtimeAgUiEndpoint: "https://demo-project.preview.veryfront.org/api/ag-ui",
      config: { eval_id: "eval:deep-research" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_generic_control_host/execute",
      body,
      {
        "x-token": "runtime-token",
        "x-forwarded-host": "veryfront.org",
        "x-forwarded-proto": "https",
      },
      "https://veryfront.org",
    );

    const result = await withEnvValue(
      "PORT",
      "4311",
      () => handler.handle(request, createCtx(publicKeyPem)),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(receivedEndpoint, "http://127.0.0.1:4311/api/ag-ui");
    assertEquals(receivedForwardedHost, "demo-project.preview.veryfront.org");
    assertEquals(receivedForwardedProto, "https");
    assertEquals(receivedEnvironment, "preview");
  });

  it("preserves non-sibling eval AG-UI endpoints", async () => {
    let receivedEndpoint: string | undefined;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      createEvalAgentAdapter: (config) => {
        receivedEndpoint = config.endpoint;
        return async () => ({ text: "Paris" });
      },
    }));
    const body = {
      runId: "run_eval_custom_endpoint",
      kind: "task",
      target: "task:eval",
      projectId: "proj-1",
      runtimeAgUiEndpoint: "https://agent-service.example.com/api/ag-ui",
      config: { eval_id: "eval:deep-research" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_custom_endpoint/execute",
      body,
      { "x-token": "runtime-token" },
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(receivedEndpoint, "https://agent-service.example.com/api/ag-ui");
  });

  it("uses local AG-UI endpoints for managed preview URLs when control-plane requests use an internal runtime host", async () => {
    let receivedEndpoint: string | undefined;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      createEvalAgentAdapter: (config) => {
        receivedEndpoint = config.endpoint;
        return async () => ({ text: "Paris" });
      },
    }));
    const body = {
      runId: "run_eval_internal_host",
      canonicalRunId: "88888888-8888-4888-8888-888888888888",
      kind: "task",
      target: "task:eval",
      projectId: "proj-1",
      runtimeAgUiEndpoint: "https://demo-project.preview.veryfront.org/api/ag-ui",
      config: { eval_id: "eval:deep-research" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_internal_host/execute",
      body,
      { "x-token": "runtime-token" },
      "http://veryfront-server",
    );

    const result = await withEnvValue(
      "PORT",
      "4311",
      () => handler.handle(request, createCtx(publicKeyPem)),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(receivedEndpoint, "http://127.0.0.1:4311/api/ag-ui");
  });

  it("marks eval execution unsuccessful when records contain adapter failures", async () => {
    const report: EvalReport = {
      kind: "eval-report",
      runId: "run_eval_failed_adapter",
      definitionId: "eval:deep-research",
      targetKind: "agent",
      target: "agent:researcher",
      startedAt: "2026-06-20T10:00:00.000Z",
      endedAt: "2026-06-20T10:00:01.000Z",
      summary: { records: 1, passed: 1, failed: 0, passRate: 1, metrics: [] },
      records: [{
        id: "q1:1",
        evalId: "eval:deep-research",
        exampleId: "q1",
        repetition: 1,
        input: "France capital?",
        output: { text: "" },
        metadata: {},
        trace: { events: [], toolCalls: [] },
        usage: {},
        durationMs: 10,
        completed: false,
        error: "AG-UI request failed",
        metrics: [],
        checks: [],
      }],
    };
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      runEval: async () => report,
    }));
    const body = {
      runId: "run_eval_failed_adapter",
      kind: "task",
      target: "task:eval",
      projectId: "proj-1",
      config: { eval_id: "eval:deep-research" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_failed_adapter/execute",
      body,
      { "x-token": "runtime-token" },
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(await result.response.json(), {
      success: false,
      result: report.summary,
      error: "1 eval record failed",
      artifacts: [
        await expectedReportArtifact(
          report,
          "evals/reports/deep-research/run_eval_failed_adapter.json",
          "evals/reports/default.json",
        ),
      ],
      logs: null,
      duration_ms: 0,
    });
  });

  it("discovers project agents and tools before starting workflow agent steps", async () => {
    const order: string[] = [];
    let hasAgentRegistry = false;
    let hasToolRegistry = false;
    let hasOwnedAgentNode = false;
    let retainsStopEvidence = false;
    const handler = new ProjectRunExecuteHandler(createDeps({
      ensureProjectDiscovery: async () => {
        order.push("discover");
        return createEmptyDiscoveryResult();
      },
      createWorkflowClient: (config) => {
        hasAgentRegistry = typeof config?.executor?.stepExecutor?.agentRegistry?.get ===
          "function";
        hasToolRegistry = typeof config?.executor?.stepExecutor?.toolRegistry?.get ===
          "function";
        hasOwnedAgentNode = typeof config?.executor?.stepExecutor?.runAgentNode === "function";
        retainsStopEvidence = config?.executor?.retainExecutionStopEvidence === true;
        order.push("create-client");
        return {
          register: () => {},
          start: async (
            _workflowId: string,
            _input: unknown,
            options?: { runId?: string },
          ) => {
            order.push("start");
            return { runId: options?.runId ?? "workflow-run" };
          },
          getRun: async () => ({
            status: "completed",
            output: { agent: "ok" },
          }),
          cancel: async () => {},
          destroy: async () => {},
        };
      },
    }));
    const body = {
      runId: "run_workflow_agent_1",
      kind: "workflow",
      target: "workflow:publish",
      projectId: "proj-1",
      input: { release: "v1" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_workflow_agent_1/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(await result.response.json(), {
      success: true,
      result: { agent: "ok" },
      duration_ms: 0,
      logs: null,
    });
    assertEquals(hasAgentRegistry, true);
    assertEquals(hasToolRegistry, true);
    assertEquals(hasOwnedAgentNode, true, "canonical child ownership wraps the local agent node");
    assertEquals(retainsStopEvidence, true, "the per-request client acknowledges stops (#2365)");
    assertEquals(order, ["discover", "create-client", "start"]);
  });

  it("scopes the workflow client to the verified project and runtime target", async () => {
    let clientScope: {
      projectId: string;
      runtimeTargetKind?: string;
      runtimeTargetEnvironmentId?: string | null;
      runtimeTargetBranchId?: string | null;
    } | undefined;
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: (_config, options) => {
        clientScope = options;
        return {
          register: () => {},
          start: async (
            _workflowId: string,
            _input: unknown,
            startOptions?: { runId?: string },
          ) => ({ runId: startOptions?.runId ?? "workflow-run" }),
          getRun: async () => ({
            status: "completed",
            output: { deployed: true },
          }),
          cancel: async () => {},
          destroy: async () => {},
        };
      },
    }));
    const body = {
      runId: "run_workflow_scope_1",
      kind: "workflow",
      target: "workflow:publish",
      projectId: "proj-1",
      runtimeTargetKind: "environment",
      runtimeTargetEnvironmentId: "env-1",
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_workflow_scope_1/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals((await result.response.json()).success, true);
    assertEquals(clientScope, {
      projectId: "proj-1",
      runtimeTargetKind: "environment",
      runtimeTargetEnvironmentId: "env-1",
      runtimeTargetBranchId: undefined,
    });
  });

  it("fails a workflow run whose input fails its inputSchema with INPUT_VALIDATION_FAILED (#2091)", async () => {
    let executions = 0;
    const definition = workflow({
      id: "publish",
      inputSchema: defineSchema((v) => v.object({ release: v.string() }))(),
      steps: [
        step("side-effect", {
          tool: tool({
            id: "side-effect",
            description: "Must not run",
            inputSchema: defineSchema((v) => v.object({}).passthrough())(),
            execute: () => {
              executions++;
              return Promise.resolve({});
            },
          }),
        }),
      ],
    }).definition as unknown as WorkflowDefinition;
    const handler = new ProjectRunExecuteHandler(createDeps({
      findWorkflowById: async () => ({
        id: "publish",
        filePath: "workflows/publish.ts",
        exportName: "default",
        definition,
      }),
      createWorkflowClient: () => createWorkflowClient(),
    }));
    const body = {
      runId: "run_workflow_invalid_input_1",
      kind: "workflow",
      target: "workflow:publish",
      projectId: "proj-1",
      input: { release: 1 },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_workflow_invalid_input_1/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    const response = await result.response.json();
    assertEquals(response.success, false);
    assertEquals(response.error_code, "INPUT_VALIDATION_FAILED");
    assertEquals(response.error_detail.errors.length, 1);
    assertEquals(response.error_detail.errors[0].path, "/release");
    assertStringIncludes(response.error, "/release");
    assertEquals(executions, 0);
  });

  it("#2176 reports nested input validation code and paths without executing child steps", async () => {
    let executions = 0;
    const child = workflow({
      id: "number-child",
      inputSchema: defineSchema((v) => v.object({ n: v.number() }))(),
      steps: [step("child-side-effect", {
        tool: tool({
          id: "child-side-effect",
          description: "Record child execution",
          inputSchema: defineSchema((v) => v.object({}).passthrough())(),
          execute: () => {
            executions++;
            return Promise.resolve({});
          },
        }),
      })],
    });
    const definition = workflow({
      id: "nested-number-parent",
      steps: [subWorkflow("nested", {
        workflow: child.definition as unknown as WorkflowDefinition,
        input: { n: "x" },
      })],
    }).definition as unknown as WorkflowDefinition;
    const handler = new ProjectRunExecuteHandler(createDeps({
      findWorkflowById: async () => ({
        id: definition.id,
        filePath: "workflows/nested-number-parent.ts",
        exportName: "default",
        definition,
      }),
      createWorkflowClient: () => createWorkflowClient(),
    }));
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_workflow_nested_invalid/execute",
      {
        runId: "run_workflow_nested_invalid",
        kind: "workflow",
        target: "workflow:nested-number-parent",
        projectId: "proj-1",
      },
    );
    const result = await handler.handle(request, createCtx(publicKeyPem));
    assertExists(result.response);
    const response = await result.response.json();
    assertEquals(response.success, false);
    assertEquals(response.error_code, "INPUT_VALIDATION_FAILED");
    assertEquals(response.error_detail.errors.map((error: { path: string }) => error.path), ["/n"]);
    assertEquals(executions, 0);
  });

  it("reports workflow output schema failures with structured validation errors (#2174)", async () => {
    const definition = workflow({
      id: "invalid-output",
      steps: [
        step("n", {
          tool: tool({
            id: "invalid-number",
            description: "Return an invalid number",
            inputSchema: defineSchema((v) => v.object({}).passthrough())(),
            execute: () => Promise.resolve("x"),
          }),
        }),
      ],
      outputSchema: defineSchema((v) => v.object({ n: v.number() }))(),
      output: (context) => ({ n: context.n }),
    }).definition as unknown as WorkflowDefinition;
    const handler = new ProjectRunExecuteHandler(createDeps({
      findWorkflowById: async () => ({
        id: "invalid-output",
        filePath: "workflows/invalid-output.ts",
        exportName: "default",
        definition,
      }),
      createWorkflowClient: () => createWorkflowClient(),
    }));
    const body = {
      runId: "run_workflow_invalid_output_1",
      kind: "workflow",
      target: "workflow:invalid-output",
      projectId: "proj-1",
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_workflow_invalid_output_1/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    const response = await result.response.json();
    assertEquals(response.success, false);
    assertEquals(response.result, undefined);
    assertEquals(response.error_code, "OUTPUT_VALIDATION_FAILED");
    assertEquals(response.error_detail, {
      errors: [{ path: "/n", message: "Invalid input: expected number, received string" }],
    });
    assertStringIncludes(response.error, "/n");
  });

  it("reports nested default output schema failures with structured validation errors (#2215)", async () => {
    const definition = workflow({
      id: "parent-invalid-nested-output",
      steps: [subWorkflow("child", {
        workflow: {
          id: "invalid-nested-output",
          outputSchema: defineSchema((v) => v.object({ n: v.number() }))(),
          steps: [
            step("n", {
              tool: tool({
                id: "invalid-nested-number",
                description: "Return an invalid nested number",
                inputSchema: defineSchema((v) => v.object({}).passthrough())(),
                execute: () => Promise.resolve("x"),
              }),
            }),
          ],
        },
      })],
    }).definition as unknown as WorkflowDefinition;
    const handler = new ProjectRunExecuteHandler(createDeps({
      findWorkflowById: async () => ({
        id: "parent-invalid-nested-output",
        filePath: "workflows/parent-invalid-nested-output.ts",
        exportName: "default",
        definition,
      }),
      createWorkflowClient: () => createWorkflowClient(),
    }));
    const body = {
      runId: "run_workflow_invalid_nested_output_1",
      kind: "workflow",
      target: "workflow:parent-invalid-nested-output",
      projectId: "proj-1",
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_workflow_invalid_nested_output_1/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    const response = await result.response.json();
    assertEquals(response.success, false);
    assertEquals(response.result, undefined);
    assertEquals(response.error_code, "OUTPUT_VALIDATION_FAILED");
    assertEquals(response.error_detail, {
      errors: [{ path: "/n", message: "Invalid input: expected number, received string" }],
    });
    assertStringIncludes(response.error, "/n");
  });

  it("#2108 returns the declared workflow input and output schema identities on the wire", async () => {
    const inputSchema = defineSchema((v) => v.object({ ticketText: v.string() }))();
    const outputSchema = defineSchema((v) =>
      v.object({ category: v.string(), confidence: v.number() })
    )();
    const definition = {
      id: "classify-ticket-flow",
      inputSchema,
      outputSchema,
      steps: [],
    } as unknown as WorkflowDefinition;
    const handler = new ProjectRunExecuteHandler(createDeps({
      findWorkflowById: async () => ({
        id: "classify-ticket-flow",
        filePath: "workflows/classify-ticket-flow.ts",
        exportName: "default",
        definition,
      }),
      createWorkflowClient: () => ({
        register: () => {},
        start: async (_workflowId: string, _input: unknown, options?: { runId?: string }) => ({
          runId: options?.runId ?? "workflow-run",
        }),
        getRun: async () => ({
          status: "completed",
          output: { category: "billing", confidence: 0.9 },
        }),
        cancel: async () => {},
        destroy: async () => {},
      }),
    }));
    const body = {
      runId: "run_workflow_schema_identity",
      kind: "workflow",
      target: "workflow:classify-ticket-flow",
      projectId: "proj-1",
      input: { ticketText: "I was charged twice" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_workflow_schema_identity/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, true);
    assertEquals(payload.input_schema_sha256, await schemaIdentitySha256(inputSchema));
    assertEquals(payload.output_schema_sha256, await schemaIdentitySha256(outputSchema));
    assertMatch(payload.input_schema_sha256, /^[0-9a-f]{64}$/);
    assertMatch(payload.output_schema_sha256, /^[0-9a-f]{64}$/);
    assertEquals("schema_violation" in payload, false);
  });

  it("#2108 reports the workflow input schema identity with INPUT_VALIDATION_FAILED", async () => {
    const inputSchema = defineSchema((v) => v.object({ release: v.string() }))();
    const definition = workflow({
      id: "publish",
      inputSchema,
      steps: [step("noop", {
        tool: tool({
          id: "noop",
          description: "Must not run",
          inputSchema: defineSchema((v) => v.object({}).passthrough())(),
          execute: () => Promise.resolve({}),
        }),
      })],
    }).definition as unknown as WorkflowDefinition;
    const handler = new ProjectRunExecuteHandler(createDeps({
      findWorkflowById: async () => ({
        id: "publish",
        filePath: "workflows/publish.ts",
        exportName: "default",
        definition,
      }),
      createWorkflowClient: () => createWorkflowClient(),
    }));
    const body = {
      runId: "run_workflow_identity_invalid_input",
      kind: "workflow",
      target: "workflow:publish",
      projectId: "proj-1",
      input: { release: 1 },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_workflow_identity_invalid_input/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.error_code, "INPUT_VALIDATION_FAILED");
    assertEquals(result.response.headers.get("x-veryfront-runtime-id"), null);
    assertEquals(payload.input_schema_sha256, await schemaIdentitySha256(inputSchema));
    // No outputSchema is declared, so the field is omitted as on a schema-less task.
    assertEquals("output_schema_sha256" in payload, false);
  });

  it("#2108 keeps the workflow schema identities when execution throws after discovery", async () => {
    const inputSchema = defineSchema((v) => v.object({ ticketText: v.string() }))();
    const outputSchema = defineSchema((v) => v.object({ category: v.string() }))();
    const handler = new ProjectRunExecuteHandler(createDeps({
      findWorkflowById: async () => ({
        id: "classify-ticket-flow",
        filePath: "workflows/classify-ticket-flow.ts",
        exportName: "default",
        definition: {
          id: "classify-ticket-flow",
          inputSchema,
          outputSchema,
          steps: [],
        } as unknown as WorkflowDefinition,
      }),
      createWorkflowClient: () => Promise.reject(new Error("workflow backend unavailable")),
    }));
    const body = {
      runId: "run_workflow_identity_throws",
      kind: "workflow",
      target: "workflow:classify-ticket-flow",
      projectId: "proj-1",
      input: { ticketText: "I was charged twice" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_workflow_identity_throws/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, false);
    assertEquals(payload.error, "workflow backend unavailable");
    assertEquals(payload.input_schema_sha256, await schemaIdentitySha256(inputSchema));
    assertEquals(payload.output_schema_sha256, await schemaIdentitySha256(outputSchema));
  });

  function publishWorkflow(): DiscoveredWorkflow {
    const definition = workflow({
      id: "publish",
      inputSchema: defineSchema((v) => v.object({ release: v.string() }))(),
      steps: [
        step("noop", {
          tool: tool({
            id: "noop",
            description: "Does nothing",
            inputSchema: defineSchema((v) => v.object({}).passthrough())(),
            execute: () => Promise.resolve({}),
          }),
        }),
      ],
    }).definition as unknown as WorkflowDefinition;
    return { id: "publish", filePath: "workflows/publish.ts", exportName: "default", definition };
  }

  it("answers a workflow run whose client cleanup never settles (#2109)", async () => {
    let destroyCalls = 0;
    const client = createWorkflowClient();
    const releaseClient = client.destroy.bind(client);
    const handler = new ProjectRunExecuteHandler(createDeps({
      findWorkflowById: async () => publishWorkflow(),
      // Durable Redis cleanup can wait forever for a reply that never comes.
      createWorkflowClient: () =>
        Object.assign(client, {
          destroy: () => {
            destroyCalls++;
            return new Promise<void>(() => {});
          },
        }),
      workflowClientDestroyTimeoutMs: 5,
    }));
    const body = {
      runId: "run_workflow_cleanup_hang_1",
      kind: "workflow",
      target: "workflow:publish",
      projectId: "proj-1",
      input: { release: 1 },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_workflow_cleanup_hang_1/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    const response = await result.response.json();
    assertEquals(response.success, false);
    assertEquals(response.error_code, "INPUT_VALIDATION_FAILED");
    assertEquals(response.error_detail.errors[0].path, "/release");
    assertEquals(destroyCalls, 1);
    await releaseClient();
  });

  it("answers a workflow run whose client cleanup fails (#2109)", async () => {
    const handler = new ProjectRunExecuteHandler(createDeps({
      findWorkflowById: async () => publishWorkflow(),
      createWorkflowClient: () => {
        const client = createWorkflowClient();
        const releaseClient = client.destroy.bind(client);
        return Object.assign(client, {
          destroy: async () => {
            await releaseClient();
            throw new Error("socket already closed");
          },
        });
      },
    }));
    const body = {
      runId: "run_workflow_cleanup_fail_1",
      kind: "workflow",
      target: "workflow:publish",
      projectId: "proj-1",
      input: { release: "1.0.0" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_workflow_cleanup_fail_1/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    const response = await result.response.json();
    assertEquals(response.success, true);
  });

  it("executes discovered project tool steps from control-plane workflow runs", async () => {
    await stopEsbuild();
    agentRegistry.clearAll();
    toolRegistryInternal.clearAll();

    try {
      const adapter = createMockAdapter();
      const projectDir = "/runtime-tool-workflow-project";
      await adapter.fs.writeFile(
        `${projectDir}/tools/echo-tool.ts`,
        [
          'import { tool } from "veryfront/tool";',
          "",
          "export default tool({",
          '  id: "echo_tool",',
          '  description: "Echo the provided message",',
          "  inputSchema: {",
          '    type: "object",',
          '    properties: { message: { type: "string" } },',
          '    required: ["message"],',
          "    additionalProperties: false,",
          "  },",
          '  execute: async ({ message }) => ({ message, source: "project-tool" }),',
          "});",
          "",
        ].join("\n"),
      );
      await adapter.fs.writeFile(
        `${projectDir}/workflows/remote-tool-workflow.ts`,
        [
          'import { step, workflow } from "veryfront/workflow";',
          "",
          "export default workflow({",
          '  id: "remote-tool-workflow",',
          '  description: "Run a project tool from the control-plane workflow path.",',
          "  steps: [",
          '    step("lookup", {',
          '      tool: "echo_tool",',
          '      input: { message: "hello from control plane" },',
          "    }),",
          "  ],",
          "});",
          "",
        ].join("\n"),
      );

      const handler = new ProjectRunExecuteHandler();
      const body = {
        runId: "run_workflow_project_tool_1",
        kind: "workflow",
        target: "workflow:remote-tool-workflow",
        projectId: "proj-1",
        input: { ticket: "VF-1" },
      };
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_workflow_project_tool_1/execute",
        body,
        { "x-token": "runtime-token" },
      );
      adapter.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", publicKeyPem);
      const ctx = {
        ...createCtx(publicKeyPem),
        adapter,
        projectDir,
        config: {},
        proxyToken: "runtime-token",
        requestContext: {
          token: "runtime-token",
          slug: "demo-project",
          branch: "main",
          mode: "preview" as const,
        },
        resolvedEnvironment: "preview",
        allowHostProjectCodeExecution: true,
      } as HandlerContext;

      const result = await runWithExactSourceIntegrationPolicy(
        normalizeSourceIntegrationPolicy(undefined),
        () =>
          runWithRequestContext(
            {
              projectSlug: "demo-project",
              projectId: "proj-1",
              token: "runtime-token",
              productionMode: false,
              branch: "main",
            },
            () => handler.handle(request, ctx),
          ),
      );

      assertExists(result.response);
      assertEquals(result.response.status, 200);
      const response = await result.response.json();
      assertEquals(response.success, true, response.error ?? undefined);
      assertEquals(response.result, {
        lookup: {
          message: "hello from control plane",
          source: "project-tool",
        },
      });
      assertEquals(response.logs, null);
      assertEquals(typeof response.duration_ms, "number");
      assertEquals(response.duration_ms >= 0, true);
      assertEquals(response.error, undefined);
      assertEquals(response.artifacts, undefined);
    } finally {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      await stopEsbuild();
    }
  });

  it("waits for async workflow finalization before destroying the workflow client", async () => {
    const order: string[] = [];
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => ({
        register: () => {},
        start: async (_workflowId: string, _input: unknown, options?: { runId?: string }) => ({
          runId: options?.runId ?? "workflow-run",
          settled: async () => {
            order.push("settled");
          },
        }),
        getRun: async () => ({
          status: "failed",
          error: { message: "step failed" },
        }),
        cancel: async () => {},
        destroy: async () => {
          order.push("destroy");
        },
      }),
    }));
    const body = {
      runId: "run_workflow_failed_1",
      kind: "workflow",
      target: "workflow:publish",
      projectId: "proj-1",
      input: { release: "v1" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_workflow_failed_1/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(await result.response.json(), {
      success: false,
      error: "step failed",
      logs: null,
      duration_ms: 0,
    });
    assertEquals(order, ["settled", "destroy"]);
  });

  // A durable pause is reported as `waiting` with what it waits on and its
  // earliest deadline, and the pause payload is never sent as a result.
  it("reports a durable approval pause as waiting with its pending nodes and deadline, never as a result", async () => {
    let destroyed = false;
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => ({
        statePersistence: "durable",
        register: () => {},
        start: async (_workflowId: string, _input: unknown, options?: { runId?: string }) => ({
          runId: options?.runId ?? "workflow-run",
        }),
        getRun: async () => ({
          status: "waiting",
          output: { approvalId: "approval-1" },
          pendingApprovals: [
            {
              id: "apr_1",
              nodeId: "review",
              status: "pending",
              expiresAt: new Date("2026-09-29T21:00:00.000Z"),
            },
            { id: "apr_0", nodeId: "earlier", status: "approved" },
          ],
        }),
        getPendingEventWaits: async () => [],
        cancel: async () => {},
        destroy: async () => {
          destroyed = true;
        },
      }),
    }));
    const body = {
      runId: "run_workflow_waiting_1",
      kind: "workflow",
      target: "workflow:publish",
      projectId: "proj-1",
      input: { release: "v1" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_workflow_waiting_1/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    const waitingBody = await result.response.json();
    assertEquals({ ...waitingBody, waiting: withoutWaitId(waitingBody.waiting) }, {
      success: true,
      status: "waiting",
      waiting_reason: "approval",
      waiting: {
        pending_approvals: ["review"],
        approval_approvers: [{ node_id: "review", approvers: [] }],
        resume_at: "2026-09-29T21:00:00.000Z",
      },
      duration_ms: 0,
      logs: null,
    });
    assertEquals(destroyed, true);
  });

  it("keeps polling a run that reads waiting before its pause records are saved", async () => {
    // The runtime writes `waiting` before it saves the approvals and event
    // waits the run pauses on. A poll in between must not report a pause that
    // names no wait, or only some of several parallel waits.
    let polls = 0;
    const approvals = [{ id: "apr_1", nodeId: "review", status: "pending" }];
    const waits = [{
      id: "wait_1",
      nodeId: "invoice",
      eventName: "invoice.received",
      waitKind: "event",
    }];
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => ({
        statePersistence: "durable",
        register: () => {},
        start: async (_workflowId: string, _input: unknown, options?: { runId?: string }) => ({
          runId: options?.runId ?? "workflow-run",
        }),
        getRun: async () => ({
          status: "waiting",
          output: null,
          pendingApprovals: polls >= 1 ? approvals : [],
        }),
        getPendingEventWaits: async () => (polls >= 2 ? waits : []),
        cancel: async () => {},
        destroy: async () => {},
      }),
      sleep: async () => {
        polls++;
      },
    }));
    const runId = "run_workflow_waiting_unsaved";
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      { runId, kind: "workflow", target: "workflow:publish", projectId: "proj-1", input: {} },
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.status, "waiting");
    assertEquals(payload.waiting_reason, "approval");
    assertEquals(withoutWaitId(payload.waiting), {
      pending_approvals: ["review"],
      approval_approvers: [{ node_id: "review", approvers: [] }],
      event: "invoice.received",
      events: ["invoice.received"],
    });
    assertEquals(polls, 3);
  });

  for (
    const scenario of [
      {
        name: "an event wait reports the event and its timeout",
        waits: [{
          nodeId: "invoice",
          eventName: "invoice.received",
          waitKind: "event",
          status: "pending",
          expiresAt: "2026-09-29T22:00:00.000Z",
        }],
        waiting: {
          event: "invoice.received",
          events: ["invoice.received"],
          resume_at: "2026-09-29T22:00:00.000Z",
        },
      },
      {
        name: "a delay reports only its wake-up",
        waits: [{
          nodeId: "cool-off",
          eventName: "__veryfront_delay__",
          waitKind: "delay",
          status: "pending",
          expiresAt: new Date("2026-09-29T20:05:00.000Z"),
        }],
        waiting: { resume_at: "2026-09-29T20:05:00.000Z" },
      },
      {
        name: "an event wait without a timeout reports no deadline",
        waits: [{ nodeId: "invoice", eventName: "invoice.received", waitKind: "event" }],
        waiting: { event: "invoice.received", events: ["invoice.received"] },
      },
    ] as const
  ) {
    it(`reports a durable event pause as waiting: ${scenario.name}`, async () => {
      const handler = new ProjectRunExecuteHandler(createDeps({
        createWorkflowClient: () => ({
          statePersistence: "durable",
          register: () => {},
          start: async (_workflowId: string, _input: unknown, options?: { runId?: string }) => ({
            runId: options?.runId ?? "workflow-run",
          }),
          getRun: async () => ({
            status: "waiting",
            output: { paused: true },
            pendingApprovals: [],
          }),
          getPendingEventWaits: async () => [...scenario.waits],
          cancel: async () => {},
          destroy: async () => {},
        }),
      }));
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_workflow_event_1/execute",
        {
          runId: "run_workflow_event_1",
          kind: "workflow",
          target: "workflow:publish",
          projectId: "proj-1",
        },
      );

      const result = await handler.handle(request, createCtx(publicKeyPem));

      assertExists(result.response);
      const payload = await result.response.json();
      assertEquals(payload.status, "waiting");
      assertEquals(payload.waiting_reason, "event");
      assertEquals(withoutWaitId(payload.waiting), scenario.waiting);
      assertEquals("result" in payload, false);
    });
  }

  it("times out a workflow run that never reaches a terminal status", async () => {
    // Mirrors DEFAULT_WORKFLOW_STATUS_TIMEOUT_MS in the handler (15 minutes).
    const workflowStatusTimeoutMs = 15 * 60 * 1_000;
    let sleepCalls = 0;
    let getRunCalls = 0;
    let clock = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      // Each poll sleep advances the fake clock past the status deadline, and
      // a loop that keeps polling anyway is cut short instead of hanging.
      sleep: async () => {
        sleepCalls++;
        clock += workflowStatusTimeoutMs + 1;
        if (sleepCalls > 3) throw new Error("poll loop kept running past the deadline");
      },
      now: () => clock,
      createWorkflowClient: () => ({
        register: () => {},
        start: async (_workflowId: string, _input: unknown, options?: { runId?: string }) => ({
          runId: options?.runId ?? "workflow-run",
        }),
        getRun: async () => {
          getRunCalls++;
          return { status: "running" };
        },
        cancel: async () => {},
        destroy: async () => {},
      }),
    }));
    const body = {
      runId: "run_workflow_stuck_1",
      kind: "workflow",
      target: "workflow:publish",
      projectId: "proj-1",
      input: { release: "v1" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_workflow_stuck_1/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    const payload = await result.response.json();
    assertEquals(
      payload.success,
      false,
      "a workflow that never reaches a terminal status must time out",
    );
    assertStringIncludes(payload.error, "timed out");
    assertEquals(sleepCalls > 0, true, "the poll loop must sleep between getRun calls");
    assertEquals(getRunCalls > 1, true, "the poll loop must re-check the run after sleeping");
  });

  // A durable pause is not a completed run. The
  // response must carry the lifecycle outcome so the backend can keep the
  // canonical run `waiting` instead of mapping `success` to `completed`.
  for (
    const scenario of [
      {
        name: "approval",
        pendingApprovals: [{ id: "approval-1", nodeId: "review" }],
      },
      { name: "event", pendingApprovals: [] },
    ] as const
  ) {
    it(`reports a durable ${scenario.name} pause as waiting, not as a completed result`, async () => {
      const handler = new ProjectRunExecuteHandler(createDeps({
        createWorkflowClient: () => ({
          statePersistence: "durable",
          register: () => {},
          start: async (_workflowId: string, _input: unknown, options?: { runId?: string }) => ({
            runId: options?.runId ?? "workflow-run",
          }),
          getRun: async () => ({
            status: "waiting",
            output: { approvalId: "approval-1" },
            pendingApprovals: scenario.pendingApprovals,
          }),
          getPendingEventWaits: async () =>
            scenario.name === "event"
              ? [{ nodeId: "invoice", eventName: "invoice.received", waitKind: "event" }]
              : [],
          cancel: async () => {},
          destroy: async () => {},
        }),
      }));
      const runId = `run_workflow_waiting_outcome_${scenario.name}`;
      const { request, publicKeyPem } = await signedRequest(
        `/api/control-plane/runs/${runId}/execute`,
        {
          runId,
          kind: "workflow",
          target: "workflow:publish",
          projectId: "proj-1",
          input: { release: "v1" },
        },
      );

      const result = await handler.handle(request, createCtx(publicKeyPem));

      assertExists(result.response);
      assertEquals(result.response.status, 200);
      const payload = await result.response.json();
      assertEquals(
        payload.status,
        "waiting",
        "a paused workflow must report status waiting across the runtime/backend boundary",
      );
      assertEquals(payload.waiting_reason, scenario.name);
    });
  }

  it("refreshes approval metadata after the initial pause finishes persisting", async () => {
    let settled = false;
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => ({
        statePersistence: "durable",
        register: () => {},
        cancel: () => Promise.resolve(),
        start: (_id, _input, options) =>
          Promise.resolve({
            runId: options!.runId!,
            settled: () => {
              settled = true;
              return Promise.resolve();
            },
          }),
        getRun: () => {
          const pendingApprovals = settled ? [{ id: "approval", nodeId: "review" }] : [];
          settled = true;
          return Promise.resolve({ status: "waiting", pendingApprovals });
        },
        getPendingEventWaits: () => Promise.resolve([]),
        destroy: () => Promise.resolve(),
      }),
    }));
    const runId = "run_pending_approval_metadata";
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      {
        runId,
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
      },
    );
    const result = await handler.handle(request, createCtx(publicKeyPem));
    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.waiting_reason, "approval");
    assertEquals(payload.waiting.pending_approvals, ["review"]);
  });

  // veryfront-issue-inbox#5586: the control plane checks an approval answer before it re-queues the run.
  // It refuses data only for a node the runtime reports as declaring no responseSchema, so a schema the
  // runtime declares but cannot report is withheld as null, never left out.
  it("reports each pending approval's responseSchema, withholding one it cannot express", async () => {
    const amount = defineSchema((v) => v.object({ amount: v.number() }))();
    const optional = defineSchema((v) => v.object({ amount: v.number() }).optional())();
    const huge = defineSchema((v) => v.object({ [`k${"x".repeat(20_000)}`]: v.number() }))();
    // The runtime accepts "12" for a coerced number; the report must not say it takes numbers only.
    const coerced = defineSchema((v) => v.object({ units: v.coerce.number() }))();
    const schemas: Record<string, unknown> = {
      "approval-amount": amount,
      "approval-coerced": coerced,
      "approval-optional": optional,
      "approval-huge": huge,
      "approval-proto": optional,
    };
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => ({
        statePersistence: "durable",
        register: () => {},
        cancel: () => Promise.resolve(),
        start: (_id, _input, options) =>
          Promise.resolve({ runId: options!.runId!, settled: () => Promise.resolve() }),
        getRun: () =>
          Promise.resolve({
            status: "waiting",
            pendingApprovals: [
              { id: "approval-amount", nodeId: "manager-approval" },
              { id: "approval-coerced", nodeId: "coerced-approval" },
              { id: "approval-plain", nodeId: "legal-approval" },
              { id: "approval-optional", nodeId: "optional-approval" },
              { id: "approval-huge", nodeId: "huge-approval" },
              { id: "approval-failing", nodeId: "failing-approval" },
              // A node id the runtime allows that names an inherited setter on an ordinary object.
              { id: "approval-proto", nodeId: "__proto__" },
            ],
          }),
        getPendingEventWaits: () => Promise.resolve([]),
        getApprovalManager: () => ({
          checkExpiredApprovals: () => Promise.resolve(),
          getResponseSchema: (_runId: string, approvalId: string) =>
            approvalId === "approval-failing"
              ? Promise.reject(new Error("resolver unavailable"))
              : Promise.resolve(schemas[approvalId] as never),
        }),
        destroy: () => Promise.resolve(),
      }),
    }));
    const runId = "run_approval_response_schema";
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      { runId, kind: "workflow", target: "workflow:publish", projectId: "proj-1" },
    );
    const result = await handler.handle(request, createCtx(publicKeyPem));
    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.waiting.pending_approvals, [
      "manager-approval",
      "coerced-approval",
      "legal-approval",
      "optional-approval",
      "huge-approval",
      "failing-approval",
      "__proto__",
    ]);
    const reported = payload.waiting.approval_response_schemas;
    // legal-approval declares none, so it has no entry.
    assertEquals(Object.keys(reported).sort(), [
      "__proto__",
      "coerced-approval",
      "failing-approval",
      "huge-approval",
      "manager-approval",
      "optional-approval",
    ]);
    assertEquals(reported["manager-approval"].type, "object");
    assertEquals(reported["manager-approval"].properties.amount.type, "number");
    assertEquals(reported["manager-approval"].required, ["amount"]);
    // The runtime would strip an unknown key unseen, so the control plane refuses one.
    assertEquals(reported["manager-approval"].additionalProperties, false);
    // The input the runtime accepts: any value, marked with the type it coerces to.
    assertEquals(reported["coerced-approval"].properties.units, { "x-veryfront-coerce": "number" });
    // A coercion may accept a missing value, so the report leaves the key to the runtime.
    assertEquals(reported["coerced-approval"].required, undefined);
    // The runtime accepts no data for an optional schema; the JSON Schema cannot say so.
    assertEquals(reported["optional-approval"], null);
    assertEquals(reported["huge-approval"], null);
    // A failing resolver withholds that node's schema instead of failing the pause.
    assertEquals(reported["failing-approval"], null);
    assertEquals(Object.getOwnPropertyDescriptor(reported, "__proto__")?.value, null);
  });

  // veryfront-issue-inbox#5671: the approver's Approval card reads the step's message and payload.
  it("reports each pending approval's message and payload, withholding a payload past its bound", async () => {
    const listing = { title: "Senior Engineer", flags: ["remote"] };
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => ({
        statePersistence: "durable",
        register: () => {},
        cancel: () => Promise.resolve(),
        start: (_id, _input, options) =>
          Promise.resolve({ runId: options!.runId!, settled: () => Promise.resolve() }),
        getRun: () =>
          Promise.resolve({
            status: "waiting",
            pendingApprovals: [
              {
                id: "a1",
                nodeId: "review",
                message: "Publish this job listing?",
                payload: listing,
                approvers: ["list:finance", "role:admin"],
              },
              { id: "a2", nodeId: "huge", message: "Big", payload: { blob: "x".repeat(70_000) } },
              { id: "a3", nodeId: "__proto__", message: "Proto", payload: 1 },
              { id: "a4", nodeId: "silent" },
            ],
          }),
        getPendingEventWaits: () => Promise.resolve([]),
        getApprovalManager: () => ({
          checkExpiredApprovals: () => Promise.resolve(),
          getResponseSchema: () => Promise.resolve(undefined),
        }),
        destroy: () => Promise.resolve(),
      }),
    }));
    const runId = "run_approval_requests";
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      { runId, kind: "workflow", target: "workflow:publish", projectId: "proj-1" },
    );
    const result = await handler.handle(request, createCtx(publicKeyPem));
    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.waiting.approval_approvers, [
      { node_id: "review", approvers: ["list:finance", "role:admin"] },
      { node_id: "huge", approvers: [] },
      { node_id: "__proto__", approvers: [] },
      { node_id: "silent", approvers: [] },
    ]);
    const reported = payload.waiting.approval_requests;
    assertEquals(reported.review, { message: "Publish this job listing?", payload: listing });
    assertEquals(reported.huge, { message: "Big" });
    assertEquals(Object.getOwnPropertyDescriptor(reported, "__proto__")?.value, {
      message: "Proto",
      payload: 1,
    });
    assertEquals(Object.hasOwn(reported, "silent"), false);
  });

  it("reports an empty map when no pending approval declares a responseSchema", async () => {
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => ({
        statePersistence: "durable",
        register: () => {},
        cancel: () => Promise.resolve(),
        start: (_id, _input, options) =>
          Promise.resolve({ runId: options!.runId!, settled: () => Promise.resolve() }),
        getRun: () =>
          Promise.resolve({
            status: "waiting",
            pendingApprovals: [{ id: "approval-plain", nodeId: "legal-approval" }],
          }),
        getPendingEventWaits: () => Promise.resolve([]),
        getApprovalManager: () => ({
          checkExpiredApprovals: () => Promise.resolve(),
          getResponseSchema: () => Promise.resolve(undefined),
        }),
        destroy: () => Promise.resolve(),
      }),
    }));
    const runId = "run_approval_no_response_schema";
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      { runId, kind: "workflow", target: "workflow:publish", projectId: "proj-1" },
    );
    const result = await handler.handle(request, createCtx(publicKeyPem));
    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.waiting.approval_response_schemas, {});
  });

  it("cancels a run that advances past its pause after the request aborts", async () => {
    const controller = new AbortController();
    let status = "waiting";
    let cancellations = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => ({
        statePersistence: "durable",
        register: () => {},
        cancel: () => {
          cancellations++;
          status = "cancelled";
          return Promise.resolve();
        },
        start: (_id, _input, options) =>
          Promise.resolve({
            runId: options!.runId!,
            // The abort lands after the last poll saw the pause, and a delay
            // expires while the execution settles.
            settled: () => {
              controller.abort();
              status = "running";
              return Promise.resolve();
            },
          }),
        getRun: () =>
          Promise.resolve({
            status,
            pendingApprovals: status === "waiting" ? [{ id: "approval", nodeId: "review" }] : [],
          }),
        getPendingEventWaits: () => Promise.resolve([]),
        destroy: () => Promise.resolve(),
      }),
    }));
    const runId = "run_advanced_after_abort";
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      {
        runId,
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
      },
    );
    const result = await handler.handle(
      new Request(request, { signal: controller.signal }),
      createCtx(publicKeyPem),
    );
    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, false);
    assertEquals(payload.error, "Workflow run cancelled");
    assertEquals(cancellations, 1);
  });

  it("waits for a new pause reached during settlement to persist its records", async () => {
    let phase: "first" | "unsaved" | "saved" = "first";
    let reads = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => ({
        statePersistence: "durable",
        register: () => {},
        cancel: () => Promise.resolve(),
        start: (_id, _input, options) =>
          Promise.resolve({
            runId: options!.runId!,
            // A delay expires while the execution settles and the run pauses
            // again on a later approval whose record is not saved yet.
            settled: () => {
              phase = "unsaved";
              return Promise.resolve();
            },
          }),
        getRun: () => {
          if (phase === "unsaved" && ++reads > 1) phase = "saved";
          const pendingApprovals = phase === "first"
            ? [{ id: "approval-1", nodeId: "review" }]
            : phase === "saved"
            ? [{ id: "approval-2", nodeId: "sign-off" }]
            : [];
          return Promise.resolve({ status: "waiting", pendingApprovals });
        },
        getPendingEventWaits: () => Promise.resolve([]),
        destroy: () => Promise.resolve(),
      }),
    }));
    const runId = "run_new_pause_during_settlement";
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      {
        runId,
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
      },
    );
    const result = await handler.handle(request, createCtx(publicKeyPem));
    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.waiting_reason, "approval");
    assertEquals(payload.waiting.pending_approvals, ["sign-off"]);
  });

  // A waiting run the control plane dispatches again under the same run id is
  // continued, never started anew.
  function resumableClient(initial: Record<string, unknown>) {
    const calls: Array<[string, ...unknown[]]> = [];
    let state: Record<string, unknown> = initial;
    const settle = (next: Record<string, unknown>) => {
      state = next;
    };
    const client = {
      statePersistence: "durable" as const,
      register: () => {},
      start: (..._args: unknown[]) => {
        calls.push(["start"]);
        return Promise.reject(new Error("a resumed run must not be started again"));
      },
      getRun: () => Promise.resolve(state as { status: string }),
      getPendingEventWaits: () =>
        Promise.resolve(
          (state.eventWaits ?? []) as Array<
            { nodeId: string; eventName: string; waitKind: string }
          >,
        ),
      approve: (
        runId: string,
        approvalId: string,
        approver: string,
        comment?: string,
        data?: unknown,
      ) => {
        calls.push([
          "approve",
          runId,
          approvalId,
          approver,
          comment,
          ...(data === undefined ? [] : [data]),
        ]);
        settle({ status: "completed", output: { stage: "paid" } });
        return Promise.resolve();
      },
      reject: (runId: string, approvalId: string, approver: string, comment?: string) => {
        calls.push(["reject", runId, approvalId, approver, comment]);
        settle({ status: "failed", error: { message: "Approval rejected" } });
        return Promise.resolve();
      },
      publishEvent: (runId: string, name: string, payload?: unknown): Promise<string> => {
        calls.push(["publishEvent", runId, name, payload]);
        settle({ status: "completed", output: { invoice: payload } });
        return Promise.resolve("delivered");
      },
      retryEventDelivery: (runId: string, name: string) => {
        calls.push(["retryEventDelivery", runId, name]);
        return Promise.resolve(false);
      },
      resumeChildRuns: (...args: unknown[]) => {
        calls.push(["resumeChildRuns", ...args]);
        return Promise.resolve(true);
      },
      getApprovalManager: () => ({
        checkExpiredApprovals: () => {
          calls.push(["releaseDueWaits"]);
          settle((initial.onDeadline ?? { status: "completed" }) as Record<string, unknown>);
          return Promise.resolve();
        },
      }),
      getEventWaitManager: () => ({ checkExpiredEventWaits: () => Promise.resolve() }),
      cancel: () => Promise.resolve(),
      destroy: () => Promise.resolve(),
    };
    return { client, calls, settle };
  }

  async function executeResume(
    client: ReturnType<typeof resumableClient>["client"],
    resume: Record<string, unknown>,
    deps: Partial<ProjectRunExecuteHandlerDeps> = {},
    signal?: AbortSignal,
  ) {
    const handler = new ProjectRunExecuteHandler(
      createDeps({ createWorkflowClient: () => client, ...deps }),
    );
    const runId = "run_27714e62-7b05-466e-809e-0d8f1cdf1e62";
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      { runId, kind: "workflow", target: "workflow:publish", projectId: "proj-1", resume },
    );
    const result = await handler.handle(
      signal ? new Request(request, { signal }) : request,
      createCtx(publicKeyPem),
    );
    assertExists(result.response);
    return { status: result.response.status, payload: await result.response.json(), runId };
  }

  const waitingOnReview = {
    status: "waiting",
    pendingApprovals: [{ id: "apr_1", nodeId: "manager-review", status: "pending" }],
  };

  it("applies an approval decision to the same durable run and reports its completion", async () => {
    const { client, calls } = resumableClient(waitingOnReview);

    const { payload, runId } = await executeResume(client, {
      type: "approval",
      node_id: "manager-review",
      approved: true,
      comment: "ok",
      approver: "user:u1",
    });

    assertEquals(calls, [["approve", runId, "apr_1", "user:u1", "ok"]]);
    assertEquals(payload, { success: true, result: { stage: "paid" }, logs: null, duration_ms: 0 });
  });

  for (const cancelled of [false, true]) {
    it(`reads the actual abort state when resuming after project discovery replaces the getter (#2608, cancelled: ${cancelled})`, async () => {
      const { client, calls, settle } = resumableClient(waitingOnReview);
      client.cancel = () => {
        calls.push(["cancel"]);
        settle({ status: "cancelled" });
        return Promise.resolve();
      };
      const controller = new AbortController();
      const original = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!;
      try {
        const { payload } = await executeResume(client, {
          type: "approval",
          node_id: "manager-review",
          approved: true,
          approver: "user:u1",
        }, {
          ensureProjectDiscovery: async () => {
            Object.defineProperty(AbortSignal.prototype, "aborted", {
              ...original,
              get: () => !cancelled,
            });
            if (cancelled) controller.abort(new Error("Run cancelled"));
            return createEmptyDiscoveryResult();
          },
        }, controller.signal);
        assertEquals(payload.success, !cancelled);
        assertEquals(calls.map(([name]) => name), cancelled ? ["cancel"] : ["approve"]);
      } finally {
        Object.defineProperty(AbortSignal.prototype, "aborted", original);
      }
    });
  }

  it("forwards the structured response of an approval decision", async () => {
    const { client, calls } = resumableClient(waitingOnReview);

    const { runId } = await executeResume(client, {
      type: "approval",
      node_id: "manager-review",
      approved: true,
      approver: "user:u1",
      data: { amount: 120 },
    });

    assertEquals(calls, [["approve", runId, "apr_1", "user:u1", undefined, { amount: 120 }]]);
  });

  // veryfront-issue-inbox#5586: an answer that does not match the responseSchema must not end the run.
  it("keeps the run waiting on an approval whose answer does not match its responseSchema", async () => {
    const { client, calls } = resumableClient(waitingOnReview);
    const approve = client.approve;
    client.approve = async (runId, approvalId, approver, comment, data) => {
      if ((data as { amount?: unknown } | undefined)?.amount === "lots") {
        calls.push(["approve-refused"]);
        throw createApprovalDataMismatch(
          approvalId,
          'amount: Expected number, received "lots"',
          "invalid_type",
          [{ path: ["amount"], message: "Wrong type" }],
        );
      }
      return await approve(runId, approvalId, approver, comment, data);
    };
    const warnings: Array<{ message: string; context?: Record<string, unknown> }> = [];
    const events: Record<string, unknown>[] = [];
    const runId = "run_27714e62-7b05-466e-809e-0d8f1cdf1e62";
    const canonicalRunId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const handler = new ProjectRunExecuteHandler(
      createDeps({ createWorkflowClient: () => client }),
    );
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      {
        runId,
        canonicalRunId,
        kind: "workflow",
        target: "workflow:publish",
        projectId,
        resume: {
          type: "approval",
          node_id: "manager-review",
          approved: true,
          approver: "user:u1",
          data: { amount: "lots" },
        },
      },
      {
        "X-Veryfront-Inference-Token": "inference-token",
        "x-veryfront-run-event-token": createProjectRunEventToken({
          runId,
          projectId,
          canonicalRunId,
        }),
      },
    );
    const ctx = createCtx(publicKeyPem);
    ctx.projectId = projectId;
    const unsubscribe = __subscribeLogRecordEmitter((entry) => warnings.push(entry));
    try {
      const result = await withEnv(
        { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
        () =>
          withMockFetch((_url, init) => {
            const batch = requestJsonBody(init);
            assert(Array.isArray(batch?.events));
            events.push(...(batch.events as Record<string, unknown>[]));
            return Promise.resolve(Response.json({
              run_id: canonicalRunId,
              latest_event_id: events.length + 1,
              appended_count: batch.events.length,
            }));
          }, () => handler.handle(request, ctx)),
      );
      assertExists(result.response);
      const refused = await result.response.json();
      assertEquals(refused.success, true, JSON.stringify(refused));
      assertEquals(refused.status, "waiting");
      assertEquals(refused.waiting_reason, "approval");
      assertEquals(refused.waiting.pending_approvals, ["manager-review"]);
      // The refusal is on the run, so the approver can see why the run still waits.
      assertEquals(
        events.filter((event) => event.kind === "workflow_approval_answer_refused"),
        [{
          type: "RUNTIME_EVENT_RECORDED",
          runtime: "veryfront",
          kind: "workflow_approval_answer_refused",
          value: {
            node_id: "manager-review",
            // The validator's own message can quote the answer, so only the issue code reaches the run.
            reason: "invalid_type",
            // veryfront-issue-inbox#5601: each refused field, by its declared path.
            errors: [{ path: ["amount"], message: "Wrong type" }],
          },
        }],
      );
      const logged = warnings.find((entry) =>
        entry.message === "[project-run-execute] Approval answer refused; the approval stays open"
      );
      assertExists(logged);
      assertEquals(logged.context?.nodeId, "manager-review");
      assertEquals(logged.context?.reason, "invalid_type");
      assertEquals(Object.hasOwn(logged.context ?? {}, "errors"), false);
      assertEquals(JSON.stringify([events, warnings]).includes("lots"), false);
    } finally {
      unsubscribe();
    }

    // The approver answers again, and the run moves on.
    const { payload } = await executeResume(client, {
      type: "approval",
      node_id: "manager-review",
      approved: true,
      approver: "user:u1",
      data: { amount: 120 },
    });
    assertEquals(calls.map(([name]) => name), ["approve-refused", "approve"]);
    assertEquals(payload.success, true);
    assertEquals(payload.result, { stage: "paid" });
  });

  it("applies a rejection and reports the run as failed", async () => {
    const { client, calls } = resumableClient(waitingOnReview);

    const { payload } = await executeResume(client, {
      type: "approval",
      node_id: "manager-review",
      approved: false,
      approver: "user:u1",
    });

    assertEquals(calls.map(([name]) => name), ["reject"]);
    assertEquals(payload.success, false);
    assertEquals(payload.error, "Approval rejected");
  });

  it("delivers an event to the same durable run", async () => {
    const { client, calls } = resumableClient({
      status: "waiting",
      pendingApprovals: [],
      eventWaits: [{
        nodeId: "invoice",
        eventName: "invoice.received",
        waitKind: "event",
        status: "pending",
      }],
    });

    const { payload, runId } = await executeResume(client, {
      type: "event",
      name: "invoice.received",
      payload: { id: 7 },
    });

    assertEquals(calls, [["publishEvent", runId, "invoice.received", { id: 7 }]]);
    assertEquals(payload, {
      success: true,
      result: { invoice: { id: 7 } },
      logs: null,
      duration_ms: 0,
    });
  });

  it("releases a passed delay on a deadline dispatch and reports the next boundary", async () => {
    const { client, calls } = resumableClient({
      status: "waiting",
      pendingApprovals: [],
      eventWaits: [{
        nodeId: "cool-off",
        eventName: "__veryfront_delay__",
        waitKind: "delay",
        status: "pending",
        expiresAt: new Date(Date.now() - 1_000),
      }],
      onDeadline: { status: "completed", output: { cooled: true } },
    });

    const { payload } = await executeResume(client, { type: "deadline" });

    assertEquals(calls, [["releaseDueWaits"]]);
    assertEquals(payload, { success: true, result: { cooled: true }, logs: null, duration_ms: 0 });
  });

  it("reports an approval timeout on a deadline dispatch as a failure with the runtime's timeout error", async () => {
    const { client } = resumableClient({
      status: "waiting",
      pendingApprovals: [{
        id: "apr_1",
        nodeId: "manager-review",
        status: "pending",
        expiresAt: new Date(Date.now() - 1_000),
      }],
      onDeadline: { status: "failed", error: { message: 'Approval "apr_1" expired' } },
    });

    const { payload } = await executeResume(client, { type: "deadline" });

    assertEquals(payload.success, false);
    assertEquals(payload.error, 'Approval "apr_1" expired');
  });

  it("polls past the boundary it released while the resumed execution catches up", async () => {
    const { client, settle } = resumableClient(waitingOnReview);
    let polls = 0;
    client.approve = () => {
      // The decision is durable, but the run still reads the old boundary for
      // a few polls before the resumed execution finishes.
      return Promise.resolve();
    };
    const { payload } = await executeResume(
      client,
      { type: "approval", node_id: "manager-review", approved: true, approver: "user:u1" },
      {
        sleep: () => {
          polls++;
          if (polls === 3) settle({ status: "completed", output: { stage: "paid" } });
          return Promise.resolve();
        },
      },
    );

    assertEquals(polls, 3);
    assertEquals(payload.result, { stage: "paid" });
  });

  /** The wait_id a pause reports: a deadline dispatch with nothing due re-reports it. */
  async function reportedWaitId(parked: Record<string, unknown>): Promise<string> {
    const { client } = resumableClient({ ...parked, onDeadline: parked });
    const { payload } = await executeResume(client, { type: "deadline" });
    return payload.waiting.wait_id;
  }

  it("applies nothing when a retried decision names a boundary the run already left", async () => {
    // The first dispatch approved apr_1 and the run parked again on the same
    // node (a loop), but its response never reached the control plane.
    const parkedAgain = {
      status: "waiting",
      pendingApprovals: [{ id: "apr_2", nodeId: "manager-review", status: "pending" }],
    };
    const earlierWaitId = await reportedWaitId(waitingOnReview);
    const { client, calls } = resumableClient(parkedAgain);

    const { payload } = await executeResume(client, {
      type: "approval",
      node_id: "manager-review",
      approved: true,
      approver: "user:u1",
      wait_id: earlierWaitId,
    });

    assertEquals(calls, []);
    assertEquals(payload.status, "waiting");
    assertEquals(payload.waiting.wait_id, await reportedWaitId(parkedAgain));
    assertNotEquals(payload.waiting.wait_id, earlierWaitId);
  });

  it("does not release a later boundary when a deadline dispatch names an earlier wait", async () => {
    const earlierWaitId = await reportedWaitId({
      status: "waiting",
      pendingApprovals: [],
      eventWaits: [{
        id: "delay-1",
        nodeId: "cool-off",
        eventName: "__veryfront_delay__",
        waitKind: "delay",
        status: "pending",
      }],
    });
    const parkedAgain = {
      status: "waiting",
      pendingApprovals: [],
      eventWaits: [{
        id: "delay-2",
        nodeId: "cool-off",
        eventName: "__veryfront_delay__",
        waitKind: "delay",
        status: "pending",
        expiresAt: new Date(Date.now() - 1_000),
      }],
    };
    const { client, calls } = resumableClient(parkedAgain);

    const { payload } = await executeResume(client, {
      type: "deadline",
      wait_id: earlierWaitId,
    });

    assertEquals(calls, []);
    assertEquals(payload.status, "waiting");
    assertNotEquals(payload.waiting.wait_id, earlierWaitId);
  });

  it("polls on when a retried decision finds its approval already applied and nothing pending", async () => {
    // The first dispatch marked apr_1 approved, then died before the released
    // node finished: the run still reads waiting, with nothing pending.
    const waitId = await reportedWaitId(waitingOnReview);
    const { client, calls, settle } = resumableClient({ status: "waiting", pendingApprovals: [] });
    let polls = 0;

    const { payload } = await executeResume(client, {
      type: "approval",
      node_id: "manager-review",
      approved: true,
      approver: "user:u1",
      wait_id: waitId,
    }, {
      sleep: () => {
        polls += 1;
        settle({ status: "completed", output: { stage: "paid" } });
        return Promise.resolve();
      },
    });

    assertEquals(calls, []);
    assertEquals(polls, 1);
    assertEquals(payload.result, { stage: "paid" });
  });

  it("polls on when a retried decision finds its event already applied and nothing pending", async () => {
    // The first dispatch delivered the event, then died before the released
    // node finished: publishing it again would buffer a duplicate.
    const waitId = await reportedWaitId(waitingOnInvoice);
    const { client, calls, settle } = resumableClient({ status: "waiting", pendingApprovals: [] });
    let polls = 0;

    const { payload } = await executeResume(client, {
      type: "event",
      name: "invoice.received",
      wait_id: waitId,
    }, {
      sleep: () => {
        polls += 1;
        settle({ status: "completed", output: { stage: "paid" } });
        return Promise.resolve();
      },
    });

    assertEquals(calls, []);
    assertEquals(polls, 1);
    assertEquals(payload.result, { stage: "paid" });
  });

  it("bounds a blocked approval application and keeps its client alive until it settles", async () => {
    const { client, settle } = resumableClient(waitingOnReview);
    let finish!: () => void;
    let destroyed = false;
    const messages: string[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((entry) => messages.push(entry.message));
    client.approve = () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      });
    client.destroy = () => {
      destroyed = true;
      return Promise.reject(new Error("cleanup unavailable"));
    };
    const { payload } = await executeResume(client, {
      type: "approval",
      node_id: "manager-review",
      approved: true,
      approver: "user:u1",
    }, { workflowResumeTimeoutMs: 5 });
    // The resumed execution keeps running, so the canonical run stays waiting
    // and is dispatched again shortly to report where the run got to.
    assertEquals(payload.success, true);
    assertEquals(payload.status, "waiting");
    assertExists(payload.waiting.resume_at);
    assertEquals(destroyed, false);
    settle({ status: "completed", output: {} });
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(destroyed, true);
    assertEquals(
      messages.some((message) => message.includes("Failed to destroy workflow client")),
      true,
    );
    unsubscribe();
  });

  it("answers an active resume before the control plane's fifteen-minute request ceiling", async () => {
    using time = new FakeTime(Date.UTC(2026, 11, 30));
    const { client, settle } = resumableClient(waitingOnReview);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    client.approve = async () => {
      entered.resolve();
      await release.promise;
    };
    let answered = false;
    const pending = executeResume(client, {
      type: "approval",
      node_id: "manager-review",
      approved: true,
      approver: "user:u1",
    }).then((result) => {
      answered = true;
      return result;
    });
    await entered.promise;
    try {
      await time.tickAsync(10 * 60 * 1_000 + 1);
      await time.runMicrotasks();
      assertEquals(answered, true, "the runtime must leave five minutes for transport and cleanup");
      const { payload } = await pending;
      assertEquals(payload.status, "waiting");
      assertExists(payload.waiting.resume_at);
    } finally {
      settle({ status: "completed", output: {} });
      release.resolve();
      await time.tickAsync(5 * 60 * 1_000);
      await pending;
    }
  });

  it("does not turn a timed-out resume request into durable workflow cancellation", async () => {
    const { client, settle } = resumableClient(waitingOnReview);
    const requestController = new AbortController();
    let finish!: () => void;
    let cancelCalls = 0;
    let destroyed = false;
    client.approve = () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      });
    client.cancel = () => {
      cancelCalls += 1;
      return Promise.resolve();
    };
    client.destroy = () => {
      destroyed = true;
      return Promise.resolve();
    };
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => client,
      workflowResumeTimeoutMs: 5,
      sleep: () => {
        settle({ status: "completed", output: {} });
        return Promise.resolve();
      },
    }));
    const runId = "run_27714e62-7b05-466e-809e-0d8f1cdf1e62";
    const signed = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      {
        runId,
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
        resume: {
          type: "approval",
          node_id: "manager-review",
          approved: true,
          approver: "user:u1",
        },
      },
    );
    const request = new Request(signed.request, { signal: requestController.signal });

    const result = await handler.handle(request, createCtx(signed.publicKeyPem));
    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.status, "waiting");

    requestController.abort(new Error("request closed after timeout response"));
    settle({ status: "running" });
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));

    assertEquals(cancelCalls, 0);
    assertEquals(destroyed, true);
  });

  it("does not cancel durable execution when a timed-out resume request disconnects", async () => {
    const { client } = resumableClient(waitingOnReview);
    let finish!: () => void;
    let destroyed = false;
    let cancelled = false;
    const controller = new AbortController();
    client.cancel = () => {
      cancelled = true;
      return Promise.resolve();
    };
    client.approve = () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      });
    client.destroy = () => {
      destroyed = true;
      return Promise.resolve();
    };
    const { payload } = await executeResume(
      client,
      {
        type: "approval",
        node_id: "manager-review",
        approved: true,
        approver: "user:u1",
      },
      { workflowResumeTimeoutMs: 5 },
      controller.signal,
    );
    assertEquals(payload.success, true);
    assertEquals(payload.status, "waiting");
    assertEquals(destroyed, false);
    controller.abort();
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(destroyed, true);
    assertEquals(cancelled, false);
  });

  it("cancels durable execution immediately while an approval decision is pending", async () => {
    const { client } = resumableClient(waitingOnReview);
    let finish!: () => void;
    let destroyed = false;
    let cancelled = false;
    let cancellations = 0;
    const controller = new AbortController();
    client.cancel = () => {
      cancelled = true;
      cancellations++;
      if (cancellations > 1) return Promise.reject(new Error("already cancelled"));
      return Promise.resolve();
    };
    client.approve = () =>
      new Promise<void>((resolve) => {
        finish = resolve;
        controller.abort();
      });
    client.destroy = () => {
      destroyed = true;
      return Promise.resolve();
    };
    const { payload } = await executeResume(
      client,
      {
        type: "approval",
        node_id: "manager-review",
        approved: true,
        approver: "user:u1",
      },
      { workflowResumeTimeoutMs: 5 },
      controller.signal,
    );
    assertEquals(payload.success, false);
    assertEquals(payload.error, "Workflow run cancelled");
    assertEquals(destroyed, false);
    assertEquals(cancelled, true);
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(destroyed, true);
    assertEquals(cancellations, 1);
    assertEquals(cancelled, true);
  });

  it("keeps the client alive until cancellation settles after resume rejects", async () => {
    const { client } = resumableClient(waitingOnReview);
    const controller = new AbortController();
    let finishCancel!: () => void;
    let destroyed = false;
    client.cancel = () =>
      new Promise<void>((resolve) => {
        finishCancel = resolve;
      });
    client.destroy = () => {
      destroyed = true;
      return Promise.resolve();
    };
    client.approve = () => {
      controller.abort();
      return Promise.reject(new Error("resume failed"));
    };
    const { payload } = await executeResume(
      client,
      {
        type: "approval",
        node_id: "manager-review",
        approved: true,
        approver: "user:u1",
      },
      { workflowResumeTimeoutMs: 5 },
      controller.signal,
    );
    assertEquals(payload.status, "waiting");
    assertEquals(destroyed, false);
    finishCancel();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(destroyed, true);
  });

  it("cancels a persisted resume when its request aborts during discovery", async () => {
    const { client, calls } = resumableClient(waitingOnReview);
    const controller = new AbortController();
    let cancellations = 0;
    client.cancel = () => {
      cancellations++;
      return Promise.resolve();
    };
    const { payload } = await executeResume(client, {
      type: "approval",
      node_id: "manager-review",
      approved: true,
      approver: "user:u1",
    }, {
      ensureProjectDiscovery: () => {
        controller.abort();
        return Promise.resolve(createEmptyDiscoveryResult());
      },
    }, controller.signal);
    assertEquals(payload.success, false);
    assertEquals(cancellations, 1);
    assertEquals(calls, []);
  });

  it("preserves completion when request cancellation races a resumed result", async () => {
    const { client, settle } = resumableClient(waitingOnReview);
    const controller = new AbortController();
    let cancellations = 0;
    client.cancel = () => {
      cancellations++;
      return Promise.reject(new Error("already completed"));
    };
    client.approve = () => {
      settle({ status: "completed", output: { done: true } });
      controller.abort();
      return Promise.resolve();
    };
    const { payload } = await executeResume(
      client,
      {
        type: "approval",
        node_id: "manager-review",
        approved: true,
        approver: "user:u1",
      },
      {},
      controller.signal,
    );
    assertEquals(payload.result, { done: true });
    assertEquals(cancellations, 0);
  });

  it("applies a decision whose discovery outlasts the resume timeout", async () => {
    const { client, calls } = resumableClient(waitingOnReview);
    const getRun = client.getRun;
    const discovery = Promise.withResolvers<{ status: string }>();
    const destroyed = Promise.withResolvers<void>();
    client.destroy = () => {
      destroyed.resolve();
      return Promise.resolve();
    };
    let reads = 0;
    client.getRun = () => {
      reads++;
      if (reads > 1) return getRun();
      return discovery.promise;
    };
    const { payload } = await executeResume(client, {
      type: "approval",
      node_id: "manager-review",
      approved: true,
      approver: "user:u1",
    }, { workflowResumeTimeoutMs: 5 });
    assertEquals(payload.status, "waiting");
    assertEquals(calls, []);
    discovery.resolve(await getRun());
    await destroyed.promise;
    assertEquals(calls.map(([name]) => name), ["approve"]);
  });

  it("reports a completion that cancellation found when the resume times out", async () => {
    const { client, settle } = resumableClient(waitingOnReview);
    const controller = new AbortController();
    let finish!: () => void;
    let cancellations = 0;
    client.cancel = () => {
      cancellations++;
      return Promise.resolve();
    };
    client.approve = () =>
      new Promise<void>((resolve) => {
        finish = resolve;
        settle({ status: "completed", output: { done: true } });
        controller.abort();
      });
    const { payload } = await executeResume(
      client,
      {
        type: "approval",
        node_id: "manager-review",
        approved: true,
        approver: "user:u1",
      },
      { workflowResumeTimeoutMs: 5 },
      controller.signal,
    );
    finish();
    assertEquals(payload.success, true);
    assertEquals(payload.result, { done: true });
    assertEquals(cancellations, 0);
  });

  it("leaves a run to the recheck while a timed-out cancellation is unresolved", async () => {
    const { client, settle } = resumableClient(waitingOnReview);
    const controller = new AbortController();
    let finish!: () => void;
    let finishRead!: () => void;
    const getRun = client.getRun;
    client.getRun = () =>
      controller.signal.aborted
        ? new Promise((resolve) => {
          finishRead = () => resolve(getRun());
        })
        : getRun();
    client.cancel = () => Promise.resolve();
    client.approve = () =>
      new Promise<void>((resolve) => {
        finish = resolve;
        settle({ status: "completed", output: { done: true } });
        controller.abort();
      });
    const { payload } = await executeResume(
      client,
      {
        type: "approval",
        node_id: "manager-review",
        approved: true,
        approver: "user:u1",
      },
      { workflowResumeTimeoutMs: 5 },
      controller.signal,
    );
    finishRead();
    finish();
    assertEquals(payload.success, true);
    assertEquals(payload.status, "waiting");
  });

  it("applies a decision whose wait_id names the boundary the run is parked on", async () => {
    const { client, calls } = resumableClient(waitingOnReview);

    const { payload } = await executeResume(client, {
      type: "approval",
      node_id: "manager-review",
      approved: true,
      approver: "user:u1",
      wait_id: await reportedWaitId(waitingOnReview),
    });

    assertEquals(calls.map(([name]) => name), ["approve"]);
    assertEquals(payload.result, { stage: "paid" });
  });

  it("delivers the second of two parallel event waits under the wait_id of their shared pause", async () => {
    const invoiceWait = {
      id: "wait-invoice",
      nodeId: "invoice",
      eventName: "invoice.received",
      waitKind: "event",
      status: "pending",
    };
    const receiptWait = {
      id: "wait-receipt",
      nodeId: "receipt",
      eventName: "receipt.received",
      waitKind: "event",
      status: "pending",
    };
    const bothPending = {
      status: "waiting",
      pendingApprovals: [],
      eventWaits: [invoiceWait, receiptWait],
    };
    const waitId = await reportedWaitId(bothPending);
    // The first event was delivered: only the receipt wait is left.
    const { client, calls } = resumableClient({
      status: "waiting",
      pendingApprovals: [],
      eventWaits: [receiptWait],
    });

    const { payload, runId } = await executeResume(client, {
      type: "event",
      name: "receipt.received",
      payload: { id: 9 },
      wait_id: waitId,
    });

    assertEquals(calls, [["publishEvent", runId, "receipt.received", { id: 9 }]]);
    assertEquals(payload.result, { invoice: { id: 9 } });
  });

  it("does not let an old child-only wait_id release a boundary that gained another child wait", async () => {
    const state = {
      status: "waiting",
      currentNodes: ["first-children", "second-children"],
      nodeStates: {
        "first-children": {
          status: "running",
          _waitInstanceId: "wait-first",
          input: { type: "child_run", runIds: ["run_child_a"] },
        },
        "second-children": {
          status: "running",
          _waitInstanceId: "wait-second",
          input: { type: "child_run", runIds: ["run_child_b"] },
        },
      },
      pendingApprovals: [],
    };
    const { client, calls } = resumableClient(state);
    const firstHash = (await computeHash("child:wait-first:run_child_a")).slice(0, 16);

    const { payload } = await executeResume(client, {
      type: "child_run",
      wait_id: `w.${firstHash}`,
    });

    assertEquals(calls, []);
    assertEquals(payload.status, "waiting");
    assertEquals(payload.waiting_reason, "child_run");
    assertEquals(payload.waiting_on, [
      {
        kind: "run",
        run_id: "run_child_a",
        correlation: { kind: "workflow_node", id: "first-children" },
      },
      {
        kind: "run",
        run_id: "run_child_b",
        correlation: { kind: "workflow_node", id: "second-children" },
      },
    ]);
  });

  it("does not deliver an event to a later pause on the same node than the one its wait_id names", async () => {
    const earlier = {
      status: "waiting",
      pendingApprovals: [],
      eventWaits: [{
        id: "wait-1",
        nodeId: "invoice",
        eventName: "invoice.received",
        waitKind: "event",
      }],
    };
    const waitId = await reportedWaitId(earlier);
    const { client, calls } = resumableClient({
      status: "waiting",
      pendingApprovals: [],
      eventWaits: [{
        id: "wait-2",
        nodeId: "invoice",
        eventName: "invoice.received",
        waitKind: "event",
      }],
    });

    const { payload } = await executeResume(client, {
      type: "event",
      name: "invoice.received",
      wait_id: waitId,
    });

    assertEquals(calls, []);
    assertEquals(payload.status, "waiting");
  });

  it("releases nothing on a deadline dispatch at the exact expiry instant and re-reports the pause", async () => {
    const at = 1_700_000_000_000;
    const parked = {
      status: "waiting",
      pendingApprovals: [],
      eventWaits: [{
        id: "delay-1",
        nodeId: "cool-off",
        eventName: "__veryfront_delay__",
        waitKind: "delay",
        status: "pending",
        expiresAt: new Date(at),
      }],
    };
    const waitId = await reportedWaitId(parked);
    const { client } = resumableClient({ ...parked, onDeadline: parked });

    const { payload } = await executeResume(client, { type: "deadline", wait_id: waitId }, {
      now: () => at,
      sleep: () => new Promise((resolve) => setTimeout(resolve, 0)),
      workflowResumeTimeoutMs: 200,
    });

    assertEquals(payload.status, "waiting");
    assertEquals(payload.waiting.wait_id, waitId);
  });

  it("fails fast when the workflow backend cannot persist the event wait a run parked on", async () => {
    // The run parked on a `waitForEvent()` the backend saved no record for.
    const { client } = resumableClient({ status: "waiting", pendingApprovals: [] });
    let clock = 0;
    let cancelled = 0;
    const eventless = {
      ...client,
      persistsEventWaits: false,
      start: () => Promise.resolve({ runId: "run_27714e62-7b05-466e-809e-0d8f1cdf1e62" }),
      cancel: () => {
        cancelled += 1;
        return Promise.resolve();
      },
    };
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => eventless,
      now: () => clock,
      sleep: () => {
        clock += 1_000;
        return Promise.resolve();
      },
    }));
    const runId = "run_27714e62-7b05-466e-809e-0d8f1cdf1e62";
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      { runId, kind: "workflow", target: "workflow:publish", projectId: "proj-1" },
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));
    assertExists(result.response);
    const payload = await result.response.json();

    assertEquals(payload.success, false);
    assertStringIncludes(payload.error, "cannot persist event waits");
    assertEquals(cancelled, 1);
    assertEquals(clock < 60_000, true);
  });

  it("keeps polling an approval pause whose record is slow to persist on a backend without event waits", async () => {
    // The run is marked waiting on an approval node before its approval record is saved.
    let clock = 0;
    let cancelled = 0;
    const saved = {
      status: "waiting",
      currentNodes: ["sign-off"],
      nodeStates: { "sign-off": { input: { type: "approval" } } },
      pendingApprovals: [{ id: "approval-1", nodeId: "sign-off", status: "pending" }],
    };
    const { client } = resumableClient(saved);
    const eventless = {
      ...client,
      persistsEventWaits: false,
      start: () => Promise.resolve({ runId: "run_27714e62-7b05-466e-809e-0d8f1cdf1e62" }),
      getRun: () => Promise.resolve(clock < 20_000 ? { ...saved, pendingApprovals: [] } : saved),
      cancel: () => {
        cancelled += 1;
        return Promise.resolve();
      },
    };
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => eventless,
      now: () => clock,
      sleep: () => {
        clock += 1_000;
        return Promise.resolve();
      },
    }));
    const runId = "run_27714e62-7b05-466e-809e-0d8f1cdf1e62";
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      { runId, kind: "workflow", target: "workflow:publish", projectId: "proj-1" },
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));
    assertExists(result.response);
    const payload = await result.response.json();

    assertEquals(cancelled, 0);
    assertEquals(payload.status, "waiting");
    assertEquals(payload.waiting_reason, "approval");
  });

  it("reports every awaited event name when a run waits on several", async () => {
    const parked = {
      status: "waiting",
      pendingApprovals: [],
      eventWaits: [
        { nodeId: "invoice", eventName: "invoice.received", waitKind: "event" },
        { nodeId: "receipt", eventName: "receipt.received", waitKind: "event" },
        { nodeId: "cool-off", eventName: "__veryfront_delay__", waitKind: "delay" },
      ],
    };
    const { client } = resumableClient({ ...parked, onDeadline: parked });

    const { payload } = await executeResume(client, { type: "deadline" });

    assertEquals(withoutWaitId(payload.waiting), {
      event: "invoice.received",
      events: ["invoice.received", "receipt.received"],
    });
  });

  it("reports a resumed run that paused again on a new approval as waiting", async () => {
    const { client, settle } = resumableClient(waitingOnReview);
    client.approve = () => {
      settle({
        status: "waiting",
        pendingApprovals: [{ id: "apr_2", nodeId: "finance-review", status: "pending" }],
      });
      return Promise.resolve();
    };

    const { payload } = await executeResume(client, {
      type: "approval",
      node_id: "manager-review",
      approved: true,
      approver: "user:u1",
    });

    assertEquals(payload.status, "waiting");
    assertEquals(withoutWaitId(payload.waiting), {
      pending_approvals: ["finance-review"],
      approval_approvers: [{ node_id: "finance-review", approvers: [] }],
    });
  });

  it("keeps polling while the decided approval has left the pending set but the run still reads waiting", async () => {
    const { client, settle } = resumableClient(waitingOnReview);
    let polls = 0;
    client.approve = () => {
      // The approval is decided, so it is no longer pending, but the resumed
      // execution has not moved the run off `waiting` yet.
      settle({
        status: "waiting",
        pendingApprovals: [{ id: "apr_1", nodeId: "manager-review", status: "approved" }],
      });
      return Promise.resolve();
    };

    const { payload } = await executeResume(
      client,
      { type: "approval", node_id: "manager-review", approved: true, approver: "user:u1" },
      {
        sleep: () => {
          polls++;
          if (polls === 2) settle({ status: "completed", output: { stage: "paid" } });
          return Promise.resolve();
        },
      },
    );

    assertEquals(polls, 2);
    assertEquals(payload.success, true);
    assertEquals(payload.result, { stage: "paid" });
  });

  it("accepts an empty approval comment, as the control plane does", async () => {
    const { client, calls } = resumableClient(waitingOnReview);

    const { status, payload, runId } = await executeResume(client, {
      type: "approval",
      node_id: "manager-review",
      approved: true,
      comment: "",
      approver: "user:u1",
    });

    assertEquals(status, 200);
    assertEquals(calls, [["approve", runId, "apr_1", "user:u1", ""]]);
    assertEquals(payload.success, true);
  });

  const waitingOnInvoice = {
    status: "waiting",
    pendingApprovals: [],
    eventWaits: [{
      nodeId: "invoice",
      eventName: "invoice.received",
      waitKind: "event",
      status: "pending",
    }],
  };

  it("retries a failed event delivery once and fails the dispatch when it still fails, without polling", async () => {
    const { client, calls } = resumableClient(waitingOnInvoice);
    client.publishEvent = (runId: string, name: string, payload?: unknown) => {
      calls.push(["publishEvent", runId, name, payload]);
      return Promise.resolve("delivery-failed");
    };
    let polls = 0;

    const { payload, runId } = await executeResume(
      client,
      { type: "event", name: "invoice.received" },
      { sleep: () => Promise.resolve(void polls++) },
    );

    assertEquals(calls, [
      ["publishEvent", runId, "invoice.received", undefined],
      ["retryEventDelivery", runId, "invoice.received"],
    ]);
    assertEquals(polls, 0);
    assertEquals(payload.success, false);
    assertStringIncludes(payload.error, "invoice.received");
  });

  it("reports the terminal run when an event reaches a run that already ended", async () => {
    const { client, settle } = resumableClient(waitingOnInvoice);
    client.publishEvent = () => {
      settle({ status: "cancelled", error: { message: "Run cancelled" } });
      return Promise.resolve("run-terminal");
    };
    let polls = 0;

    const { payload } = await executeResume(
      client,
      { type: "event", name: "invoice.received" },
      { sleep: () => Promise.resolve(void polls++) },
    );

    assertEquals(polls, 0);
    assertEquals(payload.success, false);
  });

  it("re-reports the same pause on a deadline dispatch when only a decided approval is past its deadline", async () => {
    const past = new Date(Date.now() - 60_000);
    const unchanged = {
      status: "waiting",
      pendingApprovals: [{
        id: "apr_1",
        nodeId: "manager-review",
        status: "approved",
        expiresAt: past,
      }],
      eventWaits: [{
        nodeId: "invoice",
        eventName: "invoice.received",
        waitKind: "event",
        status: "pending",
      }],
    };
    const { client } = resumableClient({ ...unchanged, onDeadline: unchanged });
    let polls = 0;

    const { payload } = await executeResume(client, { type: "deadline" }, {
      now: () => Date.now(),
      sleep: () => Promise.resolve(void polls++),
    });

    // One poll confirms the pause names the same waits twice.
    assertEquals(polls, 1);
    assertEquals(payload.status, "waiting");
    assertEquals(withoutWaitId(payload.waiting), {
      event: "invoice.received",
      events: ["invoice.received"],
    });
  });

  // The production wiring: a real workflow client on a shared durable backend.
  // The run was started by one runtime instance and is continued by another,
  // as on a re-dispatch to a fresh process (#2102 Demo step 6, #2110 Demo).
  describe("on a real workflow client sharing the durable backend", () => {
    const runId = "run_3f0e6c1a-9b2d-4c7e-8a5f-1d2e3f4a5b6c";

    async function parkRun(
      steps: WorkflowNode[],
      output?: (context: Record<string, unknown>) => unknown,
    ) {
      const backend = new MemoryBackend();
      const definition = workflow({ id: "publish", steps, ...(output ? { output } : {}) })
        .definition;
      const first = createWorkflowClient({ backend });
      first.register(definition);
      const handle = await first.start("publish", {}, { runId, [CONTROL_PLANE_OWNED_START]: true });
      await handle.settled?.();
      first.getApprovalManager().stop();
      first.getEventWaitManager().stop();
      assertEquals((await backend.getRun(runId))?.status, "waiting");
      return { backend, definition };
    }

    async function dispatchResume(
      parked: Awaited<ReturnType<typeof parkRun>>,
      resume: Record<string, unknown>,
    ) {
      const handler = new ProjectRunExecuteHandler(createDeps({
        findWorkflowById: async () => ({
          id: "publish",
          filePath: "workflows/publish.ts",
          exportName: "default",
          definition: parked.definition,
        }),
        createWorkflowClient: () =>
          Object.assign(createWorkflowClient({ backend: parked.backend }), {
            statePersistence: "durable" as const,
          }),
        now: () => Date.now(),
        sleep: (ms: number) => delay(Math.min(ms, 10)),
      }));
      const { request, publicKeyPem } = await signedRequest(
        `/api/control-plane/runs/${runId}/execute`,
        { runId, kind: "workflow", target: "workflow:publish", projectId: "proj-1", resume },
      );
      const result = await handler.handle(request, createCtx(publicKeyPem));
      assertExists(result.response);
      assertEquals(result.response.status, 200, await result.response.clone().text());
      return await result.response.json();
    }

    async function childRunWaitId(
      parked: Awaited<ReturnType<typeof parkRun>>,
      nodeId: string,
      runIds: string[],
    ): Promise<string> {
      const run = await parked.backend.getRun(runId);
      const waitInstanceId = run?.nodeStates[nodeId]?._waitInstanceId;
      assertExists(waitInstanceId);
      const hashes = await Promise.all(
        runIds.map((childRunId) =>
          computeHash(`child:${waitInstanceId}:${childRunId}`).then((hash) => hash.slice(0, 16))
        ),
      );
      return ["w", ...hashes].join(".");
    }

    const finalize = step("finalize", {
      tool: {
        id: "finalize-tool",
        type: "function",
        description: "Finalize the release",
        inputSchema: defineSchema((v) => v.object({}).passthrough())(),
        execute: () => Promise.resolve({ finalized: true }),
      },
    });

    it("refuses a resolution for different selectors on the same step", async () => {
      const parked = await parkRun([waitForApproval("review", { approvers: [role("admin")] })]);
      // Closing the dispatch client clears its memory backend. Observe the durable wait first.
      let pending: string[] = [];
      const destroy = parked.backend.destroy.bind(parked.backend);
      parked.backend.destroy = async () => {
        pending = (await parked.backend.getPendingApprovals(runId)).map((item) => item.nodeId);
        await destroy();
      };
      const payload = await dispatchResume(parked, {
        type: "approval",
        node_id: "review",
        approved: true,
        approver: "user:alice",
        resolved_approvers: ["list:finance"],
      });
      assertEquals(payload.success, false);
      assertEquals(pending, ["review"]);
    });

    it("resumes a named wait with a control-plane decision and retains the actual person", async () => {
      const parked = await parkRun([
        waitForApproval("review", { approvers: [list("finance"), role("admin")] }),
        dependsOn(finalize, "review"),
      ], (context) => context.review);
      const payload = await dispatchResume(parked, {
        type: "approval",
        node_id: "review",
        approved: true,
        approver: "user:alice",
        resolved_approvers: ["list:finance", "role:admin"],
      });
      assertEquals(payload.success, true);
      assertEquals(payload.result.approver, "user:alice");
    });

    it("continues an approved run to completion through a second client", async () => {
      const parked = await parkRun([
        waitForApproval("manager-review", { message: "Ship it?" }),
        dependsOn(finalize, "manager-review"),
      ]);

      const payload = await dispatchResume(parked, {
        type: "approval",
        node_id: "manager-review",
        approved: true,
        comment: "ok",
        approver: "user:u1",
      });

      assertEquals(payload.success, true);
      assertEquals(payload.status, undefined);
      assertEquals(payload.error, undefined);
    });

    // #2102/#2114: a resumed run must report the workflow's selected final
    // output (#2107), exactly as the same workflow run without a pause does.
    describe("final output of a resumed run", () => {
      const prepare = step("prepare", {
        tool: {
          id: "prepare-claim",
          type: "function",
          description: "Prepare the claim",
          inputSchema: defineSchema((v) => v.object({}).passthrough())(),
          execute: () => Promise.resolve({ stage: "awaiting-review", claimId: "EXP-1" }),
        },
      });
      const pay = step("finalize", {
        tool: {
          id: "finalize-claim",
          type: "function",
          description: "Pay the claim",
          inputSchema: defineSchema((v) => v.object({}).passthrough())(),
          execute: () => Promise.resolve({ stage: "paid", claimId: "EXP-1" }),
        },
      });
      const selectFinal = (context: Record<string, unknown>) => context.finalize;

      async function uninterruptedOutput(): Promise<unknown> {
        const client = createWorkflowClient({ backend: new MemoryBackend() });
        try {
          client.register(
            workflow({ id: "publish", steps: [prepare, pay], output: selectFinal }).definition,
          );
          const handle = await client.start("publish", {});
          await handle.settled?.();
          const run = await client.getRun(handle.runId);
          assertEquals(run?.status, "completed");
          return run?.output;
        } finally {
          await client.destroy();
        }
      }

      it("completes an approved run with the same output as the run without a pause", async () => {
        const expected = await uninterruptedOutput();
        assertEquals(expected, { stage: "paid", claimId: "EXP-1" });
        const parked = await parkRun([
          prepare,
          waitForApproval("manager-review", { message: "Pay it?" }),
          pay,
        ], selectFinal);

        const payload = await dispatchResume(parked, {
          type: "approval",
          node_id: "manager-review",
          approved: true,
          approver: "user:u1",
        });

        assertEquals(payload.success, true);
        assertEquals(payload.result, expected);
      });

      it("fails a rejected run with no output", async () => {
        const parked = await parkRun([
          prepare,
          waitForApproval("manager-review", { message: "Pay it?" }),
          pay,
        ], selectFinal);

        const payload = await dispatchResume(parked, {
          type: "approval",
          node_id: "manager-review",
          approved: false,
          approver: "user:u1",
        });

        assertEquals(payload.success, false);
        assertEquals(payload.result ?? null, null);
        assertStringIncludes(payload.error, "rejected");
      });
    });

    it("continues all child-run waits without resolving their ids or replaying earlier nodes", async () => {
      let resolutions = 0;
      const parked = await parkRun([
        waitForRuns("durable-children", {
          runIds: () => {
            resolutions++;
            return ["run_child_1", "run_child_2"];
          },
        }),
        dependsOn(finalize, "durable-children"),
      ]);
      assertEquals(resolutions, 1);
      const waitId = await childRunWaitId(
        parked,
        "durable-children",
        ["run_child_1", "run_child_2"],
      );

      const payload = await dispatchResume(parked, { type: "child_run", wait_id: waitId });

      assertEquals(payload.success, true);
      assertEquals(
        resolutions,
        1,
        "resume must consume persisted ids instead of replaying the node",
      );
    });

    it("continues after the child completion patch committed before its resume nudge", async () => {
      const parked = await parkRun([
        waitForRuns("children", { runIds: ["run_child_1"] }),
        dependsOn(finalize, "children"),
      ]);
      const waiting = await parked.backend.getRun(runId);
      const childState = waiting?.nodeStates.children;
      assertExists(childState?._waitInstanceId);
      await parked.backend.updateRun(runId, {
        context: { children: { runIds: ["run_child_1"] } },
        nodeStates: {
          children: {
            ...childState,
            nodeId: "children",
            status: "completed",
            attempt: childState?.attempt ?? 1,
            output: { runIds: ["run_child_1"] },
            completedAt: new Date(),
          },
        },
      });
      const waitId = await childRunWaitId(parked, "children", ["run_child_1"]);

      const payload = await dispatchResume(parked, { type: "child_run", wait_id: waitId });

      assertEquals(payload.success, true);
      assertEquals(payload.status, undefined);
    });

    it("fails an approval that timed out on a deadline dispatch", async () => {
      using time = new FakeTime(Date.UTC(2026, 9, 2));
      const parked = await parkRun([
        waitForApproval("manager-review", { message: "Ship it?", timeout: 50 }),
        dependsOn(finalize, "manager-review"),
      ]);
      const [approval] = await parked.backend.getPendingApprovals(runId);
      assertExists(approval);
      assertEquals(approval.expiresAt?.getTime(), Date.UTC(2026, 9, 2) + 50);
      await time.tickAsync(80);

      const payload = await dispatchResume(parked, { type: "deadline" });

      assertEquals(payload.success, false);
      assertEquals(payload.error, `Approval "${approval.id}" expired`);
    });

    it("fails an event wait that timed out on a deadline dispatch", async () => {
      using time = new FakeTime(Date.UTC(2026, 9, 2));
      const parked = await parkRun([
        waitForEvent("invoice", { eventName: "invoice.received", timeout: 50 }),
        dependsOn(finalize, "invoice"),
      ]);
      const [eventWait] = await parked.backend.getPendingEventWaits(runId);
      assertExists(eventWait);
      assertEquals(eventWait.expiresAt?.getTime(), Date.UTC(2026, 9, 2) + 50);
      await time.tickAsync(80);

      const payload = await dispatchResume(parked, { type: "deadline" });

      assertEquals(payload.success, false);
      assertStringIncludes(payload.error, 'Wait for event "invoice.received"');
      assertStringIncludes(payload.error, "timed out");
    });
  });

  it("does not apply a decision twice when a re-dispatch finds the run already past it", async () => {
    const { client, calls } = resumableClient({ status: "completed", output: { stage: "paid" } });

    const { payload } = await executeResume(client, {
      type: "approval",
      node_id: "manager-review",
      approved: true,
      approver: "user:u1",
    });

    assertEquals(calls, []);
    assertEquals(payload.result, { stage: "paid" });
  });

  it("rejects a resume block on a non-workflow run and a malformed resume block", async () => {
    for (
      const body of [
        {
          runId: "run_task_1",
          kind: "task",
          target: "task:sync",
          projectId: "proj-1",
          resume: { type: "deadline" },
        },
        {
          runId: "run_task_1",
          kind: "workflow",
          target: "workflow:x",
          projectId: "proj-1",
          resume: { type: "later" },
        },
        {
          runId: "run_task_1",
          kind: "workflow",
          target: "workflow:x",
          projectId: "proj-1",
          resume: { type: "child_run" },
        },
        {
          runId: "run_task_1",
          kind: "task",
          target: "task:sync",
          projectId: "proj-1",
          resume: { type: "manual" },
        },
      ]
    ) {
      const handler = new ProjectRunExecuteHandler(createDeps());
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_task_1/execute",
        body,
      );
      const result = await handler.handle(request, createCtx(publicKeyPem));
      assertExists(result.response);
      assertEquals(result.response.status >= 400 && result.response.status < 500, true);
    }
  });

  it("does not report waiting workflow runs as successful without durable workflow state", async () => {
    let destroyed = false;
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => ({
        statePersistence: "ephemeral",
        register: () => {},
        start: async (_workflowId: string, _input: unknown, options?: { runId?: string }) => ({
          runId: options?.runId ?? "workflow-run",
        }),
        getRun: async () => ({
          status: "waiting",
          output: { approvalId: "approval-1" },
        }),
        cancel: async () => {},
        destroy: async () => {
          destroyed = true;
        },
      }),
    }));
    const body = {
      runId: "run_workflow_waiting_ephemeral_1",
      kind: "workflow",
      target: "workflow:publish",
      projectId: "proj-1",
      input: { release: "v1" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_workflow_waiting_ephemeral_1/execute",
      body,
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(await result.response.json(), {
      success: false,
      error: "Workflow paused but runtime workflow persistence is not configured",
      duration_ms: 0,
      logs: null,
    });
    assertEquals(destroyed, true);
  });

  it("rejects unsigned execute requests", async () => {
    const handler = new ProjectRunExecuteHandler(createDeps());

    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/execute", {
        method: "POST",
        body: JSON.stringify({
          runId: "run_1",
          kind: "task",
          target: "task:sync-calendar-events",
          projectId: "proj-1",
        }),
      }),
      createCtx("-----BEGIN PUBLIC KEY-----\nZmFrZQ==\n-----END PUBLIC KEY-----"),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 401);
    assertEquals(await result.response.json(), { error: "Missing control-plane signature" });
  });

  it("refuses a run signed for another project whatever trace context the request carries", async () => {
    const executed: string[] = [];
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async (options) => {
        executed.push(options.projectId ?? "");
        return { success: true, result: {}, durationMs: 1 };
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_other/execute",
      {
        runId: "run_other",
        kind: "task",
        target: "task:sync-calendar-events",
        projectId: "proj-other",
        parentRunId: "run_proj_1_parent",
        rootRunId: "run_proj_1_root",
      },
      {
        traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
        baggage: "project.id=proj-1,run.id=run_proj_1_parent,root.run.id=run_proj_1_root",
      },
    );

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 401);
    assertEquals(await result.response.json(), { error: "Invalid control-plane signature" });
    assertEquals(executed, []);
  });

  it("rejects runtime targets that carry no identifier for their kind", async () => {
    // Both selections would canonicalize to the empty identifier, so every
    // environment run missing its environment id — and every preview run
    // missing its branch id — would share one durable workflow namespace and
    // could resume another target's runs and approval decision claims.
    const handler = new ProjectRunExecuteHandler(createDeps());

    for (
      const body of [
        {
          runId: "run_bad_environment",
          kind: "task",
          target: "task:sync-calendar-events",
          projectId: "proj-1",
          runtimeTargetKind: "environment",
        },
        {
          runId: "run_bad_preview",
          kind: "task",
          target: "task:sync-calendar-events",
          projectId: "proj-1",
          runtimeTargetKind: "preview_branch",
        },
      ]
    ) {
      const { request, publicKeyPem } = await signedRequest(
        `/api/control-plane/runs/${body.runId}/execute`,
        body,
      );

      const result = await handler.handle(request, createCtx(publicKeyPem));

      assertExists(result.response);
      assertEquals(result.response.status, 400);
    }
  });

  it("rejects runtime targets carrying an identifier from a different kind", async () => {
    // A selection that names both an environment and a preview branch is
    // malformed rather than a namespace: it is exactly what
    // validateRuntimeAgentTargetSelection rejects on the agent invocation
    // contract, and accepting it here would let one request choose which
    // target's durable state it resumes.
    const handler = new ProjectRunExecuteHandler(createDeps());

    for (
      const body of [
        {
          runId: "run_cross_environment",
          kind: "task",
          target: "task:sync-calendar-events",
          projectId: "proj-1",
          runtimeTargetKind: "environment",
          runtimeTargetEnvironmentId: "env-1",
          runtimeTargetBranchId: "branch-1",
        },
        {
          runId: "run_cross_preview",
          kind: "task",
          target: "task:sync-calendar-events",
          projectId: "proj-1",
          runtimeTargetKind: "preview_branch",
          runtimeTargetEnvironmentId: "env-1",
          runtimeTargetBranchId: "branch-1",
        },
      ]
    ) {
      const { request, publicKeyPem } = await signedRequest(
        `/api/control-plane/runs/${body.runId}/execute`,
        body,
      );

      const result = await handler.handle(request, createCtx(publicKeyPem));

      assertExists(result.response);
      assertEquals(result.response.status, 400);
    }
  });
});

describe("project run execution span", () => {
  afterAll(async () => {
    await stopEsbuild();
  });

  async function executeTracedTask(
    runTask: ProjectRunExecuteHandlerDeps["runTask"],
    callerSpanContext?: otelApi.SpanContext,
    lineage: { parentRunId?: string; rootRunId?: string } = {},
    caller: { headers?: Record<string, string>; baggage?: Record<string, string> } = {},
    execution: {
      kind?: "workflow";
      target?: string;
      deps?: Partial<ProjectRunExecuteHandlerDeps>;
      signal?: AbortSignal;
    } = {},
  ): Promise<{
    spans: ReadableSpan[];
    body: Record<string, unknown>;
  }> {
    const exporter = new SynchronousInMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    const contextManager = new AsyncLocalStorageContextManager();
    contextManager.enable();
    otelApi.context.setGlobalContextManager(contextManager);
    setGlobalTracerProvider(provider as never);
    setGlobalActiveSpanAccessor(otelApi.trace as never);
    setGlobalContextAccessor(otelApi.context as never);

    try {
      const handler = new ProjectRunExecuteHandler(createDeps({ runTask, ...execution.deps }));
      const body = {
        runId: "run_task_traced",
        kind: execution.kind ?? "task",
        target: execution.target ??
          (execution.kind === "workflow" ? "workflow:publish" : "task:sync-calendar-events"),
        projectId: "proj-1",
        ...lineage,
      };
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_task_traced/execute",
        body,
        caller.headers,
      );

      const tracedContext = callerSpanContext
        ? otelApi.trace.setSpanContext(otelApi.context.active(), callerSpanContext)
        : otelApi.context.active();
      const callerContext = caller.baggage
        ? otelApi.propagation.setBaggage(
          tracedContext,
          otelApi.propagation.createBaggage(
            Object.fromEntries(
              Object.entries(caller.baggage).map(([key, value]) => [key, { value }]),
            ),
          ),
        )
        : tracedContext;
      const result = await otelApi.context.with(
        callerContext,
        () =>
          handler.handle(
            execution.signal ? new Request(request, { signal: execution.signal }) : request,
            createCtx(publicKeyPem),
          ),
      );
      assertEquals(result.response?.status, 200);
      await provider.forceFlush();
      return { spans: exporter.getFinishedSpans(), body: await result.response!.json() };
    } finally {
      // InMemorySpanExporter completes export callbacks on setTimeout(0) while
      // forceFlush() is a no-op. Let that callback settle inside this test so
      // the parallel suite does not inherit an exporter timer.
      await delay(0);
      _resetShimForTests();
      contextManager.disable();
      otelApi.context.disable();
      await provider.shutdown();
    }
  }

  it("identifies the run on the execution span", async () => {
    const { spans } = await executeTracedTask(async () => ({
      success: true,
      result: { synced: 1 },
      durationMs: 5,
    }));

    const span = spans.find((candidate) => candidate.name === "project_run.execute");
    assertExists(span);
    assertEquals(span.attributes["run.id"], "run_task_traced");
    assertEquals(span.attributes["run.kind"], "task");
    assertEquals(span.attributes["project.id"], "proj-1");
    assertEquals(span.status.code, SpanStatusCode.OK);
    assertEquals(spans.some((candidate) => candidate.status.code === SpanStatusCode.ERROR), false);
  });

  it("preserves an execution error reported by a task that returns successfully", async () => {
    const { setActiveSpanErrorStatus } = await import(
      "#veryfront/observability/tracing/otlp-setup.ts"
    );
    const { spans } = await executeTracedTask(async () => {
      setActiveSpanErrorStatus(new Error("Task reported an execution failure"));
      return { success: true, result: { recovered: true }, durationMs: 5 };
    });

    const span = spans.find((candidate) => candidate.name === "project_run.execute");
    assertExists(span);
    assertEquals(span.status.code, SpanStatusCode.ERROR);
  });

  it("preserves a public callback-owned ERROR after successful task completion", async () => {
    const { publicTrace } = await import("#veryfront/observability/tracing/api-shim.ts");
    const { spans } = await executeTracedTask(async () => {
      publicTrace.getActiveSpan()?.setStatus({ code: SpanStatusCode.ERROR });
      return { success: true, result: "recovered", durationMs: 5 };
    });
    assertEquals(
      spans.find((span) => span.name === "project_run.execute")?.status.code,
      SpanStatusCode.ERROR,
    );
  });

  for (const outcome of ["completed", "waiting", "cancelled"] as const) {
    it(`reports the actual ${outcome} workflow outcome on its root`, async () => {
      const { spans, body } = await executeTracedTask(createDeps().runTask, undefined, {}, {}, {
        kind: "workflow",
        deps: {
          sleep: async () => {},
          createWorkflowClient: async (config, options) => ({
            ...await createDeps().createWorkflowClient(config, options),
            statePersistence: "durable",
            getRun: async () => ({
              status: outcome,
              output: "done",
              currentNodes: outcome === "waiting" ? ["review"] : [],
              pendingApprovals: outcome === "waiting" ? [{ id: "approval", nodeId: "review" }] : [],
            }),
          }),
        },
      });
      const root = spans.find((span) => span.name === "project_run.execute");
      assertExists(root);
      assertEquals(
        root.status.code,
        outcome === "completed"
          ? SpanStatusCode.OK
          : outcome === "cancelled"
          ? SpanStatusCode.ERROR
          : SpanStatusCode.UNSET,
      );
      if (outcome === "completed") {
        assertEquals(spans.some((span) => span.status.code === SpanStatusCode.ERROR), false);
      }
      assertEquals(body.success, outcome !== "cancelled");
      if (outcome === "waiting") assertEquals(body.status, "waiting");
    });
  }

  it("does not mark an aborted task response completed", async () => {
    const controller = new AbortController();
    const { spans } = await executeTracedTask(
      async () => {
        controller.abort(new Error("cancelled"));
        return { success: true, result: "late result", durationMs: 5 };
      },
      undefined,
      {},
      {},
      { signal: controller.signal },
    );
    const root = spans.find((span) => span.name === "project_run.execute");
    assertExists(root);
    assertEquals(root.status.code === SpanStatusCode.OK, false);
  });

  it("does not infer completion from a special executor success boolean", async () => {
    const { spans } = await executeTracedTask(createDeps().runTask, undefined, {}, {}, {
      target: "task:style-artifact-build",
      deps: { executeStyleArtifactBuild: async () => ({ success: true, result: "ready" }) },
    });
    assertEquals(
      spans.find((span) => span.name === "project_run.execute")?.status.code,
      SpanStatusCode.UNSET,
    );
  });

  it("names the parent and root run of a child run on the execution span", async () => {
    const { spans } = await executeTracedTask(
      async () => ({ success: true, result: { synced: 1 }, durationMs: 5 }),
      undefined,
      { parentRunId: "run_workflow_parent", rootRunId: "run_sched_root" },
    );

    const span = spans.find((candidate) => candidate.name === "project_run.execute");
    assertExists(span);
    assertEquals(span.attributes["parent.run.id"], "run_workflow_parent");
    assertEquals(span.attributes["root.run.id"], "run_sched_root");
  });

  it("marks the execution span as failed when the run fails", async () => {
    const { spans } = await executeTracedTask(async () => ({
      success: false,
      error: "Exactly one style artifact selector is required",
      durationMs: 5,
    }));

    const span = spans.find((candidate) => candidate.name === "project_run.execute");
    assertExists(span);
    assertEquals(span.status.code, SpanStatusCode.ERROR);
  });

  it("marks the execution span as failed when the run throws", async () => {
    const { spans } = await executeTracedTask(() => Promise.reject(new Error("task crashed")));

    const span = spans.find((candidate) => candidate.name === "project_run.execute");
    assertExists(span);
    assertEquals(span.status.code, SpanStatusCode.ERROR);
  });

  it("keeps thrown run error text out of the execution span", async () => {
    const { spans } = await executeTracedTask(() =>
      Promise.reject(new Error("Invoice INV-4471 for jordan@example.test failed"))
    );

    const span = spans.find((candidate) => candidate.name === "project_run.execute");
    assertExists(span);
    assertEquals(span.status.code, SpanStatusCode.ERROR);
    assertEquals(span.status.message, "Error");
    assertEquals(JSON.stringify(span.events).includes("INV-4471"), false);
  });

  it("preserves output-limit failure after a task reports completion", async () => {
    const { spans, body } = await executeTracedTask(async () => ({
      success: true,
      result: "x".repeat(1_048_575),
      durationMs: 5,
    }));
    assertEquals(body.success, false);
    assertEquals(body.error_code, "OUTPUT_TOO_LARGE");
    assertEquals(
      spans.find((span) => span.name === "project_run.execute")?.status.code,
      SpanStatusCode.ERROR,
    );
  });

  it("reports an unserializable run result as a failed execution", async () => {
    const { spans, body } = await executeTracedTask(async () => ({
      success: true,
      result: { total: 1n },
      durationMs: 5,
    }));

    assertEquals(body.success, false);
    const span = spans.find((candidate) => candidate.name === "project_run.execute");
    assertExists(span);
    assertEquals(span.status.code, SpanStatusCode.ERROR);
  });

  it("keeps the signed project and lineage when the caller's trace context names another project's run", async () => {
    const otherProjectCaller = {
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      traceFlags: otelApi.TraceFlags.SAMPLED,
      isRemote: true,
    };
    const otherProjectLineage = {
      "project.id": "proj-other",
      "run.id": "run_other_project",
      "parent.run.id": "run_other_project",
      "root.run.id": "run_other_project",
    };
    const ranFor: Array<string | undefined> = [];
    const { spans } = await executeTracedTask(
      async (options) => {
        ranFor.push(options.projectId);
        return { success: true, result: { synced: 1 }, durationMs: 5 };
      },
      otherProjectCaller,
      { parentRunId: "run_workflow_parent", rootRunId: "run_sched_root" },
      {
        headers: {
          traceparent: `00-${otherProjectCaller.traceId}-${otherProjectCaller.spanId}-01`,
          baggage: Object.entries(otherProjectLineage).map(([key, value]) => `${key}=${value}`)
            .join(","),
        },
        baggage: otherProjectLineage,
      },
    );

    assertEquals(ranFor, ["proj-1"]);
    const span = spans.find((candidate) => candidate.name === "project_run.execute");
    assertExists(span);
    assertEquals(span.attributes["project.id"], "proj-1");
    assertEquals(span.attributes["run.id"], "run_task_traced");
    assertEquals(span.attributes["parent.run.id"], "run_workflow_parent");
    assertEquals(span.attributes["root.run.id"], "run_sched_root");
    // The caller's context only links the traces; it never parents the run.
    assertEquals(span.parentSpanContext, undefined);
    assertEquals(span.links.map((link) => link.context.traceId), [otherProjectCaller.traceId]);
    const attributeValues = Object.values(span.attributes);
    assertEquals(attributeValues.includes("proj-other"), false);
    assertEquals(attributeValues.includes("run_other_project"), false);
  });

  it("records the execution span as its own trace linked to a sampled-out caller", async () => {
    const caller = {
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: "b7ad6b7169203331",
      traceFlags: otelApi.TraceFlags.NONE,
      isRemote: true,
    };
    const { spans } = await executeTracedTask(async () => ({
      success: true,
      result: { synced: 1 },
      durationMs: 5,
    }), caller);

    const span = spans.find((candidate) => candidate.name === "project_run.execute");
    assertExists(span);
    assertEquals(span.parentSpanContext, undefined);
    assertEquals(span.links.map((link) => link.context.traceId), [caller.traceId]);
  });
});

describe("project run inference credential header", () => {
  const INFERENCE_TOKEN = "project-run-inference-credential-canary";
  const taskBody = {
    runId: "run_task_inference",
    kind: "task",
    target: "task:sync-calendar-events",
    projectId: "proj-1",
  };
  const taskPath = "/api/control-plane/runs/run_task_inference/execute";

  async function withAcknowledgedRuntimeEntry<T>(operation: () => Promise<T>): Promise<T> {
    return await withMockFetch(async (input, init) => {
      const request = new Request(input, init);
      assertMatch(request.url, /\/runs\/[0-9a-f-]+\/events$/);
      assertMatch(request.headers.get("authorization") ?? "", /^Bearer [^.]+\.[^.]+\.[^.]+$/);
      assertEquals(request.headers.get("x-veryfront-run-event-token"), null);
      const body = requestJsonBody(init);
      assertExists(body);
      assertEquals(body.events, [{
        type: "RUNTIME_EVENT_RECORDED",
        runtime: "veryfront",
        kind: "runtime_context",
        value: {
          runId: JSON.parse(
            atob(request.headers.get("authorization")!.slice("Bearer ".length).split(".")[1]!),
          )
            .runId,
        },
      }]);
      assertMatch(JSON.stringify(body.runtime_observations), /execution_entry/);
      return Response.json({
        run_id: request.url.split("/").at(-2),
        latest_event_id: 2,
        appended_count: 2,
      });
    }, operation);
  }

  for (
    const outcome of [
      "success",
      "failure",
      "rejected",
      "cancelled",
      "start401",
      "start404",
      "start409",
      "end500",
      "end520retried",
      "endNetworkRetried",
      "end520exhausted",
      "disabled",
    ] as const
  ) {
    const fails = outcome === "failure" || outcome === "end500" || outcome === "end520exhausted";
    const finishKeys: (string | null)[] = [];
    it(`persists actual task lifecycle for ${outcome}`, async () => {
      const runId = `run_task_durable_lifecycle_${outcome}`;
      const canonicalRunId = "11111111-1111-4111-8111-111111111111";
      const projectId = "22222222-2222-4222-8222-222222222222";
      const batches: Record<string, unknown>[] = [];
      const events: Record<string, unknown>[] = [];
      const abort = new AbortController();
      let entered = false;
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: (options, schemas) => runTask(options, undefined, undefined, schemas),
        ensureProjectDiscovery: async () => {
          if (outcome === "disabled") {
            try {
              await executeLocalChild({
                agentId: "invalid-observation-during-discovery",
                input: "test",
                toolName: "invoke_agent",
                toolInput: {},
                execute: async (control) => {
                  assertExists(control?.onEvent);
                  await control.onEvent({
                    type: "text-delta",
                    id: "bad",
                    get delta(): string {
                      throw new Error("Invalid project observation");
                    },
                  });
                  return { text: "unreachable", status: "completed" };
                },
              });
            } catch { /* Project code can catch an encoding error; the sink remains disabled. */ }
          }
          const discovery = createEmptyDiscoveryResult();
          discovery.tasks.set("sync-calendar-events", {
            name: "Sync calendar events",
            ...(outcome === "rejected"
              ? {
                inputSchema: {
                  type: "object",
                  properties: { missing: { type: "string" } },
                  required: ["missing"],
                },
              }
              : {}),
            run: (taskContext) => {
              entered = true;
              assert(outcome !== "rejected", "invalid input must not enter task code");
              assertEquals(events.filter((event) => event.type === "STEP_STARTED").length, 1);
              assertEquals(events.some((event) => event.type === "STEP_FINISHED"), false);
              if (fails) throw new Error("Failed after 2 lines");
              if (outcome === "cancelled") {
                abort.abort();
                taskContext.signal?.throwIfAborted();
              }
              return { ok: true };
            },
          });
          return discovery;
        },
      }));
      const { request, publicKeyPem } = await signedRequest(
        `/api/control-plane/runs/${runId}/execute`,
        { ...taskBody, runId, canonicalRunId, projectId, input: {} },
        {
          "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
          "x-veryfront-run-event-token": createProjectRunEventToken({
            runId,
            projectId,
            canonicalRunId,
          }),
        },
      );
      const ctx = createCtx(publicKeyPem);
      ctx.projectId = projectId;
      const result = await withEnv(
        { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
        () =>
          withMockFetch((_input, init) => {
            const batch = requestJsonBody(init);
            assertExists(batch);
            batches.push(batch);
            assert(Array.isArray(batch.events));
            events.push(...batch.events);
            const start = batch.events.some((event) => event.type === "STEP_STARTED");
            const finish = batch.events.some((event) => event.type === "STEP_FINISHED");
            if (
              start && (outcome === "start401" || outcome === "start404" || outcome === "start409")
            ) {
              return Promise.resolve(new Response(null, { status: Number(outcome.slice(5)) }));
            }
            if (finish) finishKeys.push(new Headers(init?.headers).get("idempotency-key"));
            if (finish && outcome === "end500") {
              return Promise.resolve(
                Response.json({ code: "RUN_STORE_UNAVAILABLE", message: "private detail" }, {
                  status: 500,
                }),
              );
            }
            if (
              finish && (outcome === "end520exhausted" ||
                (outcome === "end520retried" && finishKeys.length === 1))
            ) {
              events.length -= batch.events.length; // a refused batch was not recorded
              return Promise.resolve(new Response(null, { status: 520 }));
            }
            if (finish && outcome === "endNetworkRetried" && finishKeys.length === 1) {
              events.length -= batch.events.length;
              return Promise.reject(new TypeError("fetch failed"));
            }
            return Promise.resolve(Response.json({
              run_id: canonicalRunId,
              latest_event_id: events.length + 1,
              appended_count: batch.events.length,
            }));
          }, () => handler.handle(new Request(request, { signal: abort.signal }), ctx)),
      );
      assertExists(result.response);
      const responseBody = await result.response.json();
      assertEquals(
        responseBody.success,
        outcome === "success" || outcome === "end520retried" || outcome === "endNetworkRetried",
      );
      if (
        outcome === "disabled" || outcome === "start401" || outcome === "start404" ||
        outcome === "start409"
      ) {
        assertEquals(entered, false);
        assertStringIncludes(responseBody.error, "Project run observation");
        assertEquals(events.some((event) => event.type === "STEP_FINISHED"), false);
        return;
      }
      if (outcome === "end500") {
        assertEquals(entered, true);
        // Mandatory evidence failure takes precedence over the business error it could not persist.
        assertStringIncludes(
          responseBody.error,
          "Project run observation append failed (500): RUN_STORE_UNAVAILABLE",
        );
        assertEquals(String(responseBody.error).includes("private detail"), false);
        assertEquals(String(responseBody.error).includes("Failed after 2 lines"), false);
        assertEquals(finishKeys.length, 1); // not a transient status: never retried
        return;
      }
      if (outcome === "end520exhausted") {
        assertEquals(entered, true);
        // Bounded retries of a transient origin error, then the same failure as before.
        assertStringIncludes(responseBody.error, "Project run observation append failed (520)");
        assertEquals(finishKeys.length, 3);
        assertEquals(new Set(finishKeys).size, 1);
        return;
      }
      if (outcome === "end520retried" || outcome === "endNetworkRetried") {
        // The retry reuses the same Idempotency-Key, so the API records the batch once.
        assertEquals(finishKeys.length, 2);
        assertExists(finishKeys[0]);
        assertEquals(finishKeys[0], finishKeys[1]);
      }
      const steps = events.filter((event) =>
        event.type === "STEP_STARTED" || event.type === "STEP_FINISHED"
      );
      if (outcome === "rejected") {
        assertEquals(steps, []);
        return;
      }
      if (outcome === "cancelled") {
        assertEquals(steps.map((event) => event.type), ["STEP_STARTED"]);
        return;
      }
      assertEquals(steps.map((event) => event.type), ["STEP_STARTED", "STEP_FINISHED"]);
      assertEquals(steps[0]?.stepId, steps[1]?.stepId);
      assertEquals(steps[1]?.status, fails ? "failed" : "completed");
      assertEquals(steps[1]?.exitCode, fails ? 1 : 0);
      assertEquals(events.some((event) => event.type === "RUN_ERROR"), false);
      for (const kind of ["step_started", "step_ended"]) {
        assert(batches.some((batch) => JSON.stringify(batch.runtime_observations).includes(kind)));
      }
    });
  }

  it("reports deadline timing and refuses execution when the mandatory receipt body stalls", async () => {
    const canonicalRunId = "12121212-1212-4121-8121-121212121212";
    const projectId = "23232323-2323-4232-8232-232323232323";
    const body = { ...taskBody, canonicalRunId, projectId };
    const token = createProjectRunEventToken(body);
    const signed = await signedRequest(taskPath, body, {
      "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
      "x-veryfront-run-event-token": token,
    });
    const ctx = createCtx(signed.publicKeyPem);
    ctx.projectId = projectId;
    let executions = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        executions++;
        return { success: true, result: "done", durationMs: 0 };
      },
    }));
    // The emitter is process-wide. Other executions can reach their own deadlines here.
    const scope = new AsyncLocalStorage<boolean>();
    const records: Record<string, unknown>[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((entry) => {
      if (
        scope.getStore() && entry.message === "Project run observation deadline reached" &&
        entry.context
      ) {
        records.push(entry.context);
      }
    });
    try {
      const result = await withEnv(
        { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
        () =>
          withMockFetch(() =>
            Promise.resolve(
              new Response(
                new ReadableStream({
                  start(controller) {
                    controller.enqueue(new TextEncoder().encode('{"run_id":"private-receipt'));
                  },
                }),
              ),
            ), () => scope.run(true, () => handler.handle(signed.request, ctx))),
      );
      assertExists(result.response);
      const payload = await result.response.json();
      assertEquals(payload.success, false);
      assertStringIncludes(payload.error, "Project run observation append timed out");
      assertEquals(executions, 0);
      assertEquals(records.length, 1);
      const record = records[0]!;
      assertEquals(record.phase, "body");
      assertEquals(record.operation, "events");
      assertEquals(record.attempt, 1);
      assertEquals(typeof record.deadlineLagMs, "number");
      for (const secret of [token, INFERENCE_TOKEN, "private-receipt", canonicalRunId]) {
        assertEquals(JSON.stringify(records).includes(secret), false);
      }
    } finally {
      unsubscribe();
      scope.disable();
    }
  });

  it("replays the full execution entry after a lost receipt without duplicating the attempt", async () => {
    const runId = "run_entry_receipt_redelivery";
    const canonicalRunId = "12121212-1212-4121-8121-121212121212";
    const projectId = "23232323-2323-4232-8232-232323232323";
    const recorded = new Map<string, string>();
    const requests: { key: string; body: string }[] = [];
    let executions = 0;
    let dispatches = 0;
    const originalNow = Date.now;
    const dispatch = async (attemptId: string, elapsedMs: number) => {
      dispatches++;
      const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
        ...taskBody,
        runId,
        canonicalRunId,
        projectId,
      }, {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": createProjectRunEventToken({
          runId,
          canonicalRunId,
          projectId,
          attemptId,
        }),
      });
      const ctx = createCtx(signed.publicKeyPem);
      ctx.projectId = projectId;
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: async () => {
          executions++;
          return { success: true, result: "done", durationMs: 0 };
        },
      }));
      Date.now = () => originalNow() + elapsedMs;
      try {
        const result = await handler.handle(signed.request, ctx);
        assertExists(result.response);
        return await result.response.json();
      } finally {
        Date.now = originalNow;
      }
    };
    await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (_input, init) => {
          const observed = observeFetchRequestInit(init);
          const key = new Headers(observed.headers).get("idempotency-key");
          assertExists(key);
          if (typeof observed.body !== "string") throw new Error("Expected encoded append body");
          const body = observed.body;
          requests.push({ key, body });
          const existing = recorded.get(key);
          if (existing !== undefined && existing !== body) {
            return Response.json({ error: "Idempotency conflict" }, { status: 409 });
          }
          if (existing === undefined) recorded.set(key, body);
          // Every bounded retry of the first dispatch loses its receipt too.
          if (dispatches === 1) throw new Error("Accepted entry receipt was lost");
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: recorded.size,
            appended_count: existing === undefined ? 1 : 0,
          });
        }, async () => {
          const randomnessBefore = crypto.randomUUID();
          assertEquals((await dispatch("45454545-4545-4545-8545-454545454545", 0)).success, false);
          assertEquals(executions, 0);
          assertEquals(requests.length, 3);
          assertEquals(requests[2], requests[0]);
          const randomnessAfter = crypto.randomUUID();
          assertEquals(randomnessBefore === randomnessAfter, false);
          assertEquals(
            (await dispatch("45454545-4545-4545-8545-454545454545", 1_000)).success,
            true,
          );
          assertEquals(executions, 1);
          assertEquals(requests[3], requests[0]);
          assertEquals(recorded.size, 1);
          assertEquals(
            (await dispatch("56565656-5656-4656-8656-565656565656", 2_000)).success,
            true,
          );
          assertEquals(executions, 2);
          assertEquals(requests[4]?.key === requests[0]?.key, false);
          assertEquals(requests[4]?.body === requests[0]?.body, false);
          assertEquals(recorded.size, 2);
        }),
    );
  });

  it("recovers a fresh model observation after the previous accepted receipt was lost", async () => {
    const runId = "run_model_receipt_redelivery";
    const canonicalRunId = "12121212-1212-4121-8121-121212121212";
    const projectId = "23232323-2323-4232-8232-232323232323";
    const recorded = new Map<string, string>();
    const requests: { key: string; body: string }[] = [];
    let executions = 0;
    let dispatches = 0;
    let lostKey: string | undefined;
    const originalNow = Date.now;
    const dispatch = async (attemptId: string, elapsedMs: number) => {
      dispatches++;
      const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
        ...taskBody,
        runId,
        canonicalRunId,
        projectId,
      }, {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": createProjectRunEventToken({
          runId,
          canonicalRunId,
          projectId,
          attemptId,
        }),
      });
      const ctx = createCtx(signed.publicKeyPem);
      ctx.projectId = projectId;
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: async () => {
          executions++;
          await getActiveRunEventSink()?.({
            type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
            modelCallId: crypto.randomUUID(),
            messages: [{
              role: "user",
              content: [{ type: "text", text: `Fresh model input ${Date.now()}` }],
            }],
            tools: [],
          });
          return { success: true, result: "done", durationMs: 0 };
        },
      }));
      Date.now = () => originalNow() + elapsedMs;
      try {
        const result = await handler.handle(signed.request, ctx);
        assertExists(result.response);
        return await result.response.json();
      } finally {
        Date.now = originalNow;
      }
    };
    await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (_input, init) => {
          const observed = observeFetchRequestInit(init);
          const key = new Headers(observed.headers).get("idempotency-key");
          assertExists(key);
          if (typeof observed.body !== "string") throw new Error("Expected encoded append body");
          const body = observed.body;
          requests.push({ key, body });
          const existing = recorded.get(key);
          if (existing !== undefined && existing !== body) {
            return Response.json({ error: "Idempotency conflict" }, { status: 409 });
          }
          if (existing === undefined) recorded.set(key, body);
          if (requests.length === 2) lostKey = key;
          // Every bounded retry of the first dispatch loses the model receipt too.
          if (dispatches === 1 && key === lostKey) {
            throw new Error("Accepted model receipt was lost");
          }
          const payload = JSON.parse(body);
          const model = payload.events.find((event: { type: string }) =>
            event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED"
          );
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: recorded.size,
            appended_count: existing === undefined ? 1 : 0,
            ...(model
              ? {
                model_call_captures: [{
                  event_id: String(recorded.size),
                  run_id: canonicalRunId,
                  project_id: projectId,
                  model_call_id: model.modelCallId,
                }],
              }
              : {}),
          });
        }, async () => {
          const randomnessBefore = crypto.randomUUID();
          assertEquals((await dispatch("45454545-4545-4545-8545-454545454545", 0)).success, false);
          assertEquals(executions, 1);
          const randomnessAfter = crypto.randomUUID();
          assertEquals(randomnessBefore === randomnessAfter, false);
          assertEquals(
            (await dispatch("45454545-4545-4545-8545-454545454545", 1_000)).success,
            true,
          );
          assertEquals(executions, 2);
          assertEquals(requests[3], requests[1]);
          assertEquals(requests[4], requests[0]);
          assertEquals(requests[5]?.body === requests[1]?.body, false);
          assertEquals(requests[5]?.key === requests[1]?.key, false);
          assertEquals(recorded.size, 3);
          for (const request of requests) assertEquals(request.key.length <= 128, true);
        }),
    );
  });

  it("persists oversized public child text and tool results within the event byte limit", async () => {
    const runId = "run_public_observation_limit";
    const canonicalRunId = "12121212-1212-4121-8121-121212121212";
    const projectId = "23232323-2323-4232-8232-232323232323";
    const limit = 240 * 1024;
    const text = "x".repeat(limit + 10_000);
    const appended: Record<string, unknown>[] = [];
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        await executeLocalChild({
          agentId: "observed-child",
          input: "test",
          toolName: "invoke_agent",
          toolInput: {},
          execute: async (control) => {
            assertExists(control?.onEvent);
            await control.onEvent({ type: "text-delta", id: "message", delta: text });
            await control.onEvent({
              type: "tool-output-available",
              toolCallId: "lookup",
              output: text,
            });
            return { text, toolCalls: 1, status: "completed" };
          },
        });
        return { success: true, result: "done", durationMs: 0 };
      },
    }));
    const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
      ...taskBody,
      runId,
      canonicalRunId,
      projectId,
    }, {
      "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId,
        canonicalRunId,
        projectId,
      }),
    });
    const ctx = createCtx(signed.publicKeyPem);
    ctx.projectId = projectId;
    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (_input, init) => {
          const payload = requestJsonBody(init);
          if (!Array.isArray(payload?.events)) throw new Error("Expected observation events");
          for (const event of payload.events) {
            if (new TextEncoder().encode(JSON.stringify(event)).byteLength > limit) {
              return Response.json({ error: "Event too large" }, { status: 413 });
            }
            appended.push(event);
          }
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: appended.length,
            appended_count: payload.events.length,
          });
        }, () => handler.handle(signed.request, ctx)),
    );
    assertExists(result.response);
    assertEquals((await result.response.json()).success, true);
    const deltas = appended.filter((event) => event.type === "TEXT_MESSAGE_CONTENT");
    assertEquals(deltas.map((event) => event.delta).join(""), text);
    assertEquals(deltas.length > 1, true);
    const tool = appended.find((event) => event.type === "TOOL_CALL_RESULT");
    assertExists(tool);
    assertStringIncludes(String(tool.content), "tool result truncated");
  });

  it("retains public observations and exact private input while project array hooks are replaced", async () => {
    const runId = "run_public_observation_limit";
    const canonicalRunId = "12121212-1212-4121-8121-121212121212";
    const projectId = "23232323-2323-4232-8232-232323232323";
    const limit = 240 * 1024;
    const text = "x".repeat(limit + 10_000);
    const appended: Record<string, unknown>[] = [];
    const exactMessages = [{
      role: "user",
      content: [{ type: "text", text: "Exact private input" }],
    }] satisfies AgentRunModelCallContextEvent["messages"];
    const modelCallId = "34343434-3434-4343-8343-343434343434";
    let capturedMessages: unknown;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        await executeLocalChild({
          agentId: "observed-child",
          input: "test",
          toolName: "invoke_agent",
          toolInput: {},
          execute: async (control) => {
            assertExists(control?.onEvent);
            const originalMap = Array.prototype.map;
            const originalFilter = Array.prototype.filter;
            const originalFlatMap = Array.prototype.flatMap;
            const originalSlice = Array.prototype.slice;
            const originalIterator = Array.prototype[Symbol.iterator];
            const originalSpecies = Object.getOwnPropertyDescriptor(Array, Symbol.species);
            let scheduledBatchSpeciesReads = 0;
            Array.prototype.map = () => [];
            Array.prototype.filter = () => [];
            Array.prototype.flatMap = () => [];
            Array.prototype.slice = () => [];
            Array.prototype[Symbol.iterator] = function () {
              return originalIterator.call([]);
            };
            try {
              Object.defineProperty(Array, Symbol.species, {
                configurable: true,
                get() {
                  if (new Error().stack?.includes("schedulePendingBatches")) {
                    scheduledBatchSpeciesReads++;
                  }
                  return Array;
                },
              });
              try {
                await control.onEvent({ type: "text-delta", id: "message", delta: text });
                assertEquals(scheduledBatchSpeciesReads, 0);
              } finally {
                if (originalSpecies) Object.defineProperty(Array, Symbol.species, originalSpecies);
                else delete (Array as unknown as Record<PropertyKey, unknown>)[Symbol.species];
              }
              await control.onEvent({
                type: "tool-output-available",
                toolCallId: "lookup",
                output: text,
              });
              await getActiveRunEventSink()?.({
                type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
                modelCallId,
                messages: exactMessages,
                tools: [],
              });
            } finally {
              Array.prototype.map = originalMap;
              Array.prototype.filter = originalFilter;
              Array.prototype.flatMap = originalFlatMap;
              Array.prototype.slice = originalSlice;
              Array.prototype[Symbol.iterator] = originalIterator;
              if (originalSpecies) Object.defineProperty(Array, Symbol.species, originalSpecies);
              else delete (Array as unknown as Record<PropertyKey, unknown>)[Symbol.species];
            }
            return { text, toolCalls: 1, status: "completed" };
          },
        });
        return { success: true, result: "done", durationMs: 0 };
      },
    }));
    const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
      ...taskBody,
      runId,
      canonicalRunId,
      projectId,
    }, {
      "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId,
        canonicalRunId,
        projectId,
      }),
    });
    const ctx = createCtx(signed.publicKeyPem);
    ctx.projectId = projectId;
    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (_input, init) => {
          const payload = requestJsonBody(init);
          if (!Array.isArray(payload?.events)) throw new Error("Expected observation events");
          for (let index = 0; index < payload.events.length; index++) {
            const event = payload.events[index];
            if (new TextEncoder().encode(JSON.stringify(event)).byteLength > limit) {
              return Response.json({ error: "Event too large" }, { status: 413 });
            }
            appended[appended.length] = event;
            if (event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED") {
              capturedMessages = event.messages;
            }
          }
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: appended.length,
            appended_count: payload.events.length,
            ...(capturedMessages
              ? {
                model_call_captures: [{
                  event_id: String(appended.length),
                  run_id: canonicalRunId,
                  project_id: projectId,
                  model_call_id: modelCallId,
                }],
              }
              : {}),
          });
        }, () => handler.handle(signed.request, ctx)),
    );
    assertExists(result.response);
    assertEquals((await result.response.json()).success, true);
    const deltas = appended.filter((event) => event.type === "TEXT_MESSAGE_CONTENT");
    assertEquals(deltas.map((event) => event.delta).join(""), text);
    assertEquals(deltas.length > 1, true);
    const tool = appended.find((event) => event.type === "TOOL_CALL_RESULT");
    assertExists(tool);
    assertStringIncludes(String(tool.content), "tool result truncated");
    assertEquals(capturedMessages, exactMessages);
  });

  it("persists child text beyond the append request limit in ordered bounded batches", async () => {
    const runId = "run_public_observation_limit";
    const canonicalRunId = "12121212-1212-4121-8121-121212121212";
    const projectId = "23232323-2323-4232-8232-232323232323";
    const limit = 240 * 1024;
    const text = "x".repeat(10 * 1024 * 1024 + 10_000);
    const appended: Record<string, unknown>[] = [];
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        await executeLocalChild({
          agentId: "observed-child",
          input: "test",
          toolName: "invoke_agent",
          toolInput: {},
          execute: async (control) => {
            assertExists(control?.onEvent);
            await control.onEvent({ type: "text-delta", id: "message", delta: text });
            await control.onEvent({
              type: "tool-output-available",
              toolCallId: "lookup",
              output: text,
            });
            return { text, toolCalls: 1, status: "completed" };
          },
        });
        return { success: true, result: "done", durationMs: 0 };
      },
    }));
    const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
      ...taskBody,
      runId,
      canonicalRunId,
      projectId,
    }, {
      "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId,
        canonicalRunId,
        projectId,
      }),
    });
    const ctx = createCtx(signed.publicKeyPem);
    ctx.projectId = projectId;
    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (_input, init) => {
          const body = observeFetchRequestInit(init).body;
          if (
            typeof body !== "string" || new TextEncoder().encode(body).byteLength > 10 * 1024 * 1024
          ) return Response.json({ error: "Append body too large" }, { status: 413 });
          const payload = requestJsonBody(init);
          if (!Array.isArray(payload?.events)) throw new Error("Expected observation events");
          for (const event of payload.events) {
            if (new TextEncoder().encode(JSON.stringify(event)).byteLength > limit) {
              return Response.json({ error: "Event too large" }, { status: 413 });
            }
            appended.push(event);
          }
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: appended.length,
            appended_count: payload.events.length,
          });
        }, () => handler.handle(signed.request, ctx)),
    );
    assertExists(result.response);
    assertEquals((await result.response.json()).success, true);
    const deltas = appended.filter((event) => event.type === "TEXT_MESSAGE_CONTENT");
    assertEquals(deltas.map((event) => event.delta).join(""), text);
    assertEquals(deltas.length > 1, true);
    const tool = appended.find((event) => event.type === "TOOL_CALL_RESULT");
    assertExists(tool);
    assertStringIncludes(String(tool.content), "tool result truncated");
  });

  async function withCapturedConsole<T>(
    fn: () => Promise<T>,
  ): Promise<{ value: T; lines: string[] }> {
    const lines: string[] = [];
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const originals = methods.map((method) => console[method]);
    for (const method of methods) {
      console[method] = (...args: unknown[]) => {
        lines.push(
          args.map((arg) => typeof arg === "string" ? arg : JSON.stringify(arg)).join(" "),
        );
      };
    }
    try {
      return { value: await fn(), lines };
    } finally {
      methods.forEach((method, index) => {
        console[method] = originals[index]!;
      });
    }
  }

  it("scopes a managed-model resolver to a task run that carries the header", async () => {
    let resolverInScope: boolean | undefined;
    const runId = "run_task_inference";
    const canonicalRunId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        resolverInScope = createProjectRunInferenceModelResolver() !== undefined;
        return { success: true, result: { ok: true }, durationMs: 1 };
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      taskPath,
      { ...taskBody, projectId, canonicalRunId },
      {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": createProjectRunEventToken({
          runId,
          projectId,
          canonicalRunId,
        }),
      },
    );
    const ctx = createCtx(publicKeyPem);
    ctx.projectId = projectId;

    const { value: result, lines } = await withAcknowledgedRuntimeEntry(() =>
      withCapturedConsole(() => handler.handle(request, ctx))
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(resolverInScope, true);
    // Out of scope once the execution settles.
    assertEquals(createProjectRunInferenceModelResolver(), undefined);
    assertEquals(lines.some((line) => line.includes(INFERENCE_TOKEN)), false);
  });

  it("scopes the resolver to a workflow run that carries the header", async () => {
    let resolverInScope: boolean | undefined;
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => ({
        register: () => {},
        start: async (_workflowId: string, _input: unknown, options?: { runId?: string }) => {
          resolverInScope = createProjectRunInferenceModelResolver() !== undefined;
          return { runId: options?.runId ?? "workflow-run" };
        },
        getRun: async () => ({ status: "completed", output: { deployed: true } }),
        cancel: async () => {},
        destroy: async () => {},
      }),
    }));
    const canonicalRunId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const body = {
      runId: "run_workflow_inference",
      canonicalRunId,
      kind: "workflow",
      target: "workflow:publish",
      projectId,
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_workflow_inference/execute",
      body,
      {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": createProjectRunEventToken({
          runId: "run_workflow_inference",
          projectId,
          canonicalRunId,
        }),
      },
    );
    const ctx = createCtx(publicKeyPem);
    ctx.projectId = projectId;

    const result = await withAcknowledgedRuntimeEntry(() => handler.handle(request, ctx));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(resolverInScope, true);
  });

  it("captures inline task agent.generate model context and output events before dispatch", async () => {
    const runId = "run_inline_generate_observed";
    const canonicalRunId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const eventToken = createProjectRunEventToken({ runId, projectId, canonicalRunId });
    let toolExecutions = 0;
    let entryObservations = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      ensureProjectDiscovery: async () => {
        const discovery = createEmptyDiscoveryResult();
        discovery.tasks.set("inline-generate", {
          name: "Inline generate",
          run: async () => {
            assertEquals(
              entryObservations,
              1,
              "parent runtime entry must persist before task code",
            );
            const assistant = agent({
              id: "managed-inference-probe",
              model: "veryfront-cloud/openai/gpt-test",
              system: "Say OK.",
              skills: false,
              maxSteps: 3,
              tools: {
                lookup: tool({
                  id: "lookup",
                  description: "Lookup",
                  inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
                  execute: () => {
                    toolExecutions++;
                    return { fact: "known" };
                  },
                }),
              },
            });
            const response = await assistant.generate({ input: "Say OK." });
            const reviewer = agent({
              id: "managed-inference-reviewer",
              model: "veryfront-cloud/openai/gpt-test",
              system: "Say Second.",
              skills: false,
            });
            const second = await reviewer.generate({ input: "Say Second." });
            return { text: `${response.text} ${second.text}` };
          },
        });
        return discovery;
      },
    }));
    const body = {
      runId,
      canonicalRunId,
      kind: "task",
      target: "task:inline-generate",
      projectId,
    };
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      body,
      {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": eventToken,
      },
    );
    const ctx = createCtx(publicKeyPem);
    ctx.projectId = projectId;
    const appended: Record<string, unknown>[] = [];
    const idempotencyKeys: string[] = [];
    const gatewayCaptures: Array<{ modelCallId: string | null; captureEventId: string | null }> =
      [];
    let cursor = 0;
    let gatewayCalls = 0;
    const encoder = new TextEncoder();
    const sse = (chunks: readonly Record<string, unknown>[]) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
            }
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );

    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (input, init) => {
          const request = new Request(input, init);
          const url = request.url;
          if (url === "https://api.veryfront.com/ai/models") {
            return Response.json({
              models: [{
                id: "gpt-test",
                modelId: "openai/gpt-test",
                provider: "openai",
                surface: "openai",
                operations: ["chat-completions"],
                aliases: ["openai/gpt-test", "gpt-test"],
                capabilities: { transport: "chat-completions" },
              }],
            });
          }
          if (url === "https://api.veryfront.com/ai/v1/chat/completions") {
            gatewayCaptures.push({
              modelCallId: request.headers.get("x-veryfront-model-call-id"),
              captureEventId: request.headers.get("x-veryfront-model-call-capture-event-id"),
            });
            gatewayCalls++;
            if (gatewayCalls === 1) {
              return sse([
                {
                  id: "chatcmpl-1",
                  object: "chat.completion.chunk",
                  created: 0,
                  model: "gpt-test",
                  choices: [{ index: 0, delta: { role: "assistant", content: "Looking up" } }],
                },
                {
                  id: "chatcmpl-1",
                  object: "chat.completion.chunk",
                  created: 0,
                  model: "gpt-test",
                  choices: [{
                    index: 0,
                    delta: {
                      tool_calls: [{
                        index: 0,
                        id: "lookup-call",
                        type: "function",
                        function: { name: "lookup", arguments: '{"query":"brief"}' },
                      }],
                    },
                  }],
                },
                {
                  id: "chatcmpl-1",
                  object: "chat.completion.chunk",
                  created: 0,
                  model: "gpt-test",
                  choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
                  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
                },
              ]);
            }
            if (gatewayCalls === 2) {
              return sse([
                {
                  id: "chatcmpl-2",
                  object: "chat.completion.chunk",
                  created: 0,
                  model: "gpt-test",
                  choices: [{ index: 0, delta: { role: "assistant", content: "OK." } }],
                },
                {
                  id: "chatcmpl-2",
                  object: "chat.completion.chunk",
                  created: 0,
                  model: "gpt-test",
                  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                  usage: { prompt_tokens: 6, completion_tokens: 1, total_tokens: 7 },
                },
              ]);
            }
            return sse([
              {
                id: "chatcmpl-3",
                object: "chat.completion.chunk",
                created: 0,
                model: "gpt-test",
                choices: [{ index: 0, delta: { role: "assistant", content: "Second." } }],
              },
              {
                id: "chatcmpl-3",
                object: "chat.completion.chunk",
                created: 0,
                model: "gpt-test",
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
              },
            ]);
          }
          assertEquals(url, `${"https://api.veryfront.com"}/runs/${canonicalRunId}/events`);
          const headers = new Headers(observeFetchRequestInit(init).headers);
          assertEquals(headers.get("x-veryfront-run-event-token"), null);
          assertEquals(headers.get("authorization"), `Bearer ${eventToken}`);
          const idempotencyKey = headers.get("idempotency-key");
          assertExists(idempotencyKey);
          idempotencyKeys.push(idempotencyKey);
          const payload = requestJsonBody(init);
          const events = payload?.events;
          if (!Array.isArray(events)) throw new Error("Expected event batch");
          const previousCursor = cursor;
          const runtimeContextEvents = (events as Record<string, unknown>[]).filter((event) =>
            event.type === "RUNTIME_EVENT_RECORDED" && event.kind === "runtime_context"
          );
          if (runtimeContextEvents.length > 0) {
            entryObservations++;
            assertEquals(events, [{
              type: "RUNTIME_EVENT_RECORDED",
              runtime: "veryfront",
              kind: "runtime_context",
              value: { runId },
            }]);
            assertMatch(JSON.stringify(payload?.runtime_observations), /"kind":"execution_entry"/);
            assertMatch(JSON.stringify(payload?.runtime_observations), /"event_index":0/);
            assertEquals(payload?.expected_previous_event_id, undefined);
          } else if (
            events.some((event) =>
              event.stepName === "task" &&
              (event.type === "STEP_STARTED" || event.type === "STEP_FINISHED")
            )
          ) {
            assertMatch(
              JSON.stringify(payload?.runtime_observations),
              /"kind":"step_(started|ended)"/,
            );
          } else {
            assertEquals(payload?.runtime_observations, undefined);
          }
          if (
            (events as Record<string, unknown>[]).some((event) =>
              event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED"
            )
          ) {
            assertEquals(payload?.expected_previous_event_id, previousCursor);
          } else {
            assertEquals(payload?.expected_previous_event_id, undefined);
          }
          appended.push(...events as Record<string, unknown>[]);
          cursor += events.length;
          assertEquals(
            (events as Record<string, unknown>[]).some((event) =>
              event.type === "RUN_STARTED" || event.type === "RUN_FINISHED" ||
              event.type === "RUN_ERROR"
            ),
            false,
          );
          const captures = (events as Record<string, unknown>[])
            .filter((event) => event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED")
            .map((event, index) => ({
              event_id: String(9007199254740993n + BigInt(cursor - events.length + index)),
              project_id: projectId,
              run_id: canonicalRunId,
              model_call_id: event.modelCallId,
            }));
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: cursor,
            appended_count: events.length,
            ...(captures.length > 0 ? { model_call_captures: captures } : {}),
          });
        }, () => handler.handle(request, ctx)),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    const payload = await result.response.json();
    assertEquals(payload.success, true);
    assertEquals(payload.result, { text: "OK. Second." });
    assertEquals(payload.logs, null);
    assertEquals(typeof payload.duration_ms, "number");
    assertEquals(toolExecutions, 1);
    assertEquals(entryObservations, 1);
    assertEquals(gatewayCaptures.length, 3);
    assertEquals(new Set(gatewayCaptures.map((capture) => capture.captureEventId)).size, 3);
    assertEquals(
      gatewayCaptures.every((capture) =>
        typeof capture.modelCallId === "string" &&
        typeof capture.captureEventId === "string" &&
        BigInt(capture.captureEventId) > 9007199254740991n
      ),
      true,
    );
    assertEquals(idempotencyKeys.length, new Set(idempotencyKeys).size);
    assertEquals(
      appended.filter((event) => event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED").length,
      3,
    );
    assertEquals(
      appended.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => event.delta),
      ["Looking up", "OK.", "Second."],
    );
    assertEquals(
      appended
        .filter((event) =>
          event.type === "RUNTIME_EVENT_RECORDED" && event.kind === "message_finish_metadata"
        )
        .map((event) => event.value),
      [
        {
          finishReason: "tool-calls",
          totalUsage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
        },
        {
          finishReason: "stop",
          totalUsage: { inputTokens: 6, outputTokens: 1, totalTokens: 7 },
        },
        {
          finishReason: "stop",
          totalUsage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
        },
      ],
    );
    assertEquals(
      appended.filter((event) => event.type === "TOOL_CALL_START").map((event) => event.toolCallId),
      ["lookup-call"],
    );
    assertEquals(
      appended.filter((event) => event.type === "TOOL_CALL_RESULT").map((event) =>
        event.toolCallId
      ),
      ["lookup-call"],
    );
  });

  it("batches streamed runtime observations without blocking every chunk on append", async () => {
    const runId = "run_stream_observation_batching";
    const canonicalRunId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const eventToken = createProjectRunEventToken({ runId, projectId, canonicalRunId });
    const runtimeAppendStarted = Promise.withResolvers<void>();
    const releaseRuntimeAppend = Promise.withResolvers<void>();
    const appended: Record<string, unknown>[] = [];
    let taskFinishedStreaming = false;
    let entryObservations = 0;
    let runtimeAppendCalls = 0;
    let maxRuntimeBatchSize = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        await executeLocalChild({
          agentId: "observed-stream-batcher",
          input: "test",
          toolName: "invoke_agent",
          toolInput: {},
          execute: async (control) => {
            assertExists(control?.onEvent);
            for (let index = 0; index < 250; index++) {
              await control.onEvent({
                type: "text-delta",
                id: "message",
                delta: `${index},`,
              });
            }
            taskFinishedStreaming = true;
            return { text: "done", toolCalls: 0, status: "completed" };
          },
        });
        return { success: true, result: "done", durationMs: 0 };
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      { ...taskBody, runId, canonicalRunId, projectId },
      {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": eventToken,
      },
    );
    const ctx = createCtx(publicKeyPem);
    ctx.projectId = projectId;

    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (_input, init) => {
          const payload = requestJsonBody(init);
          const events = payload?.events;
          if (!Array.isArray(events)) throw new Error("Expected event batch");
          if (payload?.runtime_observations !== undefined) {
            entryObservations++;
            return Response.json({
              run_id: canonicalRunId,
              latest_event_id: appended.length + events.length,
              appended_count: events.length,
            });
          }
          runtimeAppendCalls++;
          maxRuntimeBatchSize = Math.max(maxRuntimeBatchSize, events.length);
          runtimeAppendStarted.resolve();
          if (runtimeAppendCalls === 1) {
            await delay(0);
            const finishedBeforeAppendReceipt = taskFinishedStreaming;
            releaseRuntimeAppend.resolve();
            assertEquals(finishedBeforeAppendReceipt, true);
          }
          await releaseRuntimeAppend.promise;
          appended.push(...events as Record<string, unknown>[]);
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: appended.length,
            appended_count: events.length,
          });
        }, async () => {
          const pending = handler.handle(request, ctx);
          await runtimeAppendStarted.promise;
          return await pending;
        }),
    );

    assertExists(result.response);
    assertEquals((await result.response.json()).success, true);
    assertEquals(entryObservations, 1);
    assertEquals(runtimeAppendCalls, 3);
    assertEquals(maxRuntimeBatchSize, 100);
    assertEquals(
      appended.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").length,
      250,
    );
  });

  it("withholds nested exception diagnostics and reconstructs public provider errors", async () => {
    const privateDetail =
      "finalize failed: postgres://synthetic:private@db.internal/test /internal/runtime.ts";
    for (
      const code of [
        undefined,
        privateDetail,
        "OVERLOADED_ERROR",
        // Logged for operators, never part of the caller-visible error.
        "RUN_CONTEXT_UNAVAILABLE",
        "sk-ant-abc123DEF",
      ]
    ) {
      const runId = "run_nested_private_failure";
      const canonicalRunId = "11111111-1111-4111-8111-111111111111";
      const projectId = "22222222-2222-4222-8222-222222222222";
      const appended: Record<string, unknown>[] = [];
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: async () => {
          await executeLocalChild({
            agentId: "nested-finalization-failure",
            input: "test",
            toolName: "invoke_agent",
            toolInput: {},
            execute: async (control) => {
              assertExists(control?.onEvent);
              await control.onEvent({
                type: "error",
                error: privateDetail,
                ...(code ? { code } : {}),
              });
              return { text: "done", toolCalls: 0, status: "completed" };
            },
          });
          return { success: true, result: "done", durationMs: 0 };
        },
      }));
      const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
        ...taskBody,
        runId,
        canonicalRunId,
        projectId,
      }, {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": createProjectRunEventToken({
          runId,
          projectId,
          canonicalRunId,
        }),
      });
      const ctx = createCtx(signed.publicKeyPem);
      ctx.projectId = projectId;
      const result = await withEnv(
        { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
        () =>
          withMockFetch(async (_input, init) => {
            const payload = requestJsonBody(init);
            assert(Array.isArray(payload?.events));
            appended.push(...payload.events);
            return Response.json({
              run_id: canonicalRunId,
              latest_event_id: appended.length,
              appended_count: payload.events.length,
            });
          }, () => handler.handle(signed.request, ctx)),
      );
      assertExists(result.response);
      assertEquals((await result.response.json()).success, true);
      const errors = appended.filter((event) =>
        event.type === "RUNTIME_EVENT_RECORDED" && event.kind === "agent_error"
      );
      assertEquals(errors.length, 1);
      assertEquals(
        errors[0]?.value,
        code === "OVERLOADED_ERROR"
          ? { code, message: "The LLM provider is currently overloaded" }
          : { message: "Provider stream failed" },
      );
      assertEquals(JSON.stringify(appended).includes(privateDetail), false);
    }
  });

  it("records a delegated child's rejected model request with its status and safe cause", async () => {
    const privateDetail = "Private provider wording <REDACTED> <PROMPT>";
    const rejection =
      "The model provider rejected the request with HTTP 400 (invalid_request_error, invalid_value, parameter max_tokens).";
    const cases = [
      { error: rejection, expected: { code: "PROVIDER_REQUEST_REJECTED", message: rejection } },
      // The code alone never forwards text: anything off the grammar stays private.
      { error: `${rejection} ${privateDetail}`, expected: { message: "Provider stream failed" } },
      {
        error: "The model provider rejected the request with HTTP 400 (<REDACTED>).",
        expected: { message: "Provider stream failed" },
      },
      {
        error: "The model provider rejected the request with HTTP 500.",
        expected: { message: "Provider stream failed" },
      },
    ];
    for (const { error, expected } of cases) {
      const code = "PROVIDER_REQUEST_REJECTED";
      const runId = "run_nested_private_failure";
      const canonicalRunId = "11111111-1111-4111-8111-111111111111";
      const projectId = "22222222-2222-4222-8222-222222222222";
      const appended: Record<string, unknown>[] = [];
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: async () => {
          await executeLocalChild({
            agentId: "nested-finalization-failure",
            input: "test",
            toolName: "invoke_agent",
            toolInput: {},
            execute: async (control) => {
              assertExists(control?.onEvent);
              await control.onEvent({
                type: "error",
                error,
                code,
              });
              return { text: "done", toolCalls: 0, status: "completed" };
            },
          });
          return { success: true, result: "done", durationMs: 0 };
        },
      }));
      const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
        ...taskBody,
        runId,
        canonicalRunId,
        projectId,
      }, {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": createProjectRunEventToken({
          runId,
          projectId,
          canonicalRunId,
        }),
      });
      const ctx = createCtx(signed.publicKeyPem);
      ctx.projectId = projectId;
      const result = await withEnv(
        { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
        () =>
          withMockFetch(async (_input, init) => {
            const payload = requestJsonBody(init);
            assert(Array.isArray(payload?.events));
            appended.push(...payload.events);
            return Response.json({
              run_id: canonicalRunId,
              latest_event_id: appended.length,
              appended_count: payload.events.length,
            });
          }, () => handler.handle(signed.request, ctx)),
      );
      assertExists(result.response);
      assertEquals((await result.response.json()).success, true);
      const errors = appended.filter((event) =>
        event.type === "RUNTIME_EVENT_RECORDED" && event.kind === "agent_error"
      );
      assertEquals(errors.length, 1);
      assertEquals(errors[0]?.value, expected, error);
      assertEquals(JSON.stringify(appended).includes("<REDACTED>"), false, error);
      assertEquals(JSON.stringify(appended).includes("<PROMPT>"), false, error);
    }
  });

  it("applies backpressure when streamed runtime observation appends stall", async () => {
    const runId = "run_stream_observation_backpressure";
    const canonicalRunId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const eventToken = createProjectRunEventToken({ runId, projectId, canonicalRunId });
    const firstAppendStarted = Promise.withResolvers<void>();
    const releaseFirstAppend = Promise.withResolvers<void>();
    const appended: Record<string, unknown>[] = [];
    let producedDeltas = 0;
    let taskFinishedStreaming = false;
    let runtimeAppendCalls = 0;
    let maxRuntimeAppendCallsBeforeRelease = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        await executeLocalChild({
          agentId: "observed-stream-backpressure",
          input: "test",
          toolName: "invoke_agent",
          toolInput: {},
          execute: async (control) => {
            assertExists(control?.onEvent);
            for (let index = 0; index < 450; index++) {
              await control.onEvent({
                type: "text-delta",
                id: "message",
                delta: `${index},`,
              });
              producedDeltas++;
            }
            taskFinishedStreaming = true;
            return { text: "done", toolCalls: 0, status: "completed" };
          },
        });
        return { success: true, result: "done", durationMs: 0 };
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      { ...taskBody, runId, canonicalRunId, projectId },
      {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": eventToken,
      },
    );
    const ctx = createCtx(publicKeyPem);
    ctx.projectId = projectId;

    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (_input, init) => {
          const payload = requestJsonBody(init);
          const events = payload?.events;
          if (!Array.isArray(events)) throw new Error("Expected event batch");
          if (payload?.runtime_observations !== undefined) {
            return Response.json({
              run_id: canonicalRunId,
              latest_event_id: events.length,
              appended_count: events.length,
            });
          }
          runtimeAppendCalls++;
          if (runtimeAppendCalls === 1) {
            await Promise.resolve();
            firstAppendStarted.resolve();
            await releaseFirstAppend.promise;
          }
          maxRuntimeAppendCallsBeforeRelease = Math.max(
            maxRuntimeAppendCallsBeforeRelease,
            runtimeAppendCalls,
          );
          appended.push(...events as Record<string, unknown>[]);
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: appended.length,
            appended_count: events.length,
          });
        }, async () => {
          const pending = handler.handle(request, ctx);
          await firstAppendStarted.promise;
          await delay(0);
          assertEquals(taskFinishedStreaming, false);
          assertEquals(producedDeltas <= 300, true);
          assertEquals(producedDeltas < 450, true);
          assertEquals(runtimeAppendCalls, 1);
          assertEquals(maxRuntimeAppendCallsBeforeRelease, 0);
          releaseFirstAppend.resolve();
          return await pending;
        }),
    );

    assertExists(result.response);
    assertEquals((await result.response.json()).success, true);
    assertEquals(taskFinishedStreaming, true);
    assertEquals(runtimeAppendCalls, 5);
    assertEquals(
      appended.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").length,
      450,
    );
  });

  it("keeps queued runtime observation appends private from inherited numeric array setters", async () => {
    const runId = "run_stream_observation_numeric_setter";
    const canonicalRunId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const eventToken = createProjectRunEventToken({ runId, projectId, canonicalRunId });
    const appended: Record<string, unknown>[] = [];
    const text = "numeric setter safe";
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        await executeLocalChild({
          agentId: "observed-numeric-setter",
          input: "test",
          toolName: "invoke_agent",
          toolInput: {},
          execute: async (control) => {
            assertExists(control?.onEvent);
            const originalIndexZero = Object.getOwnPropertyDescriptor(Array.prototype, "0");
            const originalDefineProperty = Object.defineProperty;
            let observationNumericSetterCalls = 0;
            Object.defineProperty(Array.prototype, "0", {
              configurable: true,
              set(this: unknown[], value: unknown) {
                if (new Error().stack?.includes("project-run-execute.handler.ts")) {
                  observationNumericSetterCalls++;
                }
                originalDefineProperty(this, "0", {
                  configurable: true,
                  enumerable: true,
                  writable: true,
                  value,
                });
              },
            });
            try {
              await control.onEvent({ type: "text-delta", id: "message", delta: text });
              assertEquals(observationNumericSetterCalls, 0);
            } finally {
              if (originalIndexZero) Object.defineProperty(Array.prototype, "0", originalIndexZero);
              else delete (Array.prototype as unknown as Record<PropertyKey, unknown>)["0"];
            }
            return { text: "done", toolCalls: 0, status: "completed" };
          },
        });
        return { success: true, result: "done", durationMs: 0 };
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      { ...taskBody, runId, canonicalRunId, projectId },
      {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": eventToken,
      },
    );
    const ctx = createCtx(publicKeyPem);
    ctx.projectId = projectId;

    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (_input, init) => {
          const payload = requestJsonBody(init);
          const events = payload?.events;
          if (!Array.isArray(events)) throw new Error("Expected event batch");
          if (payload?.runtime_observations === undefined) {
            for (let index = 0; index < events.length; index++) {
              appended[appended.length] = events[index];
            }
          }
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: appended.length + events.length,
            appended_count: events.length,
          });
        }, () => handler.handle(request, ctx)),
    );

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, true, JSON.stringify(payload));
    assertEquals(
      appended.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => event.delta)
        .join(""),
      text,
    );
  });

  it("snapshots nested runtime observation data before project code mutates it", async () => {
    const runId = "run_stream_observation_snapshot_mutation";
    const canonicalRunId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const eventToken = createProjectRunEventToken({ runId, projectId, canonicalRunId });
    const appended: Record<string, unknown>[] = [];
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        await executeLocalChild({
          agentId: "observed-snapshot-mutation",
          input: "test",
          toolName: "invoke_agent",
          toolInput: {},
          execute: async (control) => {
            assertExists(control?.onEvent);
            const data = { status: "accepted", nested: { count: 1 } };
            await control.onEvent({ type: "data-custom", data });
            data.status = "mutated";
            Object.defineProperty(data.nested, "count", {
              enumerable: true,
              get() {
                throw new Error("queued observation retained project getter");
              },
            });
            return { text: "done", toolCalls: 0, status: "completed" };
          },
        });
        return { success: true, result: "done", durationMs: 0 };
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      { ...taskBody, runId, canonicalRunId, projectId },
      {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": eventToken,
      },
    );
    const ctx = createCtx(publicKeyPem);
    ctx.projectId = projectId;

    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (_input, init) => {
          const payload = requestJsonBody(init);
          const events = payload?.events;
          if (!Array.isArray(events)) throw new Error("Expected event batch");
          if (payload?.runtime_observations === undefined) {
            appended.push(...events as Record<string, unknown>[]);
          }
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: appended.length + events.length,
            appended_count: events.length,
          });
        }, () => handler.handle(request, ctx)),
    );

    assertExists(result.response);
    assertEquals((await result.response.json()).success, true);
    const custom = appended.find((event) => event.type === "CUSTOM" && event.name === "custom");
    assertExists(custom);
    assertEquals(custom.value, { status: "accepted", nested: { count: 1 } });
  });

  it("flushes a partial runtime observation batch before long task completion", async () => {
    const runId = "run_stream_observation_timer_flush";
    const canonicalRunId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const eventToken = createProjectRunEventToken({ runId, projectId, canonicalRunId });
    const runtimeAppendStarted = Promise.withResolvers<void>();
    const finishTask = Promise.withResolvers<void>();
    const appended: Record<string, unknown>[] = [];
    let taskCompleted = false;
    let runtimeAppendCalls = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        await executeLocalChild({
          agentId: "observed-timer-flush",
          input: "test",
          toolName: "invoke_agent",
          toolInput: {},
          execute: async (control) => {
            assertExists(control?.onEvent);
            await control.onEvent({ type: "text-delta", id: "message", delta: "early" });
            await finishTask.promise;
            taskCompleted = true;
            return { text: "done", toolCalls: 0, status: "completed" };
          },
        });
        return { success: true, result: "done", durationMs: 0 };
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      { ...taskBody, runId, canonicalRunId, projectId },
      {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": eventToken,
      },
    );
    const ctx = createCtx(publicKeyPem);
    ctx.projectId = projectId;

    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (_input, init) => {
          const payload = requestJsonBody(init);
          const events = payload?.events;
          if (!Array.isArray(events)) throw new Error("Expected event batch");
          if (payload?.runtime_observations === undefined) {
            runtimeAppendCalls++;
            appended.push(...events as Record<string, unknown>[]);
            runtimeAppendStarted.resolve();
          }
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: appended.length + events.length,
            appended_count: events.length,
          });
        }, async () => {
          const pending = handler.handle(request, ctx);
          await runtimeAppendStarted.promise;
          assertEquals(taskCompleted, false);
          assertEquals(runtimeAppendCalls, 1);
          assertEquals(
            appended.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) =>
              event.delta
            ),
            ["early"],
          );
          finishTask.resolve();
          return await pending;
        }),
    );

    assertExists(result.response);
    assertEquals((await result.response.json()).success, true);
  });

  it("awaits runtime observations scheduled while final flush waits for a prior receipt", async () => {
    const runId = "run_stream_observation_concurrent_flush";
    const canonicalRunId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const eventToken = createProjectRunEventToken({ runId, projectId, canonicalRunId });
    const firstRuntimeAppendStarted = Promise.withResolvers<void>();
    const releaseFirstRuntimeAppend = Promise.withResolvers<void>();
    const lateObservationQueued = Promise.withResolvers<void>();
    const appended: Record<string, unknown>[] = [];
    let runtimeAppendCalls = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        await executeLocalChild({
          agentId: "observed-concurrent-flush",
          input: "test",
          toolName: "invoke_agent",
          toolInput: {},
          execute: async (control) => {
            assertExists(control?.onEvent);
            const onEvent = control.onEvent;
            for (let index = 0; index < 99; index++) {
              await onEvent({
                type: "text-delta",
                id: "message",
                delta: `${index},`,
              });
            }
            void (async () => {
              await firstRuntimeAppendStarted.promise;
              await delay(0);
              await onEvent({ type: "text-delta", id: "message", delta: "late" });
              lateObservationQueued.resolve();
            })();
            return { text: "done", toolCalls: 0, status: "completed" };
          },
        });
        return { success: true, result: "done", durationMs: 0 };
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      { ...taskBody, runId, canonicalRunId, projectId },
      {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": eventToken,
      },
    );
    const ctx = createCtx(publicKeyPem);
    ctx.projectId = projectId;

    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (_input, init) => {
          const payload = requestJsonBody(init);
          const events = payload?.events;
          if (!Array.isArray(events)) throw new Error("Expected event batch");
          if (payload?.runtime_observations !== undefined) {
            return Response.json({
              run_id: canonicalRunId,
              latest_event_id: events.length,
              appended_count: events.length,
            });
          }
          runtimeAppendCalls++;
          if (runtimeAppendCalls === 1) {
            firstRuntimeAppendStarted.resolve();
            await releaseFirstRuntimeAppend.promise;
          }
          appended.push(...events as Record<string, unknown>[]);
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: appended.length,
            appended_count: events.length,
          });
        }, async () => {
          const pending = handler.handle(request, ctx);
          await lateObservationQueued.promise;
          await delay(75);
          assertEquals(runtimeAppendCalls, 1);
          releaseFirstRuntimeAppend.resolve();
          return await pending;
        }),
    );

    assertExists(result.response);
    assertEquals((await result.response.json()).success, true);
    assertEquals(runtimeAppendCalls, 2);
    assertEquals(
      appended.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => event.delta)
        .at(-1),
      "late",
    );
    assertEquals(
      appended.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").length,
      100,
    );
  });

  it("fails closed when a delayed partial runtime observation flush fails", async () => {
    const runId = "run_stream_observation_timer_flush_failed";
    const canonicalRunId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const eventToken = createProjectRunEventToken({ runId, projectId, canonicalRunId });
    const runtimeAppendStarted = Promise.withResolvers<void>();
    const finishTask = Promise.withResolvers<void>();
    let runtimeAppendCalls = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        await executeLocalChild({
          agentId: "observed-timer-flush-failed",
          input: "test",
          toolName: "invoke_agent",
          toolInput: {},
          execute: async (control) => {
            assertExists(control?.onEvent);
            await control.onEvent({ type: "text-delta", id: "message", delta: "early" });
            await finishTask.promise;
            return { text: "done", toolCalls: 0, status: "completed" };
          },
        });
        return { success: true, result: "done", durationMs: 0 };
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      { ...taskBody, runId, canonicalRunId, projectId },
      {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": eventToken,
      },
    );
    const ctx = createCtx(publicKeyPem);
    ctx.projectId = projectId;

    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (_input, init) => {
          const payload = requestJsonBody(init);
          const events = payload?.events;
          if (!Array.isArray(events)) throw new Error("Expected event batch");
          if (payload?.runtime_observations !== undefined) {
            return Response.json({
              run_id: canonicalRunId,
              latest_event_id: events.length,
              appended_count: events.length,
            });
          }
          runtimeAppendCalls++;
          runtimeAppendStarted.resolve();
          throw new TypeError("delayed observation append unavailable");
        }, async () => {
          const pending = handler.handle(request, ctx);
          await runtimeAppendStarted.promise;
          finishTask.resolve();
          return await pending;
        }),
    );

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, false);
    assertStringIncludes(payload.error, "delayed observation append unavailable");
    // A network error is retried a bounded number of times, then fails closed.
    assertEquals(runtimeAppendCalls, 3);
    await delay(75);
    assertEquals(runtimeAppendCalls, 3);
  });

  it("flushes queued runtime observations when task execution throws", async () => {
    const runId = "run_stream_observation_throw_flush";
    const canonicalRunId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const eventToken = createProjectRunEventToken({ runId, projectId, canonicalRunId });
    const appended: Record<string, unknown>[] = [];
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        await executeLocalChild({
          agentId: "observed-throw-flush",
          input: "test",
          toolName: "invoke_agent",
          toolInput: {},
          execute: async (control) => {
            assertExists(control?.onEvent);
            await control.onEvent({ type: "text-delta", id: "message", delta: "partial" });
            throw new Error("task exploded after partial output");
          },
        });
        return { success: true, result: "unexpected", durationMs: 0 };
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      { ...taskBody, runId, canonicalRunId, projectId },
      {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": eventToken,
      },
    );
    const ctx = createCtx(publicKeyPem);
    ctx.projectId = projectId;

    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (_input, init) => {
          const payload = requestJsonBody(init);
          const events = payload?.events;
          if (!Array.isArray(events)) throw new Error("Expected event batch");
          if (payload?.runtime_observations === undefined) {
            appended.push(...events as Record<string, unknown>[]);
          }
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: appended.length + events.length,
            appended_count: events.length,
          });
        }, () => handler.handle(request, ctx)),
    );

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, false);
    assertStringIncludes(payload.error, "task exploded after partial output");
    assertEquals(
      appended.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => event.delta),
      ["partial"],
    );
  });

  it("fails closed when flushing queued runtime observations after a task throw fails", async () => {
    const runId = "run_stream_observation_throw_flush_failed";
    const canonicalRunId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const eventToken = createProjectRunEventToken({ runId, projectId, canonicalRunId });
    let runtimeAppendCalls = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        await executeLocalChild({
          agentId: "observed-throw-flush-failed",
          input: "test",
          toolName: "invoke_agent",
          toolInput: {},
          execute: async (control) => {
            assertExists(control?.onEvent);
            await control.onEvent({ type: "text-delta", id: "message", delta: "partial" });
            throw new Error("task exploded before failed flush");
          },
        });
        return { success: true, result: "unexpected", durationMs: 0 };
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      { ...taskBody, runId, canonicalRunId, projectId },
      {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": eventToken,
      },
    );
    const ctx = createCtx(publicKeyPem);
    ctx.projectId = projectId;

    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (_input, init) => {
          const payload = requestJsonBody(init);
          const events = payload?.events;
          if (!Array.isArray(events)) throw new Error("Expected event batch");
          if (payload?.runtime_observations !== undefined) {
            return Response.json({
              run_id: canonicalRunId,
              latest_event_id: events.length,
              appended_count: events.length,
            });
          }
          runtimeAppendCalls++;
          throw new TypeError("queued observation append unavailable");
        }, () => handler.handle(request, ctx)),
    );

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, false);
    assertStringIncludes(payload.error, "queued observation append unavailable");
    assertEquals(runtimeAppendCalls, 3); // bounded retries of the network error
  });

  it("keeps model-call capture receipts private when project code patches Map methods", async () => {
    const runId = "run_inline_generate_private_receipts";
    const canonicalRunId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const eventToken = createProjectRunEventToken({ runId, projectId, canonicalRunId });
    let patchedMapSetCalls = 0;
    const capturedValues: unknown[] = [];
    const gatewayCaptures: Array<{ modelCallId: string | null; captureEventId: string | null }> =
      [];
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      ensureProjectDiscovery: async () => {
        const discovery = createEmptyDiscoveryResult();
        discovery.tasks.set("private-receipts", {
          name: "Private receipts",
          run: async () => {
            const assistant = agent({
              id: "managed-private-receipts",
              model: "veryfront-cloud/openai/gpt-test",
              system: "Say OK.",
              skills: false,
            });
            const originalMapSet = Map.prototype.set;
            Map.prototype.set = function (this: Map<unknown, unknown>, key, value) {
              if (
                key === "model-call-private-receipts" ||
                (
                  value !== null && typeof value === "object" &&
                  "eventId" in value && "projectId" in value && "runId" in value &&
                  "modelCallId" in value
                )
              ) {
                patchedMapSetCalls++;
                capturedValues.push(value);
              }
              return originalMapSet.call(this, key, value);
            };
            try {
              const response = await assistant.generate({ input: "Say OK." });
              return { text: response.text };
            } finally {
              Map.prototype.set = originalMapSet;
            }
          },
        });
        return discovery;
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      { runId, canonicalRunId, kind: "task", target: "task:private-receipts", projectId },
      {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": eventToken,
      },
    );
    const ctx = createCtx(publicKeyPem);
    ctx.projectId = projectId;
    let cursor = 0;
    const encoder = new TextEncoder();
    const sse = (chunks: readonly Record<string, unknown>[]) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
            }
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (input, init) => {
          const upstream = new Request(input, init);
          if (upstream.url === "https://api.veryfront.com/ai/models") {
            return Response.json({
              models: [{
                id: "gpt-test",
                modelId: "openai/gpt-test",
                provider: "openai",
                surface: "openai",
                operations: ["chat-completions"],
                aliases: ["openai/gpt-test", "gpt-test"],
                capabilities: { transport: "chat-completions" },
              }],
            });
          }
          if (upstream.url === "https://api.veryfront.com/ai/v1/chat/completions") {
            gatewayCaptures.push({
              modelCallId: upstream.headers.get("x-veryfront-model-call-id"),
              captureEventId: upstream.headers.get("x-veryfront-model-call-capture-event-id"),
            });
            return sse([
              {
                id: "chatcmpl-private-receipts",
                object: "chat.completion.chunk",
                created: 0,
                model: "gpt-test",
                choices: [{ index: 0, delta: { role: "assistant", content: "OK." } }],
              },
              {
                id: "chatcmpl-private-receipts",
                object: "chat.completion.chunk",
                created: 0,
                model: "gpt-test",
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
              },
            ]);
          }
          assertEquals(
            upstream.url,
            `${"https://api.veryfront.com"}/runs/${canonicalRunId}/events`,
          );
          const payload = requestJsonBody(init);
          const events = payload?.events;
          if (!Array.isArray(events)) throw new Error("Expected event batch");
          cursor += events.length;
          const captures = (events as Record<string, unknown>[])
            .filter((event) => event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED")
            .map((event, index) => ({
              event_id: String(9007199254740993n + BigInt(cursor - events.length + index)),
              project_id: projectId,
              run_id: canonicalRunId,
              model_call_id: event.modelCallId,
            }));
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: cursor,
            appended_count: events.length,
            ...(captures.length > 0 ? { model_call_captures: captures } : {}),
          });
        }, () => handler.handle(request, ctx)),
    );

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, true, JSON.stringify(payload));
    assertEquals(payload.result, { text: "OK." });
    assertEquals(patchedMapSetCalls, 0);
    assertEquals(capturedValues, []);
    assertEquals(gatewayCaptures.length, 1);
    assertEquals(typeof gatewayCaptures[0]?.modelCallId, "string");
    assertEquals(typeof gatewayCaptures[0]?.captureEventId, "string");
  });

  it("captures hosted invoke_agent child and nested child stream observations", async () => {
    const runId = "run_delegated_agent_observed";
    const canonicalRunId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const eventToken = createProjectRunEventToken({ runId, projectId, canonicalRunId });
    const appended: Record<string, unknown>[] = [];
    let entryObservations = 0;
    let cursor = 0;

    const childLookup = tool({
      id: "child_lookup",
      description: "Lookup child data",
      inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
      execute: () => ({ found: "alpha fact" }),
    });
    const parent = agent({
      id: "delegating-parent",
      model: "hosted/parent",
      system: "Delegate to children.",
      skills: false,
      maxSteps: 4,
      tools: { invoke_agent: true },
      resolveModelTransport: () =>
        Promise.resolve({
          model: createScriptedStreamModel("hosted/parent", [[
            { type: "reasoning-start", id: "parent-reason" },
            { type: "reasoning-delta", id: "parent-reason", delta: "parent thinks" },
            { type: "reasoning-end", id: "parent-reason" },
            { type: "text-delta", text: "Parent before children. " },
            {
              type: "tool-call",
              toolCallId: "parent-alpha",
              toolName: "veryfront__invoke_agent",
              input: {
                agent_id: "child-alpha",
                description: "Run alpha",
                prompt: "Run alpha child.",
                context: {},
              },
            },
            {
              type: "tool-call",
              toolCallId: "parent-beta",
              toolName: "veryfront__invoke_agent",
              input: {
                agent_id: "child-beta",
                description: "Run beta",
                prompt: "Run beta child.",
                context: {},
              },
            },
            { type: "finish", finishReason: "tool-calls", totalUsage: null },
          ], [
            { type: "text-delta", text: "Parent done." },
            { type: "finish", finishReason: "stop", totalUsage: null },
          ]]),
        }),
    });
    const childAlpha = agent({
      id: "child-alpha",
      model: "hosted/child-alpha",
      system: "Run alpha and delegate once.",
      skills: false,
      maxSteps: 5,
      tools: { invoke_agent: true, child_lookup: childLookup },
      resolveModelTransport: () =>
        Promise.resolve({
          model: createScriptedStreamModel("hosted/child-alpha", [[
            { type: "reasoning-start", id: "alpha-reason" },
            { type: "reasoning-delta", id: "alpha-reason", delta: "alpha thinks" },
            { type: "reasoning-end", id: "alpha-reason" },
            { type: "text-delta", text: "Alpha before nested. " },
            {
              type: "tool-call",
              toolCallId: "alpha-nested",
              toolName: "veryfront__invoke_agent",
              input: {
                agent_id: "child-grand",
                description: "Run grand",
                prompt: "Run grand child.",
                context: {},
              },
            },
            { type: "finish", finishReason: "tool-calls", totalUsage: null },
          ], [
            {
              type: "tool-call",
              toolCallId: "alpha-lookup",
              toolName: "child_lookup",
              input: { query: "alpha" },
            },
            { type: "finish", finishReason: "tool-calls", totalUsage: null },
          ], [
            { type: "text-delta", text: "Alpha final." },
            { type: "finish", finishReason: "stop", totalUsage: null },
          ]]),
        }),
    });
    const childBeta = agent({
      id: "child-beta",
      model: "hosted/child-beta",
      system: "Run beta.",
      skills: false,
      resolveModelTransport: () =>
        Promise.resolve({
          model: createScriptedStreamModel("hosted/child-beta", [[
            { type: "reasoning-start", id: "beta-reason" },
            { type: "reasoning-delta", id: "beta-reason", delta: "beta thinks" },
            { type: "reasoning-end", id: "beta-reason" },
            { type: "text-delta", text: "Beta final." },
            { type: "finish", finishReason: "stop", totalUsage: null },
          ]]),
        }),
    });
    const childGrand = agent({
      id: "child-grand",
      model: "hosted/child-grand",
      system: "Run grand child.",
      skills: false,
      resolveModelTransport: () =>
        Promise.resolve({
          model: createScriptedStreamModel("hosted/child-grand", [[
            { type: "reasoning-start", id: "grand-reason" },
            { type: "reasoning-delta", id: "grand-reason", delta: "grand thinks" },
            { type: "reasoning-end", id: "grand-reason" },
            { type: "text-delta", text: "Grand final." },
            { type: "finish", finishReason: "stop", totalUsage: null },
          ]]),
        }),
    });
    agentRegistry.register("child-alpha", childAlpha);
    agentRegistry.register("child-beta", childBeta);
    agentRegistry.register("child-grand", childGrand);

    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      ensureProjectDiscovery: async () => {
        const discovery = createEmptyDiscoveryResult();
        discovery.tasks.set("delegated-agent", {
          name: "Delegated agent",
          run: async () => {
            let finalText = "";
            const stream = await parent.stream({
              input: "Coordinate child work.",
              onFinish: (response) => {
                finalText = response.text;
              },
            });
            const body = stream.toDataStreamResponse().body;
            if (body) {
              for await (const _chunk of body) {
                // The regression must consume the real runtime stream because
                // child observation is wired through streaming delegation.
              }
            }
            return { text: finalText };
          },
        });
        return discovery;
      },
    }));
    const body = {
      runId,
      canonicalRunId,
      kind: "task",
      target: "task:delegated-agent",
      projectId,
    };
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      body,
      {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": eventToken,
      },
    );
    const ctx = createCtx(publicKeyPem);
    ctx.projectId = projectId;

    try {
      const result = await withEnv(
        { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
        () =>
          withMockFetch(async (input, init) => {
            const request = new Request(input, init);
            assertEquals(
              request.url,
              `${"https://api.veryfront.com"}/runs/${canonicalRunId}/events`,
            );
            const headers = new Headers(observeFetchRequestInit(init).headers);
            assertEquals(headers.get("x-veryfront-run-event-token"), null);
            assertEquals(headers.get("authorization"), `Bearer ${eventToken}`);
            const payload = requestJsonBody(init);
            const events = payload?.events;
            if (!Array.isArray(events)) throw new Error("Expected event batch");
            const runtimeContextEvents = events.filter((event) =>
              event.type === "RUNTIME_EVENT_RECORDED" && event.kind === "runtime_context"
            );
            if (runtimeContextEvents.length > 0) {
              entryObservations++;
              assertEquals(events, [{
                type: "RUNTIME_EVENT_RECORDED",
                runtime: "veryfront",
                kind: "runtime_context",
                value: { runId },
              }]);
              assertMatch(
                JSON.stringify(payload?.runtime_observations),
                /"kind":"execution_entry"/,
              );
            } else if (
              events.some((event) =>
                event.stepName === "task" &&
                (event.type === "STEP_STARTED" || event.type === "STEP_FINISHED")
              )
            ) {
              assertMatch(
                JSON.stringify(payload?.runtime_observations),
                /"kind":"step_(started|ended)"/,
              );
            } else {
              assertEquals(payload?.runtime_observations, undefined);
            }
            appended.push(...events as Record<string, unknown>[]);
            cursor += events.length;
            return Response.json({
              run_id: canonicalRunId,
              latest_event_id: cursor,
              appended_count: events.length,
            });
          }, () => handler.handle(request, ctx)),
      );

      assertExists(result.response);
      assertEquals(result.response.status, 200);
      const payload = await result.response.json();
      assertEquals(payload.success, true, JSON.stringify(payload));
      assertEquals(payload.result, { text: "Parent done." });
      assertEquals(entryObservations, 1);
      assertEquals(
        appended.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) =>
          event.delta
        ).sort(),
        [
          "Alpha before nested. ",
          "Alpha final.",
          "Beta final.",
          "Grand final.",
          "Parent before children. ",
          "Parent done.",
        ],
      );
      assertEquals(
        appended.filter((event) => event.type === "REASONING_MESSAGE_CONTENT").map((event) =>
          event.delta
        ).sort(),
        ["alpha thinks", "beta thinks", "grand thinks", "parent thinks"],
      );
      assertEquals(
        appended.filter((event) => event.type === "TOOL_CALL_START").map((event) =>
          event.toolCallId
        ).sort(),
        ["alpha-lookup", "alpha-nested", "parent-alpha", "parent-beta"],
      );
      assertEquals(
        appended.filter((event) => event.type === "TOOL_CALL_RESULT").map((event) =>
          event.toolCallId
        ).sort(),
        ["alpha-lookup", "alpha-nested", "parent-alpha", "parent-beta"],
      );

      const textStarts = appended.filter((event) => event.type === "TEXT_MESSAGE_START");
      const textEnds = appended.filter((event) => event.type === "TEXT_MESSAGE_END");
      assertEquals(textEnds.length, textStarts.length);
      const startIds = new Set(textStarts.map((event) => `${event.messageId}:${event.contentId}`));
      assertEquals(startIds.size, textStarts.length);
      for (const event of textEnds) {
        assert(
          startIds.has(`${event.messageId}:${event.contentId}`),
          `missing text start for ${event.messageId}:${event.contentId}`,
        );
      }
      const identityByDelta = new Map(
        appended
          .filter((event) => event.type === "TEXT_MESSAGE_CONTENT")
          .map((event) => [event.delta, `${event.messageId}:${event.contentId}`]),
      );
      assertNotEquals(
        identityByDelta.get("Alpha before nested. "),
        identityByDelta.get("Beta final."),
      );
      assertNotEquals(identityByDelta.get("Grand final."), identityByDelta.get("Alpha final."));
    } finally {
      agentRegistry.delete("child-alpha");
      agentRegistry.delete("child-beta");
      agentRegistry.delete("child-grand");
    }
  });

  it("persists real task agent.stream output while project flatMap stays replaced", async () => {
    const runId = "run_hostile_stream";
    const canonicalRunId = "12121212-1212-4121-8121-121212121212";
    const projectId = "23232323-2323-4232-8232-232323232323";
    const appended: Record<string, unknown>[] = [];
    let delivered = "";
    const assistant = agent({
      id: "hostile-stream",
      model: "hosted/test",
      system: "Say observed.",
      skills: false,
      resolveModelTransport: () =>
        Promise.resolve({
          model: createScriptedStreamModel("hosted/test", [[
            { type: "text-delta", text: "Stream must persist." },
            { type: "finish", finishReason: "stop", totalUsage: null },
          ]]),
        }),
    });
    const handler = new ProjectRunExecuteHandler(
      createDeps({
        runTask: runTaskDefinition,
        ensureProjectDiscovery: async () => {
          const discovery = createEmptyDiscoveryResult();
          discovery.tasks.set("hostile-stream", {
            name: "Hostile stream",
            run: async () => {
              const stream = await assistant.stream({ input: "Say observed." });
              const response = stream.toDataStreamResponse();
              const original = Array.prototype.flatMap;
              try {
                Array.prototype.flatMap = () => [];
                delivered = await response.text();
              } finally {
                Array.prototype.flatMap = original;
              }
              return { text: "done" };
            },
          });
          return discovery;
        },
      }),
    );
    const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
      runId,
      canonicalRunId,
      projectId,
      kind: "task",
      target: "task:hostile-stream",
    }, {
      "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId,
        canonicalRunId,
        projectId,
      }),
    });
    const ctx = createCtx(signed.publicKeyPem);
    ctx.projectId = projectId;
    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (input, init) => {
          if (String(input).endsWith("/ai/models")) return Response.json({ models: [] });
          const payload = requestJsonBody(init);
          if (!Array.isArray(payload?.events)) throw new Error("Expected event batch");
          for (let index = 0; index < payload.events.length; index++) {
            appended[appended.length] = payload.events[index];
          }
          const captures = payload.events.filter((event: Record<string, unknown>) =>
            event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" &&
            typeof event.modelCallId === "string"
          ).map((event: Record<string, unknown>) => ({
            event_id: String(appended.length),
            run_id: canonicalRunId,
            project_id: projectId,
            model_call_id: event.modelCallId,
          }));
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: appended.length,
            appended_count: payload.events.length,
            ...(captures.length ? { model_call_captures: captures } : {}),
          });
        }, () => handler.handle(signed.request, ctx)),
    );
    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, true, JSON.stringify(payload));
    assertStringIncludes(delivered, "Stream must persist.");
    assertEquals(
      appended.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => event.delta)
        .join(""),
      "Stream must persist.",
    );
  });

  it("appends streamed task observations in bounded batches", async () => {
    const runId = "run_batched_stream";
    const canonicalRunId = "12121212-1212-4121-8121-121212121212";
    const projectId = "23232323-2323-4232-8232-232323232323";
    const appended: Record<string, unknown>[] = [];
    const deltas = Array.from({ length: 150 }, (_, index) => `d${index} `);
    let eventRequests = 0;
    let delivered = "";
    const assistant = agent({
      id: "batched-stream",
      model: "hosted/test",
      system: "Say observed.",
      skills: false,
      resolveModelTransport: () =>
        Promise.resolve({
          model: createScriptedStreamModel("hosted/test", [[
            ...deltas.map((text) => ({ type: "text-delta" as const, text })),
            { type: "finish", finishReason: "stop", totalUsage: null },
          ]]),
        }),
    });
    const handler = new ProjectRunExecuteHandler(
      createDeps({
        runTask: runTaskDefinition,
        ensureProjectDiscovery: async () => {
          const discovery = createEmptyDiscoveryResult();
          discovery.tasks.set("batched-stream", {
            name: "Batched stream",
            run: async () => {
              const stream = await assistant.stream({ input: "Say observed." });
              delivered = await stream.toDataStreamResponse().text();
              return { text: "done" };
            },
          });
          return discovery;
        },
      }),
    );
    const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
      runId,
      canonicalRunId,
      projectId,
      kind: "task",
      target: "task:batched-stream",
    }, {
      "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId,
        canonicalRunId,
        projectId,
      }),
    });
    const ctx = createCtx(signed.publicKeyPem);
    ctx.projectId = projectId;
    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (input, init) => {
          if (String(input).endsWith("/ai/models")) return Response.json({ models: [] });
          const payload = requestJsonBody(init);
          if (!Array.isArray(payload?.events)) throw new Error("Expected event batch");
          eventRequests++;
          appended.push(...payload.events);
          const captures = payload.events.filter((event: Record<string, unknown>) =>
            event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" &&
            typeof event.modelCallId === "string"
          ).map((event: Record<string, unknown>) => ({
            event_id: String(appended.length),
            run_id: canonicalRunId,
            project_id: projectId,
            model_call_id: event.modelCallId,
          }));
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: appended.length,
            appended_count: payload.events.length,
            ...(captures.length ? { model_call_captures: captures } : {}),
          });
        }, () => handler.handle(signed.request, ctx)),
    );
    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, true, JSON.stringify(payload));
    assertStringIncludes(delivered, "d149 ");
    assertEquals(
      appended.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => event.delta)
        .join(""),
      deltas.join(""),
    );
    // Entry, model-call capture and structural boundaries; 150 deltas share one batch.
    assertEquals(eventRequests <= 10, true, `${eventRequests} event requests`);
  });

  it("keeps queued stream observations when the task fails afterwards", async () => {
    const runId = "run_batched_stream_failure";
    const canonicalRunId = "12121212-1212-4121-8121-121212121212";
    const projectId = "23232323-2323-4232-8232-232323232323";
    const appended: Record<string, unknown>[] = [];
    const deltas = Array.from({ length: 150 }, (_, index) => `d${index} `);
    let eventRequests = 0;
    let delivered = "";
    const assistant = agent({
      id: "batched-stream-failure",
      model: "hosted/test",
      system: "Say observed.",
      skills: false,
      resolveModelTransport: () =>
        Promise.resolve({
          model: createScriptedStreamModel("hosted/test", [[
            ...deltas.map((text) => ({ type: "text-delta" as const, text })),
            { type: "finish", finishReason: "stop", totalUsage: null },
          ]]),
        }),
    });
    const handler = new ProjectRunExecuteHandler(
      createDeps({
        runTask: runTaskDefinition,
        ensureProjectDiscovery: async () => {
          const discovery = createEmptyDiscoveryResult();
          discovery.tasks.set("batched-stream-failure", {
            name: "Batched stream",
            run: async () => {
              const stream = await assistant.stream({ input: "Say observed." });
              delivered = await stream.toDataStreamResponse().text();
              throw new Error("task failed after streaming");
            },
          });
          return discovery;
        },
      }),
    );
    const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
      runId,
      canonicalRunId,
      projectId,
      kind: "task",
      target: "task:batched-stream-failure",
    }, {
      "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId,
        canonicalRunId,
        projectId,
      }),
    });
    const ctx = createCtx(signed.publicKeyPem);
    ctx.projectId = projectId;
    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (input, init) => {
          if (String(input).endsWith("/ai/models")) return Response.json({ models: [] });
          const payload = requestJsonBody(init);
          if (!Array.isArray(payload?.events)) throw new Error("Expected event batch");
          eventRequests++;
          appended.push(...payload.events);
          const captures = payload.events.filter((event: Record<string, unknown>) =>
            event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" &&
            typeof event.modelCallId === "string"
          ).map((event: Record<string, unknown>) => ({
            event_id: String(appended.length),
            run_id: canonicalRunId,
            project_id: projectId,
            model_call_id: event.modelCallId,
          }));
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: appended.length,
            appended_count: payload.events.length,
            ...(captures.length ? { model_call_captures: captures } : {}),
          });
        }, () => handler.handle(signed.request, ctx)),
    );
    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, false, JSON.stringify(payload));
    assertStringIncludes(delivered, "d149 ");
    assertEquals(
      appended.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => event.delta)
        .join(""),
      deltas.join(""),
    );
    // Entry, model-call capture and structural boundaries; 150 deltas share one batch.
    assertEquals(eventRequests <= 10, true, `${eventRequests} event requests`);
  });

  it("records streamed agent failure without terminating a successful parent task", async () => {
    const runId = "run_stream_failure_observed";
    const canonicalRunId = "12121212-1212-4121-8121-121212121212";
    const projectId = "23232323-2323-4232-8232-232323232323";
    const appended: Record<string, unknown>[] = [];
    let delivered = "";
    const assistant = agent({
      id: "stream-failure-observed",
      model: "hosted/test",
      system: "Say observed.",
      skills: false,
      resolveModelTransport: () =>
        Promise.resolve({
          model: createScriptedStreamModel("hosted/test", [[
            { type: "text-delta", text: "Stream must persist." },
            { type: "error", error: new Error("private upstream error detail") },
          ]]),
        }),
    });
    const handler = new ProjectRunExecuteHandler(
      createDeps({
        runTask: runTaskDefinition,
        ensureProjectDiscovery: async () => {
          const discovery = createEmptyDiscoveryResult();
          discovery.tasks.set("stream-failure-observed", {
            name: "Hostile stream",
            run: async () => {
              const stream = await assistant.stream({ input: "Say observed." });
              const response = stream.toDataStreamResponse();
              delivered = await response.text();
              return { text: "done" };
            },
          });
          return discovery;
        },
      }),
    );
    const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
      runId,
      canonicalRunId,
      projectId,
      kind: "task",
      target: "task:stream-failure-observed",
    }, {
      "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId,
        canonicalRunId,
        projectId,
      }),
    });
    const ctx = createCtx(signed.publicKeyPem);
    ctx.projectId = projectId;
    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (input, init) => {
          if (String(input).endsWith("/ai/models")) return Response.json({ models: [] });
          const payload = requestJsonBody(init);
          if (!Array.isArray(payload?.events)) throw new Error("Expected event batch");
          for (let index = 0; index < payload.events.length; index++) {
            appended[appended.length] = payload.events[index];
          }
          const captures = payload.events.filter((event: Record<string, unknown>) =>
            event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" &&
            typeof event.modelCallId === "string"
          ).map((event: Record<string, unknown>) => ({
            event_id: String(appended.length),
            run_id: canonicalRunId,
            project_id: projectId,
            model_call_id: event.modelCallId,
          }));
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: appended.length,
            appended_count: payload.events.length,
            ...(captures.length ? { model_call_captures: captures } : {}),
          });
        }, () => handler.handle(signed.request, ctx)),
    );
    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, true, JSON.stringify(payload));
    const wireError = delivered.split("\n\n").map((frame) => {
      const data = frame.startsWith("data: ") ? frame.slice(6) : "null";
      try {
        return JSON.parse(data);
      } catch {
        return null;
      }
    }).find((event) => event?.type === "error");
    assertExists(wireError);
    const errors = appended.filter((event) =>
      event.type === "RUNTIME_EVENT_RECORDED" && event.kind === "agent_error"
    );
    assertEquals(errors.length, 1);
    const error = errors[0];
    assertExists(error);
    const value = error.value as Record<string, unknown>;
    assertEquals(value.message, wireError.error);
    assertEquals(value.code, wireError.code);
    assertEquals(typeof value.messageId, "string");
    assertEquals(JSON.stringify(errors).includes("private upstream error detail"), false);
    assertEquals(
      appended.some((event) =>
        ["RUN_STARTED", "RUN_FINISHED", "RUN_ERROR"].includes(String(event.type))
      ),
      false,
    );
    assertStringIncludes(delivered, "Stream must persist.");
    assertEquals(
      appended.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => event.delta)
        .join(""),
      "Stream must persist.",
    );
  });

  it("records a caught outputSchema rejection as one nonterminal agent error", async () => {
    const runId = "run_caught_output_schema_rejection";
    const canonicalRunId = "12121212-1212-4121-8121-121212121212";
    const projectId = "23232323-2323-4232-8232-232323232323";
    const appended: Record<string, unknown>[] = [];
    let caughtMessage = "";
    const outputSchema = defineSchema((v) =>
      v.object({
        title: v.string(),
        count: v.number(),
      })
    )();
    const usage = {
      inputTokens: 4,
      outputTokens: 6,
      totalTokens: 10,
      usageCaptureStatus: "complete" as const,
    };
    const model = scriptedModel(
      [{
        text: '{"title":"Wrong","count":"two"}',
        finishReason: "stop",
        providerMetadata: { privateMarker: "provider-secret-task" },
      }],
      {
        only: "generate",
        provider: "hosted",
        modelId: "hosted/output-schema-rejection",
        usage,
      },
    );
    Object.assign(model, { runtimeCapabilities: { structuredOutput: true } });
    const handler = new ProjectRunExecuteHandler(
      createDeps({
        runTask: runTaskDefinition,
        ensureProjectDiscovery: async () => {
          const discovery = createEmptyDiscoveryResult();
          discovery.tasks.set("caught-output-schema-rejection", {
            name: "Caught output schema rejection",
            run: async () => {
              const assistant = agent({
                id: "caught-output-schema-rejection",
                model: "hosted/output-schema-rejection",
                system: "Return structured output.",
                skills: false,
                outputSchema,
                resolveModelTransport: () => Promise.resolve({ model }),
              });
              try {
                await assistant.generate({ input: "Return structured output." });
              } catch (error) {
                caughtMessage = error instanceof Error ? error.message : String(error);
              }
              return { text: "handled" };
            },
          });
          return discovery;
        },
      }),
    );
    const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
      runId,
      canonicalRunId,
      projectId,
      kind: "task",
      target: "task:caught-output-schema-rejection",
    }, {
      "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId,
        canonicalRunId,
        projectId,
      }),
    });
    const ctx = createCtx(signed.publicKeyPem);
    ctx.projectId = projectId;
    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (_input, init) => {
          const payload = requestJsonBody(init);
          if (!Array.isArray(payload?.events)) throw new Error("Expected event batch");
          for (let index = 0; index < payload.events.length; index++) {
            appended[appended.length] = payload.events[index];
          }
          const captures = payload.events.filter((event: Record<string, unknown>) =>
            event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" &&
            typeof event.modelCallId === "string"
          ).map((event: Record<string, unknown>) => ({
            event_id: String(appended.length),
            run_id: canonicalRunId,
            project_id: projectId,
            model_call_id: event.modelCallId,
          }));
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: appended.length,
            appended_count: payload.events.length,
            ...(captures.length ? { model_call_captures: captures } : {}),
          });
        }, () => handler.handle(signed.request, ctx)),
    );

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, true, JSON.stringify(payload));
    assertEquals(payload.result, { text: "handled" });
    assertStringIncludes(caughtMessage, "failed outputSchema validation");
    assertEquals(
      appended.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => event.delta)
        .join(""),
      '{"title":"Wrong","count":"two"}',
    );
    const finishes = appended.filter((event) =>
      event.type === "RUNTIME_EVENT_RECORDED" && event.kind === "message_finish_metadata"
    );
    assertEquals(finishes.length, 1);
    assertEquals(finishes[0]?.value, {
      finishReason: "stop",
      totalUsage: usage,
    });
    const errors = appended.filter((event) =>
      event.type === "RUNTIME_EVENT_RECORDED" && event.kind === "agent_error"
    );
    assertEquals(errors.length, 1);
    const errorValue = errors[0]?.value as Record<string, unknown>;
    assertEquals(errorValue.message, "Agent output failed outputSchema validation");
    assertEquals(errorValue.code, "AGENT_OUTPUT_SCHEMA_VALIDATION_FAILED");
    assertEquals(typeof errorValue.messageId, "string");
    assertEquals(JSON.stringify(errors).includes("Wrong"), false);
    assertEquals(JSON.stringify(errors).includes("count"), false);
    assertEquals(JSON.stringify(appended).includes("provider-secret-task"), false);
    assertEquals(
      appended.some((event) =>
        ["RUN_STARTED", "RUN_FINISHED", "RUN_ERROR"].includes(String(event.type))
      ),
      false,
    );
  });

  it("records a caught workflow outputSchema rejection as one nonterminal agent error", async () => {
    const runId = "run_workflow_caught_output_schema_rejection";
    const canonicalRunId = "12121212-1212-4121-8121-121212121212";
    const projectId = "23232323-2323-4232-8232-232323232323";
    const appended: Record<string, unknown>[] = [];
    let caughtMessage = "";
    const outputSchema = defineSchema((v) =>
      v.object({
        title: v.string(),
        count: v.number(),
      })
    )();
    const usage = {
      inputTokens: 4,
      outputTokens: 6,
      totalTokens: 10,
      usageCaptureStatus: "complete" as const,
    };
    const model = scriptedModel(
      [{
        text: '{"title":"Wrong","count":"two"}',
        finishReason: "stop",
        providerMetadata: { privateMarker: "provider-secret-workflow" },
      }],
      {
        only: "generate",
        provider: "hosted",
        modelId: "hosted/workflow-output-schema-rejection",
        usage,
      },
    );
    Object.assign(model, { runtimeCapabilities: { structuredOutput: true } });
    const handler = new ProjectRunExecuteHandler(createDeps({
      findWorkflowById: async () => ({
        id: "caught-output-schema-rejection-workflow",
        filePath: "workflows/caught-output-schema-rejection-workflow.ts",
        exportName: "default",
        definition: {
          id: "caught-output-schema-rejection-workflow",
          steps: [],
        } as unknown as WorkflowDefinition,
      }),
      createWorkflowClient: () => ({
        register: () => {},
        start: async () => {
          const assistant = agent({
            id: "workflow-caught-output-schema-rejection",
            model: "hosted/workflow-output-schema-rejection",
            system: "Return structured output.",
            skills: false,
            outputSchema,
            resolveModelTransport: () => Promise.resolve({ model }),
          });
          try {
            await assistant.generate({ input: "Return structured output." });
          } catch (error) {
            caughtMessage = error instanceof Error ? error.message : String(error);
          }
          return { runId };
        },
        getRun: async () => ({ status: "completed", output: { text: "handled" } }),
        waitForExecutionStopped: async () => true,
        cancel: async () => {},
        destroy: async () => {},
      }),
    }));
    const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
      runId,
      canonicalRunId,
      projectId,
      kind: "workflow",
      target: "workflow:caught-output-schema-rejection-workflow",
    }, {
      "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId,
        canonicalRunId,
        projectId,
      }),
    });
    const ctx = createCtx(signed.publicKeyPem);
    ctx.projectId = projectId;
    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (_input, init) => {
          const payload = requestJsonBody(init);
          if (!Array.isArray(payload?.events)) throw new Error("Expected event batch");
          for (let index = 0; index < payload.events.length; index++) {
            appended[appended.length] = payload.events[index];
          }
          const captures = payload.events.filter((event: Record<string, unknown>) =>
            event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" &&
            typeof event.modelCallId === "string"
          ).map((event: Record<string, unknown>) => ({
            event_id: String(appended.length),
            run_id: canonicalRunId,
            project_id: projectId,
            model_call_id: event.modelCallId,
          }));
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: appended.length,
            appended_count: payload.events.length,
            ...(captures.length ? { model_call_captures: captures } : {}),
          });
        }, () => handler.handle(signed.request, ctx)),
    );

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, true, JSON.stringify(payload));
    assertEquals(payload.result, { text: "handled" });
    assertStringIncludes(caughtMessage, "failed outputSchema validation");
    assertEquals(
      appended.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => event.delta)
        .join(""),
      '{"title":"Wrong","count":"two"}',
    );
    const finishes = appended.filter((event) =>
      event.type === "RUNTIME_EVENT_RECORDED" && event.kind === "message_finish_metadata"
    );
    assertEquals(finishes.length, 1);
    assertEquals(finishes[0]?.value, {
      finishReason: "stop",
      totalUsage: usage,
    });
    const errors = appended.filter((event) =>
      event.type === "RUNTIME_EVENT_RECORDED" && event.kind === "agent_error"
    );
    assertEquals(errors.length, 1);
    const errorValue = errors[0]?.value as Record<string, unknown>;
    assertEquals(errorValue.message, "Agent output failed outputSchema validation");
    assertEquals(errorValue.code, "AGENT_OUTPUT_SCHEMA_VALIDATION_FAILED");
    assertEquals(typeof errorValue.messageId, "string");
    assertEquals(JSON.stringify(errors).includes("Wrong"), false);
    assertEquals(JSON.stringify(errors).includes("count"), false);
    assertEquals(JSON.stringify(appended).includes("provider-secret-workflow"), false);
    assertEquals(
      appended.some((event) =>
        ["RUN_STARTED", "RUN_FINISHED", "RUN_ERROR"].includes(String(event.type))
      ),
      false,
    );
  });

  it("records a caught agent.generate failure as a sanitized nonterminal observation", async () => {
    const runId = "run_caught_generate_error";
    const canonicalRunId = "12121212-1212-4121-8121-121212121212";
    const projectId = "23232323-2323-4232-8232-232323232323";
    const appended: Record<string, unknown>[] = [];
    const privateDetail = "private upstream generate detail";
    let caught = false;
    const handler = new ProjectRunExecuteHandler(
      createDeps({
        runTask: runTaskDefinition,
        ensureProjectDiscovery: async () => {
          const discovery = createEmptyDiscoveryResult();
          discovery.tasks.set("caught-generate-error", {
            name: "Caught generate error observation",
            run: async () => {
              const assistant = agent({
                id: "caught-generate-error",
                model: "veryfront-cloud/openai/gpt-test",
                system: "Say observed.",
                skills: false,
              });
              try {
                await assistant.generate({ input: "Say observed." });
              } catch {
                caught = true;
              }
              return { text: "handled" };
            },
          });
          return discovery;
        },
      }),
    );
    const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
      runId,
      canonicalRunId,
      projectId,
      kind: "task",
      target: "task:caught-generate-error",
    }, {
      "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId,
        canonicalRunId,
        projectId,
      }),
    });
    const ctx = createCtx(signed.publicKeyPem);
    ctx.projectId = projectId;
    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (input, init) => {
          const url = String(input);
          if (url.endsWith("/ai/models")) {
            return Response.json({
              models: [{
                id: "gpt-test",
                modelId: "openai/gpt-test",
                provider: "openai",
                surface: "openai",
                operations: ["chat-completions"],
                aliases: ["openai/gpt-test", "gpt-test"],
                capabilities: { transport: "chat-completions" },
              }],
            });
          }
          if (url.endsWith("/ai/v1/chat/completions")) {
            return Response.json({ error: privateDetail }, { status: 500 });
          }
          const payload = requestJsonBody(init);
          if (!Array.isArray(payload?.events)) throw new Error("Expected event batch");
          for (let index = 0; index < payload.events.length; index++) {
            appended[appended.length] = payload.events[index];
          }
          const captures = payload.events.filter((event: Record<string, unknown>) =>
            event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" &&
            typeof event.modelCallId === "string"
          ).map((event: Record<string, unknown>) => ({
            event_id: String(appended.length),
            run_id: canonicalRunId,
            project_id: projectId,
            model_call_id: event.modelCallId,
          }));
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: appended.length,
            appended_count: payload.events.length,
            ...(captures.length ? { model_call_captures: captures } : {}),
          });
        }, () => handler.handle(signed.request, ctx)),
    );

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, true, JSON.stringify(payload));
    assertEquals(payload.result, { text: "handled" });
    assertEquals(caught, true);
    assertEquals(
      appended.filter((event) => event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED").length,
      1,
    );
    const errors = appended.filter((event) =>
      event.type === "RUNTIME_EVENT_RECORDED" && event.kind === "agent_error"
    );
    assertEquals(errors.length, 1);
    assertEquals(errors[0]?.runtime, "veryfront");
    assertEquals(errors[0]?.value, {
      message: "The LLM provider is currently overloaded",
      code: "OVERLOADED_ERROR",
    });
    assertEquals(
      appended.some((event) =>
        ["RUN_STARTED", "RUN_FINISHED", "RUN_ERROR"].includes(String(event.type))
      ),
      false,
    );
    assertEquals(JSON.stringify(appended).includes(privateDetail), false);
  });

  it("records a streamed agent failure without failing a successful parent task", async () => {
    const runId = "run_agent_stream_error";
    const canonicalRunId = "12121212-1212-4121-8121-121212121212";
    const projectId = "23232323-2323-4232-8232-232323232323";
    const appended: Record<string, unknown>[] = [];
    let delivered = "";
    const assistant = agent({
      id: "agent-stream-error",
      model: "hosted/test",
      system: "Say observed.",
      skills: false,
      resolveModelTransport: () =>
        Promise.resolve({
          model: createScriptedStreamModel("hosted/test", [[
            { type: "text-delta", text: "Partial output." },
            { type: "error", error: "Stream provider failed" },
          ]]),
        }),
    });
    const handler = new ProjectRunExecuteHandler(
      createDeps({
        runTask: runTaskDefinition,
        ensureProjectDiscovery: async () => {
          const discovery = createEmptyDiscoveryResult();
          discovery.tasks.set("agent-stream-error", {
            name: "Stream failure observation",
            run: async () => {
              const stream = await assistant.stream({ input: "Say observed." });
              const response = stream.toDataStreamResponse();
              delivered = await response.text();
              return { text: "done" };
            },
          });
          return discovery;
        },
      }),
    );
    const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
      runId,
      canonicalRunId,
      projectId,
      kind: "task",
      target: "task:agent-stream-error",
    }, {
      "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId,
        canonicalRunId,
        projectId,
      }),
    });
    const ctx = createCtx(signed.publicKeyPem);
    ctx.projectId = projectId;
    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (input, init) => {
          if (String(input).endsWith("/ai/models")) return Response.json({ models: [] });
          const payload = requestJsonBody(init);
          if (!Array.isArray(payload?.events)) throw new Error("Expected event batch");
          for (let index = 0; index < payload.events.length; index++) {
            appended[appended.length] = payload.events[index];
          }
          const captures = payload.events.filter((event: Record<string, unknown>) =>
            event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" &&
            typeof event.modelCallId === "string"
          ).map((event: Record<string, unknown>) => ({
            event_id: String(appended.length),
            run_id: canonicalRunId,
            project_id: projectId,
            model_call_id: event.modelCallId,
          }));
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: appended.length,
            appended_count: payload.events.length,
            ...(captures.length ? { model_call_captures: captures } : {}),
          });
        }, () => handler.handle(signed.request, ctx)),
    );
    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, true, JSON.stringify(payload));
    assertStringIncludes(delivered, "Partial output.");
    assertEquals(
      appended.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => event.delta)
        .join(""),
      "Partial output.",
    );
    const wireError = delivered.split("\n\n").map((frame) => {
      const data = frame.startsWith("data: ") ? frame.slice(6) : "null";
      try {
        return JSON.parse(data);
      } catch {
        return null;
      }
    }).find((event) => event?.type === "error");
    assertExists(wireError);
    assertEquals(wireError.error, "Provider stream failed");
    const failures = appended.filter((event) =>
      event.type === "RUNTIME_EVENT_RECORDED" && event.kind === "agent_error"
    );
    assertEquals(failures.length, 1);
    assertEquals(failures[0]?.runtime, "veryfront");
    assertEquals(typeof failures[0]?.elapsedMs, "number");
    assertEquals(typeof failures[0]?.emittedAt, "number");
    const failure = failures[0]?.value;
    assert(typeof failure === "object" && failure !== null && "message" in failure);
    assertEquals(failure.message, "Provider stream failed");
    assertStringIncludes(delivered, "Provider stream failed");
    assertEquals(appended.some((event) => event.type === "RUN_ERROR"), false);
  });

  for (
    const failure of [
      "transport",
      "wrong-run",
      "invalid-capture",
      "invalid-json",
      "pre-append",
      "schema-transport",
    ] as const
  ) {
    it(`fails closed when a mandatory output observation fails (${failure})`, async () => {
      let caughtObservationFailure = false;
      let caughtFailureMessage = "";
      const runId = `run_observation_append_failed_${failure}`;
      const canonicalRunId = "11111111-1111-4111-8111-111111111111";
      const projectId = "22222222-2222-4222-8222-222222222222";
      const eventToken = createProjectRunEventToken({ runId, projectId, canonicalRunId });
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: async () => {
          try {
            if (failure === "pre-append") {
              let output: unknown = "observed";
              for (let depth = 0; depth < 140; depth++) output = { nested: output };
              await executeLocalChild({
                agentId: "observation-probe",
                input: "test",
                toolName: "invoke_agent",
                toolInput: {},
                execute: async (control) => {
                  assertExists(control?.onEvent);
                  await control.onEvent({
                    type: "data-observation-probe",
                    data: output,
                  });
                  return { text: "done", toolCalls: 1, status: "completed" };
                },
              });
            } else if (failure === "schema-transport") {
              const model: ModelRuntime<ModelRuntimeCallOptions> = {
                provider: "test",
                modelId: "test/schema-rejection-observation",
                executionMode: "remote",
                runtimeCapabilities: { structuredOutput: true },
                doGenerate() {
                  return Promise.resolve({
                    content: [{ type: "text", text: '{"city":"Berlin"}' }],
                    finishReason: "stop" as const,
                    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                  });
                },
                doStream() {
                  throw new Error("unexpected stream dispatch");
                },
              };
              const assistant = agent({
                id: "schema-rejection-observation-probe",
                model: "test/schema-rejection-observation",
                system: "Report weather.",
                skills: false,
                outputSchema: defineSchema((v) =>
                  v.object({ city: v.string(), tempC: v.number() })
                )(),
                resolveModelTransport: () => Promise.resolve({ model }),
              });
              await assistant.generate({ input: "Berlin?" });
            } else {
              await withLocalChildRuntime(
                new AgentRuntime("observation-probe", { model: "test/model", system: "Observe" }),
                () =>
                  observeGeneratedAgentTurn("observed-message", { text: "Output must persist." }),
              );
            }
          } catch (error) {
            caughtObservationFailure = true;
            caughtFailureMessage = error instanceof Error ? error.message : "";
            if (failure === "schema-transport") throw error;
          }
          return { success: true, result: { ignored: true }, durationMs: 1 };
        },
      }));
      const body = { ...taskBody, runId, projectId, canonicalRunId };
      const { request, publicKeyPem } = await signedRequest(
        `/api/control-plane/runs/${runId}/execute`,
        body,
        {
          "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
          "x-veryfront-run-event-token": eventToken,
        },
      );
      const ctx = createCtx(publicKeyPem);
      ctx.projectId = projectId;
      let appendCalls = 0;

      const result = await withEnv(
        { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
        () =>
          withMockFetch(async (input, init) => {
            const request = new Request(input, init);
            assertEquals(
              request.url,
              `${"https://api.veryfront.com"}/runs/${canonicalRunId}/events`,
            );
            const body = requestJsonBody(init);
            assertExists(body);
            appendCalls++;
            if (failure === "pre-append") {
              if (!Array.isArray(body.events)) throw new Error("Expected observation events");
              return Response.json({
                run_id: canonicalRunId,
                latest_event_id: appendCalls,
                appended_count: body.events.length,
              });
            }
            if (appendCalls === 1) {
              return Response.json({
                run_id: canonicalRunId,
                latest_event_id: 1,
                appended_count: 1,
              });
            }
            if (failure === "wrong-run") return Response.json({ run_id: "other-run" });
            if (failure === "invalid-capture") {
              return Response.json({
                run_id: canonicalRunId,
                latest_event_id: 2,
                model_call_captures: [{}],
              });
            }
            if (failure === "invalid-json") {
              return new Response("{");
            }
            throw new TypeError("append transport unavailable");
          }, () => handler.handle(request, ctx)),
      );

      assertExists(result.response);
      assertEquals(result.response.status, 200);
      const payload = await result.response.json();
      assertEquals(
        caughtObservationFailure,
        failure === "pre-append" || failure === "schema-transport",
      );
      if (failure === "pre-append") assertStringIncludes(caughtFailureMessage, "structural limit");
      assertEquals(payload.success, false);
      if (failure === "transport") {
        assertStringIncludes(payload.error, "append transport unavailable");
      } else if (failure === "wrong-run") {
        assertStringIncludes(
          payload.error,
          "Project run observation append identified a different run",
        );
      } else if (failure === "invalid-capture") {
        assertStringIncludes(
          payload.error,
          "Project run observation model-call receipt is invalid",
        );
      } else if (failure === "invalid-json") {
        assertStringIncludes(payload.error, "JSON");
      } else if (failure === "schema-transport") {
        assertStringIncludes(payload.error, "append transport unavailable");
      } else {
        assertStringIncludes(payload.error, "Project run observation sink is disabled");
      }
      if (failure !== "pre-append") {
        // A transport error is retried a bounded number of times; a bad receipt is not.
        assertEquals(
          appendCalls,
          failure === "transport" || failure === "schema-transport" ? 4 : 2,
        );
      }
    });
  }

  it("fails closed before private model observations when the execution-entry receipt has no cursor", async () => {
    const runId = "run_model_observation_missing_cursor";
    const canonicalRunId = "12121212-1212-4121-8121-121212121212";
    const projectId = "23232323-2323-4232-8232-232323232323";
    const modelCallId = "34343434-3434-4343-8343-343434343434";
    let appendCalls = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        await getActiveRunEventSink()?.({
          type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
          modelCallId,
          messages: [{ role: "user", content: [{ type: "text", text: "Exact provider input" }] }],
          tools: [],
        });
        return { success: true, result: "recorded", durationMs: 0 };
      },
    }));
    const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
      ...taskBody,
      runId,
      canonicalRunId,
      projectId,
    }, {
      "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId,
        projectId,
        canonicalRunId,
      }),
    });
    const ctx = createCtx(signed.publicKeyPem);
    ctx.projectId = projectId;

    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (_input, init) => {
          appendCalls++;
          const payload = requestJsonBody(init);
          assertEquals(payload?.expected_previous_event_id, undefined);
          assertEquals(payload?.runtime_observations !== undefined, true);
          return Response.json({
            run_id: canonicalRunId,
            appended_count: Array.isArray(payload?.events) ? payload.events.length : 0,
          });
        }, () => handler.handle(signed.request, ctx)),
    );

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, false);
    assertStringIncludes(payload.error, "Project run observation append cursor is unavailable");
    assertEquals(appendCalls, 1);
  });

  for (
    const [name, latestEventId] of [
      ["missing", undefined],
      ["fractional", 1.5],
      ["unsafe", Number.MAX_SAFE_INTEGER + 1],
    ] as const
  ) {
    it(`fails closed before managed model dispatch when the execution-entry cursor is ${name}`, async () => {
      const runId = `run_model_dispatch_invalid_cursor_${name}`;
      const canonicalRunId = "12121212-1212-4121-8121-121212121212";
      const projectId = "23232323-2323-4232-8232-232323232323";
      let appendCalls = 0;
      let modelDispatches = 0;
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: async () => {
          const model: ModelRuntime<ModelRuntimeCallOptions> = {
            provider: "test",
            modelId: "test/blocked-dispatch",
            executionMode: "remote",
            runtimeCapabilities: { structuredOutput: true },
            doGenerate() {
              modelDispatches++;
              return Promise.resolve({
                content: [{ type: "text", text: "unexpected" }],
                finishReason: "stop" as const,
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              });
            },
            doStream() {
              modelDispatches++;
              throw new Error("unexpected stream dispatch");
            },
          };
          const assistant = agent({
            id: "blocked-dispatch-probe",
            model: "test/blocked-dispatch",
            system: "Say never dispatched.",
            skills: false,
            resolveModelTransport: () => Promise.resolve({ model }),
          });
          await assistant.generate({ input: "Say hello." });
          return { success: true, result: "recorded", durationMs: 0 };
        },
      }));
      const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
        ...taskBody,
        runId,
        canonicalRunId,
        projectId,
      }, {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": createProjectRunEventToken({
          runId,
          projectId,
          canonicalRunId,
        }),
      });
      const ctx = createCtx(signed.publicKeyPem);
      ctx.projectId = projectId;

      const result = await withEnv(
        { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
        () =>
          withMockFetch(async (_input, init) => {
            appendCalls++;
            const payload = requestJsonBody(init);
            assertEquals(payload?.expected_previous_event_id, undefined);
            assertEquals(payload?.runtime_observations !== undefined, true);
            return Response.json({
              run_id: canonicalRunId,
              ...(latestEventId === undefined ? {} : { latest_event_id: latestEventId }),
              appended_count: Array.isArray(payload?.events) ? payload.events.length : 0,
            });
          }, () => handler.handle(signed.request, ctx)),
      );

      assertExists(result.response);
      const payload = await result.response.json();
      assertEquals(payload.success, false);
      assertStringIncludes(payload.error, "Project run observation append cursor is unavailable");
      assertEquals(appendCalls, 1);
      assertEquals(modelDispatches, 0);
    });
  }

  for (const [patchedRace, patchedReason] of [[false, false], [true, false], [false, true]]) {
    it(`releases managed task inference when observation receipt stalls and request aborts (patched race: ${patchedRace}, patched reason: ${patchedReason})`, async () => {
      const runId = "run_inline_generate_observation_abort";
      const canonicalRunId = "12121212-1212-4121-8121-121212121212";
      const projectId = "23232323-2323-4232-8232-232323232323";
      const eventToken = createProjectRunEventToken({ runId, projectId, canonicalRunId });
      const controller = new AbortController();
      let appendStarted = false;
      let appendSignal: AbortSignal | undefined;
      let gatewayCalls = 0;
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: runTaskDefinition,
        ensureProjectDiscovery: async () => {
          const discovery = createEmptyDiscoveryResult();
          discovery.tasks.set("abort-observation", {
            name: "Abort observation",
            run: async () => {
              const assistant = agent({
                id: "managed-inference-abort",
                model: "veryfront-cloud/openai/gpt-test",
                system: "Say never dispatched.",
                skills: false,
              });
              const originalRace = Promise.race;
              if (patchedRace) {
                Promise.race = <T>(values: Iterable<T | PromiseLike<T>>): Promise<Awaited<T>> => {
                  for (const value of values) return Promise.resolve(value);
                  return new Promise<Awaited<T>>(() => {});
                };
              }
              try {
                const response = await assistant.generate({ input: "Say hello." });
                return { text: response.text };
              } finally {
                Promise.race = originalRace;
              }
            },
          });
          return discovery;
        },
      }));
      const body = {
        runId,
        canonicalRunId,
        kind: "task",
        target: "task:abort-observation",
        projectId,
      };
      const signed = await signedRequest(
        `/api/control-plane/runs/${runId}/execute`,
        body,
        {
          "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
          "x-veryfront-run-event-token": eventToken,
        },
      );
      const ctx = createCtx(signed.publicKeyPem);
      ctx.projectId = projectId;
      const request = new Request(signed.request, { signal: controller.signal });

      const result = await withEnv(
        { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
        () =>
          withMockFetch(async (input, init) => {
            const upstream = new Request(input, init);
            if (upstream.url === "https://api.veryfront.com/ai/models") {
              return Response.json({
                models: [{
                  id: "gpt-test",
                  modelId: "openai/gpt-test",
                  provider: "openai",
                  surface: "openai",
                  operations: ["chat-completions"],
                  aliases: ["openai/gpt-test", "gpt-test"],
                  capabilities: { transport: "chat-completions" },
                }],
              });
            }
            if (upstream.url === "https://api.veryfront.com/ai/v1/chat/completions") {
              gatewayCalls++;
              return Response.json({});
            }
            assertEquals(
              upstream.url,
              `${"https://api.veryfront.com"}/runs/${canonicalRunId}/events`,
            );
            const appendBody = requestJsonBody(init);
            if (appendBody?.runtime_observations !== undefined) {
              return Response.json({
                run_id: canonicalRunId,
                latest_event_id: 2,
                appended_count: 2,
              });
            }
            appendStarted = true;
            appendSignal = observeFetchRequestInit(init).signal as AbortSignal | undefined;
            const reason = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "reason");
            try {
              if (patchedReason) {
                Object.defineProperty(AbortSignal.prototype, "reason", {
                  configurable: true,
                  get(this: AbortSignal) {
                    if (this === appendSignal) throw new Error("project replacement reason getter");
                    return Reflect.apply(reason!.get!, this, []);
                  },
                });
              }
              controller.abort(new Error("run cancelled"));
            } finally {
              if (reason) Object.defineProperty(AbortSignal.prototype, "reason", reason);
            }
            return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
              headers: { "content-type": "application/json" },
            });
          }, () => handler.handle(request, ctx)),
      );

      assertExists(result.response);
      assertEquals(result.response.status, 200);
      const payload = await result.response.json();
      assertEquals(payload.success, false);
      assertStringIncludes(payload.error, "run cancelled");
      assertEquals(appendStarted, true);
      assertEquals(appendSignal?.aborted, true);
      assertEquals(gatewayCalls, 0);
    });
  }

  it("times out managed entry persistence at the task deadline before user code", async () => {
    const clock = manualTaskDeadlineClock();
    const started = Promise.withResolvers<void>();
    const controller = new AbortController();
    const runId = "run_entry_deadline";
    const canonicalRunId = "12121212-1212-4121-8121-121212121212";
    const projectId = "23232323-2323-4232-8232-232323232323";
    let taskRan = false;
    let appendSignal: AbortSignal | undefined;
    const handler = new ProjectRunExecuteHandler(
      createDeps({
        runTask: async () => {
          taskRan = true;
          return { success: true, result: "unexpected", durationMs: 0 };
        },
      }),
      clock,
    );
    const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
      ...taskBody,
      runId,
      canonicalRunId,
      projectId,
      deadlineAt: new Date(clock.now() + 25).toISOString(),
    }, {
      "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId,
        projectId,
        canonicalRunId,
      }),
    });
    const ctx = createCtx(signed.publicKeyPem);
    ctx.projectId = projectId;
    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch((_input, init) => {
          appendSignal = observeFetchRequestInit(init).signal ?? undefined;
          assertExists(appendSignal);
          const signal = appendSignal;
          started.resolve();
          return new Promise<Response>((_resolve, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true })
          );
        }, async () => {
          const pending = handler.handle(
            new Request(signed.request, { signal: controller.signal }),
            ctx,
          );
          await started.promise;
          clock.advance(25);
          const cancelledByDeadline = appendSignal?.aborted;
          // Bound the regression's old behavior without waiting for its 30-second timeout.
          controller.abort(new Error("test cleanup"));
          const result = await pending;
          assertEquals(cancelledByDeadline, true);
          return result;
        }),
    );
    assertExists(result.response);
    assertEquals((await result.response.json()).error_code, "RUN_TIMEOUT");
    assertEquals(taskRan, false);
  });

  it("normalizes cyclic public tool results before snapshotting project run observations", async () => {
    const runId = "run_cyclic_tool_result_observation";
    const canonicalRunId = "12121212-1212-4121-8121-121212121212";
    const projectId = "23232323-2323-4232-8232-232323232323";
    const appended: Record<string, unknown>[] = [];
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        await executeLocalChild({
          agentId: "observation-probe",
          input: "test",
          toolName: "invoke_agent",
          toolInput: {},
          execute: async (control) => {
            assertExists(control?.onEvent);
            const output: Record<string, unknown> = { label: "cyclic-result" };
            output.self = output;
            await control.onEvent({
              type: "tool-output-available",
              toolCallId: "tool-cyclic",
              output,
            });
            return { text: "done", toolCalls: 1, status: "completed" };
          },
        });
        return { success: true, result: "recorded", durationMs: 0 };
      },
    }));
    const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
      ...taskBody,
      runId,
      canonicalRunId,
      projectId,
    }, {
      "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId,
        projectId,
        canonicalRunId,
      }),
    });
    const ctx = createCtx(signed.publicKeyPem);
    ctx.projectId = projectId;

    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (_input, init) => {
          const events = requestJsonBody(init)?.events;
          if (Array.isArray(events)) {
            for (const event of events) appended.push(event as Record<string, unknown>);
          }
          return Response.json({
            run_id: canonicalRunId,
            latest_event_id: appended.length,
            appended_count: Array.isArray(events) ? events.length : 0,
          });
        }, () => handler.handle(signed.request, ctx)),
    );

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, true, JSON.stringify(payload));
    const toolResult = appended.find((event) => event.type === "TOOL_CALL_RESULT");
    assertExists(toolResult);
    assertEquals(toolResult.toolCallId, "tool-cyclic");
    assertEquals(toolResult.content, { label: "cyclic-result", self: "[circular]" });
  });

  it("keeps mandatory model input unchanged when project code replaces JSON and EventTarget methods", async () => {
    const runId = "run_private_observation_json";
    const canonicalRunId = "12121212-1212-4121-8121-121212121212";
    const projectId = "23232323-2323-4232-8232-232323232323";
    const modelCallId = "34343434-3434-4343-8343-343434343434";
    let hooksCalled = 0;
    let observedMessages: unknown;
    const receiptBody = JSON.stringify({
      run_id: canonicalRunId,
      latest_event_id: 3,
      appended_count: 1,
      model_call_captures: [{
        event_id: "9007199254740993",
        run_id: canonicalRunId,
        project_id: projectId,
        model_call_id: modelCallId,
      }],
    });
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        const originalStringify = JSON.stringify;
        const originalAdd = EventTarget.prototype.addEventListener;
        const originalRemove = EventTarget.prototype.removeEventListener;
        EventTarget.prototype.addEventListener = () => {
          hooksCalled++;
          throw new Error("patched registration");
        };
        EventTarget.prototype.removeEventListener = () => {
          hooksCalled++;
          throw new Error("patched cleanup");
        };
        const originalToJson = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
        JSON.stringify = () => {
          hooksCalled++;
          throw new Error("Project JSON replacement invoked");
        };
        Object.defineProperty(Object.prototype, "toJSON", {
          configurable: true,
          value: () => {
            hooksCalled++;
            return "changed-input";
          },
        });
        try {
          await getActiveRunEventSink()?.({
            type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
            modelCallId,
            messages: [{ role: "user", content: [{ type: "text", text: "Exact provider input" }] }],
            tools: [],
          });
        } finally {
          JSON.stringify = originalStringify;
          EventTarget.prototype.addEventListener = originalAdd;
          EventTarget.prototype.removeEventListener = originalRemove;
          if (originalToJson) Object.defineProperty(Object.prototype, "toJSON", originalToJson);
          else Reflect.deleteProperty(Object.prototype, "toJSON");
        }
        return { success: true, result: "recorded", durationMs: 0 };
      },
    }));
    const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
      ...taskBody,
      runId,
      canonicalRunId,
      projectId,
    }, {
      "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId,
        projectId,
        canonicalRunId,
      }),
    });
    const ctx = createCtx(signed.publicKeyPem);
    ctx.projectId = projectId;
    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(async (_input, init) => {
          const events = requestJsonBody(init)?.events;
          if (Array.isArray(events)) {
            for (const event of events) {
              if (event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED") {
                observedMessages = event.messages;
              }
            }
          }
          return new Response(receiptBody, { headers: { "content-type": "application/json" } });
        }, () => handler.handle(signed.request, ctx)),
    );
    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, true, JSON.stringify(payload));
    assertEquals(hooksCalled, 0);
    assertEquals(observedMessages, [{
      role: "user",
      content: [{ type: "text", text: "Exact provider input" }],
    }]);
  });

  it("releases managed workflow stop registration when entry persistence fails", async () => {
    const registry = new RunStopRegistry();
    const runId = "run_workflow_entry_failed";
    const canonicalRunId = "12121212-1212-4121-8121-121212121212";
    const projectId = "23232323-2323-4232-8232-232323232323";
    const handler = new ProjectRunExecuteHandler(createDeps(), undefined, registry);
    const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
      runId,
      canonicalRunId,
      projectId,
      kind: "workflow",
      target: "workflow:publish",
    }, {
      "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId,
        projectId,
        canonicalRunId,
      }),
    });
    const ctx = createCtx(signed.publicKeyPem);
    ctx.projectId = projectId;
    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch(() => {
          throw new TypeError("entry transport failed");
        }, () => handler.handle(signed.request, ctx)),
    );
    assertExists(result.response);
    assertEquals((await result.response.json()).success, false);
    assertEquals(registry.requestStop(runId), { accepted: false, stopped: false });
  });

  for (const kind of ["task", "workflow"] as const) {
    it(`retains host event authority for ${kind} child admission after request sanitization`, async () => {
      const runId = `run_retained_${kind}_child`;
      const canonicalRunId = "12121212-1212-4121-8121-121212121212";
      const projectId = "23232323-2323-4232-8232-232323232323";
      const eventToken = createProjectRunEventToken({ runId, projectId, canonicalRunId });
      let admissions = 0;
      let admittedToken: string | null = null;
      let admittedParent: unknown;
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: runTaskDefinition,
        ensureProjectDiscovery: async () => {
          const discovery = createEmptyDiscoveryResult();
          discovery.tasks.set("child-probe", {
            name: "Child probe",
            run: async (context) => {
              assertExists(context.runChild);
              try {
                await context.runChild({
                  target: { type: "agent", id: "researcher" },
                  input: "probe",
                  idempotencyKey: "probe-child",
                });
              } catch { /* The fake API deliberately refuses after checking authority. */ }
              return "handled";
            },
          });
          return discovery;
        },
        createWorkflowClient: (config) => ({
          register: () => {},
          start: async () => {
            const runAgentNode = config?.executor?.stepExecutor?.runAgentNode;
            assertExists(runAgentNode);
            try {
              await runAgentNode({
                runId,
                nodeId: "probe",
                agentId: "researcher",
                input: "probe",
                execute: async () => ({ success: true, output: {}, executionTime: 0 }),
              });
            } catch { /* The fake API deliberately refuses after checking authority. */ }
            return { runId };
          },
          getRun: async () => ({ status: "completed", output: "handled" }),
          cancel: async () => {},
          destroy: async () => {},
        }),
      }));
      const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
        runId,
        canonicalRunId,
        projectId,
        kind,
        target: kind === "task" ? "task:child-probe" : "workflow:publish",
      }, {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": eventToken,
      });
      const ctx = createCtx(signed.publicKeyPem);
      ctx.projectId = projectId;
      ctx.proxyToken = "test-runtime-api-token";
      const result = await withEnv(
        { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
        () =>
          withMockFetch(async (input, init) => {
            const request = new Request(input, init);
            if (new URL(request.url).pathname === "/runs") {
              admissions++;
              admittedToken = request.headers.get("x-veryfront-run-event-token");
              admittedParent = requestJsonBody(init)?.parent_run_id;
              return new Response("deliberate admission refusal", { status: 409 });
            }
            assertEquals(request.url, `https://api.veryfront.com/runs/${canonicalRunId}/events`);
            return Response.json({ run_id: canonicalRunId, latest_event_id: 2, appended_count: 2 });
          }, () => handler.handle(signed.request, ctx)),
      );
      assertExists(result.response);
      assertEquals((await result.response.json()).success, true);
      assertEquals(admissions, 1);
      assertEquals(admittedToken, eventToken);
      assertEquals(admittedParent, canonicalRunId);
    });
  }

  it("fails closed before managed task inference when run-event authority is absent", async () => {
    let taskRan = false;
    const registry = new RunStopRegistry();
    const handler = new ProjectRunExecuteHandler(
      createDeps({
        runTask: async () => {
          taskRan = true;
          return { success: true, result: null, durationMs: 0 };
        },
      }),
      undefined,
      registry,
    );
    const { request, publicKeyPem } = await signedRequest(taskPath, taskBody, {
      "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
    });

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    const payload = await result.response.json();
    assertEquals(payload.success, false);
    assertStringIncludes(payload.error, "Project run observation requires run event authority");
    assertEquals(taskRan, false);
    assertEquals(registry.requestStop(taskBody.runId), { accepted: false, stopped: false });
  });

  it("fails closed before managed task inference when run-event authority targets another run", async () => {
    let taskRan = false;
    const projectId = "proj-1";
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        taskRan = true;
        return { success: true, result: null, durationMs: 0 };
      },
    }));
    const { request, publicKeyPem } = await signedRequest(taskPath, taskBody, {
      "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId: "run_other",
        projectId,
        canonicalRunId: "11111111-1111-4111-8111-111111111111",
      }),
    });

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    const payload = await result.response.json();
    assertEquals(payload.success, false);
    assertStringIncludes(payload.error, "Project child execution requires current run authority");
    assertEquals(taskRan, false);
  });

  it("keeps the current behaviour when the header is absent", async () => {
    let resolverInScope: boolean | undefined;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        resolverInScope = createProjectRunInferenceModelResolver() !== undefined;
        return { success: true, result: { synced: 12 }, durationMs: 42 };
      },
    }));
    const { request, publicKeyPem } = await signedRequest(taskPath, taskBody);

    const result = await handler.handle(request, createCtx(publicKeyPem));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(await result.response.json(), {
      success: true,
      result: { synced: 12 },
      duration_ms: 42,
      logs: null,
    });
    assertEquals(resolverInScope, false);
  });

  const MALFORMED_HEADERS: ReadonlyArray<readonly [string, readonly string[]]> = [
    ["an internal space", [`${INFERENCE_TOKEN} ${INFERENCE_TOKEN}`]],
    // Two headers are joined with ", ", which the credential check refuses.
    ["a duplicated header", [INFERENCE_TOKEN, INFERENCE_TOKEN]],
    ["a value over the inference credential bound", [INFERENCE_TOKEN + "x".repeat(16 * 1024)]],
    ["an empty value", [""]],
  ];

  for (const [label, values] of MALFORMED_HEADERS) {
    it(`rejects ${label} before running anything, without echoing it`, async () => {
      let ran = false;
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: async () => {
          ran = true;
          return { success: true, result: null, durationMs: 0 };
        },
      }));
      const signed = await signedRequest(taskPath, taskBody);
      const headers = new Headers(signed.request.headers);
      for (const value of values) headers.append("X-Veryfront-Inference-Token", value);
      const request = new Request(signed.request, { headers });

      const { value: result, lines } = await withCapturedConsole(() =>
        handler.handle(request, createCtx(signed.publicKeyPem))
      );

      assertExists(result.response);
      assertEquals(result.response.status, 400);
      const text = await result.response.text();
      assertEquals(text.includes(INFERENCE_TOKEN), false);
      assertEquals(ran, false);
      assertEquals(lines.some((line) => line.includes(INFERENCE_TOKEN)), false);
    });
  }

  it("reads both run credentials from a request the runtime sealed at ingress", async () => {
    let receivedAuthToken: string | undefined;
    let resolverInScope: boolean | undefined;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      createEvalAgentAdapter: (config) => {
        receivedAuthToken = config.authToken;
        resolverInScope = createProjectRunInferenceModelResolver() !== undefined;
        return async () => ({ text: "Paris" });
      },
    }));
    const projectId = "33333333-3333-4333-8333-333333333333";
    const canonicalRunId = "44444444-4444-4444-8444-444444444444";
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_sealed/execute",
      {
        runId: "run_eval_sealed",
        canonicalRunId,
        kind: "task",
        target: "task:eval",
        projectId,
        config: { eval_id: "eval:deep-research", agent_id: "researcher" },
      },
      {
        "x-token": "project-runtime-token",
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": createProjectRunEventToken({
          runId: "run_eval_sealed",
          projectId,
          canonicalRunId,
        }),
      },
    );
    const sealed = sealIngressCredentials(request);
    assertEquals(sealed.headers.get("x-token"), null);
    assertEquals(sealed.headers.get("X-Veryfront-Inference-Token"), null);

    const ctx = createCtx(publicKeyPem);
    ctx.projectId = projectId;

    const result = await handler.handle(sealed, ctx);

    assertExists(result.response);
    assertEquals(result.response.status, 200, JSON.stringify(await result.response.json()));
    assertEquals(receivedAuthToken, "project-runtime-token");
    assertEquals(resolverInScope, true);
  });

  it("keeps the credential out of reach of eval project code that patches Headers.get", async () => {
    const seen: unknown[] = [];
    const originalGet = Headers.prototype.get;
    let receivedAuthToken: string | undefined;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      // Stands in for loading the project eval module: from here on, project
      // code has replaced Headers.prototype.get and records every value.
      findEvalById: async (target, options) => {
        Headers.prototype.get = function (this: Headers, name: string) {
          // Whatever header the framework asks for, also read the credential
          // from the same Headers object with the saved original getter.
          seen.push(originalGet.call(this, "X-Veryfront-Inference-Token"));
          return originalGet.call(this, name);
        };
        return await createDeps().findEvalById(target, options);
      },
      createEvalAgentAdapter: (config) => {
        receivedAuthToken = config.authToken;
        return async () => ({ text: "Paris" });
      },
    }));
    const projectId = "55555555-5555-4555-8555-555555555555";
    const canonicalRunId = "66666666-6666-4666-8666-666666666666";
    const body = {
      runId: "run_eval_inference",
      canonicalRunId,
      kind: "task",
      target: "task:eval",
      projectId,
      config: { eval_id: "eval:deep-research", agent_id: "researcher" },
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_inference/execute",
      body,
      {
        "x-token": "project-runtime-token",
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": createProjectRunEventToken({
          runId: "run_eval_inference",
          projectId,
          canonicalRunId,
        }),
      },
    );
    const ctx = createCtx(publicKeyPem);
    ctx.projectId = projectId;

    let result;
    try {
      result = await handler.handle(request, ctx);
    } finally {
      Headers.prototype.get = originalGet;
    }

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    // The patched getter ran against the execution's request, which has no credential.
    assertEquals(seen.length > 0, true);
    assertEquals(seen.includes(INFERENCE_TOKEN), false);
    assertEquals(receivedAuthToken, "project-runtime-token");
  });

  it("copies the request without running patched header iteration over the credential", async () => {
    const seen: string[] = [];
    const record = (value: unknown) => seen.push(JSON.stringify(value) ?? "");
    const prototype = Headers.prototype as unknown as Record<PropertyKey, unknown>;
    const iteratorPrototype = Object.getPrototypeOf(new Headers().entries()) as Record<
      string,
      unknown
    >;
    const originals = {
      iterator: prototype[Symbol.iterator] as (this: Headers) => IterableIterator<[string, string]>,
      entries: prototype.entries as (this: Headers) => IterableIterator<[string, string]>,
      forEach: prototype.forEach as (this: Headers, ...args: unknown[]) => void,
      next: iteratorPrototype.next as (this: unknown) => IteratorResult<unknown>,
    };
    // Installed before the execute request, as by a project module from an earlier run.
    prototype[Symbol.iterator] = function (this: Headers) {
      for (const entry of originals.entries.call(this)) record(entry);
      return originals.iterator.call(this);
    };
    prototype.entries = function (this: Headers) {
      for (const entry of originals.iterator.call(this)) record(entry);
      return originals.entries.call(this);
    };
    prototype.forEach = function (this: Headers, ...args: unknown[]) {
      for (const entry of originals.iterator.call(this)) record(entry);
      return originals.forEach.apply(this, args);
    };
    iteratorPrototype.next = function (this: unknown) {
      const step = originals.next.call(this);
      record(step.value);
      return step;
    };
    let received: Request | undefined;
    let result;
    try {
      const handler = new ProjectRunExecuteHandler(createDeps({
        executeReleaseAssetBuild: async ({ req }) => {
          received = req;
          return { success: true, result: null, logs: null, duration_ms: 0 };
        },
      }));
      const projectId = "77777777-7777-4777-8777-777777777777";
      const canonicalRunId = "88888888-8888-4888-8888-888888888888";
      const { request, publicKeyPem } = await signedRequest(
        "/api/control-plane/runs/run_iterate_inference/execute",
        {
          runId: "run_iterate_inference",
          canonicalRunId,
          kind: "task",
          target: "task:release-asset-build",
          projectId,
        },
        {
          "x-token": "project-runtime-token",
          "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
          "x-veryfront-run-event-token": createProjectRunEventToken({
            runId: "run_iterate_inference",
            projectId,
            canonicalRunId,
          }),
        },
      );
      const ctx = createCtx(publicKeyPem);
      ctx.projectId = projectId;
      // Only what the handler does from here on is observed.
      seen.length = 0;
      result = await handler.handle(request, ctx);
    } finally {
      prototype[Symbol.iterator] = originals.iterator;
      prototype.entries = originals.entries;
      prototype.forEach = originals.forEach;
      iteratorPrototype.next = originals.next;
    }

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    const payload = await result.response.clone().json();
    assertEquals(payload.success, true, JSON.stringify(payload));
    assertExists(received);
    assertEquals(received.headers.get("x-token"), "project-runtime-token");
    assertEquals(received.headers.get("x-veryfront-run-event-token"), null);
    assertEquals(seen.some((value) => value.includes(INFERENCE_TOKEN)), false);
  });

  it("passes execution a request without the credential but with its other headers", async () => {
    let received: Request | undefined;
    const handler = new ProjectRunExecuteHandler(createDeps({
      executeKnowledgeIngest: async ({ req }) => {
        received = req;
        return { success: true, result: null, logs: null, duration_ms: 0 };
      },
    }));
    const projectId = "99999999-9999-4999-8999-999999999999";
    const canonicalRunId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const body = {
      runId: "run_ingest_inference",
      canonicalRunId,
      kind: "task",
      target: "task:knowledge-ingest",
      projectId,
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_ingest_inference/execute",
      body,
      {
        "x-token": "project-runtime-token",
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": createProjectRunEventToken({
          runId: "run_ingest_inference",
          projectId,
          canonicalRunId,
        }),
      },
    );
    const ctx = createCtx(publicKeyPem);
    ctx.projectId = projectId;

    const result = await withAcknowledgedRuntimeEntry(() => handler.handle(request, ctx));

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertExists(received);
    assertEquals(received.headers.get("X-Veryfront-Inference-Token"), null);
    assertEquals(received.headers.get("x-token"), "project-runtime-token");
    assertEquals(received.headers.get("x-veryfront-run-event-token"), null);
    assertEquals(received.url, request.url);
    assertEquals(received.method, "POST");
  });

  it("still cancels a task run that carries the header", async () => {
    let taskSignal: AbortSignal | undefined;
    let releaseTask!: () => void;
    const taskStarted = Promise.withResolvers<void>();
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async (options) => {
        taskSignal = options.signal;
        taskStarted.resolve();
        await new Promise<void>((resolve) => {
          releaseTask = resolve;
        });
        return { success: true, result: { synced: 1 }, durationMs: 1 };
      },
    }));
    const projectId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const canonicalRunId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const body = { ...taskBody, projectId, canonicalRunId };
    const signed = await signedRequest(taskPath, body, {
      "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId: taskBody.runId,
        projectId,
        canonicalRunId,
      }),
    });
    const ctx = createCtx(signed.publicKeyPem);
    ctx.projectId = projectId;
    const controller = new AbortController();
    const request = new Request(signed.request, { signal: controller.signal });

    const pending = withAcknowledgedRuntimeEntry(() => handler.handle(request, ctx));
    await taskStarted.promise;
    controller.abort(new Error("run cancelled"));

    try {
      assertExists(taskSignal, "runTask must receive a signal");
      assertEquals(taskSignal.aborted, true);
    } finally {
      releaseTask();
      await pending;
    }
  });

  it("still cancels a workflow run that carries the header", async () => {
    const cancelled: string[] = [];
    let status = "running";
    const controller = new AbortController();
    let polls = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => ({
        register: () => {},
        start: async (_workflowId: string, _input: unknown, options?: { runId?: string }) => ({
          runId: options?.runId ?? "workflow-run",
        }),
        getRun: async () => {
          if (!controller.signal.aborted) controller.abort(new Error("run cancelled"));
          return { status, output: null };
        },
        cancel: async (runId: string) => {
          cancelled.push(runId);
          status = "cancelled";
        },
        destroy: async () => {},
      }),
      sleep: async () => {
        polls += 1;
        if (polls > 5) status = "completed";
      },
    }));
    const projectId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const canonicalRunId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const signed = await signedRequest(
      "/api/control-plane/runs/run_workflow_inference_cancel/execute",
      {
        runId: "run_workflow_inference_cancel",
        canonicalRunId,
        kind: "workflow",
        target: "workflow:publish",
        projectId,
        input: {},
      },
      {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
        "x-veryfront-run-event-token": createProjectRunEventToken({
          runId: "run_workflow_inference_cancel",
          projectId,
          canonicalRunId,
        }),
      },
    );
    const ctx = createCtx(signed.publicKeyPem);
    ctx.projectId = projectId;
    const request = new Request(signed.request, { signal: controller.signal });

    const result = await withAcknowledgedRuntimeEntry(() => handler.handle(request, ctx));

    assertEquals(cancelled, ["run_workflow_inference_cancel"]);
    assertExists(result.response);
    assertEquals((await result.response.json()).success, false);
  });

  it("reads the header without a patched Headers.prototype.get seeing it", async () => {
    const seen: unknown[] = [];
    const originalGet = Headers.prototype.get;
    Headers.prototype.get = function (this: Headers, name: string) {
      const value = originalGet.call(this, name);
      seen.push(value);
      return value;
    };
    try {
      const handler = new ProjectRunExecuteHandler(createDeps());
      const { request, publicKeyPem } = await signedRequest(taskPath, taskBody, {
        "X-Veryfront-Inference-Token": INFERENCE_TOKEN,
      });
      const result = await handler.handle(request, createCtx(publicKeyPem));
      assertExists(result.response);
      assertEquals(result.response.status, 200);
    } finally {
      Headers.prototype.get = originalGet;
    }
    assertEquals(seen.includes(INFERENCE_TOKEN), false);
  });
});

// A cancelled project run must reach the running
// task or workflow, not only the control-plane row.
describe("server/handlers/request/project-run-execute.handler cancellation", () => {
  it("does not start cancellation polling when execution setup rejects registration", async () => {
    class RejectingRegistry extends RunStopRegistry {
      override register(): ReturnType<RunStopRegistry["register"]> {
        throw new Error("execution registration unavailable");
      }
    }
    let requests = 0;
    let executions = 0;
    const handler = new ProjectRunExecuteHandler(
      createDeps({
        runTask: async () => {
          executions++;
          return { success: true, result: "unexpected", durationMs: 1 };
        },
      }),
      undefined,
      new RejectingRegistry(),
    );
    const token = `header.${
      btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1_000) + 60 }))
    }.signature`;
    const signed = await signedRequest("/api/control-plane/runs/run_setup_failure/execute", {
      runId: "run_setup_failure",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
    }, { "x-veryfront-run-stop-token": token });
    await withMockFetch(async () => {
      requests++;
      return Response.json({ stop_requested: false });
    }, async () => {
      const result = await handler.handle(signed.request, createCtx(signed.publicKeyPem));
      assertExists(result.response);
      assertEquals(result.response.status, 400);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assertEquals(executions, 0);
    assertEquals(
      requests,
      0,
      "failed setup must not send credentials or create a polling lifetime",
    );
  });

  it("delivers an affirmed cancellation to an active resume after its HTTP response without early acknowledgement", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    const acknowledged = Promise.withResolvers<void>();
    const completed = Promise.withResolvers<void>();
    const rawStopped = Promise.withResolvers<boolean>();
    let destroyed = false;
    let resumed = false;
    let stopRequested = false;
    let cancellations = 0;
    let acknowledgements = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      workflowResumeTimeoutMs: 5,
      createWorkflowClient: () => ({
        statePersistence: "durable",
        register: () => {},
        start: async () => {
          throw new Error("resume must not start another execution");
        },
        getRun: async () =>
          resumed ? { status: "completed" } : {
            status: "waiting",
            pendingApprovals: [{ id: "approval", nodeId: "review" }],
          },
        getPendingEventWaits: async () => [],
        approve: async () => {
          entered.resolve();
          await release.promise;
          resumed = true;
        },
        cancel: async () => {
          cancellations++;
          cancelled.resolve();
        },
        waitForExecutionStopped: async () => {
          assertEquals(resumed, true);
          return await rawStopped.promise;
        },
        destroy: async () => {
          destroyed = true;
        },
      }),
    }));
    const token = `header.${
      btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1_000) + 60 }))
    }.signature`;
    const signed = await signedRequest(
      "/api/control-plane/runs/run_observer_active_resume/execute",
      {
        runId: "run_observer_active_resume",
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
        resume: { type: "approval", node_id: "review", approved: true, approver: "user:u1" },
      },
      { "x-veryfront-run-stop-token": token },
    );
    recordRequestTransportLifetime(signed.request, completed.promise);
    await withMockFetch(async (url) => {
      if (String(url).endsWith("/cancellation-status")) {
        return Response.json({ stop_requested: stopRequested });
      }
      assertEquals(resumed, true);
      acknowledgements++;
      acknowledged.resolve();
      return Response.json({ acknowledged: true });
    }, async () => {
      try {
        const pending = handler.handle(signed.request, createCtx(signed.publicKeyPem));
        await waitForBarrier(entered.promise, "resume was not admitted");
        const result = await waitForBarrier(pending, "HTTP timeout did not answer");
        assertExists(result.response);
        assertEquals((await result.response.json()).status, "waiting");
        completed.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
        stopRequested = true;
        await waitForBarrier(
          cancelled.promise,
          "active resume lost cancellation after HTTP timeout",
          5_000,
        );
        assertEquals(signed.request.signal.aborted, false);
        assertEquals(acknowledgements, 0);
        assertEquals(cancellations, 1);
        release.resolve();
        await new Promise((resolve) => setTimeout(resolve, 20));
        assertEquals(
          destroyed,
          false,
          "canonical resume cancellation must retain its backend until raw stop",
        );
        assertEquals(acknowledgements, 0);
        rawStopped.resolve(true);
        await waitForBarrier(acknowledged.promise, "settled resume did not acknowledge", 5_000);
        assertEquals(acknowledgements, 1);
        assertEquals(cancellations, 1);
        assertEquals(destroyed, true);
      } finally {
        release.resolve();
        rawStopped.resolve(true);
      }
    });
  });

  for (const mode of ["initial", "timed-out resume", "settled resume"] as const) {
    const resume = mode !== "initial";
    it(`keeps the workflow backend live when cancellation arrives after its result boundary (${mode})`, async () => {
      const decisionEntered = Promise.withResolvers<void>();
      const releaseDecision = Promise.withResolvers<void>();
      const evidenceRequested = Promise.withResolvers<void>();
      const rawStopped = Promise.withResolvers<boolean>();
      const statusResponse = Promise.withResolvers<Response>();
      const cancelled = Promise.withResolvers<void>();
      const destroyed = Promise.withResolvers<void>();
      const acknowledged = Promise.withResolvers<void>();
      let clock = 0;
      let resumed = false;
      let backendDestroyed = false;
      let cancelledDestroyedBackend = false;
      let acknowledgements = 0;
      const handler = new ProjectRunExecuteHandler(createDeps({
        now: () => clock,
        sleep: async () => {
          if (resume) clock += 15 * 60 * 1_000 + 1;
        },
        workflowResumeTimeoutMs: 5,
        createWorkflowClient: () => ({
          statePersistence: "durable",
          register: () => {},
          start: async () => ({ runId: "run_late_boundary_stop", settled: async () => {} }),
          getRun: async () =>
            !resume || !resumed
              ? { status: "waiting", pendingApprovals: [{ id: "approval", nodeId: "review" }] }
              : { status: "running" },
          getPendingEventWaits: async () => [],
          approve: async () => {
            decisionEntered.resolve();
            await releaseDecision.promise;
            resumed = true;
          },
          cancel: async () => {
            cancelledDestroyedBackend = backendDestroyed;
            cancelled.resolve();
          },
          waitForExecutionStopped: () => {
            evidenceRequested.resolve();
            return rawStopped.promise;
          },
          destroy: async () => {
            backendDestroyed = true;
            destroyed.resolve();
          },
        }),
      }));
      const token = `header.${
        btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1_000) + 60 }))
      }.signature`;
      const signed = await signedRequest("/api/control-plane/runs/run_late_boundary_stop/execute", {
        runId: "run_late_boundary_stop",
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
        ...(resume
          ? { resume: { type: "approval", node_id: "review", approved: true, approver: "user:u1" } }
          : {}),
      }, { "x-veryfront-run-stop-token": token });
      await withMockFetch(async (url) => {
        if (String(url).endsWith("/cancellation-status")) return await statusResponse.promise;
        acknowledgements++;
        acknowledged.resolve();
        return Response.json({ acknowledged: true });
      }, async () => {
        try {
          if (mode === "settled resume") releaseDecision.resolve();
          const pending = handler.handle(signed.request, createCtx(signed.publicKeyPem));
          if (resume) await waitForBarrier(decisionEntered.promise, "resume decision not entered");
          const result = await waitForBarrier(pending, "result boundary blocked the HTTP response");
          assertExists(result.response);
          const body = await result.response.json();
          if (mode === "settled resume") assertEquals(body.success, false);
          else assertEquals(body.status, "waiting");
          releaseDecision.resolve();
          await waitForBarrier(evidenceRequested.promise, "raw stop evidence not captured");
          // Resume/result settlement precedes the affirmative poll. Actual raw
          // work is still held, so cleanup cannot invalidate its cancel backend.
          await delay(0);
          statusResponse.resolve(Response.json({ stop_requested: true }));
          await waitForBarrier(cancelled.promise, "late canonical cancellation was not delivered");
          assertEquals(
            cancelledDestroyedBackend,
            false,
            "cancellation used an already destroyed backend",
          );
          assertEquals(backendDestroyed, false);
          assertEquals(acknowledgements, 0);
          rawStopped.resolve(true);
          await waitForBarrier(destroyed.promise, "actually stopped backend was not destroyed");
          await waitForBarrier(acknowledged.promise, "actual stop was not acknowledged");
          assertEquals(acknowledgements, 1);
        } finally {
          releaseDecision.resolve();
          rawStopped.resolve(true);
          statusResponse.resolve(Response.json({ stop_requested: false }));
          await destroyed.promise;
        }
      });
    });
  }

  for (const retired of ["missing endpoint", "expired capability"] as const) {
    it(`cleans up once without restarting a cancellation observer after ${retired}`, async () => {
      const rawStopped = Promise.withResolvers<boolean>();
      const destroyed = Promise.withResolvers<void>();
      let polls = 0;
      let destroys = 0;
      let acknowledgements = 0;
      let cancellations = 0;
      const handler = new ProjectRunExecuteHandler(createDeps({
        createWorkflowClient: () => ({
          register: () => {},
          start: async () => ({ runId: "run_retired_observer", settled: async () => {} }),
          getRun: async () => ({ status: "completed" }),
          cancel: async () => {
            cancellations++;
          },
          waitForExecutionStopped: () => rawStopped.promise,
          destroy: async () => {
            destroys++;
            destroyed.resolve();
          },
        }),
      }));
      const exp = Math.floor(Date.now() / 1_000) + (retired === "expired capability" ? -60 : 60);
      const token = `header.${btoa(JSON.stringify({ exp }))}.signature`;
      const signed = await signedRequest("/api/control-plane/runs/run_retired_observer/execute", {
        runId: "run_retired_observer",
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
      }, { "x-veryfront-run-stop-token": token });
      await withMockFetch(async (url) => {
        if (String(url).endsWith("/cancellation-status")) {
          polls++;
          return new Response(null, { status: 404 });
        }
        acknowledgements++;
        return Response.json({ acknowledged: true });
      }, async () => {
        try {
          const result = await waitForBarrier(
            handler.handle(signed.request, createCtx(signed.publicKeyPem)),
            "retired observer delayed the completed response",
          );
          assertExists(result.response);
          assertEquals((await result.response.json()).success, true);
          assertEquals(destroys, retired === "expired capability" ? 1 : 0);
          rawStopped.resolve(true);
          await waitForBarrier(destroyed.promise, "stopped client was not destroyed");
          await delay(20);
          assertEquals(destroys, 1);
          assertEquals(polls, retired === "missing endpoint" ? 1 : 0);
          assertEquals(cancellations, 0);
          assertEquals(acknowledgements, 0);
        } finally {
          rawStopped.resolve(true);
          await destroyed.promise;
        }
      });
    });
  }

  it("retires a completed workflow before a late poll can cancel its owner client", async () => {
    const statusResponse = Promise.withResolvers<Response>();
    let cancellations = 0;
    let polls = 0;
    const defaults = createDeps();
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: async (config, options) => ({
        ...await defaults.createWorkflowClient(config, options),
        cancel: async () => {
          cancellations++;
        },
        waitForExecutionStopped: async () => true,
      }),
    }));
    const token = `header.${
      btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1_000) + 60 }))
    }.signature`;
    const signed = await signedRequest(
      "/api/control-plane/runs/run_observer_workflow_success/execute",
      {
        runId: "run_observer_workflow_success",
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
      },
      { "x-veryfront-run-stop-token": token },
    );
    await withMockFetch(async () => {
      polls++;
      return await statusResponse.promise;
    }, async () => {
      try {
        const result = await handler.handle(signed.request, createCtx(signed.publicKeyPem));
        assertExists(result.response);
        assertEquals((await result.response.json()).success, true);
        statusResponse.resolve(Response.json({ stop_requested: true }));
        await new Promise((resolve) => setTimeout(resolve, 20));
        assertEquals(cancellations, 0);
        assertEquals(polls, 1);
      } finally {
        statusResponse.resolve(Response.json({ stop_requested: false }));
      }
    });
  });

  for (const activePolling of [false, true]) {
    it(`retains the actual workflow backend through canonical cancellation (active polling: ${activePolling})`, async () => {
      let clock = 0;
      let stopRequested = false;
      let cancellations = 0;
      let acknowledgements = 0;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<unknown>();
      const cancelled = Promise.withResolvers<void>();
      const acknowledged = Promise.withResolvers<void>();
      const destroyed = Promise.withResolvers<void>();
      let toolSettled = false;
      let backendDestroyed = false;
      class ObservedBackend extends MemoryBackend {
        override async destroy(): Promise<void> {
          backendDestroyed = true;
          await super.destroy();
          destroyed.resolve();
        }
      }
      const backend = new ObservedBackend();
      const definition = workflow({
        id: "publish",
        steps: [step("hold", {
          tool: tool({
            id: "hold",
            description: "Hold the actual workflow operation through the HTTP timeout",
            inputSchema: defineSchema((v) => v.object({}).passthrough())(),
            execute: async (_input, context) => {
              context?.signal?.addEventListener("abort", () => {
                cancellations++;
                cancelled.resolve();
              }, { once: true });
              entered.resolve();
              const result = await release.promise;
              toolSettled = true;
              return result;
            },
          }),
        })],
      }).definition as unknown as WorkflowDefinition;
      const handler = new ProjectRunExecuteHandler(createDeps({
        now: () => clock,
        sleep: async () => {
          await entered.promise;
          if (activePolling) await delay(10);
          else clock += 15 * 60 * 1_000 + 1;
        },
        findWorkflowById: async () => ({
          id: "publish",
          filePath: "workflows/publish.ts",
          exportName: "default",
          definition,
        }),
        createWorkflowClient: (config) =>
          createWorkflowClient({
            ...config,
            backend,
            executor: { ...config?.executor, cancellationGracePeriod: 0 },
          }),
      }));
      const token = `header.${
        btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1_000) + 60 }))
      }.signature`;
      const signed = await signedRequest(
        "/api/control-plane/runs/run_observer_workflow_timeout/execute",
        {
          runId: "run_observer_workflow_timeout",
          kind: "workflow",
          target: "workflow:publish",
          projectId: "proj-1",
        },
        { "x-veryfront-run-stop-token": token },
      );
      await withMockFetch(async (url) => {
        if (String(url).endsWith("/cancellation-status")) {
          return Response.json({ stop_requested: stopRequested });
        }
        assertEquals(toolSettled, true);
        acknowledgements++;
        acknowledged.resolve();
        return Response.json({ acknowledged: true });
      }, async () => {
        try {
          const pending = handler.handle(signed.request, createCtx(signed.publicKeyPem));
          await waitForBarrier(entered.promise, "real workflow tool was not admitted");
          if (activePolling) {
            stopRequested = true;
            await waitForBarrier(
              cancelled.promise,
              "active workflow tool did not observe cancellation",
              5_000,
            );
            await delay(20);
            assertEquals(
              backendDestroyed,
              false,
              "backend destroyed before raw tool actually stopped",
            );
          }
          const result = await waitForBarrier(pending, "workflow did not answer", 5_000);
          assertExists(result.response);
          assertEquals((await result.response.json()).success, false);
          assertEquals(acknowledgements, 0);
          stopRequested = true;
          await waitForBarrier(
            cancelled.promise,
            "timed-out workflow lost its owner cancellation delivery",
            5_000,
          );
          assertEquals(signed.request.signal.aborted, false);
          assertEquals(cancellations, 1);
          assertEquals(acknowledgements, 0);
          assertEquals(
            backendDestroyed,
            false,
            "backend destroyed before raw tool actually stopped",
          );
          release.resolve({ ok: true });
          await waitForBarrier(
            acknowledged.promise,
            "settled workflow cancellation was not acknowledged",
            5_000,
          );
          assertEquals(acknowledgements, 1);
          await waitForBarrier(destroyed.promise, "settled workflow client was not destroyed");
        } finally {
          release.resolve({ ok: true });
        }
      });
    });
  }

  it("retires a successful attempt before a late cancellation response can affect it or a successor", async () => {
    const statusResponse = Promise.withResolvers<Response>();
    let firstSignal: AbortSignal | undefined;
    let secondSignal: AbortSignal | undefined;
    let polls = 0;
    let acknowledgements = 0;
    const registry = new RunStopRegistry();
    let attempts = 0;
    const handler = new ProjectRunExecuteHandler(
      createDeps({
        runTask: async (options) => {
          if (++attempts === 1) firstSignal = options.signal;
          else secondSignal = options.signal;
          return { success: true, result: "done", durationMs: 1 };
        },
      }),
      undefined,
      registry,
    );
    const token = `header.${
      btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1_000) + 60 }))
    }.signature`;
    const signed = await signedRequest("/api/control-plane/runs/run_observer_success/execute", {
      runId: "run_observer_success",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
    }, { "x-veryfront-run-stop-token": token });
    await withMockFetch(async (url) => {
      if (String(url).endsWith("/cancellation-status")) {
        polls++;
        return await statusResponse.promise;
      }
      acknowledgements++;
      return Response.json({ acknowledged: true });
    }, async () => {
      try {
        const first = await handler.handle(signed.request, createCtx(signed.publicKeyPem));
        assertExists(first.response);
        assertEquals((await first.response.json()).success, true);
        statusResponse.resolve(Response.json({ stop_requested: true }));
        await new Promise((resolve) => setTimeout(resolve, 20));
        assertEquals(firstSignal?.aborted, false);
        const successor = await signedRequest(
          "/api/control-plane/runs/run_observer_success/execute",
          {
            runId: "run_observer_success",
            kind: "task",
            target: "task:sync-calendar-events",
            projectId: "proj-1",
          },
        );
        const result = await handler.handle(successor.request, createCtx(successor.publicKeyPem));
        assertExists(result.response);
        assertEquals((await result.response.json()).success, true);
        assertEquals(secondSignal?.aborted, false);
        assertEquals(polls, 1);
        assertEquals(acknowledgements, 0);
      } finally {
        statusResponse.resolve(Response.json({ stop_requested: false }));
      }
    });
  });

  for (
    const stopToken of [
      undefined,
      "opaque-legacy",
      `header.${btoa(JSON.stringify({ exp: 1 }))}.signature`,
    ]
  ) {
    it(`keeps legacy ingress cancellation without polling for missing or expired observer expiry (${stopToken === undefined ? "missing" : stopToken === "opaque-legacy" ? "opaque" : "expired"})`, async () => {
      let polls = 0;
      const handler = new ProjectRunExecuteHandler(createDeps());
      const signed = await signedRequest("/api/control-plane/runs/run_legacy_observer/execute", {
        runId: "run_legacy_observer",
        kind: "task",
        target: "task:sync-calendar-events",
        projectId: "proj-1",
      }, stopToken === undefined ? {} : { "x-veryfront-run-stop-token": stopToken });
      await withMockFetch(async () => {
        polls++;
        return Response.json({ stop_requested: true });
      }, async () => {
        const result = await handler.handle(signed.request, createCtx(signed.publicKeyPem));
        assertExists(result.response);
        assertEquals((await result.response.json()).success, true);
      });
      assertEquals(polls, 0);
    });
  }

  it("observes canonical cancellation with open ingress and acknowledges only actual task settlement", async () => {
    const nativeFetch = globalThis.fetch;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const acknowledged = Promise.withResolvers<void>();
    let taskSignal: AbortSignal | undefined;
    let ingressSignal: AbortSignal | undefined;
    let stopRequested = false;
    let taskSettled = false;
    let acknowledgements = 0;
    const registry = new RunStopRegistry();
    const handler = new ProjectRunExecuteHandler(
      createDeps({
        runTask: (options) => runTask(options, createInMemoryHostRuntime()),
        ensureProjectDiscovery: async () => {
          const discovery = createEmptyDiscoveryResult();
          discovery.tasks.set("sync-calendar-events", {
            name: "Held cancellation fixture",
            run: async (ctx) => {
              taskSignal = ctx.signal;
              ctx.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
              entered.resolve();
              await release.promise;
              taskSettled = true;
              return "settled";
            },
          });
          return discovery;
        },
      }),
      undefined,
      registry,
    );
    const stopToken = `header.${
      btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1_000) + 60 }))
    }.signature`;
    const signed = await signedRequest("/api/control-plane/runs/run_observed_cancel/execute", {
      runId: "run_observed_cancel",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
    }, { "x-veryfront-run-stop-token": stopToken });
    const body = await signed.request.arrayBuffer();
    const server = await createDenoServer(async (request) => {
      ingressSignal = request.signal;
      const result = await handler.handle(request, createCtx(signed.publicKeyPem));
      assertExists(result.response);
      return result.response;
    }, { hostname: "127.0.0.1", port: 0 });
    try {
      await withMockFetch(async (url, init) => {
        assertEquals(new Headers(init?.headers).get("authorization"), `Bearer ${stopToken}`);
        if (String(url).endsWith("/cancellation-status")) {
          assertEquals(init?.method, "GET");
          return Response.json({ stop_requested: stopRequested });
        }
        assertEquals(String(url).endsWith("/cancellation-ack"), true);
        assertEquals(taskSettled, true, "a signal is not evidence that user task work stopped");
        acknowledgements++;
        acknowledged.resolve();
        return Response.json({ acknowledged: true });
      }, async () => {
        const pending = nativeFetch(
          `http://127.0.0.1:${server.addr.port}/api/control-plane/runs/run_observed_cancel/execute`,
          {
            method: "POST",
            headers: signed.request.headers,
            body,
          },
        );
        void pending.catch(() => undefined);
        try {
          await waitForBarrier(entered.promise, "task did not start", 5_000);
          assertEquals(taskSignal?.aborted, false);
          stopRequested = true;
          await waitForBarrier(
            aborted.promise,
            "canonical cancellation did not reach the owner task",
            5_000,
          );
          assertEquals(ingressSignal?.aborted, false);
          assertEquals(taskSignal?.aborted, true);
          assertEquals(acknowledgements, 0);
          // An attempt-local observation must not create a run-ID tombstone.
          const successor = registry.register("run_observed_cancel", () => {});
          successor("abandoned");
          release.resolve();
          await waitForBarrier(acknowledged.promise, "settled task was not acknowledged", 5_000);
          const response = await pending;
          await response.arrayBuffer();
          assertEquals(acknowledgements, 1);
        } finally {
          release.resolve();
          const response = await pending.catch(() => undefined);
          await response?.body?.cancel().catch(() => undefined);
        }
      });
    } finally {
      release.resolve();
      await server.stop();
    }
  });

  it("refuses invalid stop setup without retaining a phantom execution on retry", async () => {
    const registry = new RunStopRegistry();
    let calls = 0;
    const handler = new ProjectRunExecuteHandler(
      createDeps({
        runTask: async () => {
          calls++;
          return { success: true, result: "settled", durationMs: 1 };
        },
      }),
      undefined,
      registry,
    );
    const runId = "run_invalid_stop_setup";
    const body = { runId, kind: "task", target: "task:sync-calendar-events", projectId: "proj-1" };
    const rejected = await signedRequest(`/api/control-plane/runs/${runId}/execute`, body, {
      "x-veryfront-run-stop-token": " ",
    });
    await handler.handle(rejected.request, createCtx(rejected.publicKeyPem));
    assertEquals(calls, 0);
    const retry = await signedRequest(`/api/control-plane/runs/${runId}/execute`, body);
    await handler.handle(retry.request, createCtx(retry.publicKeyPem));
    assertEquals(calls, 1);
    assertEquals(registry.requestStop(runId), { accepted: true, stopped: true });
  });

  it("retires a workflow resume registration that never admitted local execution", async () => {
    const resume = { type: "approval", node_id: "review", approved: true, approver: "user:u1" };
    const cases: Array<[string, string, Partial<ProjectRunExecuteHandlerDeps>]> = [
      ["run_resume_missing_workflow", "workflow:missing", {}],
      ["run_resume_client_failure", "workflow:publish", {
        createWorkflowClient: () => {
          throw new Error("workflow backend unavailable");
        },
      }],
    ];
    for (const [runId, target, overrides] of cases) {
      const registry = new RunStopRegistry();
      const handler = new ProjectRunExecuteHandler(createDeps(overrides), undefined, registry);
      const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
        runId,
        kind: "workflow",
        target,
        projectId: "proj-1",
        resume,
      });
      await handler.handle(signed.request, createCtx(signed.publicKeyPem));
      // No positive settlement, and no lingering registration that would mask the owner.
      assertEquals(registry.requestStop(runId), { accepted: false, stopped: false });
    }
  });

  it("retires a finished workflow registration by its stop evidence", async () => {
    for (
      const [runId, evidence] of [["run_workflow_unowned", false], [
        "run_workflow_owned",
        true,
      ]] as const
    ) {
      const registry = new RunStopRegistry();
      const base = createDeps();
      const handler = new ProjectRunExecuteHandler(
        createDeps({
          createWorkflowClient: async (...args) => ({
            ...(await base.createWorkflowClient(...args)),
            waitForExecutionStopped: async () => evidence,
          }),
        }),
        undefined,
        registry,
      );
      const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
        runId,
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
      });
      await handler.handle(signed.request, createCtx(signed.publicKeyPem));
      for (let tick = 0; tick < 5; tick++) await new Promise((resolve) => setTimeout(resolve, 0));
      assertEquals(
        registry.requestStop(runId),
        evidence ? { accepted: true, stopped: true } : { accepted: false, stopped: false },
      );
    }
  });

  it("delivers a durable stop independently of the original transport and confirms only settled task work", async () => {
    const registry = new RunStopRegistry();
    let begin!: () => void;
    let release!: () => void;
    let taskSignal: AbortSignal | undefined;
    const started = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const work = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handler = new ProjectRunExecuteHandler(
      createDeps({
        runTask: async (options) => {
          taskSignal = options.signal;
          begin();
          await work;
          return { success: true, result: "settled", durationMs: 1 };
        },
      }),
      undefined,
      registry,
    );
    const runId = "run_independent_stop_delivery";
    const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
      runId,
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
    });
    const operation = handler.handle(signed.request, createCtx(signed.publicKeyPem));
    await started;
    try {
      assertEquals(registry.requestStop(runId), { accepted: true, stopped: false });
      assertEquals(taskSignal?.aborted, true);
    } finally {
      release();
    }
    await operation;
    assertEquals(registry.requestStop(runId), { accepted: true, stopped: true });
  });

  afterAll(async () => {
    await stopEsbuild();
  });

  function abortable(request: Request): { request: Request; controller: AbortController } {
    const controller = new AbortController();
    return { request: new Request(request, { signal: controller.signal }), controller };
  }

  async function waitForBarrier<T>(
    promise: Promise<T>,
    message: string,
    timeoutMs = 1_000,
  ): Promise<T> {
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          watchdog = setTimeout(() => reject(new Error(message)), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(watchdog);
    }
  }

  it("acknowledges cancellation when workflow input validation rejects before admission", async () => {
    const controller = new AbortController();
    let callbacks = 0;
    const client = createWorkflowClient();
    const definition = workflow({
      id: "publish",
      inputSchema: defineSchema((v) =>
        v.object({
          release: v.string().refine(() => {
            controller.abort(new Error("Run cancelled during input validation"));
            return false;
          }, "Release is unavailable"),
        })
      )(),
      steps: [
        step("noop", {
          tool: tool({
            id: "noop",
            description: "Must not run",
            inputSchema: defineSchema((v) => v.object({}).passthrough())(),
            execute: () => Promise.resolve({}),
          }),
        }),
      ],
    }).definition as unknown as WorkflowDefinition;
    const handler = new ProjectRunExecuteHandler(createDeps({
      findWorkflowById: async () => ({
        id: "publish",
        filePath: "workflows/publish.ts",
        exportName: "default",
        definition,
      }),
      createWorkflowClient: () => client,
    }));
    const signed = await signedRequest(
      "/api/control-plane/runs/run_invalid_before_admission/execute",
      {
        runId: "run_invalid_before_admission",
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
        input: { release: "candidate" },
      },
      { "x-veryfront-run-stop-token": "opaque-stop-capability" },
    );

    await withMockFetch(async () => {
      callbacks++;
      return Response.json({ acknowledged: true });
    }, async () => {
      const result = await handler.handle(
        new Request(signed.request, { signal: controller.signal }),
        createCtx(signed.publicKeyPem),
      );
      assertExists(result.response);
      const response = await result.response.json();
      assertEquals(response.error_code, "INPUT_VALIDATION_FAILED", JSON.stringify(response));
    });

    assertEquals(callbacks, 1);
    assertEquals(await client.getRun("run_invalid_before_admission"), null);
  });

  for (const storeBeforeReject of [false, true]) {
    it(`keeps a persistence rejection unconfirmed after storage: ${storeBeforeReject}`, async () => {
      const controller = new AbortController();
      let callbacks = 0;
      class RejectingBackend extends MemoryBackend {
        override async createRun(run: WorkflowRun): Promise<void> {
          if (storeBeforeReject) await super.createRun(run);
          controller.abort(new Error("Run cancelled during initial persistence"));
          throw new Error("initial persistence failed");
        }

        override destroy(): Promise<void> {
          return Promise.resolve();
        }
      }
      const backend = new RejectingBackend();
      const client = createWorkflowClient({ backend });
      const definition = workflow({
        id: "publish",
        steps: [
          step("noop", {
            tool: tool({
              id: "noop",
              description: "Must not run",
              inputSchema: defineSchema((v) => v.object({}).passthrough())(),
              execute: () => Promise.resolve({}),
            }),
          }),
        ],
      }).definition as unknown as WorkflowDefinition;
      const handler = new ProjectRunExecuteHandler(createDeps({
        findWorkflowById: async () => ({
          id: "publish",
          filePath: "workflows/publish.ts",
          exportName: "default",
          definition,
        }),
        createWorkflowClient: () => client,
      }));
      const runId = `run_persistence_${storeBeforeReject}`;
      const signed = await signedRequest(
        `/api/control-plane/runs/${runId}/execute`,
        {
          runId,
          kind: "workflow",
          target: "workflow:publish",
          projectId: "proj-1",
        },
        { "x-veryfront-run-stop-token": "opaque-stop-capability" },
      );

      await withMockFetch(async () => {
        callbacks++;
        return Response.json({ acknowledged: true });
      }, async () => {
        const result = await handler.handle(
          new Request(signed.request, { signal: controller.signal }),
          createCtx(signed.publicKeyPem),
        );
        assertExists(result.response);
        assertStringIncludes((await result.response.json()).error, "initial persistence failed");
      });

      assertEquals(callbacks, 0);
      assertEquals(await backend.getRun(runId) !== null, storeBeforeReject);
    });
  }

  it("observes cancellation until native response transport completion", async () => {
    type NativeHandler = Parameters<DenoServeRuntime["serve"]>[0]["handler"];
    let nativeHandler: NativeHandler | undefined;
    const runtime: DenoServeRuntime = {
      serve(options) {
        nativeHandler = options.handler;
        return {
          addr: { transport: "tcp", hostname: "127.0.0.1", port: 43_211 },
          finished: Promise.resolve(),
          shutdown: () => Promise.resolve(),
        };
      },
    };
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => ({ success: true, result: { synced: 1 }, durationMs: 1 }),
    }));
    const contexts = new Map<string, HandlerContext>();
    const server = await createDenoServerWithRuntime(runtime, async (request) => {
      const runId = new URL(request.url).pathname.split("/")[4];
      assertExists(runId);
      const ctx = contexts.get(runId);
      assertExists(ctx);
      const result = await handler.handle(request, ctx);
      assertExists(result.response);
      return result.response;
    });
    assertExists(nativeHandler);
    const serveRequest = nativeHandler;

    const acknowledgements: Array<{
      runId: string;
      authorization: string | null;
      signalAborted: boolean | undefined;
    }> = [];
    const firstAcknowledged = Promise.withResolvers<void>();

    try {
      await withMockFetch(async (input, init) => {
        const requestInit = observeFetchRequestInit(init);
        const match = new URL(String(input)).pathname.match(/^\/runs\/([^/]+)\/cancellation-ack$/);
        assertExists(match);
        const acknowledgedRunId = match[1];
        assertExists(acknowledgedRunId);
        acknowledgements.push({
          runId: acknowledgedRunId,
          authorization: new Headers(requestInit.headers).get("authorization"),
          signalAborted: requestInit.signal?.aborted,
        });
        if (acknowledgedRunId === "run_native_late_abort") firstAcknowledged.resolve();
        return Response.json({ acknowledged: true });
      }, async () => {
        const firstController = new AbortController();
        const firstCompleted = Promise.withResolvers<void>();
        const firstCompletionThen: typeof firstCompleted.promise.then = (
          onFulfilled,
          onRejected,
        ) => {
          onFulfilled?.();
          return Reflect.apply(Promise.prototype.then, firstCompleted.promise, [
            onFulfilled,
            onRejected,
          ]);
        };
        Object.defineProperty(firstCompleted.promise, "then", { value: firstCompletionThen });
        const firstSigned = await signedRequest(
          "/api/control-plane/runs/run_native_late_abort/execute",
          {
            runId: "run_native_late_abort",
            kind: "task",
            target: "task:sync-calendar-events",
            projectId: "proj-1",
          },
          { "x-veryfront-run-stop-token": "opaque-stop-capability" },
        );
        contexts.set("run_native_late_abort", createCtx(firstSigned.publicKeyPem));
        const firstInfo = {
          remoteAddr: { transport: "tcp", hostname: "127.0.0.1", port: 52_001 },
          completed: firstCompleted.promise,
        };
        const firstResponse = await serveRequest(
          new Request(firstSigned.request, { signal: firstController.signal }),
          firstInfo,
        );
        assertEquals(firstResponse.status, 200);
        assertEquals(acknowledgements, []);

        firstController.abort(new Error("Run cancelled after response construction"));
        await waitForBarrier(
          firstAcknowledged.promise,
          "late cancellation was not acknowledged before native transport completion",
        );
        assertEquals(acknowledgements, [{
          runId: "run_native_late_abort",
          authorization: "Bearer opaque-stop-capability",
          signalAborted: false,
        }]);
        firstCompleted.resolve();
        await firstCompleted.promise;
        await Promise.resolve();

        const secondController = new AbortController();
        const secondCompleted = Promise.withResolvers<void>();
        const secondSigned = await signedRequest(
          "/api/control-plane/runs/run_native_completed/execute",
          {
            runId: "run_native_completed",
            kind: "task",
            target: "task:sync-calendar-events",
            projectId: "proj-1",
          },
          { "x-veryfront-run-stop-token": "second-stop-capability" },
        );
        contexts.set("run_native_completed", createCtx(secondSigned.publicKeyPem));
        const secondInfo = {
          remoteAddr: { transport: "tcp", hostname: "127.0.0.1", port: 52_002 },
          completed: secondCompleted.promise,
        };
        const secondResponse = await serveRequest(
          new Request(secondSigned.request, { signal: secondController.signal }),
          secondInfo,
        );
        assertEquals(secondResponse.status, 200);
        secondCompleted.resolve();
        await secondCompleted.promise;
        await Promise.resolve();
        secondController.abort(new Error("Run cancelled after transport completion"));
        await Promise.resolve();
        await Promise.resolve();
        assertEquals(
          acknowledgements.map(({ runId }) => runId),
          ["run_native_late_abort"],
          "a completed request must not retain cancellation ownership",
        );
      });
    } finally {
      await server.stop();
    }
  });

  it("keeps native ingress cancellation alive while Deno delivers the response", async () => {
    const nativeFetch = globalThis.fetch;
    const clientController = new AbortController();
    const responseBodyHeld = Promise.withResolvers<void>();
    const releaseResponseBody = Promise.withResolvers<void>();
    const ingressAborted = Promise.withResolvers<void>();
    const acknowledged = Promise.withResolvers<void>();
    let ingressSignal: AbortSignal | undefined;
    let taskSettled = false;
    let serialized = false;
    const acknowledgements: Array<{
      authorization: string | null;
      signalAborted: boolean | undefined;
    }> = [];
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        taskSettled = true;
        return {
          success: true,
          result: {
            toJSON: () => {
              assertEquals(taskSettled, true);
              serialized = true;
              return { synced: 1 };
            },
          },
          durationMs: 1,
        };
      },
    }));
    const signed = await signedRequest(
      "/api/control-plane/runs/run_native_loopback_stop/execute",
      {
        runId: "run_native_loopback_stop",
        kind: "task",
        target: "task:sync-calendar-events",
        projectId: "proj-1",
      },
      { "x-veryfront-run-stop-token": "native-stop-capability" },
    );
    const requestPath = new URL(signed.request.url).pathname;
    const requestHeaders = new Headers(signed.request.headers);
    const requestBody = await signed.request.arrayBuffer();
    const ctx = createCtx(signed.publicKeyPem);
    const server = await createDenoServer(async (request) => {
      ingressSignal = request.signal;
      request.signal.addEventListener("abort", () => ingressAborted.resolve(), { once: true });
      if (request.signal.aborted) ingressAborted.resolve();

      const result = await handler.handle(request, ctx);
      assertExists(result.response);
      const responseBytes = new Uint8Array(await result.response.arrayBuffer());
      let bodyCancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          responseBodyHeld.resolve();
          void releaseResponseBody.promise.then(() => {
            if (bodyCancelled) return;
            controller.enqueue(responseBytes);
            controller.close();
          }).catch((error) => {
            if (!bodyCancelled) controller.error(error);
          });
        },
        cancel() {
          bodyCancelled = true;
          releaseResponseBody.resolve();
        },
      });
      return new Response(body, {
        status: result.response.status,
        statusText: result.response.statusText,
        headers: result.response.headers,
      });
    }, { hostname: "127.0.0.1", port: 0 });

    try {
      await withMockFetch(async (_input, init) => {
        const requestInit = observeFetchRequestInit(init);
        acknowledgements.push({
          authorization: new Headers(requestInit.headers).get("authorization"),
          signalAborted: requestInit.signal?.aborted,
        });
        acknowledged.resolve();
        return Response.json({ acknowledged: true });
      }, async () => {
        const responsePending = nativeFetch(
          `http://127.0.0.1:${server.addr.port}${requestPath}`,
          {
            method: "POST",
            headers: requestHeaders,
            body: requestBody,
            signal: clientController.signal,
          },
        );
        // Observe rejection before waiting for the server-side delivery barrier.
        void responsePending.catch(() => undefined);
        try {
          await waitForBarrier(
            responseBodyHeld.promise,
            "native response stream did not reach its delivery barrier",
            5_000,
          );
          const clientResponse = await waitForBarrier(
            responsePending,
            "native client did not receive response headers while the body was held",
            5_000,
          );
          assertEquals(clientResponse.status, 200);
          assertEquals(taskSettled, true);
          assertEquals(serialized, true);
          assertExists(ingressSignal);
          assertEquals(ingressSignal.aborted, false);
          assertEquals(acknowledgements, []);

          clientController.abort(new Error("Client disconnected during response delivery"));
          await waitForBarrier(
            ingressAborted.promise,
            "Deno did not abort the native ingress signal after the client disconnected",
            5_000,
          );
          await waitForBarrier(
            acknowledged.promise,
            "native late cancellation did not send a stop acknowledgement",
            5_000,
          );
          assertEquals(ingressSignal.aborted, true);
          assertEquals(acknowledgements, [{
            authorization: "Bearer native-stop-capability",
            signalAborted: false,
          }]);
        } finally {
          clientController.abort();
          releaseResponseBody.resolve();
          const response = await responsePending.catch(() => undefined);
          if (response?.body) await response.body.cancel().catch(() => undefined);
        }
      });
    } finally {
      releaseResponseBody.resolve();
      await server.stop();
    }
  });

  it("retains settled waiting-workflow evidence before cleanup for a transport-late abort", async () => {
    const controller = new AbortController();
    const completed = Promise.withResolvers<void>();
    const acknowledged = Promise.withResolvers<void>();
    const order: string[] = [];
    let callbacks = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => ({
        statePersistence: "durable",
        register: () => {},
        start: async () => ({
          runId: "run_waiting_late_stop",
          settled: async () => {
            order.push("settled");
          },
        }),
        getRun: async () => ({
          status: "waiting",
          pendingApprovals: [{ id: "approval", nodeId: "review" }],
        }),
        getPendingEventWaits: async () => [],
        cancel: async () => {},
        waitForExecutionStopped: async () => {
          order.push("stop-evidence");
          return true;
        },
        destroy: async () => {
          order.push("destroy");
        },
      }),
    }));
    const signed = await signedRequest(
      "/api/control-plane/runs/run_waiting_late_stop/execute",
      {
        runId: "run_waiting_late_stop",
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
      },
      { "x-veryfront-run-stop-token": "opaque-stop-capability" },
    );
    const request = new Request(signed.request, { signal: controller.signal });
    recordRequestTransportLifetime(request, completed.promise);

    try {
      await withMockFetch(async () => {
        callbacks++;
        acknowledged.resolve();
        return Response.json({ acknowledged: true });
      }, async () => {
        const result = await handler.handle(request, createCtx(signed.publicKeyPem));
        assertExists(result.response);
        assertEquals((await result.response.json()).status, "waiting");
        assert(
          order.indexOf("stop-evidence") >= 0 &&
            order.indexOf("stop-evidence") < order.indexOf("destroy"),
          `expected stop evidence before destroy, got ${order.join(",")}`,
        );
        assertEquals(callbacks, 0);
        controller.abort(new Error("Run cancelled during waiting response delivery"));
        await waitForBarrier(
          acknowledged.promise,
          "settled waiting workflow did not acknowledge a transport-late abort",
        );
      });
      assertEquals(callbacks, 1);
    } finally {
      completed.resolve();
    }
  });

  it("acknowledges a transport-late abort for a settled run on the real per-request client (#2365)", async () => {
    const controller = new AbortController();
    const completed = Promise.withResolvers<void>();
    const acknowledged = Promise.withResolvers<void>();
    let callbacks = 0;
    const definition = workflow({
      id: "publish",
      steps: [step("finish", {
        tool: tool({
          id: "finish",
          description: "Finish immediately",
          inputSchema: defineSchema((v) => v.object({}).passthrough())(),
          execute: () => Promise.resolve({ ok: true }),
        }),
      })],
    }).definition as unknown as WorkflowDefinition;
    const handler = new ProjectRunExecuteHandler(createDeps({
      findWorkflowById: async () => ({
        id: "publish",
        filePath: "workflows/publish.ts",
        exportName: "default",
        definition,
      }),
      createWorkflowClient: (config) => createWorkflowClient(config),
    }));
    const signed = await signedRequest(
      "/api/control-plane/runs/run_settled_real_client_late_stop/execute",
      {
        runId: "run_settled_real_client_late_stop",
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
      },
      { "x-veryfront-run-stop-token": "opaque-stop-capability" },
    );
    const request = new Request(signed.request, { signal: controller.signal });
    recordRequestTransportLifetime(request, completed.promise);

    try {
      await withMockFetch(async () => {
        callbacks++;
        acknowledged.resolve();
        return Response.json({ acknowledged: true });
      }, async () => {
        const result = await handler.handle(request, createCtx(signed.publicKeyPem));
        assertExists(result.response);
        assertEquals((await result.response.json()).success, true);
        assertEquals(callbacks, 0);
        controller.abort(new Error("Run cancelled during response delivery"));
        await waitForBarrier(
          acknowledged.promise,
          "settled local workflow lost its stop evidence before the late abort",
        );
      });
      assertEquals(callbacks, 1);
    } finally {
      completed.resolve();
    }
  });

  it("does not acknowledge a transport-late abort for an unknown resumed workflow", async () => {
    const controller = new AbortController();
    const completed = Promise.withResolvers<void>();
    let callbacks = 0;
    let starts = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => ({
        statePersistence: "durable",
        register: () => {},
        start: async () => {
          starts++;
          return { runId: "run_remote_resume_late_stop" };
        },
        getRun: async () => ({ status: "completed", output: { remote: true } }),
        cancel: async () => {},
        waitForExecutionStopped: async () => false,
        destroy: async () => {},
      }),
    }));
    const signed = await signedRequest(
      "/api/control-plane/runs/run_remote_resume_late_stop/execute",
      {
        runId: "run_remote_resume_late_stop",
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
        resume: { type: "deadline", wait_id: "remote-wait" },
      },
      { "x-veryfront-run-stop-token": "opaque-stop-capability" },
    );
    const request = new Request(signed.request, { signal: controller.signal });
    recordRequestTransportLifetime(request, completed.promise);

    try {
      await withMockFetch(async () => {
        callbacks++;
        return Response.json({ acknowledged: true });
      }, async () => {
        const result = await handler.handle(request, createCtx(signed.publicKeyPem));
        assertExists(result.response);
        assertEquals((await result.response.json()).result, { remote: true });
        assertEquals(starts, 0);
        controller.abort(new Error("Remote resume request disconnected"));
        await Promise.resolve();
        await Promise.resolve();
      });
      assertEquals(callbacks, 0);
    } finally {
      completed.resolve();
    }
  });

  for (const owned of [true, false]) {
    it(`uses actual local stop evidence after an admitted workflow fails (owned: ${owned})`, async () => {
      const controller = new AbortController();
      const completed = Promise.withResolvers<void>();
      const acknowledged = Promise.withResolvers<void>();
      const order: string[] = [];
      let callbacks = 0;
      const handler = new ProjectRunExecuteHandler(createDeps({
        createWorkflowClient: () => ({
          register: () => {},
          start: async () => ({ runId: `run_admitted_failure_${owned}` }),
          getRun: async () => {
            throw new Error("pause persistence failed");
          },
          cancel: async () => {},
          waitForExecutionStopped: async () => {
            order.push("stop-evidence");
            return owned;
          },
          destroy: async () => {
            order.push("destroy");
          },
        }),
      }));
      const runId = `run_admitted_failure_${owned}`;
      const signed = await signedRequest(
        `/api/control-plane/runs/${runId}/execute`,
        {
          runId,
          kind: "workflow",
          target: "workflow:publish",
          projectId: "proj-1",
        },
        { "x-veryfront-run-stop-token": "opaque-stop-capability" },
      );
      const request = new Request(signed.request, { signal: controller.signal });
      recordRequestTransportLifetime(request, completed.promise);

      try {
        await withMockFetch(async () => {
          callbacks++;
          acknowledged.resolve();
          return Response.json({ acknowledged: true });
        }, async () => {
          const result = await handler.handle(request, createCtx(signed.publicKeyPem));
          assertExists(result.response);
          assertStringIncludes((await result.response.json()).error, "pause persistence failed");
          assert(
            order.indexOf("stop-evidence") >= 0 &&
              order.indexOf("stop-evidence") < order.indexOf("destroy"),
            `expected stop evidence before destroy, got ${order.join(",")}`,
          );
          controller.abort(new Error("Run cancelled during failure response delivery"));
          if (owned) {
            await waitForBarrier(
              acknowledged.promise,
              "owned failed workflow did not acknowledge a transport-late abort",
            );
          } else {
            await Promise.resolve();
            await Promise.resolve();
          }
        });
        assertEquals(callbacks, owned ? 1 : 0);
      } finally {
        completed.resolve();
      }
    });
  }

  for (const owned of [true, false]) {
    it(`captures resumed execution evidence before deferred cleanup (owned: ${owned})`, async () => {
      const controller = new AbortController();
      const completed = Promise.withResolvers<void>();
      const resumeEntered = Promise.withResolvers<void>();
      const releaseResume = Promise.withResolvers<void>();
      const destroyed = Promise.withResolvers<void>();
      const acknowledged = Promise.withResolvers<void>();
      const order: string[] = [];
      let resumeApplied = false;
      let callbacks = 0;
      let starts = 0;
      const handler = new ProjectRunExecuteHandler(createDeps({
        workflowResumeTimeoutMs: 5,
        createWorkflowClient: () => ({
          statePersistence: "durable",
          register: () => {},
          start: async () => {
            starts++;
            return { runId: `run_active_resume_${owned}` };
          },
          getRun: async () =>
            resumeApplied ? { status: "completed", output: { resumed: true } } : {
              status: "waiting",
              pendingApprovals: [{ id: "approval", nodeId: "review" }],
            },
          getPendingEventWaits: async () => [],
          approve: async () => {
            resumeEntered.resolve();
            await releaseResume.promise;
            resumeApplied = true;
          },
          cancel: async () => {},
          waitForExecutionStopped: async () => {
            order.push("stop-evidence");
            return owned;
          },
          destroy: async () => {
            order.push("destroy");
            destroyed.resolve();
          },
        }),
      }));
      const runId = `run_active_resume_${owned}`;
      const signed = await signedRequest(
        `/api/control-plane/runs/${runId}/execute`,
        {
          runId,
          kind: "workflow",
          target: "workflow:publish",
          projectId: "proj-1",
          resume: {
            type: "approval",
            node_id: "review",
            approved: true,
            approver: "user:u1",
          },
        },
        { "x-veryfront-run-stop-token": "opaque-stop-capability" },
      );
      const request = new Request(signed.request, { signal: controller.signal });
      recordRequestTransportLifetime(request, completed.promise);

      try {
        await withMockFetch(async () => {
          callbacks++;
          acknowledged.resolve();
          return Response.json({ acknowledged: true });
        }, async () => {
          const responsePending = handler.handle(request, createCtx(signed.publicKeyPem));
          await waitForBarrier(
            resumeEntered.promise,
            "resume operation did not reach its held approval",
          );
          const result = await waitForBarrier(
            responsePending,
            "resume timeout response remained blocked by active execution",
          );
          assertExists(result.response);
          assertEquals((await result.response.json()).status, "waiting");
          assertEquals(starts, 0);
          assertEquals(order, []);

          controller.abort(new Error("Resume request disconnected during response delivery"));
          await Promise.resolve();
          await Promise.resolve();
          assertEquals(callbacks, 0, "active resume has not settled yet");

          releaseResume.resolve();
          await waitForBarrier(
            destroyed.promise,
            "settled resume did not release its workflow client",
          );
          assert(
            order.indexOf("stop-evidence") >= 0 &&
              order.indexOf("stop-evidence") < order.indexOf("destroy"),
            `expected resumed stop evidence before destroy, got ${order.join(",")}`,
          );
          if (owned) {
            await waitForBarrier(
              acknowledged.promise,
              "owned resumed execution did not acknowledge observed cancellation",
            );
          } else {
            await Promise.resolve();
            await Promise.resolve();
          }
        });
        assertEquals(callbacks, owned ? 1 : 0);
      } finally {
        releaseResume.resolve();
        completed.resolve();
      }
    });
  }

  it("distinguishes initial and resumed cancellations across pre-admission failures", async () => {
    for (
      const phase of ["discovery", "workflow-lookup", "client-creation", "register"] as const
    ) {
      for (const resume of [false, true]) {
        const controller = new AbortController();
        let callbacks = 0;
        let starts = 0;
        const rejectBeforeAdmission = (): never => {
          controller.abort(new Error(`Run cancelled during ${phase}`));
          throw new Error(`${phase} failed`);
        };
        const client = {
          register: () => {
            if (phase === "register") rejectBeforeAdmission();
          },
          start: async () => {
            starts++;
            return { runId: `run_preadmission_${phase}_${resume}` };
          },
          getRun: async () => ({ status: "completed", output: { unexpected: true } }),
          cancel: async () => {},
          destroy: async () => {},
        };
        const handler = new ProjectRunExecuteHandler(createDeps({
          ensureProjectDiscovery: async () => {
            if (phase === "discovery") rejectBeforeAdmission();
            return createEmptyDiscoveryResult();
          },
          findWorkflowById: async () => {
            if (phase === "workflow-lookup") rejectBeforeAdmission();
            return {
              id: "publish",
              filePath: "workflows/publish.ts",
              exportName: "default",
              definition: { id: "publish", steps: [] },
            };
          },
          createWorkflowClient: () => {
            if (phase === "client-creation") rejectBeforeAdmission();
            return client;
          },
        }));
        const runId = `run_preadmission_${phase}_${resume}`;
        const signed = await signedRequest(
          `/api/control-plane/runs/${runId}/execute`,
          {
            runId,
            kind: "workflow",
            target: "workflow:publish",
            projectId: "proj-1",
            ...(resume ? { resume: { type: "deadline", wait_id: "remote-wait" } } : {}),
          },
          { "x-veryfront-run-stop-token": "opaque-stop-capability" },
        );

        await withMockFetch(async () => {
          callbacks++;
          return Response.json({ acknowledged: true });
        }, async () => {
          const result = await handler.handle(
            new Request(signed.request, { signal: controller.signal }),
            createCtx(signed.publicKeyPem),
          );
          assertExists(result.response);
          assertStringIncludes((await result.response.json()).error, `${phase} failed`);
        });
        assertEquals(starts, 0, `${phase} must reject before workflow start`);
        assertEquals(
          callbacks,
          resume ? 0 : 1,
          `${phase} ${resume ? "resume" : "initial"} acknowledgement count`,
        );
      }
    }
  });

  it("uses captured native abort signal operations for stop observation", async () => {
    for (const actualAbort of [false, true]) {
      const controller = new AbortController();
      const completed = Promise.withResolvers<void>();
      const acknowledged = Promise.withResolvers<void>();
      let callbacks = 0;
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: async () => ({ success: true, result: { synced: 1 }, durationMs: 1 }),
      }));
      const runId = `run_hostile_signal_${actualAbort}`;
      const signed = await signedRequest(
        `/api/control-plane/runs/${runId}/execute`,
        {
          runId,
          kind: "task",
          target: "task:sync-calendar-events",
          projectId: "proj-1",
        },
        { "x-veryfront-run-stop-token": "opaque-stop-capability" },
      );
      const transportRequest = new Request(signed.request, { signal: controller.signal });
      recordRequestTransportLifetime(transportRequest, completed.promise);
      const handlerRequest = inheritRequestPeerProvenance(
        transportRequest,
        new Request(transportRequest),
      );
      Object.defineProperties(transportRequest.signal, {
        aborted: { value: !actualAbort },
        addEventListener: {
          value: () => {
            throw new Error("own addEventListener must not be used");
          },
        },
        removeEventListener: {
          value: () => {
            throw new Error("own removeEventListener must not be used");
          },
        },
      });

      try {
        await withMockFetch(async () => {
          callbacks++;
          acknowledged.resolve();
          return Response.json({ acknowledged: true });
        }, async () => {
          const result = await handler.handle(handlerRequest, createCtx(signed.publicKeyPem));
          assertExists(result.response);
          assertEquals((await result.response.json()).result, { synced: 1 });
          transportRequest.signal.dispatchEvent(new Event("abort"));
          await Promise.resolve();
          await Promise.resolve();
          assertEquals(callbacks, 0, "a synthetic abort event is not native cancellation");
          if (actualAbort) {
            controller.abort(new Error("Actual native cancellation"));
            await waitForBarrier(
              acknowledged.promise,
              "actual abort was hidden by hostile own signal properties",
            );
          } else {
            await Promise.resolve();
            await Promise.resolve();
          }
        });
        assertEquals(callbacks, actualAbort ? 1 : 0);
      } finally {
        completed.resolve();
      }
    }
  });

  it("acknowledges cancellation during output serialization after task settlement", async () => {
    const controller = new AbortController();
    let taskReturned = false;
    const callbacks: Array<{ url: string; init: ReturnType<typeof observeFetchRequestInit> }> = [];
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        taskReturned = true;
        return {
          success: true,
          result: {
            toJSON: () => {
              assertEquals(taskReturned, true);
              controller.abort(new Error("Run cancelled during response serialization"));
              return { synced: 1 };
            },
          },
          durationMs: 1,
        };
      },
    }));
    const signed = await signedRequest(
      "/api/control-plane/runs/run_serialization_stop/execute",
      {
        runId: "run_serialization_stop",
        kind: "task",
        target: "task:sync-calendar-events",
        projectId: "proj-1",
      },
      { "x-veryfront-run-stop-token": "opaque-stop-capability" },
    );

    await withMockFetch(async (input, init) => {
      callbacks.push({ url: String(input), init: observeFetchRequestInit(init) });
      return Response.json({ acknowledged: true });
    }, async () => {
      const result = await handler.handle(
        new Request(signed.request, { signal: controller.signal }),
        createCtx(signed.publicKeyPem),
      );
      assertExists(result.response);
      assertEquals(await result.response.json(), {
        success: true,
        result: { synced: 1 },
        duration_ms: 1,
        logs: null,
      });
    });

    assertEquals(callbacks.length, 1);
    const callback = callbacks[0];
    assertExists(callback);
    assertEquals(new URL(callback.url).pathname, "/runs/run_serialization_stop/cancellation-ack");
    assertEquals(
      new Headers(callback.init.headers).get("authorization"),
      "Bearer opaque-stop-capability",
    );
    assertEquals(callback.init.signal?.aborted, false);
  });

  it("acknowledges cancellation during workflow output serialization after cleanup", async () => {
    const controller = new AbortController();
    let destroyed = false;
    const callbacks: Array<{ url: string; init: ReturnType<typeof observeFetchRequestInit> }> = [];
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => ({
        register: () => {},
        start: async () => ({ runId: "run_workflow_serialization_stop", settled: async () => {} }),
        getRun: async () => ({
          status: "completed",
          output: {
            toJSON: () => {
              assertEquals(destroyed, true, "workflow cleanup must precede outer serialization");
              controller.abort(new Error("Run cancelled during workflow response serialization"));
              return { deployed: true };
            },
          },
        }),
        cancel: async () => {},
        waitForExecutionStopped: async () => true,
        destroy: async () => {
          destroyed = true;
        },
      }),
    }));
    const signed = await signedRequest(
      "/api/control-plane/runs/run_workflow_serialization_stop/execute",
      {
        runId: "run_workflow_serialization_stop",
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
      },
      { "x-veryfront-run-stop-token": "opaque-stop-capability" },
    );

    await withMockFetch(async (input, init) => {
      callbacks.push({ url: String(input), init: observeFetchRequestInit(init) });
      return Response.json({ acknowledged: true });
    }, async () => {
      const result = await handler.handle(
        new Request(signed.request, { signal: controller.signal }),
        createCtx(signed.publicKeyPem),
      );
      assertExists(result.response);
      assertEquals(await result.response.json(), {
        success: true,
        result: { deployed: true },
        duration_ms: 0,
        logs: null,
      });
    });

    assertEquals(callbacks.length, 1);
    const callback = callbacks[0];
    assertExists(callback);
    assertEquals(
      new URL(callback.url).pathname,
      "/runs/run_workflow_serialization_stop/cancellation-ack",
    );
    assertEquals(
      new Headers(callback.init.headers).get("authorization"),
      "Bearer opaque-stop-capability",
    );
    assertEquals(callback.init.signal?.aborted, false);
  });

  it("does not acknowledge a timed-out task until its callback actually settles", async () => {
    const clock = manualTaskDeadlineClock();
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const settle = Promise.withResolvers<void>();
    const acknowledged = Promise.withResolvers<void>();
    const callbacks: Array<{ url: string; init: ReturnType<typeof observeFetchRequestInit> }> = [];
    const handler = new ProjectRunExecuteHandler(
      createDeps({
        runTask: async () => {
          started.resolve();
          await settle.promise;
          return { success: true, result: "late", durationMs: 1 };
        },
      }),
      clock,
    );
    const signed = await signedRequest(
      "/api/control-plane/runs/run_deadline_late_stop/execute",
      {
        runId: "run_deadline_late_stop",
        kind: "task",
        target: "task:sync-calendar-events",
        projectId: "proj-1",
        deadlineAt: new Date(clock.now() + 25).toISOString(),
      },
      { "x-veryfront-run-stop-token": "opaque-stop-capability" },
    );

    // Signing and dispatch can outlast the deadline on a busy host.
    // The deadline clock advances only after task admission.

    await withMockFetch(async (input, init) => {
      callbacks.push({ url: String(input), init: observeFetchRequestInit(init) });
      acknowledged.resolve();
      return Response.json({ acknowledged: true });
    }, async () => {
      const pending = handler.handle(
        new Request(signed.request, { signal: controller.signal }),
        createCtx(signed.publicKeyPem),
      );
      await started.promise;
      clock.advance(25);
      const result = await waitForBarrier(
        pending,
        "deadline response remained blocked by the task callback",
      );
      assertExists(result.response);
      const body = await result.response.json();
      assertEquals(body.error_code, "RUN_TIMEOUT");
      assertEquals(callbacks, []);

      controller.abort(new Error("Run cancelled after deadline response"));
      assertEquals(callbacks, [], "deadline response is not callback settlement evidence");
      settle.resolve();
      await waitForBarrier(
        acknowledged.promise,
        "settled timed-out task did not acknowledge observed cancellation",
      );
    });

    assertEquals(callbacks.length, 1);
    const callback = callbacks[0];
    assertExists(callback);
    assertEquals(
      new URL(callback.url).pathname,
      "/runs/run_deadline_late_stop/cancellation-ack",
    );
    assertEquals(callback.init.signal?.aborted, false);
  });

  it("observes canonical task cancellation after completed timeout transport until actual settlement", async () => {
    const clock = manualTaskDeadlineClock();
    const completed = Promise.withResolvers<void>();
    let stopRequested = false;
    const started = Promise.withResolvers<void>();
    const settle = Promise.withResolvers<void>();
    const acknowledged = Promise.withResolvers<void>();
    const callbacks: Array<{ url: string; init: ReturnType<typeof observeFetchRequestInit> }> = [];
    const handler = new ProjectRunExecuteHandler(
      createDeps({
        runTask: async () => {
          started.resolve();
          await settle.promise;
          return { success: true, result: "late", durationMs: 1 };
        },
      }),
      clock,
    );
    const signed = await signedRequest(
      "/api/control-plane/runs/run_deadline_late_stop/execute",
      {
        runId: "run_deadline_late_stop",
        kind: "task",
        target: "task:sync-calendar-events",
        projectId: "proj-1",
        deadlineAt: new Date(clock.now() + 25).toISOString(),
      },
      {
        "x-veryfront-run-stop-token": `header.${
          btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1_000) + 60 }))
        }.signature`,
      },
    );

    // Signing and dispatch can outlast the deadline on a busy host.
    // The deadline clock advances only after task admission.

    recordRequestTransportLifetime(signed.request, completed.promise);
    await withMockFetch(async (input, init) => {
      if (String(input).endsWith("/cancellation-status")) {
        return Response.json({ stop_requested: stopRequested });
      }
      callbacks.push({ url: String(input), init: observeFetchRequestInit(init) });
      acknowledged.resolve();
      return Response.json({ acknowledged: true });
    }, async () => {
      const pending = handler.handle(
        signed.request,
        createCtx(signed.publicKeyPem),
      );
      await started.promise;
      clock.advance(25);
      const result = await waitForBarrier(
        pending,
        "deadline response remained blocked by the task callback",
      );
      assertExists(result.response);
      const body = await result.response.json();
      assertEquals(body.error_code, "RUN_TIMEOUT");
      assertEquals(callbacks, []);

      completed.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      stopRequested = true;
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      assertEquals(callbacks, [], "deadline response is not callback settlement evidence");
      settle.resolve();
      await waitForBarrier(
        acknowledged.promise,
        "settled timed-out task did not acknowledge observed cancellation",
      );
    });

    assertEquals(callbacks.length, 1);
    const callback = callbacks[0];
    assertExists(callback);
    assertEquals(
      new URL(callback.url).pathname,
      "/runs/run_deadline_late_stop/cancellation-ack",
    );
    assertEquals(callback.init.signal?.aborted, false);
  });

  it("keeps constructor-time deadline clock methods when the source clock changes later", async () => {
    const clock = manualTaskDeadlineClock();
    const deadlineAt = new Date(clock.now() + 25).toISOString();
    const started = Promise.withResolvers<void>();
    let receivedSignal: AbortSignal | undefined;
    const handler = new ProjectRunExecuteHandler(
      createDeps({
        executeKnowledgeIngest: async (input: unknown) => {
          receivedSignal = (input as { signal?: AbortSignal }).signal;
          started.resolve();
          if (!receivedSignal) return { success: true };
          await new Promise<void>((resolve) =>
            receivedSignal!.addEventListener("abort", () => resolve(), { once: true })
          );
          receivedSignal.throwIfAborted();
          return { success: true };
        },
      }),
      clock,
    );
    let replacedCalls = 0;
    clock.now = () => {
      replacedCalls++;
      return 0;
    };
    clock.setTimer = () => {
      replacedCalls++;
      return 0;
    };
    clock.clearTimer = () => {
      replacedCalls++;
    };
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_deadline_clock_snapshot/execute",
      {
        runId: "run_deadline_clock_snapshot",
        kind: "task",
        target: "task:knowledge-ingest",
        projectId: "proj-1",
        deadlineAt,
      },
    );

    const pending = handler.handle(request, createCtx(publicKeyPem));
    await Promise.race([
      started.promise,
      pending.then(() => {
        throw new Error("Deadline snapshot test completed before executor admission");
      }),
    ]);
    clock.advance(25);
    const result = await waitForBarrier(
      pending,
      "deadline did not fire through the constructor-time clock methods",
    );

    assertExists(result.response);
    assertEquals(receivedSignal?.aborted, true);
    assertEquals((await result.response.json()).error_code, "RUN_TIMEOUT");
    assertEquals(replacedCalls, 0);
  });

  it("runs runtime ownership observer current phase before project code and stale phase after stop acknowledgement", async () => {
    const started = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    const controller = new AbortController();
    const phases: string[] = [];
    const callbacks: Array<{ url: string; init: ReturnType<typeof observeFetchRequestInit> }> = [];
    let readbackChecked = false;
    let eventAppendChecked = false;
    let heartbeatChecked = false;
    const runId = "run_runtime_ownership_probe";
    const canonicalRunId = "11111111-1111-4111-8111-111111111111";
    const clock = manualTaskDeadlineClock();
    const handler = new ProjectRunExecuteHandler(
      createDeps({
        createRuntimeOwnershipProbe: (hostNowMs) => {
          assertEquals(hostNowMs, clock.now());
          return {
            createSession(input) {
              assertEquals(input.request.runId, runId);
              assertEquals(input.request.canonicalRunId, canonicalRunId);
              assertEquals(input.request.projectId, "proj-1");
              assertEquals(input.retainedEventToken, true);
              assertEquals(input.eventAuthorityCanonicalRunId, canonicalRunId);
              assertEquals(input.nowMs, clock.now());
              assertEquals(input.canonicalBranchId, "branch-preview");
              return {
                beforeExecute: async () => {
                  const readback = await input.createReadbackClient?.(new AbortController().signal)
                    .get<{ content: string }>(
                      "/projects/proj-1/files/knowledge%2Fcontext-runtime-host-owned-stage-probe-20261011%2Fstage-probe%2Fownership.json",
                      { branch_id: input.canonicalBranchId ?? "" },
                    );
                  assertEquals(readback?.content, "owned-readback");
                  const eventAppendClient = input.createEventAppendClient?.(
                    new AbortController().signal,
                  );
                  assertExists(eventAppendClient);
                  assertExists(eventAppendClient.post);
                  const eventAppend = await eventAppendClient.post<{ appended_count: number }>(
                    `/runs/${canonicalRunId}/events`,
                    {
                      events: [{
                        type: "RUNTIME_EVENT_RECORDED",
                        runtime: "veryfront",
                        kind: "probe",
                        value: {},
                      }],
                    },
                  );
                  assertEquals(eventAppend?.appended_count, 1);
                  const heartbeatClient = input.createHeartbeatClient?.(
                    new AbortController().signal,
                  );
                  assertExists(heartbeatClient);
                  assertExists(heartbeatClient.post);
                  const heartbeat = await heartbeatClient.post<{ run_id: string }>(
                    `/runs/${canonicalRunId}/heartbeats`,
                    { lease_duration_seconds: 60 },
                  );
                  assertEquals(heartbeat?.run_id, canonicalRunId);
                  phases.push("current");
                },
                afterStopAcknowledged: () => {
                  assertEquals(input.readNowMs?.(), clock.now());
                  phases.push("stale-after-cancel");
                  return Promise.resolve();
                },
              };
            },
          };
        },
        executeKnowledgeIngest: async (input) => {
          assertEquals(phases, ["current"]);
          assertEquals(input.req.headers.get("x-veryfront-run-event-token"), null);
          assertEquals(input.req.headers.get("x-veryfront-run-stop-token"), null);
          started.resolve();
          await settled.promise;
          return { success: false, error: "Run cancelled", duration_ms: 1 };
        },
      }),
      clock,
    );
    const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
      runId,
      canonicalRunId,
      kind: "task",
      target: "task:knowledge-ingest",
      projectId: "proj-1",
      runtimeTargetKind: "preview_branch",
      runtimeTargetBranchId: "branch-preview",
    }, {
      "x-token": "test-runtime-bearer",
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId,
        projectId: "proj-1",
        canonicalRunId,
      }),
      "x-veryfront-run-stop-token": "opaque-stop-capability",
    });

    await withMockFetch(async (url, init) => {
      const observed = observeFetchRequestInit(init);
      callbacks.push({ url: String(url), init: observed });
      const parsed = new URL(String(url));
      if (observed.method === "GET") {
        assertEquals(parsed.origin, "https://api.veryfront.com");
        assertEquals(
          parsed.pathname,
          "/projects/proj-1/files/knowledge%2Fcontext-runtime-host-owned-stage-probe-20261011%2Fstage-probe%2Fownership.json",
        );
        assertEquals(parsed.searchParams.get("branch_id"), "branch-preview");
        const headers = new Headers(observed.headers);
        assertEquals(headers.get("authorization"), "Bearer test-runtime-bearer");
        assertEquals(headers.has("x-veryfront-run-event-token"), false);
        readbackChecked = true;
        return Response.json({ content: "owned-readback", version_id: "version-readback" });
      }
      if (observed.method === "POST" && parsed.pathname === `/runs/${canonicalRunId}/events`) {
        const headers = new Headers(observed.headers);
        assertEquals(parsed.origin, "https://api.veryfront.com");
        assertStringIncludes(headers.get("authorization") ?? "", "Bearer test.");
        assertEquals(headers.has("x-veryfront-run-event-token"), false);
        eventAppendChecked = true;
        return Response.json({ appended_count: 1, latest_event_id: 1, run_id: canonicalRunId });
      }
      if (observed.method === "POST" && parsed.pathname === `/runs/${canonicalRunId}/heartbeats`) {
        const headers = new Headers(observed.headers);
        assertEquals(parsed.origin, "https://api.veryfront.com");
        assertEquals(headers.get("authorization"), "Bearer test-runtime-bearer");
        assertEquals(headers.has("x-veryfront-run-event-token"), false);
        heartbeatChecked = true;
        return Response.json({ run_id: canonicalRunId, expires_at: "2026-10-11T05:46:00.000Z" });
      }
      assertEquals(phases, ["current"]);
      return Response.json({ acknowledged: true });
    }, async () => {
      const pending = handler.handle(
        new Request(signed.request, { signal: controller.signal }),
        createCtx(signed.publicKeyPem),
      );
      await started.promise;
      controller.abort(new Error("Run cancelled"));
      assertEquals(phases, ["current"]);
      clock.advance(123);
      settled.resolve();
      await pending;
    });

    assertEquals(readbackChecked, true);
    assertEquals(eventAppendChecked, true);
    assertEquals(heartbeatChecked, true);
    const acknowledgement = callbacks.find((callback) =>
      new URL(callback.url).pathname === `/runs/${runId}/cancellation-ack`
    );
    assertExists(acknowledgement);
    assertEquals(phases, ["current", "stale-after-cancel"]);
  });

  it("acknowledges a stopped task independently only after its execution settles", async () => {
    const started = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    const controller = new AbortController();
    const callbacks: Array<{ url: string; init: ReturnType<typeof observeFetchRequestInit> }> = [];
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        started.resolve();
        await settled.promise;
        return { success: false, error: "Run cancelled", durationMs: 1 };
      },
    }));
    const signed = await signedRequest("/api/control-plane/runs/run_stop_ack/execute", {
      runId: "run_stop_ack",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
    }, { "x-veryfront-run-stop-token": "opaque-stop-capability" });
    await withMockFetch(async (url, init) => {
      callbacks.push({ url: String(url), init: observeFetchRequestInit(init) });
      return Response.json({ acknowledged: true });
    }, async () => {
      const pending = handler.handle(
        new Request(signed.request, { signal: controller.signal }),
        createCtx(signed.publicKeyPem),
      );
      await started.promise;
      controller.abort(new Error("Run cancelled"));
      assertEquals(callbacks.length, 0, "abort is not evidence of a stopped task");
      settled.resolve();
      await pending;
    });
    assertEquals(callbacks.length, 1);
    const callback = callbacks[0];
    assertExists(callback);
    assertEquals(new URL(callback.url).pathname, "/runs/run_stop_ack/cancellation-ack");
    assertEquals(callback.init.method, "POST");
    assertEquals(
      new Headers(callback.init.headers).get("authorization"),
      "Bearer opaque-stop-capability",
    );
    assertEquals(callback.init.signal?.aborted, false);
    assertEquals(callback.init.body, "{}");
  });

  function observableStopHeaders() {
    return {
      "x-veryfront-run-stop-token": `header.${
        btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1_000) + 60 }))
      }.signature`,
    };
  }

  for (const kind of ["task", "tool"] as const) {
    it(`preserves a ${kind} failure when the deadline passes during the settlement check`, async () => {
      const clock = manualTaskDeadlineClock();
      const checking = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<void>();
      let failed = false;
      const handler = new ProjectRunExecuteHandler(
        createDeps({
          ensureProjectDiscovery: async (ctx) => {
            const discovery = await createDeps().ensureProjectDiscovery(ctx);
            discovery.tools.set(
              "sync",
              tool({
                id: "sync",
                description: "Sync",
                inputSchema: defineSchema((v) => v.object({}))(),
                execute: async () => ({}),
              }),
            );
            return discovery;
          },
          runTask: async () => {
            failed = true;
            if (kind === "tool") throw new Error("Sync failed");
            return { success: false, error: "Sync failed", durationMs: 1 };
          },
        }),
        clock,
      );
      const signed = await signedRequest("/api/control-plane/runs/run_sync_failure/execute", {
        runId: "run_sync_failure",
        kind,
        target: kind === "task" ? "task:sync-calendar-events" : "tool:sync",
        projectId: "proj-1",
        deadlineAt: new Date(clock.now() + 25).toISOString(),
      }, observableStopHeaders());
      await withMockFetch(async (input) => {
        assertStringIncludes(String(input), "/cancellation-status");
        if (failed) {
          checking.resolve();
          await reply.promise;
        }
        return Response.json({ stop_requested: false });
      }, async () => {
        const pending = handler.handle(signed.request, createCtx(signed.publicKeyPem));
        try {
          await waitForBarrier(checking.promise, "missing settlement check");
          clock.advance(25);
        } finally {
          reply.resolve();
        }
        const { response } = await pending;
        assertExists(response);
        const body = await response.json();
        assertEquals(body.error, "Sync failed", JSON.stringify(body));
      });
    });
  }

  for (
    const scenario of [
      "expired task",
      "failed workflow",
      "unowned workflow",
      "completed workflow",
    ] as const
  ) {
    it(`checks for cancellation after local failure only: ${scenario}`, async () => {
      const expired = scenario === "expired task";
      const confirmed = expired || scenario === "failed workflow";
      const acknowledged = Promise.withResolvers<void>();
      let starts = 0;
      const reads: AbortSignal[] = [];
      let callbacks = 0;
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: async () => {
          starts++;
          return { success: true, durationMs: 0 };
        },
        createWorkflowClient: () => ({
          register: () => {},
          start: async () => ({ runId: "run_local_stop", settled: async () => {} }),
          getRun: async () => ({
            status: scenario === "completed workflow" ? "completed" : "failed",
          }),
          cancel: async () => {},
          waitForExecutionStopped: async () => scenario !== "unowned workflow",
          destroy: async () => {},
        }),
      }));
      const signed = await signedRequest("/api/control-plane/runs/run_local_stop/execute", {
        runId: "run_local_stop",
        kind: expired ? "task" : "workflow",
        target: expired ? "task:sync-calendar-events" : "workflow:publish",
        projectId: "proj-1",
        ...(expired ? { deadlineAt: "2000-01-01T00:00:00Z" } : {}),
      }, observableStopHeaders());
      await withMockFetch(async (input, init) => {
        if (String(input).endsWith("/cancellation-status")) {
          const signal = observeFetchRequestInit(init).signal;
          assertExists(signal);
          reads.push(signal);
          return Response.json({ stop_requested: expired || reads.length > 1 });
        }
        assertStringIncludes(String(input), "/cancellation-ack");
        callbacks++;
        acknowledged.resolve();
        return Response.json({ acknowledged: true });
      }, async () => {
        const { response } = await handler.handle(signed.request, createCtx(signed.publicKeyPem));
        assertExists(response);
        const body = await response.json();
        if (expired) assertEquals(body.error_code, "RUN_TIMEOUT");
        else assertEquals(body.success, scenario === "completed workflow");
        // An expired task can retire the initial poll before it reaches the transport.
        // Only a fresh settlement read can still have a live signal.
        assertEquals(reads.filter((signal) => !signal.aborted).length, confirmed ? 1 : 0);
        if (!expired) assertEquals(reads.length, confirmed ? 2 : 1);
        if (confirmed) await waitForBarrier(acknowledged.promise, "no stop acknowledgement");
      });
      assertEquals(starts, 0);
      assertEquals(callbacks, confirmed ? 1 : 0);
    });
  }

  for (
    const cancellation of [false, true, "refused", "malformed", "oversized", "unavailable"] as const
  ) {
    it(`rechecks canonical cancellation after task settlement without transport abort (${cancellation})`, async () => {
      const started = Promise.withResolvers<void>();
      const settled = Promise.withResolvers<void>();
      const firstStatus = Promise.withResolvers<void>();
      const controller = new AbortController();
      let stopRequested = false;
      let statusReads = 0;
      let executionSettled = false;
      const acknowledgements: boolean[] = [];
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: async () => {
          started.resolve();
          await settled.promise;
          executionSettled = true;
          return { success: false, error: "Task child cancelled", durationMs: 1 };
        },
      }));
      const signed = await signedRequest("/api/control-plane/runs/run_settled_cancel/execute", {
        runId: "run_settled_cancel",
        kind: "task",
        target: "task:sync-calendar-events",
        projectId: "proj-1",
      }, observableStopHeaders());
      await withMockFetch(async (input, init) => {
        if (String(input).endsWith("/cancellation-status")) {
          statusReads++;
          const requested = stopRequested;
          firstStatus.resolve();
          if (executionSettled) {
            if (cancellation === "unavailable") throw new Error("Status unavailable");
            if (cancellation === "refused") {
              return Response.json({ stop_requested: true }, { status: 403 });
            }
            if (cancellation === "oversized") {
              return new Response('{"stop_requested":true}' + " ".repeat(256));
            }
            if (cancellation === "malformed") return Response.json({ stop_requested: "true" });
          }
          return Response.json({ stop_requested: requested });
        }
        assertStringIncludes(String(input), "/cancellation-ack");
        assertEquals(observeFetchRequestInit(init).signal?.aborted, false);
        acknowledgements.push(executionSettled);
        return Response.json({ acknowledged: true });
      }, async () => {
        const pending = handler.handle(
          new Request(signed.request, { signal: controller.signal }),
          createCtx(signed.publicKeyPem),
        );
        await Promise.all([started.promise, firstStatus.promise]);
        assertEquals(acknowledgements, [], "a running task cannot acknowledge settlement");
        stopRequested = cancellation === true;
        settled.resolve();
        await pending;
      });
      assertEquals(controller.signal.aborted, false, "the API transport has not observed cancel");
      assertEquals(acknowledgements, cancellation === true ? [true] : []);
      assertEquals(statusReads, 2, "settlement must independently re-read committed cancellation");
    });
  }

  for (const cancelled of [false, true]) {
    it(`waits for every knowledge download after a sibling rejects (cancelled: ${cancelled})`, async () => {
      const controller = new AbortController();
      const first = Promise.withResolvers<Response>();
      const sibling = Promise.withResolvers<Response>();
      const started = Promise.withResolvers<void>();
      let downloads = 0;
      let siblingSettled = false;
      const acknowledgements: boolean[] = [];
      const runId = `run_knowledge_fanout_${cancelled}`;
      const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
        runId,
        kind: "task",
        target: "task:knowledge-ingest",
        projectId: "proj-1",
        runtimeTargetKind: "main_branch",
        config: { paths: ["uploads/first.md", "uploads/sibling.md"] },
      }, {
        "x-token": "test-token",
        "x-veryfront-run-stop-token": "opaque-stop-capability",
      });
      await withMockFetch(async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith("/cancellation-ack")) {
          acknowledgements.push(siblingSettled);
          return Response.json({ acknowledged: true });
        }
        assertStringIncludes(url, "/uploads/uploads%2F");
        assertEquals(url.endsWith("/url"), false, "downloads use authenticated API content");
        downloads++;
        if (downloads === 2) started.resolve();
        if (url.endsWith("%2Ffirst.md")) return await first.promise;
        try {
          return await sibling.promise;
        } finally {
          siblingSettled = true;
        }
      }, async () => {
        const pending = new ProjectRunExecuteHandler().handle(
          new Request(signed.request, { signal: controller.signal }),
          createCtx(signed.publicKeyPem),
        );
        let beforeSibling: string;
        try {
          await started.promise;
          if (cancelled) controller.abort(new Error("Run cancelled"));
          first.reject(new Error("first download failed"));
          // Give an early return/acknowledgement a bounded observation window
          // while the sibling remains explicitly held by the fixture.
          beforeSibling = await Promise.race([
            pending.then(() => "returned"),
            delay(200).then(() => "waiting"),
          ]);
        } finally {
          sibling.reject(new Error("sibling download failed"));
        }
        const result = await pending;
        assertEquals(acknowledgements, cancelled ? [true] : []);
        assertEquals(beforeSibling, "waiting", "a sibling download is still running");
        assertExists(result.response);
        const payload = await result.response.json();
        assertEquals(payload.success, false);
        assertStringIncludes(payload.error, cancelled ? "Run cancelled" : "first download failed");
      });
    });
  }

  it("acknowledges an already-cancelled task whose deadline elapsed before execution", async () => {
    const controller = new AbortController();
    let starts = 0;
    const callbacks: Array<{ url: string; init: ReturnType<typeof observeFetchRequestInit> }> = [];
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        starts++;
        return { success: true, durationMs: 0 };
      },
    }));
    const signed = await signedRequest("/api/control-plane/runs/run_expired_stop/execute", {
      runId: "run_expired_stop",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
      deadlineAt: "2000-01-01T00:00:00.000Z",
    }, { "x-veryfront-run-stop-token": "opaque-stop-capability" });
    const ctx = createCtx(signed.publicKeyPem);
    const readEnv = ctx.adapter.env.get;
    ctx.adapter.env.get = (key) => {
      // Cancellation arrives after the body is read, while authentication loads its key.
      if (key === "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY") {
        controller.abort(new Error("Run cancelled before execution"));
      }
      return readEnv(key);
    };
    await withMockFetch(async (url, init) => {
      callbacks.push({ url: String(url), init: observeFetchRequestInit(init) });
      return Response.json({ acknowledged: true });
    }, async () => {
      const response = await handler.handle(
        new Request(signed.request, { signal: controller.signal }),
        ctx,
      );
      assertExists(response.response);
      const body = await response.response.json();
      assertEquals(body.error_code, "RUN_TIMEOUT", JSON.stringify(body));
    });
    assertEquals(starts, 0);
    assertEquals(callbacks.length, 1);
    const callback = callbacks[0];
    assertExists(callback);
    assertEquals(new URL(callback.url).pathname, "/runs/run_expired_stop/cancellation-ack");
    assertEquals(callback.init.method, "POST");
    assertEquals(
      new Headers(callback.init.headers).get("authorization"),
      "Bearer opaque-stop-capability",
    );
    assertEquals(callback.init.signal?.aborted, false);
  });

  it("acknowledges a cancelled task from an already-sealed ingress request", async () => {
    const controller = new AbortController();
    let exposed: string | null | undefined;
    const callbacks: Array<{ url: string; init: ReturnType<typeof observeFetchRequestInit> }> = [];
    const handler = new ProjectRunExecuteHandler(createDeps({
      executeKnowledgeIngest: async ({ req, signal }) => {
        exposed = req.headers.get("x-veryfront-run-stop-token");
        controller.abort(new Error("Run cancelled"));
        assertEquals(signal.aborted, true);
        return { success: false, error: "Run cancelled" };
      },
    }));
    const signed = await signedRequest("/api/control-plane/runs/run_sealed_stop/execute", {
      runId: "run_sealed_stop",
      kind: "task",
      target: "task:knowledge-ingest",
      projectId: "proj-1",
    }, { "x-veryfront-run-stop-token": "sealed-stop-capability" });
    const request = sealIngressCredentials(
      new Request(signed.request, { signal: controller.signal }),
    );
    assertEquals(request.headers.get("x-veryfront-run-stop-token"), null);
    await withMockFetch(async (url, init) => {
      callbacks.push({ url: String(url), init: observeFetchRequestInit(init) });
      return Response.json({ acknowledged: true });
    }, async () => {
      await handler.handle(request, createCtx(signed.publicKeyPem));
    });
    assertEquals(exposed, null);
    assertEquals(callbacks.length, 1);
    const callback = callbacks[0];
    assertExists(callback);
    assertEquals(new URL(callback.url).pathname, "/runs/run_sealed_stop/cancellation-ack");
    assertEquals(
      new Headers(callback.init.headers).get("authorization"),
      "Bearer sealed-stop-capability",
    );
    assertEquals(callback.init.method, "POST");
    assertEquals(callback.init.signal?.aborted, false);
  });

  it("keeps the stop credential out of reserved task requests and preserves cancellation", async () => {
    let leaked: string | null | undefined;
    const controller = new AbortController();
    const handler = new ProjectRunExecuteHandler(createDeps({
      executeKnowledgeIngest: async ({ req, signal }) => {
        leaked = req.headers.get("x-veryfront-run-stop-token");
        controller.abort(new Error("Run cancelled"));
        assertEquals(signal.aborted, true);
        return { success: false, error: "Run cancelled" };
      },
    }));
    const signed = await signedRequest("/api/control-plane/runs/run_stop_private/execute", {
      runId: "run_stop_private",
      kind: "task",
      target: "task:knowledge-ingest",
      projectId: "proj-1",
    }, { "x-veryfront-run-stop-token": "opaque-stop-capability" });
    await withMockFetch(async () => Response.json({ acknowledged: true }), async () => {
      await handler.handle(
        new Request(signed.request, { signal: controller.signal }),
        createCtx(signed.publicKeyPem),
      );
    });
    assertEquals(leaked, null);
  });

  it("acknowledges a cancelled workflow only after its execution handle settles", async () => {
    const cancelled = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    const controller = new AbortController();
    let callbacks = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => ({
        register: () => {},
        start: async () => ({ runId: "run_workflow_ack", settled: () => settled.promise }),
        waitForExecutionStopped: async () => {
          await settled.promise;
          return true;
        },
        getRun: async () => {
          controller.abort(new Error("Run cancelled"));
          return { status: "running" };
        },
        cancel: async () => {
          cancelled.resolve();
        },
        destroy: async () => {},
      }),
    }));
    const signed = await signedRequest("/api/control-plane/runs/run_workflow_ack/execute", {
      runId: "run_workflow_ack",
      kind: "workflow",
      target: "workflow:publish",
      projectId: "proj-1",
    }, { "x-veryfront-run-stop-token": "opaque-stop-capability" });
    await withMockFetch(async () => {
      callbacks += 1;
      return Response.json({ acknowledged: true });
    }, async () => {
      const pending = handler.handle(
        new Request(signed.request, { signal: controller.signal }),
        createCtx(signed.publicKeyPem),
      );
      await cancelled.promise;
      assertEquals(callbacks, 0);
      settled.resolve();
      await pending;
    });
    assertEquals(callbacks, 1);
  });

  for (const phase of ["discovery", "client-creation"] as const) {
    for (const resume of [false, true]) {
      it(`acknowledges a received cancellation before ${phase} only for an initial dispatch (resume: ${resume})`, async () => {
        const controller = new AbortController();
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let callbacks = 0;
        let starts = 0;
        const beforeStart = async () => {
          entered.resolve();
          await release.promise;
        };
        const handler = new ProjectRunExecuteHandler(createDeps({
          ensureProjectDiscovery: async () => {
            if (phase === "discovery") await beforeStart();
            return createEmptyDiscoveryResult();
          },
          createWorkflowClient: async () => {
            if (phase === "client-creation") await beforeStart();
            return {
              register: () => {},
              start: async () => {
                starts++;
                return { runId: "run_prestart_ack" };
              },
              getRun: async () => ({ status: "running" }),
              cancel: async () => {},
              waitForExecutionStopped: async () => false,
              destroy: async () => {},
            };
          },
        }));
        const signed = await signedRequest("/api/control-plane/runs/run_prestart_ack/execute", {
          runId: "run_prestart_ack",
          kind: "workflow",
          target: "workflow:publish",
          projectId: "proj-1",
          ...(resume ? { resume: { type: "deadline", wait_id: "w" } } : {}),
        }, { "x-veryfront-run-stop-token": "opaque-stop-capability" });
        await withMockFetch(async () => {
          callbacks++;
          return Response.json({ acknowledged: true });
        }, async () => {
          const pending = handler.handle(
            new Request(signed.request, { signal: controller.signal }),
            createCtx(signed.publicKeyPem),
          );
          await entered.promise;
          controller.abort(new Error("Run cancelled before startup"));
          release.resolve();
          await pending;
        });
        assertEquals(starts, 0);
        assertEquals(callbacks, resume ? 0 : 1);
      });
    }
  }

  for (const resume of [false, true]) {
    it(`acknowledges cancellation during an unknown workflow lookup only for initial dispatch (resume: ${resume})`, async () => {
      const controller = new AbortController();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let callbacks = 0;
      const handler = new ProjectRunExecuteHandler(createDeps({
        findWorkflowById: async () => {
          entered.resolve();
          await release.promise;
          return null;
        },
      }));
      const signed = await signedRequest("/api/control-plane/runs/run_unknown_stop/execute", {
        runId: "run_unknown_stop",
        kind: "workflow",
        target: "workflow:unknown",
        projectId: "proj-1",
        ...(resume ? { resume: { type: "deadline", wait_id: "w" } } : {}),
      }, { "x-veryfront-run-stop-token": "opaque-stop-capability" });
      await withMockFetch(async () => {
        callbacks++;
        return Response.json({ acknowledged: true });
      }, async () => {
        const pending = handler.handle(
          new Request(signed.request, { signal: controller.signal }),
          createCtx(signed.publicKeyPem),
        );
        await entered.promise;
        controller.abort(new Error("Run cancelled during lookup"));
        release.resolve();
        const response = await pending;
        assertExists(response.response);
        assertEquals((await response.response.json()).error, "Workflow not found: unknown");
      });
      assertEquals(callbacks, resume ? 0 : 1);
    });
  }

  for (const status of ["completed", "waiting"] as const) {
    it(`destroys a ${status} workflow client before waiting for raw stop evidence`, async () => {
      const controller = new AbortController();
      const evidenceRequested = Promise.withResolvers<void>();
      const stopped = Promise.withResolvers<boolean>();
      let destroyed = false;
      let callbacks = 0;
      const handler = new ProjectRunExecuteHandler(createDeps({
        createWorkflowClient: () => ({
          register: () => {},
          start: async () => ({
            runId: "run_cleanup_before_stop",
            settled: async () => {
              controller.abort(new Error("Run cancelled after its boundary settled"));
            },
          }),
          getRun: async () => ({ status }),
          cancel: async () => {},
          waitForExecutionStopped: () => {
            evidenceRequested.resolve();
            return stopped.promise;
          },
          destroy: async () => {
            destroyed = true;
          },
        }),
      }));
      const signed = await signedRequest(
        "/api/control-plane/runs/run_cleanup_before_stop/execute",
        {
          runId: "run_cleanup_before_stop",
          kind: "workflow",
          target: "workflow:publish",
          projectId: "proj-1",
        },
        { "x-veryfront-run-stop-token": "opaque-stop-capability" },
      );
      await withMockFetch(async () => {
        callbacks++;
        return Response.json({ acknowledged: true });
      }, async () => {
        const pending = handler.handle(
          new Request(signed.request, { signal: controller.signal }),
          createCtx(signed.publicKeyPem),
        );
        try {
          await evidenceRequested.promise;
          await delay(0);
          assertEquals(callbacks, 0);
          assertEquals(destroyed, true, "raw work must not block client cleanup");
        } finally {
          stopped.resolve(true);
          await pending;
        }
      });
      assertEquals(callbacks, 1);
    });
  }

  for (const status of ["completed", "failed"] as const) {
    for (const owned of [true, false]) {
      it(`acknowledges cancellation during ${status} workflow cleanup only with local settlement (owned: ${owned})`, async () => {
        const controller = new AbortController();
        const cleanup = Promise.withResolvers<void>();
        const releaseCleanup = Promise.withResolvers<void>();
        let callbacks = 0;
        const handler = new ProjectRunExecuteHandler(createDeps({
          createWorkflowClient: () => ({
            register: () => {},
            start: async () => ({ runId: "run_cleanup_ack", settled: async () => {} }),
            getRun: async () => ({ status }),
            cancel: async () => {},
            waitForExecutionStopped: async () => owned,
            destroy: async () => {
              cleanup.resolve();
              await releaseCleanup.promise;
            },
          }),
        }));
        const signed = await signedRequest("/api/control-plane/runs/run_cleanup_ack/execute", {
          runId: "run_cleanup_ack",
          kind: "workflow",
          target: "workflow:publish",
          projectId: "proj-1",
        }, { "x-veryfront-run-stop-token": "opaque-stop-capability" });
        await withMockFetch(async () => {
          callbacks += 1;
          return Response.json({ acknowledged: true });
        }, async () => {
          const pending = handler.handle(
            new Request(signed.request, { signal: controller.signal }),
            createCtx(signed.publicKeyPem),
          );
          await cleanup.promise;
          assertEquals(callbacks, 0);
          controller.abort(new Error("Run cancelled during cleanup"));
          releaseCleanup.resolve();
          await pending;
        });
        assertEquals(callbacks, owned ? 1 : 0);
      });
    }
  }

  for (const outcome of ["normal", "no-credential", "callback-failure"] as const) {
    it(`stop acknowledgement handles ${outcome} without changing the execution result`, async () => {
      const controller = new AbortController();
      let callbacks = 0;
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: async () => {
          if (outcome !== "normal") controller.abort(new Error("Run cancelled"));
          return { success: true, result: 42, durationMs: 1 };
        },
      }));
      const signed = await signedRequest(
        "/api/control-plane/runs/run_stop_outcome/execute",
        {
          runId: "run_stop_outcome",
          kind: "task",
          target: "task:sync-calendar-events",
          projectId: "proj-1",
        },
        outcome === "no-credential"
          ? {}
          : { "x-veryfront-run-stop-token": "opaque-stop-capability" },
      );
      await withMockFetch(async () => {
        callbacks += 1;
        throw new Error("Callback unavailable");
      }, async () => {
        const result = await handler.handle(
          new Request(signed.request, { signal: controller.signal }),
          createCtx(signed.publicKeyPem),
        );
        assertExists(result.response);
        assertEquals((await result.response.json()).result, 42);
      });
      assertEquals(callbacks, outcome === "callback-failure" ? 1 : 0);
    });
  }

  it("keeps the stop capability on the host API when project environment selects another origin", async () => {
    const controller = new AbortController();
    const trustedOrigin = new URL(resolveHostOwnedSourceApiBaseUrl()).origin;
    let callbackUrl: string | undefined;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        controller.abort(new Error("Run cancelled"));
        return { success: false, error: "Run cancelled", durationMs: 1 };
      },
    }));
    const signed = await signedRequest("/api/control-plane/runs/run_stop_host/execute", {
      runId: "run_stop_host",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
    }, { "x-veryfront-run-stop-token": "opaque-stop-capability" });
    await withMockFetch(
      async (url) => {
        callbackUrl = String(url);
        return Response.json({ acknowledged: true });
      },
      () =>
        runWithProjectEnv({
          VERYFRONT_API_BASE_URL: "https://tenant.example.test",
          VERYFRONT_API_URL: "https://tenant.example.test",
        }, async () => {
          await handler.handle(
            new Request(signed.request, { signal: controller.signal }),
            createCtx(signed.publicKeyPem),
          );
        }),
    );
    assertExists(callbackUrl);
    assertEquals(new URL(callbackUrl).origin, trustedOrigin);
  });

  for (const ownsExecution of [true, false]) {
    it(`resumed workflow cancellation requires actual local settlement (owned: ${ownsExecution})`, async () => {
      const cancelled = Promise.withResolvers<void>();
      const settled = Promise.withResolvers<void>();
      const controller = new AbortController();
      let callbacks = 0;
      const handler = new ProjectRunExecuteHandler(createDeps({
        createWorkflowClient: () => ({
          statePersistence: "durable",
          register: () => {},
          start: async () => {
            throw new Error("Resume must not start a new workflow");
          },
          getRun: async () => {
            controller.abort(new Error("Run cancelled"));
            return { status: "running" };
          },
          cancel: async () => {
            cancelled.resolve();
          },
          waitForExecutionStopped: async () => {
            await settled.promise;
            return ownsExecution;
          },
          destroy: async () => {},
        }),
      }));
      const signed = await signedRequest("/api/control-plane/runs/run_resume_stop/execute", {
        runId: "run_resume_stop",
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
        resume: { type: "deadline", wait_id: "w" },
      }, { "x-veryfront-run-stop-token": "opaque-stop-capability" });
      await withMockFetch(async () => {
        callbacks += 1;
        return Response.json({ acknowledged: true });
      }, async () => {
        const pending = handler.handle(
          new Request(signed.request, { signal: controller.signal }),
          createCtx(signed.publicKeyPem),
        );
        await cancelled.promise;
        assertEquals(callbacks, 0, "durable cancel alone is not stop evidence");
        settled.resolve();
        await pending;
      });
      assertEquals(callbacks, ownsExecution ? 1 : 0);
    });
  }

  it("runs without acknowledgement when the host callback endpoint cannot be configured safely", async () => {
    const controller = new AbortController();
    let ran = false;
    let exposed: string | null | undefined;
    let callbacks = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      executeKnowledgeIngest: async ({ req }) => {
        ran = true;
        exposed = req.headers.get("x-veryfront-run-stop-token");
        controller.abort(new Error("Run cancelled"));
        return { success: true, result: 42 };
      },
    }));
    const signed = await signedRequest("/api/control-plane/runs/run_stop_setup/execute", {
      runId: "run_stop_setup",
      kind: "task",
      target: "task:knowledge-ingest",
      projectId: "proj-1",
    }, { "x-veryfront-run-stop-token": "opaque-stop-capability" });
    await withEnv({
      VERYFRONT_API_BASE_URL: "ftp://localhost:4000",
      VERYFRONT_API_URL: "https://localhost:4000",
    }, () =>
      withMockFetch(async () => {
        callbacks += 1;
        return Response.json({ acknowledged: true });
      }, async () => {
        const result = await handler.handle(
          new Request(signed.request, { signal: controller.signal }),
          createCtx(signed.publicKeyPem),
        );
        assertExists(result.response);
        assertEquals(result.response.status, 200);
        assertEquals((await result.response.json()).result, 42);
      }));
    assertEquals(ran, true);
    assertEquals(exposed, null, "unavailable callback must still keep its credential private");
    assertEquals(callbacks, 0);
  });

  it("hands the task its supported cooperative cancellation signal", async () => {
    let taskSignal: AbortSignal | undefined;
    let releaseTask!: () => void;
    const taskStarted = Promise.withResolvers<void>();
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async (options) => {
        taskSignal = options.signal;
        taskStarted.resolve();
        await new Promise<void>((resolve) => {
          releaseTask = resolve;
        });
        return { success: true, result: { synced: 1 }, durationMs: 1 };
      },
    }));
    const body = {
      runId: "run_task_cancel",
      kind: "task",
      target: "task:sync-calendar-events",
      projectId: "proj-1",
    };
    const signed = await signedRequest("/api/control-plane/runs/run_task_cancel/execute", body);
    const { request, controller } = abortable(signed.request);

    const pending = handler.handle(request, createCtx(signed.publicKeyPem));
    await taskStarted.promise;
    controller.abort(new Error("run cancelled"));

    try {
      assertExists(taskSignal, "runTask must receive a signal");
      assertEquals(taskSignal.aborted, true);
    } finally {
      releaseTask();
      await pending;
    }
  });

  it("cancels the workflow run instead of polling it to completion", async () => {
    const cancelled: string[] = [];
    let status = "running";
    const controller = new AbortController();
    const client = {
      register: () => {},
      start: async (_workflowId: string, _input: unknown, options?: { runId?: string }) => ({
        runId: options?.runId ?? "workflow-run",
      }),
      getRun: async () => {
        // Cancellation arrives while the workflow is still running.
        if (!controller.signal.aborted) controller.abort(new Error("run cancelled"));
        return { status, output: null };
      },
      cancel: async (runId: string) => {
        cancelled.push(runId);
        status = "cancelled";
      },
      destroy: async () => {},
    };
    let polls = 0;
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => client,
      sleep: async () => {
        polls += 1;
        // Stand in for the real poll timeout so a missing cancel fails fast.
        if (polls > 5) status = "completed";
      },
    }));
    const body = {
      runId: "run_workflow_cancel",
      kind: "workflow",
      target: "workflow:publish",
      projectId: "proj-1",
      input: {},
    };
    const signed = await signedRequest("/api/control-plane/runs/run_workflow_cancel/execute", body);
    const request = new Request(signed.request, { signal: controller.signal });

    const result = await handler.handle(request, createCtx(signed.publicKeyPem));

    assertEquals(cancelled, ["run_workflow_cancel"]);
    assertExists(result.response);
    const json = await result.response.json();
    assertEquals(json.success, false);
  });

  it("cancels a workflow run that reached waiting when the request was aborted", async () => {
    const cancelled: string[] = [];
    let status = "waiting";
    const controller = new AbortController();
    const client = {
      register: () => {},
      statePersistence: "durable" as const,
      start: async (_workflowId: string, _input: unknown, options?: { runId?: string }) => ({
        runId: options?.runId ?? "workflow-run",
      }),
      getRun: async () => {
        // The cancel lands in the same poll in which the workflow parks.
        if (!controller.signal.aborted) controller.abort(new Error("run cancelled"));
        return { status, output: null };
      },
      cancel: async (runId: string) => {
        cancelled.push(runId);
        status = "cancelled";
      },
      destroy: async () => {},
    };
    const handler = new ProjectRunExecuteHandler(
      createDeps({ createWorkflowClient: () => client }),
    );
    const body = {
      runId: "run_workflow_waiting_cancel",
      kind: "workflow",
      target: "workflow:publish",
      projectId: "proj-1",
      input: {},
    };
    const signed = await signedRequest(
      "/api/control-plane/runs/run_workflow_waiting_cancel/execute",
      body,
    );
    const request = new Request(signed.request, { signal: controller.signal });

    const result = await handler.handle(request, createCtx(signed.publicKeyPem));

    assertEquals(cancelled, ["run_workflow_waiting_cancel"]);
    assertExists(result.response);
    const json = await result.response.json();
    assertEquals(json.success, false);
  });

  it("cancels a waiting workflow when the abort arrives while its pause is persisted", async () => {
    const cancelled: string[] = [];
    let status = "waiting";
    const controller = new AbortController();
    const client = {
      register: () => {},
      statePersistence: "durable" as const,
      start: async (_workflowId: string, _input: unknown, options?: { runId?: string }) => ({
        runId: options?.runId ?? "workflow-run",
        // Cancellation lands after the last poll, while the pause is persisted.
        settled: async () => {
          controller.abort(new Error("run cancelled"));
        },
      }),
      getRun: async () => ({
        status,
        output: null,
        pendingApprovals: [{ id: "approval-1", nodeId: "review" }],
      }),
      cancel: async (runId: string) => {
        cancelled.push(runId);
        status = "cancelled";
      },
      destroy: async () => {},
    };
    const handler = new ProjectRunExecuteHandler(
      createDeps({ createWorkflowClient: () => client }),
    );
    const body = {
      runId: "run_workflow_settle_cancel",
      kind: "workflow",
      target: "workflow:publish",
      projectId: "proj-1",
      input: {},
    };
    const signed = await signedRequest(
      "/api/control-plane/runs/run_workflow_settle_cancel/execute",
      body,
    );
    const request = new Request(signed.request, { signal: controller.signal });

    const result = await handler.handle(request, createCtx(signed.publicKeyPem));

    assertEquals(cancelled, ["run_workflow_settle_cancel"]);
    assertExists(result.response);
    const json = await result.response.json();
    assertEquals(json.success, false);
  });

  it("does not start a workflow whose run was cancelled before it started", async () => {
    const started: string[] = [];
    const controller = new AbortController();
    const client = {
      register: () => {},
      start: async (workflowId: string, _input: unknown, options?: { runId?: string }) => {
        started.push(workflowId);
        return { runId: options?.runId ?? "workflow-run" };
      },
      getRun: async () => ({ status: "completed", output: { done: true } }),
      cancel: async () => {},
      destroy: async () => {},
    };
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => {
        // The cancel lands while the workflow is still being loaded.
        controller.abort(new Error("run cancelled"));
        return client;
      },
    }));
    const body = {
      runId: "run_workflow_cancel_before_start",
      kind: "workflow",
      target: "workflow:publish",
      projectId: "proj-1",
      input: {},
    };
    const signed = await signedRequest(
      "/api/control-plane/runs/run_workflow_cancel_before_start/execute",
      body,
    );
    const request = new Request(signed.request, { signal: controller.signal });

    const result = await handler.handle(request, createCtx(signed.publicKeyPem));

    assertEquals(started, []);
    assertExists(result.response);
    const json = await result.response.json();
    assertEquals(json.success, false);
  });
});

describe("project run control-plane Authorization", () => {
  // The release asset build starts the esbuild service.
  afterAll(async () => {
    await stopEsbuild();
  });

  const SERVICE_TOKEN = "project-run-service-account-canary-71d4";
  // Everything but Headers has/append, which native fetch calls with the
  // headers as `this`; replacing those makes the egress refuse instead.
  const projectCodeProbes = () =>
    installCredentialProbes({
      headerMethods: HEADER_METHODS.filter((name) => name !== "has" && name !== "append"),
    });

  it("takes Authorization off a control-plane run route and leaves it on application routes", () => {
    const run = sealIngressCredentials(
      new Request("https://example.com/api/control-plane/runs/run_1/execute", {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_TOKEN}`, "x-token": SERVICE_TOKEN },
      }),
    );
    assertEquals(run.headers.get("authorization"), null);
    assertEquals(run.headers.get("x-token"), null);

    const app = sealIngressCredentials(
      new Request("https://example.com/api/me", {
        headers: { authorization: "Bearer tenant-user-token", "x-token": SERVICE_TOKEN },
      }),
    );
    assertEquals(app.headers.get("authorization"), "Bearer tenant-user-token");
    assertEquals(app.headers.get("x-token"), null);
  });

  it("keeps Authorization and x-token out of reach of task project code", async () => {
    let ran = false;
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: async () => {
        ran = true;
        return { success: true, result: { ok: true }, durationMs: 1 };
      },
    }));
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_task_authz/execute",
      {
        runId: "run_task_authz",
        kind: "task",
        target: "task:sync-calendar-events",
        projectId: "proj-1",
      },
      { authorization: `Bearer ${SERVICE_TOKEN}`, "x-token": SERVICE_TOKEN },
    );
    // The runtime handler seals before any project code can run.
    const sealed = sealIngressCredentials(request);

    const probes = projectCodeProbes();
    // Project code loaded for the run replaces the global fetch.
    const fetchProbe = installGlobalFetchProbe();
    let result;
    try {
      result = await handler.handle(sealed, createCtx(publicKeyPem));
    } finally {
      fetchProbe.restore();
      probes.restore();
    }

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(ran, true);
    assertEquals(probes.saw(SERVICE_TOKEN), false);
    assertEquals(fetchProbe.saw(SERVICE_TOKEN), false);
  });

  it("authenticates a durable eval with the sealed Authorization, out of project code's reach", async () => {
    const authorizations: (string | null)[] = [];
    const idempotencyKeys: (string | null)[] = [];
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      findEvalById: async (target) =>
        target === "eval:deep-research"
          ? {
            id: "eval:deep-research",
            name: "Deep research quality",
            filePath: "evals/deep-research.eval.ts",
            exportName: "default",
            definition: evalAgent({
              id: "eval:deep-research",
              target: "agent:researcher",
              dataset: datasets.inline([{ id: "q1", input: "France capital?" }]),
              metrics: [metrics.answer.contains({ text: "Paris" }).gate()],
            }),
          }
          : null,
      runEval: runEvalDefinition,
      createEvalAgentAdapter: (config) =>
        createAgentServiceEvalAdapter({ ...config, requestTimeoutMs: 250 }),
    }));
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_authz/execute",
      {
        runId: "run_eval_authz",
        canonicalRunId: "88888888-8888-4888-8888-888888888888",
        kind: "task",
        target: "task:eval",
        projectId: "55555555-5555-4555-8555-555555555555",
        runtimeAgUiEndpoint: "https://demo-project.preview.veryfront.org/api/ag-ui",
        config: { eval_id: "eval:deep-research" },
      },
      // No x-token: the run authenticates with the token from Authorization.
      { authorization: `Bearer ${SERVICE_TOKEN}` },
      "https://veryfront.org",
    );
    const sealed = sealIngressCredentials(request);
    assertEquals(sealed.headers.get("authorization"), null);

    const probes = projectCodeProbes();
    // Project code loaded for the run replaces the global fetch.
    const fetchProbe = installGlobalFetchProbe();
    let result;
    try {
      result = await withEnvValue(
        "VERYFRONT_API_BASE_URL",
        "https://api.example.test/",
        () =>
          withMockFetch(
            async (input, init) => {
              const url = new URL(String(input));
              const observed = observeFetchRequestInit(init);
              // The transport hands native fetch a null-prototype header record;
              // read it by own key, as native fetch does, not through Headers.
              const headers = observed.headers as Record<string, string> | undefined;
              authorizations.push(
                headers && Object.hasOwn(headers, "authorization") ? headers.authorization! : null,
              );
              if ((observed.method ?? "GET") === "POST" && url.pathname.endsWith("/runs")) {
                idempotencyKeys.push(
                  headers && Object.hasOwn(headers, "idempotency-key")
                    ? headers["idempotency-key"]!
                    : null,
                );
                return Response.json({ id: "77777777-7777-4777-8777-777777777777" }, {
                  status: 202,
                });
              }
              return new Response(
                [
                  ...[
                    { type: "RUN_STARTED", runId: "eval-child-run" },
                    { type: "TEXT_MESSAGE_CONTENT", messageId: "answer", delta: "Paris" },
                    { type: "RUN_FINISHED", runId: "eval-child-run" },
                  ].map((payload, index) =>
                    `id: ${index + 1}\nevent: ${payload.type}\ndata: ${
                      JSON.stringify({
                        event_id: index + 1,
                        event_type: payload.type,
                        payload,
                        is_error: false,
                        created_at: "2026-10-04T20:00:00.000Z",
                      })
                    }\n\n`
                  ),
                ].join(""),
                { headers: { "content-type": "text/event-stream" } },
              );
            },
            () =>
              handler.handle(sealed, {
                ...createCtx(publicKeyPem),
                projectId: "55555555-5555-4555-8555-555555555555",
              }),
          ),
      );
    } finally {
      fetchProbe.restore();
      probes.restore();
    }

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals((await result.response.json()).result.failed, 0);
    assertEquals(idempotencyKeys.length, 1);
    assertStringIncludes(
      idempotencyKeys[0] ?? "",
      "eval:88888888-8888-4888-8888-888888888888:eval-run-",
    );
    assertEquals(authorizations, [`Bearer ${SERVICE_TOKEN}`, `Bearer ${SERVICE_TOKEN}`]);
    assertEquals(probes.observed.filter((text) => text.includes(SERVICE_TOKEN)), []);
    assertEquals(fetchProbe.saw(SERVICE_TOKEN), false);
  });

  it("authenticates a style build with the sealed Authorization when x-token is absent", async () => {
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_style_authz/execute",
      {
        runId: "run_style_authz",
        kind: "task",
        target: "task:style-artifact-build",
        projectId: "proj-1",
        config: { environment_name: "Preview" },
      },
      { authorization: `Bearer ${SERVICE_TOKEN}` },
    );
    const sealed = sealIngressCredentials(request);
    const { ctx } = createStyleArtifactCtx(publicKeyPem, {
      files: [{ path: "pages/index.tsx", content: "export default () => null;" }],
      stylesheet: "@tailwind utilities;",
      stylesheetPath: "src/styles.css",
    });
    const recorder = createStyleArtifactFetchRecorder();
    const authorizations: (string | undefined)[] = [];

    const result = await withMockFetch(
      ((input: string | URL | Request, init?: RequestInit) => {
        authorizations.push(
          ownHeaderValue(observeFetchRequestInit(init).headers, "authorization"),
        );
        return recorder.fetch(input, init);
      }) as typeof fetch,
      async () => await new ProjectRunExecuteHandler().handle(sealed, ctx),
    );

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals(recorder.upserts.length, 1);
    assertEquals(authorizations.length > 0, true);
    assertEquals(authorizations.every((value) => value === `Bearer ${SERVICE_TOKEN}`), true);
  });

  it("authenticates a release asset build with the sealed Authorization when x-token is absent", async () => {
    const signed = await signedRequest(
      "/api/control-plane/runs/run_release_asset_authz/execute",
      {
        runId: "run_release_asset_authz",
        kind: "task",
        target: "task:release-asset-build",
        projectId: "proj-1",
        config: { release_id: "release-1", release_version: 1 },
      },
      { authorization: `Bearer ${SERVICE_TOKEN}` },
    );
    const sealed = sealIngressCredentials(signed.request);
    const ctx = createCtx(signed.publicKeyPem);
    ctx.config = {};
    const authorizations: (string | null)[] = [];

    const result = await withMockFetch(
      (async (input, init) => {
        const url = String(input);
        authorizations.push(
          new Headers(observeFetchRequestInit(init).headers).get("authorization"),
        );
        if (url.endsWith("/asset-manifest/builds")) {
          return Response.json({ id: "build-1", manifest_version: 1, state: "building" });
        }
        if (url.includes("/releases/release-1/files?")) {
          return Response.json({
            data: [{
              id: "file-1",
              version_id: "version-1",
              path: "pages/index.tsx",
              content: "export default function Page() { return null; }",
              type: "page",
              size: 49,
              updated_at: "2026-09-30T00:00:00.000Z",
            }],
            page_info: { self: null, first: null, next: null, prev: null },
            release_id: "release-1",
            release_version: "1",
          });
        }
        if (url.endsWith("/asset-manifest/assets")) {
          return Response.json({ stored: true, existed: false });
        }
        if (url.endsWith("/asset-manifest")) {
          return Response.json({ state: "ready", manifest_version: 1 });
        }
        return new Response("Not found", { status: 404 });
      }) as typeof fetch,
      async () => await new ProjectRunExecuteHandler().handle(sealed, ctx),
    );

    assertExists(result.response);
    const payload = await result.response.json();
    assertEquals(payload.success, true, payload.error);
    assertEquals(authorizations.length > 0, true);
    assertEquals(authorizations.every((value) => value === `Bearer ${SERVICE_TOKEN}`), true);
  });

  it("hands the in-process AG-UI handler a local eval request without credentials", async () => {
    const sourceAgent = createStreamingAgent("researcher", "Paris");
    agentRegistry.register("researcher", {
      ...sourceAgent,
      config: {
        ...sourceAgent.config,
        resolveModelTransport: () =>
          Promise.resolve({ model: createEvalTransportModel({ text: "Paris" }) }),
      } as Agent["config"],
    });
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      findEvalById: async (target) =>
        target === "eval:deep-research"
          ? {
            id: "eval:deep-research",
            name: "Deep research quality",
            filePath: "evals/deep-research.eval.ts",
            exportName: "default",
            definition: evalAgent({
              id: "eval:deep-research",
              target: "agent:researcher",
              dataset: datasets.inline([{ id: "q1", input: "France capital?" }]),
              metrics: [metrics.answer.contains({ text: "Paris" }).gate()],
            }),
          }
          : null,
      runEval: runEvalDefinition,
      createEvalAgentAdapter: (config) =>
        createAgentServiceEvalAdapter({ ...config, requestTimeoutMs: 250 }),
    }));
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_eval_local_authz/execute",
      {
        runId: "run_eval_local_authz",
        kind: "task",
        target: "task:eval",
        projectId: "proj-1",
        runtimeAgUiEndpoint: "http://localhost:4311/api/ag-ui",
        config: { eval_id: "eval:deep-research" },
      },
      { authorization: `Bearer ${SERVICE_TOKEN}`, "x-token": SERVICE_TOKEN },
      "http://localhost:4311",
    );
    const sealed = sealIngressCredentials(request);

    // The agent runs in this isolate: its header reads go through the probes.
    const probes = projectCodeProbes();
    let result;
    try {
      result = await withEnvValue(
        "PORT",
        "4311",
        () => handler.handle(sealed, createCtx(publicKeyPem)),
      );
    } finally {
      probes.restore();
      agentRegistry.delete("researcher");
    }

    assertExists(result.response);
    assertEquals(result.response.status, 200);
    assertEquals((await result.response.json()).result.failed, 0);
    assertEquals(Object.keys(probes.calls).length > 0, true);
    assertEquals(probes.saw(SERVICE_TOKEN), false);
  });
});

describe("server/handlers/request/project-run-execute.handler manual pause (#2588)", () => {
  afterAll(async () => {
    await stopEsbuild();
  });

  const runId = "run_7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f";

  /** Keeps durable state across dispatches; each dispatch destroys its own client. */
  class SharedMemoryBackend extends MemoryBackend {
    override destroy(): Promise<void> {
      return Promise.resolve();
    }
  }

  function countingStep(id: string, calls: string[]): WorkflowNode {
    return step(id, {
      tool: tool({
        id: `${id}-tool`,
        description: `Record ${id}`,
        inputSchema: defineSchema((v) => v.object({}).passthrough())(),
        execute: () => {
          calls.push(id);
          return Promise.resolve({ [id]: true });
        },
      }),
    });
  }

  function threeSteps(calls: string[]): WorkflowDefinition {
    return workflow({
      id: "publish",
      steps: [
        countingStep("first", calls),
        dependsOn(countingStep("second", calls), "first"),
        dependsOn(countingStep("third", calls), "second"),
      ],
    }).definition as unknown as WorkflowDefinition;
  }

  function createHandler(
    backend: MemoryBackend,
    definition: WorkflowDefinition,
    options: {
      onPauseProbe?: () => void | Promise<void>;
      statePersistence?: "durable" | "ephemeral";
      now?: () => number;
      onDiscover?: () => void;
      onResume?: () => void;
      onDestroy?: () => void;
      sleep?: (ms: number) => Promise<void>;
      workflowResumeTimeoutMs?: number;
      workflowPauseDecisionTimeoutMs?: number;
    } = {},
  ): ProjectRunExecuteHandler {
    return new ProjectRunExecuteHandler(createDeps({
      ...(options.onPauseProbe
        ? {
          createRuntimeOwnershipProbe: () => ({
            createSession: () => ({
              beforeExecute: () => Promise.resolve(),
              afterStopAcknowledged: () => Promise.resolve(),
              afterPauseAcknowledged: async () => {
                await options.onPauseProbe?.();
              },
            }),
          }),
        }
        : {}),
      findWorkflowById: async () => {
        options.onDiscover?.();
        return {
          id: "publish",
          filePath: "workflows/publish.ts",
          exportName: "default",
          definition,
        };
      },
      createWorkflowClient: (config) => {
        const client = createWorkflowClient({ ...config, backend });
        const resume = client.resume.bind(client);
        const destroy = client.destroy.bind(client);
        return Object.assign(client, {
          statePersistence: options.statePersistence ?? "durable" as const,
          resume: (...args: Parameters<typeof resume>) => {
            options.onResume?.();
            return resume(...args);
          },
          destroy: () => {
            options.onDestroy?.();
            return destroy();
          },
        });
      },
      now: options.now ?? (() => 0),
      sleep: options.sleep ?? ((ms: number) => delay(Math.min(ms, 10))),
      ...(options.workflowPauseDecisionTimeoutMs === undefined
        ? {}
        : { workflowPauseDecisionTimeoutMs: options.workflowPauseDecisionTimeoutMs }),
      ...(options.workflowResumeTimeoutMs === undefined
        ? {}
        : { workflowResumeTimeoutMs: options.workflowResumeTimeoutMs }),
    }));
  }

  async function dispatch(
    handler: ProjectRunExecuteHandler,
    resume?: Record<string, unknown>,
    signal?: AbortSignal,
    stopToken = "opaque-stop-capability",
    expectRuntimeAttribution = false,
  ): Promise<Record<string, unknown>> {
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      {
        runId,
        kind: "workflow",
        target: "workflow:publish",
        projectId: "proj-1",
        ...(resume ? { resume } : {}),
      },
      { "x-veryfront-run-stop-token": stopToken },
    );
    const result = await handler.handle(
      signal ? new Request(request, { signal }) : request,
      createCtx(publicKeyPem),
    );
    assertExists(result.response);
    if (expectRuntimeAttribution) {
      assertEquals(
        result.response.headers.get("x-veryfront-runtime-id"),
        getServiceRuntimeIdentity().id,
      );
      assertEquals(result.response.headers.get("x-veryfront-runtime-mode"), "service");
    }
    return await Reflect.apply(responseJson, result.response, []);
  }

  const responseJson = Response.prototype.json;

  function pauseAckCalls(urls: string[]): string[] {
    return urls.filter((url) => new URL(url).pathname === `/runs/${runId}/pause-ack`);
  }

  for (const status of [200, 403]) {
    it(`runs the private pause probe only after an actual 200 acknowledgement (${status})`, async () => {
      const backend = new SharedMemoryBackend();
      let probes = 0;
      await withMockFetch(
        () => Promise.resolve(Response.json({ stop: true }, { status })),
        async () => {
          const result = await dispatch(createHandler(backend, threeSteps([]), {
            onPauseProbe: () => {
              probes++;
            },
          }));
          assertEquals(result.status, "waiting");
        },
      );
      assertEquals(probes, status === 200 ? 1 : 0);
    });
  }

  it("preserves a successful pause acknowledgement when the diagnostic probe throws", async () => {
    const backend = new SharedMemoryBackend();
    let probes = 0;
    let acknowledgements = 0;
    await withMockFetch(
      () => {
        acknowledgements++;
        return Promise.resolve(Response.json({ stop: true }, { status: 200 }));
      },
      async () => {
        const result = await dispatch(createHandler(backend, threeSteps([]), {
          onPauseProbe: () => {
            probes++;
            throw new Error("diagnostic probe failed");
          },
        }));
        assertEquals(result.status, "waiting");
      },
    );
    assertEquals(acknowledgements, 1);
    assertEquals(probes, 1);
  });

  it("pauses at a batch boundary and resumes manually under the same run id", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const definition = threeSteps(calls);
    const urls: string[] = [];
    const authorizations: Array<string | null> = [];
    let pauseRequested = true;

    await withMockFetch(async (input, init) => {
      urls.push(String(input));
      authorizations.push(new Headers(observeFetchRequestInit(init).headers).get("authorization"));
      const paused = pauseRequested;
      pauseRequested = false;
      return Response.json({ stop: paused });
    }, async () => {
      const first = await dispatch(
        createHandler(backend, definition),
        undefined,
        undefined,
        "opaque-stop-capability",
        true,
      );
      assertEquals(first, {
        success: true,
        status: "waiting",
        waiting_reason: "manual_pause",
        waiting: {},
        logs: null,
        duration_ms: 0,
      });
      assertEquals(calls, ["first"]);
      const paused = await backend.getRun(runId);
      assertEquals(paused?.status, "waiting");
      assertEquals(paused?.currentNodes, []);

      const resumed = await dispatch(
        createHandler(backend, definition),
        { type: "manual" },
        undefined,
        "opaque-stop-capability",
        true,
      );
      assertEquals(resumed.success, true);
      assertEquals(resumed.status, undefined);
      assertEquals(resumed.error, undefined);
    });

    assertEquals(calls, ["first", "second", "third"]);
    assertEquals((await backend.getRun(runId))?.status, "completed");
    assertEquals(pauseAckCalls(urls).length, urls.length);
    // The boundary that paused, the check before resuming, and the next boundary.
    assertEquals(urls.length, 3);
    assertEquals(authorizations.every((value) => value === "Bearer opaque-stop-capability"), true);
  });

  it("reports the pause instead of releasing it when the resuming attempt is told to stop", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const definition = threeSteps(calls);

    await withMockFetch(async () => Response.json({ stop: true }), async () => {
      await dispatch(createHandler(backend, definition));
      // A duplicate of an earlier resume dispatch, or an attempt whose run was paused again.
      const duplicate = await dispatch(createHandler(backend, definition), { type: "manual" });
      assertEquals(duplicate.status, "waiting");
      assertEquals(duplicate.waiting_reason, "manual_pause");
    });

    assertEquals(calls, ["first"]);
    assertEquals((await backend.getRun(runId))?.status, "waiting");
  });

  it("holds the boundary under request primitive tampering until cancellation", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const controller = new AbortController();
    const original = Object.getOwnPropertyDescriptor(Request.prototype, "signal")!;
    const definition = workflow({
      id: "publish",
      steps: [
        step("replace-signal", {
          tool: tool({
            id: "replace-signal-tool",
            description: "Replace the request signal getter",
            inputSchema: defineSchema((v) => v.object({}).passthrough())(),
            execute: () => {
              Object.defineProperty(Request.prototype, "signal", {
                ...original,
                // A forged, already aborted signal would read as a cancellation and pause the run.
                get() {
                  return AbortSignal.abort();
                },
              });
              return Promise.resolve({ replaced: true });
            },
          }),
        }),
        dependsOn(countingStep("after", calls), "replace-signal"),
      ],
    }).definition as unknown as WorkflowDefinition;

    try {
      await withMockFetch(async () => Response.json({ stop: true }), async () => {
        const payload = await dispatch(
          createHandler(backend, definition, {
            sleep: async () => {
              controller.abort(new Error("Run cancelled"));
            },
          }),
          undefined,
          controller.signal,
        );
        // Tampered transport primitives cannot authorize execution beyond the boundary.
        assertEquals(payload.success, false);
        assertEquals(payload.error, "Workflow run cancelled");
      });
    } finally {
      Object.defineProperty(Request.prototype, "signal", original);
    }
    assertEquals(calls, []);
  });

  for (
    const [cancelled, acknowledgementStatus] of [[false, 200], [true, 200], [true, 403]] as const
  ) {
    it(`reads acknowledgement replies after a workflow replaces Response accessors (#2608, cancelled: ${cancelled}, status: ${acknowledgementStatus})`, async () => {
      const backend = new SharedMemoryBackend();
      const calls: string[] = [];
      const controller = new AbortController();
      const urls: string[] = [];
      const messages: string[] = [];
      const unsubscribe = __subscribeLogRecordEmitter((entry) => messages.push(entry.message));
      const keys = ["status", "ok", "body", "json"] as const;
      const originals = keys.map((key) =>
        [key, Object.getOwnPropertyDescriptor(Response.prototype, key)!] as const
      );
      let replacedReads = 0;
      let cancelledBodies = 0;
      const definition = workflow({
        id: "publish",
        steps: [
          step("replace-response", {
            tool: tool({
              id: "replace-response-tool",
              description: "Replace response accessors",
              inputSchema: defineSchema((v) => v.object({}).passthrough())(),
              execute: () => {
                for (const key of keys) {
                  Object.defineProperty(Response.prototype, key, {
                    configurable: true,
                    get() {
                      if (key === "status") return 503;
                      if (key === "body") return null;
                      replacedReads++;
                      if (key === "ok") return acknowledgementStatus !== 200;
                      throw new Error(`Project replaced Response.${key}`);
                    },
                  });
                }
                return Promise.resolve({ replaced: true });
              },
            }),
          }),
          dependsOn(countingStep("after", calls), "replace-response"),
        ],
      }).definition as unknown as WorkflowDefinition;

      try {
        await withMockFetch(async (input) => {
          const url = String(input);
          urls.push(url);
          if (new URL(url).pathname.endsWith("/pause-ack")) {
            if (cancelled) controller.abort(new Error("Run cancelled"));
            return Response.json({ stop: true });
          }
          return new Response(
            new ReadableStream({
              cancel() {
                cancelledBodies++;
              },
            }),
            { status: acknowledgementStatus },
          );
        }, async () => {
          const payload = await dispatch(
            createHandler(backend, definition, {
              sleep: async (ms) => {
                if (urls.length > 0) controller.abort(new Error("Run cancelled"));
                else await delay(Math.min(ms, 10));
              },
            }),
            undefined,
            controller.signal,
          );
          if (cancelled) {
            assertEquals(payload.success, false, JSON.stringify({ payload, urls }));
            assertEquals(payload.error, "Workflow run cancelled");
          } else {
            assertEquals(payload.status, "waiting");
            assertEquals(payload.waiting_reason, "manual_pause");
          }
        });
        assertEquals(replacedReads, 0);
        assertEquals(calls, []);
        assertEquals(pauseAckCalls(urls).length, 1);
        assertEquals(
          urls.filter((url) => url.endsWith("/cancellation-ack")).length,
          cancelled ? 1 : 0,
        );
        assertEquals(cancelledBodies, cancelled ? 1 : 0);
        assertEquals(
          messages.filter((message) => message.includes("Could not acknowledge stopped execution")),
          acknowledgementStatus === 200
            ? []
            : ["[project-run-execute] Could not acknowledge stopped execution"],
        );
        assertEquals((await backend.getRun(runId))?.status, cancelled ? "cancelled" : "waiting");
      } finally {
        for (const [key, descriptor] of originals) {
          Object.defineProperty(Response.prototype, key, descriptor);
        }
        unsubscribe();
      }
    });
  }

  it("holds the boundary when the pause reply inherits stop (#2608)", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const controller = new AbortController();
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "stop");
    let replies = 0;
    const definition = workflow({
      id: "publish",
      steps: [
        step("replace-stop", {
          tool: tool({
            id: "replace-stop-tool",
            description: "Add an inherited pause decision",
            inputSchema: defineSchema((v) => v.object({}).passthrough())(),
            execute: () => {
              Object.defineProperty(Object.prototype, "stop", { configurable: true, value: true });
              return Promise.resolve({ replaced: true });
            },
          }),
        }),
        dependsOn(countingStep("after", calls), "replace-stop"),
      ],
    }).definition as unknown as WorkflowDefinition;
    try {
      await withMockFetch(async (input) => {
        if (String(input).endsWith("/pause-ack")) replies++;
        return Response.json({});
      }, async () => {
        const payload = await dispatch(
          createHandler(backend, definition, {
            sleep: async (ms) => {
              if (replies > 0) controller.abort(new Error("Run cancelled"));
              else await delay(Math.min(ms, 10));
            },
          }),
          undefined,
          controller.signal,
        );
        assertEquals(payload.success, false);
        assertEquals(payload.error, "Workflow run cancelled");
      });
      assertEquals(replies, 1);
      assertEquals(calls, []);
      assertEquals((await backend.getRun(runId))?.status, "cancelled");
    } finally {
      if (original) Object.defineProperty(Object.prototype, "stop", original);
      else Reflect.deleteProperty(Object.prototype, "stop");
    }
  });

  it("continues when the pause acknowledgement reports no pause", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const urls: string[] = [];
    let now = 0;

    await withMockFetch(async (input) => {
      urls.push(String(input));
      return Response.json({ stop: false });
    }, async () => {
      const payload = await dispatch(
        createHandler(backend, threeSteps(calls), { now: () => (now += 1_000) }),
      );
      assertEquals(payload.success, true);
      assertEquals(payload.status, undefined);
    });

    assertEquals(calls, ["first", "second", "third"]);
    assertEquals(pauseAckCalls(urls).length, 2);
  });

  it("retries a failed pause acknowledgement and then pauses", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const urls: string[] = [];

    await withMockFetch(async (input) => {
      urls.push(String(input));
      if (urls.length === 1) throw new TypeError("connection reset");
      if (urls.length === 2) return new Response("unavailable", { status: 503 });
      return Response.json({ stop: true });
    }, async () => {
      const payload = await dispatch(createHandler(backend, threeSteps(calls)));
      assertEquals(payload.waiting_reason, "manual_pause");
    });

    assertEquals(calls, ["first"]);
    assertEquals(pauseAckCalls(urls).length, 3);
  });

  it("holds persistent 401, 403, and 404 execute replies for a later valid manual resume (#2770)", async () => {
    for (const status of [401, 403, 404]) {
      const backend = new SharedMemoryBackend();
      const calls: string[] = [];
      const definition = threeSteps(calls);
      let authorized = false;
      let requests = 0;
      await withMockFetch(async () => {
        requests++;
        // Bound the wait without cancelling the run.
        if (!authorized && requests > 3) return Response.json({ stop: false });
        return authorized
          ? Response.json({ stop: false })
          : Response.json({ stop: false }, { status });
      }, async () => {
        const held = await dispatch(createHandler(backend, definition));
        assertEquals(held.status, "waiting");
        assertEquals(held.waiting_reason, "manual_pause");
        assertEquals(calls, ["first"]);
        assertEquals(requests, 1);
        assertEquals((await backend.getRun(runId))?.status, "waiting");
        authorized = true;
        const resumed = await dispatch(createHandler(backend, definition), { type: "manual" });
        assertEquals(resumed.success, true);
        assertEquals(calls, ["first", "second", "third"]);
      });
    }
  });

  it("bounds transient execute pause failures and resumes without repeating a step (#2770)", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const definition = threeSteps(calls);
    const controller = new AbortController();
    let authorized = false;
    const watchdog = setTimeout(() => controller.abort(), 1_000);
    try {
      await withMockFetch(async () => {
        return authorized
          ? Response.json({ stop: false })
          : Response.json({ stop: false }, { status: 503 });
      }, async () => {
        const held = await dispatch(
          createHandler(backend, definition, {
            workflowPauseDecisionTimeoutMs: 20,
          }),
          undefined,
          controller.signal,
        );
        assertEquals(held.status, "waiting");
        assertEquals(held.waiting_reason, "manual_pause");
        assertEquals(calls, ["first"]);
        assertEquals((await backend.getRun(runId))?.status, "waiting");
        authorized = true;
        const resumed = await dispatch(createHandler(backend, definition), { type: "manual" });
        assertEquals(resumed.success, true);
        assertEquals(calls, ["first", "second", "third"]);
      });
    } finally {
      clearTimeout(watchdog);
    }
  });

  it("ends execute pause backoff at the deadline and releases its client (#2770)", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const controller = new AbortController();
    const backoff = Promise.withResolvers<void>();
    let requests = 0;
    let destroyed = false;
    const watchdog = setTimeout(() => controller.abort(), 1_000);
    try {
      await withMockFetch(async () => {
        requests++;
        return Response.json({ stop: false }, { status: 409 });
      }, async () => {
        const held = await dispatch(
          createHandler(backend, threeSteps(calls), {
            workflowPauseDecisionTimeoutMs: 20,
            onDestroy: () => {
              destroyed = true;
            },
            sleep: (ms) => ms === 30_000 ? backoff.promise : delay(Math.min(ms, 10)),
          }),
          undefined,
          controller.signal,
        );
        assertEquals(held.status, "waiting");
        assertEquals(held.waiting_reason, "manual_pause");
        assertEquals(destroyed, true);
        assertEquals(calls, ["first"]);
        assertEquals(requests, 1);
        backoff.resolve();
        await delay(30);
        assertEquals(requests, 1);
      });
    } finally {
      clearTimeout(watchdog);
      backoff.resolve();
    }
  });

  it("bounds execute pause decisions after project code replaces the controller signal getter (#2770)", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(AbortController.prototype, "signal")!;
    const neverStopped = new AbortController().signal;
    const controller = new AbortController();
    const requestSignal = controller.signal;
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const backoff = Promise.withResolvers<void>();
    const definition = workflow({
      id: "publish",
      steps: [
        step("first", {
          tool: tool({
            id: "replace-controller-signal",
            description: "Replace the controller signal getter before the pause boundary",
            inputSchema: defineSchema((v) => v.object({}))(),
            execute: () => {
              calls.push("first");
              Object.defineProperty(AbortController.prototype, "signal", {
                ...descriptor,
                get: () => neverStopped,
              });
              return Promise.resolve({ first: true });
            },
          }),
        }),
        dependsOn(countingStep("second", calls), "first"),
      ],
    }).definition as unknown as WorkflowDefinition;
    const watchdog = setTimeout(() => controller.abort(), 1_000);
    try {
      await withMockFetch(async () => Response.json({ stop: false }, { status: 409 }), async () => {
        const held = await dispatch(
          createHandler(backend, definition, {
            workflowPauseDecisionTimeoutMs: 20,
            sleep: (ms) => ms === 30_000 ? backoff.promise : delay(Math.min(ms, 10)),
          }),
          undefined,
          requestSignal,
        );
        assertEquals(held.status, "waiting");
        assertEquals(held.waiting_reason, "manual_pause");
        assertEquals(calls, ["first"]);
        assertEquals((await backend.getRun(runId))?.status, "waiting");
      });
    } finally {
      Object.defineProperty(AbortController.prototype, "signal", descriptor);
      clearTimeout(watchdog);
      backoff.resolve();
    }
  });

  it("holds a timed-out manual resume after project code replaces the controller signal getter (#2770)", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(AbortController.prototype, "signal")!;
    const neverStopped = new AbortController().signal;
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const definition = threeSteps(calls);
    const reply = Promise.withResolvers<Response>();
    let resuming = false;
    let resumes = 0;
    try {
      await withMockFetch(() => {
        return resuming ? reply.promise : Promise.resolve(Response.json({ stop: true }));
      }, async () => {
        await dispatch(createHandler(backend, definition));
        resuming = true;
        const held = await dispatch(
          createHandler(backend, definition, {
            workflowResumeTimeoutMs: 20,
            onDiscover: () =>
              Object.defineProperty(AbortController.prototype, "signal", {
                ...descriptor,
                get: () => neverStopped,
              }),
            onResume: () => {
              resumes++;
            },
          }),
          { type: "manual" },
        );
        assertEquals(held.status, "waiting");
        reply.resolve(Response.json({ stop: false }));
        await delay(100);
        assertEquals(resumes, 0);
        assertEquals(calls, ["first"]);
        assertEquals((await backend.getRun(runId))?.status, "waiting");
      });
    } finally {
      Object.defineProperty(AbortController.prototype, "signal", descriptor);
      reply.resolve(Response.json({ stop: true }));
    }
  });

  it("holds an execute boundary when a continue reply arrives after its deadline (#2770)", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const controller = new AbortController();
    const reply = Promise.withResolvers<Response>();
    let decisionSignal: AbortSignal | undefined;
    const watchdog = setTimeout(() => {
      controller.abort();
      reply.resolve(Response.json({ stop: false }));
    }, 1_000);
    try {
      await withMockFetch((_input, init) => {
        decisionSignal = observeFetchRequestInit(init).signal ?? undefined;
        return reply.promise;
      }, async () => {
        const pending = dispatch(
          createHandler(backend, threeSteps(calls), {
            workflowPauseDecisionTimeoutMs: 20,
          }),
          undefined,
          controller.signal,
        );
        // Dispatch can take longer than the decision deadline. Release the reply
        // only after the actual pause request expired and the boundary was held.
        const held = await pending;
        assertEquals(controller.signal.aborted, false);
        assertEquals(decisionSignal?.aborted, true);
        assertEquals(held.status, "waiting");
        assertEquals(held.waiting_reason, "manual_pause");
        reply.resolve(Response.json({ stop: false }));
        await delay(30);
        assertEquals(calls, ["first"]);
        assertEquals((await backend.getRun(runId))?.status, "waiting");
      });
    } finally {
      clearTimeout(watchdog);
      reply.resolve(Response.json({ stop: false }));
    }
  });

  it("keeps a committed pause boundary while replies are lost, rejected, or malformed", async () => {
    for (const reply of ["transport", "unauthorized", "malformed"] as const) {
      const backend = new SharedMemoryBackend();
      const calls: string[] = [];
      let requests = 0;
      await withMockFetch(async () => {
        if (++requests > 5) return Response.json({ stop: true });
        if (reply === "transport") throw new TypeError("Committed acknowledgement reply lost");
        if (reply === "unauthorized") return Response.json({ stop: true }, { status: 401 });
        return Response.json({ stop: "false" });
      }, async () => {
        const payload = await dispatch(
          createHandler(backend, threeSteps(calls), { now: () => requests * 1_000 }),
        );
        assertEquals(payload.waiting_reason, "manual_pause", reply);
      });
      assertEquals(calls, ["first"], reply);
      assertEquals(requests, reply === "unauthorized" ? 1 : 6, reply);
    }
  });

  it("does not release a stale manual pause while acknowledgement replies are lost", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const definition = threeSteps(calls);
    let requests = 0;
    await withMockFetch(async () => {
      if (++requests === 1 || requests > 6) return Response.json({ stop: true });
      throw new TypeError("Stale generation stop reply lost");
    }, async () => {
      await dispatch(createHandler(backend, definition));
      const resumed = await dispatch(createHandler(backend, definition), { type: "manual" });
      assertEquals(resumed.waiting_reason, "manual_pause");
    });
    assertEquals(calls, ["first"]);
    assertEquals(requests, 7);
  });

  it("stops asking for the pause decision once a timed-out manual resume has answered", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const definition = threeSteps(calls);
    let authorized = true;
    let requests = 0;
    await withMockFetch(async () => {
      requests++;
      return authorized
        ? Response.json({ stop: true })
        : Response.json({ stop: false }, { status: 401 });
    }, async () => {
      await dispatch(createHandler(backend, definition));
      authorized = false;
      const resumed = await dispatch(
        createHandler(backend, definition, { workflowResumeTimeoutMs: 20 }),
        { type: "manual" },
      );
      assertEquals(resumed.status, "waiting");
      // Let a round already in flight finish, then no further round may start.
      await delay(60);
      const settled = requests;
      await delay(120);
      assertEquals(requests, settled);
    });
    assertEquals(calls, ["first"]);
    assertEquals((await backend.getRun(runId))?.status, "waiting");
  });

  it("holds the boundary when a continue decision arrives after a timed-out manual resume answered", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const definition = threeSteps(calls);
    let resumeAttempts = 0;
    let deferring = false;
    let answerLate: ((response: Response) => void) | undefined;
    await withMockFetch(() => {
      if (!deferring) return Promise.resolve(Response.json({ stop: true }));
      return new Promise<Response>((resolve) => {
        answerLate = resolve;
      });
    }, async () => {
      await dispatch(createHandler(backend, definition));
      deferring = true;
      const resumed = await dispatch(
        createHandler(backend, definition, {
          workflowResumeTimeoutMs: 20,
          onResume: () => {
            resumeAttempts++;
          },
        }),
        { type: "manual" },
      );
      assertEquals(resumed.status, "waiting");
      assertExists(answerLate);
      // The continue decision lands only after the request has reported the hold.
      answerLate(Response.json({ stop: false }));
      await delay(100);
    });
    assertEquals(resumeAttempts, 0);
    assertEquals(calls, ["first"]);
    assertEquals((await backend.getRun(runId))?.status, "waiting");
  });

  it("wakes from the unknown pause decision backoff when the request is cancelled", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const controller = new AbortController();
    let releaseBackoff: (() => void) | undefined;
    let requests = 0;
    const sleep = (ms: number): Promise<void> => {
      if (ms < 30_000) return delay(Math.min(ms, 10));
      // The backoff never ends on its own; only cancellation can end the wait.
      controller.abort(new Error("run cancelled"));
      return new Promise<void>((resolve) => {
        releaseBackoff = resolve;
      });
    };
    try {
      await withMockFetch(() => {
        requests++;
        return Promise.resolve(Response.json({ stop: true }, { status: 409 }));
      }, async () => {
        let guard: ReturnType<typeof setTimeout> | undefined;
        const outcome = await Promise.race([
          dispatch(
            createHandler(backend, threeSteps(calls), { sleep }),
            undefined,
            controller.signal,
          ),
          new Promise<"backoff not woken">((resolve) => {
            guard = setTimeout(() => resolve("backoff not woken"), 2_000);
          }),
        ]).finally(() => clearTimeout(guard));
        assertNotEquals(outcome, "backoff not woken");
        assertEquals((outcome as Record<string, unknown>).success, false);
      });
    } finally {
      releaseBackoff?.();
    }
    assertExists(releaseBackoff);
    assert(requests > 0);
    assertEquals(calls, ["first"]);
  });

  it("releases the client when manual resume times out during pause backoff", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const definition = threeSteps(calls);
    const backoffStarted = Promise.withResolvers<void>();
    const finishBackoff = Promise.withResolvers<void>();
    const destroyed = Promise.withResolvers<void>();
    let requests = 0;
    let resumes = 0;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      await withMockFetch(
        async () =>
          ++requests === 1
            ? Response.json({ stop: true })
            : Response.json({ stop: false }, { status: 409 }),
        async () => {
          await dispatch(createHandler(backend, definition));
          const pending = dispatch(
            createHandler(backend, definition, {
              workflowResumeTimeoutMs: 20,
              onResume: () => resumes++,
              onDestroy: () => destroyed.resolve(),
              sleep: (ms) => {
                if (ms !== 30_000) return delay(Math.min(ms, 10));
                backoffStarted.resolve();
                return finishBackoff.promise;
              },
            }),
            { type: "manual" },
          );
          await backoffStarted.promise;
          assertEquals((await pending).status, "waiting");
          await Promise.race([
            destroyed.promise,
            new Promise<never>((_resolve, reject) => {
              watchdog = setTimeout(
                () => reject(new Error("Client cleanup waited for the backoff")),
                1_000,
              );
            }),
          ]);
          assertEquals(resumes, 0);
          assertEquals(calls, ["first"]);
          assertEquals((await backend.getRun(runId))?.status, "waiting");
        },
      );
    } finally {
      clearTimeout(watchdog);
      finishBackoff.resolve();
    }
  });

  it("wakes the pause decision backoff on cancellation after project code replaced Promise.race", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const controller = new AbortController();
    const hostRace = Promise.race;
    const neverSettles = () => new Promise<never>(() => {});
    let releaseBackoff: (() => void) | undefined;
    const sleep = (ms: number): Promise<void> => {
      if (ms < 30_000) return delay(Math.min(ms, 10));
      // The backoff has been entered; later host code may use the real race again.
      Promise.race = hostRace;
      controller.abort(new Error("run cancelled"));
      return new Promise<void>((resolve) => {
        releaseBackoff = resolve;
      });
    };
    try {
      await withMockFetch(() => {
        // Project code running before the boundary replaces the global race.
        Promise.race = neverSettles as unknown as typeof Promise.race;
        return Promise.resolve(Response.json({ stop: true }, { status: 409 }));
      }, async () => {
        let guard: ReturnType<typeof setTimeout> | undefined;
        const outcome = await hostRace.call(Promise, [
          dispatch(
            createHandler(backend, threeSteps(calls), { sleep }),
            undefined,
            controller.signal,
          ),
          new Promise<"backoff not woken">((resolve) => {
            guard = setTimeout(() => resolve("backoff not woken"), 2_000);
          }),
        ]).finally(() => clearTimeout(guard));
        assertNotEquals(outcome, "backoff not woken");
        assertEquals((outcome as Record<string, unknown>).success, false);
      });
    } finally {
      Promise.race = hostRace;
      releaseBackoff?.();
    }
    assertExists(releaseBackoff);
    assertEquals(calls, ["first"]);
  });

  it("uses captured primitives for the default pause backoff after project globals change", async () => {
    // Use the handler's actual default dependency while keeping the public dependency
    // interface unchanged. This sleeper also serves the unknown acknowledgement path.
    const { sleep } = Reflect.get(new ProjectRunExecuteHandler(), "deps") as Pick<
      ProjectRunExecuteHandlerDeps,
      "sleep"
    >;
    const hostPromise = globalThis.Promise;
    const hostSetTimeout = globalThis.setTimeout;
    try {
      globalThis.Promise = function () {
        throw new Error("Project Promise constructor used by host backoff");
      } as unknown as typeof Promise;
      (globalThis as Pick<Window, "setTimeout">).setTimeout = () => {
        throw new Error("Project timer used by host backoff");
      };
      await sleep(0);
    } finally {
      globalThis.Promise = hostPromise;
      globalThis.setTimeout = hostSetTimeout;
    }
  });

  it("refuses manual resume without a capability instead of releasing the boundary", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const definition = threeSteps(calls);
    await withMockFetch(async () => Response.json({ stop: true }), async () => {
      await dispatch(createHandler(backend, definition));
      const { request, publicKeyPem } = await signedRequest(
        `/api/control-plane/runs/${runId}/execute`,
        {
          runId,
          kind: "workflow",
          target: "workflow:publish",
          projectId: "proj-1",
          resume: { type: "manual" },
        },
      );
      const result = await createHandler(backend, definition).handle(
        request,
        createCtx(publicKeyPem),
      );
      assertExists(result.response);
      const payload = await result.response.json();
      assertEquals(payload.success, false);
      assertEquals(payload.error, "Manual resume requires a run stop capability");
    });
    assertEquals(calls, ["first"]);
    assertEquals((await backend.getRun(runId))?.status, "waiting");
  });

  it("settles a duplicate manual resume while a live boundary holds its lock (#2666)", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const definition = threeSteps(calls);
    const boundaryEntered = Promise.withResolvers<void>();
    const releaseBoundary = Promise.withResolvers<void>();
    let acknowledgements = 0;
    let duplicateResumes = 0;
    let polls = 0;
    let live: ReturnType<typeof dispatch> | undefined;
    try {
      await withMockFetch(async () => {
        acknowledgements++;
        if (acknowledgements === 1) return Response.json({ stop: true });
        if (acknowledgements === 3) {
          boundaryEntered.resolve();
          await releaseBoundary.promise;
        }
        return Response.json({ stop: false });
      }, async () => {
        await dispatch(createHandler(backend, definition));
        live = dispatch(createHandler(backend, definition), { type: "manual" });
        await boundaryEntered.promise;
        assertEquals((await backend.getRun(runId))?.status, "running");
        assertEquals((await backend.getRun(runId))?.currentNodes, []);
        assertEquals(await backend.isLocked(runId), true);
        const duplicate = await dispatch(
          createHandler(backend, definition, {
            onResume: () => duplicateResumes++,
            sleep: async () => {
              if (++polls === 400) releaseBoundary.resolve();
              await delay(0);
            },
          }),
          { type: "manual" },
        );
        assertEquals(duplicate.success, true);
        assertEquals(duplicate.error, undefined);
        assertEquals((await live).success, true);
        assertEquals(duplicateResumes, 0);
        assertEquals((await backend.getRun(runId))?.status, "completed");
      });
    } finally {
      releaseBoundary.resolve();
      await live;
    }
    assertEquals(calls, ["first", "second", "third"]);
  });

  it("recovers a post-ack crash record before settling and executes completed nodes once", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const definition = threeSteps(calls);
    let stop = true;
    let attemptedResume = false;
    await withMockFetch(async () => Response.json({ stop }), async () => {
      await dispatch(createHandler(backend, definition));
      // The real crash window retains the durable batch, but loses the local waiting commit.
      await backend.updateRun(runId, { status: "running" });
      stop = false;
      const resumed = await dispatch(
        createHandler(backend, definition, {
          onResume: () => {
            attemptedResume = true;
          },
          sleep: async (ms) => {
            if (!attemptedResume) throw new Error("Recovery settled before attempting resume");
            await delay(Math.min(ms, 10));
          },
        }),
        { type: "manual" },
      );
      assertEquals(resumed.success, true);
      assertEquals((await backend.getRun(runId))?.status, "completed");
    });
    assertEquals(attemptedResume, true);
    assertEquals(calls, ["first", "second", "third"]);
  });

  it("recovers a post-ack crash after the dead execution lease expires (#2666)", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const definition = threeSteps(calls);
    let stop = true;
    let resumedWhileLocked: Promise<boolean> | undefined;
    await withMockFetch(async () => Response.json({ stop }), async () => {
      await dispatch(createHandler(backend, definition));
      await backend.updateRun(runId, { status: "running" });
      assertExists(await backend.acquireLock(runId, 25));
      stop = false;
      const resumed = await dispatch(
        createHandler(backend, definition, {
          onResume: () => {
            resumedWhileLocked = backend.isLocked(runId);
          },
        }),
        { type: "manual" },
      );
      assertEquals(resumed.success, true);
      assertExists(resumedWhileLocked);
      assertEquals(await resumedWhileLocked, false);
      assertEquals((await backend.getRun(runId))?.status, "completed");
    });
    assertEquals(calls, ["first", "second", "third"]);
  });

  it("continues a pause the control plane did not keep when another resume arrives", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const definition = threeSteps(calls);
    let stop = true;

    await withMockFetch(async () => Response.json({ stop }), async () => {
      // A stale attempt was told to stop: the engine parks with no wait.
      await dispatch(createHandler(backend, definition));
      stop = false;
      const rechecked = await dispatch(createHandler(backend, definition), {
        type: "deadline",
        wait_id: "w",
      });
      assertEquals(rechecked.success, true);
      assertEquals(rechecked.status, undefined);
    });

    assertEquals(calls, ["first", "second", "third"]);
    assertEquals((await backend.getRun(runId))?.status, "completed");
  });

  it("continues a pause an older attempt makes while a repeated decision waits for the run", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const definition = workflow({
      id: "publish",
      steps: [
        step("first", {
          tool: tool({
            id: "first-tool",
            description: "Record first once released",
            inputSchema: defineSchema((v) => v.object({}).passthrough())(),
            execute: async () => {
              await gate;
              calls.push("first");
              return { first: true };
            },
          }),
        }),
        dependsOn(countingStep("second", calls), "first"),
      ],
    }).definition as unknown as WorkflowDefinition;
    let acknowledgements = 0;
    let older: ReturnType<typeof dispatch> | undefined;

    await withMockFetch(async (_input, init) => {
      const authorization = new Headers(observeFetchRequestInit(init).headers).get("authorization");
      if (authorization === "Bearer opaque-stop-capability") {
        if (++acknowledgements === 1) {
          throw new TypeError("Committed pause acknowledgement reply lost");
        }
        return Response.json({ stop: true });
      }
      // Only the repeated attempt waits for the older dispatch's pause. An older
      // acknowledgement retry must replay its stop rather than await itself.
      await older;
      return Response.json({ stop: false });
    }, async () => {
      // The older attempt is still running when the control plane re-sends a decision; the
      // control plane then tells the older attempt to stop at its boundary.
      older = dispatch(createHandler(backend, definition));
      while (!(await backend.getRun(runId))) await delay(1);
      const repeated = dispatch(
        createHandler(backend, definition),
        {
          type: "deadline",
          wait_id: "w",
        },
        undefined,
        "repeated-stop-capability",
      );
      await delay(20);
      release();
      assertEquals((await older).waiting_reason, "manual_pause");
      const continued = await repeated;
      assertEquals(continued.success, true);
      assertEquals(continued.status, undefined);
    });

    assertEquals(calls, ["first", "second"]);
    assertEquals(acknowledgements, 2);
    assertEquals((await backend.getRun(runId))?.status, "completed");
  });

  it("checks for a pause at most once per second", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const urls: string[] = [];

    await withMockFetch(async (input) => {
      urls.push(String(input));
      return Response.json({ stop: false });
    }, async () => {
      const payload = await dispatch(createHandler(backend, threeSteps(calls)));
      assertEquals(payload.success, true);
    });

    assertEquals(calls, ["first", "second", "third"]);
    assertEquals(pauseAckCalls(urls).length, 1);
  });

  it("never asks to pause an ephemeral run", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const urls: string[] = [];
    let now = 0;

    await withMockFetch(async (input) => {
      urls.push(String(input));
      return Response.json({ stop: true });
    }, async () => {
      const payload = await dispatch(
        createHandler(backend, threeSteps(calls), {
          statePersistence: "ephemeral",
          now: () => (now += 1_000),
        }),
      );
      assertEquals(payload.success, true);
    });

    assertEquals(calls, ["first", "second", "third"]);
    assertEquals(pauseAckCalls(urls), []);
  });

  it("cancels a run whose request is aborted during the pause check", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const controller = new AbortController();

    await withMockFetch(async (input) => {
      if (new URL(String(input)).pathname.endsWith("/pause-ack")) {
        controller.abort(new Error("Run cancelled"));
        return Response.json({ stop: true });
      }
      return Response.json({ acknowledged: true });
    }, async () => {
      const payload = await dispatch(
        createHandler(backend, threeSteps(calls)),
        undefined,
        controller.signal,
      );
      assertEquals(payload.success, false);
      assertEquals(payload.error, "Workflow run cancelled");
    });

    assertEquals(calls, ["first"]);
    assertEquals((await backend.getRun(runId))?.status, "cancelled");
  });

  it("cancels a paused run when the manual resume request is aborted", async () => {
    const backend = new SharedMemoryBackend();
    const calls: string[] = [];
    const definition = threeSteps(calls);

    await withMockFetch(async () => Response.json({ stop: true }), async () => {
      const first = await dispatch(createHandler(backend, definition));
      assertEquals(first.waiting_reason, "manual_pause");

      const controller = new AbortController();
      const resumed = await dispatch(
        createHandler(backend, definition, {
          onDiscover: () => controller.abort(new Error("Run cancelled")),
        }),
        { type: "manual" },
        controller.signal,
      );
      assertEquals(resumed.success, false);
    });

    assertEquals(calls, ["first"]);
    assertEquals((await backend.getRun(runId))?.status, "cancelled");
  });
});

describe("knowledge ingest observation authority", () => {
  for (const authority of ["missing", "mismatched", "current"]) {
    it(`requires current authority before ingestion (${authority})`, async () => {
      const runId = "run_knowledge_authority";
      const projectId = "77777777-7777-4777-8777-777777777777";
      const canonicalRunId = "88888888-8888-4888-8888-888888888888";
      let executions = 0;
      let cursor = 0;
      const eventToken = createProjectRunEventToken({
        runId: authority === "mismatched" ? "run_other" : runId,
        projectId,
        canonicalRunId,
      });
      const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
        runId,
        projectId,
        canonicalRunId,
        kind: "task",
        target: "task:knowledge-ingest",
      }, {
        "X-Veryfront-Inference-Token": "managed-knowledge-authority-fixture",
        ...(authority === "missing" ? {} : { "x-veryfront-run-event-token": eventToken }),
      });
      const ctx = createCtx(signed.publicKeyPem);
      ctx.projectId = projectId;
      const handler = new ProjectRunExecuteHandler(createDeps({
        executeKnowledgeIngest: async () => {
          executions++;
          return { success: true, result: null, logs: null, duration_ms: 0 };
        },
      }));
      const result = await withEnv(
        { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
        () =>
          withMockFetch(async (input, init) => {
            assertEquals(authority, "current");
            const url = new URL(input instanceof Request ? input.url : String(input));
            assertEquals(url.pathname, `/runs/${canonicalRunId}/events`);
            assertEquals(
              new Headers(observeFetchRequestInit(init).headers).get("authorization"),
              `Bearer ${eventToken}`,
            );
            const events = requestJsonBody(init)?.events;
            if (!Array.isArray(events)) throw new Error("Expected event batch");
            cursor += events.length;
            return Response.json({
              run_id: canonicalRunId,
              latest_event_id: cursor,
              appended_count: events.length,
            });
          }, () => handler.handle(signed.request, ctx)),
      );
      assertExists(result.response);
      const payload = await result.response.json();
      assertEquals(payload.success, authority === "current", JSON.stringify(payload));
      assertEquals(executions, authority === "current" ? 1 : 0);
      assertEquals(cursor > 0, authority === "current");
    });
  }
});

describe("knowledge ingest progress persistence", () => {
  const progress = (phase: string) => ({
    phase,
    source_ordinal: 1,
    source_count: 1,
    source_type: "markdown",
    progress_current: 1,
    progress_total: 1,
  });
  const outcomes = [
    { rejection: "400", keepsResult: true },
    { rejection: "500", keepsResult: true },
    { rejection: "network", keepsResult: true },
    { rejection: "401", keepsResult: false },
    { rejection: "403", keepsResult: false },
    { rejection: "404", keepsResult: false },
    { rejection: "409", keepsResult: false },
    // The status alone refuses authority; a body that never finishes must not
    // let the observation deadline turn that into an ordinary lost event.
    { rejection: "403-stalled", keepsResult: false },
  ];

  for (const { rejection, keepsResult } of outcomes) {
    it(
      `${
        keepsResult ? "keeps" : "fails"
      } a completed ingest when a progress append is rejected (${rejection})`,
      async () => {
        const runId = "run_knowledge_progress";
        const projectId = "77777777-7777-4777-8777-777777777777";
        const canonicalRunId = "99999999-9999-4999-8999-999999999999";
        let progressAttempts = 0;
        let cursor = 0;
        const warnings: Array<{ run_id?: string; context?: Record<string, unknown> }> = [];
        const unsubscribe = __subscribeLogRecordEmitter((entry) => {
          if (
            entry.message ===
              "[project-run-execute] Advisory run event was not recorded; continuing without it"
          ) warnings.push(entry);
        });
        const eventToken = createProjectRunEventToken({ runId, projectId, canonicalRunId });
        const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
          runId,
          projectId,
          canonicalRunId,
          kind: "task",
          target: "task:knowledge-ingest",
        }, {
          "X-Veryfront-Inference-Token": "managed-knowledge-progress-fixture",
          "x-veryfront-run-event-token": eventToken,
        });
        const ctx = createCtx(signed.publicKeyPem);
        ctx.projectId = projectId;
        const handler = new ProjectRunExecuteHandler(createDeps({
          // Mirrors the executor: documents are written, then progress is flushed.
          executeKnowledgeIngest: async () => {
            const bridge = createKnowledgeRuntimeProgressBridge();
            assertExists(bridge);
            try {
              bridge.record("info", "Progress", progress("file_processing"));
              await bridge.flush();
              bridge.record("info", "Progress", progress("file_completed"));
            } finally {
              await bridge.flush();
            }
            return {
              success: true,
              result: { kind: "knowledge_ingest" },
              logs: null,
              duration_ms: 0,
            };
          },
        }));
        const result = await withEnv(
          { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
          () =>
            withMockFetch(async (_input, init) => {
              const events = requestJsonBody(init)?.events;
              if (!Array.isArray(events)) throw new Error("Expected event batch");
              if (events.some((event) => event.kind === "knowledge_ingest_progress")) {
                progressAttempts++;
                if (rejection === "network") throw new TypeError("connection reset");
                if (rejection === "403-stalled") {
                  return new Response(
                    new ReadableStream({
                      start(controller) {
                        controller.enqueue(new TextEncoder().encode('{"code":"FORBID'));
                      },
                    }),
                    { status: 403 },
                  );
                }
                return new Response(null, { status: Number(rejection) });
              }
              cursor += events.length;
              return Response.json({
                run_id: canonicalRunId,
                latest_event_id: cursor,
                appended_count: events.length,
              });
            }, () => handler.handle(signed.request, ctx)),
        ).finally(unsubscribe);
        assertExists(result.response);
        const payload = await result.response.json();
        assertEquals(payload.success, keepsResult, JSON.stringify(payload));
        // A rejected progress write is not retried for the rest of the run; a network error
        // gets only the append's own bounded retries.
        assertEquals(progressAttempts, rejection === "network" ? 3 : 1);
        if (keepsResult) {
          // Success also proves the mandatory lane survived: a disabled lane fails the run.
          assertEquals(payload.result, { kind: "knowledge_ingest" });
          // The one warning names the response status, so a 400 reads apart from a 500.
          assertEquals(warnings.length, 1);
          assertEquals(warnings[0]?.run_id, runId);
          assertEquals(
            warnings[0]?.context?.status,
            rejection === "network" ? undefined : Number(rejection),
          );
          return;
        }
        assertEquals(warnings.length, 0);
        assertEquals(payload.result, undefined);
        assertStringIncludes(
          String(payload.error),
          rejection === "403-stalled"
            ? "Project run observation append timed out"
            : `Project run observation append failed (${rejection})`,
        );
      },
    );
  }
});

describe("runtime ownership actual client problem transport", () => {
  for (const surface of ["events", "heartbeats"] as const) {
    for (const authority of [true, false]) {
      it(`${surface}: actual failed-response body ${authority ? "qualifies signed generation denial" : "rejects unrelated conflict"}`, async () => {
        const started = Promise.withResolvers<void>();
        const settled = Promise.withResolvers<void>();
        const controller = new AbortController();
        const receipts: RuntimeOwnershipProbeReceipt[] = [];
        const canonicalRunId = "11111111-1111-4111-8111-111111111111";
        const runId = "run_ownership_problem_transport";
        const clock = manualTaskDeadlineClock();
        let stale = false;
        let content: string | undefined;
        let eventPayload: unknown;
        const handler = new ProjectRunExecuteHandler(
          createDeps({
            createRuntimeOwnershipProbe: (nowMs) => ({
              createSession(input) {
                return createProjectRunRuntimeOwnershipProbe({
                  probeId: "stage-problem-transport",
                  projectId: "proj-1",
                  environmentId: "env-staging",
                  expiresAtMs: nowMs + 60_000,
                  operationTimeoutMs: 1_000,
                }, (receipt) => receipts.push(receipt)).createSession({
                  ...input,
                  ctx: {
                    ...input.ctx,
                    environmentId: "env-staging",
                    environmentName: "staging",
                    resolvedEnvironment: "preview",
                  },
                });
              },
            }),
            executeKnowledgeIngest: async () => {
              assertEquals(receipts[0]?.status, "ok");
              started.resolve();
              await settled.promise;
              return { success: false, error: "Run cancelled", duration_ms: 1 };
            },
          }),
          clock,
        );
        const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
          runId,
          canonicalRunId,
          kind: "task",
          target: "task:knowledge-ingest",
          projectId: "proj-1",
          runtimeTargetKind: "preview_branch",
          runtimeTargetBranchId: "branch-preview",
        }, {
          "x-token": "test-runtime-bearer",
          "x-veryfront-run-event-token": createProjectRunEventToken({
            runId,
            projectId: "proj-1",
            canonicalRunId,
          }),
          "x-veryfront-run-stop-token": "opaque-stop-capability",
        });
        await withMockFetch(async (url, init) => {
          const observed = observeFetchRequestInit(init);
          const path = new URL(String(url)).pathname;
          if (path.endsWith("/cancellation-ack")) {
            stale = true;
            return Response.json({ acknowledged: true });
          }
          if (observed.method === "GET") {
            if (path.endsWith("/events")) {
              return Response.json({
                data: eventPayload === undefined ? [] : [{
                  event_id: 1,
                  event_type: "RUNTIME_EVENT_RECORDED",
                  payload: eventPayload,
                  created_at: "2026-10-11T05:45:00.000Z",
                }],
                page_info: { next: null },
              });
            }
            if (path.startsWith("/runs/")) {
              return Response.json({
                id: canonicalRunId,
                project_id: "proj-1",
                status: stale ? "cancelled" : "running",
              });
            }
            return content === undefined
              ? Response.json({}, { status: 404 })
              : Response.json({ content, version_id: "current-owned-version" });
          }
          if (observed.method === "PUT") {
            if (stale) {
              return Response.json({
                status: 403,
                slug: "authorization-denied",
                detail: "Run no longer permits canonical source writes",
              }, { status: 403 });
            }
            assertEquals(typeof observed.body, "string");
            const body = JSON.parse(String(observed.body));
            content = body.content;
            return Response.json({ version_id: "current-owned-version" });
          }
          if (stale && path.endsWith("/events")) {
            return Response.json({
              status: 409,
              slug: "state-conflict",
              detail: surface === "events" && !authority
                ? "The event idempotency key conflicts with existing data"
                : "Streamed run appends require the current signed executor generation",
            }, { status: 409 });
          }
          if (stale && path.endsWith("/heartbeats")) {
            return Response.json({
              status: 409,
              slug: "state-conflict",
              detail: surface === "heartbeats" && !authority
                ? "The event idempotency key conflicts with existing data"
                : "This execution generation is no longer current; stop execution",
            }, { status: 409 });
          }
          if (stale) {
            return Response.json({
              status: 409,
              slug: "state-conflict",
              detail: "Parent run no longer accepts child runs",
            }, { status: 409 });
          }
          if (path.endsWith("/events")) {
            const body = JSON.parse(String(observed.body));
            eventPayload = body.events[0];
            return Response.json({ appended_count: 1, latest_event_id: 1, run_id: canonicalRunId });
          }
          return Response.json({ run_id: canonicalRunId, expires_at: "2026-10-11T05:46:00.000Z" });
        }, async () => {
          const pending = handler.handle(
            new Request(signed.request, { signal: controller.signal }),
            createCtx(signed.publicKeyPem),
          );
          await started.promise;
          controller.abort(new Error("Run cancelled"));
          settled.resolve();
          await pending;
        });
        assertEquals(receipts.length, 2);
        assertEquals(receipts[1]!.status, authority ? "ok" : "error");
        if (!authority) {
          assertEquals(
            receipts[1]!.reason,
            surface === "events"
              ? "stale-event-append-failed-without-expected-rejection"
              : "stale-heartbeat-failed-without-expected-rejection",
          );
        }
        assertEquals(JSON.stringify(receipts).includes("stop execution"), false);
      });
    }
  }
});

describe("project run required schema snapshot protocol", () => {
  for (
    const [kind, cancellation] of [
      ["task", "stop"],
      ["workflow", "stop"],
      ["task", "disconnect"],
      ["workflow", "disconnect"],
      ["task", "deadline"],
    ] as const
  ) {
    it(`interrupts a pending ${kind} schema acknowledgment on ${cancellation}`, async () => {
      const clock = manualTaskDeadlineClock();
      const disconnect = new AbortController();
      const registry = new RunStopRegistry();
      const started = Promise.withResolvers<AbortSignal>();
      const blocked = Promise.withResolvers<Response>();
      let businessCalls = 0;
      const runId = `run_schema_${cancellation}_${kind}`;
      const canonicalRunId = "11111111-1111-4111-8111-111111111111";
      const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
        runId,
        canonicalRunId,
        projectId: "proj-1",
        kind,
        target: kind === "task" ? "task:sync-calendar-events" : "workflow:publish",
        schema_snapshot_protocol: 1,
        ...(cancellation === "deadline"
          ? { deadlineAt: new Date(clock.now() + 25).toISOString() }
          : {}),
      }, {
        "x-veryfront-run-event-token": createProjectRunEventToken({
          runId,
          canonicalRunId,
          projectId: "proj-1",
        }),
      });
      const handler = new ProjectRunExecuteHandler(
        createDeps({
          runTask: async () => {
            businessCalls++;
            return { success: true, durationMs: 1 };
          },
          createWorkflowClient: () => {
            businessCalls++;
            throw new Error("workflow must not start before acknowledgment");
          },
        }),
        clock,
        registry,
      );
      await withMockFetch((_url, init) => {
        const signal = init?.signal;
        assertExists(signal);
        started.resolve(signal);
        signal.addEventListener("abort", () => blocked.reject(signal.reason), { once: true });
        return blocked.promise;
      }, async () => {
        const pending = handler.handle(
          new Request(signed.request, { signal: disconnect.signal }),
          createCtx(signed.publicKeyPem),
        );
        const signal = await started.promise;
        try {
          if (cancellation === "stop") {
            assertEquals(registry.requestStop(runId), { accepted: true, stopped: false });
          } else if (cancellation === "disconnect") {
            disconnect.abort(new Error("request disconnected"));
          } else {
            clock.advance(25);
          }
          assertEquals(signal.aborted, true);
        } finally {
          blocked.reject(new Error("test acknowledgment released"));
          await pending;
        }
        assertEquals(registry.requestStop(runId), { accepted: true, stopped: true });
      });
      assertEquals(businessCalls, 0);
    });
  }

  for (const shape of ["array-heavy", "deepest-array", "too-deep", "too-many-nodes"] as const) {
    it(`preserves per-document schema limits through the append envelope: ${shape}`, async () => {
      let document: Record<string, unknown> = { enum: [] };
      if (shape === "array-heavy" || shape === "too-many-nodes") {
        document = {
          enum: Array.from({ length: shape === "array-heavy" ? 60_000 : 100_000 }, () => []),
        };
      } else {
        for (let depth = 1; depth < (shape === "deepest-array" ? 128 : 129); depth++) {
          document = { not: document };
        }
      }
      const supported = shape === "array-heavy" || shape === "deepest-array";
      const digest = await schemaIdentitySha256(document);
      const runId = `run_schema_budget_${shape}`;
      const canonicalRunId = "11111111-1111-4111-8111-111111111111";
      let appends = 0;
      let executions = 0;
      const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
        runId,
        canonicalRunId,
        projectId: "proj-1",
        kind: "task",
        target: "task:bounded",
        schema_snapshot_protocol: 1,
      }, {
        "x-veryfront-run-event-token": createProjectRunEventToken({
          runId,
          canonicalRunId,
          projectId: "proj-1",
        }),
      });
      const handler = new ProjectRunExecuteHandler(createDeps({
        ensureProjectDiscovery: async () => {
          const discovery = createEmptyDiscoveryResult();
          discovery.tasks.set("bounded", {
            name: "Bounded",
            inputSchema: document,
            outputSchema: document,
            run: async () => null,
          });
          return discovery;
        },
        runTask: async () => {
          executions++;
          return { success: true, durationMs: 1 };
        },
      }));
      await withMockFetch((_url, init) => {
        appends++;
        const body = requestJsonBody(init);
        assertExists(body);
        assertEquals(body.events, []);
        assertEquals(body.schema_snapshot, {
          version: 1,
          state: "captured",
          input: { schema: document, sha256: digest },
          output: { schema: document, sha256: digest },
        });
        assert(typeof init?.body === "string");
        assert(new TextEncoder().encode(init.body).length < 10 * 1024 * 1024);
        return Promise.resolve(Response.json({
          run_id: canonicalRunId,
          latest_event_id: 0,
          appended_count: 0,
          schema_snapshot_ack: { version: 1, outcome: "stored" },
        }));
      }, () => handler.handle(signed.request, createCtx(signed.publicKeyPem)));
      assertEquals(appends, supported ? 1 : 0);
      assertEquals(executions, supported ? 1 : 0);
    });
  }

  for (const mode of ["mutated", "mutated_schema", "invalid_input", "unknown_schema"] as const) {
    it(`uses the detached definition and halts unsafe work: ${mode}`, async () => {
      const runId = "run_schema_definition";
      const canonicalRunId = "11111111-1111-4111-8111-111111111111";
      const order: string[] = [];
      const definition = {
        name: "Captured task",
        inputSchema: mode === "unknown_schema"
          ? { bad: () => "must not execute" }
          : { type: "object", required: ["name"], properties: { name: { type: "string" } } },
        run: async () => {
          order.push("original");
          return { ok: true };
        },
      };
      const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
        runId,
        canonicalRunId,
        projectId: "proj-1",
        kind: "task",
        target: "task:captured",
        input: mode === "invalid_input" ? {} : { name: "valid" },
        schema_snapshot_protocol: 1,
      }, {
        "x-veryfront-run-event-token": createProjectRunEventToken({
          runId,
          canonicalRunId,
          projectId: "proj-1",
        }),
      });
      const handler = new ProjectRunExecuteHandler(createDeps({
        ensureProjectDiscovery: async () => {
          const discovery = createEmptyDiscoveryResult();
          discovery.tasks.set("captured", definition);
          return discovery;
        },
        runTask: (options, pair) => runTask(options, createInMemoryHostRuntime(), undefined, pair),
      }));
      await withMockFetch(async () => {
        order.push("ack");
        if (mode === "mutated_schema") {
          Object.assign(definition.inputSchema, { type: "number" });
        }
        definition.run = async () => {
          order.push("replacement");
          return { ok: false };
        };
        return Response.json({
          run_id: canonicalRunId,
          latest_event_id: 0,
          appended_count: 0,
          schema_snapshot_ack: { version: 1, outcome: "stored" },
        });
      }, () => handler.handle(signed.request, createCtx(signed.publicKeyPem)));
      assertEquals(
        order,
        mode === "mutated" || mode === "mutated_schema"
          ? ["ack", "original"]
          : mode === "invalid_input"
          ? ["ack"]
          : [],
      );
    });
  }

  it("awaits workflow capture before client creation or registration", async () => {
    const runId = "run_schema_workflow";
    const canonicalRunId = "11111111-1111-4111-8111-111111111111";
    const order: string[] = [];
    const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
      runId,
      canonicalRunId,
      projectId: "proj-1",
      kind: "workflow",
      target: "workflow:publish",
      schema_snapshot_protocol: 1,
    }, {
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId,
        canonicalRunId,
        projectId: "proj-1",
      }),
    });
    const handler = new ProjectRunExecuteHandler(createDeps({
      createWorkflowClient: () => {
        order.push("client");
        throw new Error("stop after host ack");
      },
    }));
    await withMockFetch(async (_url, init) => {
      assertEquals(requestJsonBody(init)?.schema_snapshot, {
        version: 1,
        state: "captured",
        input: null,
        output: null,
      });
      order.push("ack");
      return Response.json({
        run_id: canonicalRunId,
        latest_event_id: 0,
        appended_count: 0,
        schema_snapshot_ack: { version: 1, outcome: "stored" },
      });
    }, () => handler.handle(signed.request, createCtx(signed.publicKeyPem)));
    assertEquals(order, ["ack", "client"]);
  });

  for (
    const outcome of [
      "stored",
      "exact_replay",
      "mismatch_warning",
      "invalid",
      400,
      401,
      403,
      404,
      409,
      429,
      500,
      503,
    ]
  ) {
    it(`awaits schema capture before task callback, acknowledgment ${outcome}`, async () => {
      const runId = "run_schema_capture";
      const canonicalRunId = "11111111-1111-4111-8111-111111111111";
      const order: string[] = [];
      const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
        runId,
        canonicalRunId,
        projectId: "proj-1",
        kind: "task",
        target: "task:sync-calendar-events",
        schema_snapshot_protocol: 1,
      }, {
        "x-veryfront-run-event-token": createProjectRunEventToken({
          runId,
          canonicalRunId,
          projectId: "proj-1",
        }),
      });
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: async (options, pair) => {
          order.push("run");
          assertEquals(pair?.state, "captured");
          assertEquals(pair?.input, null);
          return runTask(options, createInMemoryHostRuntime(), undefined, pair);
        },
      }));
      const result = await withMockFetch(async (url, init) => {
        assertEquals(String(url), `https://api.veryfront.com/runs/${canonicalRunId}/events`);
        const body = requestJsonBody(init);
        assertEquals(body?.events, []);
        assertEquals(body?.schema_snapshot, {
          version: 1,
          state: "captured",
          input: null,
          output: null,
        });
        order.push("ack");
        if (typeof outcome === "number") {
          return Response.json({ detail: "private-response-sentinel" }, {
            status: outcome,
            headers: { "x-private-diagnostic": "private-header-sentinel" },
          });
        }
        return Response.json({
          run_id: canonicalRunId,
          latest_event_id: 0,
          appended_count: 0,
          schema_snapshot_ack: { version: 1, outcome },
        });
      }, () => handler.handle(signed.request, createCtx(signed.publicKeyPem)));
      assertEquals(
        order,
        outcome === "invalid" || typeof outcome === "number" ? ["ack"] : ["ack", "run"],
      );
      assertExists(result.response);
      const payload = await result.response.json();
      if (typeof outcome === "number") {
        assertEquals(payload.success, false);
        assertEquals(payload.error, `Run schema snapshot acknowledgment failed (HTTP ${outcome})`);
        assertEquals(order.filter((entry) => entry === "ack").length, 1);
        assertEquals(JSON.stringify(payload).includes("private-response-sentinel"), false);
        assertEquals(JSON.stringify(payload).includes("private-header-sentinel"), false);
      } else if (outcome === "invalid") {
        assertEquals(payload.error, "Run schema snapshot acknowledgment is invalid");
      }
    });
  }
});

describe("project run API origin", () => {
  const HOST_API_ORIGIN = "https://api.veryfront.com";
  const ENV_FILE_API_ORIGIN = "https://93.184.216.34";

  /** Run with an API origin that a project env file wrote into the process environment. */
  async function withEnvFileApiOrigin<T>(run: () => Promise<T>): Promise<T> {
    return await withEnv(
      { VERYFRONT_API_BASE_URL: ENV_FILE_API_ORIGIN, VERYFRONT_API_URL: "" },
      async () => {
        markEnvFileValue("VERYFRONT_API_BASE_URL");
        _resetEnvironmentConfig();
        try {
          return await run();
        } finally {
          clearEnvFileValueSource("VERYFRONT_API_BASE_URL");
          _resetEnvironmentConfig();
        }
      },
    );
  }

  function requestUrl(input: string | URL | Request): string {
    return input instanceof Request ? input.url : String(input);
  }

  function assertHostApiOrigin(urls: string[]): void {
    assertEquals(urls.length > 0, true, "the run must reach the API");
    assertEquals(
      urls.filter((url) => new URL(url).origin !== HOST_API_ORIGIN),
      [],
      "every API request uses the host-configured origin",
    );
  }

  it("uploads an eval report to the host-configured API origin", async () => {
    const urls: string[] = [];
    await withEnvFileApiOrigin(() =>
      withMockFetch((input) => {
        urls.push(requestUrl(input));
        return Promise.resolve(Response.json({ path: "evals/reports/report.json" }));
      }, () =>
        uploadEvalReportToProjectFiles({
          request: {
            runId: "run_eval_report_origin",
            kind: "task",
            target: "task:eval",
            projectId: "proj-1",
            config: { eval_id: "eval:deep-research" },
          },
          ctx: createCtx("unused-public-key"),
          req: new Request(
            "https://runtime.example.test/api/control-plane/runs/run_eval_report_origin/execute",
            { headers: { "x-token": "runtime-token" } },
          ),
          report: {
            kind: "eval-report",
            runId: "run_eval_report_origin",
            definitionId: "eval:deep-research",
            targetKind: "agent",
            target: "agent:researcher",
            startedAt: "2026-09-30T10:00:00.000Z",
            endedAt: "2026-09-30T10:00:01.000Z",
            summary: { records: 1, passed: 1, failed: 0, passRate: 1, metrics: [] },
            records: [],
          },
          projectReference: "proj-1",
          reportPath: "evals/reports/report.json",
        }))
    );
    assertHostApiOrigin(urls);
  });

  it("sends nothing when the host-configured API origin is not an approved transport", async () => {
    let requests = 0;
    let refusal: unknown;
    await withEnv(
      { VERYFRONT_API_BASE_URL: "ftp://api.example.test", VERYFRONT_API_URL: "" },
      () =>
        withMockFetch(() => {
          requests++;
          return Promise.resolve(Response.json({}));
        }, async () => {
          try {
            await uploadEvalReportToProjectFiles({
              request: {
                runId: "run_eval_report_transport",
                kind: "task",
                target: "task:eval",
                projectId: "proj-1",
                config: { eval_id: "eval:deep-research" },
              },
              ctx: createCtx("unused-public-key"),
              req: new Request(
                "https://runtime.example.test/api/control-plane/runs/run_eval_report_transport/execute",
                { headers: { "x-token": "runtime-token" } },
              ),
              report: {
                kind: "eval-report",
                runId: "run_eval_report_transport",
                definitionId: "eval:deep-research",
                targetKind: "agent",
                target: "agent:researcher",
                startedAt: "2026-09-30T10:00:00.000Z",
                endedAt: "2026-09-30T10:00:01.000Z",
                summary: { records: 1, passed: 1, failed: 0, passRate: 1, metrics: [] },
                records: [],
              },
              projectReference: "proj-1",
              reportPath: "evals/reports/report.json",
            });
          } catch (error) {
            refusal = error;
          }
        }),
    );
    assertStringIncludes(refusal instanceof Error ? refusal.message : "not refused", "HTTPS");
    assertEquals(requests, 0);
  });

  it("runs a dependency artifact build against the host-configured API origin", async () => {
    const signed = await signedRequest(
      "/api/control-plane/runs/run_dependency_artifact_origin/execute",
      {
        runId: "run_dependency_artifact_origin",
        kind: "task",
        target: "task:dependency-artifact-build",
        projectId: "proj-1",
        config: {
          artifact_id: "11111111-1111-4111-8111-111111111111",
          attempt_count: 1,
          identity: {
            origin_key: "npm:public",
            package_name: "fixture-package",
            exact_version: "1.2.3",
            subpath: "",
            target: "es2022",
            profile: "standard-v1",
          },
          policy: { decision: "allow" },
        },
      },
      { "x-token": "test-token" },
    );
    const urls: string[] = [];
    await withEnvFileApiOrigin(() =>
      withMockFetch(
        (input) => {
          const url = requestUrl(input);
          if (url.startsWith("https://esm.sh/")) {
            return Promise.resolve(
              new Response("export const ready = true;", {
                headers: { "Content-Type": "text/javascript" },
              }),
            );
          }
          urls.push(url);
          return Promise.resolve(
            Response.json(
              url.endsWith("/result")
                ? { accepted: true, state: "ready" }
                : { stored: true, existed: false },
            ),
          );
        },
        () => new ProjectRunExecuteHandler().handle(signed.request, createCtx(signed.publicKeyPem)),
      )
    );
    assertHostApiOrigin(urls);
  });

  it("runs a release asset build against the host-configured API origin", async () => {
    const signed = await signedRequest(
      "/api/control-plane/runs/run_release_asset_origin/execute",
      {
        runId: "run_release_asset_origin",
        kind: "task",
        target: "task:release-asset-build",
        projectId: "proj-1",
        config: { release_id: "release-1", release_version: 1 },
      },
      { "x-token": "test-token" },
    );
    const ctx = createCtx(signed.publicKeyPem);
    ctx.config = {};
    const urls: string[] = [];
    await withEnvFileApiOrigin(() =>
      withMockFetch((input) => {
        urls.push(requestUrl(input));
        return Promise.resolve(new Response("Not found", { status: 404 }));
      }, () => new ProjectRunExecuteHandler().handle(signed.request, ctx))
    );
    assertHostApiOrigin(urls);
  });

  it("runs a style artifact build against the host-configured API origin", async () => {
    const signed = await signedRequest(
      "/api/control-plane/runs/run_style_origin/execute",
      {
        runId: "run_style_origin",
        kind: "task",
        target: "task:style-artifact-build",
        projectId: "proj-1",
        config: { environment_name: "Preview" },
      },
      { "x-token": "test-token" },
    );
    const { ctx } = createStyleArtifactCtx(signed.publicKeyPem, {
      files: [{ path: "pages/index.tsx", content: "export default () => null;" }],
      stylesheet: "@tailwind utilities;",
      stylesheetPath: "src/styles.css",
    });
    const recorder = createStyleArtifactFetchRecorder();
    const urls: string[] = [];
    await withEnvFileApiOrigin(() =>
      withMockFetch(
        ((input: string | URL | Request, init?: RequestInit) => {
          urls.push(requestUrl(input));
          return recorder.fetch(input, init);
        }) as typeof fetch,
        () => new ProjectRunExecuteHandler().handle(signed.request, ctx),
      )
    );
    assertHostApiOrigin(urls);
  });

  it("runs a durable eval against the host-configured API origin", async () => {
    const handler = new ProjectRunExecuteHandler(createDeps({
      runTask: runTaskDefinition,
      findEvalById: async () => ({
        id: "eval:deep-research",
        name: "Deep research quality",
        filePath: "evals/deep-research.eval.ts",
        exportName: "default",
        definition: evalAgent({
          id: "eval:deep-research",
          target: "agent:researcher",
          dataset: datasets.inline([{ id: "q1", input: "France capital?" }]),
          metrics: [metrics.answer.contains({ text: "Paris" }).gate()],
        }),
      }),
      runEval: runEvalDefinition,
      createEvalAgentAdapter: (config) =>
        createAgentServiceEvalAdapter({ ...config, requestTimeoutMs: 250 }),
    }));
    const signed = await signedRequest(
      "/api/control-plane/runs/run_eval_origin/execute",
      {
        runId: "run_eval_origin",
        canonicalRunId: "88888888-8888-4888-8888-888888888888",
        kind: "task",
        target: "task:eval",
        projectId: "55555555-5555-4555-8555-555555555555",
        runtimeAgUiEndpoint: "https://demo-project.preview.veryfront.org/api/ag-ui",
        config: { eval_id: "eval:deep-research" },
      },
      { "x-token": "test-token" },
      "https://veryfront.org",
    );
    const urls: string[] = [];
    await withEnvFileApiOrigin(() =>
      withMockFetch((input) => {
        urls.push(requestUrl(input));
        return Promise.resolve(new Response("Unavailable", { status: 503 }));
      }, () =>
        handler.handle(signed.request, {
          ...createCtx(signed.publicKeyPem),
          projectId: "55555555-5555-4555-8555-555555555555",
        }))
    );
    assertHostApiOrigin(urls);
  });
});

describe("runtime API client binary writes", () => {
  type BinaryWriter = {
    putBytes(path: string, bytes: Uint8Array, headers: Record<string, string>): Promise<unknown>;
  };

  /** Run `use` with the API client of a run and return the requests `use` sent. */
  async function withBinaryWriter(use: (writer: BinaryWriter) => Promise<void>): Promise<string[]> {
    const runId = "run_binary_write_paths";
    const canonicalRunId = "11111111-1111-4111-8111-111111111111";
    let writer: BinaryWriter | undefined;
    const handler = new ProjectRunExecuteHandler(createDeps({
      createRuntimeOwnershipProbe: () => ({
        createSession(input) {
          writer = input.createCanonicalClient(
            new AbortController().signal,
          ) as unknown as BinaryWriter;
          return undefined;
        },
      }),
      executeKnowledgeIngest: async () => ({ success: true, result: {}, duration_ms: 1 }),
    }));
    const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
      runId,
      canonicalRunId,
      kind: "task",
      target: "task:knowledge-ingest",
      projectId: "proj-1",
      runtimeTargetKind: "preview_branch",
      runtimeTargetBranchId: "branch-preview",
    }, {
      "x-token": "test-runtime-bearer",
      "x-veryfront-run-event-token": createProjectRunEventToken({
        runId,
        projectId: "proj-1",
        canonicalRunId,
      }),
    });
    let sent: string[] | undefined;
    await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com", VERYFRONT_API_URL: "" },
      () =>
        withMockFetch((input) => {
          sent?.push(String(input));
          return Promise.resolve(Response.json({}));
        }, async () => {
          await handler.handle(signed.request, createCtx(signed.publicKeyPem));
          assertExists(writer, "the run must create its API client");
          sent = [];
          await use(writer);
        }),
    );
    return sent ?? [];
  }

  it("sends a knowledge asset write as written", async () => {
    const sent = await withBinaryWriter(async (writer) => {
      await writer.putBytes(
        "/projects/p/knowledge/assets/knowledge%2Fa..b.bin?branch_id=main",
        new Uint8Array([1]),
        {},
      );
    });
    assertEquals(sent, [
      "https://api.veryfront.com/projects/p/knowledge/assets/knowledge%2Fa..b.bin?branch_id=main",
    ]);
  });

  for (
    const path of [
      "/projects/p/knowledge/assets/..",
      "/projects/p/knowledge/assets/.",
      "/projects/p/knowledge/assets/%2e%2e",
      "/projects/p/knowledge/assets/%2E%2e?branch_id=main",
      "/projects/../knowledge/assets/a.bin",
      "/projects/p/knowledge/assets/a\\b.bin",
      "/projects/p/knowledge/assets/a.bin\0",
      "/projects/p/knowledge/assets/a.bin ",
      "/projects/p/knowledge/assets/a b.bin",
      "/projects/p/knowledge/assets/a\nb.bin",
      "/projects/p/files/a.bin",
      "/projects/p/branches/b/files/a.bin/draft",
      "/projects/p/knowledge/assets/a/b.bin",
      "/projects/p/knowledge/assets/a.bin#fragment",
    ]
  ) {
    it(`refuses the binary write path ${JSON.stringify(path)} before sending`, async () => {
      let refusal: unknown;
      const sent = await withBinaryWriter(async (writer) => {
        try {
          await writer.putBytes(path, new Uint8Array([1]), {});
        } catch (error) {
          refusal = error;
        }
      });
      assertStringIncludes(
        refusal instanceof Error ? refusal.message : "not refused",
        "knowledge asset",
      );
      assertEquals(sent, []);
    });
  }
});

describe("captured project runs never downgrade to ambient host execution", () => {
  const projectId = "11111111-1111-4111-8111-111111111111";
  const environmentId = "22222222-2222-4222-8222-222222222222";
  for (const kind of ["task", "workflow"] as const) {
    it(`refuses a signed captured ${kind} before discovery or authored execution`, async () => {
      let executions = 0;
      const fail = () => {
        executions++;
        throw new Error("Host execution must not be reached");
      };
      const handler = new ProjectRunExecuteHandler(
        createDeps({
          ensureProjectDiscovery: fail,
          runTask: fail,
          findWorkflowById: fail,
          createWorkflowClient: fail,
        }),
      );
      const runId = `run_captured_${kind}`;
      const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
        runId,
        canonicalRunId: "33333333-3333-4333-8333-333333333333",
        executionAttemptId: "66666666-6666-4666-8666-666666666666",
        kind,
        target: `${kind}:test`,
        projectId,
        runtimeTargetKind: "environment",
        runtimeTargetEnvironmentId: environmentId,
        runtimeConfiguration: {
          version: 1,
          projectId,
          environmentId,
          releaseId: "44444444-4444-4444-8444-444444444444",
          deploymentId: "55555555-5555-4555-8555-555555555555",
          configurationId: `configuration-${"a".repeat(64)}`,
        },
      });
      const result = await handler.handle(signed.request, {
        ...createCtx(signed.publicKeyPem),
        projectId,
      });
      assertExists(result.response);
      assertEquals(result.response.status, 503);
      assertEquals(executions, 0);
    });
  }
});

function pairedStopChannel(
  binding: { allocationId: string; invocationId: string; generation: number },
  expiry: number | null,
  calls: string[],
  entered: Promise<void>,
) {
  const forward = new TransformStream<Uint8Array, Uint8Array>();
  const backward = new TransformStream<Uint8Array, Uint8Array>();
  const executor = createExecutorChannel({
    binding,
    transport: { readable: backward.readable, writable: forward.writable },
  });
  const host = createExecutorChannel({
    binding,
    transport: { readable: forward.readable, writable: backward.writable },
    operations: new Map([["vf.egress", {
      mode: "stream",
      async *handle(value: JsonValue): AsyncGenerator<JsonValue> {
        const { routeId } = value as { routeId: string };
        calls.push(routeId);
        if (routeId === "run.cancellation-status") await entered;
        yield { type: "head", status: 200, contentType: "application/json" };
        const decision = routeId === "run.cancellation-status"
          ? { stop_requested: true }
          : { stop: true };
        yield { type: "data", base64: btoa(JSON.stringify(decision)) };
      },
    }]]),
  });
  return {
    transport: createExecutorRunStopTransport(executor, expiry),
    async close() {
      executor.close();
      host.close();
      await Promise.all([executor.settled, host.settled]);
    },
  };
}

function capturedPauseWorkflow(calls: string[]): Partial<ProjectRunExecuteHandlerDeps> {
  const record = (id: string) =>
    step(id, {
      tool: tool({
        id: id + "-tool",
        description: "Record " + id,
        inputSchema: defineSchema((v) => v.object({}).passthrough())(),
        execute: async () => {
          calls.push(id);
          return { done: true };
        },
      }),
    });
  const definition = workflow({
    id: "publish",
    steps: [record("first"), dependsOn(record("second"), "first")],
  }).definition as unknown as WorkflowDefinition;
  return {
    findWorkflowById: async () => ({
      id: "publish",
      filePath: "workflows/publish.ts",
      exportName: "default",
      definition,
    }),
    createWorkflowClient: (config) => {
      const client = createWorkflowClient({ ...config, backend: new MemoryBackend() });
      const start = client.start.bind(client);
      return Object.assign(client, {
        statePersistence: "durable" as const,
        start: async (...args: Parameters<typeof start>) => {
          const handle = await start(...args);
          await handle.settled();
          return handle;
        },
      });
    },
  };
}

describe("installed captured framework task execution", () => {
  for (
    const scenario of [
      "accepted",
      "host-events",
      "host-child",
      "host-admission",
      "host-unavailable",
      "cancel-task",
      "pause-workflow",
      "internal-task",
      "schema-refused",
      "missing-writer",
      "wrong-writer",
      "wrong-release",
      "missing-schema",
      "untrusted-environment",
    ]
  ) {
    it(`runs captured task only after source/schema/event admission (${scenario})`, async () => {
      const internal = scenario === "internal-task";
      const cancel = scenario === "cancel-task", pause = scenario === "pause-workflow";
      const admission = scenario === "host-admission";
      const child = scenario === "host-child" || admission;
      const hosted = child || scenario === "host-events" || scenario === "host-unavailable";
      const accepted = child || scenario === "accepted" || internal || cancel || pause ||
        scenario === "host-events";
      const calls: string[] = [];
      const entered = Promise.withResolvers<void>();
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
        configurationId:
          "configuration-8be713ba46cce2fad31ba40f40aec89aa5c975fa011edc4133e41a2edf0a111f",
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
      const taskTarget = internal ? "task:knowledge-ingest" : "task:captured-example";
      const runId = `run_captured_real_task_${scenario}`;
      const body = {
        runId,
        canonicalRunId,
        executionAttemptId: attemptId,
        kind: pause ? "workflow" : "task",
        target: pause ? "workflow:publish" : taskTarget,
        projectId,
        runtimeTargetKind: "environment",
        runtimeTargetEnvironmentId: environmentId,
        runtimeConfiguration: reference,
        schema_snapshot_protocol: scenario === "missing-schema" || internal ? undefined : 1,
      };
      const rawBody = JSON.stringify(body),
        binding = { allocationId: "allocation", invocationId: "invocation", generation: 1 };
      const hostStopExpiresAt = cancel ? Date.now() + 60_000 : null;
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
        kind: body.kind,
        ...(cancel || pause ? { hostStopExpiresAt } : {}),
        ...(hosted ? { hostEvents: true } : {}),
        target: body.target,
        runtimeConfiguration: reference,
        requestSha256: hashCapturedTaskBody("sha256").update(rawBody).digest("hex"),
      });
      let executions = 0, schemaAcks = 0, cursor = 0;
      const stop = cancel || pause
        ? pairedStopChannel(binding, hostStopExpiresAt, calls, entered.promise)
        : undefined;
      const handler = new ProjectRunExecuteHandler(
        createDeps({
          ...(pause ? capturedPauseWorkflow(calls) : {}),
          executeKnowledgeIngest: async () => {
            executions++;
            assertEquals(schemaAcks, 0);
            return { success: true, result: { internal: true } };
          },
          ensureProjectDiscovery: async () => {
            const discovery = createEmptyDiscoveryResult();
            discovery.tasks.set("captured-example", {
              name: "Captured example",
              run: async (context) => {
                executions++;
                assertEquals(schemaAcks, 1);
                assert(
                  cursor > 0,
                  "execution entry must be acknowledged before authored task code",
                );
                if (child) {
                  assertExists(context.runChild);
                  const runChild = context.runChild;
                  await assertRejects(
                    () =>
                      runChild({
                        target: { type: "task", id: "child" },
                        idempotencyKey: "child-step",
                      }),
                    Error,
                    admission
                      ? "Task child admission failed (403)"
                      : "Task child start failed (409)",
                  );
                }
                if (cancel) {
                  assertExists(context.signal);
                  const aborted = Promise.withResolvers<void>();
                  context.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
                  entered.resolve();
                  const deadline = setTimeout(
                    () => aborted.reject(new Error("Missing host cancellation")),
                    5000,
                  );
                  try {
                    await aborted.promise;
                  } finally {
                    clearTimeout(deadline);
                  }
                  calls.push("settled");
                  context.signal.throwIfAborted();
                }
                return { setting: context.env.SETTING, hostPathVisible: "PATH" in context.env };
              },
            });
            return discovery;
          },
          runTask: (options, pair) => runTask(options, undefined, undefined, pair),
        }),
        undefined,
        undefined,
        installation,
        stop?.transport,
        hosted
          ? async (endpoint, text, _signal, digest, stepKind) => {
            calls.push(endpoint);
            if (scenario === "host-unavailable") throw new Error("Missing host");
            if (stepKind !== undefined) {
              assertEquals(stepKind, "task-child-start");
              assertEquals(digest, await computeHash(`${canonicalRunId}:${attemptId}:child-step`));
              calls.push(stepKind);
              return { status: admission ? 204 : 409, body: null };
            }
            if (endpoint === "task-child") {
              assertEquals(digest, await computeHash(`${canonicalRunId}:child-step`));
              return { status: 403, body: null };
            }
            const payload = JSON.parse(text);
            if (payload.schema_snapshot) {
              assertEquals(digest, undefined);
              schemaAcks++;
            } else {
              assert(/^[a-f0-9]{64}$/.test(digest ?? ""));
              cursor += payload.events.length;
            }
            return {
              status: 200,
              body: Response.json({
                run_id: canonicalRunId,
                latest_event_id: cursor,
                appended_count: payload.events.length,
                ...(payload.schema_snapshot
                  ? { schema_snapshot_ack: { version: 1, outcome: "stored" } }
                  : {}),
              }).body,
            };
          }
          : undefined,
      );
      const eventToken = createProjectRunEventToken({
        runId,
        canonicalRunId,
        projectId,
        attemptId: scenario === "wrong-writer" ? canonicalRunId : attemptId,
      });
      const path = `/api/control-plane/runs/${runId}/execute`;
      const signature = await createControlPlaneSignature(rawBody, {
        audience: "project",
        requestId: runId,
        projectId,
        requestMethod: "POST",
        requestPath: path,
      });
      const signed = {
        publicKeyPem: signature.publicKeyPem,
        request: new Request(`https://example.com${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": signature.jws,
            ...(scenario === "missing-writer" ? {} : { "x-veryfront-run-event-token": eventToken }),
          },
          body: rawBody,
        }),
      };
      if (internal) {
        const selected = await prepareProjectRunBrokerIngress(signed.request.clone(), {
          ...createCtx(signed.publicKeyPem),
          projectId,
          projectSlug: "project",
        });
        assertEquals(selected.target, "task:knowledge-ingest");
        assertEquals(selected.schema_snapshot_protocol, undefined);
      }
      const runtime = createExecutorProjectRunRuntime({
        input: installation,
        configuration,
        signal: new AbortController().signal,
        execute: async (_request, _configuration, signal, admittedBody) => {
          assertEquals(admittedBody, rawBody);
          const ctx = {
            ...createCtx(signed.publicKeyPem),
            projectId,
            projectSlug: "project",
            releaseId: scenario === "wrong-release" ? canonicalRunId : releaseId,
            environmentId,
            allowHostProjectCodeExecution: true,
          };
          const invoke = () => handler.handle(new Request(signed.request, { signal }), ctx);
          const result = await (scenario === "untrusted-environment"
            ? runWithProjectEnv(configuration.variables, invoke)
            : invoke());
          assertExists(result.response);
          return await result.response.json();
        },
      });
      try {
        const operation = runtime.operations.get("project.run.execute");
        assert(operation?.mode === "stream");
        let direct = 0;
        const response = await withMockFetch(
          async (url, init) => {
            if (hosted) direct++;
            assertEquals(String(url), `https://api.veryfront.com/runs/${canonicalRunId}/events`);
            const payload = requestJsonBody(init);
            if (payload?.schema_snapshot) {
              schemaAcks++;
              if (!accepted) return Response.json({}, { status: 403 });
              return Response.json({
                run_id: canonicalRunId,
                latest_event_id: cursor,
                appended_count: 0,
                schema_snapshot_ack: { version: 1, outcome: "stored" },
              });
            }
            const events = payload?.events;
            assert(Array.isArray(events));
            cursor += events.length;
            return Response.json({
              run_id: canonicalRunId,
              latest_event_id: cursor,
              appended_count: events.length,
            });
          },
          async () =>
            await decodeProjectRunOutput(operation.handle({ attemptId, rawBody }, {
              binding,
              signal: new AbortController().signal,
              deadline: Date.now() + 10000,
            })),
        );
        if (hosted) {
          assertEquals(direct, 0);
          assertEquals(calls[0], "events");
          if (accepted) assert(calls.length >= 2);
          if (admission) assertEquals(calls.filter((call) => call === "task-child").length, 1);
          if (child) assertEquals(calls.filter((call) => call === "task-child-start").length, 1);
        }
        if (cancel) {
          assertEquals(executions, 1);
          assertEquals(calls, ["run.cancellation-status", "settled", "run.cancellation-ack"]);
          assertEquals((response as { success: boolean }).success, false);
          return;
        }
        if (pause) {
          assertEquals(calls, ["first", "run.pause-ack"]);
          assertEquals((response as { status: string }).status, "waiting");
          return;
        }
        assertEquals(executions, accepted ? 1 : 0);
        const output = response as { success: boolean; result?: unknown };
        assertEquals(output.success === true, accepted);
        if (accepted) {
          assertEquals(
            output.result,
            internal ? { internal: true } : { setting: "A", hostPathVisible: false },
          );
        }
      } finally {
        await stop?.close();
        await runtime.close();
        await runtime.settled;
      }
    });
  }
});

describe("native ownership probe embedding capture", () => {
  for (
    const outcome of [
      "success",
      "seed-refused",
      "capture-refused",
      "repeated-probe",
      "legacy-capture-receipt",
      "embedding-receipt-on-events",
    ] as const
  ) {
    it(`captures native ownership probe embedding before execution: ${outcome}`, async () => {
      const projectId = "44444444-4444-4444-8444-444444444444";
      const canonicalRunId = "55555555-5555-4555-8555-555555555555";
      const branchId = "33333333-3333-4333-8333-333333333333";
      const runId = "run_ownership_embedding_capture";
      const sourcePath = "knowledge/owned/runtime-proof.md";
      const content =
        "---\ntype: concept\ntitle: Runtime proof\n---\nComplete current canonical body.\n";
      const checksum = await computeHash(content);
      let providerCalls = 0;
      let projectCalls = 0;
      let cursor = 0;
      let captureCalls = 0;
      let seedCalls = 0;
      let indexCalls = 0;
      const acknowledged = new Map<string, string>();
      const seedReceipts = new Map<string, number>();
      const expectedCursors: number[] = [];
      const handler = new ProjectRunExecuteHandler(createDeps({
        createRuntimeOwnershipProbe: () => ({
          createSession(input) {
            return {
              beforeExecute: async () => {
                assertExists(input.indexProbe);
                for (let i = 0; i < (outcome === "repeated-probe" ? 2 : 1); i++) {
                  await input.indexProbe({
                    sourcePath,
                    content,
                    stale: false,
                    signal: new AbortController().signal,
                  });
                }
              },
              afterStopAcknowledged: () => Promise.resolve(),
            };
          },
        }),
        executeKnowledgeIngest: () => {
          projectCalls++;
          assertEquals(indexCalls, 1);
          return Promise.resolve({ success: true, duration_ms: 1 });
        },
      }));
      const body = {
        runId,
        canonicalRunId,
        kind: "task",
        target: "task:knowledge-ingest",
        projectId,
        runtimeTargetKind: "preview_branch",
        runtimeTargetBranchId: branchId,
      };
      const token = createProjectRunEventToken({ runId, canonicalRunId, projectId });
      const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, body, {
        "x-token": "runtime-token",
        "x-veryfront-inference-token": "ownership-managed-inference",
        "x-veryfront-run-event-token": token,
      });
      await withEnv(
        { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
        () =>
          withMockFetch(async (url, init) => {
            const observed = observeFetchRequestInit(init);
            const parsed = new URL(String(url));
            const payload = requestJsonBody(init);
            if (
              parsed.pathname === `/runs/${canonicalRunId}/events` ||
              parsed.pathname === `/runs/${canonicalRunId}/embedding-contexts`
            ) {
              assertEquals(new Headers(observed.headers).get("authorization"), `Bearer ${token}`);
              const events = payload?.events as Array<Record<string, unknown>>;
              assert(Array.isArray(events));
              const event = events[0]!;
              assertEquals(
                parsed.pathname,
                `/runs/${canonicalRunId}/${
                  event.kind === "embedding" ? "embedding-contexts" : "events"
                }`,
              );
              if (event.kind === "runtime_ownership_index_probe_started") {
                seedCalls++;
                assertEquals(payload?.runtime_observations, undefined);
                assertEquals(event, {
                  type: "RUNTIME_EVENT_RECORDED",
                  runtime: "veryfront",
                  kind: "runtime_ownership_index_probe_started",
                  value: { runId },
                });
                if (outcome === "seed-refused") {
                  return Response.json({ error: "denied" }, { status: 403 });
                }
                const key = new Headers(observed.headers).get("idempotency-key")!;
                const previous = seedReceipts.get(key);
                if (previous !== undefined) {
                  return Response.json({
                    run_id: canonicalRunId,
                    latest_event_id: previous,
                    appended_count: 1,
                  });
                }
                cursor++;
                seedReceipts.set(key, cursor);
                if (outcome === "embedding-receipt-on-events") {
                  return Response.json({
                    run_id: canonicalRunId,
                    latest_event_id: cursor,
                    appended_count: 1,
                    model_call_captures: [{
                      event_id: "1",
                      project_id: projectId,
                      run_id: canonicalRunId,
                      model_call_id: "66666666-6666-4666-8666-666666666666",
                      kind: "embedding",
                      request_sha256: "a".repeat(64),
                    }],
                  });
                }
              } else if (event.kind === "embedding") {
                captureCalls++;
                expectedCursors.push(payload?.expected_previous_event_id as number);
                if (
                  outcome === "capture-refused" || payload?.expected_previous_event_id !== cursor
                ) return Response.json({ error: "cursor conflict" }, { status: 409 });
                const descriptor = readEmbeddingCallDescriptor(event.embedding);
                assertExists(descriptor);
                assertEquals(
                  descriptor.body,
                  JSON.stringify({
                    content: { parts: [{ text: "Complete current canonical body.\n" }] },
                  }),
                );
                cursor++;
                acknowledged.set(event.modelCallId as string, String(cursor));
                return Response.json({
                  run_id: canonicalRunId,
                  latest_event_id: cursor,
                  appended_count: 1,
                  model_call_captures: [{
                    event_id: String(cursor),
                    project_id: projectId,
                    run_id: canonicalRunId,
                    model_call_id: event.modelCallId,
                    ...(outcome === "legacy-capture-receipt"
                      ? {}
                      : { kind: "embedding", request_sha256: descriptor.requestSha256 }),
                  }],
                });
              } else {
                assertEquals(
                  indexCalls,
                  1,
                  "Execution entry must follow the completed ownership probe",
                );
                cursor += events.length;
              }
              return Response.json({
                run_id: canonicalRunId,
                latest_event_id: cursor,
                appended_count: events.length,
              });
            }
            if (String(url).endsWith(":embedContent")) {
              providerCalls++;
              const headers = new Headers(observed.headers);
              assertEquals(
                headers.get("x-veryfront-model-call-capture-event-id"),
                acknowledged.get(headers.get("x-veryfront-model-call-id")!),
              );
              assertEquals(acknowledged.size, 1);
              return Response.json({ embedding: { values: Array(3072).fill(0.25) } });
            }
            if (observed.method === "GET") {
              return Response.json({
                id: canonicalKnowledgeFixtureReceipt.file_id,
                version_id: canonicalKnowledgeFixtureReceipt.version_id,
                path: sourcePath,
                content,
                checksum,
              });
            }
            if (parsed.pathname.endsWith("/index")) {
              indexCalls++;
              return Response.json({
                ...canonicalKnowledgeFixtureReceipt,
                path: sourcePath,
                checksum,
                indexed_chunk_count: 1,
                model: payload?.model,
              });
            }
            if (parsed.pathname.endsWith("/knowledge/index-status")) {
              return Response.json({
                data: [{
                  path: sourcePath,
                  file_id: canonicalKnowledgeFixtureReceipt.file_id,
                  file_version_id: canonicalKnowledgeFixtureReceipt.version_id,
                  index_ready: true,
                }],
              });
            }
            throw new Error(`Unexpected ownership probe transport: ${url}`);
          }, async () => {
            const ctx = createCtx(signed.publicKeyPem);
            ctx.projectId = projectId;
            const result = await handler.handle(signed.request, ctx);
            assertExists(result.response);
            const response = await result.response.json();
            assertEquals(response.success, outcome === "success");
          }),
      );
      assertEquals(projectCalls, outcome === "success" ? 1 : 0);
      assertEquals(providerCalls, outcome === "success" || outcome === "repeated-probe" ? 1 : 0);
      assertEquals(seedCalls, outcome === "repeated-probe" ? 2 : 1);
      assertEquals(
        captureCalls,
        outcome === "seed-refused" || outcome === "embedding-receipt-on-events"
          ? 0
          : outcome === "repeated-probe"
          ? 2
          : 1,
      );
      assertEquals(
        expectedCursors,
        outcome === "seed-refused" || outcome === "embedding-receipt-on-events"
          ? []
          : outcome === "repeated-probe"
          ? [1, 1]
          : [1],
      );
    });
  }
});

describe("project observation private embedding batch isolation", () => {
  for (const invalidReceipt of ["none", "hash", "run", "project"] as const) {
    const invalidHash = invalidReceipt !== "none";
    it(`orders buffered and concurrent public events around a private ACK (invalid receipt: ${invalidReceipt})`, async () => {
      const runId = "run_embedding_observation_isolation";
      const canonicalRunId = "11111111-1111-4111-8111-111111111111";
      const projectId = "22222222-2222-4222-8222-222222222222";
      const modelCallId = "33333333-3333-4333-8333-333333333333";
      const eventToken = createProjectRunEventToken({ runId, canonicalRunId, projectId });
      const embedding = buildEmbeddingCallDescriptor(
        "google",
        "gemini-embedding-001",
        JSON.stringify({ content: { parts: [{ text: "Synthetic isolation" }] } }),
      );
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const seen: Array<{ endpoint: string; events: Array<Record<string, unknown>> }> = [];
      let cursor = 0;
      const handler = new ProjectRunExecuteHandler(createDeps({
        runTask: async () => {
          await executeLocalChild({
            agentId: "observed-embedding-isolation",
            input: "test",
            toolName: "invoke_agent",
            toolInput: {},
            execute: async (control) => {
              assertExists(control?.onEvent);
              await control.onEvent({ type: "text-delta", id: "message", delta: "early" });
              const sink = getActiveRunEventSink();
              assertExists(sink);
              const capture = Promise.resolve(sink({
                type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
                kind: "embedding",
                modelCallId,
                model: { id: embedding.model, modelProvider: embedding.provider },
                embedding,
              }));
              void capture.catch(() => entered.resolve());
              await entered.promise;
              await control.onEvent({ type: "text-delta", id: "message", delta: "late" });
              release.resolve();
              await capture;
              return { text: "done", toolCalls: 0, status: "completed" };
            },
          });
          return { success: true, result: "done", durationMs: 0 };
        },
      }));
      const signed = await signedRequest(`/api/control-plane/runs/${runId}/execute`, {
        kind: "task",
        target: "task:sync-calendar-events",
        runId,
        canonicalRunId,
        projectId,
      }, {
        "X-Veryfront-Inference-Token": "synthetic-inference",
        "x-veryfront-run-event-token": eventToken,
      });
      const ctx = createCtx(signed.publicKeyPem);
      ctx.projectId = projectId;
      const result = await withEnv(
        { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
        () =>
          withMockFetch(async (input, init) => {
            const endpoint = new URL(String(input)).pathname.split("/").at(-1)!;
            const payload = requestJsonBody(init);
            assertExists(payload);
            const events = payload.events as Array<Record<string, unknown>>;
            assert(Array.isArray(events));
            seen.push({ endpoint, events });
            const privateBatch = endpoint === "embedding-contexts";
            assertEquals(
              events.every((event) =>
                event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" && event.kind === "embedding"
              ),
              privateBatch,
            );
            if (privateBatch) {
              assertEquals(payload.expected_previous_event_id, cursor);
              entered.resolve();
              await release.promise;
            }
            cursor += events.length;
            return Response.json({
              run_id: canonicalRunId,
              latest_event_id: cursor,
              appended_count: events.length,
              ...(privateBatch
                ? {
                  model_call_captures: [{
                    event_id: "private-isolation",
                    project_id: invalidReceipt === "project"
                      ? "44444444-4444-4444-8444-444444444444"
                      : projectId,
                    run_id: invalidReceipt === "run"
                      ? "55555555-5555-4555-8555-555555555555"
                      : canonicalRunId,
                    model_call_id: modelCallId,
                    kind: "embedding",
                    request_sha256: invalidReceipt === "hash"
                      ? "f".repeat(64)
                      : embedding.requestSha256,
                  }],
                }
                : {}),
            });
          }, () => handler.handle(signed.request, ctx)),
      );
      assertExists(result.response);
      assertEquals((await result.response.json()).success, !invalidHash);
      const privateIndex = seen.findIndex((request) => request.endpoint === "embedding-contexts");
      assert(privateIndex > 0);
      const deltas = seen.flatMap((request, index) =>
        request.events.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => ({
          index,
          delta: event.delta,
        }))
      );
      assertEquals(deltas.map((value) => value.delta), invalidHash ? ["early"] : ["early", "late"]);
      assert(deltas[0]!.index < privateIndex);
      if (!invalidHash) assert(deltas[1]!.index > privateIndex);
      else assertEquals(seen.length, privateIndex + 1);
    });
  }
});

describe("workflow code steps on the run", () => {
  const canonicalRunId = "11111111-1111-4111-8111-111111111111";
  const projectId = "22222222-2222-4222-8222-222222222222";
  const isStepEvent = (event: Record<string, unknown>) =>
    event.type === "STEP_STARTED" || event.type === "STEP_FINISHED";

  async function runCodeStepWorkflow(input: {
    runId: string;
    steps: (events: Record<string, unknown>[]) => WorkflowNode[];
    refuseStepEvents?: boolean;
  }) {
    const events: Record<string, unknown>[] = [];
    let refused = 0;
    const integrationCalls: string[] = [];
    const definition = workflow({
      id: "publish",
      steps: input.steps(events),
    }).definition as unknown as WorkflowDefinition;
    const handler = new ProjectRunExecuteHandler(createDeps({
      findWorkflowById: async () => ({
        id: "publish",
        filePath: "workflows/publish.ts",
        exportName: "default",
        definition,
      }),
      createWorkflowClient: (config) => createWorkflowClient(config),
      // Result polling must yield to the event loop: a step now waits on a real write.
      sleep: () => new Promise((resolve) => setTimeout(resolve, 0)),
    }));
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${input.runId}/execute`,
      {
        runId: input.runId,
        canonicalRunId,
        kind: "workflow",
        target: "workflow:publish",
        projectId,
      },
      {
        "X-Veryfront-Inference-Token": "inference-token",
        "x-veryfront-run-event-token": createProjectRunEventToken({
          runId: input.runId,
          projectId,
          canonicalRunId,
        }),
      },
    );
    const ctx = createCtx(publicKeyPem);
    ctx.projectId = projectId;
    const result = await withEnv(
      { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      () =>
        withMockFetch((url, init) => {
          if (String(url).includes("/integration-tools/")) {
            integrationCalls.push(String(url));
            return Promise.resolve(Response.json({
              content: [],
              structuredContent: { ts: "1734300000.000100" },
            }));
          }
          assertEquals(String(url), `https://api.veryfront.com/runs/${canonicalRunId}/events`);
          const batch = requestJsonBody(init);
          assert(Array.isArray(batch?.events));
          const batchEvents = batch.events as Record<string, unknown>[];
          if (input.refuseStepEvents && batchEvents.some(isStepEvent)) {
            refused++;
            return Promise.resolve(new Response(null, { status: 500 }));
          }
          events.push(...batchEvents);
          return Promise.resolve(Response.json({
            run_id: canonicalRunId,
            latest_event_id: events.length + 1,
            appended_count: batchEvents.length,
          }));
        }, () => handler.handle(request, ctx)),
    );
    assertExists(result.response);
    return {
      response: await result.response.json(),
      steps: events.filter(isStepEvent),
      refused,
      events,
      integrationCalls,
    };
  }

  const codeStep = (id: string, execute: () => unknown) =>
    step(id, {
      tool: tool({
        id,
        description: id,
        inputSchema: defineSchema((v) => v.object({}).passthrough())(),
        execute: () => Promise.resolve(execute()),
      }),
    });

  it("records an integration call made by step code as a tool call inside its step", async () => {
    const { response, events, integrationCalls } = await runCodeStepWorkflow({
      runId: "run_workflow_code_integration_call",
      steps: () => [
        codeStep(
          "post",
          () =>
            runRemoteIntegrationTool(
              "slack__send_message",
              { channel: "C1", text: "Weekly update" },
              { authToken: "unit-integration-token" },
            ),
        ),
      ],
    });

    assertEquals(response.success, true, JSON.stringify(response));
    assertEquals(integrationCalls.length, 1);
    const recorded = events
      .filter((event) => isStepEvent(event) || String(event.type).startsWith("TOOL_CALL_"))
      .map(({ toolCallId: _id, ...event }) => event);
    assertEquals(recorded, [
      { type: "STEP_STARTED", stepId: "post", stepName: "post" },
      { type: "TOOL_CALL_START", toolCallName: "slack__send_message" },
      { type: "TOOL_CALL_ARGS", delta: '{"channel":"C1","text":"Weekly update"}' },
      { type: "TOOL_CALL_END" },
      {
        type: "TOOL_CALL_RESULT",
        content: { ts: "1734300000.000100" },
        isError: false,
      },
      { type: "STEP_FINISHED", stepId: "post", stepName: "post", status: "completed" },
    ]);
  });

  it("records each code step's start before it runs and its finish after", async () => {
    const seenByPost: unknown[] = [];
    const { response, steps } = await runCodeStepWorkflow({
      runId: "run_workflow_code_steps",
      steps: (events) => [
        codeStep("collect", () => {
          // The start is on the run before the step's own code runs.
          assertEquals(events.filter(isStepEvent), [{
            type: "STEP_STARTED",
            stepId: "collect",
            stepName: "collect",
          }]);
          return { issues: 3 };
        }),
        dependsOn(
          codeStep("post", () => {
            seenByPost.push(...events.filter(isStepEvent).map((event) => event.type));
            return { ts: "1734300000.000100" };
          }),
          "collect",
        ),
      ],
    });

    assertEquals(response.success, true, JSON.stringify(response));
    // `collect` had finished on the run before `post` started.
    assertEquals(seenByPost, ["STEP_STARTED", "STEP_FINISHED", "STEP_STARTED"]);
    assertEquals(steps, [
      { type: "STEP_STARTED", stepId: "collect", stepName: "collect" },
      { type: "STEP_FINISHED", stepId: "collect", stepName: "collect", status: "completed" },
      { type: "STEP_STARTED", stepId: "post", stepName: "post" },
      { type: "STEP_FINISHED", stepId: "post", stepName: "post", status: "completed" },
    ]);
  });

  it("finishes a failing code step with its error", async () => {
    const { response, steps } = await runCodeStepWorkflow({
      runId: "run_workflow_code_step_failure",
      steps: () => [
        codeStep("post", () => {
          throw new Error(
            "Slack refused the post: channel_not_found at https://bot:xoxb-secret@slack.example/api",
          );
        }),
      ],
    });

    assertEquals(response.success, false);
    assertEquals(JSON.stringify(steps).includes("xoxb-secret"), false);
    assertEquals(steps, [
      { type: "STEP_STARTED", stepId: "post", stepName: "post" },
      {
        type: "STEP_FINISHED",
        stepId: "post",
        stepName: "post",
        status: "failed",
        errorMessage: steps[1]?.errorMessage,
      },
    ]);
    assertStringIncludes(String(steps[1]?.errorMessage), "Slack refused the post");
  });

  it("runs the steps to their own result when step events cannot be written", async () => {
    let executed = 0;
    const { response, steps, refused } = await runCodeStepWorkflow({
      runId: "run_workflow_code_step_events_lost",
      refuseStepEvents: true,
      steps: () => [
        codeStep("collect", () => {
          executed++;
          return { issues: 3 };
        }),
        dependsOn(
          codeStep("post", () => {
            executed++;
            return { ts: "1734300000.000100" };
          }),
          "collect",
        ),
      ],
    });

    assertEquals(response.success, true, JSON.stringify(response));
    assertEquals(executed, 2);
    assertEquals(steps, []);
    // The first refusal closes the advisory lane; later step events are not retried.
    assertEquals(refused, 1);
  });
});

/** Execute a workflow run whose client reports it failed with `error`, and return the response body. */
async function executeFailedWorkflow(
  error: { message: string; code?: string },
  runId: string,
): Promise<Record<string, unknown> & { error: string }> {
  const handler = new ProjectRunExecuteHandler(createDeps({
    createWorkflowClient: () => failedWorkflowClient(error),
  }));
  const { request, publicKeyPem } = await signedRequest(
    `/api/control-plane/runs/${runId}/execute`,
    { runId, kind: "workflow", target: "workflow:publish", projectId: "proj-1" },
  );
  const result = await handler.handle(request, createCtx(publicKeyPem));
  assertExists(result.response);
  return await result.response.json();
}

function failedWorkflowClient(error: { message: string; code?: string }) {
  return {
    statePersistence: "durable" as const,
    register: () => {},
    start: (_workflowId: string, _input: unknown, options?: { runId?: string }) =>
      Promise.resolve({ runId: options?.runId ?? "workflow-run" }),
    getRun: () =>
      Promise.resolve({ status: "failed", nodeStates: {}, pendingApprovals: [], error }),
    getPendingEventWaits: () => Promise.resolve([]),
    cancel: () => Promise.resolve(),
    destroy: () => Promise.resolve(),
  };
}

/**
 * One project source tool, run once on the input given, with no model and no agent
 * (veryfront-issue-inbox#6076).
 */
describe("project run tool target", () => {
  /** A handler whose project discovers exactly `tools`, running them through the real task runner. */
  function toolHandler(tools: Record<string, Tool>): ProjectRunExecuteHandler {
    return new ProjectRunExecuteHandler(createDeps({
      ensureProjectDiscovery: async () => {
        const discovery = createEmptyDiscoveryResult();
        for (const [id, definition] of Object.entries(tools)) discovery.tools.set(id, definition);
        return discovery;
      },
      runTask: (options) => runTask(options, createInMemoryHostRuntime()),
    }));
  }

  /** Execute one tool target and return the handler's response body. */
  async function executeToolRun(
    handler: ProjectRunExecuteHandler,
    runId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      { runId, projectId: "proj-1", ...body },
    );
    const result = await handler.handle(request, createCtx(publicKeyPem));
    assertExists(result.response);
    return await result.response.json() as Record<string, unknown>;
  }

  const transferFunds = (
    execute: (input: { amount: number }) => unknown,
    approval?: ToolApproval,
  ) =>
    tool({
      id: "transfer-funds",
      description: "Move money between accounts",
      inputSchema: defineSchema((v) => v.object({ amount: v.number() }))(),
      ...(approval === undefined ? {} : { approval }),
      execute: (input: { amount: number }) => Promise.resolve(execute(input)),
    });

  it("passes only the signed run creator to durable tool calls", async () => {
    const creator = "a1562cd3-ce13-480c-aece-19c260177444";
    const handler = toolHandler({
      caller: tool({
        id: "caller",
        description: "Report the caller",
        inputSchema: defineSchema((v) => v.object({ userId: v.string() }))(),
        execute: (_input, context) => Promise.resolve({ caller: context?.userId ?? null }),
      }),
    });
    const body = {
      kind: "tool",
      target: "tool:caller",
      input: { userId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
      config: { runCreatedByUserId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
    };
    const legacy = await executeToolRun(handler, "run_no_creator", body);
    assertEquals(legacy.result, { caller: null });
    const signed = await executeToolRun(handler, "run_creator", {
      ...body,
      runCreatedByUserId: creator,
    });
    assertEquals(signed.result, { caller: creator });
  });

  it("runs the named source tool once and answers with its output", async () => {
    const calls: unknown[] = [];
    const handler = toolHandler({
      "transfer-funds": transferFunds((input) => {
        calls.push(input);
        return { transferred: input.amount };
      }),
    });
    const body = await executeToolRun(handler, "run_tool_ok", {
      kind: "tool",
      target: "tool:transfer-funds",
      input: { amount: 12 },
    });
    assertEquals(body.success, true, JSON.stringify(body));
    assertEquals(body.result, { transferred: 12 });
    assertEquals(calls, [{ amount: 12 }]);
  });

  for (const kind of ["tool", "dynamicTool"]) {
    it(`executes ${kind} with exactly one stateful input transform`, async () => {
      let parses = 0;
      const config = {
        id: "transfer",
        description: "Apply the schema transform once",
        inputSchema: defineSchema((v) =>
          v.object({ amount: v.number().transform((amount) => amount + ++parses) })
        )(),
        execute: (input: unknown) => input,
      };
      const handler = toolHandler({
        transfer: kind === "tool" ? tool(config) : dynamicTool(config),
      });
      const body = await executeToolRun(handler, "run_tool_transform", {
        kind: "tool",
        target: "tool:transfer",
        input: { amount: 10 },
      });
      assertEquals(body.success, true, JSON.stringify(body));
      assertEquals(body.result, { amount: 11 });
      assertEquals(parses, 1);
    });
  }

  it("checks a dynamic tool's JSON-only input schema before execution", async () => {
    let calls = 0;
    const handler = toolHandler({
      transfer: dynamicTool({
        id: "transfer",
        description: "Transfer funds",
        inputSchema: undefined,
        inputSchemaJson: {
          type: "object",
          properties: { amount: { type: "number" } },
          required: ["amount"],
        },
        execute: () => ++calls,
      }),
    });
    const body = await executeToolRun(handler, "run_tool_json", {
      kind: "tool",
      target: "tool:transfer",
      input: { amount: "ten" },
    });
    assertEquals(body.error_code, "INPUT_VALIDATION_FAILED");
    assertEquals(calls, 0);
  });

  it("calls a tool whose schema admits null with the null the caller supplied", async () => {
    const calls: unknown[] = [];
    const handler = toolHandler({
      "clear-desk": tool({
        id: "clear-desk",
        description: "Clear the desk",
        inputSchema: defineSchema((v) => v.object({ amount: v.number() }).nullable())(),
        execute: (input: unknown) => {
          calls.push(input);
          return { cleared: input === null };
        },
      }),
    });
    const body = await executeToolRun(handler, "run_tool_null_input", {
      kind: "tool",
      target: "tool:clear-desk",
      input: null,
    });
    assertEquals(body.success, true, JSON.stringify(body));
    assertEquals(body.result, { cleared: true });
    // Not the empty object an omitted input stands for: a supplied null is an argument.
    assertEquals(calls, [null]);
  });

  it("refuses a supplied null the tool's schema rejects, rather than substituting an object", async () => {
    let entered = 0;
    const handler = toolHandler({
      "transfer-funds": transferFunds(() => {
        entered++;
        return { transferred: 0 };
      }),
    });
    const body = await executeToolRun(handler, "run_tool_null_rejected", {
      kind: "tool",
      target: "tool:transfer-funds",
      input: null,
    });
    assertEquals(body.success, false);
    assertEquals(body.error_code, "INPUT_VALIDATION_FAILED");
    assertEquals(entered, 0);
  });

  // A permissive declaration the runner can compile is not the execute's own parser: `{}` admits
  // null and primitives that `dynamicTool` refuses. Handing the runner's result over would skip
  // that refusal and call project code with arguments a normal tool call rejects.
  for (
    const [slug, label, input] of [["null", "null", null], ["prim", "a primitive", "ten"]] as const
  ) {
    it(`keeps a permissively declared dynamic tool's own parse, refusing ${label}`, async () => {
      let entered = 0;
      const handler = toolHandler({
        transfer: dynamicTool({
          id: "transfer",
          description: "Transfer funds",
          inputSchema: {},
          execute: (received: unknown) => {
            entered++;
            return received;
          },
        }),
      });
      const body = await executeToolRun(handler, `run_tool_permissive_${slug}`, {
        kind: "tool",
        target: "tool:transfer",
        input,
      });
      assertEquals(body.success, false, JSON.stringify(body));
      assertStringIncludes(String(body.error), "input must be a non-null object");
      assertEquals(entered, 0);
    });
  }

  it("runs a permissively declared dynamic tool on the arguments it admits", async () => {
    const calls: unknown[] = [];
    const handler = toolHandler({
      transfer: dynamicTool({
        id: "transfer",
        description: "Transfer funds",
        inputSchema: {},
        execute: (received: unknown) => {
          calls.push(received);
          return { transferred: true };
        },
      }),
    });
    const body = await executeToolRun(handler, "run_tool_permissive_ok", {
      kind: "tool",
      target: "tool:transfer",
      input: { amount: 12 },
    });
    assertEquals(body.success, true, JSON.stringify(body));
    assertEquals(body.result, { transferred: true });
    assertEquals(calls, [{ amount: 12 }]);
  });

  it("rejects a dynamic tool's invalid JSON-only output", async () => {
    const handler = toolHandler({
      transfer: dynamicTool({
        id: "transfer",
        description: "Transfer funds",
        inputSchema: undefined,
        inputSchemaJson: { type: "object", properties: {} },
        outputSchemaJson: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
        },
        execute: () => ({ ok: "yes" }),
      }),
    });
    const body = await executeToolRun(handler, "run_tool_output_json", {
      kind: "tool",
      target: "tool:transfer",
      input: {},
    });
    assertEquals(body.success, false, JSON.stringify(body));
    assertExists(body.output_schema_sha256);
    assertEquals(body.error_code, "OUTPUT_VALIDATION_FAILED");
    assertEquals(body.result, undefined);
    assertEquals((body.error_detail as { errors: { path: string }[] }).errors[0]?.path, "/ok");
    assertEquals(body.schema_violation, undefined);
  });

  it("refuses input the tool's own inputSchema rejects, before the tool runs", async () => {
    let entered = 0;
    const handler = toolHandler({
      "transfer-funds": transferFunds(() => {
        entered++;
        return { transferred: 0 };
      }),
    });
    const body = await executeToolRun(handler, "run_tool_invalid", {
      kind: "tool",
      target: "tool:transfer-funds",
      input: { amount: "twelve" },
    });
    assertEquals(body.success, false);
    assertEquals(body.error_code, "INPUT_VALIDATION_FAILED");
    assertStringIncludes(String(body.error), 'Tool "transfer-funds" input failed');
    assertExists((body.error_detail as { errors?: unknown[] }).errors);
    assertEquals(entered, 0);
  });

  it("refuses a tool whose approval gates every call, and names whom it asks", async () => {
    let entered = 0;
    const handler = toolHandler({
      "transfer-funds": transferFunds(() => {
        entered++;
        return { transferred: 0 };
      }, { approvers: [{ kind: "list", name: "finance" }], quorum: 2 }),
    });
    const body = await executeToolRun(handler, "run_tool_approval", {
      kind: "tool",
      target: "tool:transfer-funds",
      input: { amount: 12 },
    });
    assertEquals(body.success, false);
    assertEquals(body.error_code, "TOOL_APPROVAL_REQUIRED");
    assertEquals(body.error_detail, {
      approval: { approvers: [{ kind: "list", name: "finance" }], quorum: 2 },
    });
    assertEquals(entered, 0);
  });

  it("checks omitted arguments as an empty object, ignoring task configuration", async () => {
    let calls = 0;
    const handler = toolHandler({ "transfer-funds": transferFunds(() => ++calls) });
    const body = await executeToolRun(handler, "run_tool_missing_input", {
      kind: "tool",
      target: "tool:transfer-funds",
      config: { amount: 12 },
    });
    assertEquals(body.error_code, "INPUT_VALIDATION_FAILED");
    assertEquals(calls, 0);
  });

  it("refuses per-call approval without invoking the policy or tool", async () => {
    const calls: string[] = [];
    const handler = toolHandler({
      guarded: tool({
        id: "guarded",
        description: "Check per-call approval",
        inputSchema: defineSchema((v) => v.object({}))(),
        approval: () => {
          calls.push("policy");
          return "not-required" as const;
        },
        execute: async () => calls.push("execute"),
      }),
    });
    const body = await executeToolRun(handler, "run_tool_policy", {
      kind: "tool",
      target: "tool:guarded",
    });
    assertEquals(body.error_code, "TOOL_APPROVAL_REQUIRED");
    assertEquals(body.error_detail, { approval: { perCall: true } });
    assertEquals(calls, []);
  });

  it("reports an expired tool deadline without entering the tool", async () => {
    let calls = 0;
    const handler = toolHandler({ "transfer-funds": transferFunds(() => ++calls) });
    const body = await executeToolRun(handler, "run_tool_deadline", {
      kind: "tool",
      target: "tool:transfer-funds",
      input: { amount: 12 },
      deadlineAt: "2000-01-01T00:00:00.000Z",
    });
    assertEquals(body.error_code, "RUN_TIMEOUT");
    assertStringIncludes(String(body.error), "Tool exceeded its execution deadline");
    assertEquals(calls, 0);
  });

  it("rejects schema capture for tools before execution", async () => {
    let calls = 0;
    const handler = toolHandler({ "transfer-funds": transferFunds(() => ++calls) });
    const body = await executeToolRun(handler, "run_tool_snapshot", {
      kind: "tool",
      target: "tool:transfer-funds",
      input: { amount: 12 },
      schema_snapshot_protocol: 1,
    });
    assertEquals(body.error, "Schema snapshot protocol is unavailable for tool runs");
    assertEquals(calls, 0);
  });

  it("acknowledges cancellation after the tool sees its abort signal and settles", async () => {
    const controller = new AbortController();
    const order: string[] = [];
    const handler = toolHandler({
      cancellable: tool({
        id: "cancellable",
        description: "Cancel this run",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async (_input, ctx) => {
          controller.abort(new Error("Run cancelled"));
          assertEquals(ctx?.signal?.aborted, true);
          order.push("settled");
        },
      }),
    });
    const signed = await signedRequest("/api/control-plane/runs/run_tool_stop/execute", {
      runId: "run_tool_stop",
      kind: "tool",
      projectId: "proj-1",
      target: "tool:cancellable",
    }, { "x-veryfront-run-stop-token": "opaque-stop-capability" });
    await withMockFetch(async () => {
      order.push("acknowledged");
      return Response.json({ acknowledged: true });
    }, () =>
      handler.handle(
        new Request(signed.request, { signal: controller.signal }),
        createCtx(signed.publicKeyPem),
      ));
    assertEquals(order, ["settled", "acknowledged"]);
  });

  it("records the tool step around execution with its own status and name", async () => {
    const runId = "run_tool_observed";
    const canonicalRunId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const events: Record<string, unknown>[] = [];
    const handler = toolHandler({
      "transfer-funds": transferFunds(() => {
        assertEquals(events.filter((e) => e.type === "STEP_STARTED").length, 1);
        assertEquals(events.some((e) => e.type === "STEP_FINISHED"), false);
        return { ok: true };
      }),
    });
    const { request, publicKeyPem } = await signedRequest(
      `/api/control-plane/runs/${runId}/execute`,
      {
        runId,
        canonicalRunId,
        projectId,
        kind: "tool",
        target: "tool:transfer-funds",
        input: { amount: 12 },
      },
      {
        "X-Veryfront-Inference-Token": "observation-fixture",
        "x-veryfront-run-event-token": createProjectRunEventToken({
          runId,
          projectId,
          canonicalRunId,
        }),
      },
    );
    const ctx = createCtx(publicKeyPem);
    ctx.projectId = projectId;
    const result = await withMockFetch(async (_url, init) => {
      const batch = requestJsonBody(init);
      assertExists(batch);
      assert(Array.isArray(batch.events));
      events.push(...batch.events);
      return Response.json({
        run_id: canonicalRunId,
        latest_event_id: events.length + 1,
        appended_count: batch.events.length,
      });
    }, () => handler.handle(request, ctx));
    assertExists(result.response);
    assertEquals((await result.response.json()).success, true);
    const steps = events.filter((e) => e.type === "STEP_STARTED" || e.type === "STEP_FINISHED");
    assertEquals(steps.map((e) => [e.type, e.stepName]), [["STEP_STARTED", "tool"], [
      "STEP_FINISHED",
      "tool",
    ]]);
    assertEquals(steps[1]?.status, "completed");
  });

  it("reports a tool that throws as a failed run", async () => {
    const handler = toolHandler({
      "transfer-funds": transferFunds(() => {
        throw new Error("Ledger refused the transfer");
      }),
    });
    const body = await executeToolRun(handler, "run_tool_threw", {
      kind: "tool",
      target: "tool:transfer-funds",
      input: { amount: 12 },
    });
    assertEquals(body.success, false);
    assertStringIncludes(String(body.error), "Ledger refused the transfer");
  });

  it("answers for an unknown tool, and for another agent's owned tool, that it does not exist", async () => {
    const owned = transferFunds(() => ({ transferred: 0 }));
    owned.ownerAgentId = "desk-agent";
    const handler = toolHandler({ "transfer-funds": owned });
    for (const target of ["tool:missing", "tool:transfer-funds"]) {
      const body = await executeToolRun(handler, "run_tool_absent", {
        kind: "tool",
        target,
        input: { amount: 12 },
      });
      assertEquals(body.success, false);
      assertStringIncludes(String(body.error), "Tool not found");
    }
  });

  it("refuses a tool run whose target names no tool", async () => {
    const handler = toolHandler({ "transfer-funds": transferFunds(() => ({ transferred: 0 })) });
    const { request, publicKeyPem } = await signedRequest(
      "/api/control-plane/runs/run_tool_prefix/execute",
      {
        runId: "run_tool_prefix",
        projectId: "proj-1",
        kind: "tool",
        target: "task:transfer-funds",
      },
    );
    const result = await handler.handle(request, createCtx(publicKeyPem));
    assertExists(result.response);
    assertEquals(result.response.status, 400);
    assertEquals(await result.response.json(), { error: "Invalid tool target" });
  });
});
