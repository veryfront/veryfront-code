import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";
import { registerModelProvider } from "#veryfront/provider/model-registry.ts";
import type { ModelRuntime, ModelRuntimeCallOptions } from "#veryfront/provider/types.ts";
import {
  seedServedCatalogForTests,
  SERVED_DEFAULT_MODEL_ID,
} from "#veryfront/provider/veryfront-cloud/catalog-client.test-helpers.ts";
import { __resetVeryfrontCloudCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import { runWithVeryfrontCloudContext } from "#veryfront/provider/veryfront-cloud/context.ts";
import type { HostManagedModel } from "../runtime/host-model-resolver.ts";
import { revokeModelRuntimeResolver } from "../runtime/model-transport.ts";
import { createWorkerHostModelProvider, type HostAgentModelCall } from "./worker-model-bridge.ts";
import { createHostAgentModelService } from "./worker-model-host.ts";

const CONFIGURED_MODEL = "openai/synthetic-model";
const ROUTED_MODEL = "veryfront-cloud/openai/synthetic-model";
const PLATFORM_TOKEN = "synthetic-platform-token";
const CLOUD_CONTEXT = { apiToken: PLATFORM_TOKEN, projectSlug: "demo", serviceLayer: "cloud" };
const prompt: ModelRuntimeCallOptions["prompt"] = [{
  role: "user",
  content: [{ type: "text", text: "Synthetic prompt" }],
}];

type FakeModel = ModelRuntime<ModelRuntimeCallOptions>;

function stubModel(overrides: Partial<FakeModel> = {}): FakeModel {
  return {
    specificationVersion: "v2",
    provider: "veryfront-cloud",
    modelId: "synthetic-model",
    modelProvider: "openai",
    executionMode: "remote",
    _generateViaStream: true,
    runtimeCapabilities: {
      toolCalling: true,
      toolCallStreamRequiresFinish: true,
      structuredOutput: ["json_schema"],
    },
    doGenerate: () =>
      Promise.resolve({
        content: [{ type: "text", text: "Synthetic answer" }],
        finishReason: "stop",
        usage: { inputTokens: 2, outputTokens: 3 },
      }),
    doStream: () =>
      Promise.resolve({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-delta", delta: "Synthetic answer" });
            controller.close();
          },
        }),
      }),
    ...overrides,
  };
}

/** A model whose stream stays open after `chunks`, and records how it ended. */
function heldStreamModel(chunks: unknown[] = []) {
  const state = {
    signal: undefined as AbortSignal | undefined,
    cancelled: false,
    opened: 0,
  };
  const model = stubModel({
    doStream: (options) => {
      state.signal = options.abortSignal;
      state.opened++;
      return Promise.resolve({
        stream: new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
          },
          cancel() {
            state.cancelled = true;
          },
        }),
      });
    },
  });
  return { model, state };
}

const disposers: Array<() => void> = [];

/**
 * Connect the worker-side provider to a host service the way a project worker
 * and its host are connected: every call and every answer is cloned, as a
 * worker message is. The fake model is what the host resolves for any
 * Veryfront Cloud model ID.
 */
function connect(
  model: FakeModel = stubModel(),
  options: { cloud?: boolean } = {},
) {
  const resolved: string[] = [];
  disposers.push(registerModelProvider("veryfront-cloud", (id) => {
    resolved.push(id);
    return model;
  }));
  const request = new AbortController();
  const createService = () => createHostAgentModelService(AsyncLocalStorage.snapshot());
  const service = options.cloud === false
    ? createService()
    : runWithVeryfrontCloudContext(CLOUD_CONTEXT, createService);
  const calls: HostAgentModelCall[] = [];
  const answers: unknown[] = [];
  const callHost = async (call: HostAgentModelCall): Promise<unknown> => {
    calls.push(call);
    const answer = structuredClone(
      await service(structuredClone(call), { signal: request.signal }),
    );
    answers.push(answer);
    return answer;
  };
  /** Send one raw payload to the host service. */
  const send = (payload: unknown) => service(payload, { signal: request.signal });
  return {
    provider: createWorkerHostModelProvider(callHost),
    send,
    request,
    calls,
    answers,
    resolved,
  };
}

async function routed(
  host: ReturnType<typeof connect>,
  input: { model?: string } = { model: CONFIGURED_MODEL },
): Promise<HostManagedModel & { proxy: FakeModel }> {
  const managed = await host.provider(input);
  assert(managed, "the host must route the model");
  disposers.push(() => revokeModelRuntimeResolver(managed.resolver));
  const proxy = managed.resolver(managed.modelId);
  assert(proxy, "the resolver must serve the routed model");
  return { ...managed, proxy };
}

async function until(condition: () => boolean, message: string): Promise<void> {
  for (let turn = 0; turn < 200 && !condition(); turn++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assert(condition(), message);
}

describe("host-managed models for a project worker", () => {
  beforeEach(() => {
    seedServedCatalogForTests();
  });

  afterEach(() => {
    while (disposers.length) disposers.pop()!();
    __resetVeryfrontCloudCatalogForTests();
  });

  describe("routing", () => {
    it("leaves a model unmanaged when Veryfront Cloud is not enabled", async () => {
      const host = connect(stubModel(), { cloud: false });

      assertEquals(
        await host.provider({ model: CONFIGURED_MODEL }),
        undefined,
        "the worker resolves the model itself",
      );
      assertEquals(host.answers, [{ managed: false }], "the host answers unmanaged");
      assertEquals(host.resolved, [], "the host must not build a model");
    });

    it("leaves a local model unmanaged", async () => {
      const host = connect();

      assertEquals(
        await host.provider({ model: "local/synthetic-model" }),
        undefined,
        "a local model runs in the worker",
      );
      assertEquals(host.answers, [{ managed: false }], "the host answers unmanaged");
    });

    it("routes a hosted provider model to its Veryfront Cloud model", async () => {
      const host = connect();

      const managed = await routed(host);

      assertEquals(managed.modelId, ROUTED_MODEL, "the host names the runtime model");
      assertEquals(managed.proxy.modelId, "synthetic-model", "the model's metadata is served");
      assertEquals(host.resolved, [CONFIGURED_MODEL], "the host builds the routed model");
    });

    it("routes an omitted model to the default Veryfront Cloud model", async () => {
      const host = connect();

      const managed = await routed(host, {});

      assertEquals(host.calls[0], { op: "route" }, "the worker names no model");
      assertEquals(
        managed.modelId,
        `veryfront-cloud/${SERVED_DEFAULT_MODEL_ID}`,
        "the host picks the served default",
      );
    });

    it("never sends a credential to the worker side", async () => {
      const host = connect();
      const { proxy } = await routed(host);

      await proxy.doGenerate({ prompt });

      assertEquals(
        JSON.stringify(host.answers).includes(PLATFORM_TOKEN),
        false,
        "no answer may carry the platform token",
      );
    });
  });

  describe("generation", () => {
    it("generates through the host with the neutral call options", async () => {
      const received: ModelRuntimeCallOptions[] = [];
      const host = connect(stubModel({
        doGenerate: (options) => {
          received.push(options);
          return stubModel().doGenerate(options);
        },
      }));
      const { proxy } = await routed(host);

      const result = await proxy.doGenerate({ prompt, temperature: 0.25, maxOutputTokens: 64 });

      assertEquals(
        result.content,
        [{ type: "text", text: "Synthetic answer" }],
        "the host model's content reaches the worker side",
      );
      assertEquals(result.finishReason, "stop", "the finish reason reaches the worker side");
      assertEquals(received.length, 1, "the host model is called once");
      const { abortSignal, ...neutral } = received[0]!;
      assertEquals(
        neutral,
        { prompt, temperature: 0.25, maxOutputTokens: 64 },
        "the host model receives the neutral options",
      );
      assert(abortSignal instanceof AbortSignal, "the host supplies its own abort signal");
    });

    it("surfaces a provider failure as the curated failure, without provider text", async () => {
      const host = connect(stubModel({
        doGenerate: () =>
          Promise.reject(
            new Error("429 Too Many Requests: synthetic-private-upstream-detail"),
          ),
      }));
      const { proxy } = await routed(host);

      const error = await assertRejects(
        async () => await proxy.doGenerate({ prompt }),
        Error,
        undefined,
        "the failure must reach the worker side",
      ) as Error & { slug?: string };

      const text = `${error.message} ${JSON.stringify(error)} ${JSON.stringify(host.answers)}`;
      assertEquals(
        text.includes("synthetic-private-upstream-detail"),
        false,
        "raw provider text must not cross to the worker side",
      );
      assertEquals(
        host.answers.at(-1),
        { value: { type: "failure", code: "RATE_LIMITED" } },
        "the host answers with the curated failure code only",
      );
      assertEquals(
        error.slug,
        "rate-limited",
        "the worker side rebuilds the registered failure",
      );
    });

    it("cancels the host model call when the worker-side call is aborted", async () => {
      const started = Promise.withResolvers<AbortSignal>();
      const host = connect(stubModel({
        doGenerate: (options) => {
          started.resolve(options.abortSignal!);
          return new Promise((_resolve, reject) =>
            options.abortSignal!.addEventListener(
              "abort",
              () => reject(new Error("Synthetic abort")),
              { once: true },
            )
          );
        },
      }));
      const { proxy } = await routed(host);
      const caller = new AbortController();

      const pending = proxy.doGenerate({ prompt, abortSignal: caller.signal });
      const hostSignal = await started.promise;
      caller.abort(new Error("caller stopped"));

      await assertRejects(async () => await pending, Error, "caller stopped");
      await until(() => hostSignal.aborted, "the host model's signal must abort");
      assert(
        host.calls.some((call) => call.op === "cancel"),
        "the worker side tells the host to cancel",
      );
    });
  });

  describe("streaming", () => {
    it("delivers the start and the chunks in order, then ends", async () => {
      const host = connect(stubModel({
        doStream: () =>
          Promise.resolve({
            warnings: [{ type: "other", message: "Synthetic warning" }],
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: "text-delta", delta: "one" });
                controller.enqueue({ type: "text-delta", delta: "two" });
                controller.enqueue({ type: "text-delta", delta: "three" });
                controller.close();
              },
            }),
          }),
      }));
      const { proxy } = await routed(host);

      const result = await proxy.doStream({ prompt });
      const chunks: unknown[] = [];
      for await (const chunk of result.stream) chunks.push(chunk);

      assertEquals(
        result.warnings,
        [{ type: "other", message: "Synthetic warning" }],
        "the start frame carries the warnings",
      );
      assertEquals(chunks, [
        { type: "text-delta", delta: "one" },
        { type: "text-delta", delta: "two" },
        { type: "text-delta", delta: "three" },
      ], "chunks arrive in order");
      assertEquals(host.answers.at(-1), { done: true }, "the host ends the stream");
      assert(
        !host.calls.some((call) => call.op === "stream-close"),
        "a stream that ended needs no close",
      );
      const { streamId } = host.answers.find((answer) =>
        typeof (answer as { streamId?: unknown }).streamId === "string"
      ) as { streamId: string };
      await assertRejects(
        () => host.send({ op: "stream-read", streamId }),
        TypeError,
        "not readable",
        "an ended stream is forgotten",
      );
    });

    it("cancels the host model's stream when the worker-side stream is cancelled", async () => {
      const { model, state } = heldStreamModel([{ type: "text-delta", delta: "one" }]);
      const host = connect(model);
      const { proxy } = await routed(host);

      const { stream } = await proxy.doStream({ prompt });
      const reader = stream.getReader();
      assertEquals(
        (await reader.read()).value,
        { type: "text-delta", delta: "one" },
        "the first chunk arrives",
      );
      await reader.cancel();

      await until(() => state.cancelled, "the host model's stream must be cancelled");
      assertEquals(state.signal?.aborted, true, "the host model's signal must abort");
      assert(
        host.calls.some((call) => call.op === "stream-close"),
        "the worker side closes the host stream",
      );
    });

    it("cancels the host model's stream while a read is waiting for a chunk", async () => {
      const { model, state } = heldStreamModel();
      const host = connect(model);
      const { proxy } = await routed(host);

      const { stream } = await proxy.doStream({ prompt });
      const reader = stream.getReader();
      const waiting = reader.read();
      await until(
        () => host.calls.filter((call) => call.op === "stream-read").length === 2,
        "the read for the first chunk must be in flight",
      );
      const cancelled = reader.cancel();

      await until(() => state.cancelled, "the host model's stream must be cancelled");
      assertEquals(state.signal?.aborted, true, "the host model's signal must abort");
      assertEquals((await waiting).done, true, "the waiting read ends");
      await cancelled;
    });

    it("cancels the host model's stream when the worker-side call is aborted", async () => {
      const { model, state } = heldStreamModel();
      const host = connect(model);
      const { proxy } = await routed(host);
      const caller = new AbortController();

      const { stream } = await proxy.doStream({ prompt, abortSignal: caller.signal });
      const waiting = stream.getReader().read();
      await until(
        () => host.calls.filter((call) => call.op === "stream-read").length === 2,
        "the read for the first chunk must be in flight",
      );
      caller.abort(new Error("caller stopped"));

      await assertRejects(() => waiting, Error, "caller stopped");
      await until(() => state.cancelled, "the host model's stream must be cancelled");
      assertEquals(state.signal?.aborted, true, "the host model's signal must abort");
    });

    it("ends open streams when the request ends", async () => {
      const { model, state } = heldStreamModel([{ type: "text-delta", delta: "one" }]);
      const host = connect(model);
      const { proxy } = await routed(host);

      const { stream } = await proxy.doStream({ prompt });
      const reader = stream.getReader();
      await reader.read();
      const { streamId } = host.answers.find((answer) =>
        typeof (answer as { streamId?: unknown }).streamId === "string"
      ) as { streamId: string };
      host.request.abort(new Error("request ended"));

      await until(() => state.cancelled, "the host model's stream must be cancelled");
      assertEquals(state.signal?.aborted, true, "the host model's signal must abort");
      await assertRejects(
        () => host.send({ op: "stream-read", streamId }),
        Error,
        "request ended",
        "an ended request serves no more reads",
      );
      await assertRejects(() => reader.read(), Error, undefined, "the worker-side read fails");
    });

    it("ends a read in flight when the request ends", async () => {
      const { model, state } = heldStreamModel();
      const host = connect(model);
      const { proxy } = await routed(host);

      const { stream } = await proxy.doStream({ prompt });
      const waiting = stream.getReader().read();
      await until(
        () => host.calls.filter((call) => call.op === "stream-read").length === 2,
        "the read for the first chunk must be in flight",
      );
      host.request.abort(new Error("request ended"));

      await assertRejects(() => waiting, Error, undefined, "the waiting read fails");
      await until(() => state.cancelled, "the host model's stream must be cancelled");
    });

    it("surfaces a stream failure as the curated failure, without provider text", async () => {
      const host = connect(stubModel({
        doStream: () =>
          Promise.resolve({
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: "text-delta", delta: "one" });
                controller.error(
                  new Error("429 Too Many Requests: synthetic-private-upstream-detail"),
                );
              },
            }),
          }),
      }));
      const { proxy } = await routed(host);

      const { stream } = await proxy.doStream({ prompt });
      const reader = stream.getReader();
      const error = await assertRejects(
        async () => {
          while (!(await reader.read()).done) {
            // read until the failure arrives
          }
        },
        Error,
        undefined,
        "the failure must reach the worker side",
      ) as Error & { slug?: string };

      assertEquals(error.slug, "rate-limited", "the failure is curated");
      assertEquals(
        `${error.message} ${JSON.stringify(host.answers)}`.includes(
          "synthetic-private-upstream-detail",
        ),
        false,
        "raw provider text must not cross to the worker side",
      );
    });

    it("refuses a second read of a stream while one is in flight", async () => {
      const { model } = heldStreamModel();
      const host = connect(model);
      await routed(host);
      const { streamId } = await host.send({
        op: "stream-open",
        modelId: ROUTED_MODEL,
        input: { modelId: ROUTED_MODEL, options: { prompt } },
      }) as { streamId: string };
      assertEquals(
        await host.send({ op: "stream-read", streamId }),
        { done: false, value: { type: "start" } },
        "the first frame is the start",
      );

      const waiting = host.send({ op: "stream-read", streamId });
      await assertRejects(
        () => host.send({ op: "stream-read", streamId }),
        TypeError,
        "Managed model stream is not readable",
        "one stream serves one read at a time",
      );

      await host.send({ op: "stream-close", streamId });
      await assertRejects(() => waiting, Error, undefined, "the read in flight ends on close");
    });
  });

  describe("limits", () => {
    it("refuses one model more than a request may route", async () => {
      const host = connect();
      for (let index = 0; index < 8; index++) {
        assertEquals(
          await host.send({ op: "route", model: `openai/synthetic-${index}` }),
          { managed: true, modelId: `veryfront-cloud/openai/synthetic-${index}` },
          `model ${index} is routed`,
        );
      }

      await assertRejects(
        () => host.send({ op: "route", model: "openai/synthetic-8" }),
        TypeError,
        "Too many managed models for one request",
      );
      assertEquals(
        await host.send({ op: "route", model: "openai/synthetic-0" }),
        { managed: true, modelId: "veryfront-cloud/openai/synthetic-0" },
        "a model already routed stays routed",
      );
    });

    it("refuses one stream more than a request may hold open", async () => {
      const { model } = heldStreamModel();
      const host = connect(model);
      await routed(host);
      const open = () =>
        host.send({
          op: "stream-open",
          modelId: ROUTED_MODEL,
          input: { modelId: ROUTED_MODEL, options: { prompt } },
        }) as Promise<{ streamId: string }>;
      const streamIds: string[] = [];
      for (let index = 0; index < 8; index++) streamIds.push((await open()).streamId);

      await assertRejects(open, TypeError, "Too many managed model streams for one request");

      await host.send({ op: "stream-close", streamId: streamIds[0] });
      streamIds[0] = (await open()).streamId;
      for (const streamId of streamIds) await host.send({ op: "stream-close", streamId });
    });
  });

  describe("request end", () => {
    it("watches the request's signal once, however many calls the request makes", async () => {
      const host = connect();
      let listeners = 0;
      const addEventListener = host.request.signal.addEventListener.bind(host.request.signal);
      host.request.signal.addEventListener = (
        ...args: Parameters<AbortSignal["addEventListener"]>
      ) => {
        if (args[0] === "abort") listeners++;
        addEventListener(...args);
      };

      for (let index = 0; index < 5; index++) {
        await host.send({ op: "route", model: CONFIGURED_MODEL });
      }

      assertEquals(listeners, 1, "calls must not each add a listener to the request's signal");
    });

    it("serves no call after the request ended", async () => {
      const host = connect();
      await routed(host);
      host.request.abort(new Error("request ended"));

      await assertRejects(
        () => host.send({ op: "route", model: CONFIGURED_MODEL }),
        Error,
        "request ended",
      );
    });
  });

  describe("invalid calls", () => {
    const input = { modelId: ROUTED_MODEL, options: { prompt } };
    const invalid: Record<string, unknown> = {
      "a payload that is not a record": "route",
      "a missing payload": null,
      "an unknown op": { op: "evaluate", model: CONFIGURED_MODEL },
      "an unknown key": { op: "route", model: CONFIGURED_MODEL, credential: "x" },
      "a non-string model": { op: "route", model: 7 },
      "an oversized model": { op: "route", model: "m".repeat(257) },
      "an unknown operation name": {
        op: "request",
        ref: "ref-1",
        modelId: ROUTED_MODEL,
        operation: "model.credentials",
        input,
      },
      "the stream operation as a unary request": {
        op: "request",
        ref: "ref-1",
        modelId: ROUTED_MODEL,
        operation: "model.stream",
        input,
      },
      "a request without a ref": {
        op: "request",
        modelId: ROUTED_MODEL,
        operation: "model.generate",
        input,
      },
      "a non-string model ID": {
        op: "request",
        ref: "ref-1",
        modelId: 7,
        operation: "model.generate",
        input,
      },
      "a non-string stream ID": { op: "stream-read", streamId: 7 },
      "an oversized stream ID": { op: "stream-close", streamId: "s".repeat(65) },
      "a non-string cancel ref": { op: "cancel", ref: {} },
    };
    for (const [name, payload] of Object.entries(invalid)) {
      it(`rejects ${name}`, async () => {
        let generated = 0;
        const host = connect(stubModel({
          doGenerate: (options) => {
            generated++;
            return stubModel().doGenerate(options);
          },
        }));
        await routed(host);

        await assertRejects(() => host.send(payload), TypeError, "Invalid managed model data");
        assertEquals(generated, 0, "the host model must not be called");
      });
    }

    it("rejects an operation on a model the request has not routed", async () => {
      let generated = 0;
      const host = connect(stubModel({
        doGenerate: (options) => {
          generated++;
          return stubModel().doGenerate(options);
        },
      }));
      await routed(host);
      const other = "veryfront-cloud/openai/not-routed";

      await assertRejects(
        () =>
          host.send({
            op: "request",
            ref: "ref-1",
            modelId: other,
            operation: "model.generate",
            input: { modelId: other, options: { prompt } },
          }),
        TypeError,
        "Managed model is not routed for this request",
      );
      await assertRejects(
        () =>
          host.send({
            op: "stream-open",
            modelId: other,
            input: { modelId: other, options: { prompt } },
          }),
        TypeError,
        "Managed model is not routed for this request",
      );
      // A routed model's operations serve only that model.
      await assertRejects(
        () =>
          host.send({
            op: "request",
            ref: "ref-2",
            modelId: ROUTED_MODEL,
            operation: "model.generate",
            input: { modelId: other, options: { prompt } },
          }),
        TypeError,
        "Managed model is not allowed",
      );
      assertEquals(generated, 0, "the host model must not be called");
    });

    it("rejects a read of a stream that was never opened", async () => {
      const host = connect();
      await routed(host);

      await assertRejects(
        () => host.send({ op: "stream-read", streamId: "no-such-stream" }),
        TypeError,
        "Managed model stream is not readable",
      );
      assertEquals(
        await host.send({ op: "stream-close", streamId: "no-such-stream" }),
        null,
        "closing an unknown stream is a no-op",
      );
    });

    it("refuses a ref that is already in flight", async () => {
      const release = Promise.withResolvers<void>();
      const host = connect(stubModel({
        doGenerate: async (options) => {
          await release.promise;
          return await stubModel().doGenerate(options);
        },
      }));
      await routed(host);
      const call = {
        op: "request",
        ref: "ref-1",
        modelId: ROUTED_MODEL,
        operation: "model.generate",
        input,
      };

      const first = host.send(call);
      await assertRejects(
        () => host.send(call),
        TypeError,
        "Too many managed model operations for one request",
      );
      release.resolve();
      assert(await first, "the first call still answers");
    });
  });
});
