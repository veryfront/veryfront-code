import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ToolExecutionContext } from "#veryfront/tool";
import type { HostedDelegatedUserApiJsonWrite } from "./delegated-user-credential.ts";
import {
  callWithApproval,
  type DelegatedApprovalDescription,
  HOSTED_DELEGATED_USER_APPROVAL_TOOL_RUNNING_TIMEOUT_MS,
  HOSTED_DELEGATED_USER_LONG_RUNNING_TOOL_NAMES,
  HOSTED_DELEGATED_USER_TOOL_RUNNING_TIMEOUT_MS_BY_TOOL_NAME,
  waitForDelegatedApproval,
} from "./delegated-user-approval.ts";
import type { HostedDelegatedUserApi } from "./delegated-user-http.ts";

const RUN_ID = "run_root_1";
const APPROVAL_ID = "70000000-7000-4000-8000-700000000002";
const START_MS = Date.parse("2026-12-05T10:00:00.000Z");
const EXPIRES_AT = new Date(START_MS + 10 * 60_000).toISOString();
const PATH = "/projects/bright-mountain/widgets/blue";
const STATUS_PATH = `/runs/${RUN_ID}/delegated-approvals/${APPROVAL_ID}`;

type Sent = { path: string; write: HostedDelegatedUserApiJsonWrite };

/** A delegated API whose change answers `change` and whose status reads answer `statuses` in turn. */
function fakeApi(change: () => Response, statuses: Array<() => Response>) {
  const sent: Sent[] = [];
  const read: string[] = [];
  let index = 0;
  const api: HostedDelegatedUserApi = {
    runId: RUN_ID,
    capabilities: () => [],
    sendJson: (path, write) => {
      sent.push({ path, write });
      return Promise.resolve(change());
    },
    request: (path) => {
      read.push(path);
      const next = statuses[Math.min(index, statuses.length - 1)]!;
      index++;
      return Promise.resolve(path === STATUS_PATH ? next() : Response.json({}, { status: 500 }));
    },
  };
  return { api, sent, read };
}

function fakeClock() {
  let now = START_MS;
  return {
    now: () => now,
    sleep: (ms: number, signal: AbortSignal | undefined) => {
      signal?.throwIfAborted();
      now += ms;
      return Promise.resolve();
    },
  };
}

function approvalRequired(): Response {
  return Response.json({
    slug: "approval-required",
    detail: "This change needs the person's approval.",
    approval_id: APPROVAL_ID,
    expires_at: EXPIRES_AT,
  }, { status: 403 });
}

function approvalStatus(status: string, result: unknown = null): Response {
  return Response.json({ approval_id: APPROVAL_ID, status, expires_at: EXPIRES_AT, result });
}

type Renamed = { renamed: unknown; approved: boolean };

const describeRename: DelegatedApprovalDescription<Renamed> = {
  target: 'the widget "blue"',
  action: 'renaming the widget "blue"',
  done: "renamed",
  checkFirst: "Read the widget back before you try again.",
  noRetry: "Do not rename it another way.",
  executed: (renamed, approved) => ({ renamed, approved }),
};

function call(context?: Partial<ToolExecutionContext>) {
  return {
    context: { toolCallId: "call_rename_1", ...context } as ToolExecutionContext,
    clock: fakeClock(),
    toolName: "user_widget_rename",
  };
}

const REQUEST = { method: "PATCH" as const, path: PATH, body: { name: "Blue" } };

describe("agent/hosted/delegated-user-approval callWithApproval", () => {
  it("sends the request once with its method, path, body and call id", async () => {
    const { api, sent } = fakeApi(() => Response.json({ name: "Blue" }), []);
    const result = await callWithApproval(api, REQUEST, describeRename, call());
    assertEquals(result, { renamed: { name: "Blue" }, approved: false });
    assertEquals(sent.length, 1);
    assertEquals(sent[0]!.path, PATH);
    assertEquals(sent[0]!.write.method, "PATCH");
    assertEquals(sent[0]!.write.body, { name: "Blue" });
    assertEquals(sent[0]!.write.toolCallId, "call_rename_1");
    assert(typeof sent[0]!.write.idempotencyKey === "string");
  });

  it("returns the described result once the person approves and the action ran", async () => {
    const { api, read } = fakeApi(approvalRequired, [
      () => approvalStatus("approved"),
      () => approvalStatus("executed", { http_status: 200, body: { name: "Blue" } }),
    ]);
    const result = await callWithApproval(api, REQUEST, describeRename, call());
    assertEquals(result, { renamed: { name: "Blue" }, approved: true });
    assertEquals(read, [STATUS_PATH, STATUS_PATH]);
  });

  it("names the action in a denial and an expiry", async () => {
    const denied = fakeApi(approvalRequired, [() => approvalStatus("denied")]);
    assertEquals(await callWithApproval(denied.api, REQUEST, describeRename, call()), {
      status: "not_approved",
      outcome: "denied",
      tool: "user_widget_rename",
      message:
        'The person denied renaming the widget "blue". Nothing was renamed. Do not rename it another way.',
    });
    const expired = fakeApi(approvalRequired, [() => approvalStatus("expired")]);
    const refusal = await callWithApproval(expired.api, REQUEST, describeRename, call());
    assertEquals(
      (refusal as { message?: string }).message,
      'The approval for the widget "blue" expired before the person decided. Nothing was renamed. Do not rename it another way.',
    );
  });

  it("includes the person's denial comment without changing the refusal", async () => {
    const { api } = fakeApi(approvalRequired, [
      () => approvalStatus("denied", { comment: "Use a newer release." }),
    ]);
    const result = await callWithApproval(api, REQUEST, describeRename, call());
    assertEquals(result, {
      status: "not_approved",
      outcome: "denied",
      tool: "user_widget_rename",
      message:
        'The person denied renaming the widget "blue". Nothing was renamed. Do not rename it another way. Person’s comment: "Use a newer release."',
    });
  });

  it("bounds a long denial comment and marks the truncation", async () => {
    const { api } = fakeApi(approvalRequired, [
      () => approvalStatus("denied", { comment: "a".repeat(500) }),
    ]);
    const result = await callWithApproval(api, REQUEST, describeRename, call());
    assertEquals(
      (result as { message?: string }).message?.endsWith(`Person’s comment: "${"a".repeat(119)}…"`),
      true,
    );
  });

  it("ends an outcome that is not known with the described check", async () => {
    const cases: Array<[() => Response, string]> = [
      [
        () => approvalStatus("failed", { http_status: 409 }),
        'The person approved renaming the widget "blue", but Veryfront refused it when it ran (409), so it was most likely not renamed. Read the widget back before you try again.',
      ],
      [
        () => approvalStatus("unknown"),
        'The person approved renaming the widget "blue", but Veryfront does not know whether it ran. Read the widget back before you try again.',
      ],
      [
        () => Response.json({}, { status: 404 }),
        'The agent can no longer follow the approval for the widget "blue". Read the widget back before you try again.',
      ],
    ];
    for (const [status, message] of cases) {
      const { api } = fakeApi(approvalRequired, [status]);
      const error = await assertRejects(() =>
        callWithApproval(api, REQUEST, describeRename, call())
      );
      assertEquals((error as Error).message, message);
    }
  });

  it("stops waiting when the call is cancelled", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled by the person");
    const { api, read } = fakeApi(approvalRequired, [() => {
      controller.abort(reason);
      return approvalStatus("pending");
    }]);
    const error = await assertRejects(() =>
      callWithApproval(
        api,
        REQUEST,
        describeRename,
        call({ abortSignal: controller.signal }),
      )
    );
    assertEquals(error, reason);
    assertEquals(read.length, 1);
  });
});

describe("agent/hosted/delegated-user-approval park on the card", () => {
  function parkRequired(): Response {
    return Response.json({
      slug: "approval-required",
      detail: "This change needs the person's approval.",
      approval_id: APPROVAL_ID,
      expires_at: EXPIRES_AT,
      wait: "park",
    }, { status: 403 });
  }

  it("names the call and the approval for the control plane to park the run on", async () => {
    const published: unknown[] = [];
    const { api } = fakeApi(parkRequired, [() => approvalStatus("denied")]);
    await callWithApproval(
      api,
      REQUEST,
      describeRename,
      call({ publishDataEvent: (event) => void published.push(event) }),
    );
    const value = { approval_id: APPROVAL_ID, tool_call_id: "call_rename_1" };
    assertEquals(published, [{
      type: "veryfront.delegated_approval_park",
      name: "veryfront.delegated_approval_park",
      data: value,
      value,
    }]);
  });

  it("stops when the control plane parks the run, having read the card no more than it must", async () => {
    const controller = new AbortController();
    const parked = new Error("delegated_approval_park");
    const { api, read } = fakeApi(parkRequired, [() => approvalStatus("pending")]);
    const error = await assertRejects(() =>
      callWithApproval(
        api,
        REQUEST,
        describeRename,
        call({
          abortSignal: controller.signal,
          publishDataEvent: () => controller.abort(parked),
        }),
      )
    );
    assertEquals(error, parked);
    assertEquals(read, []);
  });

  it("follows the card as an attended call does when the run is not parked", async () => {
    const { api } = fakeApi(parkRequired, [
      () => approvalStatus("executed", { http_status: 200, body: { name: "Blue" } }),
    ]);
    const result = await callWithApproval(
      api,
      REQUEST,
      describeRename,
      call({ publishDataEvent: () => {} }),
    );
    assertEquals(result, { renamed: { name: "Blue" }, approved: true });
  });

  it("announces no park without a run event channel, or for an attended card", async () => {
    const withoutChannel = fakeApi(parkRequired, [() => approvalStatus("denied")]);
    await callWithApproval(withoutChannel.api, REQUEST, describeRename, call());
    const published: unknown[] = [];
    const attended = fakeApi(approvalRequired, [() => approvalStatus("denied")]);
    await callWithApproval(
      attended.api,
      REQUEST,
      describeRename,
      call({ publishDataEvent: (event) => void published.push(event) }),
    );
    assertEquals(published, []);
  });
});

describe("agent/hosted/delegated-user-approval long-running tools", () => {
  it("caps each name an approval tool is offered under", () => {
    for (const name of HOSTED_DELEGATED_USER_LONG_RUNNING_TOOL_NAMES) {
      assertEquals(
        HOSTED_DELEGATED_USER_TOOL_RUNNING_TIMEOUT_MS_BY_TOOL_NAME[name],
        HOSTED_DELEGATED_USER_APPROVAL_TOOL_RUNNING_TIMEOUT_MS,
      );
    }
  });
});

describe("agent/hosted/delegated-user-approval wait before the run stops", () => {
  const pending = () => Promise.resolve({ status: 200, body: { status: "pending" } });

  it("ends by the given instant and says the run is ending", async () => {
    const clock = fakeClock();
    let reads = 0;
    const outcome = await waitForDelegatedApproval(
      () => {
        reads += 1;
        return pending();
      },
      START_MS + 10 * 60_000,
      undefined,
      clock,
      { endsByMs: START_MS + 90_000 },
    );
    assertEquals(outcome, { status: "timed_out", approved: false, runEnding: true });
    assertEquals(clock.now() - START_MS, 90_000);
    assert(reads >= 1);
  });

  it("starts no read once the run's reporting deadline has passed", async () => {
    const clock = fakeClock();
    let reads = 0;
    const outcome = await waitForDelegatedApproval(
      () => {
        reads += 1;
        return pending();
      },
      START_MS + 10 * 60_000,
      undefined,
      clock,
      { endsByMs: START_MS - 5_000 },
    );
    assertEquals(outcome, { status: "timed_out", approved: false, runEnding: true });
    assertEquals([reads, clock.now()], [0, START_MS]);
  });

  it("cancels a slow read at the run's reporting deadline", async () => {
    const clock = fakeClock();
    let cancelled = false;
    const outcome = await waitForDelegatedApproval(
      // A read that answers only when it is cancelled.
      (signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            cancelled = true;
            reject(new Error("cancelled"));
          }, { once: true });
        }),
      START_MS + 10 * 60_000,
      undefined,
      clock,
      // The first poll waits a second; the read then has 20 ms before the deadline.
      { endsByMs: START_MS + 1_020 },
    );
    assertEquals(outcome, { status: "timed_out", approved: false, runEnding: true });
    assertEquals(cancelled, true);
  });

  it("is a plain time-out when the card's own end comes first", async () => {
    const clock = fakeClock();
    const outcome = await waitForDelegatedApproval(
      pending,
      START_MS + 60_000,
      undefined,
      clock,
      { endsByMs: START_MS + 5 * 60_000 },
    );
    assertEquals(outcome, { status: "timed_out", approved: false });
  });
});
