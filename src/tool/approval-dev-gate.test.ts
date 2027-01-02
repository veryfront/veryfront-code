import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { recordRequestPeerFromTransport } from "#veryfront/platform/adapters/runtime/shared/request-peer.ts";
import type { ToolExecutionDataEvent } from "./types.ts";
import type { ToolApprovalRequest } from "./approval.ts";
import { requireToolApproval } from "./approval.ts";
import {
  answerDevApproval,
  devApprovalGateFor,
  installDevApprovalGate,
} from "./approval-dev-gate.ts";
import { createApplicationRequest } from "#veryfront/security/http/application-request.ts";
import { getToolApproval } from "#veryfront/react/components/chat/chat/utils/tool-approval.ts";
import { DevToolApprovalHandler } from "#veryfront/server/handlers/dev/dev-tool-approval.handler.ts";
import type { HandlerContext } from "#veryfront/server/handlers/types.ts";

const THREAD = "0d6e8f6a-2a39-4a43-9c55-3f1f9b4c7d10";

function chatRequest(
  peer?: string,
  init: RequestInit = {},
  url = "http://localhost:3000/api/chat",
) {
  const headers = new Headers(init.headers);
  headers.set("host", new URL(url).host);
  const request = new Request(url, { method: "POST", ...init, headers });
  if (peer) {
    recordRequestPeerFromTransport(request, { runtime: "deno", transport: "tcp", hostname: peer });
  }
  return request;
}

function call(events: ToolExecutionDataEvent[], extra: Partial<ToolApprovalRequest> = {}) {
  return {
    toolName: "transfer_funds",
    toolCallId: "call-1",
    input: { amount: 2_000_000 },
    policy: { summary: "Transfer {amount}" },
    publishDataEvent: (event: ToolExecutionDataEvent) => {
      events.push(event);
    },
    ...extra,
  } satisfies ToolApprovalRequest;
}

function lastRequest(events: ToolExecutionDataEvent[]) {
  const data = (events.at(-1) as { data: { inputRequest: Record<string, unknown> } }).data;
  return data.inputRequest;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
});

describe("dev tool approval gate", () => {
  it("is off unless the dev command installed it, so the gated call keeps failing closed", async () => {
    assertEquals(devApprovalGateFor(chatRequest("127.0.0.1"), { runId: "run-1" }), undefined);
    let refused: unknown;
    try {
      await requireToolApproval("transfer_funds", {}, {}, { toolCallId: "call-1" } as never);
    } catch (error) {
      refused = error;
    }
    assert(refused instanceof Error && /no approval channel/.test(refused.message));
  });

  for (
    const [name, request] of [
      ["without transport provenance", () => chatRequest()],
      ["from a remote peer", () => chatRequest("192.0.2.10")],
      [
        "through a proxy",
        () => chatRequest("127.0.0.1", { headers: { "x-forwarded-for": "203.0.113.10" } }),
      ],
      [
        "from another site",
        () => chatRequest("127.0.0.1", { headers: { "sec-fetch-site": "cross-site" } }),
      ],
    ] as const
  ) {
    it(`gives no channel to a chat request ${name}`, () => {
      dispose = installDevApprovalGate();
      assertEquals(devApprovalGateFor(request(), { runId: "run-1" }), undefined);
    });
  }

  it("reaches a project chat route, which sees a detached copy of the local request", () => {
    dispose = installDevApprovalGate();
    // The API router and the agent handler each detach the request before project code runs.
    const routed = createApplicationRequest(createApplicationRequest(chatRequest("127.0.0.1")));
    assertExists(devApprovalGateFor(routed, { runId: "run-1" }));
    // A copy of a remote request, or one the project builds itself, gets nothing.
    assertEquals(
      devApprovalGateFor(createApplicationRequest(chatRequest("192.0.2.10")), { runId: "run-1" }),
      undefined,
    );
    assertEquals(devApprovalGateFor(new Request(routed), { runId: "run-1" }), undefined);
  });

  it("stops carrying local admission once the dev server stops", () => {
    const stop = installDevApprovalGate();
    stop();
    dispose = installDevApprovalGate();
    const before = createApplicationRequest(chatRequest("127.0.0.1"));
    dispose();
    dispose = undefined;
    const after = createApplicationRequest(chatRequest("127.0.0.1"));
    dispose = installDevApprovalGate();
    assertExists(devApprovalGateFor(before, { runId: "run-1" }));
    assertEquals(devApprovalGateFor(after, { runId: "run-1" }), undefined);
  });

  it("keeps a call of a saved chat waiting after its request ends", async () => {
    dispose = installDevApprovalGate();
    const browser = new AbortController();
    const run = new AbortController();
    const gate = devApprovalGateFor(chatRequest("127.0.0.1", { signal: browser.signal }), {
      runId: "run-1",
      threadId: THREAD,
      signal: run.signal,
    });
    assertExists(gate);
    let settled = false;
    const decision = gate(call([])).finally(() => settled = true);
    browser.abort();
    await settle();
    assertEquals(settled, false);
    run.abort();
    assertEquals((await decision).outcome, "withdrawn");
  });

  it("waits for the developer's answer and announces the call as an approval card with a decision url", async () => {
    dispose = installDevApprovalGate();
    const gate = devApprovalGateFor(chatRequest("127.0.0.1"), { runId: "run-1", threadId: THREAD });
    assertExists(gate);
    const events: ToolExecutionDataEvent[] = [];
    const decision = gate(call(events));
    await settle();
    const open = lastRequest(events);
    assertEquals(open.status, "open");
    assertEquals(open.title, "Transfer 2000000");
    assertEquals(open.conversationId, THREAD);
    const url = (open.metadata as { dev_decision_url: string }).dev_decision_url;
    assertEquals(url, `/_veryfront/dev/tool-approvals/${open.id}`);

    // The chat reads it as an approval it may decide.
    const tool = { type: "tool-transfer_funds", toolCallId: "call-1" } as never;
    const card = getToolApproval(tool, [
      {
        type: "data-veryfront.input_request.lifecycle",
        data: (events[0] as { data: unknown }).data,
      },
    ] as never);
    assertEquals(card?.devDecisionUrl, url);

    assert(answerDevApproval(String(open.id), "approve"));
    assertEquals((await decision).outcome, "approved");
    assertEquals(lastRequest(events).status, "submitted");
    assertEquals(lastRequest(events).metadata, { decision: "approved" });
    // Settled once: a second answer finds nothing waiting.
    assertEquals(answerDevApproval(String(open.id), "deny"), false);
  });

  it("denies, withdraws on abort, and withdraws what still waits when the dev server stops", async () => {
    dispose = installDevApprovalGate();
    const gate = devApprovalGateFor(chatRequest("127.0.0.1"), { runId: "run-1" })!;
    const events: ToolExecutionDataEvent[] = [];

    const denied = gate(call(events));
    await settle();
    answerDevApproval(String(lastRequest(events).id), "deny");
    assertEquals((await denied).outcome, "denied");

    const controller = new AbortController();
    const aborted = gate(call(events), controller.signal);
    await settle();
    controller.abort();
    assertEquals((await aborted).outcome, "withdrawn");
    assertEquals(lastRequest(events).status, "cancelled");

    const waiting = gate(call(events));
    await settle();
    dispose();
    dispose = undefined;
    // Nobody answered, so the call is withdrawn, not denied by the developer.
    const stopped = await waiting;
    assertEquals(stopped.outcome, "withdrawn");
    assertEquals(stopped.checker, undefined);
    assertEquals(lastRequest(events).status, "cancelled");

    // A run that took the gate before the stop and reaches its next gated call after it.
    assertEquals((await gate(call(events))).outcome, "withdrawn");
  });

  it("withdraws a waiting call when the chat request is cancelled", async () => {
    dispose = installDevApprovalGate();
    const chat = new AbortController();
    const gate = devApprovalGateFor(chatRequest("127.0.0.1", { signal: chat.signal }), {
      runId: "run-1",
    })!;
    const events: ToolExecutionDataEvent[] = [];
    const waiting = gate(call(events));
    await settle();
    const id = String(lastRequest(events).id);
    chat.abort();
    assertEquals((await waiting).outcome, "withdrawn");
    // Stopped: a late answer finds nothing to approve.
    assertEquals(answerDevApproval(id, "approve"), false);
  });

  it("expires when nobody answers in time", async () => {
    dispose = installDevApprovalGate();
    const gate = devApprovalGateFor(chatRequest("127.0.0.1"), { runId: "run-1" })!;
    const events: ToolExecutionDataEvent[] = [];
    const decision = await gate(call(events, { policy: { expiresInSeconds: 0.01 } }));
    assertEquals(decision.outcome, "expired");
    assertEquals(lastRequest(events).status, "expired");
  });
});

describe("dev tool approval route", () => {
  const ctx = { isLocalProject: true, securityConfig: undefined } as unknown as HandlerContext;
  const post = (id: string, body: string) =>
    chatRequest(
      "127.0.0.1",
      { body, headers: { "content-type": "application/json" } },
      `http://localhost:3000/_veryfront/dev/tool-approvals/${id}`,
    );

  it("settles the waiting call from a loopback request, and answers 404 for anything else", async () => {
    dispose = installDevApprovalGate();
    const gate = devApprovalGateFor(chatRequest("127.0.0.1"), { runId: "run-1" })!;
    const events: ToolExecutionDataEvent[] = [];
    const decision = gate(call(events));
    await settle();
    const id = String(lastRequest(events).id);

    const bad = await new DevToolApprovalHandler().handle(post(id, '{"decision":"maybe"}'), ctx);
    assertEquals(bad.response?.status, 400);
    const ok = await new DevToolApprovalHandler().handle(post(id, '{"decision":"approve"}'), ctx);
    assertEquals(ok.response?.status, 200);
    assertEquals((await decision).outcome, "approved");
    const again = await new DevToolApprovalHandler().handle(post(id, '{"decision":"deny"}'), ctx);
    assertEquals(again.response?.status, 404);
  });

  it("is not there when the dev command did not install the channel", async () => {
    const result = await new DevToolApprovalHandler().handle(
      post(crypto.randomUUID(), '{"decision":"approve"}'),
      ctx,
    );
    assertEquals(result.response?.status, 404);
  });
});
