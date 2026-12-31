import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createEmptyDiscoveryResult } from "#veryfront/discovery";
import { BrokerIngressError } from "#veryfront/agent/service/broker-ingress.ts";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import { AgentStreamHandler, captureRunCanceller } from "./agent-stream.handler.ts";
import {
  claimAccountAgentDispatchAdmission,
  type ClaimRunAdmission,
  claimWithHostIntrinsics,
  createForwardClock,
  ownFunction,
  requireAdmittedDispatch,
  sameProjectId,
  servesAccountAgentProtocolV2,
} from "./account-agent-protocol.ts";
import { createControlPlaneSignature } from "./internal-agent-run.test-helpers.ts";
import { FSAdapterWrapper } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { readHostDedicatedProjectId } from "#veryfront/security/host-execution-policy.ts";
import {
  createAgentStreamRequestBody,
  createSourceCapableAgentStreamContext as createCtx,
} from "./agent-stream.handler.test-helpers.ts";

const persistence = {
  canonicalRunId: "40000000-1000-4000-8000-100000000001",
  latestEventId: 7,
  latestExternalEventSequence: 3,
};

function claimInput(overrides: Partial<Parameters<typeof claimAccountAgentDispatchAdmission>[0]>) {
  const calls: Parameters<ClaimRunAdmission>[0][] = [];
  return {
    calls,
    input: {
      apiUrl: "https://api.example.com",
      authToken: "invocation-token",
      terminalToken: "terminal-token",
      projectId: "10000000-1000-4000-8000-100000000005",
      runId: "run_1",
      sourceIsBranch: false,
      crossProjectWithoutInference: false,
      crossProjectWithoutSource: false,
      persistence,
      deadlineAt: undefined as string | undefined,
      signal: new AbortController().signal,
      now: () => Date.parse("2026-12-03T12:00:00.000Z"),
      claim: async (input: Parameters<ClaimRunAdmission>[0]) => {
        calls.push(input);
      },
      ...overrides,
    },
  };
}

describe("account-agent protocol version 2", () => {
  it("is served only for the project an executing multi-project runtime is pinned to", () => {
    const pin = "10000000-1000-4000-8000-10000000000a";
    const pinned = {
      adapter: {
        fs: { isMultiProjectMode: () => true, runWithContext: () => Promise.resolve() },
      },
      allowHostProjectCodeExecution: true,
      dedicatedProjectId: pin,
    };
    assertEquals(servesAccountAgentProtocolV2(pinned, pin), true);
    // UUID spelling does not change which project is pinned.
    assertEquals(servesAccountAgentProtocolV2(pinned, pin.toUpperCase()), true);
    const { dedicatedProjectId: _pin, ...unpinned } = pinned;
    for (
      const [ctx, projectId] of [
        [pinned, "20000000-1000-4000-8000-100000000005"],
        [pinned, undefined],
        [unpinned, pin],
        // An inherited pin is not the operator's.
        [Object.assign(Object.create({ dedicatedProjectId: pin }), unpinned), pin],
        [{ ...pinned, allowHostProjectCodeExecution: false }, pin],
        // A single-project filesystem cannot load a pinned release, even when
        // the request also prepares hosted config.
        [{ ...pinned, adapter: { fs: {} } }, pin],
        // Multi-project mode without a way to enter another source.
        [{ ...pinned, adapter: { fs: { isMultiProjectMode: () => true } } }, pin],
        [{
          ...pinned,
          adapter: { fs: { isMultiProjectMode: () => false } },
          prepareHostedConfigContext: () => {},
        }, pin],
      ] as const
    ) assertEquals(servesAccountAgentProtocolV2(ctx, projectId), false);
  });

  it("is served on an unpinned runtime only by the operator's shared opt-in", () => {
    const projectId = "20000000-1000-4000-8000-100000000005";
    const shared = {
      adapter: {
        fs: { isMultiProjectMode: () => true, runWithContext: () => Promise.resolve() },
      },
      allowHostProjectCodeExecution: true,
      sharedAccountAgents: true,
    };
    assertEquals(servesAccountAgentProtocolV2(shared, projectId), true);
    const { sharedAccountAgents: _optIn, ...withoutOptIn } = shared;
    for (
      const [ctx, id] of [
        [withoutOptIn, projectId],
        [{ ...shared, sharedAccountAgents: "true" }, projectId],
        // An inherited opt-in is not the operator's.
        [Object.assign(Object.create({ sharedAccountAgents: true }), withoutOptIn), projectId],
        [shared, undefined],
        [{ ...shared, allowHostProjectCodeExecution: false }, projectId],
        [{ ...shared, adapter: { fs: {} } }, projectId],
        // A pin always wins: the opt-in never widens a pinned runtime.
        [{ ...shared, dedicatedProjectId: "10000000-1000-4000-8000-10000000000a" }, projectId],
        [{ ...shared, dedicatedProjectId: null }, projectId],
      ] as const
    ) assertEquals(servesAccountAgentProtocolV2(ctx, id), false);
  });

  it("requires the explicit grant when the filesystem changes its reported mode", () => {
    const pin = "10000000-1000-4000-8000-10000000000a";
    let calls = 0;
    const ctx = {
      adapter: { fs: { isMultiProjectMode: () => ++calls === 1, runWithContext: () => {} } },
      dedicatedProjectId: pin,
    };
    assertEquals(servesAccountAgentProtocolV2(ctx, pin), false);
    calls = 0;
    const granted = { ...ctx, allowHostProjectCodeExecution: true };
    assertEquals(servesAccountAgentProtocolV2(granted, pin), true);
    assertEquals(calls, 1);
  });

  it("uses the host filesystem wrapper's own mode, not a replaced method", () => {
    const pin = "10000000-1000-4000-8000-10000000000a";
    const fs = Object.create(FSAdapterWrapper.prototype);
    Object.defineProperty(fs, "isMultiProjectMode", { value: () => true });
    let result: unknown;
    try {
      result = servesAccountAgentProtocolV2({
        adapter: { fs },
        allowHostProjectCodeExecution: true,
        dedicatedProjectId: pin,
      }, pin);
    } catch (error) {
      // The captured method rejects an object that is not a real wrapper.
      result = error instanceof TypeError ? "refused" : error;
    }
    assertEquals(result, "refused");
  });

  it("reads the operator pin as a host-owned UUID only", () => {
    assertEquals(
      readHostDedicatedProjectId(" 10000000-1000-4000-8000-10000000000A "),
      "10000000-1000-4000-8000-10000000000a",
    );
    for (const value of [undefined, "", "proj-1", "10000000-1000-4000-8000-1000000000050"]) {
      assertEquals(readHostDedicatedProjectId(value), undefined);
    }
  });

  it("claims the exact dispatch cursor", async () => {
    const { calls, input } = claimInput({});
    await claimAccountAgentDispatchAdmission(input);
    assertEquals(calls.length, 1);
    assertEquals(calls[0], {
      apiUrl: "https://api.example.com",
      authToken: "invocation-token",
      terminalAuthToken: "terminal-token",
      projectId: "10000000-1000-4000-8000-100000000005",
      runId: "run_1",
      canonicalRunId: persistence.canonicalRunId,
      latestEventId: 7,
      latestExternalEventSequence: 3,
      timeoutMs: undefined,
      signal: input.signal,
    });
  });

  it("bounds the claim by the remaining signed deadline", async () => {
    const { calls, input } = claimInput({ deadlineAt: "2026-12-03T12:00:02.500Z" });
    await claimAccountAgentDispatchAdmission(input);
    assertEquals(calls[0]?.timeoutMs, 2_500);
  });

  for (const deadlineAt of ["2026-12-03T12:00:00.000Z", "2026-12-03T11:59:00.000Z", "invalid"]) {
    it(`refuses an expired dispatch (${deadlineAt}) without consuming its admission`, async () => {
      const { calls, input } = claimInput({ deadlineAt });
      const error = await assertRejects(
        () => claimAccountAgentDispatchAdmission(input),
        BrokerIngressError,
      ) as BrokerIngressError;
      assertEquals(error.status, 409);
      assertEquals(calls.length, 0);
    });
  }

  it("returns a check that refuses the run once its deadline passes", async () => {
    let clock = Date.parse("2026-12-03T12:00:00.000Z");
    const { input } = claimInput({ deadlineAt: "2026-12-03T12:00:01.000Z", now: () => clock });
    const { assertBeforeDeadline } = await claimAccountAgentDispatchAdmission(input);
    assertBeforeDeadline();
    clock += 1_000;
    const error = (() => {
      try {
        assertBeforeDeadline();
      } catch (caught) {
        return caught;
      }
    })();
    assertEquals(error instanceof BrokerIngressError && error.status, 409);
  });

  it("reads seams only from own data properties", () => {
    const own = () => 1;
    assertEquals(ownFunction({ now: own }, "now"), own);
    assertEquals(ownFunction(Object.create({ now: own }), "now"), undefined);
    assertEquals(
      ownFunction(Object.defineProperty({}, "now", { get: () => own }), "now"),
      undefined,
    );
    assertEquals(ownFunction({ now: 1 }, "now"), undefined);
  });

  it("ignores an inherited claim and clock", async () => {
    const inheritedCalls: unknown[] = [];
    const { calls, input } = claimInput({});
    const base = Object.create({
      claim: (claim: unknown) => {
        inheritedCalls.push(claim);
        return Promise.resolve();
      },
      now: () => 0,
    });
    const { claim, now: _now, ...rest } = input;
    const inherited = Object.assign(base, rest, {
      deadlineAt: "2000-01-01T00:00:00.000Z",
    }) as typeof input;
    // The inherited clock would make the expired deadline look live, and the
    // inherited claim would receive the credentials.
    await assertRejects(() => claimAccountAgentDispatchAdmission(inherited), BrokerIngressError);
    assertEquals(inheritedCalls.length, 0);
    assertEquals(calls.length, 0);
    void claim;
  });

  it("cancels an admitted run and its pending preparation at the signed deadline", async () => {
    const { input } = claimInput({
      deadlineAt: new Date(Date.now() + 30).toISOString(),
      now: () => Date.now(),
    });
    const admitted = await claimAccountAgentDispatchAdmission(input);
    const cancelled = Promise.withResolvers<void>();
    const guard = admitted.armDeadline(() => cancelled.resolve());
    // Preparation that never settles is cut off by the deadline.
    const error = await assertRejects(
      () => guard.race(new Promise<never>(() => {})),
      BrokerIngressError,
    ) as BrokerIngressError;
    await cancelled.promise;
    assertEquals(error.status, 409);
    assertEquals(guard.passed, true);
    assertEquals(guard.signal.aborted, true);
  });

  it("lets work that settles first through, and stops when disarmed", async () => {
    // The clock reaches the deadline only once the guard is disarmed.
    let time = Date.parse("2026-12-03T12:00:00.000Z");
    const { input } = claimInput({
      deadlineAt: new Date(time + 20).toISOString(),
      now: () => time,
    });
    const admitted = await claimAccountAgentDispatchAdmission(input);
    let fired = false;
    const guard = admitted.armDeadline(() => {
      fired = true;
    });
    assertEquals(await guard.race(Promise.resolve("ready")), "ready");
    guard.stop();
    time += 20;
    await new Promise((resolve) => setTimeout(resolve, 40));
    assertEquals(fired, false);
    assertEquals(guard.passed, false);
  });

  it("re-checks the absolute deadline on each wake instead of cancelling early", async () => {
    const base = Date.parse("2026-12-03T12:00:00.000Z");
    // Two reads during the claim, then the first wake finds the deadline
    // ahead (as after a clock correction) and a later wake reaches it.
    const readings = [base, base, base, base + 10, base + 20];
    let reads = 0;
    const { input } = claimInput({
      deadlineAt: new Date(base + 20).toISOString(),
      now: () => readings[Math.min(reads++, readings.length - 1)]!,
    });
    const admitted = await claimAccountAgentDispatchAdmission(input);
    const cancelled = Promise.withResolvers<number>();
    admitted.armDeadline(() => cancelled.resolve(reads));
    assertEquals(await cancelled.promise >= 5, true);
  });

  it("wakes at least every second however far away the deadline is", async () => {
    let clock = Date.parse("2026-12-03T12:00:00.000Z");
    const { input } = claimInput({
      deadlineAt: "2026-12-03T13:00:00.000Z",
      now: () => clock,
    });
    const admitted = await claimAccountAgentDispatchAdmission(input);
    const cancelled = Promise.withResolvers<void>();
    const guard = admitted.armDeadline(() => cancelled.resolve());
    // A forward clock correction past the deadline is noticed on the next wake.
    clock += 2 * 60 * 60 * 1_000;
    await cancelled.promise;
    assertEquals(guard.passed, true);
  });

  it("reports when abandoned work settles so its result can be discarded", async () => {
    const { input } = claimInput({
      deadlineAt: new Date(Date.now() + 20).toISOString(),
      now: () => Date.now(),
    });
    const admitted = await claimAccountAgentDispatchAdmission(input);
    const guard = admitted.armDeadline(() => {});
    const work = Promise.withResolvers<string>();
    const outcomes: unknown[] = [];
    await assertRejects(
      () => guard.race(work.promise, (value, dropped) => outcomes.push([value, dropped])),
      BrokerIngressError,
    );
    assertEquals(outcomes, []);
    work.resolve("late");
    await work.promise;
    assertEquals(outcomes, [["late", true]]);
  });

  it("compares project IDs in any letter case", () => {
    assertEquals(sameProjectId("ABCDEF11", "abcdef11"), true);
    assertEquals(sameProjectId("abcdef11", "abcdef12"), false);
    assertEquals(sameProjectId(undefined, undefined), false);
  });

  it("keeps the signed deadline after detached acceptance releases the request", async () => {
    const base = Date.now();
    let now = base;
    const { input } = claimInput({ deadlineAt: new Date(base + 20).toISOString(), now: () => now });
    const admitted = await claimAccountAgentDispatchAdmission(input);
    const request = new AbortController();
    let cancelled = 0;
    const guard = admitted.armDeadline(() => {
      cancelled++;
    }, request.signal);
    try {
      guard.detachRequest();
      request.abort();
      guard.assertActive();
      assertEquals(guard.signal.aborted, false);
      assertEquals(cancelled, 0);
      now += 20;
      const error = await assertRejects(
        () => guard.race(new Promise<never>(() => {})),
        BrokerIngressError,
      ) as BrokerIngressError;
      assertEquals(error.status, 409);
      assertEquals(cancelled, 1);
      assertEquals(guard.passed, true);
    } finally {
      guard.stop();
    }
  });

  it("stops preparation when the control-plane request ends", async () => {
    const { input } = claimInput({
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      now: () => Date.now(),
    });
    const admitted = await claimAccountAgentDispatchAdmission(input);
    const request = new AbortController();
    let cancelled = 0;
    const guard = admitted.armDeadline(() => {
      cancelled += 1;
    }, request.signal);
    const pending = guard.race(new Promise<never>(() => {}));
    guard.assertActive();
    request.abort();
    const error = await assertRejects(() => pending, BrokerIngressError) as BrokerIngressError;
    assertEquals(error.status, 503);
    assertEquals(cancelled, 1);
    assertEquals(guard.signal.aborted, true);
    assertEquals(guard.passed, false);
    let thrown: unknown;
    try {
      guard.assertActive();
    } catch (caught) {
      thrown = caught;
    }
    assertEquals(thrown, error);
    guard.repeatCancellation();
    assertEquals(cancelled, 2);
  });

  it("binds cancellation to the host session manager method", () => {
    const manager = new AgentRunSessionManager();
    const cancel = captureRunCanceller(manager);
    let replacedCalls = 0;
    Object.defineProperty(manager, "cancelRun", {
      value: () => {
        replacedCalls += 1;
        return false;
      },
    });
    cancel("run_unknown");
    assertEquals(replacedCalls, 0);
  });

  it("cancels at once when the deadline has already passed", async () => {
    let clock = Date.parse("2026-12-03T12:00:00.000Z");
    const { input } = claimInput({ deadlineAt: "2026-12-03T12:00:01.000Z", now: () => clock });
    const admitted = await claimAccountAgentDispatchAdmission(input);
    clock += 2_000;
    let cancelled = 0;
    const guard = admitted.armDeadline(() => {
      cancelled += 1;
    });
    assertEquals(cancelled, 1);
    await assertRejects(() => guard.race(Promise.resolve("late")), BrokerIngressError);
  });

  it("keeps time moving forward across wall-clock corrections", () => {
    let wall = 1_000;
    let elapsed = 0;
    const now = createForwardClock(() => wall, () => elapsed);
    assertEquals(now(), 1_000);
    // A rollback cannot move the clock backward or extend a deadline.
    elapsed = 100;
    wall = 500;
    assertEquals(now(), 1_100);
    // A forward correction is honoured at once and kept.
    elapsed = 200;
    wall = 5_000;
    assertEquals(now(), 5_000);
    elapsed = 300;
    wall = 4_000;
    assertEquals(now(), 5_100);
  });

  it("accepts only dispatches it admitted", async () => {
    const admitted = await claimAccountAgentDispatchAdmission(claimInput({}).input);
    assertEquals(requireAdmittedDispatch(admitted), admitted);
    for (const forged of [undefined, null, { ...admitted }]) {
      const error = (() => {
        try {
          requireAdmittedDispatch(forged);
        } catch (caught) {
          return caught;
        }
      })();
      assertEquals(error instanceof BrokerIngressError && error.status, 503);
    }
  });

  it("reports a claim cut off by the deadline as no longer active", async () => {
    let clock = Date.parse("2026-12-03T12:00:00.000Z");
    const { input } = claimInput({
      deadlineAt: "2026-12-03T12:00:01.000Z",
      now: () => clock,
      claim: () => {
        clock += 1_000;
        return Promise.reject(new BrokerIngressError(503, "BROKER_UNAVAILABLE"));
      },
    });
    const error = await assertRejects(
      () => claimAccountAgentDispatchAdmission(input),
      BrokerIngressError,
    ) as BrokerIngressError;
    assertEquals(error.status, 409);
  });

  it("refuses to execute when the claim outlives the deadline", async () => {
    let clock = Date.parse("2026-12-03T12:00:00.000Z");
    const { calls, input } = claimInput({
      deadlineAt: "2026-12-03T12:00:01.000Z",
      now: () => clock,
      claim: async (claim) => {
        calls.push(claim);
        clock += 1_000;
      },
    });
    const error = await assertRejects(
      () => claimAccountAgentDispatchAdmission(input),
      BrokerIngressError,
    ) as BrokerIngressError;
    assertEquals(error.status, 409);
    assertEquals(calls.length, 1);
  });

  const refusals = [
    ["no event cursor", { persistence: undefined }, 503],
    ["no terminal token", { terminalToken: null }, 503],
    ["no invocation token", { authToken: "" }, 503],
    ["no project", { projectId: undefined }, 503],
    ["a branch source", { sourceIsBranch: true }, 503],
    ["another project's agent without inference authority", {
      crossProjectWithoutInference: true,
    }, 403],
    ["another project's agent without a source credential", {
      crossProjectWithoutSource: true,
    }, 403],
  ] as const;
  for (const [name, overrides, status] of refusals) {
    it(`refuses ${name} without claiming`, async () => {
      const { calls, input } = claimInput(overrides);
      const error = await assertRejects(
        () => claimAccountAgentDispatchAdmission(input),
        BrokerIngressError,
      ) as BrokerIngressError;
      assertEquals(error.status, status);
      assertEquals(calls.length, 0);
    });
  }

  it("propagates a refused claim", async () => {
    const { input } = claimInput({
      claim: () => Promise.reject(new BrokerIngressError(409, "BROKER_RUN_NOT_ACTIVE")),
    });
    const error = await assertRejects(
      () => claimAccountAgentDispatchAdmission(input),
      BrokerIngressError,
    ) as BrokerIngressError;
    assertEquals(error.status, 409);
  });

  it("runs a branch dispatch that selects an exact entrypoint without claiming", async () => {
    const projectId = "10000000-1000-4000-8000-100000000005";
    let discoveryCalls = 0;
    let claimCalls = 0;
    const handler = new AgentStreamHandler({
      loadAgentSourceEnvironment: () => Promise.resolve({}),
      ensureProjectDiscovery: async () => {
        discoveryCalls += 1;
        return createEmptyDiscoveryResult();
      },
      getAgent: () => undefined,
      getAllAgentIds: () => [],
      sessionManager: new AgentRunSessionManager(),
      claimRunAdmission: async () => {
        claimCalls += 1;
      },
    });
    const body = createAgentStreamRequestBody({
      agentEntrypoint: { path: "agents/assistant-1.ts" },
      credentials: { authToken: "execution-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "run_1",
      projectId,
      audience: "test-project",
    });
    const pinned = {
      ...createCtx(publicKeyPem),
      projectId,
      projectSlug: "test-project",
      allowHostProjectCodeExecution: true,
      dedicatedProjectId: projectId,
    };
    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: { "x-veryfront-control-plane-jws": jws },
        body,
      }),
      pinned,
    );
    // A pinned runtime runs it as an ordinary branch run: no claim, normal discovery.
    assertEquals(result.response?.status, 404);
    assertEquals(claimCalls, 0);
    assertEquals(discoveryCalls, 1);
  });

  const publications = [
    {
      name: "another project's",
      projectId: "20000000-1000-4000-8000-100000000005",
      projectSlug: "source-project",
      overrides: {
        project: { runtimeTargetBranchName: "trunk" },
        sourceProject: {
          projectId: "20000000-1000-4000-8000-100000000005",
          projectSlug: "source-project",
          runtimeTargetKind: "main_branch",
        },
        credentials: { authToken: "execution-token" },
      },
      ingressHeaders: {
        "x-veryfront-source-token": "source-read-token",
        "x-veryfront-inference-token": "inference-token",
      },
    },
    {
      name: "the same project's",
      projectId: "10000000-1000-4000-8000-100000000005",
      projectSlug: "test-project",
      overrides: {
        agentEntrypoint: { path: "agents/assistant-1.ts" },
        credentials: { authToken: "execution-token" },
      },
    },
  ];
  const consumingProjectId = "10000000-1000-4000-8000-100000000005";
  for (const publication of publications) {
    it(`refuses ${publication.name} published agent on a pinned runtime before discovery when it cannot claim`, async () => {
      let discoveryCalls = 0;
      let claimCalls = 0;
      const handler = new AgentStreamHandler({
        loadAgentSourceEnvironment: () => Promise.resolve({}),
        ensureProjectDiscovery: async () => {
          discoveryCalls += 1;
          return createEmptyDiscoveryResult();
        },
        getAgent: () => undefined,
        getAllAgentIds: () => [],
        sessionManager: new AgentRunSessionManager(),
        claimRunAdmission: async () => {
          claimCalls += 1;
        },
      });
      const body = createAgentStreamRequestBody({
        agentSource: { type: "release", releaseId: "release-1" },
        ...publication.overrides,
      });
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
        requestId: "run_1",
        projectId: publication.projectId,
        audience: publication.projectSlug,
      });
      const request = () =>
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "x-veryfront-control-plane-jws": jws,
            ...("ingressHeaders" in publication ? publication.ingressHeaders : {}),
          },
          body,
        });
      const ctx = {
        ...createCtx(publicKeyPem),
        projectId: publication.projectId,
        projectSlug: publication.projectSlug,
        allowHostProjectCodeExecution: true,
      };
      // Unpinned, or pinned to a project other than the one this dispatch was
      // authenticated for, the runtime serves version 1 and never claims. That
      // includes a pin to the consuming project of another project's agent:
      // the capabilities report answers for the authenticated project, so the
      // claim must too.
      const otherPins = [undefined, "30000000-1000-4000-8000-100000000005"];
      if (publication.projectId !== consumingProjectId) otherPins.push(consumingProjectId);
      for (const pin of otherPins) {
        const v1 = await handler.handle(request(), { ...ctx, dedicatedProjectId: pin });
        assertEquals(v1.response?.status, 404);
        assertEquals(discoveryCalls, 1);
        discoveryCalls = 0;
      }
      // Pinned to the project the dispatch was authenticated for, which is the
      // project the API probed and routed to: the source of a shared agent.
      const result = await handler.handle(request(), {
        ...ctx,
        dedicatedProjectId: publication.projectId,
      });
      assertEquals(await result.response?.json(), { error: "BROKER_UNAVAILABLE" });
      assertEquals(result.response?.status, 503);
      assertEquals(claimCalls, 0);
      assertEquals(discoveryCalls, 0);
    });
  }
});

describe("account-agent admission claim with host intrinsics", () => {
  const projectId = "11111111-1111-4111-8111-111111111111";
  const canonicalRunId = "22222222-2222-4222-8222-222222222222";
  const nonce = "33333333-3333-4333-8333-333333333333";
  // Routing hints only: the API verifies both credentials.
  const terminal = `header.${
    btoa(JSON.stringify({
      runId: "run-owned",
      canonicalRunId,
      dispatchNonce: nonce,
      tokenUse: "run_event_writer",
      writerPurpose: "current_run_terminal",
    }))
  }.signature`;
  const claim = () => ({
    apiUrl: "https://api.example.test/",
    authToken: "private-execution-token",
    terminalAuthToken: terminal,
    projectId,
    runId: "run-owned",
    canonicalRunId,
    latestEventId: 3,
    latestExternalEventSequence: 2,
    signal: new AbortController().signal,
  });
  const receipt = () => ({
    version: 1,
    accepted: true,
    identity: {
      project_id: projectId,
      canonical_run_id: canonicalRunId,
      public_run_id: "run-owned",
    },
    generation: { worker_id: "worker", dispatch_nonce: nonce, transport_recovery_attempt: 0 },
    lease_remaining_ms: 1000,
    acknowledged_event_id: 3,
    acknowledged_external_sequence: 2,
  });
  const refusal = async (transport: typeof fetch, timeoutMs?: number) =>
    await assertRejects(
      () => claimWithHostIntrinsics({ ...claim(), timeoutMs }, transport),
      BrokerIngressError,
    ) as BrokerIngressError;

  it("sends only the run's authority and exact cursor to the one endpoint", async () => {
    let calls = 0;
    await claimWithHostIntrinsics(claim(), (url, init) => {
      calls++;
      assertEquals(url, `https://api.example.test/runs/${canonicalRunId}/runtime/admission`);
      assertEquals(init?.method, "POST");
      assertEquals(init?.redirect, "error");
      const headers = new Headers(init?.headers);
      assertEquals(headers.get("authorization"), "Bearer private-execution-token");
      assertEquals(headers.get("x-veryfront-run-terminal-token"), terminal);
      assertEquals(JSON.parse(String(init?.body)), {
        latest_event_id: 3,
        latest_external_event_sequence: 2,
      });
      return Promise.resolve(Response.json(receipt()));
    });
    assertEquals(calls, 1);
  });

  for (
    const [field, mutate] of [
      ["project", (value) => value.identity.project_id = canonicalRunId],
      ["run", (value) => value.identity.public_run_id = "foreign-run"],
      ["generation", (value) => value.generation.dispatch_nonce = projectId],
      ["cursor", (value) => value.acknowledged_external_sequence = 3],
      ["lease", (value) => value.lease_remaining_ms = 0],
      ["version", (value) => value.version = 2],
      ["worker", (value) => value.generation.worker_id = ""],
      ["oversized worker", (value) => value.generation.worker_id = "w".repeat(257)],
      ["missing worker", (value) => Reflect.deleteProperty(value.generation, "worker_id")],
      ["recovery attempt", (value) => value.generation.transport_recovery_attempt = -1],
      [
        "missing recovery attempt",
        (value) => Reflect.deleteProperty(value.generation, "transport_recovery_attempt"),
      ],
      ["lease above the limit", (value) => value.lease_remaining_ms = 300_001],
      ["extended", (value) => Object.assign(value, { extra: true })],
      ["extended identity", (value) => Object.assign(value.identity, { extra: true })],
    ] as const satisfies readonly (readonly [string, (value: ReturnType<typeof receipt>) => void])[]
  ) {
    it(`refuses an unbound ${field} receipt`, async () => {
      const value = receipt();
      mutate(value);
      const error = await refusal(() => Promise.resolve(Response.json(value)));
      assertEquals(error.status, 403);
    });
  }

  it("refuses a dispatch nonce that is not a UUID even when the token carries the same value", async () => {
    const terminalAuthToken = `header.${
      btoa(JSON.stringify({
        runId: "run-owned",
        canonicalRunId,
        dispatchNonce: "not-a-uuid",
        tokenUse: "run_event_writer",
        writerPurpose: "current_run_terminal",
      }))
    }.signature`;
    const value = receipt();
    value.generation.dispatch_nonce = "not-a-uuid";
    const error = await assertRejects(
      () =>
        claimWithHostIntrinsics(
          { ...claim(), terminalAuthToken },
          () => Promise.resolve(Response.json(value)),
        ),
      BrokerIngressError,
    ) as BrokerIngressError;
    assertEquals(error.status, 403);
  });

  it("accepts the same project in another letter case", async () => {
    const upper = "ABCDEF11-1111-4111-8111-111111111111";
    const value = receipt();
    value.identity.project_id = upper.toLowerCase();
    await claimWithHostIntrinsics(
      { ...claim(), projectId: upper },
      () => Promise.resolve(Response.json(value)),
    );
  });

  it("refuses a receipt carried only by an inherited property", async () => {
    const { accepted: _accepted, ...rest } = receipt();
    const body = JSON.stringify(rest);
    const error = await refusal(() => Promise.resolve(new Response(body, { status: 200 })));
    assertEquals(error.status, 403);
  });

  it("refuses a response that is not a native Response", async () => {
    const forged = {
      status: 200,
      body: null,
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    };
    const error = await refusal(() => Promise.resolve(forged as unknown as Response));
    assertEquals(error.status, 503);
  });

  it("refuses oversized and malformed bodies", async () => {
    for (const body of ["x".repeat(16 * 1024 + 1), "not-json", ""]) {
      const error = await refusal(() => Promise.resolve(new Response(body, { status: 200 })));
      assertEquals(error.status, 503);
    }
  });

  for (
    const [status, expected] of [[409, 409], [401, 403], [403, 403], [500, 503], [
      302,
      503,
    ]] as const
  ) {
    it(`maps API status ${status} to ${expected}`, async () => {
      const error = await refusal(() =>
        Promise.resolve(new Response("refused", { status: status === 302 ? 307 : status }))
      );
      assertEquals(error.status, expected);
    });
  }

  it("refuses exhausted budgets before any request", async () => {
    let calls = 0;
    for (const timeoutMs of [0, -1, Number.NaN]) {
      await refusal(() => {
        calls++;
        return Promise.resolve(Response.json(receipt()));
      }, timeoutMs);
    }
    assertEquals(calls, 0);
  });

  it("aborts a request that outlives its budget", async () => {
    let aborted = false;
    const error = await refusal((_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(init.signal?.reason);
        });
      }), 10);
    assertEquals(error.status, 503);
    assertEquals(aborted, true);
  });

  it("refuses a transport failure", async () => {
    const error = await refusal(() => Promise.reject(new TypeError("network")));
    assertEquals(error.status, 503);
  });
});
