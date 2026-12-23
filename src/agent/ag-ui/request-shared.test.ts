import {
  assertEquals,
  assertExists,
  assertStrictEquals,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { recordRequestPeerFromTransport } from "#veryfront/platform/adapters/runtime/shared/request-peer.ts";
import { createApplicationRequest } from "#veryfront/security/http/application-request.ts";
import { devApprovalGateFor, installDevApprovalGate } from "#veryfront/tool/approval-dev-gate.ts";
import { boundAgUiRequestBody, createAgUiSchemaValidationErrorResponse } from "./request-shared.ts";

describe("AG-UI schema validation responses", () => {
  it("retains each handler label and projects only issue paths and messages", async () => {
    const error = Object.assign(new Error("validation failed"), {
      issues: [{ path: ["messages", 0], message: "Expected text", privateValue: "discard" }],
    });
    for (
      const label of [
        "Invalid AG-UI request",
        "Invalid AG-UI resume request",
        "Invalid AG-UI detached start request",
        "Invalid AG-UI runtime request",
      ]
    ) {
      const response = createAgUiSchemaValidationErrorResponse(error, label);
      assertEquals(response?.status, 400);
      assertEquals(await response?.json(), {
        error: label,
        details: [{ path: ["messages", 0], message: "Expected text" }],
      });
    }
  });
  it("reads the issue list at admission and again for the response", async () => {
    let reads = 0;
    const error = new Error("validation failed");
    Object.defineProperty(error, "issues", {
      get() {
        reads++;
        return reads === 1 ? [] : [{ path: ["tools"], message: "Invalid definition" }];
      },
    });
    const response = createAgUiSchemaValidationErrorResponse(error, "Invalid AG-UI request");
    assertEquals(reads, 2);
    assertEquals(await response?.json(), {
      error: "Invalid AG-UI request",
      details: [{ path: ["tools"], message: "Invalid definition" }],
    });
  });
  it("rejects non-schema values without invoking their issue getter and preserves getter failures", () => {
    let reads = 0;
    const value = {
      get issues() {
        reads++;
        return [];
      },
    };
    assertEquals(createAgUiSchemaValidationErrorResponse(value, "invalid"), undefined);
    assertEquals(reads, 0);
    const failure = new Error("issue read failed");
    const error = new Error("validation failed");
    Object.defineProperty(error, "issues", {
      get() {
        throw failure;
      },
    });
    assertStrictEquals(
      assertThrows(() => createAgUiSchemaValidationErrorResponse(error, "invalid")),
      failure,
    );
  });
});

function agUiRequest(peer?: string, url = "http://localhost:3000/api/ag-ui") {
  const request = new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", host: new URL(url).host },
    body: JSON.stringify({ threadId: crypto.randomUUID(), runId: "run_1", messages: [] }),
  });
  if (peer) {
    recordRequestPeerFromTransport(request, { runtime: "deno", transport: "tcp", hostname: peer });
  }
  return request;
}

describe("AG-UI bounded request provenance", () => {
  let dispose: (() => void) | undefined;
  afterEach(() => {
    dispose?.();
    dispose = undefined;
  });

  it("keeps local admission on the bounded replacement, so dev approvals survive bounding", async () => {
    dispose = installDevApprovalGate();
    const bounded = await boundAgUiRequestBody(agUiRequest("127.0.0.1"), "Invalid AG-UI request");
    assertEquals(bounded instanceof Response, false);
    // The route detaches the bounded request before project code reads it, exactly as the
    // handler does once an `authorize` callback bounds the body ahead of the run.
    const routed = createApplicationRequest(bounded as Request);
    assertExists(devApprovalGateFor(routed, { runId: "run-1" }));
  });

  it("gives the bounded replacement of a remote request no local admission", async () => {
    dispose = installDevApprovalGate();
    const bounded = await boundAgUiRequestBody(agUiRequest("192.0.2.10"), "Invalid AG-UI request");
    const routed = createApplicationRequest(bounded as Request);
    assertEquals(devApprovalGateFor(routed, { runId: "run-1" }), undefined);
  });

  it("adds no local admission while the dev approval channel is off", async () => {
    const bounded = await boundAgUiRequestBody(agUiRequest("127.0.0.1"), "Invalid AG-UI request");
    const routed = createApplicationRequest(bounded as Request);
    dispose = installDevApprovalGate();
    assertEquals(devApprovalGateFor(routed, { runId: "run-1" }), undefined);
  });
});
