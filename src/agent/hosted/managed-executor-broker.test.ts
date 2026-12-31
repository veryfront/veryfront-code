import { registerHostedToolApprovalCapability } from "./tool-approval-capability.ts";
import {
  hasTrustedHostToolProvenance,
  markTrustedHostToolProvenance,
} from "#veryfront/tool/host-tool-provenance.ts";
import { createTrustedManagedExecutorBroker } from "../service/trusted-managed-broker.ts";
import {
  type ExecutorRuntimeInstall,
  getExecutorRuntimeInstallSchema,
  parseExecutorInstallation,
} from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import "#veryfront/schemas/_test-setup.ts";
const canonicalTestRunId = "11111111-1111-4111-8111-111111111111";
const terminalTestToken = `header.${
  btoa(
    JSON.stringify({
      runId: "run-1",
      canonicalRunId: canonicalTestRunId,
      tokenUse: "run_event_writer",
      writerPurpose: "current_run_terminal",
      dispatchNonce: "test-generation",
    }),
  )
}.signature`;
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  type AdmitExecutorToolCall,
  bindToolCallAdmissionOwner,
} from "#veryfront/runtime/tool-call-admission-dispatch.ts";
import { createExecutorChannel, type ExecutorOperation } from "../executor/channel.ts";
import type { ModelRuntime, ModelRuntimeCallOptions } from "#veryfront/provider/types.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import type { HostedExecutorSessionOptions } from "#veryfront/agent/hosted/executor-session.ts";
import type { HostedExecutorAllocation } from "#veryfront/agent/hosted/executor-session-schema.ts";
import type { ExecutorNodeTransport } from "#veryfront/agent/hosted/executor-node-transport.ts";
import {
  createManagedExecutorBroker,
  type ManagedExecutorStartInput,
} from "#veryfront/agent/hosted/managed-executor-broker.ts";
import { getExecutorRuntimePrepareResultSchema } from "#veryfront/agent/hosted/executor-runtime-prepare-schema.ts";
import { readExecutorInitialCheckpoints } from "#veryfront/agent/hosted/executor-checkpoint-state.ts";
import { executorStateOperations } from "#veryfront/agent/hosted/executor-state-schema.ts";
import { createManagedBrokerPersistence } from "#veryfront/agent/hosted/managed-broker-persistence.ts";
import { FakeTime } from "#std/testing/time";
import { agent } from "#veryfront/agent/factory.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import { createExecutorRuntimeInstallation } from "#veryfront/agent/hosted/executor-runtime-install.ts";
import { createExecutorRuntimeFacades } from "#veryfront/agent/hosted/executor-runtime-facades.ts";
import { createExecutorDiscovery } from "#veryfront/agent/hosted/executor-discovery.ts";
import { createExecutorRuntimePreparation } from "#veryfront/agent/hosted/executor-runtime-prepare.ts";
import { createExecutorProjectToolRuntime } from "#veryfront/agent/hosted/executor-project-runtime.ts";
import { tool } from "#veryfront/tool/factory.ts";
import { role } from "#veryfront/tool/approval.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import type { Tool, ToolExecutionContext } from "#veryfront/tool/types.ts";
import { createTrustedManagedRuntime } from "#veryfront/agent/hosted/trusted-managed-runtime.ts";
import type { ExecutorBinding } from "#veryfront/agent/executor/protocol.ts";
import { ExecutorAgentError } from "#veryfront/agent/hosted/executor-agent-schema.ts";
import { __runWithOutboundFetchTransportForTests } from "#veryfront/security/http/outbound-fetch.ts";
import { createRuntimeLoadSkillTool } from "#veryfront/agent/runtime/load-skill-tool.ts";
import { prepareHostedChatRuntimeMessages } from "#veryfront/agent/hosted/chat-preparation.ts";
import { isToolResultPart } from "#veryfront/agent/runtime/tool-result-part.ts";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import type { ChatUiMessage } from "#veryfront/chat/types.ts";
import type { AgentRuntimeMessage } from "#veryfront/agent/runtime/message-adapter.ts";
import { bindToolResultSequence } from "#veryfront/runtime/tool-result-sequence.ts";
import { getManagedToolResultFence } from "./managed-tool-result-fence.ts";

const modelId = "veryfront-cloud/openai/synthetic";
const owner = { scopeKind: "project" as const, projectId: "11111111-1111-4111-8111-111111111111" };
const source = { type: "release" as const, releaseId: "release-test" };
const image = `registry.example.test/executor@sha256:${"a".repeat(64)}`;
const realSetTimeout = globalThis.setTimeout;
const realDelay = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms));
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function runWithKnowledgeApiTransport<T>(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  callback: () => Promise<T>,
): Promise<T> {
  return __runWithOutboundFetchTransportForTests(
    {
      fetch: handler,
      pinnedFetch: (url, _addresses, init) => handler(url, init),
      resolveHost: () => Promise.resolve(["192.0.2.1"]),
    },
    callback,
    { allowedResolvedAddresses: ["192.0.2.1"] },
  );
}

function runtimeModel(): ModelRuntime {
  return {
    specificationVersion: "v2",
    provider: "veryfront-cloud",
    modelId: "synthetic",
    doGenerate: () => Promise.resolve({ content: [], finishReason: "stop", usage: {} }),
    doStream: () =>
      Promise.resolve({
        stream: new ReadableStream({
          start(c) {
            c.close();
          },
        }),
      }),
  };
}

function fixture(
  options: {
    owner?: HostedExecutorSessionOptions["request"]["owner"];
    executionProfile?: "project-tools";
    completeStream?: boolean;
    skipModelRequest?: boolean;
    runtimeObservationStepId?: string;
    agentId?: string;
    prepareFailure?: boolean;
    prepareModelId?: string;
    brokerReadWait?: boolean;
    initialCheckpoint?: boolean;
    allocationLifetimeMs?: number;
    hardDeadlineMs?: number;
    onStream?: (input: {
      peer: ReturnType<typeof createExecutorChannel>;
      value: JsonValue;
      installed: ExecutorRuntimeInstall;
    }) => Promise<void>;
  } = {},
) {
  const now = Date.now();
  const fixtureOwner = options.owner ?? owner;
  const request = {
    allocationId: crypto.randomUUID(),
    invocationId: crypto.randomUUID(),
    owner: fixtureOwner,
    source,
    ...(options.executionProfile ? { executionProfile: options.executionProfile } : {}),
    requestedAt: now,
    prepareDeadlineAt: now + 10_000,
    hardDeadlineAt: now + (options.hardDeadlineMs ?? 60_000),
  };
  const calls: string[] = [];
  const streamInputs: JsonValue[] = [];
  let peer: ReturnType<typeof createExecutorChannel> | undefined;
  let generation = 0;
  let preparationDenied = false;
  let executionAllowed = false;
  let installed: ExecutorRuntimeInstall | undefined;
  let initialCheckpointRead = false;
  const preparation = new AbortController();
  const prepareEntered = Promise.withResolvers<void>();
  const prepareRelease = Promise.withResolvers<void>();
  const allocator: HostedExecutorSessionOptions["allocator"] = {
    allocate() {
      calls.push("allocate");
      generation = 1;
      return Promise.resolve(allocation("ready"));
    },
    observe() {
      calls.push("observe");
      return Promise.resolve(allocation("ready"));
    },
    renew() {
      calls.push("renew");
      return Promise.resolve(allocation("ready"));
    },
    release(_binding, reason) {
      calls.push(`release:${reason}`);
      return Promise.resolve(allocation("released", reason));
    },
  };
  function allocation(
    phase: "ready" | "released",
    reason?: "completed" | "canceled",
  ): HostedExecutorAllocation {
    return {
      binding: {
        allocationId: request.allocationId,
        invocationId: request.invocationId,
        owner: fixtureOwner,
        source,
        ...(options.executionProfile ? { executionProfile: options.executionProfile } : {}),
        generation,
        brokerInstanceId: "broker-test",
      },
      phase,
      expiresAt: now + (options.allocationLifetimeMs ?? 30_000),
      ...(reason ? { reason } : {}),
      ...(phase === "ready"
        ? {
          endpoint: {
            address: "192.0.2.10",
            port: 8081,
            podUid: "pod-test",
            nodeName: "node-test",
            image,
            channelAuthenticated: false,
          },
        }
        : {}),
    };
  }
  const session: ManagedExecutorStartInput["session"] = {
    request,
    expectedBrokerInstanceId: "broker-test",
    expectedImage: image,
    allocator,
    preparationSignal: preparation.signal,
    pollIntervalMs: 1_000,
    requestTimeoutMs: 1_000,
    cleanupTimeoutMs: 50,
    connectTransport(input): Promise<ExecutorNodeTransport> {
      calls.push("connect");
      const outbound = new TransformStream<Uint8Array, Uint8Array>();
      const inbound = new TransformStream<Uint8Array, Uint8Array>();
      const operations = new Map<string, ExecutorOperation>([
        ["runtime.install", {
          mode: "unary",
          async handle(value) {
            installed = parseExecutorInstallation(getExecutorRuntimeInstallSchema(), value);
            calls.push("install");
            try {
              await peer!.request("model.generate", { modelId, options: { prompt: [] } });
            } catch {
              preparationDenied = true;
            }
            if (options.initialCheckpoint) {
              const state = await readExecutorInitialCheckpoints({
                channel: peer!,
                capabilityIds: { toolExposureCheckpoint: "tool-checkpoint" },
              });
              initialCheckpointRead = state.initialToolExposureCheckpoint?.loadedToolNames[0] ===
                "search";
            }
            return { installed: true };
          },
        }],
        ["agent.describe", {
          mode: "unary",
          handle() {
            calls.push("describe");
            return {
              ok: true,
              value: {
                source,
                definition: {
                  id: options.agentId ?? "coder",
                  name: "Coder",
                  description: "Codes",
                  instructions: "Work",
                },
              },
            };
          },
        }],
        ["runtime.prepare", {
          mode: "unary",
          async handle(): Promise<JsonValue> {
            calls.push("prepare");
            if (options.brokerReadWait) {
              await peer!.request(executorStateOperations.latestConversationUserText, {
                capabilityId: "conversation-text",
              });
            }
            if (options.prepareFailure) {
              return { ok: false, code: "EXECUTOR_RUNTIME_PREPARATION_FAILED" };
            }
            return {
              ok: true,
              value: {
                preparedRuntimeHandle: "prepared-1",
                runtimeKind: "framework",
                modelId: options.prepareModelId ?? modelId,
              },
            };
          },
        }],
        ["agent.stream", {
          mode: "stream",
          async *handle(value): AsyncGenerator<JsonValue> {
            calls.push("stream");
            streamInputs.push(value);
            await options.onStream?.({ peer: peer!, value, installed: installed! });
            const sequenced = value && typeof value === "object" && !Array.isArray(value) &&
              value.runtimeObservations === true;
            if (!options.skipModelRequest) {
              await peer!.request("model.generate", {
                modelId,
                options: {
                  prompt: [],
                  maxOutputTokens: installed!.grant.models[0]!.maxOutputTokens,
                },
                ...(sequenced && typeof value.privateToolResultSessionId === "string"
                  ? {
                    privateToolResultSequence: {
                      sessionId: value.privateToolResultSessionId,
                      ordinal: 0,
                    },
                  }
                  : {}),
              });
            }
            executionAllowed = true;
            yield { type: "ready" };
            if (options.completeStream) {
              if (
                options.runtimeObservationStepId && value && typeof value === "object" &&
                !Array.isArray(value) && value.runtimeObservations === true
              ) {
                yield {
                  type: "event",
                  event: {
                    type: "step-start",
                    privateRuntimeObservation: {
                      version: 1,
                      kind: "step_started",
                      stepId: options.runtimeObservationStepId,
                    },
                  },
                };
              }
              yield { type: "event", event: { type: "message-finish" } };
              yield { type: "complete" };
              return;
            }
            await new Promise(() => {});
          },
        }],
      ]);
      peer = createExecutorChannel({
        binding: input.binding,
        transport: { readable: outbound.readable, writable: inbound.writable },
        operations,
      });
      return Promise.resolve({
        readable: inbound.readable,
        writable: outbound.writable,
        close() {
          peer?.close();
        },
      });
    },
  };
  const installation: ManagedExecutorStartInput["installation"] = {
    version: 1,
    owner: fixtureOwner,
    source,
    root: "project",
    grant: {
      agentId: "coder",
      defaultModelId: modelId,
      maxSteps: 5,
      models: [{ id: modelId, maxOutputTokens: 100, providerToolNames: [] }],
      allowedToolNames: [],
      hostToolFacadeIds: [],
      remoteToolSourceIds: [],
      execution: { kind: "ephemeral", projectId: null },
    },
    capabilities: { persistence: {} },
  };
  const input: ManagedExecutorStartInput = {
    session,
    installation,
    prepare: { agentId: "coder" },
    model: {
      resolver: (id) => id === modelId ? runtimeModel() : undefined,
      grant: {
        maxCalls: 4,
        maxConcurrentCalls: 1,
        models: new Map([[modelId, { maxOutputTokens: 100, providerTools: [] }]]),
      },
    },
    tools: { catalog: new Map(), sources: new Map(), maxCalls: 4, maxConcurrent: 1 },
    persistence: {},
    state: {},
  };
  if (options.initialCheckpoint) {
    installation.capabilities.persistence.toolExposureCheckpoint = "tool-checkpoint";
    input.persistence = {
      initialToolExposureCheckpoint: { version: 2, loadedToolNames: ["search"] },
      persistToolExposureCheckpoint: () => Promise.resolve(),
    };
  }
  if (options.brokerReadWait) {
    installation.capabilities.conversationUserText = "conversation-text";
    input.state = {
      latestConversationUserText: async () => {
        prepareEntered.resolve();
        await prepareRelease.promise;
        return "late text";
      },
    };
  }
  return {
    calls,
    streamInputs,
    input,
    preparation,
    prepareEntered: prepareEntered.promise,
    releasePrepare: prepareRelease.resolve,
    get installed() {
      return installed;
    },
    get peer() {
      return peer;
    },
    get preparationDenied() {
      return preparationDenied;
    },
    get executionAllowed() {
      return executionAllowed;
    },
    get initialCheckpointRead() {
      return initialCheckpointRead;
    },
  };
}

function configureCanonical(
  input: ManagedExecutorStartInput,
  runEventSink: NonNullable<ManagedExecutorStartInput["model"]["runEventSink"]>,
  bindSessionOwnedWork?: ManagedExecutorStartInput["bindSessionOwnedWork"],
): void {
  input.installation.grant.execution = {
    kind: "canonical",
    projectId: null,
    conversationId: "conversation-1",
    runId: "run-1",
    messageId: "message-1",
    providerReplay: "disabled",
  };
  input.installation.capabilities.persistence = {
    publishParentRunEvents: "parent-events",
    toolExposureCheckpoint: "tool-checkpoint",
  };
  input.persistence = {
    publishParentRunEvents: () => Promise.resolve(),
    persistToolExposureCheckpoint: () => Promise.resolve(),
  };
  input.model.runEventSink = runEventSink;
  if (bindSessionOwnedWork) input.bindSessionOwnedWork = bindSessionOwnedWork;
}

const historySkillBody = {
  skillId: "review",
  instructions: "# Review\nUse the checklist before answering.",
  references: ["references/checklist.md"],
  scripts: [],
};

function persistedLoadSkillHistory(): ChatUiMessage[] {
  const messages: ChatUiMessage[] = [{
    id: "stored-load-skill",
    role: "assistant",
    parts: [{
      type: "dynamic-tool",
      toolName: "veryfront__load_skill",
      toolCallId: "stored-load-call",
      state: "output-available",
      input: { load: { skillId: "review" } },
      output: historySkillBody,
    }],
  }];
  return JSON.parse(JSON.stringify(messages));
}

async function preparePersistedLoadSkillHistory(trusted: boolean): Promise<AgentRuntimeMessage[]> {
  return await prepareHostedChatRuntimeMessages(
    persistedLoadSkillHistory(),
    trusted ? { trustedHostedHistoryMessageIds: ["stored-load-skill"] } : {},
  );
}

function stripHostedHistoryTransportMetadata(
  messages: readonly (AgentRuntimeMessage & { metadata?: unknown })[],
): AgentRuntimeMessage[] {
  return messages.map(({ metadata: _metadata, ...message }) => message);
}

function promptFromPreparedLoadSkillHistory(messages: readonly AgentRuntimeMessage[]): JsonValue {
  for (const message of messages) {
    if (message.role !== "tool") continue;
    for (const part of message.parts) {
      if (!isToolResultPart(part) || part.toolCallId !== "stored-load-call") continue;
      const snapshot = snapshotBoundedJsonValue(part.result);
      if (!snapshot.success) return [];
      return [{
        role: "tool",
        content: [{
          type: "tool-result",
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          output: { type: "json", value: snapshot.value },
        }],
      }];
    }
  }
  return [];
}

function configureLoadSkillHostFacade(f: ReturnType<typeof fixture>): void {
  const loadSkill = createRuntimeLoadSkillTool({
    context: { projectId: null, authToken: "test-token", branchId: null },
    skillsDir: "/skills",
    projectSkillLoader: {
      listProjectSkillReferences: () => Promise.resolve(["references/checklist.md"]),
      loadProjectSkill: (_context, skillId) =>
        Promise.resolve(skillId === "review" ? historySkillBody : null),
      loadProjectSkillReference: () => Promise.resolve("Detailed checklist content"),
    },
    builtinStore: {
      readSkill: () => Promise.resolve(null),
      readReferenceFile: () => Promise.resolve(null),
      listReferences: () => Promise.resolve([]),
    },
  });
  f.input.installation.grant.allowedToolNames = ["load_skill"];
  f.input.installation.grant.hostToolFacadeIds = ["skills"];
  f.input.tools.catalog = new Map([["load_skill", {}]]);
  f.input.tools.sources = new Map([["skills", {
    source: {
      id: "skills",
      listTools: () =>
        Promise.resolve([{ name: "load_skill", description: "Load a skill", parameters: {} }]),
      executeTool: (_name, args, context) => loadSkill.execute!(args, context),
    },
    allowedToolNames: new Set(["load_skill"]),
    context: {},
  }]]);
}

async function readManagedLoadSkillReference(input: {
  trustedHistory: boolean;
  file?: string;
}): Promise<{ result: { error?: string; content?: string }; prompts: JsonValue[] }> {
  const messages = await preparePersistedLoadSkillHistory(input.trustedHistory);
  const prompts: JsonValue[] = [];
  const f = fixture({
    owner: { scopeKind: "global", serviceName: "global-test-service" },
    completeStream: true,
    skipModelRequest: true,
    async onStream({ peer, installed }) {
      const facades = await createExecutorRuntimeFacades({
        input: installed,
        channel: peer,
        signal: peer.signal,
      });
      try {
        const loadSkill = facades.hostTools.get("skills")?.load_skill;
        if (!loadSkill?.execute) throw new Error("Missing managed load_skill host facade");
        const prompt = promptFromPreparedLoadSkillHistory(messages);
        await peer.request("model.generate", {
          modelId,
          options: {
            prompt,
            maxOutputTokens: installed.grant.models[0]!.maxOutputTokens,
          },
        });
        const result = await loadSkill.execute(
          { reference: { skillId: "review", file: input.file ?? "references/checklist.md" } },
          { toolCallId: "reference-call" },
        );
        referenceResult = result;
      } finally {
        await facades.cleanup();
      }
    },
  });
  let referenceResult: unknown;
  configureLoadSkillHostFacade(f);
  f.input.model.resolver = () => {
    const observedModel: ModelRuntime<ModelRuntimeCallOptions> = {
      ...runtimeModel(),
      doGenerate(options) {
        const snapshot = snapshotBoundedJsonValue(options.prompt);
        if (snapshot.success) prompts.push(snapshot.value);
        return Promise.resolve({ content: [], finishReason: "stop", usage: {} });
      },
    };
    return observedModel;
  };
  const broker = createManagedExecutorBroker({ maxActive: 1 });
  let runtime: Awaited<ReturnType<typeof broker.start>> | undefined;
  try {
    runtime = await broker.start(f.input);
    runtime.accept({ kind: "execution" });
    const stream = await runtime.agent.stream({
      messages: stripHostedHistoryTransportMetadata(messages),
      abortSignal: new AbortController().signal,
    });
    await Array.fromAsync(stream.toUIMessageStream());
  } finally {
    await runtime?.close("completed");
    await broker.shutdown();
    await broker.settled;
  }
  return { result: readReferenceResult(referenceResult), prompts };
}

function readReferenceResult(value: unknown): { error?: string; content?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Missing managed load_skill reference result");
  }
  const error = "error" in value && typeof value.error === "string" ? value.error : undefined;
  const content = "content" in value && typeof value.content === "string"
    ? value.content
    : undefined;
  return { ...(error ? { error } : {}), ...(content ? { content } : {}) };
}

function observationPersistence(projectId = owner.projectId, observe = true) {
  const bodies: Record<string, unknown>[] = [];
  let cursor = 0;
  const persistence = createManagedBrokerPersistence({
    apiUrl: "https://api.example.test",
    runEventToken: "run-event-token",
    completionAuthToken: "completion-token",
    terminalAuthToken: terminalTestToken,
    run: {
      runId: "run-1",
      conversationId: "00000000-0000-4000-8000-000000000001",
      messageId: "00000000-0000-4000-8000-000000000002",
      latestEventId: 0,
      latestExternalEventSequence: 0,
      waitingToolCallId: null,
      waitingToolName: null,
      status: "running",
      streamProtocolVersion: 2,
    },
    modelId,
    resolveProvider: () => "provider",
    ...(observe ? { runtimeObservations: { projectId: projectId } } : {}),
    fetch: async (_input, init) => {
      const body = await new Request(_input, init).json();
      bodies.push(body);
      cursor += body.events.length;
      return Response.json({
        run_id: canonicalTestRunId,
        latest_event_id: cursor,
        latest_external_event_sequence: cursor,
        appended_count: body.events.length,
        model_call_captures: body.events.flatMap((event: Record<string, unknown>) =>
          event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED"
            ? [{
              event_id: String(cursor),
              model_call_id: event.modelCallId,
              run_id: canonicalTestRunId,
              project_id: projectId,
            }]
            : []
        ),
      });
    },
  });
  return { persistence, bodies };
}

describe("managed executor broker", () => {
  it("continues managed remote skill references only after trusted server history reaches a provider prompt", async () => {
    const trusted = await readManagedLoadSkillReference({ trustedHistory: true });
    assertEquals(trusted.result.content, "Detailed checklist content");
    assertStringIncludes(JSON.stringify(trusted.prompts), "# Review");
    assertStringIncludes(JSON.stringify(trusted.prompts), "references/checklist.md");

    const wrongFile = await readManagedLoadSkillReference({
      trustedHistory: true,
      file: "references/other.md",
    });
    assertEquals(wrongFile.result.content, undefined);
    assertStringIncludes(
      wrongFile.result.error ?? "",
      'Reference file not advertised by loaded skill "review"',
    );

    const untrusted = await readManagedLoadSkillReference({ trustedHistory: false });
    assertEquals(untrusted.result.content, undefined);
    assertStringIncludes(
      untrusted.result.error ?? "",
      'Reference files for skill "review" are unavailable until its instructions have been read.',
    );
  });
  it("accepts historical tool results in the first model context without waiting for a new output chunk", async () => {
    const { persistence, bodies } = observationPersistence();
    persistence.bindSessionOwnedWork((operation) => operation());
    try {
      await persistence.modelRunEventSink({
        type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
        modelCallId: "11111111-1111-4111-8111-111111111112",
        messages: [{
          role: "tool",
          content: [{
            type: "tool-result",
            toolCallId: "historical-call",
            toolName: "reader",
            output: { type: "json", value: { old: true } },
          }],
        }],
      });
      assertEquals(bodies.length, 1);
      assertEquals(
        Array.isArray(bodies[0]?.events) &&
          bodies[0].events.some((event) =>
            typeof event === "object" && event !== null && "type" in event &&
            event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED"
          ),
        true,
      );
    } finally {
      await persistence.cleanup();
    }
  });

  it("queues a tool result before the next model call that contains it when the model RPC overtakes streamed output", async () => {
    const { persistence, bodies } = observationPersistence();
    persistence.bindSessionOwnedWork((operation) => operation());
    const toolCallId = "previous-tool-result";
    const fence = getManagedToolResultFence(persistence.modelRunEventSink);
    assert(fence);
    const sequence = { sessionId: fence.beginSession(), ordinal: 1 };
    try {
      await fence.waitBeforeContext(
        { sessionId: sequence.sessionId, ordinal: 0 },
        new AbortController().signal,
        Date.now() + 1_000,
      );
      await persistence.modelRunEventSink({
        type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
        modelCallId: "11111111-1111-4111-8111-111111111112",
        messages: [{ role: "user", content: [{ type: "text", text: "Read the local note" }] }],
      });
      await persistence.output.write({ type: "tool-input-start", toolCallId, toolName: "reader" });
      await persistence.output.write({
        type: "tool-input-available",
        toolCallId,
        toolName: "reader",
        input: { note: "local" },
      });
      // The executor can request the next model call while its preceding UI
      // result is still waiting in the streamed output channel.
      const capture = fence.waitBeforeContext(
        sequence,
        new AbortController().signal,
        Date.now() + 1_000,
      ).then(() =>
        persistence.modelRunEventSink({
          type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
          modelCallId: "22222222-2222-4222-8222-222222222222",
          messages: [
            {
              role: "assistant",
              content: [{
                type: "tool-call",
                toolCallId,
                toolName: "reader",
                input: { note: "local" },
              }],
            },
            {
              role: "tool",
              content: [{
                type: "tool-result",
                toolCallId,
                toolName: "reader",
                output: { type: "json", value: { ok: true } },
              }],
            },
          ],
        })
      );
      const result = {
        type: "tool-output-available",
        toolCallId,
        output: { ok: true },
      } as const;
      bindToolResultSequence(result, sequence);
      const write = persistence.output.write(result);
      await Promise.all([capture, write]);

      const eventTypes = bodies.flatMap((body) =>
        Array.isArray(body.events)
          ? body.events.flatMap((event) =>
            typeof event === "object" && event !== null && "type" in event &&
              typeof event.type === "string"
              ? [event.type]
              : []
          )
          : []
      );
      assertEquals(eventTypes.includes("TOOL_CALL_RESULT"), true);
      assertEquals(
        eventTypes.filter((type) => type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED").length,
        2,
      );
      assertEquals(
        eventTypes.indexOf("TOOL_CALL_RESULT") <
          eventTypes.lastIndexOf("AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED"),
        true,
        "the prior tool result must precede the model context in the durable event stream",
      );
    } finally {
      await persistence.cleanup();
    }
  });

  for (const observe of [true, false]) {
    it(`sends the persisted run's canonical id to the executor (runtime observations: ${observe})`, async () => {
      // Without exact capture no model call is persisted; only the stream request matters.
      const f = fixture({ completeStream: true, skipModelRequest: !observe });
      const { persistence } = observationPersistence(owner.projectId, observe);
      configureCanonical(f.input, persistence.modelRunEventSink, persistence.bindSessionOwnedWork);
      f.input.installation.grant.execution = {
        kind: "canonical",
        projectId: owner.projectId,
        conversationId: "00000000-0000-4000-8000-000000000001",
        runId: "run-1",
        messageId: "00000000-0000-4000-8000-000000000002",
        providerReplay: "disabled",
      };
      if (observe) f.input.model.modelCallCaptureReceipts = true;
      f.input.installation.capabilities.projectSteering = "steering";
      f.input.state.prepareProjectSteering = ({ definition }) =>
        Promise.resolve({ agent: definition });
      f.input.state.refreshProjectSteering = () => "Work";
      const broker = createManagedExecutorBroker({ maxActive: 1 });
      let runtime: Awaited<ReturnType<typeof broker.start>> | undefined;
      try {
        runtime = await broker.start(f.input);
        runtime.accept({ kind: "execution" });
        const stream = await runtime.agent.stream({
          messages: [],
          abortSignal: new AbortController().signal,
        });
        await Array.fromAsync(stream.toUIMessageStream());
        const request = f.streamInputs.at(-1);
        assert(request && typeof request === "object" && !Array.isArray(request));
        assertEquals(request.canonicalRunId, canonicalTestRunId);
      } finally {
        await runtime?.close("completed");
        await broker.shutdown();
        await broker.settled;
        await persistence.cleanup();
      }
    });
  }

  it("enables the producer from an exact runtime-observation persistence sink", async () => {
    const stepId = "22222222-2222-4222-8222-222222222222";
    const f = fixture({ completeStream: true, runtimeObservationStepId: stepId });
    const { persistence, bodies } = observationPersistence();
    configureCanonical(f.input, persistence.modelRunEventSink, persistence.bindSessionOwnedWork);
    f.input.model.modelCallCaptureReceipts = true;
    f.input.installation.grant.execution = {
      kind: "canonical",
      projectId: owner.projectId,
      conversationId: "00000000-0000-4000-8000-000000000001",
      runId: "run-1",
      messageId: "00000000-0000-4000-8000-000000000002",
      providerReplay: "disabled",
    };
    f.input.installation.capabilities.projectSteering = "steering";
    f.input.state.prepareProjectSteering = ({ definition }) =>
      Promise.resolve({ agent: definition });
    f.input.state.refreshProjectSteering = () => "Work";
    const broker = createManagedExecutorBroker({ maxActive: 1 });
    let runtime: Awaited<ReturnType<typeof broker.start>> | undefined;
    try {
      runtime = await broker.start(f.input);
      runtime.accept({ kind: "execution" });
      const stream = await runtime.agent.stream({
        messages: [],
        abortSignal: new AbortController().signal,
      });
      const chunks = await Array.fromAsync(stream.toUIMessageStream());
      const request = f.streamInputs.at(-1);
      assert(request && typeof request === "object" && !Array.isArray(request));
      assertEquals(request.runtimeObservations, true);
      for (const chunk of chunks) await persistence.output.write(chunk);
      assertEquals(
        bodies.some((body) => JSON.stringify(body.runtime_observations ?? {}).includes(stepId)),
        true,
      );
      assertEquals(JSON.stringify(chunks).includes(stepId), false);
    } finally {
      await runtime?.close("completed");
      await broker.shutdown();
      await broker.settled;
      await persistence.cleanup();
    }
  });

  for (const mismatch of ["run", "project", "projectless", "ephemeral"] as const) {
    it(`rejects a runtime observation writer with a mismatched ${mismatch} grant before allocation`, async () => {
      const otherProjectId = "44444444-4444-4444-8444-444444444444";
      const fixtureProjectId = mismatch === "project" ? otherProjectId : owner.projectId;
      const f = fixture({ owner: { scopeKind: "project", projectId: fixtureProjectId } });
      const { persistence } = observationPersistence();
      configureCanonical(f.input, persistence.modelRunEventSink, persistence.bindSessionOwnedWork);
      f.input.installation.capabilities.projectSteering = "steering";
      f.input.state.prepareProjectSteering = ({ definition }) =>
        Promise.resolve({ agent: definition });
      f.input.state.refreshProjectSteering = () => "Work";
      f.input.installation.grant.execution = mismatch === "ephemeral"
        ? { kind: "ephemeral", projectId: null }
        : {
          kind: "canonical",
          runId: mismatch === "run" ? "another-run" : "run-1",
          projectId: mismatch === "projectless" ? null : fixtureProjectId,
          conversationId: "conversation-1",
          messageId: "message-1",
          providerReplay: "disabled",
        };
      const broker = createManagedExecutorBroker({ maxActive: 1 });
      let runtime: Awaited<ReturnType<typeof broker.start>> | undefined;
      try {
        await assertRejects(
          async () => {
            runtime = await broker.start(f.input);
          },
          TypeError,
          "Runtime observation writer does not match its execution grant",
        );
        assertEquals(f.calls, []);
      } finally {
        await runtime?.close();
        await broker.shutdown();
        await broker.settled;
        await persistence.cleanup();
      }
    });
  }

  for (const forged of [false, true]) {
    it(`ignores public observation flags on an unbound sink (forged scope ${forged})`, async () => {
      const f = fixture({ completeStream: true, skipModelRequest: true });
      const sink = () => Promise.resolve();
      if (forged) {
        Object.assign(sink, {
          runtimeObservationScope: {
            runId: "run-1",
            canonicalRunId: canonicalTestRunId,
            projectId: owner.projectId,
          },
        });
      }
      configureCanonical(f.input, sink, () => {});
      Object.assign(f.input, { runtimeObservations: true });
      const broker = createManagedExecutorBroker({ maxActive: 1 });
      let runtime: Awaited<ReturnType<typeof broker.start>> | undefined;
      try {
        runtime = await broker.start(f.input);
        runtime.accept({ kind: "execution" });
        const stream = await runtime.agent.stream({
          messages: [],
          abortSignal: new AbortController().signal,
          runtimeObservations: true,
        });
        await Array.fromAsync(stream.toUIMessageStream());
        const request = f.streamInputs.at(-1);
        assert(request && typeof request === "object" && !Array.isArray(request));
        assertEquals(request.runtimeObservations, undefined);
      } finally {
        await runtime?.close("completed");
        await broker.shutdown();
        await broker.settled;
      }
    });
  }

  it("executes an owned host tool under its canonical identity after short selection", async () => {
    const f = fixture();
    const model = scriptedModel([
      { toolCalls: [{ id: "call", name: "veryfront__owned-paper", input: {} }] },
      { text: "Complete" },
    ], { only: "stream", modelId: "synthetic", provider: "openai" });
    const executions: string[] = [];
    f.input.model.resolver = () => model;
    f.input.installation.grant.allowedToolNames = ["fetch-paper"];
    f.input.installation.grant.hostToolFacadeIds = ["host"];
    f.input.tools.catalog = new Map<string, { ownerAgentId?: string; shortName?: string }>([
      ["fetch-paper", {}],
      [
        "owned-paper",
        markTrustedHostToolProvenance({ ownerAgentId: "coder", shortName: "fetch-paper" }),
      ],
    ]);
    f.input.tools.sources = new Map([["host", {
      allowedToolNames: new Set(["owned-paper"]),
      context: {},
      source: {
        id: "host",
        listTools: () =>
          Promise.resolve([{
            name: "owned-paper",
            description: "Read a synthetic paper",
            parameters: { type: "object", properties: {} },
          }]),
        executeTool: (name) => {
          executions.push(name);
          return Promise.resolve({ text: "Synthetic paper" });
        },
      },
    }]]);
    f.input.session.connectTransport = ({ binding }) => {
      const outbound = new TransformStream<Uint8Array, Uint8Array>();
      const inbound = new TransformStream<Uint8Array, Uint8Array>();
      const installation = createExecutorRuntimeInstallation({
        binding,
        artifact: { version: 1, owner, source, root: "project" },
        async install(input, signal) {
          const facades = await createExecutorRuntimeFacades({ input, channel: peer, signal });
          assertEquals(
            hasTrustedHostToolProvenance(facades.hostTools.get("host")?.["owned-paper"]),
            true,
          );
          const discovery = createExecutorDiscovery({
            binding,
            source,
            projectDir: "/synthetic-project",
            signal,
            backend: {
              load: () =>
                Promise.resolve({
                  agents: new Map([[
                    "coder",
                    agent({
                      id: "coder",
                      model: modelId,
                      system: "Synthetic instructions",
                      tools: { "fetch-paper": true },
                    }),
                  ]]),
                  tools: new Map(),
                  skills: new Map(),
                  prompts: new Map(),
                  resources: new Map(),
                  workflows: new Map(),
                  tasks: new Map(),
                  schedules: new Map(),
                  webhooks: new Map(),
                  evals: new Map(),
                  errors: [],
                  sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
                }),
              cleanup: () => Promise.resolve(),
            },
          });
          return createExecutorRuntimePreparation({
            binding,
            source,
            facades,
            discovery,
            grant: {
              ...input.grant,
              models: new Map(input.grant.models.map(({ id, ...policy }) => [id, policy])),
            },
          });
        },
      });
      const peer = createExecutorChannel({
        binding,
        transport: { readable: outbound.readable, writable: inbound.writable },
        operations: installation.operations,
      });
      return Promise.resolve({
        readable: inbound.readable,
        writable: outbound.writable,
        async close() {
          await installation.close();
          peer.close();
          await peer.settled;
        },
      });
    };
    const broker = createManagedExecutorBroker({ maxActive: 1 });
    let runtime: Awaited<ReturnType<typeof broker.start>> | undefined;
    try {
      runtime = await broker.start(f.input);
      runtime.accept({ kind: "execution" });
      const stream = await runtime.agent.stream({
        messages: [{
          id: "user",
          role: "user",
          parts: [{ type: "text", text: "Read" }],
          timestamp: 1,
        }],
        abortSignal: new AbortController().signal,
      });
      const events = await Array.fromAsync(stream.toUIMessageStream());
      assertEquals(model.toolNames(), ["veryfront__owned-paper"]);
      assertEquals(executions, ["owned-paper"]);
      assertEquals(model.callCount, 2);
      assert(events.some((event) => event.type === "finish"));
    } finally {
      await runtime?.close();
      await broker.shutdown();
      await broker.settled;
    }
  });

  for (const mismatch of ["output tokens", "provider tools", "tool allowlist", "tool source"]) {
    it(`rejects a broker ${mismatch} grant broader than its installation before allocation`, async () => {
      const f = fixture();
      if (mismatch === "output tokens") {
        f.input.model.grant.models.get(modelId)!.maxOutputTokens = 101;
      } else if (mismatch === "provider tools") {
        f.input.model.grant.models.get(modelId)!.providerTools = [{
          type: "provider",
          name: "web_search",
          id: "openai.web_search",
          args: {},
        }];
      } else {
        if (mismatch === "tool source") f.input.installation.grant.allowedToolNames = ["ungranted"];
        else f.input.installation.grant.remoteToolSourceIds = ["synthetic"];
        f.input.tools.catalog = new Map([["ungranted", {}]]);
        f.input.tools.sources = new Map([["synthetic", {
          source: {
            id: "synthetic",
            listTools: () => Promise.resolve([]),
            executeTool: () => Promise.resolve({ result: "unexpected" }),
          },
          allowedToolNames: new Set(["ungranted"]),
          context: {},
        }]]);
      }
      const broker = createManagedExecutorBroker({ maxActive: 1 });
      let runtime: Awaited<ReturnType<typeof broker.start>> | undefined;
      try {
        await assertRejects(
          async () => {
            runtime = await broker.start(f.input);
          },
          TypeError,
          "exceeds the installed",
        );
        assertEquals(f.calls, []);
        assertEquals(broker.active, 0);
      } finally {
        await runtime?.close();
        await broker.shutdown();
        await broker.settled;
      }
    });
  }

  it("applies narrower broker model grants to preparation and completed generation", async () => {
    const f = fixture({ completeStream: true });
    f.input.installation.grant.models[0]!.maxOutputTokens = 200;
    f.input.installation.grant.models[0]!.providerToolNames = ["web_search", "web_fetch"];
    f.input.model.grant.models.get(modelId)!.providerTools = [{
      type: "provider",
      name: "web_search",
      id: "openai.web_search",
      args: {},
    }];
    f.input.installation.grant.allowedToolNames = ["inspect"];
    f.input.tools.catalog = new Map([["inspect", {}]]);
    f.input.installation.grant.remoteToolSourceIds = ["synthetic"];
    f.input.tools.sources = new Map([["synthetic", {
      source: {
        id: "synthetic",
        listTools: () => Promise.resolve([]),
        executeTool: () => Promise.resolve({ result: "done" }),
      },
      allowedToolNames: new Set(["inspect"]),
      context: {},
    }]]);
    const broker = createManagedExecutorBroker({ maxActive: 1 });
    let runtime: Awaited<ReturnType<typeof broker.start>> | undefined;
    try {
      runtime = await broker.start(f.input);
      runtime.accept({ kind: "execution" });
      const stream = await runtime.agent.stream({
        messages: [],
        abortSignal: new AbortController().signal,
      });
      await Array.fromAsync(stream.toUIMessageStream());
      assertEquals(f.installed!.grant.models[0]!.maxOutputTokens, 100);
      assertEquals(f.installed!.grant.models[0]!.providerToolNames, ["web_search"]);
      assertEquals(f.input.installation.grant.models[0]!.maxOutputTokens, 200);
      assertEquals(f.executionAllowed, true);
    } finally {
      await runtime?.close();
      await broker.shutdown();
      await broker.settled;
    }
  });

  for (
    const [agentId, selector, capabilityName, accepted] of [
      ["coder", "fetch-paper", "coder--fetch-paper", true],
      ["coder", "fetch-paper", "owned-paper", true],
      ["research.coder", "fetch-paper", "research_coder--fetch-paper", true],
      ["coder", "fetch-paper", "writer--fetch-paper", false],
      ["coder", "coder--fetch-paper", "writer--fetch-paper", false],
      ["coder", "coder--fetch-paper", "fetch-paper", false],
    ] as const
  ) {
    it(`${accepted ? "accepts" : "rejects"} capability ${capabilityName} for ${agentId}'s ${selector} grant`, async () => {
      const f = fixture({ agentId });
      f.input.installation.grant.agentId = agentId;
      f.input.prepare.agentId = agentId;
      f.input.installation.grant.allowedToolNames = [selector];
      f.input.tools.catalog = new Map([
        ["fetch-paper", {}],
        ["coder--fetch-paper", { ownerAgentId: "coder", shortName: "fetch-paper" }],
        ["research_coder--fetch-paper", {
          ownerAgentId: "research.coder",
          shortName: "fetch-paper",
        }],
        ["writer--fetch-paper", { ownerAgentId: "writer", shortName: "fetch-paper" }],
      ]);
      if (capabilityName === "owned-paper") {
        f.input.tools.catalog = new Map([
          ["fetch-paper", {}],
          ["owned-paper", { ownerAgentId: "coder", shortName: "fetch-paper" }],
        ]);
      }
      f.input.installation.grant.remoteToolSourceIds = ["synthetic"];
      f.input.tools.sources = new Map([["synthetic", {
        source: {
          id: "synthetic",
          listTools: () => Promise.resolve([]),
          executeTool: () => Promise.resolve({ result: "done" }),
        },
        allowedToolNames: new Set([capabilityName]),
        context: {},
      }]]);
      const broker = createManagedExecutorBroker({ maxActive: 1 });
      let runtime: Awaited<ReturnType<typeof broker.start>> | undefined;
      try {
        if (accepted) {
          runtime = await broker.start(f.input);
          assertEquals(f.calls.includes("allocate"), true);
          assertEquals(f.installed!.grant.allowedToolNames, [capabilityName]);
        } else {
          await assertRejects(
            async () => {
              runtime = await broker.start(f.input);
            },
            TypeError,
            "exceeds the installed",
          );
          assertEquals(f.calls, []);
        }
      } finally {
        await runtime?.close();
        await broker.shutdown();
        await broker.settled;
      }
    });
  }

  it("rejects a global broker capability shadowed by an owned project-local tool", async () => {
    const f = fixture();
    f.input.installation.grant.allowedToolNames = ["fetch-paper"];
    f.input.installation.grant.remoteToolSourceIds = ["synthetic"];
    f.input.tools.catalog = new Map([
      ["fetch-paper", {}],
      ["owned-paper", { ownerAgentId: "coder", shortName: "fetch-paper" }],
    ]);
    f.input.tools.sources = new Map([["synthetic", {
      source: {
        id: "synthetic",
        listTools: () => Promise.resolve([]),
        executeTool: () => Promise.resolve({ result: "unexpected" }),
      },
      allowedToolNames: new Set(["fetch-paper"]),
      context: {},
    }]]);
    const broker = createManagedExecutorBroker({ maxActive: 1 });
    let runtime: Awaited<ReturnType<typeof broker.start>> | undefined;
    try {
      await assertRejects(
        async () => {
          runtime = await broker.start(f.input);
        },
        TypeError,
        "exceeds the installed",
      );
      assertEquals(f.calls, []);
    } finally {
      await runtime?.close();
      await broker.shutdown();
      await broker.settled;
    }
  });

  for (const globalSource of [false, true]) {
    it(`derives steering from trusted source ownership (global: ${globalSource})`, async () => {
      const f = fixture({
        owner: globalSource ? { scopeKind: "global", serviceName: "global-test-service" } : owner,
      });
      f.input.installation.grant.execution.projectId = "22222222-2222-4222-8222-222222222222";
      f.input.installation.grant.execution.branchId = "execution-branch";
      f.input.installation.capabilities.projectSteering = "steering";
      const seen: unknown[] = [];
      f.input.state.prepareProjectSteering = (input) => {
        seen.push({
          projectId: input.projectId,
          branchId: input.branchId,
          releaseId: input.releaseId,
        });
        return Promise.resolve({ agent: input.definition });
      };
      f.input.state.refreshProjectSteering = () => "Source instructions";
      const broker = createManagedExecutorBroker({ maxActive: 1 });
      const runtime = await broker.start(f.input);
      try {
        runtime.accept({ kind: "execution" });
        await f.peer!.request(executorStateOperations.prepareProjectSteering, {
          capabilityId: "steering",
          definition: { id: "coder", name: "Coder", description: "Codes", instructions: "Work" },
        });
        assertEquals(seen, [{
          projectId: globalSource ? "22222222-2222-4222-8222-222222222222" : owner.projectId,
          branchId: globalSource ? "execution-branch" : undefined,
          releaseId: globalSource ? undefined : source.releaseId,
        }]);
      } finally {
        await runtime.close();
        await broker.shutdown();
        await broker.settled;
      }
    });
  }

  for (const selectOtherModel of [false, true]) {
    it(`authorizes only the selected model's effective provider tools for steering (${selectOtherModel})`, async () => {
      const otherModelId = "veryfront-cloud/anthropic/synthetic";
      const selectedModelId = selectOtherModel ? otherModelId : modelId;
      const selectedTool = selectOtherModel ? "web_fetch" : "web_search";
      const rejectedTool = selectOtherModel ? "web_search" : "web_fetch";
      const f = fixture({ prepareModelId: selectedModelId });
      if (selectOtherModel) f.input.prepare.modelId = selectedModelId;
      f.input.installation.grant.models = [modelId, otherModelId].map((id) => ({
        id,
        maxOutputTokens: 100,
        providerToolNames: ["web_search", "web_fetch"],
      }));
      f.input.model.grant.models = new Map([
        [modelId, {
          maxOutputTokens: 100,
          providerTools: [{
            type: "provider",
            name: "web_search",
            id: "openai.web_search",
            args: {},
          }],
        }],
        [otherModelId, {
          maxOutputTokens: 100,
          providerTools: [{
            type: "provider",
            name: "web_fetch",
            id: "anthropic.web_fetch",
            args: {},
          }],
        }],
      ]);
      f.input.installation.capabilities.projectSteering = "steering";
      f.input.state.prepareProjectSteering = ({ definition }) =>
        Promise.resolve({ agent: definition });
      const selections: (readonly string[] | undefined)[] = [];
      f.input.state.refreshProjectSteering = (_signal, names) => {
        selections.push(names);
        return Promise.resolve("Refreshed");
      };
      const broker = createManagedExecutorBroker({ maxActive: 1 });
      const runtime = await broker.start(f.input);
      try {
        runtime.accept({ kind: "execution" });
        assertEquals(
          await f.peer!.request(executorStateOperations.refreshProjectSteering, {
            capabilityId: "steering",
            availableToolNames: [selectedTool],
          }),
          "Refreshed",
        );
        for (const tool of [rejectedTool, "ungranted_host_tool"]) {
          await assertRejects(() =>
            f.peer!.request(executorStateOperations.refreshProjectSteering, {
              capabilityId: "steering",
              availableToolNames: [tool],
            })
          );
        }
        assertEquals(selections, [[selectedTool]]);
      } finally {
        await runtime.close();
        await broker.shutdown();
        await broker.settled;
      }
    });
  }

  it("uses owner-scoped tool grants for steering refresh authorization", async () => {
    const f = fixture();
    f.input.installation.grant.allowedToolNames = ["fetch-paper"];
    f.input.tools.catalog = new Map([
      ["fetch-paper", {}],
      ["coder--fetch-paper", { ownerAgentId: "coder", shortName: "fetch-paper" }],
    ]);
    f.input.installation.capabilities.projectSteering = "steering";
    f.input.state.prepareProjectSteering = ({ definition }) =>
      Promise.resolve({ agent: definition });
    let selection: readonly string[] | undefined;
    f.input.state.refreshProjectSteering = (_signal, names) => {
      selection = names;
      return Promise.resolve("Refreshed");
    };
    const broker = createManagedExecutorBroker({ maxActive: 1 });
    const runtime = await broker.start(f.input);
    try {
      runtime.accept({ kind: "execution" });
      assertEquals(
        await f.peer!.request(executorStateOperations.refreshProjectSteering, {
          capabilityId: "steering",
          availableToolNames: ["coder--fetch-paper"],
        }),
        "Refreshed",
      );
      assertEquals(selection, ["coder--fetch-paper"]);
      assertEquals(f.installed!.grant.allowedToolNames, ["coder--fetch-paper"]);
      await assertRejects(() =>
        f.peer!.request(executorStateOperations.refreshProjectSteering, {
          capabilityId: "steering",
          availableToolNames: ["fetch-paper"],
        })
      );
      await assertRejects(() =>
        f.peer!.request(executorStateOperations.refreshProjectSteering, {
          capabilityId: "steering",
          availableToolNames: ["writer--fetch-paper"],
        })
      );
      assertEquals(selection, ["coder--fetch-paper"]);
    } finally {
      await runtime.close();
      await broker.shutdown();
      await broker.settled;
    }
  });

  it("installs, discovers, prepares, accepts, and begins execution in exact order", async () => {
    const f = fixture({ initialCheckpoint: true });
    const broker = createManagedExecutorBroker({ maxActive: 1 });
    let admitted = false;
    const pending = broker.start(f.input, {
      onAdmitted(settled) {
        admitted = true;
        assert(settled instanceof Promise);
      },
    });
    assertEquals(admitted, true);
    f.input.model.grant.models.get(modelId)!.maxOutputTokens = 1;
    f.input.persistence.initialToolExposureCheckpoint!.loadedToolNames[0] = "changed";
    const runtime = await pending;
    assertEquals(f.calls.slice(0, 5), ["allocate", "connect", "install", "describe", "prepare"]);
    assertEquals(f.preparationDenied, true);
    assertEquals(f.initialCheckpointRead, true);
    assertEquals(runtime.definition.id, "coder");
    await assertRejects(() =>
      runtime.agent.stream({ messages: [], abortSignal: new AbortController().signal })
    );
    runtime.accept({ kind: "execution" });
    await runtime.agent.stream({ messages: [], abortSignal: new AbortController().signal });
    assertEquals(f.executionAllowed, true);
    await runtime.close("completed");
    await runtime.settled;
    await f.peer?.closed;
    await broker.shutdown();
    await broker.settled;
    assertEquals(broker.active, 0);
  });

  it("rejects canonical model dispatch without a real event sink before allocation", async () => {
    const f = fixture();
    f.input.installation.grant.execution = {
      kind: "canonical",
      projectId: null,
      conversationId: "conversation-1",
      runId: "run-1",
      messageId: "message-1",
      providerReplay: "disabled",
    };
    f.input.installation.capabilities.persistence = {
      publishParentRunEvents: "parent-events",
      toolExposureCheckpoint: "tool-checkpoint",
    };
    f.input.persistence = {
      publishParentRunEvents: () => Promise.resolve(),
      persistToolExposureCheckpoint: () => Promise.resolve(),
    };
    const broker = createManagedExecutorBroker({ maxActive: 1 });
    await assertRejects(() => broker.start(f.input));
    assertEquals(f.calls, []);
    assertEquals(broker.active, 0);
    await broker.shutdown();

    const ephemeral = fixture();
    ephemeral.input.model.runEventSink = () => Promise.resolve();
    const ephemeralBroker = createManagedExecutorBroker({ maxActive: 1 });
    await assertRejects(() => ephemeralBroker.start(ephemeral.input));
    assertEquals(ephemeral.calls, []);
    await ephemeralBroker.shutdown();
  });

  it("requires canonical session-work binding before allocation", async () => {
    const f = fixture();
    configureCanonical(f.input, () => Promise.resolve());
    const broker = createManagedExecutorBroker({ maxActive: 1 });

    await assertRejects(() => broker.start(f.input));
    assertEquals(f.calls, []);
    assertEquals(broker.active, 0);
    await broker.shutdown();
  });

  it("binds canonical persistence ownership immediately after pool admission", async () => {
    const f = fixture();
    configureCanonical(f.input, () => Promise.resolve(), (owner) => {
      f.calls.push("bind-owned-work");
      assertEquals(typeof owner, "function");
    });
    const broker = createManagedExecutorBroker({ maxActive: 1 });
    const runtime = await broker.start(f.input);

    assertEquals(f.calls.slice(0, 3), ["allocate", "bind-owned-work", "connect"]);
    await runtime.close();
    await runtime.settled;
    await broker.shutdown();
  });

  it("closes and releases a session when remote preparation fails", async () => {
    const f = fixture({ prepareFailure: true });
    const broker = createManagedExecutorBroker({ maxActive: 1 });
    await assertRejects(() => broker.start(f.input), Error, "EXECUTOR_RUNTIME_PREPARATION_FAILED");
    assert(f.calls.includes("release:canceled"));
    assertEquals(broker.active, 0);
    await f.peer?.closed;
    await broker.shutdown();
    await broker.settled;
  });

  it("rejects a prepared model outside the broker selection", async () => {
    const f = fixture({ prepareModelId: "veryfront-cloud/openai/other" });
    const broker = createManagedExecutorBroker({ maxActive: 1 });
    await assertRejects(() => broker.start(f.input), Error, "EXECUTOR_RUNTIME_NOT_GRANTED");
    assert(f.calls.includes("release:canceled"));
    await broker.shutdown();
    await broker.settled;
  });

  it("returns preparation failure after bounded close while retaining noncooperative work", async () => {
    const f = fixture({ brokerReadWait: true });
    const broker = createManagedExecutorBroker({ maxActive: 1 });
    const pending = broker.start(f.input);
    await f.prepareEntered;
    f.preparation.abort();
    await assertRejects(() => pending);
    assertEquals(broker.active, 1);
    const shutdown = broker.shutdown();
    f.releasePrepare();
    await shutdown;
    await broker.settled;
    assertEquals(broker.active, 0);
  });

  it("preserves request cancellation and transfers durable cancellation at acceptance", async () => {
    const requestFixture = fixture();
    const requestBroker = createManagedExecutorBroker({ maxActive: 1 });
    const requestRuntime = await requestBroker.start(requestFixture.input);
    requestRuntime.accept({ kind: "request" });
    requestFixture.preparation.abort();
    await requestRuntime.settled;
    assert(requestFixture.calls.includes("release:canceled"));
    await requestBroker.shutdown();

    const durableFixture = fixture();
    const durableBroker = createManagedExecutorBroker({ maxActive: 1 });
    const durableRuntime = await durableBroker.start(durableFixture.input);
    const execution = new AbortController();
    durableRuntime.accept({ kind: "execution", signal: execution.signal });
    durableFixture.preparation.abort();
    await tick();
    assertEquals(durableBroker.active, 1);
    execution.abort();
    await durableRuntime.settled;
    assert(durableFixture.calls.includes("release:canceled"));
    await durableBroker.shutdown();
  });

  it("retains pool admission until cancelled durable model persistence actually settles", async () => {
    const f = fixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.input.installation.grant.execution = {
      kind: "canonical",
      projectId: null,
      conversationId: "conversation-1",
      runId: "run-1",
      messageId: "message-1",
      providerReplay: "disabled",
    };
    f.input.installation.capabilities.persistence = {
      publishParentRunEvents: "parent-events",
      toolExposureCheckpoint: "tool-checkpoint",
    };
    f.input.persistence = {
      publishParentRunEvents: () => Promise.resolve(),
      persistToolExposureCheckpoint: () => Promise.resolve(),
    };
    f.input.model.runEventSink = async () => {
      entered.resolve();
      await release.promise;
    };
    f.input.bindSessionOwnedWork = () => {};
    const broker = createManagedExecutorBroker({ maxActive: 1 });
    const runtime = await broker.start(f.input);
    runtime.accept({ kind: "execution" });
    const opening = runtime.agent.stream({
      messages: [],
      abortSignal: new AbortController().signal,
    });
    void opening.catch(() => {});
    await entered.promise;
    await runtime.close();
    let settled = false;
    void runtime.settled.then(() => settled = true);
    await tick();
    assertEquals(settled, false);
    assertEquals(broker.active, 1);
    release.resolve();
    await assertRejects(() => opening);
    await runtime.settled;
    assertEquals(broker.active, 0);
    await f.peer?.closed;
    await broker.shutdown();
  });

  it("retains max-active admission for the original canonical append after its deadline", async () => {
    using time = new FakeTime();
    const f = fixture({ allocationLifetimeMs: 90_000, hardDeadlineMs: 120_000 });
    const conversationId = "00000000-0000-4000-8000-000000000001";
    const messageId = "00000000-0000-4000-8000-000000000002";
    const appendEntered = Promise.withResolvers<void>();
    const appendRelease = Promise.withResolvers<Response>();
    const terminalCalls: Record<string, unknown>[] = [];
    let delayAuditAppend = true;
    const fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      if (delayAuditAppend && Array.isArray(body.events)) {
        delayAuditAppend = false;
        appendEntered.resolve();
        return await appendRelease.promise;
      }
      terminalCalls.push(body);
      return Response.json({
        id: canonicalTestRunId,
        status: body.status,
      });
    };
    const persistence = createManagedBrokerPersistence({
      apiUrl: "https://api.example.test",
      runEventToken: "run-event-token",
      completionAuthToken: "completion-token",
      terminalAuthToken: terminalTestToken,
      run: {
        runId: "run-1",
        conversationId,
        messageId,
        latestEventId: 0,
        latestExternalEventSequence: 0,
        waitingToolCallId: null,
        waitingToolName: null,
        status: "running",
        streamProtocolVersion: 2,
      },
      modelId,
      resolveProvider: () => "provider",
      fetch,
      eventPersistenceTimeoutMs: 100,
    });
    configureCanonical(
      f.input,
      persistence.modelRunEventSink,
      persistence.bindSessionOwnedWork,
    );
    f.input.installation.grant.execution = {
      kind: "canonical",
      projectId: null,
      conversationId,
      runId: "run-1",
      messageId,
      providerReplay: "disabled",
    };
    f.input.persistence = {
      publishParentRunEvents: persistence.publishParentRunEvents,
      persistToolExposureCheckpoint: persistence.persistToolExposureCheckpoint,
    };
    const broker = createManagedExecutorBroker({ maxActive: 1 });
    const runtime = await broker.start(f.input);
    runtime.accept({ kind: "execution" });
    const opening = runtime.agent.stream({
      messages: [],
      abortSignal: new AbortController().signal,
    });
    await appendEntered.promise;
    const openingResultPromise = Promise.allSettled([opening]);

    await realDelay(150);
    const openingResult = await openingResultPromise;
    const streamError = openingResult[0]?.status === "rejected"
      ? openingResult[0].reason
      : undefined;
    assert(streamError instanceof Error);

    const finishResult = await Promise.allSettled([
      runtime.runOwned(() => persistence.output.finish({ completed: false, error: streamError })),
    ]);
    assertEquals(finishResult[0]?.status, "rejected");
    assertEquals(
      finishResult[0]?.status === "rejected" && finishResult[0].reason instanceof Error
        ? finishResult[0].reason.message
        : undefined,
      "Durable run event persistence timed out",
    );
    assertEquals(terminalCalls.length, 1);
    assertEquals(terminalCalls.at(-1)?.status, "failed");

    const closing = runtime.close();
    await time.tickAsync(50);
    await closing;
    let settled = false;
    void runtime.settled.then(() => settled = true);
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
    assertEquals(settled, false);
    assertEquals(broker.active, 1);

    const second = fixture();
    await assertRejects(() => broker.start(second.input));
    appendRelease.resolve(Response.json({
      latest_event_id: 1,
      latest_external_event_sequence: 1,
      appended_count: 1,
      run: {
        run_id: "run-1",
        conversation_id: conversationId,
        latest_event_id: 1,
        latest_external_event_sequence: 1,
      },
    }));
    await runtime.settled;
    await persistence.cleanup();
    assertEquals(broker.active, 0);

    const nextRuntime = await broker.start(second.input);
    await nextRuntime.close();
    await nextRuntime.settled;
    await broker.shutdown();
  });

  it("exports a strict preparation result schema", () => {
    assertEquals(
      getExecutorRuntimePrepareResultSchema().safeParse({
        ok: true,
        value: { preparedRuntimeHandle: "handle", runtimeKind: "framework", modelId },
      }).success,
      true,
    );
    assertEquals(
      getExecutorRuntimePrepareResultSchema().safeParse({
        ok: false,
        code: "EXECUTOR_RUNTIME_PREPARATION_FAILED",
      }).success,
      true,
    );
    assertEquals(
      getExecutorRuntimePrepareResultSchema().safeParse({
        ok: true,
        value: {
          preparedRuntimeHandle: "handle",
          runtimeKind: "framework",
          modelId,
          token: "secret",
        },
      }).success,
      false,
    );
  });
});

function trustedFixture(
  blockSteering?: Promise<void>,
  includeHost = false,
  projectExecute?: Tool["execute"],
  projectAliases?: { name: string; shortName: string }[],
  scope: { owner: HostedExecutorSessionOptions["request"]["owner"]; projectId: string | null } = {
    owner,
    projectId: owner.projectId,
  },
  agentOptions: {
    knowledge?: true;
    approval?: true;
    /** The agent asks approval for the project tool by its own `toolApproval` rule instead. */
    agentApproval?: true;
    executionProfile?: "project-tools";
    sourceIntegrationPolicy?:
      import("#veryfront/integrations/source-policy.ts").SourceIntegrationPolicyManifest;
    withoutSourcePolicy?: boolean;
    /** The allocation's lifetime and hard deadline; two minutes by default. */
    hardDeadlineMs?: number;
  } = {},
) {
  const f = fixture({
    owner: scope.owner,
    executionProfile: agentOptions.executionProfile,
    allocationLifetimeMs: agentOptions.hardDeadlineMs ?? 120_000,
    hardDeadlineMs: agentOptions.hardDeadlineMs ?? 120_000,
  });
  const privateMarker = "synthetic-private-broker-runtime";
  const steeringEntered = Promise.withResolvers<void>();
  configureCanonical(f.input, () => Promise.resolve(), () => {});
  f.input.installation.grant.execution.projectId = scope.projectId;
  if (scope.projectId !== null) f.input.model.modelCallCaptureReceipts = true;
  let captureEventId = 0;
  f.input.model.runEventSink = async (event) => {
    assert(event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED");
    if (scope.projectId === null) {
      assertEquals(event.modelCallId, undefined);
      return;
    }
    assert(typeof event.modelCallId === "string");
    return {
      eventId: String(++captureEventId),
      projectId: scope.projectId,
      runId: canonicalTestRunId,
      modelCallId: event.modelCallId,
    };
  };
  if (scope.projectId !== null) f.input.installation.capabilities.projectSteering = "steering";
  f.input.installation.grant.allowedToolNames = ["inspect"];
  f.input.installation.grant.remoteToolSourceIds = ["project"];
  f.input.tools.catalog = new Map([["inspect", {}]]);
  f.input.tools.maxCalls = 32;
  const trustedInput = Object.assign(f.input, {
    trustedRuntime: {
      projectToolNames: ["inspect"],
      sourceIntegrationPolicy: { schemaVersion: 1 as const, mode: "unrestricted" as const },
    },
  });
  f.input.state = scope.projectId === null ? {} : {
    prepareProjectSteering: async ({ definition }) => {
      steeringEntered.resolve();
      await blockSteering;
      return { agent: definition, initialProjectInstructions: privateMarker };
    },
    refreshProjectSteering: () => privateMarker,
  };
  let hostCalls = 0;
  if (includeHost) {
    f.input.installation.grant.allowedToolNames.push("host-private");
    f.input.installation.grant.hostToolFacadeIds = ["host"];
    f.input.tools.catalog = new Map([["inspect", {}], ["host-private", {}]]);
    f.input.tools.sources = new Map([["host", {
      allowedToolNames: new Set(["host-private"]),
      context: {},
      source: {
        id: "host",
        listTools: () =>
          Promise.resolve([{
            name: "host-private",
            description: "Read broker-owned data",
            parameters: { type: "object", properties: {} },
          }]),
        executeTool: () => {
          hostCalls++;
          return Promise.resolve({ value: privateMarker });
        },
      },
    }]]);
  }
  const model = scriptedModel([
    ...(includeHost ? [{ toolCalls: [{ id: "host-call", name: "host-private", input: {} }] }] : []),
    { toolCalls: [{ id: "inspect-call", name: "inspect", input: { query: "approved" } }] },
    { text: privateMarker },
  ], { only: "stream" });
  f.input.model.resolver = () => model;
  let executions = 0;
  let projectWire = "";
  let peer: ReturnType<typeof createExecutorChannel> | undefined;
  let peerCleanup: Promise<void> = Promise.resolve();
  let installedProjectMode = false;
  let installedAgentEntrypoint: { path: string } | undefined;
  f.input.session.connectTransport = ({ binding }) => {
    const decoder = new TextDecoder();
    const outbound = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        projectWire += decoder.decode(chunk, { stream: true });
        controller.enqueue(chunk);
      },
    });
    const inbound = new TransformStream<Uint8Array, Uint8Array>();
    const installation = createExecutorRuntimeInstallation({
      mode: "project-tools",
      binding,
      artifact: { version: 1, owner: scope.owner, source, root: "project" },
      async install(input, signal, context) {
        installedProjectMode = input.mode === "project-tools";
        installedAgentEntrypoint = input.agentEntrypoint;
        const registered = tool({
          id: "inspect",
          ...(agentOptions.approval ? { approval: { approvers: [role("admin")] } } : {}),
          description: "Inspect an approved argument",
          inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
          execute: (args, call) => {
            executions++;
            assertEquals(args, { query: "approved" });
            assertEquals(call?.projectId, scope.projectId ?? undefined);
            assertEquals(call?.runId, "run-1");
            return projectExecute ? projectExecute(args, call) : { ok: true };
          },
        });
        const discovery = createExecutorDiscovery({
          binding,
          source,
          projectDir: "/synthetic-project",
          defaultAgentId: input.context.agentId,
          agentEntrypoint: input.agentEntrypoint,
          signal,
          backend: {
            load: () =>
              Promise.resolve({
                agents: new Map([[
                  "coder",
                  agent({
                    id: "coder",
                    model: modelId,
                    system: "Use the project tool",
                    tools: includeHost ? { inspect: true, "host-private": true } : true,
                    skills: false,
                    ...(agentOptions.agentApproval
                      ? { toolApproval: [{ tools: ["inspect"], approvers: [role("admin")] }] }
                      : {}),
                    ...(agentOptions.knowledge === undefined
                      ? {}
                      : { knowledge: agentOptions.knowledge }),
                  }),
                ]]),
                tools: new Map([["inspect", registered]]),
                skills: new Map(),
                prompts: new Map(),
                resources: new Map(),
                workflows: new Map(),
                tasks: new Map(),
                schedules: new Map(),
                webhooks: new Map(),
                evals: new Map(),
                errors: [],
                sourceIntegrationPolicy: agentOptions.sourceIntegrationPolicy ??
                  { schemaVersion: 1, mode: "unrestricted" },
              }),
            cleanup: () => Promise.resolve(),
          },
        });
        const runtime = await createExecutorProjectToolRuntime({
          input,
          discovery: agentOptions.withoutSourcePolicy
            ? {
              ...discovery,
              operations: new Map(
                [...discovery.operations].filter(([name]) => name !== "project.source-policy"),
              ),
            }
            : discovery,
          signal,
          deadline: context.deadline,
        });
        if (projectAliases) {
          return {
            ...runtime,
            operations: new Map([...runtime.operations, ["project.tool-aliases", {
              mode: "unary",
              handle: () => ({ agentId: "coder", aliases: projectAliases }),
            }]]),
          };
        }
        return runtime;
      },
    });
    peer = createExecutorChannel({
      binding,
      transport: { readable: outbound.readable, writable: inbound.writable },
      operations: installation.operations,
    });
    return Promise.resolve({
      readable: inbound.readable,
      writable: outbound.writable,
      close() {
        peer?.close();
        peerCleanup = installation.close();
        void peerCleanup.catch(() => {});
      },
    });
  };
  return {
    ...f,
    input: trustedInput,
    privateMarker,
    model,
    steeringEntered: steeringEntered.promise,
    get hostCalls() {
      return hostCalls;
    },
    get executions() {
      return executions;
    },
    get installedAgentEntrypoint() {
      return installedAgentEntrypoint;
    },
    get projectWire() {
      return projectWire;
    },
    get projectPeer() {
      return peer;
    },
    get peerCleanup() {
      return peerCleanup;
    },
    get installedProjectMode() {
      return installedProjectMode;
    },
  };
}

async function drainTrustedFixture(f: ReturnType<typeof trustedFixture>) {
  const broker = createTrustedManagedExecutorBroker({ maxActive: 1 });
  let runtime: Awaited<ReturnType<typeof broker.start>> | undefined;
  try {
    runtime = await broker.start(f.input);
    runtime.accept({ kind: "execution" });
    const stream = await runtime.agent.stream({
      messages: [{
        id: "user",
        role: "user",
        parts: [{ type: "text", text: "Complete the task" }],
        timestamp: 1,
      }],
      abortSignal: new AbortController().signal,
    });
    return await Array.fromAsync(stream.toUIMessageStream());
  } finally {
    await runtime?.close("completed");
    await broker.shutdown();
    await broker.settled;
    await f.peerCleanup;
  }
}

async function withTrustedToolOperations(
  f: ReturnType<typeof trustedFixture>,
  test: (
    execute: (sourceId: string, signal?: AbortSignal) => Promise<JsonValue[]>,
  ) => Promise<void>,
) {
  let local: Awaited<ReturnType<typeof createTrustedManagedRuntime>> | undefined;
  let binding: ExecutorBinding | undefined;
  const broker = createManagedExecutorBroker({ maxActive: 1 }, async (options) => {
    binding = options.binding;
    local = await createTrustedManagedRuntime(options);
    return local;
  });
  let runtime: Awaited<ReturnType<typeof broker.start>> | undefined;
  try {
    runtime = await broker.start(f.input);
    runtime.accept({ kind: "execution" });
    assert(local && binding);
    local.gate.beginExecution();
    const operation = local.gate.operations.get("tool.execute");
    assert(operation?.mode === "stream");
    const fixedBinding = binding;
    await test((sourceId, signal = new AbortController().signal) =>
      Array.fromAsync(operation.handle({
        sourceId,
        toolName: sourceId === "project" ? "inspect" : "host-private",
        toolCallId: `${sourceId}-call`,
        args: sourceId === "project" ? { query: "approved" } : {},
      }, { binding: fixedBinding, signal, deadline: Date.now() + 10_000 }))
    );
  } finally {
    await runtime?.close("completed");
    await broker.shutdown();
    await broker.settled;
    await f.peerCleanup;
  }
}

describe("broker-local trusted runtime", () => {
  it("executes a canonical global run without inventing a project identity", async () => {
    const observed: ToolExecutionContext[] = [];
    const f = trustedFixture(
      undefined,
      true,
      async (_args, context) => {
        assert(context);
        observed.push(context);
        return { ok: true };
      },
      undefined,
      {
        owner: { scopeKind: "global", serviceName: "global-test-service" },
        projectId: null,
      },
    );
    await drainTrustedFixture(f);
    assertEquals(f.executions, 1);
    assertEquals(f.hostCalls, 1);
    assertEquals(f.installedProjectMode, true);
    assertEquals(observed[0]?.projectId, undefined);
    assertEquals(observed[0]?.runId, "run-1");
    assertEquals(observed[0]?.authToken, undefined);
    assertEquals(f.projectWire.includes(f.privateMarker), false);
    assertEquals(f.projectWire.includes(`"projectId":"${owner.projectId}"`), false);
    assert(f.projectWire.includes('"projectId":null'));
  });

  it("rejects a project-owned source without its project context before allocation", async () => {
    const f = trustedFixture(undefined, false, undefined, undefined, { owner, projectId: null });
    const broker = createTrustedManagedExecutorBroker({ maxActive: 1 });
    try {
      await assertRejects(() => broker.start(f.input));
      assertEquals(f.calls, []);
    } finally {
      await broker.shutdown();
    }
  });

  it("accepts explicit global steering without a project identity", async () => {
    const f = trustedFixture(undefined, false, undefined, undefined, {
      owner: { scopeKind: "global", serviceName: "global-test-service" },
      projectId: null,
    });
    let prepared = false;
    f.input.installation.capabilities.projectSteering = "global-steering";
    f.input.state = {
      prepareProjectSteering: ({ definition, projectId }) => {
        assertEquals(projectId, null);
        prepared = true;
        return Promise.resolve({ agent: definition, initialProjectInstructions: f.privateMarker });
      },
      refreshProjectSteering: () => f.privateMarker,
    };
    await drainTrustedFixture(f);
    assertEquals(prepared, true);
    assertEquals(f.executions, 1);
    assertEquals(f.projectWire.includes(f.privateMarker), false);
  });

  it("rejects a project slug in projectless execution before allocation", async () => {
    const f = trustedFixture(undefined, false, undefined, undefined, {
      owner: { scopeKind: "global", serviceName: "global-test-service" },
      projectId: null,
    });
    f.input.installation.grant.execution.projectSlug = "unbound-project";
    const broker = createTrustedManagedExecutorBroker({ maxActive: 1 });
    try {
      await assertRejects(() => broker.start(f.input));
      assertEquals(f.calls, []);
    } finally {
      await broker.shutdown();
    }
  });

  it("preserves retirement authority for preconfigured remote source snapshots", async () => {
    const f = trustedFixture(undefined, true);
    const retired = Promise.withResolvers<void>();
    const host = f.input.tools.sources.get("host")!;
    f.input.tools.sources = new Map([["host", {
      ...host,
      retired: retired.promise,
      source: {
        ...host.source,
        async executeTool() {
          throw new TypeError("Unknown remote outcome");
        },
      },
    }]]);
    try {
      await withTrustedToolOperations(f, async (execute) => {
        assertEquals(await execute("host"), [{ type: "failure" }]);
        assertEquals(await execute("project"), [{
          type: "failure",
          code: "RESOURCE_LIMIT_EXCEEDED",
        }]);
        assertEquals(f.executions, 0);
        retired.resolve();
        await tick();
        assertEquals(await execute("project"), [{ type: "result", result: { ok: true } }]);
        assertEquals(f.executions, 1);
      });
    } finally {
      retired.resolve();
    }
  });

  it("requires trusted runtime configuration in the public start type", () => {
    type Start = Parameters<ReturnType<typeof createTrustedManagedExecutorBroker>["start"]>[0];
    const required: undefined extends Start["trustedRuntime"] ? false : true = true;
    assertEquals(required, true);
  });

  for (const approved of [false, true]) {
    it(`carries private approval across trusted preparation without a bearer on project wire (approve: ${approved})`, async () => {
      const f = trustedFixture(undefined, false, undefined, undefined, undefined, {
        approval: true,
      });
      let requests = 0;
      registerHostedToolApprovalCapability(f.input, {
        runId: "run-1",
        apiUrl: "https://approval.example.test",
        authToken: "synthetic-private-approval-token",
        fetch: ((url, init) => {
          if (String(url).endsWith("/approval-requirements")) {
            return Promise.resolve(Response.json({ data: [] }));
          }
          assertEquals(f.executions, 0, "Approval request must precede authored Tool execution");
          requests++;
          assertEquals(
            new Headers(init?.headers).get("authorization"),
            "Bearer synthetic-private-approval-token",
          );
          if (!approved) {
            return Promise.reject(new Error("synthetic approval transport unavailable"));
          }
          const body = JSON.parse(String(init?.body));
          return Promise.resolve(
            Response.json({
              ...body,
              input_request_id: crypto.randomUUID(),
              status: "submitted",
              response: {
                values: { decision: "approve" },
                actor: { type: "human", id: "checker" },
              },
            }, { status: 201 }),
          );
        }) as typeof fetch,
      });
      const approvalChunks = await drainTrustedFixture(f);
      assertEquals(requests, 1, JSON.stringify(approvalChunks));
      assertEquals(f.executions, approved ? 1 : 0);
      assertEquals(f.projectWire.includes("synthetic-private-approval-token"), false);
      assertEquals(f.projectWire.includes("requestToolApproval"), false);
    });
  }

  for (const route of ["tool", "agent"] as const) {
    it(`asks no checker when the session stops too soon to wait for one, and says nobody approved in time (${route} approval)`, async () => {
      // A minute less a second of session left: less than the minute a wait leaves for the report.
      const f = trustedFixture(undefined, false, undefined, undefined, undefined, {
        ...(route === "tool" ? { approval: true as const } : { agentApproval: true as const }),
        hardDeadlineMs: 59_000,
      });
      let requests = 0;
      registerHostedToolApprovalCapability(f.input, {
        runId: "run-1",
        apiUrl: "https://approval.example.test",
        authToken: "synthetic-private-approval-token",
        fetch: ((url) => {
          // The account's rules are read before the call; that asks nobody.
          if (String(url).endsWith("/approval-requirements")) {
            return Promise.resolve(Response.json({ data: [] }));
          }
          requests++;
          return Promise.reject(new Error("no checker is asked"));
        }) as typeof fetch,
      });
      const chunks = await drainTrustedFixture(f);
      assertEquals(requests, 0);
      assertEquals(f.executions, 0);
      assertStringIncludes(JSON.stringify(chunks), "Nobody approved the inspect call in time.");
    });
  }

  it("carries approved identity and current skill availability across both channel hops", async () => {
    const observed: ToolExecutionContext[] = [];
    const f = trustedFixture(undefined, false, async (_args, call) => {
      assert(call);
      observed.push(call);
      return { ok: true };
    });
    f.input.installation.grant.execution.userId = "synthetic-user";
    f.input.installation.grant.execution.projectSlug = "synthetic-slug";
    f.input.installation.grant.execution.branchId = "synthetic-branch";
    await drainTrustedFixture(f);
    assertEquals(observed.length, 1);
    assertEquals(observed[0]!.userId, "synthetic-user");
    assertEquals(observed[0]!.projectSlug, "synthetic-slug");
    assertEquals(observed[0]!.branch, "synthetic-branch");
    assertEquals(observed[0]!.activeSkillToolAvailability, {
      hasActiveSkill: false,
      references: [],
      scripts: [],
    });
    assertEquals(Object.hasOwn(observed[0]!, "authToken"), false);
    assert(f.projectWire.includes('"projectContext"'));
  });

  for (const separateExecutionProject of [false, true]) {
    it(`uses source knowledge without exposing credentials (separate execution: ${separateExecutionProject})`, async () => {
      const requestedUrls: string[] = [];
      const authorizationHeaders: string[] = [];
      const f = trustedFixture(undefined, false, undefined, undefined, {
        owner,
        projectId: separateExecutionProject
          ? "22222222-2222-4222-8222-222222222222"
          : owner.projectId,
      }, {
        knowledge: true,
      });
      assert(f.input.trustedRuntime);
      f.input.trustedRuntime.projectToolNames = [];
      f.input.trustedRuntime.hostedKnowledgeAuthToken = "broker-knowledge-token";
      f.input.installation.grant.allowedToolNames = ["veryfront__search_knowledge"];
      f.input.installation.grant.execution.branchId = "feature-x";
      f.input.tools.catalog = new Map([["veryfront__search_knowledge", {}]]);
      f.input.model.resolver = () =>
        scriptedModel([
          {
            toolCalls: [{
              id: "knowledge-call",
              name: "veryfront__search_knowledge",
              input: { query: "managed needle" },
            }],
          },
          { text: "done" },
        ], { only: "stream" });

      await runWithKnowledgeApiTransport(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          requestedUrls.push(request.url);
          authorizationHeaders.push(request.headers.get("authorization") ?? "");
          return Response.json({
            data: [{
              id: "file-1",
              version_id: "version-1",
              path: "knowledge/support.md",
              content: "Managed hosted knowledge needle.",
              type: "file",
              size: 32,
              updated_at: "2026-01-01T00:00:00.000Z",
            }],
            page_info: { self: null, first: null, next: null, prev: null },
          });
        },
        async () => {
          const events = await drainTrustedFixture(f);
          assert(events.some((event) => event.type === "finish"));
        },
      );

      assertEquals(f.executions, 0);
      assertEquals(authorizationHeaders, ["Bearer broker-knowledge-token"]);
      assertEquals(requestedUrls.length, 1);
      assertStringIncludes(
        requestedUrls[0] ?? "",
        `/projects/${owner.projectId}/releases/release-test/files`,
      );
      assertEquals(f.projectWire.includes("broker-knowledge-token"), false);
      assertEquals(f.projectWire.includes('"authToken"'), false);
    });
  }

  it("fails closed for managed hosted knowledge without a broker-owned credential", async () => {
    let requests = 0;
    const f = trustedFixture(undefined, false, undefined, undefined, undefined, {
      knowledge: true,
    });
    assert(f.input.trustedRuntime);
    f.input.trustedRuntime.projectToolNames = [];
    f.input.installation.grant.allowedToolNames = ["veryfront__search_knowledge"];
    f.input.tools.catalog = new Map([["veryfront__search_knowledge", {}]]);
    f.input.model.resolver = () =>
      scriptedModel([
        {
          toolCalls: [{
            id: "knowledge-call",
            name: "veryfront__search_knowledge",
            input: { query: "managed needle" },
          }],
        },
        { text: "done" },
      ], { only: "stream" });

    await runWithKnowledgeApiTransport(
      async () => {
        requests++;
        return Response.json({
          data: [],
          page_info: { self: null, first: null, next: null, prev: null },
        });
      },
      async () => {
        await assertRejects(() => drainTrustedFixture(f));
      },
    );

    assertEquals(requests, 0);
    assertEquals(f.executions, 0);
    assertEquals(f.projectWire.includes('"authToken"'), false);
  });

  it("reserves project aliases within the combined host and project metadata budget", async () => {
    for (const includeAliases of [false, true]) {
      const aliases = includeAliases
        ? Array.from(
          { length: 30 },
          (_, index) => ({ name: "inspect", shortName: `inspect-alias-${index}` }),
        )
        : [];
      const f = trustedFixture(undefined, true, undefined, aliases);
      f.input.tools.sources.get("host")!.source.listTools = async () => [{
        name: "host-private",
        description: "x".repeat(3_000),
        parameters: { type: "object", properties: {} },
      }];
      f.input.tools.limits = { maxMetadataBytes: 4_096 };
      if (includeAliases) {
        let admitted = false;
        await assertRejects(() =>
          withTrustedToolOperations(f, async () => {
            admitted = true;
          })
        );
        assertEquals(admitted, false);
        assertEquals(f.executions, 0);
        assertEquals(f.hostCalls, 0);
      } else {
        await withTrustedToolOperations(f, async (execute) => {
          assertEquals(await execute("project"), [{ type: "result", result: { ok: true } }]);
          assertEquals(await execute("host"), [{
            type: "result",
            result: { value: f.privateMarker },
          }]);
        });
        assertEquals(f.executions, 1);
        assertEquals(f.hostCalls, 1);
      }
    }
  });

  it("shares concurrency between held host work and project calls", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const f = trustedFixture(undefined, true);
    const host = f.input.tools.sources.get("host")!;
    const original = host.source.executeTool;
    host.source.executeTool = async (...args) => {
      entered.resolve();
      await release.promise;
      return await original(...args);
    };
    await withTrustedToolOperations(f, async (execute) => {
      const first = execute("host");
      try {
        await entered.promise;
        assertEquals(await execute("project"), [{
          type: "failure",
          code: "RESOURCE_LIMIT_EXCEEDED",
        }]);
        assertEquals(f.executions, 0);
      } finally {
        release.resolve();
        await first;
      }
      assertEquals(await execute("project"), [{ type: "result", result: { ok: true } }]);
      assertEquals(f.executions, 1);
    });
  });

  it("holds shared concurrency after project cancellation until allocation retirement", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const f = trustedFixture(undefined, true, async () => {
      entered.resolve();
      await release.promise;
      return { ok: true };
    });
    await withTrustedToolOperations(f, async (execute) => {
      const controller = new AbortController();
      const first = assertRejects(() => execute("project", controller.signal));
      try {
        await entered.promise;
        controller.abort();
        assertEquals(await execute("host"), [{ type: "failure", code: "RESOURCE_LIMIT_EXCEEDED" }]);
        assertEquals(f.hostCalls, 0);
      } finally {
        release.resolve();
        await first;
      }
      // Local response settlement is not an authenticated remote retirement acknowledgement.
      assertEquals(await execute("host"), [{ type: "failure", code: "RESOURCE_LIMIT_EXCEEDED" }]);
      assertEquals(f.hostCalls, 0);
    });
  });

  it("releases shared concurrency after an ordinary project-tool failure", async () => {
    let projectAttempts = 0;
    const f = trustedFixture(undefined, true, async () => {
      projectAttempts++;
      if (projectAttempts === 1) throw new ExecutorAgentError("PERMISSION_DENIED");
      return { ok: true };
    });
    await withTrustedToolOperations(f, async (execute) => {
      assertEquals(await execute("project"), [{ type: "failure", code: "PERMISSION_DENIED" }]);
      assertEquals(await execute("host"), [{ type: "result", result: { value: f.privateMarker } }]);
      assertEquals(projectAttempts, 1);
      assertEquals(f.hostCalls, 1);
    });
  });

  it("enforces tightened progress limits inside the project executor", async () => {
    const f = trustedFixture(undefined, false, async (_args, call) => {
      await call?.publishDataEvent?.({ type: "data-tool-progress", data: { text: "one" } });
      await call?.publishDataEvent?.({ type: "data-tool-progress", data: { text: "two" } });
      return { ok: true };
    });
    f.input.tools.limits = { maxProgressEvents: 1 };
    const events = await drainTrustedFixture(f);
    assertEquals(f.executions, 1);
    assert(
      events.some((event) =>
        event.type === "tool-output-error" && event.toolCallId === "inspect-call"
      ),
    );
    assertEquals(f.projectWire.includes('"text":"two"'), false);
  });

  it("shares one call allowance across host and project tools", async () => {
    const f = trustedFixture(undefined, true);
    f.input.tools.maxCalls = 5;
    await drainTrustedFixture(f);
    assertEquals(f.hostCalls, 1);
    assertEquals(f.executions, 0);
  });

  it("rejects oversized project arguments before they cross the project channel", async () => {
    const f = trustedFixture();
    f.input.tools.limits = { maxArgumentBytes: 8 };
    await drainTrustedFixture(f);
    assertEquals(f.executions, 0);
    assertEquals(f.projectWire.includes('"query":"approved"'), false);
  });

  it("enforces tightened project result limits", async () => {
    const f = trustedFixture();
    f.input.tools.limits = { maxResultBytes: 8 };
    const events = await drainTrustedFixture(f);
    assertEquals(f.executions, 1);
    assert(
      events.some((event) =>
        event.type === "tool-output-error" && event.toolCallId === "inspect-call"
      ),
    );
  });

  for (const limits of [{ maxSources: 1 }, { maxTotalTools: 1 }, { maxToolsPerSource: 1 }]) {
    it(`validates combined host/project inventory before allocation ${JSON.stringify(limits)}`, async () => {
      const f = trustedFixture(undefined, true);
      f.input.tools.limits = limits;
      if ("maxToolsPerSource" in limits) {
        assert(f.input.trustedRuntime);
        f.input.trustedRuntime.projectToolNames = ["inspect", "second"];
        f.input.installation.grant.allowedToolNames.push("second");
        f.input.tools.catalog = new Map([...f.input.tools.catalog, ["second", {}]]);
      }
      await assertRejects(() => drainTrustedFixture(f), TypeError, "Combined tool catalog");
      assertEquals(f.calls, []);
    });
  }
  for (const includeHost of [false, true]) {
    it(`keeps private instructions and output local with host tools ${includeHost}`, async () => {
      const f = trustedFixture(undefined, includeHost);
      const broker = createTrustedManagedExecutorBroker({ maxActive: 1 });
      let runtime: Awaited<ReturnType<typeof broker.start>> | undefined;
      try {
        runtime = await broker.start(f.input);
        assertEquals(f.installedProjectMode, true);
        await assertRejects(() => f.projectPeer!.request("model.prepare", {}));
        runtime.accept({ kind: "execution" });
        const stream = await runtime.agent.stream({
          messages: [{
            id: "user",
            role: "user",
            parts: [{ type: "text", text: "Complete the task" }],
            timestamp: 1,
          }],
          abortSignal: new AbortController().signal,
        });
        const events = await Array.fromAsync(stream.toUIMessageStream());
        assert(
          events.some((event) => event.type === "text-delta" && event.delta === f.privateMarker),
        );
        assert(events.some((event) => event.type === "finish"));
        assertEquals(f.executions, 1);
        assert(JSON.stringify(f.model.calls[0]?.prompt).includes(f.privateMarker));
        assertEquals(f.model.callCount, includeHost ? 3 : 2);
        assertEquals(f.hostCalls, includeHost ? 1 : 0);
        assertEquals(f.projectWire.includes(f.privateMarker), false);
        await assertRejects(() => f.projectPeer!.request("model.generate", {}));
        await assertRejects(() =>
          f.projectPeer!.request(executorStateOperations.refreshProjectSteering, {})
        );
        await assertRejects(() =>
          Array.fromAsync(f.projectPeer!.stream("tool.execute", {
            sourceId: "host",
            toolName: "host-private",
            toolCallId: "forged",
            args: {},
          }))
        );
        assertEquals(f.hostCalls, includeHost ? 1 : 0);
      } finally {
        await runtime?.close("completed");
        await broker.shutdown();
        await broker.settled;
        await f.peerCleanup;
      }
      assertEquals(broker.active, 0);
    });
  }
  it("requires a construction-time trusted entrypoint rather than a request-only mode switch", async () => {
    const f = trustedFixture();
    const broker = createManagedExecutorBroker({ maxActive: 1 });
    try {
      await assertRejects(() => broker.start(f.input), TypeError, "dedicated broker entrypoint");
      assertEquals(f.calls, []);
    } finally {
      await broker.shutdown();
      await broker.settled;
    }
  });
  for (const name of ["ungranted", "inspect"]) {
    it(`refuses caller tool selection without remote authority for ${name}`, async () => {
      const f = trustedFixture();
      Object.assign(f.input.trustedRuntime, { callerToolNames: [name] });
      const broker = createTrustedManagedExecutorBroker({ maxActive: 1 });
      try {
        await assertRejects(() => broker.start(f.input), TypeError, "admitted remote authority");
        assertEquals(f.calls, []);
      } finally {
        await broker.shutdown();
        await broker.settled;
      }
    });
  }
  it("checks a trusted runtime's tool-call admission writer against its grant before allocation", async () => {
    const unbound: AdmitExecutorToolCall = () => Promise.reject(new Error("not admitted"));
    const otherRun: AdmitExecutorToolCall = () => Promise.reject(new Error("not admitted"));
    bindToolCallAdmissionOwner(otherRun, {
      runId: "another-run",
      canonicalRunId: canonicalTestRunId,
      projectId: owner.projectId,
    });
    for (const admitToolCall of [unbound, otherRun]) {
      const f = trustedFixture();
      f.input.tools.admitToolCall = admitToolCall;
      const broker = createTrustedManagedExecutorBroker({ maxActive: 1 });
      try {
        await assertRejects(
          () => broker.start(f.input),
          TypeError,
          "Tool-call admission writer does not match its execution grant",
        );
        assertEquals(f.calls, []);
      } finally {
        await broker.shutdown();
        await broker.settled;
      }
    }
  });
  it("rejects project tool authority outside the normalized grant before allocation", async () => {
    const f = trustedFixture();
    Object.assign(f.input, {
      trustedRuntime: {
        projectToolNames: ["ungranted"],
        sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
      },
    });
    const broker = createTrustedManagedExecutorBroker({ maxActive: 1 });
    try {
      await assertRejects(() => broker.start(f.input), TypeError, "normalized invocation grant");
      assertEquals(f.calls, []);
    } finally {
      await broker.shutdown();
      await broker.settled;
    }
  });
  it("preserves admitted streaming beyond the default thirty-second channel timeout", async () => {
    using time = new FakeTime();
    const f = trustedFixture();
    const entered = Promise.withResolvers<void>();
    const firstText = Promise.withResolvers<void>();
    let controller: ReadableStreamDefaultController<unknown> | undefined;
    let providerSignal: AbortSignal | undefined;
    const model = scriptedModel([{ text: "unused" }], { only: "stream" });
    model.doStream = (options) => {
      providerSignal = options.abortSignal;
      return Promise.resolve({
        stream: new ReadableStream({
          start(value) {
            controller = value;
            value.enqueue({ type: "text-delta", text: "start!" });
            entered.resolve();
          },
        }),
      });
    };
    f.input.model.resolver = () => model;
    const broker = createTrustedManagedExecutorBroker({ maxActive: 1 });
    const runtime = await broker.start(f.input);
    let consumed: Promise<void> = Promise.resolve();
    let consumptionError: unknown;
    try {
      runtime.accept({ kind: "execution" });
      const stream = await runtime.agent.stream({
        messages: [],
        abortSignal: new AbortController().signal,
      });
      consumed = (async () => {
        for await (const event of stream.toUIMessageStream()) {
          if (event.type === "text-delta") firstText.resolve();
        }
      })().catch((error) => {
        consumptionError = error;
      });
      await entered.promise;
      await firstText.promise;
      for (let index = 0; index < 4; index++) {
        controller!.enqueue({ type: "text-delta", text: "tick" });
        await time.tickAsync(9_000);
      }
      assertEquals(
        providerSignal?.aborted,
        false,
        "The admitted run must survive the channel default",
      );
      assertEquals(consumptionError, undefined);
      controller!.enqueue({ type: "finish", finishReason: "stop" });
      controller!.close();
      await consumed;
      assertEquals(consumptionError, undefined);
    } finally {
      const closing = runtime.close();
      await time.tickAsync(50);
      await closing;
      await broker.shutdown();
      await broker.settled;
      await consumed;
      await f.peerCleanup;
    }
  });
  it("returns bounded cancellation while retaining noncooperative broker-local preparation", async () => {
    const release = Promise.withResolvers<void>();
    const f = trustedFixture(release.promise);
    const broker = createTrustedManagedExecutorBroker({ maxActive: 1 });
    const starting = broker.start(f.input);
    const rejected = assertRejects(() => starting);
    await f.steeringEntered;
    f.preparation.abort();
    await rejected;
    assertEquals(broker.active, 1);
    release.resolve();
    await broker.shutdown();
    await broker.settled;
    await f.peerCleanup;
    assertEquals(broker.active, 0);
  });
});

it("trusted broker preserves the selected source in the authenticated project-tools installation", async () => {
  const f = trustedFixture();
  f.input.installation.agentEntrypoint = { path: "agents/selected.ts" };
  await drainTrustedFixture(f);
  assertEquals(f.installedAgentEntrypoint, { path: "agents/selected.ts" });
});

function preparedSourceInput(f: ReturnType<typeof trustedFixture>) {
  const execution = f.input.installation.grant.execution;
  assert(execution.kind === "canonical");
  return {
    session: f.input.session,
    installation: {
      version: 1 as const,
      mode: "project-tools" as const,
      owner: f.input.installation.owner,
      source: f.input.installation.source,
      root: "project" as const,
      context: {
        agentId: f.input.installation.grant.agentId,
        projectId: execution.projectId,
        runId: execution.runId,
        ...(execution.userId === undefined ? {} : { userId: execution.userId }),
        ...(execution.projectSlug === undefined ? {} : { projectSlug: execution.projectSlug }),
        ...(execution.branchId === undefined ? {} : { branch: execution.branchId }),
      },
      ...(f.input.installation.agentEntrypoint
        ? { agentEntrypoint: f.input.installation.agentEntrypoint }
        : {}),
      allowedToolNames: f.input.trustedRuntime.projectToolNames,
      maxCalls: f.input.tools.maxCalls,
      maxConcurrent: f.input.tools.maxConcurrent,
      limits: f.input.tools.limits,
    },
  };
}
Deno.test("prepared source discovery and execution share one allocation and single-use broker authority", async () => {
  const f = trustedFixture(undefined, false, undefined, undefined, undefined, {
    executionProfile: "project-tools",
  });
  const broker = createTrustedManagedExecutorBroker({ maxActive: 1 });
  const other = createTrustedManagedExecutorBroker({ maxActive: 1 });
  let runtime: Awaited<ReturnType<typeof broker.start>> | undefined;
  try {
    const prepared = await broker.prepareSource(preparedSourceInput(f));
    assertEquals(prepared.definition.id, "coder");
    assertEquals(broker.active, 1);
    assertEquals(f.model.calls.length, 0);
    assertEquals(f.hostCalls, 0);
    assertEquals(f.executions, 0);
    f.input.preparedSource = { ...prepared.capability };
    await assertRejects(
      () => broker.start(f.input),
      TypeError,
      "Source preparation is unavailable",
    );
    f.input.preparedSource = prepared.capability;
    await assertRejects(() => other.start(f.input), TypeError, "Source preparation is unavailable");
    prepared.definition.model = "foreign-mutation";
    runtime = await broker.start(f.input);
    assertEquals(runtime.definition.model === "foreign-mutation", false);
    assertEquals(f.calls.filter((call) => call === "allocate").length, 1);
    await assertRejects(
      () => broker.start(f.input),
      TypeError,
      "Source preparation is unavailable",
    );
    runtime.accept({ kind: "execution" });
    const stream = await runtime.agent.stream({
      messages: [{
        id: "user",
        role: "user",
        parts: [{ type: "text", text: "Complete the task" }],
        timestamp: 1,
      }],
      abortSignal: new AbortController().signal,
    });
    const chunks = await Array.fromAsync(stream.toUIMessageStream());
    assert(chunks.length > 0);
    assertEquals(f.executions, 1);
  } finally {
    await runtime?.close("completed");
    await broker.shutdown();
    await other.shutdown();
    await broker.settled;
    await other.settled;
    await f.peerCleanup;
  }
});
Deno.test("prepared source rejects widened tool authority and retires its allocation", async () => {
  const f = trustedFixture(undefined, false, undefined, undefined, undefined, {
    executionProfile: "project-tools",
  });
  const broker = createTrustedManagedExecutorBroker({ maxActive: 1 });
  try {
    const prepared = await broker.prepareSource(preparedSourceInput(f));
    f.input.preparedSource = prepared.capability;
    f.input.tools.maxCalls++;
    await assertRejects(
      () => broker.start(f.input),
      TypeError,
      "Prepared project-tool authority cannot change",
    );
    await prepared.settled;
    assertEquals(broker.active, 0);
    assertEquals(f.calls.filter((call) => call === "allocate").length, 1);
    assertEquals(f.model.calls.length, 0);
  } finally {
    await broker.shutdown();
    await broker.settled;
    await f.peerCleanup;
  }
});
Deno.test("prepared source cannot move to a different request or survive explicit close", async () => {
  for (const mode of ["request", "closed"] as const) {
    const f = trustedFixture(undefined, false, undefined, undefined, undefined, {
      executionProfile: "project-tools",
    });
    const broker = createTrustedManagedExecutorBroker({ maxActive: 1 });
    try {
      const prepared = await broker.prepareSource(preparedSourceInput(f));
      f.input.preparedSource = prepared.capability;
      if (mode === "request") {
        f.input.session = {
          ...f.input.session,
          request: { ...f.input.session.request, invocationId: crypto.randomUUID() },
        };
      } else await prepared.close();
      await assertRejects(() => broker.start(f.input), TypeError);
      await prepared.settled;
      assertEquals(broker.active, 0);
      assertEquals(f.model.calls.length, 0);
    } finally {
      await broker.shutdown();
      await broker.settled;
      await f.peerCleanup;
    }
  }
});

Deno.test("source preparation rejects non-project profiles and snapshots image identity before discovery", async () => {
  const f = trustedFixture(undefined, false, undefined, undefined, undefined, {
    executionProfile: "project-tools",
  });
  const broker = createTrustedManagedExecutorBroker({ maxActive: 1 });
  const raw = createManagedExecutorBroker({ maxActive: 1 });
  try {
    const input = preparedSourceInput(f);
    await assertRejects(
      () =>
        broker.prepareSource({
          ...input,
          session: {
            ...input.session,
            request: { ...input.session.request, executionProfile: "http" },
          },
        }),
      TypeError,
    );
    await assertRejects(() => raw.prepareSource(input), TypeError);
    assertEquals(f.calls.length, 0);
    const opening = broker.prepareSource(input);
    input.session.expectedImage = "registry.test/changed@sha256:" + "b".repeat(64);
    const prepared = await opening;
    f.input.preparedSource = prepared.capability;
    await assertRejects(
      () => broker.start(f.input),
      TypeError,
      "Source preparation ownership cannot change",
    );
    await prepared.settled;
    assertEquals(broker.active, 0);
  } finally {
    await broker.shutdown();
    await raw.shutdown();
    await broker.settled;
    await raw.settled;
    await f.peerCleanup;
  }
});

Deno.test("prepared source retains pool admission until original policy work retires", async () => {
  const f = trustedFixture(undefined, false, undefined, undefined, undefined, {
    executionProfile: "project-tools",
  });
  const broker = createTrustedManagedExecutorBroker({ maxActive: 1, shutdownTimeoutMs: 5 });
  const release = Promise.withResolvers<void>();
  let work: Promise<void> | undefined;
  try {
    const prepared = await broker.prepareSource(preparedSourceInput(f));
    work = prepared.runOwned(() => release.promise);
    await broker.shutdown();
    assertEquals(prepared.signal.aborted, true);
    assertEquals(broker.active, 1);
    assertEquals(f.model.calls.length, 0);
    release.resolve();
    await work;
    await broker.settled;
    assertEquals(broker.active, 0);
  } finally {
    release.resolve();
    await work;
    await broker.shutdown();
    await broker.settled;
    await f.peerCleanup;
  }
});

Deno.test("prepared source policy can narrow but never be widened by host policy or returned metadata mutation", async () => {
  const sourcePolicy = {
    schemaVersion: 1 as const,
    mode: "allowlist" as const,
    integrations: { gmail: { allowedToolIds: ["read_email"] } },
  };
  const f = trustedFixture(undefined, false, undefined, undefined, undefined, {
    executionProfile: "project-tools",
    sourceIntegrationPolicy: sourcePolicy,
  });
  let observed: unknown;
  const broker = createManagedExecutorBroker({ maxActive: 1 }, async (options) => {
    observed = options.sourceIntegrationPolicy;
    return await createTrustedManagedRuntime(options);
  });
  let runtime: Awaited<ReturnType<typeof broker.start>> | undefined;
  try {
    const prepared = await broker.prepareSource(preparedSourceInput(f));
    assertEquals(prepared.sourceIntegrationPolicy, sourcePolicy);
    if (prepared.sourceIntegrationPolicy.mode === "allowlist") {
      delete (prepared.sourceIntegrationPolicy.integrations as Record<string, unknown>).gmail;
    }
    f.input.preparedSource = prepared.capability;
    runtime = await broker.start(f.input);
    assertEquals(observed, sourcePolicy);
  } finally {
    await runtime?.close();
    await broker.shutdown();
    await broker.settled;
    await f.peerCleanup;
  }
});
Deno.test("prepared source refuses an older executor without source-policy support", async () => {
  const f = trustedFixture(undefined, false, undefined, undefined, undefined, {
    executionProfile: "project-tools",
    withoutSourcePolicy: true,
  });
  const broker = createTrustedManagedExecutorBroker({ maxActive: 1 });
  try {
    await assertRejects(() => broker.prepareSource(preparedSourceInput(f)));
    assertEquals(f.model.calls.length, 0);
    assertEquals(f.hostCalls, 0);
  } finally {
    await broker.shutdown();
    await broker.settled;
    await f.peerCleanup;
  }
});

// Last in this file: once a run confirmed starts, the process refuses approved calls that cannot.
describe("confirmed starts of approved calls in broker runs", () => {
  /** Runs the agent, which calls one project tool, and returns what the platform and the tool saw. */
  async function run(
    asks: { approval?: true; agentApproval?: true },
    answerStart?: (body: { attempt_id: string }) => Response,
    observeModel?: (prompt: string) => void,
  ): Promise<string[]> {
    const events: string[] = [];
    const f = trustedFixture(
      undefined,
      false,
      () => {
        events.push("ran");
        return Promise.resolve({ ok: true });
      },
      undefined,
      undefined,
      asks,
    );
    const ids: string[] = [];
    registerHostedToolApprovalCapability(f.input, {
      runId: "run-1",
      approvalRunId: canonicalTestRunId,
      apiUrl: "https://approval.example.test",
      authToken: "synthetic-private-approval-token",
      confirmStarts: answerStart !== undefined,
      fetch: ((url, init) => {
        if (String(url).endsWith("/approval-requirements")) {
          return Promise.resolve(Response.json({ data: [] }));
        }
        const body = JSON.parse(String(init?.body));
        if (String(url).endsWith("/approved-calls/start")) {
          assertEquals(
            new URL(String(url)).pathname,
            `/runs/${canonicalTestRunId}/approved-calls/start`,
          );
          assertEquals(
            new Headers(init?.headers).get("authorization"),
            "Bearer synthetic-private-approval-token",
          );
          const named = body.input_request_ids.map((id: string) => ids.indexOf(id) + 1);
          events.push(`start of ${named.join(" and ")}`);
          return Promise.resolve(answerStart!(body));
        }
        ids.push(crypto.randomUUID());
        events.push(`approval ${ids.length}`);
        return Promise.resolve(Response.json({
          ...body,
          input_request_id: ids[ids.length - 1],
          status: "submitted",
          response: { values: { decision: "approve" }, actor: { type: "human", id: "checker" } },
        }, { status: 201 }));
      }) as typeof fetch,
    });
    await drainTrustedFixture(f);
    observeModel?.(JSON.stringify(f.model.calls.at(-1)?.prompt));
    return events;
  }
  const confirmed = ({ attempt_id }: { attempt_id: string }) => Response.json({ attempt_id });
  const alreadyStarted = () => Response.json({ code: "approval_already_started" }, { status: 409 });
  const routes = [
    ["the tool's own approval", { approval: true }],
    ["an agent rule", { agentApproval: true }],
  ] as const;

  for (const [name, asks] of routes) {
    it(`asks for no confirmation while the setting is off (${name})`, async () => {
      assertEquals(await run(asks), ["approval 1", "ran"]);
    });
  }

  describe("with the setting on", () => {
    for (const [name, asks] of routes) {
      it(`runs a project tool only once its start is confirmed (${name})`, async () => {
        assertEquals(await run(asks, confirmed), ["approval 1", "start of 1", "ran"]);
      });
      it(`does not run a project tool that another attempt started (${name})`, async () => {
        assertEquals(await run(asks, alreadyStarted), ["approval 1", "start of 1"]);
      });
    }
    for (const [name, asks] of routes) {
      it(`tells the model a refused approved call may already have run (${name})`, async () => {
        let prompt = "";
        assertEquals(await run(asks, alreadyStarted, (value) => prompt = value), [
          "approval 1",
          "start of 1",
        ]);
        assert(
          prompt.includes("call was not started, because its start was not confirmed."),
          prompt,
        );
        assert(prompt.includes("It may already have run."), prompt);
        assert(!prompt.includes("approval_already_started"), prompt);
        assert(!prompt.includes("synthetic-private-approval-token"), prompt);
      });
    }
    // The tool asks once the call reached its executor, and may decide per call not to ask at all.
    it("confirms the approval of an agent rule before the tool asks for its own", async () => {
      const both = { approval: true, agentApproval: true } as const;
      assertEquals(await run(both, confirmed), [
        "approval 1",
        "start of 1",
        "approval 2",
        "start of 2",
        "ran",
      ]);
      assertEquals(await run(both, alreadyStarted), ["approval 1", "start of 1"]);
    });
    it("does not run a project tool on a platform that cannot confirm starts", async () => {
      const unsupported = () =>
        Response.json({ detail: "Route not found: POST /start" }, { status: 404 });
      assertEquals(await run({ approval: true }, unsupported), ["approval 1", "start of 1"]);
    });
    it("asks for no confirmation of a call without an approval", async () => {
      assertEquals(await run({}, confirmed), ["ran"]);
    });
  });
});
