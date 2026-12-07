import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { AgentRunEventSink } from "#veryfront/runtime/model-call-context.ts";
import {
  bindRuntimeObservationWriterCapability,
  createRuntimeObservationWriterCapability,
  revokeRuntimeObservationWriterCapability,
} from "#veryfront/runtime/runtime-observation-carrier.ts";
import {
  runWithMandatoryRunEventSink,
  runWithRunEventSink,
} from "#veryfront/runtime/run-event-sink-context.ts";
import {
  getCurrentVeryfrontCloudModelCallCapture,
  runWithVeryfrontCloudModelCallCapture,
} from "./context.ts";
import { createVeryfrontCloudEmbeddingCaptureFetch } from "./embedding-capture.ts";

const projectId = "11111111-1111-4111-8111-111111111111";
const canonicalRunId = "22222222-2222-4222-8222-222222222222";
const runId = "33333333-3333-4333-8333-333333333333";
const model = "text-embedding-3-small";
const body = JSON.stringify({ model, input: ["private alpha", "private beta"] });
const requestURL = "https://example.test/gateway/openai/embeddings";

function bind(sink: AgentRunEventSink) {
  const capability = createRuntimeObservationWriterCapability({
    scope: { projectId, canonicalRunId, runId },
  });
  bindRuntimeObservationWriterCapability(sink, capability);
  return capability;
}

function receipt(event: Parameters<AgentRunEventSink>[0]) {
  if (event.type !== "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" || !("embedding" in event)) {
    throw new Error("Expected embedding capture");
  }
  return {
    eventId: "123",
    projectId,
    runId: canonicalRunId,
    modelCallId: event.modelCallId,
    kind: "embedding" as const,
    requestSha256: event.embedding.requestSha256,
  };
}

function captureFetch(transport: typeof fetch, captureRequired = true) {
  return createVeryfrontCloudEmbeddingCaptureFetch({
    provider: "openai",
    model,
    baseURL: "https://example.test/gateway/openai",
    captureRequired,
    transport,
  });
}

describe("private embedding send capture", () => {
  it("awaits exact mandatory receipt before dispatch and redacts the public lane", async () => {
    const order: string[] = [];
    const publicEvents: unknown[] = [];
    let capturedBody: string | undefined;
    const sink: AgentRunEventSink = async (event) => {
      order.push("persist");
      const acknowledgement = receipt(event);
      if ("embedding" in event) {
        capturedBody = event.embedding.body;
        event.embedding.body = "sink mutation";
      }
      await Promise.resolve();
      order.push("acknowledge");
      return acknowledgement;
    };
    bind(sink);
    const transport: typeof fetch = async (input, init) => {
      order.push("dispatch");
      const capture = getCurrentVeryfrontCloudModelCallCapture();
      assertExists(capture);
      assertEquals("kind" in capture ? capture.kind : undefined, "embedding");
      assertEquals(await new Request(input, init).text(), body);
      return new Response("synthetic");
    };
    const response = await runWithMandatoryRunEventSink(sink, () =>
      runWithRunEventSink((event) => {
        order.push("public");
        publicEvents.push(event);
      }, () => captureFetch(transport)(requestURL, { method: "POST", body })));
    await response.body?.cancel();
    assertEquals(order, ["persist", "acknowledge", "public", "dispatch"]);
    assertEquals(capturedBody, body);
    assertEquals(JSON.stringify(publicEvents).includes("private alpha"), false);
    assertEquals(getCurrentVeryfrontCloudModelCallCapture(), undefined);
  });

  for (const invalid of ["missing", "chat", "hash", "run", "project", "call", "unknown"]) {
    it(`refuses ${invalid} receipt without sending`, async () => {
      let sends = 0;
      const sink: AgentRunEventSink = (event) => {
        const valid = receipt(event);
        if (invalid === "missing") return undefined;
        if (invalid === "chat") {
          const { kind: _kind, requestSha256: _hash, ...chat } = valid;
          return chat;
        }
        return {
          ...valid,
          ...(invalid === "hash" ? { requestSha256: "0".repeat(64) } : {}),
          ...(invalid === "run" ? { runId } : {}),
          ...(invalid === "project" ? { projectId: runId } : {}),
          ...(invalid === "call" ? { modelCallId: runId } : {}),
          ...(invalid === "unknown" ? { extra: true } : {}),
        };
      };
      bind(sink);
      const transport: typeof fetch = () => {
        sends++;
        return Promise.resolve(new Response());
      };
      await assertRejects(() =>
        runWithMandatoryRunEventSink(
          sink,
          () => captureFetch(transport)(requestURL, { method: "POST", body }),
        )
      );
      assertEquals(sends, 0);
    });
  }

  for (const failure of ["persistence", "abort", "revocation"]) {
    it(`keeps ${failure} before transport`, async () => {
      const controller = new AbortController();
      let sends = 0;
      const sink: AgentRunEventSink = async (event) => {
        await Promise.resolve();
        if (failure === "persistence") throw new Error("synthetic persistence failure");
        if (failure === "abort") controller.abort(new Error("synthetic abort"));
        if (failure === "revocation") revokeRuntimeObservationWriterCapability(capability);
        return receipt(event);
      };
      const capability = bind(sink);
      await assertRejects(() =>
        runWithMandatoryRunEventSink(sink, () =>
          captureFetch(() => {
            sends++;
            return Promise.resolve(new Response());
          })(requestURL, { method: "POST", body, signal: controller.signal }))
      );
      assertEquals(sends, 0);
    });
  }

  it("requires private writer authority for managed sends", async () => {
    let sends = 0;
    const transport: typeof fetch = () => {
      sends++;
      return Promise.resolve(new Response());
    };
    await assertRejects(() => captureFetch(transport)(requestURL, { method: "POST", body }));
    await assertRejects(() =>
      runWithMandatoryRunEventSink(
        () => undefined,
        () => captureFetch(transport)(requestURL, { method: "POST", body }),
      )
    );
    assertEquals(sends, 0);
    await (await captureFetch(transport, false)(requestURL, { method: "POST", body })).body
      ?.cancel();
    assertEquals(sends, 1);
  });

  it("sends a managed embedding without capture when capture is off", async () => {
    const outer = {
      eventId: "outer-generation",
      projectId,
      runId: canonicalRunId,
      modelCallId: runId,
    };
    let persisted = 0;
    const sink: AgentRunEventSink = (event) => {
      persisted++;
      return receipt(event);
    };
    bind(sink);
    const observed: unknown[] = [];
    const transport: typeof fetch = async (input, init) => {
      observed.push(getCurrentVeryfrontCloudModelCallCapture());
      assertEquals(await new Request(input, init).text(), body);
      return new Response("synthetic");
    };
    const send = createVeryfrontCloudEmbeddingCaptureFetch({
      provider: "openai",
      model,
      baseURL: "https://example.test/gateway/openai",
      captureRequired: true,
      capture: false,
      transport,
    });
    await runWithVeryfrontCloudModelCallCapture({ receipt: outer, assertActive() {} }, async () => {
      await (await runWithMandatoryRunEventSink(
        sink,
        () => send(requestURL, { method: "POST", body }),
      )).body?.cancel();
      await (await send(requestURL, { method: "POST", body })).body?.cancel();
    });
    assertEquals(persisted, 0);
    assertEquals(observed, [undefined, undefined]);
  });

  it("does not reuse an outer generation receipt for legacy embedding or capture append", async () => {
    const outer = {
      eventId: "outer-generation",
      projectId,
      runId: canonicalRunId,
      modelCallId: runId,
    };
    const observed: unknown[] = [];
    const transport: typeof fetch = () => {
      observed.push(getCurrentVeryfrontCloudModelCallCapture());
      return Promise.resolve(new Response());
    };
    await runWithVeryfrontCloudModelCallCapture({ receipt: outer, assertActive() {} }, async () => {
      await (await captureFetch(transport, false)(requestURL, { method: "POST", body })).body
        ?.cancel();
      assertEquals(getCurrentVeryfrontCloudModelCallCapture(), outer);
      const sink: AgentRunEventSink = (event) => {
        observed.push(getCurrentVeryfrontCloudModelCallCapture());
        return receipt(event);
      };
      bind(sink);
      await runWithMandatoryRunEventSink(sink, async () => {
        await (await captureFetch(transport)(requestURL, { method: "POST", body })).body?.cancel();
      });
    });
    assertEquals(observed.slice(0, 2), [undefined, undefined]);
    assertEquals(typeof observed[2], "object");
    assertEquals(observed[2] === outer, false);
  });

  it("refuses unsupported routes, malformed bodies and the existing lower event cap", async () => {
    let sends = 0;
    let appends = 0;
    const sink: AgentRunEventSink = (event) => {
      appends++;
      return receipt(event);
    };
    bind(sink);
    const call = captureFetch(() => {
      sends++;
      return Promise.resolve(new Response());
    });
    for (
      const [url, sentBody] of [
        [requestURL + "?extra=true", body],
        [requestURL, " " + body],
        [requestURL, JSON.stringify({ model, input: ["x".repeat(240 * 1024)] })],
      ]
    ) {
      await assertRejects(() =>
        runWithMandatoryRunEventSink(sink, () => call(url!, { method: "POST", body: sentBody }))
      );
    }
    assertEquals([sends, appends], [0, 0]);
  });

  it("preserves a failed dispatched response without inventing usage", async () => {
    let sends = 0;
    const sink: AgentRunEventSink = receipt;
    bind(sink);
    const response = await runWithMandatoryRunEventSink(sink, () =>
      captureFetch(() => {
        sends++;
        return Promise.resolve(new Response("synthetic unavailable", { status: 503 }));
      })(requestURL, { method: "POST", body }));
    assertEquals(response.status, 503);
    assertEquals(await response.text(), "synthetic unavailable");
    assertEquals(sends, 1);
  });
});
