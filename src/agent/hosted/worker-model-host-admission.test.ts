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

  const fetch = ((input: URL | Request | string, init?: RequestInit) => {
    const gatewayRequest = new Request(input, init);
    if (new URL(gatewayRequest.url).pathname === "/ai/models") {
      return Promise.resolve(Response.json(servedCatalogPayload()));
    }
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
  await __runWithOutboundFetchTransportForTests(transport, inCloud, {
    allowedResolvedAddresses: [STUB_PINNED_ADDRESS],
  });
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
        caller.abort(new Error("caller stopped"));

        await assertRejects(
          () => host.admitter(AGENT_ID, CONFIGURED_MODEL, caller.signal),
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
});
