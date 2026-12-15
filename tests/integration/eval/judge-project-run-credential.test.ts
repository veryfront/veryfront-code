import "#veryfront/schemas/_test-setup.ts";
import { runWithProjectRunInferenceCredential } from "#veryfront/agent/runtime/project-run-inference-credential.ts";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import { clearModelProviders, registerModelProvider } from "#veryfront/provider";
import { withJudgeModel } from "#veryfront/eval/judge-model.ts";
import { servedCatalogPayload } from "#veryfront/provider/veryfront-cloud/catalog-client.test-helpers.ts";
import { __resetVeryfrontCloudCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import type { ModelRuntime } from "veryfront/provider";
import { judges } from "veryfront/eval";

// Hermetic: every outbound request is answered by the mock below.
const INFERENCE_TOKEN = "project-run-inference-token";
const AMBIENT_TOKEN = "project-scoped-api-token";
const MANAGED_MODEL = "veryfront-cloud/openai/gpt-test";
const REVOKED = "Project run inference credential is no longer active";
const VERDICT = { score: 0.9, pass: true, explanation: "Meets the rubric." };
const encoder = new TextEncoder();

type FetchInput = URL | Request | string;
type CapturedRequest = { catalog: boolean; origin: string; authorization: string | null };

/** Serves the catalog and one judge verdict, recording each request's kind, origin and bearer. */
function captureRequests(): CapturedRequest[] {
  const requests: CapturedRequest[] = [];
  installMockFetch(
    ((input: FetchInput, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const catalog = request.method === "GET" && url.pathname.endsWith("/models");
      requests.push({
        catalog,
        origin: url.origin,
        authorization: request.headers.get("Authorization"),
      });
      if (catalog) return Promise.resolve(Response.json(servedCatalogPayload()));
      const delta = JSON.stringify({ choices: [{ delta: { content: JSON.stringify(VERDICT) } }] });
      return Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(`data: ${delta}\n\n`));
              controller.enqueue(
                encoder.encode('data: {"choices":[{"finish_reason":"stop"}]}\n\n'),
              );
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
      );
    }) as typeof fetch,
  );
  return requests;
}

const RECORD = {
  rubric: "The answer must be correct.",
  input: "What is 2 + 2?",
  output: { text: "4" },
  metadata: {},
};
const GROUNDED_RECORD = { ...RECORD, evidence: ["2 + 2 = 4."], sources: ["knowledge/math.md"] };

const JUDGES = [
  {
    name: "rubric",
    run: (model?: string | ModelRuntime) => judges.llm.rubric({ model })(RECORD),
  },
  {
    name: "groundedness",
    run: (model?: string | ModelRuntime) =>
      Promise.resolve(judges.llm.groundedness({ model })(GROUNDED_RECORD)),
  },
] as const;

describe("eval/judges project-run inference credential", () => {
  beforeEach(() => {
    // Cold: nothing seeded or cached, so the judge has to load the catalog.
    __resetVeryfrontCloudCatalogForTests();
    setEnv("VERYFRONT_API_TOKEN", AMBIENT_TOKEN);
    setEnv("VERYFRONT_PROJECT_SLUG", "provider-test-project");
  });
  afterEach(() => {
    __resetVeryfrontCloudCatalogForTests();
    restoreMockFetch();
    clearModelProviders();
    deleteEnv("VERYFRONT_API_TOKEN");
    deleteEnv("VERYFRONT_PROJECT_SLUG");
  });

  it("stops waiting for the run's catalog when the evaluation is cancelled", async () => {
    const controller = new AbortController();
    const requests: Array<string | null> = [];
    // The catalog request does not answer until the test ends; a cancelled judge
    // must not wait for it, and must send nothing after the cancellation.
    let release: (response: Response) => void = () => {};
    const pending = new Promise<Response>((resolve) => release = resolve);
    installMockFetch(
      ((input: FetchInput, init?: RequestInit) => {
        requests.push(new Request(input, init).headers.get("Authorization"));
        setTimeout(() => controller.abort(), 0);
        return pending;
      }) as typeof fetch,
    );
    try {
      const started = Date.now();
      const result = await runWithProjectRunInferenceCredential(
        INFERENCE_TOKEN,
        () => judges.llm.rubric({ model: MANAGED_MODEL })({ ...RECORD, signal: controller.signal }),
      );
      assertEquals(result.pass, false);
      assertEquals(Date.now() - started < 1_000, true);
      assertEquals(requests, [`Bearer ${INFERENCE_TOKEN}`]);
    } finally {
      // Let the shared request settle so its timeout is cleared.
      release(new Response(null, { status: 503 }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assertEquals(requests, [`Bearer ${INFERENCE_TOKEN}`]);
  });

  it("revokes the judge's model once its call ends, while the run is still executing", async () => {
    captureRequests();
    await runWithProjectRunInferenceCredential(INFERENCE_TOKEN, async () => {
      let retained: ModelRuntime | undefined;
      await withJudgeModel(MANAGED_MODEL, undefined, (model) => {
        retained = model;
        return Promise.resolve();
      });
      assertExists(retained);
      await assertRejects(
        async () => await retained!.doStream({ prompt: [] }),
        TypeError,
        REVOKED,
      );
    });
  });

  it("revokes the judge's model when its call fails or is cancelled", async () => {
    captureRequests();
    await runWithProjectRunInferenceCredential(INFERENCE_TOKEN, async () => {
      let failed: ModelRuntime | undefined;
      await assertRejects(() =>
        withJudgeModel(MANAGED_MODEL, undefined, (model) => {
          failed = model;
          return Promise.reject(new Error("judge call failed"));
        })
      );
      assertExists(failed);
      await assertRejects(async () => await failed!.doStream({ prompt: [] }), TypeError, REVOKED);

      const controller = new AbortController();
      let cancelled: ModelRuntime | undefined;
      let cancelledCall: Promise<unknown> | undefined;
      const judging = withJudgeModel(MANAGED_MODEL, controller.signal, (model) => {
        cancelled = model;
        controller.abort();
        // Sent after the cancellation, before the judge call has settled.
        cancelledCall = Promise.resolve(model.doStream({ prompt: [] })).then(
          () => undefined,
          (error: unknown) => error,
        );
        return cancelledCall;
      });
      await judging;
      assertExists(cancelled);
      const refusal = await cancelledCall;
      assertEquals(refusal instanceof TypeError && refusal.message.includes(REVOKED), true);
    });
  });

  it("calls a project provider's judge model without the run's inference credential", async () => {
    const requests = captureRequests();
    let calls = 0;
    registerModelProvider("project-test", () => ({
      provider: "project-test",
      modelId: "judge",
      doGenerate() {
        calls++;
        return Promise.resolve({ content: [{ type: "text", text: JSON.stringify(VERDICT) }] });
      },
      doStream() {
        throw new Error("doStream should not be called");
      },
    }));

    const result = await runWithProjectRunInferenceCredential(
      INFERENCE_TOKEN,
      () => judges.llm.rubric({ model: "project-test/judge" })(RECORD),
    );

    assertEquals(result, VERDICT);
    assertEquals(calls, 1);
    // Nothing but the run's own catalog load went out, and nothing with the ambient credential.
    assertEquals(requests.filter((request) => !request.catalog), []);
    assertEquals(
      requests.filter((request) => request.authorization !== `Bearer ${INFERENCE_TOKEN}`),
      [],
    );
  });

  it("stops the eval when Veryfront Cloud refuses the run's inference credential", async () => {
    const authorizations: Array<string | null> = [];
    installMockFetch(
      ((input: FetchInput, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.method === "GET" && new URL(request.url).pathname.endsWith("/models")) {
          return Promise.resolve(Response.json(servedCatalogPayload()));
        }
        authorizations.push(request.headers.get("Authorization"));
        return Promise.resolve(Response.json({ error: "Unauthorized" }, { status: 401 }));
      }) as typeof fetch,
    );

    const error = await assertRejects(() =>
      runWithProjectRunInferenceCredential(
        INFERENCE_TOKEN,
        () => judges.llm.rubric({ model: MANAGED_MODEL })(RECORD),
      )
    );

    assertEquals((error as { status?: number }).status, 401);
    assertEquals(authorizations.length > 0, true);
    assertEquals(new Set(authorizations), new Set([`Bearer ${INFERENCE_TOKEN}`]));
  });

  for (const judge of JUDGES) {
    it(`sends the ${judge.name} judge's model call with the run's inference credential`, async () => {
      const requests = captureRequests();

      const result = await runWithProjectRunInferenceCredential(
        INFERENCE_TOKEN,
        () => judge.run(MANAGED_MODEL),
      );

      assertEquals(result, VERDICT);
      assertEquals(requests.some((request) => request.catalog), true);
      assertEquals(requests.some((request) => !request.catalog), true);
      // No request of any kind, catalog included, went out with the ambient credential.
      for (const request of requests) {
        assertEquals(request.authorization, `Bearer ${INFERENCE_TOKEN}`);
        assertEquals(request.origin, "https://api.veryfront.com");
      }
    });

    it(`resolves the ${judge.name} judge's default model with the run's inference credential`, async () => {
      const requests = captureRequests();

      await runWithProjectRunInferenceCredential(INFERENCE_TOKEN, () => judge.run());

      assertEquals(requests.some((request) => request.catalog), true);
      assertEquals(requests.some((request) => !request.catalog), true);
      assertEquals(
        requests.filter((request) => request.authorization !== `Bearer ${INFERENCE_TOKEN}`),
        [],
      );
    });

    it(`keeps the ambient credential for the ${judge.name} judge outside a project run`, async () => {
      const requests = captureRequests();

      const result = await judge.run(MANAGED_MODEL);

      assertEquals(result, VERDICT);
      assertEquals(requests.some((request) => !request.catalog), true);
      assertEquals(
        requests.filter((request) => request.authorization !== `Bearer ${AMBIENT_TOKEN}`),
        [],
      );
    });

    it(`calls an explicit ${judge.name} judge model runtime as given inside a project run`, async () => {
      const requests = captureRequests();
      let calls = 0;
      const model: ModelRuntime = {
        provider: "test",
        modelId: "test/judge",
        doGenerate() {
          calls++;
          return Promise.resolve({
            content: [{ type: "text", text: JSON.stringify(VERDICT) }],
          });
        },
        doStream() {
          throw new Error("doStream should not be called");
        },
      };

      const result = await runWithProjectRunInferenceCredential(
        INFERENCE_TOKEN,
        () => judge.run(model),
      );

      assertEquals(result, VERDICT);
      assertEquals(calls, 1);
      assertEquals(requests, []);
    });
  }
});
