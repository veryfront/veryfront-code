import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { appendConversationRunEvents } from "#veryfront/agent/conversation/durable.ts";
import {
  _resetShimForTests,
  setGlobalTracerProvider,
  type Span,
} from "#veryfront/observability/tracing/api-shim.ts";

const CANONICAL_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const API_URL = "https://api.example.com";
const AUTH_TOKEN = "token-123";
const CONVERSATION_ID = "11111111-1111-4111-a111-111111111111";
const MESSAGE_ID = "22222222-2222-4222-a222-222222222222";

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("agent/durable append tracing", () => {
  afterEach(() => {
    _resetShimForTests();
  });

  it("traces canonical append types and counts without event contents", async () => {
    const spans: { name: string; attributes: unknown; ended: boolean }[] = [];
    setGlobalTracerProvider({
      getTracer: () => ({
        startActiveSpan: () => {
          throw new Error("Unexpected active span");
        },
        startSpan: (name, options) => {
          const recorded = { name, attributes: options?.attributes, ended: false };
          spans.push(recorded);
          const span: Span = {
            setAttribute: () => span,
            setAttributes: () => span,
            setStatus: () => span,
            recordException: () => undefined,
            addEvent: () => span,
            end: () => {
              recorded.ended = true;
            },
            spanContext: () => ({ traceId: "1".repeat(32), spanId: "2".repeat(16), traceFlags: 1 }),
            updateName: () => undefined,
          };
          return span;
        },
      }),
    });
    await appendConversationRunEvents({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_root_1",
      events: [{ type: "STEP_STARTED", stepId: MESSAGE_ID, stepName: "private-content" }],
      runtimeObservations: [{
        eventIndex: 0,
        observation: { version: 1, kind: "step_started", stepId: MESSAGE_ID },
      }],
      fetch: () =>
        Promise.resolve(
          jsonResponse({
            latest_event_id: 7,
            latest_external_event_sequence: 9,
            appended_count: 1,
            run: {
              run_id: "run_root_1",
              conversation_id: CONVERSATION_ID,
              latest_event_id: 7,
              latest_external_event_sequence: 9,
            },
          }, 200),
        ),
    });
    assertEquals(spans, [{
      name: "chat.appendRunEvents",
      attributes: {
        "run.event.count": 1,
        "run.event.types": ["STEP_STARTED"],
        "run.observation.kinds": ["step_started"],
      },
      ended: true,
    }]);
    const originalHas = Set.prototype.has;
    const originalIncludes = Array.prototype.includes;
    try {
      Set.prototype.has = () => true;
      Array.prototype.includes = () => true;
      await assertRejects(
        () =>
          appendConversationRunEvents({
            canonicalRunId: CANONICAL_ID,
            authToken: AUTH_TOKEN,
            apiUrl: API_URL,
            conversationId: CONVERSATION_ID,
            runId: "run_root_1",
            events: [{ type: "private-custom-type", value: "private-content" }],
            fetch: () => Promise.reject(new Error("private-transport-error")),
          }),
        Error,
        "private-transport-error",
      );
      await assertRejects(() =>
        appendConversationRunEvents({
          canonicalRunId: CANONICAL_ID,
          authToken: AUTH_TOKEN,
          apiUrl: API_URL,
          conversationId: CONVERSATION_ID,
          runId: "run_root_1",
          events: [{ type: "STEP_STARTED", stepId: MESSAGE_ID }],
          runtimeObservations: [{
            eventIndex: 0,
            observation: {
              version: 1,
              kind: "private-observation-kind",
              stepId: MESSAGE_ID,
            } as never,
          }],
          fetch: () => {
            throw new Error("must not dispatch malformed observation");
          },
        })
      );
    } finally {
      Set.prototype.has = originalHas;
      Array.prototype.includes = originalIncludes;
    }
    assertEquals(spans[1], {
      name: "chat.appendRunEvents",
      attributes: {
        "run.event.count": 1,
        "run.event.types": ["unknown"],
        "run.observation.kinds": [],
      },
      ended: true,
    });
    assertEquals(spans[2], {
      name: "chat.appendRunEvents",
      attributes: {
        "run.event.count": 1,
        "run.event.types": ["STEP_STARTED"],
        "run.observation.kinds": ["unknown"],
      },
      ended: true,
    });
  });
});
