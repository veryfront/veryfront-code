import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";
import { registerModelProvider } from "#veryfront/provider/model-registry.ts";
import type { ModelRuntimeCallOptions } from "#veryfront/provider/types.ts";
import {
  seedServedCatalogForTests,
  servedCatalogPayload,
} from "#veryfront/provider/veryfront-cloud/catalog-client.test-helpers.ts";
import { __resetVeryfrontCloudCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import { runWithVeryfrontCloudContext } from "#veryfront/provider/veryfront-cloud/context.ts";
import {
  __runWithOutboundFetchTransportForTests,
  type OutboundFetchTransport,
} from "#veryfront/security/http/outbound-fetch.ts";
import {
  type ApplicationInferenceFinalizeStatus,
  type PrivateApplicationInferenceRuntime,
  runWithApplicationInferenceAdmission,
} from "../runtime/application-inference-admission.ts";
import { type ScriptedModel, scriptedModel } from "../runtime/model-runtime.test-helpers.ts";
import { routeModelRuntimeResolver } from "../runtime/model-transport.ts";
import type { ChatMessageMetadata, ChatUiMessageChunk } from "#veryfront/chat/protocol.ts";
import { __subscribeLogRecordEmitter } from "#veryfront/utils/logger/logger.ts";
import { createAgUiRunEventRecording } from "../ag-ui/run-event-recording.ts";
import {
  createWorkerHostApplicationInferenceAdmitter,
  type HostAgentModelCall,
} from "./worker-model-bridge.ts";
import { createHostAgentModelService } from "./worker-model-host.ts";

const CONFIGURED_MODEL = "openai/gpt-test";
const ROUTED_MODEL = "veryfront-cloud/openai/gpt-test";
const AGENT_ID = "synthetic-agent";
const RUN_ID = "550e8400-e29b-41d4-a716-446655440000";
/** The request's own platform credential. An admitted run must not call with it. */
const AMBIENT_TOKEN = "synthetic-ambient-platform-token";
/** The admitted run's credential. Only the host may hold it. */
const INFERENCE_TOKEN = "synthetic-admitted-inference-token";
/** Appends the admitted run's events. Only the host may hold it. */
const RUN_EVENT_TOKEN = "synthetic-run-event-token";
const CLOUD_CONTEXT = { apiToken: AMBIENT_TOKEN, projectSlug: "demo", serviceLayer: "cloud" };
const STUB_PINNED_ADDRESS = "192.0.2.1";
const ADMITTED_REPLY = "answer from the admitted run";
const prompt: ModelRuntimeCallOptions["prompt"] = [{
  role: "user",
  content: [{ type: "text", text: "Synthetic prompt" }],
}];

interface Host {
  admitter: ReturnType<typeof createWorkerHostApplicationInferenceAdmitter>;
  /** Send one raw payload to the host service. */
  send(payload: unknown): Promise<unknown>;
  /** The request the host service runs for. */
  request: AbortController;
  calls: HostAgentModelCall[];
  answers: unknown[];
  /** Agent IDs the admission scope was asked to admit. */
  admitted: string[];
  finalized: ApplicationInferenceFinalizeStatus[];
  /** Authorization headers of the model calls that reached the gateway. */
  gatewayCalls: string[];
  /** Abort signals of the model calls that reached the gateway. */
  gatewaySignals: AbortSignal[];
  /** Events appended to the run, in the order they arrived. */
  appended: Record<string, unknown>[];
  /** Authorization headers of the appends. */
  appendAuthorizations: string[];
  /** The model the request's own access resolves. */
  ambient: ScriptedModel;
}

interface HostOptions {
  /** Run the host without an admission scope. */
  scope?: false;
  /** Run the host without the request's own Veryfront Cloud access. */
  cloud?: false;
  /** Runs before the admission scope answers. */
  beforeAdmit?: () => void | Promise<void>;
  scopeSignal?: AbortSignal;
  /** How long the admission stays valid. */
  expiresInMs?: number;
  /** Leave every model call unanswered until its own signal aborts. */
  holdModelCalls?: true;
  /** The admission lets the run record its events. */
  records?: true;
  /** The status the run answers an append with. */
  appendStatus?: number;
}

const disposers: Array<() => void> = [];

function gatewayResponse(): Response {
  const encoder = new TextEncoder();
  const events = [
    { choices: [{ delta: { content: ADMITTED_REPLY } }] },
    { choices: [{ delta: {}, finish_reason: "stop" }] },
  ];
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const event of events) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        }
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

/**
 * Connect the worker-side admitter to a host service the way a project worker
 * and its host are connected: every call and every answer is cloned, as a
 * worker message is. The host service is built inside the admission scope, as
 * the host builds it for a request.
 */
async function withHost(options: HostOptions, body: (host: Host) => Promise<void>): Promise<void> {
  const ambientTurn = options.holdModelCalls
    ? { hangUntilAbort: true as const }
    : { text: "answer from the ambient model" };
  const ambient = scriptedModel([ambientTurn], {
    provider: "veryfront-cloud",
    modelId: "gpt-test",
    repeatLastTurn: true,
  });
  disposers.push(registerModelProvider("veryfront-cloud", () => ambient));
  const admitted: string[] = [];
  const finalized: ApplicationInferenceFinalizeStatus[] = [];
  const gatewayCalls: string[] = [];
  const gatewaySignals: AbortSignal[] = [];
  const appended: Record<string, unknown>[] = [];
  const appendAuthorizations: string[] = [];
  const request = new AbortController();
  const calls: HostAgentModelCall[] = [];
  const answers: unknown[] = [];

  const run = async () => {
    const service = createHostAgentModelService(AsyncLocalStorage.snapshot());
    const send = (payload: unknown) => service(payload, { signal: request.signal });
    const callHost = async (call: HostAgentModelCall): Promise<unknown> => {
      calls.push(call);
      const answer = structuredClone(await send(structuredClone(call)));
      answers.push(answer);
      return answer;
    };
    await body({
      admitter: createWorkerHostApplicationInferenceAdmitter(callHost),
      send,
      request,
      calls,
      answers,
      admitted,
      finalized,
      gatewayCalls,
      gatewaySignals,
      appended,
      appendAuthorizations,
      ambient,
    });
  };
  const inScope = options.scope === false ? run : () =>
    runWithApplicationInferenceAdmission(
      async (agentId) => {
        admitted.push(agentId);
        await options.beforeAdmit?.();
        return {
          runId: RUN_ID,
          inferenceToken: INFERENCE_TOKEN,
          ...(options.records ? { runEventToken: RUN_EVENT_TOKEN } : {}),
          expiresAt: new Date(Date.now() + (options.expiresInMs ?? 60_000)).toISOString(),
          finalize: (status) => {
            finalized.push(status);
          },
        };
      },
      run,
      options.scopeSignal,
    );
  const inCloud = options.cloud === false
    ? inScope
    : () => runWithVeryfrontCloudContext(CLOUD_CONTEXT, inScope);

  const append = async (appendRequest: Request): Promise<Response> => {
    const { events } = await appendRequest.json() as { events: Record<string, unknown>[] };
    appendAuthorizations.push(appendRequest.headers.get("authorization") ?? "");
    if (options.appendStatus !== undefined) {
      return Response.json({ detail: "refused" }, { status: options.appendStatus });
    }
    appended.push(...events);
    const first = appended.length - events.length + 1;
    return Response.json({
      run_id: RUN_ID,
      latest_event_id: appended.length,
      latest_external_event_sequence: appended.length,
      appended_count: events.length,
      acknowledged_event_ids: events.map((_, index) => first + index),
    });
  };
  const fetch = ((input: URL | Request | string, init?: RequestInit) => {
    const gatewayRequest = new Request(input, init);
    const { pathname } = new URL(gatewayRequest.url);
    if (pathname === "/ai/models") {
      return Promise.resolve(Response.json(servedCatalogPayload()));
    }
    if (pathname.endsWith(`/runs/${RUN_ID}/events`)) return append(gatewayRequest);
    gatewayCalls.push(gatewayRequest.headers.get("authorization") ?? "");
    gatewaySignals.push(gatewayRequest.signal);
    if (!options.holdModelCalls) return Promise.resolve(gatewayResponse());
    return new Promise<Response>((_resolve, reject) => {
      gatewayRequest.signal.addEventListener(
        "abort",
        () => reject(new DOMException("Aborted", "AbortError")),
        { once: true },
      );
    });
  }) as typeof globalThis.fetch;
  const transport: OutboundFetchTransport = {
    fetch,
    pinnedFetch: (url, _addresses, init) => fetch(url, init),
    resolveHost: () => Promise.resolve([STUB_PINNED_ADDRESS]),
  };
  try {
    await __runWithOutboundFetchTransportForTests(transport, inCloud, {
      allowedResolvedAddresses: [STUB_PINNED_ADDRESS],
    });
  } finally {
    request.abort();
  }
}

/** Admit a run from the worker side and return its runtime. */
async function admit(
  host: Host,
  model: string | undefined = CONFIGURED_MODEL,
  signal?: AbortSignal,
): Promise<PrivateApplicationInferenceRuntime> {
  const admission = await host.admitter(AGENT_ID, model, signal);
  assert(admission.required, "the host must require an admitted runtime");
  assert(admission.runtime, "the host must admit the run");
  const runtime = admission.runtime;
  disposers.push(() => runtime.finish("cancelled"));
  return runtime;
}

/** Route `model` through the admitted runtime and return its model. */
async function routedModel(runtime: PrivateApplicationInferenceRuntime, model = CONFIGURED_MODEL) {
  const resolver = runtime.runtimeOptions.resolveModelRuntime;
  assert(resolver, "an admitted runtime carries its resolver");
  const modelId = await routeModelRuntimeResolver(resolver, model);
  assert(modelId, "the host must route the model");
  const proxy = resolver(modelId);
  assert(proxy, "the resolver must serve the routed model");
  return { modelId, proxy };
}

function admissionIdOf(host: Host): string {
  const answer = host.answers.find((candidate) =>
    typeof (candidate as { admissionId?: unknown } | null)?.admissionId === "string"
  ) as { admissionId: string } | undefined;
  assert(answer, "the host must have answered an admission");
  return answer.admissionId;
}

async function until(condition: () => boolean, message: string): Promise<void> {
  // Bounded by time, not by turns: one wait below spans a real expiry.
  const deadline = Date.now() + 5_000;
  while (!condition() && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assert(condition(), message);
}

async function textOf(stream: ReadableStream<unknown>): Promise<string> {
  let text = "";
  for await (const chunk of stream) {
    const part = chunk as { type?: string; delta?: unknown };
    if (part.type === "text-delta" && typeof part.delta === "string") text += part.delta;
  }
  return text;
}

/** `count` stream chunks, each with its own text. */
function textChunks(count: number): ChatUiMessageChunk<ChatMessageMetadata>[] {
  return Array.from(
    { length: count },
    (_, index) => ({ type: "text-delta", id: "message-1", delta: `word-${index} ` }) as const,
  );
}

/** The text the run's appended events carry, in order. */
function appendedText(host: Host): string {
  return host.appended.map((event) => typeof event.delta === "string" ? event.delta : "").join("");
}

const textOfChunks = (chunks: readonly unknown[]): string =>
  chunks.map((chunk) => (chunk as { delta: string }).delta).join("");

/** Run `body` and return the error records logged meanwhile. */
async function loggedErrors(body: () => Promise<void>): Promise<string[]> {
  const errors: string[] = [];
  const unsubscribe = __subscribeLogRecordEmitter((entry) => {
    if (entry.level === "error") errors.push(entry.message);
  });
  const originalError = console.error;
  console.error = () => {};
  try {
    await body();
  } finally {
    console.error = originalError;
    unsubscribe();
  }
  return errors;
}

/** A worker-side admitter whose `record` calls fail once `fails()` is true. */
function admitterWithFailingRecord(host: Host, fails: () => boolean) {
  return createWorkerHostApplicationInferenceAdmitter(async (call) => {
    if (call.op === "record" && fails()) throw new Error("Host service call failed");
    host.calls.push(call);
    return structuredClone(await host.send(structuredClone(call)));
  });
}

const INCOMPLETE_LOG = "AG-UI run could not record its events; its event log is incomplete";

describe("application inference admission for a project worker", () => {
  beforeEach(() => {
    seedServedCatalogForTests();
  });

  afterEach(() => {
    while (disposers.length) disposers.pop()!();
    __resetVeryfrontCloudCatalogForTests();
  });

  describe("admission", () => {
    it("requires no admitted runtime when the request has no admission scope", async () => {
      await withHost({ scope: false }, async (host) => {
        assertEquals(
          await host.admitter(AGENT_ID, CONFIGURED_MODEL, undefined),
          { required: false },
          "the worker runs the agent as an inline agent",
        );
        assertEquals(host.admitted, [], "nothing is admitted");
      });
    });

    it("requires no admitted runtime for a model the run would not call through Veryfront Cloud", async () => {
      await withHost({}, async (host) => {
        assertEquals(
          await host.admitter(AGENT_ID, "test/no-credentials", undefined),
          { required: false },
          "a provider the gateway does not serve keeps its own route",
        );
        assertEquals(host.admitted, [], "nothing is admitted");
      });
    });

    it("admits a run once and returns the admission's run ID", async () => {
      await withHost({}, async (host) => {
        const runtime = await admit(host);

        assertEquals(runtime.runId, RUN_ID, "the worker side runs under the admitted run ID");
        assertEquals(host.admitted, [AGENT_ID], "the scope admits the agent once");
        assertEquals(runtime.signal.aborted, false, "the run is active");
        assertEquals(
          JSON.stringify(host.answers).includes(INFERENCE_TOKEN),
          false,
          "the admitted credential must stay on the host",
        );
      });
    });

    it("reports a required admission the scope cancelled, without a runtime", async () => {
      const scope = new AbortController();
      await withHost({
        scopeSignal: scope.signal,
        beforeAdmit: () => scope.abort(new Error("scope ended")),
      }, async (host) => {
        assertEquals(
          await host.admitter(AGENT_ID, CONFIGURED_MODEL, undefined),
          { required: true },
          "the worker must not run the agent without the admission",
        );
        assertEquals(host.finalized, ["cancelled"], "the late admission is closed");
      });
    });

    it("does not ask the host once the caller's signal aborted", async () => {
      await withHost({}, async (host) => {
        const caller = new AbortController();
        // Bun can collect an abort reason before the signal wrapper is first read.
        const signal = caller.signal;
        caller.abort(new Error("caller stopped"));
        (globalThis as { Bun?: { gc?: (force: boolean) => void } }).Bun?.gc?.(true);

        await assertRejects(
          () => host.admitter(AGENT_ID, CONFIGURED_MODEL, signal),
          Error,
          "caller stopped",
        );
        assertEquals(host.calls, [], "the host is not asked");
      });
    });

    it("builds a runtime that no thenable lookup can intercept", async () => {
      await withHost({}, async (host) => {
        const admission = await host.admitter(AGENT_ID, CONFIGURED_MODEL, undefined);
        const runtime = admission.runtime;
        assert(runtime, "the host must admit the run");
        disposers.push(() => runtime.finish("cancelled"));

        for (const value of [admission, runtime]) {
          assertEquals(Object.hasOwn(value, "then"), true, "`then` is an own property");
          assertEquals(Reflect.get(value, "then"), undefined, "`then` is undefined");
        }
      });
    });

    it("refuses one admission more than a request may hold", async () => {
      await withHost({}, async (host) => {
        const admissionIds: string[] = [];
        for (let index = 0; index < 8; index++) {
          const answer = await host.send({ op: "admit", agentId: AGENT_ID }) as {
            admissionId: string;
          };
          admissionIds.push(answer.admissionId);
        }

        await assertRejects(
          () => host.send({ op: "admit", agentId: AGENT_ID }),
          TypeError,
          "Too many application inference runs for one request",
        );
        assertEquals(host.admitted.length, 8, "the refused run is not admitted");

        await host.send({ op: "finish", admissionId: admissionIds[0], status: "completed" });
        const next = await host.send({ op: "admit", agentId: AGENT_ID }) as { admitted: boolean };
        assertEquals(next.admitted, true, "a finished run frees its place");
      });
    });
  });

  describe("model calls", () => {
    it("calls the model with the admitted run's credential, not the request's own access", async () => {
      await withHost({}, async (host) => {
        const runtime = await admit(host);
        const { modelId, proxy } = await routedModel(runtime);

        const { stream } = await proxy.doStream({ prompt });
        const text = await textOf(stream);

        assertEquals(modelId, ROUTED_MODEL, "the host names the runtime model");
        assertEquals(text, ADMITTED_REPLY, "the admitted model's answer reaches the worker side");
        assertEquals(
          host.gatewayCalls,
          [`Bearer ${INFERENCE_TOKEN}`],
          "the host calls with the admitted credential",
        );
        assertEquals(host.ambient.callCount, 0, "the request's own model must not be called");
        assertEquals(
          JSON.stringify(host.answers).includes(INFERENCE_TOKEN),
          false,
          "the admitted credential must stay on the host",
        );
      });
    });

    it("routes an explicit Veryfront Cloud model without the request's own access", async () => {
      await withHost({ cloud: false }, async (host) => {
        const runtime = await admit(host, ROUTED_MODEL);
        const { modelId, proxy } = await routedModel(runtime, ROUTED_MODEL);

        const { stream } = await proxy.doStream({ prompt });

        assertEquals(modelId, ROUTED_MODEL, "the admitted run routes the model");
        assertEquals(await textOf(stream), ADMITTED_REPLY, "the admitted model answers");
        assertEquals(host.gatewayCalls, [`Bearer ${INFERENCE_TOKEN}`], "the admission pays");
      });
    });

    it("routes a request-level model through the admission", async () => {
      await withHost({}, async (host) => {
        const runtime = await admit(host);

        const { modelId } = await routedModel(runtime, "openai/gpt-other");

        assertEquals(modelId, "veryfront-cloud/openai/gpt-other", "the named model is routed");
        assertEquals(
          host.calls.find((call) => call.op === "route"),
          { op: "route", model: "openai/gpt-other", admissionId: admissionIdOf(host) },
          "the route names the admission",
        );
      });
    });

    it("keeps a model routed under an admission apart from the request's own models", async () => {
      await withHost({}, async (host) => {
        const runtime = await admit(host);
        await routedModel(runtime);
        const other = await host.send({ op: "admit", agentId: AGENT_ID }) as {
          admissionId: string;
        };
        const input = { modelId: ROUTED_MODEL, options: { prompt } };
        const generate = { op: "request", ref: "ref-1", modelId: ROUTED_MODEL, input };

        for (const admission of [{}, { admissionId: other.admissionId }]) {
          await assertRejects(
            () => host.send({ ...generate, operation: "model.generate", ...admission }),
            TypeError,
            "Managed model is not routed for this request",
          );
          await assertRejects(
            () => host.send({ op: "stream-open", modelId: ROUTED_MODEL, input, ...admission }),
            TypeError,
            "Managed model is not routed for this request",
          );
        }
        assertEquals(host.gatewayCalls, [], "no model call is made");
        assertEquals(host.ambient.callCount, 0, "the request's own model is not called");
      });
    });

    it("keeps the request's own models apart from an admission", async () => {
      await withHost({}, async (host) => {
        await admit(host);
        const admissionId = admissionIdOf(host);
        assertEquals(
          await host.send({ op: "route", model: CONFIGURED_MODEL }),
          { managed: true, modelId: ROUTED_MODEL },
          "the request routes its own model",
        );

        await assertRejects(
          () =>
            host.send({
              op: "request",
              ref: "ref-1",
              modelId: ROUTED_MODEL,
              operation: "model.generate",
              input: { modelId: ROUTED_MODEL, options: { prompt } },
              admissionId,
            }),
          TypeError,
          "Managed model is not routed for this request",
        );
      });
    });

    it("rejects an unknown admission", async () => {
      await withHost({}, async (host) => {
        await admit(host);
        const input = { modelId: ROUTED_MODEL, options: { prompt } };
        const admissionId = "no-such-admission";

        await assertRejects(
          () => host.send({ op: "route", model: CONFIGURED_MODEL, admissionId }),
          TypeError,
          "Application inference run is not admitted",
        );
        await assertRejects(
          () =>
            host.send({
              op: "request",
              ref: "ref-1",
              modelId: ROUTED_MODEL,
              operation: "model.generate",
              input,
              admissionId,
            }),
          TypeError,
          "Managed model is not routed for this request",
        );
        await assertRejects(
          () => host.send({ op: "stream-open", modelId: ROUTED_MODEL, input, admissionId }),
          TypeError,
          "Managed model is not routed for this request",
        );
        assertEquals(
          await host.send({ op: "finish", admissionId, status: "completed" }),
          null,
          "finishing an unknown admission is a no-op",
        );
        assertEquals(host.finalized, [], "no admission is finalized");
      });
    });

    for (
      const [name, payload] of Object.entries({
        "a non-string admission ID": { op: "route", admissionId: 7 },
        "an oversized admission ID": { op: "route", admissionId: "a".repeat(65) },
        "an unknown finish status": { op: "finish", admissionId: "a", status: "paid" },
        "an admission without an agent": { op: "admit" },
        "an admission with an unknown key": { op: "admit", agentId: AGENT_ID, runId: RUN_ID },
      })
    ) {
      it(`rejects ${name}`, async () => {
        await withHost({}, async (host) => {
          await assertRejects(() => host.send(payload), TypeError, "Invalid managed model data");
          assertEquals(host.admitted, [], "nothing is admitted");
        });
      });
    }
  });

  describe("finishing", () => {
    for (const status of ["completed", "failed", "cancelled"] as const) {
      it(`finalizes the admission once as ${status}`, async () => {
        await withHost({}, async (host) => {
          const runtime = await admit(host);

          runtime.finish(status);
          runtime.finish("completed");
          runtime.onAbandon();

          await until(() => host.finalized.length > 0, "the host must finalize the admission");
          assertEquals(host.finalized, [status], "the first status wins");
          assertEquals(runtime.signal.aborted, true, "the run's signal ends with the run");
          assertEquals(
            host.calls.filter((call) => call.op === "finish").length,
            1,
            "the host is told once",
          );
          await host.send({ op: "finish", admissionId: admissionIdOf(host), status: "failed" });
          assertEquals(host.finalized, [status], "a repeated finish is a no-op");
        });
      });
    }

    it("still finishes after the run's model was used and released", async () => {
      await withHost({}, async (host) => {
        const runtime = await admit(host);
        const { proxy } = await routedModel(runtime);
        await textOf((await proxy.doStream({ prompt })).stream);

        runtime.finish("completed");

        await until(() => host.finalized.length > 0, "the host must finalize the admission");
        assertEquals(host.finalized, ["completed"], "the run completes");
        await assertRejects(
          async () => await proxy.doStream({ prompt }),
          Error,
          undefined,
          "a finished run serves no more model calls",
        );
        await assertRejects(
          () => routedModel(runtime),
          Error,
          undefined,
          "a finished run routes no more models",
        );
        assertEquals(host.gatewayCalls.length, 1, "no further model call reaches the gateway");
      });
    });

    it("fails the admission when the stream completion rejects", async () => {
      await withHost({}, async (host) => {
        const runtime = await admit(host);

        runtime.runtimeOptions.onStreamCompletion?.(Promise.reject(new Error("synthetic failure")));

        await until(() => host.finalized.length > 0, "the host must finalize the admission");
        assertEquals(host.finalized, ["failed"], "a failed stream fails the run");
      });
    });

    it("leaves the status to the caller when the stream completion resolves", async () => {
      await withHost({}, async (host) => {
        const runtime = await admit(host);

        runtime.runtimeOptions.onStreamCompletion?.(Promise.resolve());
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        assertEquals(host.finalized, [], "the caller selects the final status");
      });
    });

    it("ends the operations of an admitted run when its admission ends, and no others", async () => {
      await withHost({ expiresInMs: 500, holdModelCalls: true }, async (host) => {
        await admit(host);
        const admissionId = admissionIdOf(host);
        const input = { modelId: ROUTED_MODEL, options: { prompt } };
        // Sent as raw calls: the worker side stays silent, so only the host
        // can end these operations.
        await host.send({ op: "route", model: CONFIGURED_MODEL, admissionId });
        await host.send({ op: "route", model: CONFIGURED_MODEL });
        const generate = { op: "request", modelId: ROUTED_MODEL, operation: "model.generate" };
        const admittedUnary = host.send({ ...generate, ref: "ref-1", input, admissionId });
        const { streamId } = await host.send({
          op: "stream-open",
          modelId: ROUTED_MODEL,
          input,
          admissionId,
        }) as { streamId: string };
        const admittedStream = host.send({ op: "stream-read", streamId });
        const ownUnary = host.send({ ...generate, ref: "ref-2", input });
        const settled = Promise.allSettled([admittedUnary, admittedStream, ownUnary]);
        await until(
          () => host.gatewaySignals.length === 2 && host.ambient.callCount === 1,
          "the three model calls must be in flight",
        );
        const ownSignal = host.ambient.calls[0]?.abortSignal;
        assert(ownSignal, "the request's own call carries a signal");
        assertEquals(host.gatewaySignals.map((signal) => signal.aborted), [false, false]);

        // The admission expires; the worker side never says a word.
        await until(() => host.finalized.length > 0, "the admission must expire");

        await until(
          () => host.gatewaySignals.every((signal) => signal.aborted),
          "the admitted run's unary call and stream must be aborted",
        );
        assertEquals(host.finalized, ["cancelled"], "the expired run is cancelled");
        assertEquals(ownSignal.aborted, false, "the request's own call keeps running");

        host.request.abort(new Error("request ended"));
        await settled;
      });
    });

    it("cancels the admission when the caller's signal aborts", async () => {
      await withHost({}, async (host) => {
        const caller = new AbortController();
        const runtime = await admit(host, CONFIGURED_MODEL, caller.signal);

        caller.abort(new Error("caller stopped"));

        await until(() => host.finalized.length > 0, "the host must finalize the admission");
        assertEquals(host.finalized, ["cancelled"], "the run is cancelled");
        assertEquals(runtime.signal.aborted, true, "the run's signal ends with the run");
      });
    });

    it("cancels an unfinished admission once when the request ends", async () => {
      await withHost({}, async (host) => {
        const runtime = await admit(host);

        host.request.abort(new Error("request ended"));
        runtime.finish("completed");

        await until(() => host.finalized.length > 0, "the host must finalize the admission");
        assertEquals(host.finalized, ["cancelled"], "the run is cancelled exactly once");
      });
    });

    it("does not cancel an admission that completed before the request ended", async () => {
      await withHost({}, async (host) => {
        const runtime = await admit(host);
        runtime.finish("completed");
        await until(() => host.finalized.length > 0, "the host must finalize the admission");

        host.request.abort(new Error("request ended"));
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        assertEquals(host.finalized, ["completed"], "the completed status stands");
      });
    });
  });

  describe("run event recording", () => {
    it("appends a worker-side run's events to the run through the host, in order", async () => {
      await withHost({ records: true }, async (host) => {
        const runtime = await admit(host);
        const chunks = textChunks(5);

        const errors = await loggedErrors(async () => {
          const recording = createAgUiRunEventRecording(RUN_ID, runtime.createRunChunkMirror);
          for (const chunk of chunks) recording.record(chunk);
          await recording.settle();
        });

        assertEquals(errors, [], "the recording settles without a failure");
        assertEquals(appendedText(host), textOfChunks(chunks), "every event reaches the run");
        assert(host.appendAuthorizations.length > 0, "the host appends the events");
        assertEquals(
          new Set(host.appendAuthorizations),
          new Set([`Bearer ${RUN_EVENT_TOKEN}`]),
          "the host appends with the run's event credential",
        );
        assertEquals(
          JSON.stringify(host.answers).includes(RUN_EVENT_TOKEN),
          false,
          "the run's event credential must stay on the host",
        );
        assertEquals(
          host.calls.at(-1),
          { op: "record-flush", admissionId: admissionIdOf(host) },
          "the recording settles on the host's flush",
        );
      });
    });

    it("settles a recording that recorded nothing", async () => {
      await withHost({ records: true }, async (host) => {
        const runtime = await admit(host);

        const errors = await loggedErrors(() =>
          createAgUiRunEventRecording(RUN_ID, runtime.createRunChunkMirror).settle()
        );

        assertEquals(errors, [], "nothing failed");
        assertEquals(host.appended, [], "nothing is appended");
      });
    });

    it("gives a run without an event credential no recording", async () => {
      await withHost({}, async (host) => {
        const runtime = await admit(host);
        const admissionId = admissionIdOf(host);

        assertEquals(
          (host.answers[0] as { records?: unknown }).records,
          false,
          "the host says the run records nothing",
        );
        assertEquals(runtime.createRunChunkMirror, undefined, "the runtime has no mirror");
        await assertRejects(
          () => host.send({ op: "record", admissionId, chunks: textChunks(1) }),
          TypeError,
          "Application inference run records no events",
        );
        assertEquals(
          await host.send({ op: "record-flush", admissionId }),
          { disabled: false, pendingEventCount: 0 },
          "there is nothing to flush",
        );
        assertEquals(host.appendAuthorizations, [], "nothing is appended");
      });
    });

    it("sends chunks queued at once in order, at most 64 a call", async () => {
      await withHost({ records: true }, async (host) => {
        const runtime = await admit(host);
        const mirror = runtime.createRunChunkMirror?.();
        assert(mirror, "the run records its events");
        const chunks = textChunks(150);

        for (const chunk of chunks) void mirror.handleChunk(chunk);
        const snapshot = await mirror.flush();

        const batches = host.calls.flatMap((call) => call.op === "record" ? [call.chunks] : []);
        assertEquals(batches.map((batch) => batch.length), [1, 64, 64, 21], "batches are bounded");
        assertEquals(textOfChunks(batches.flat()), textOfChunks(chunks), "the order is kept");
        assertEquals(appendedText(host), textOfChunks(chunks), "the run receives them in order");
        assertEquals(snapshot.disabled, false, "the recording is complete");
        assertEquals(snapshot.pendingEventCount, 0, "nothing is left to append");
        mirror.dispose();
      });
    });

    it("fails the flush when a record call failed, and logs the recording incomplete", async () => {
      await withHost({ records: true }, async (host) => {
        let sent = 0;
        const admitter = admitterWithFailingRecord(host, () => ++sent > 1);
        const runtime = (await admitter(AGENT_ID, CONFIGURED_MODEL, undefined)).runtime;
        assert(runtime, "the host must admit the run");
        disposers.push(() => runtime.finish("cancelled"));
        const mirror = runtime.createRunChunkMirror?.();
        assert(mirror, "the run records its events");

        for (const chunk of textChunks(70)) void mirror.handleChunk(chunk);
        await assertRejects(() => mirror.flush(), Error, "Host service call failed");
        await assertRejects(
          () => mirror.handleChunk(textChunks(1)[0]!),
          Error,
          "Host service call failed",
        );
        assertEquals(mirror.getSnapshot().disabled, true, "the mirror reports the failure");
        assertEquals(
          host.calls.some((call) => call.op === "record-flush"),
          false,
          "a failed recording is not flushed as complete",
        );

        let fails = false;
        const second = (await admitterWithFailingRecord(host, () => fails)(
          AGENT_ID,
          CONFIGURED_MODEL,
          undefined,
        )).runtime;
        assert(second, "the host must admit the run");
        disposers.push(() => second.finish("cancelled"));
        const errors = await loggedErrors(async () => {
          const recording = createAgUiRunEventRecording(RUN_ID, second.createRunChunkMirror);
          recording.record(textChunks(1)[0]!);
          fails = true;
          recording.record(textChunks(2)[1]!);
          await recording.settle();
        });
        assertEquals(errors, [INCOMPLETE_LOG], "the run's log says its events are incomplete");
      });
    });

    it("logs the recording incomplete when the run refuses its events", async () => {
      await withHost({ records: true, appendStatus: 403 }, async (host) => {
        const runtime = await admit(host);

        const errors = await loggedErrors(async () => {
          const recording = createAgUiRunEventRecording(RUN_ID, runtime.createRunChunkMirror);
          recording.record(textChunks(1)[0]!);
          await recording.settle();
        });

        assertEquals(errors.includes(INCOMPLETE_LOG), true, "the failure is not silent");
        assertEquals(host.appended, [], "nothing reached the run");
      });
    });

    it("refuses to record for an unknown or a finished admission", async () => {
      await withHost({ records: true }, async (host) => {
        const runtime = await admit(host);
        const admissionId = admissionIdOf(host);
        const chunks = textChunks(1);
        await host.send({ op: "record", admissionId, chunks });
        runtime.finish("completed");
        await until(() => host.finalized.length > 0, "the host must finalize the admission");

        for (const id of ["no-such-admission", admissionId]) {
          await assertRejects(
            () => host.send({ op: "record", admissionId: id, chunks }),
            TypeError,
            "Application inference run is not admitted",
          );
          await assertRejects(
            () => host.send({ op: "record-flush", admissionId: id }),
            TypeError,
            "Application inference run is not admitted",
          );
        }
      });
    });

    it("feeds the chunks of overlapping record calls in the order the calls arrived", async () => {
      await withHost({ records: true }, async (host) => {
        await admit(host);
        const admissionId = admissionIdOf(host);
        const chunks = textChunks(60);

        await Promise.all(
          [0, 20, 40].map((start) =>
            host.send({ op: "record", admissionId, chunks: chunks.slice(start, start + 20) })
          ),
        );
        await host.send({ op: "record-flush", admissionId });

        assertEquals(appendedText(host), textOfChunks(chunks), "the order is kept");
      });
    });

    it("keeps the request open for a recorded run until the host heard it finish", async () => {
      await withHost({ records: true }, async (host) => {
        const held: Promise<unknown>[] = [];
        const admitter = createWorkerHostApplicationInferenceAdmitter(
          async (call) => structuredClone(await host.send(structuredClone(call))),
          (work) => held.push(work),
        );
        const runtime = (await admitter(AGENT_ID, CONFIGURED_MODEL, undefined)).runtime;
        assert(runtime, "the host must admit the run");
        assertEquals(held.length, 0, "a run that records nothing holds nothing");

        const mirror = runtime.createRunChunkMirror?.();
        assert(mirror, "the run records its events");
        assertEquals(held.length, 1, "the recording holds the request");
        let released = false;
        void held[0]!.then(() => {
          released = true;
        });
        await mirror.handleChunk(textChunks(1)[0]!);
        await mirror.flush();
        assertEquals(released, false, "the request stays open after the flush");

        runtime.finish("completed");
        await held[0];
        assertEquals(host.finalized, ["completed"], "the host finished the run first");
      });
    });

    it("drops what a run did not flush when it finishes", async () => {
      await withHost({ records: true }, async (host) => {
        await admit(host);
        const admissionId = admissionIdOf(host);
        await host.send({ op: "record", admissionId, chunks: textChunks(1) });
        assertEquals(host.appended, [], "one event waits for the mirror's next append");

        await host.send({ op: "finish", admissionId, status: "completed" });
        await new Promise<void>((resolve) => setTimeout(resolve, 150));

        assertEquals(host.finalized, ["completed"], "the run is finished");
        assertEquals(host.appendAuthorizations, [], "a finished run appends nothing more");
      });
    });

    it("drops what a run did not flush when the request ends", async () => {
      await withHost({ records: true }, async (host) => {
        await admit(host);
        const admissionId = admissionIdOf(host);
        await host.send({ op: "record", admissionId, chunks: textChunks(1) });

        host.request.abort(new Error("request ended"));
        await new Promise<void>((resolve) => setTimeout(resolve, 150));

        assertEquals(host.finalized, ["cancelled"], "the run is cancelled");
        assertEquals(host.appendAuthorizations, [], "an ended request appends nothing more");
        // Runtimes differ in what an ended request rejects with; it must reject.
        const outcome = await host.send({ op: "record", admissionId, chunks: textChunks(1) })
          .then(() => "accepted", () => "refused");
        assertEquals(outcome, "refused", "an ended request records nothing");
      });
    });

    for (const count of [0, 65]) {
      it(`rejects a record call with ${count} chunks`, async () => {
        await withHost({ records: true }, async (host) => {
          await admit(host);
          const admissionId = admissionIdOf(host);

          await assertRejects(
            () => host.send({ op: "record", admissionId, chunks: textChunks(count) }),
            TypeError,
            "Invalid managed model data",
          );
          assertEquals(
            await host.send({ op: "record", admissionId, chunks: textChunks(64) }),
            null,
            "a full batch is accepted",
          );
        });
      });
    }

    it("rejects a record call with an unknown key", async () => {
      await withHost({ records: true }, async (host) => {
        await admit(host);
        const admissionId = admissionIdOf(host);

        await assertRejects(
          () => host.send({ op: "record-flush", admissionId, chunks: textChunks(1) }),
          TypeError,
          "Invalid managed model data",
        );
      });
    });
  });
});
