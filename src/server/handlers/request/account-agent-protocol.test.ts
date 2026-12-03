import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createEmptyDiscoveryResult } from "#veryfront/discovery";
import { BrokerIngressError } from "#veryfront/agent/service/broker-ingress.ts";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import { AgentStreamHandler } from "./agent-stream.handler.ts";
import {
  claimAccountAgentDispatchAdmission,
  type ClaimRunAdmission,
  ownFunction,
  servesAccountAgentProtocolV2,
} from "./account-agent-protocol.ts";
import { createControlPlaneSignature } from "./internal-agent-run.test-helpers.ts";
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
  it("is served only by dedicated runtimes", () => {
    assertEquals(servesAccountAgentProtocolV2({ adapter: { fs: {} } }), true);
    assertEquals(
      servesAccountAgentProtocolV2({ adapter: { fs: { isMultiProjectMode: () => true } } }),
      false,
    );
    assertEquals(
      servesAccountAgentProtocolV2({
        adapter: { fs: {} },
        prepareHostedConfigContext: () => {},
      }),
      false,
    );
  });

  it("claims the exact dispatch cursor", async () => {
    const { calls, input } = claimInput({});
    await claimAccountAgentDispatchAdmission(input);
    assertEquals(calls.length, 1);
    const { fetch: transport, ...call } = calls[0]!;
    assertEquals(typeof transport, "function");
    assertEquals(call, {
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

  it("cancels an admitted run at its signed deadline", async () => {
    const start = Date.now();
    const { input } = claimInput({
      deadlineAt: new Date(start + 30).toISOString(),
      now: () => Date.now(),
    });
    const admitted = await claimAccountAgentDispatchAdmission(input);
    const cancelled = Promise.withResolvers<void>();
    admitted.cancelAtDeadline(() => cancelled.resolve());
    await cancelled.promise;
    let disarmedFired = false;
    const second = await claimAccountAgentDispatchAdmission(
      claimInput({ deadlineAt: new Date(Date.now() + 20).toISOString(), now: () => Date.now() })
        .input,
    );
    const disarm = second.cancelAtDeadline(() => {
      disarmedFired = true;
    });
    disarm();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assertEquals(disarmedFired, false);
  });

  it("re-arms against the absolute deadline instead of cancelling early", async () => {
    const base = Date.parse("2026-12-03T12:00:00.000Z");
    // The clock reads: claim checks at base, the first timer wakes while the
    // deadline is still ahead (as after a long clamped wait or a clock
    // correction), and the second wake reaches the deadline.
    const readings = [base, base, base, base, base + 10, base + 20];
    let reads = 0;
    const { input } = claimInput({
      deadlineAt: new Date(base + 20).toISOString(),
      now: () => readings[Math.min(reads++, readings.length - 1)]!,
    });
    const admitted = await claimAccountAgentDispatchAdmission(input);
    const cancelled = Promise.withResolvers<number>();
    admitted.cancelAtDeadline(() => cancelled.resolve(reads));
    const readsAtCancel = await cancelled.promise;
    assertEquals(readsAtCancel >= 6, true);
  });

  it("cancels at once when the deadline has already passed", async () => {
    let clock = Date.parse("2026-12-03T12:00:00.000Z");
    const { input } = claimInput({ deadlineAt: "2026-12-03T12:00:01.000Z", now: () => clock });
    const admitted = await claimAccountAgentDispatchAdmission(input);
    clock += 2_000;
    let cancelled = 0;
    admitted.cancelAtDeadline(() => {
      cancelled += 1;
    });
    assertEquals(cancelled, 1);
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
    const shared = { ...createCtx(publicKeyPem), projectId, projectSlug: "test-project" };
    const dedicated = {
      ...shared,
      adapter: {
        ...shared.adapter,
        fs: { ...shared.adapter.fs, isMultiProjectMode: () => false },
      },
    } as typeof shared;
    const result = await handler.handle(
      new Request("https://example.com/api/control-plane/runs/run_1/stream", {
        method: "POST",
        headers: { "x-veryfront-control-plane-jws": jws },
        body,
      }),
      dedicated,
    );
    // It passes the admission point and fails later only because this fake
    // filesystem cannot open a source context.
    const failure = await result.response?.json();
    assertEquals(failure.detail, "Alternate agent source requires a multi-project runtime context");
    assertEquals(claimCalls, 0);
    assertEquals(discoveryCalls, 0);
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
        credentials: {
          authToken: "execution-token",
          sourceAuthToken: "source-read-token",
          inferenceAuthToken: "inference-token",
        },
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
  for (const publication of publications) {
    it(`refuses ${publication.name} published agent on a dedicated runtime before discovery when it cannot claim`, async () => {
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
          headers: { "x-veryfront-control-plane-jws": jws },
          body,
        });
      const shared = {
        ...createCtx(publicKeyPem),
        projectId: publication.projectId,
        projectSlug: publication.projectSlug,
      };
      // A shared runtime serves version 1 and never claims.
      const sharedResult = await handler.handle(request(), shared);
      assertEquals(sharedResult.response?.status, 404);
      assertEquals(discoveryCalls, 1);
      discoveryCalls = 0;
      const dedicated = {
        ...shared,
        adapter: {
          ...shared.adapter,
          fs: { ...shared.adapter.fs, isMultiProjectMode: () => false },
        },
      } as typeof shared;
      const result = await handler.handle(request(), dedicated);
      assertEquals(await result.response?.json(), { error: "BROKER_UNAVAILABLE" });
      assertEquals(result.response?.status, 503);
      assertEquals(claimCalls, 0);
      assertEquals(discoveryCalls, 0);
    });
  }
});
