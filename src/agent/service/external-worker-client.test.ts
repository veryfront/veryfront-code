import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertInstanceOf, assertRejects } from "#veryfront/testing/assert.ts";
import { NETWORK_ERROR, VeryfrontError } from "#veryfront/errors";
import { it } from "#veryfront/testing/bdd.ts";
import {
  createExternalAgentWorkerClient,
  type ExternalAgentWorker,
  ExternalAgentWorkerRunLeaseLostError,
} from "./external-worker-client.ts";

const id = "11111111-1111-4111-8111-111111111111";
const runId = "worker-run";
const run = {
  run_id: runId,
  conversation_id: id,
  message_id: id,
  project_id: id,
  agent_id: "worker",
  status: "running",
  request_snapshot: null,
  latest_event_id: 2,
  latest_external_event_sequence: 1,
  lease_owner: id,
  lease_expires_at: null,
  worker_session: null,
};
const credentials = {
  auth_token: "invocation",
  run_event_token: "writer",
  run_terminal_token: `header.${
    btoa(JSON.stringify({
      runId,
      canonicalRunId: id,
      tokenUse: "run_event_writer",
      writerPurpose: "current_run_terminal",
      dispatchNonce: "generation",
    }))
  }.signature`,
};
const input = { workerId: id, runId, leaseDurationSeconds: 30 };

const worker = {
  id,
  project_id: id,
  implementation_kind: "external",
  worker_key: "worker",
  status: "active",
};

for (const connection_status of ["online", "offline", "disabled", undefined] as const) {
  const expected = connection_status ? { ...worker, connection_status } : worker;
  const label = connection_status ?? "a missing connection_status";

  it(`createWorker and registerWorker preserve ${label}`, async () => {
    const client = createExternalAgentWorkerClient({
      apiUrl: "https://api.example.test",
      authToken: "owner",
      fetch: () => Promise.resolve(Response.json({ worker: expected, token: "worker" })),
    });
    const registration = {
      projectReference: id,
      implementationKind: worker.implementation_kind,
      implementationDisplayName: "External",
      workerKey: worker.worker_key,
    };
    const deployed: {
      registerWorker(input: typeof registration): Promise<ExternalAgentWorker>;
    } = client;
    assertEquals(await client.createWorker(registration), expected);
    assertEquals(await deployed.registerWorker(registration), expected);
  });

  it(`heartbeat and heartbeatWorker preserve ${label}`, async () => {
    const client = createExternalAgentWorkerClient({
      apiUrl: "https://api.example.test",
      authToken: "owner",
      fetch: () => Promise.resolve(Response.json({ worker: expected })),
    });
    const deployed: {
      heartbeatWorker(workerId: string): Promise<ExternalAgentWorker>;
    } = client;
    assertEquals(await client.heartbeat(id), expected);
    assertEquals(await deployed.heartbeatWorker(id), expected);
  });
}

for (const exact of [false, true]) {
  const family = exact ? "exact" : "numeric";
  for (const execution_id of ["execution-one", undefined]) {
    it(`${family} claims retain and send ${execution_id ?? "no execution_id"}`, async () => {
      const numericClaim = { ...run, ...(execution_id === undefined ? {} : { execution_id }) };
      const claimed = exact
        ? {
          ...numericClaim,
          event_id_encoding: "postgres-bigint-decimal-v1" as const,
          latest_event_id: "2",
        }
        : numericClaim;
      const session = {
        id,
        run_id: runId,
        implementation_kind: "external",
        worker_id: id,
        session_key: "session",
        status: "active",
      };
      const replies = [
        { outcome: "claimed", run: claimed, credentials },
        { outcome: "renewed", run: claimed, credentials },
        { session },
        { outcome: "lease_lost", run: null },
        { session },
      ];
      const bodies: unknown[] = [];
      const client = createExternalAgentWorkerClient({
        apiUrl: "https://api.example.test",
        authToken: "owner",
        fetch: async (_url, init) => {
          bodies.push(JSON.parse(String(init?.body)));
          return Response.json(replies.shift());
        },
      });
      assertEquals(await (exact ? client.claimExactRun(input) : client.claimRun(input)), claimed);
      assertEquals(
        await (exact ? client.renewExactRunLease(input) : client.renewRunLease(input)),
        claimed,
      );
      const sessionInput = {
        workerId: id,
        runId,
        sessionKey: "session",
        status: "active" as const,
      };
      assertEquals(await client.updateRunSession(sessionInput), session);
      const fence = execution_id === undefined ? {} : { execution_id };
      assertEquals(bodies[1], { lease_duration_seconds: 30, ...fence });
      assertEquals(bodies[2], { session_key: "session", status: "active", ...fence });
      assertEquals(
        await (exact
          ? client.renewExactRunLeaseWithOutcome(input)
          : client.renewRunLeaseWithOutcome(input)),
        { outcome: "lease_lost", run: null },
      );
      assertEquals(bodies[3], { lease_duration_seconds: 30, ...fence });
      await assertRejects(
        () => client.appendRunEvents({ runId, conversationId: id, events: [] }),
        Error,
        "claim authority",
      );
      await client.updateRunSession(sessionInput);
      assertEquals(bodies[4], { session_key: "session", status: "active", ...fence });
    });
  }
}

for (const exact of [false, true]) {
  it(`${exact ? "exact" : "numeric"} renewals retain a known fence across legacy responses`, async () => {
    const claimed = {
      ...run,
      ...(exact ? { event_id_encoding: "postgres-bigint-decimal-v1", latest_event_id: "2" } : {}),
      execution_id: "execution-one",
    };
    const { execution_id: _fence, ...legacy } = claimed;
    const replies = [
      { run: claimed, credentials },
      { run: legacy, credentials },
      { run: legacy, credentials },
    ];
    const bodies: Record<string, unknown>[] = [];
    const client = createExternalAgentWorkerClient({
      apiUrl: "https://api.example.test",
      authToken: "owner",
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json(replies.shift());
      },
    });
    await (exact ? client.claimExactRun(input) : client.claimRun(input));
    const renewed = await (exact ? client.renewExactRunLease(input) : client.renewRunLease(input));
    assertEquals(renewed?.execution_id, "execution-one");
    await (exact ? client.renewExactRunLease(input) : client.renewRunLease(input));
    assertEquals(bodies[2]?.execution_id, "execution-one");
  });

  it(`${exact ? "exact" : "numeric"} stale callers cannot borrow a reclaimed execution fence`, async () => {
    let execution_id = "execution-one";
    let requests = 0;
    const client = createExternalAgentWorkerClient({
      apiUrl: "https://api.example.test",
      authToken: "owner",
      fetch: async () => {
        requests++;
        return Response.json({
          run: {
            ...run,
            ...(exact
              ? { event_id_encoding: "postgres-bigint-decimal-v1", latest_event_id: "2" }
              : {}),
            execution_id,
          },
          credentials,
        });
      },
    });
    await (exact ? client.claimExactRun(input) : client.claimRun(input));
    execution_id = "execution-two";
    await (exact ? client.claimExactRun(input) : client.claimRun(input));
    const stale = { ...input, executionId: "execution-one" };
    assertEquals(
      await (exact
        ? client.renewExactRunLeaseWithOutcome(stale)
        : client.renewRunLeaseWithOutcome(stale)),
      { outcome: "lease_lost", run: null },
    );
    await assertRejects(
      () => client.updateRunSession({ ...stale, sessionKey: "session" }),
      ExternalAgentWorkerRunLeaseLostError,
    );
    assertEquals(requests, 2);
    await client.appendRunEvents({ runId, conversationId: id, events: [] });
    assertEquals(requests, 3);
  });
}

for (const exact of [false, true]) {
  it(`${exact ? "exact" : "numeric"} late renewal cannot clear a newer claim`, async () => {
    let answer!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => answer = resolve);
    let generation = 0;
    const client = createExternalAgentWorkerClient({
      apiUrl: "https://api.example.test",
      authToken: "owner",
      fetch: async (url) => {
        if (String(url).includes("/lease")) return await pending;
        return Response.json({
          run: {
            ...run,
            ...(exact
              ? { event_id_encoding: "postgres-bigint-decimal-v1", latest_event_id: "2" }
              : {}),
            execution_id: `execution-${++generation}`,
          },
          credentials,
        });
      },
    });
    await (exact ? client.claimExactRun(input) : client.claimRun(input));
    const renewal = exact
      ? client.renewExactRunLeaseWithOutcome(input)
      : client.renewRunLeaseWithOutcome(input);
    await (exact ? client.claimExactRun(input) : client.claimRun(input));
    answer(Response.json({ outcome: "lease_lost", run: null }));
    assertEquals(await renewal, { outcome: "lease_lost", run: null });
    await client.appendRunEvents({ runId, conversationId: id, events: [] });
  });
}

it("session updates retain the execution fence after completion clears authority", async () => {
  const session = {
    id,
    run_id: runId,
    implementation_kind: "external",
    worker_id: id,
    session_key: "session",
    status: "completed",
  };
  const replies = [
    { run: { ...run, execution_id: "execution-one" }, credentials },
    { id, status: "completed" },
    { session },
  ];
  const bodies: Record<string, unknown>[] = [];
  const client = createExternalAgentWorkerClient({
    apiUrl: "https://api.example.test",
    authToken: "owner",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json(replies.shift());
    },
  });
  await client.claimRun(input);
  await client.completeRun({ runId, status: "completed" });
  await client.updateRunSession({ workerId: id, runId, sessionKey: "session" });
  assertEquals(bodies[2]?.execution_id, "execution-one");
  await assertRejects(
    () => client.appendRunEvents({ runId, conversationId: id, events: [] }),
    Error,
    "claim authority",
  );
});

for (
  const [leaseCase, leaseFields] of Object.entries({
    populated: {
      canonical_run_id: id,
      effective_deadline_at: "2026-12-29T01:00:00+01:00",
    },
    nullable: { canonical_run_id: null },
    legacy: {},
  })
) {
  for (const exact of [false, true]) {
    it(`${exact ? "exact" : "numeric"} claims and renewals preserve ${leaseCase} lease fields`, async () => {
      const numericExpected = { ...run, ...leaseFields };
      const expected = exact
        ? {
          ...numericExpected,
          event_id_encoding: "postgres-bigint-decimal-v1" as const,
          latest_event_id: "9007199254740993",
        }
        : numericExpected;
      const responses = [
        { outcome: "claimed", run: expected, credentials },
        { outcome: "renewed", run: expected, credentials },
        { outcome: "renewed", run: expected, credentials },
      ];
      const client = createExternalAgentWorkerClient({
        apiUrl: "https://api.example.test",
        authToken: "owner",
        fetch: () => Promise.resolve(Response.json(responses.shift())),
      });
      assertEquals(await (exact ? client.claimExactRun(input) : client.claimRun(input)), expected);
      assertEquals(
        await (exact ? client.renewExactRunLease(input) : client.renewRunLease(input)),
        expected,
      );
      const renewal = await (exact
        ? client.renewExactRunLeaseWithOutcome(input)
        : client.renewRunLeaseWithOutcome(input));
      assertEquals(renewal.outcome, "renewed");
      assertEquals(renewal.run, expected);
    });
  }
}

const storedTimestamps = {
  created_at: "2026-12-27T10:00:00.000Z",
  started_at: "2026-12-27T10:01:00.000Z",
  claimed_at: "2026-12-27T10:02:00.000Z",
  last_heartbeat_at: "2026-12-27T10:03:00.000Z",
  finished_at: "2026-12-27T10:04:00.000Z",
};

for (
  const [timestampCase, timestamps] of Object.entries({
    populated: storedTimestamps,
    nullable: {
      created_at: storedTimestamps.created_at,
      started_at: null,
      claimed_at: null,
      last_heartbeat_at: null,
      finished_at: null,
    },
    legacy: {},
  })
) {
  for (const exact of [false, true]) {
    it(`${exact ? "exact" : "numeric"} claims and renewals preserve ${timestampCase} timestamps`, async () => {
      const numericExpected = { ...run, ...timestamps };
      const expected = exact
        ? {
          ...numericExpected,
          event_id_encoding: "postgres-bigint-decimal-v1" as const,
          latest_event_id: "9007199254740993",
        }
        : numericExpected;
      const responses = [
        { outcome: "claimed", run: expected, credentials },
        { outcome: "renewed", run: expected, credentials },
        { outcome: "renewed", run: expected, credentials },
      ];
      const client = createExternalAgentWorkerClient({
        apiUrl: "https://api.example.test",
        authToken: "owner",
        fetch: () => Promise.resolve(Response.json(responses.shift())),
      });
      assertEquals(await (exact ? client.claimExactRun(input) : client.claimRun(input)), expected);
      assertEquals(
        await (exact ? client.renewExactRunLease(input) : client.renewRunLease(input)),
        expected,
      );
      if (!exact) {
        assertEquals(await client.renewRunLeaseWithOutcome(input), {
          outcome: "renewed",
          run: numericExpected,
        });
      }
    });
  }
}

for (const outcome of ["run_terminal", "lease_lost", undefined] as const) {
  it(`renewRunLeaseWithOutcome clears the claim on ${outcome ?? "a legacy null run"}`, async () => {
    const terminal = { ...run, status: "cancelled" };
    const responses = [
      { outcome: "claimed", run, credentials },
      outcome ? { outcome, run: terminal, credentials } : { run: null },
    ];
    const client = createExternalAgentWorkerClient({
      apiUrl: "https://api.example.test",
      authToken: "owner",
      fetch: () => Promise.resolve(Response.json(responses.shift())),
    });
    await client.claimRun(input);
    assertEquals(await client.renewRunLeaseWithOutcome(input), {
      outcome,
      run: outcome === "run_terminal" ? terminal : null,
    });
    await assertRejects(
      () => client.appendRunEvents({ runId, conversationId: id, events: [] }),
      Error,
      "claim authority",
    );
  });
}

for (const outcome of ["renewed", undefined] as const) {
  it(`renewRunLeaseWithOutcome keeps the lease for ${outcome ?? "a missing outcome"}`, async () => {
    const renewed = { ...run, latest_external_event_sequence: 3 };
    const responses = [
      { outcome: "claimed", run, credentials },
      { outcome, run: renewed, credentials: { ...credentials, run_event_token: "renewed-writer" } },
      { ok: true },
    ];
    const requests: Request[] = [];
    const client = createExternalAgentWorkerClient({
      apiUrl: "https://api.example.test",
      authToken: "owner",
      fetch: (url, init) => {
        requests.push(new Request(url, init));
        return Promise.resolve(Response.json(responses.shift()));
      },
    });
    await client.claimRun(input);
    assertEquals(await client.renewRunLeaseWithOutcome(input), { outcome, run: renewed });
    await client.appendRunEvents({ runId, conversationId: id, events: [] });
    assertEquals(requests[2]?.headers.get("Authorization"), "Bearer renewed-writer");
  });
}

const exactRun = {
  ...run,
  event_id_encoding: "postgres-bigint-decimal-v1" as const,
  latest_event_id: "9007199254740993",
};

for (const outcome of ["renewed", "lease_lost", "run_terminal", undefined] as const) {
  it(`renewExactRunLeaseWithOutcome handles ${outcome ?? "a missing outcome"}`, async () => {
    const updated = {
      ...exactRun,
      latest_event_id: "9007199254740995",
      status: outcome === "run_terminal" ? "completed" : "running",
    };
    const responses = [
      { outcome: "claimed", run: exactRun, credentials },
      { outcome, run: updated, credentials },
    ];
    const requests: Request[] = [];
    const client = createExternalAgentWorkerClient({
      apiUrl: "https://api.example.test",
      authToken: "owner",
      fetch: (url, init) => {
        requests.push(new Request(url, init));
        return Promise.resolve(Response.json(responses.shift()));
      },
    });
    await client.claimExactRun(input);
    assertEquals(await client.renewExactRunLeaseWithOutcome(input), {
      outcome,
      run: outcome === "lease_lost" ? null : updated,
    });
    assertEquals(requests[1]?.method, "POST");
    assertEquals(
      requests[1]?.url,
      `https://api.example.test/agent-workers/workers/${id}/runs/${runId}/lease/exact`,
    );
    if (outcome === "lease_lost" || outcome === "run_terminal") {
      await assertRejects(
        () => client.appendRunEvents({ runId, conversationId: id, events: [] }),
        Error,
        "claim authority",
      );
    }
  });
}

for (const exact of [false, true]) {
  const family = exact ? "exact" : "numeric";
  const claimedRun = exact ? exactRun : run;

  for (const outcome of ["lease_lost", "run_terminal"]) {
    it(`${family} renewal stops on ${outcome} even when the response contains a run and credentials`, async () => {
      const responses = [
        { outcome: "claimed", run: claimedRun, credentials },
        { outcome, run: { ...claimedRun, status: "completed" }, credentials },
      ];
      const phases: string[] = [];
      let requests = 0;
      const client = createExternalAgentWorkerClient({
        apiUrl: "https://api.example.test",
        authToken: "owner",
        fetch: () => {
          requests++;
          return Promise.resolve(Response.json(responses.shift()));
        },
        ownershipProbe: {
          afterClaim: async () => {
            phases.push("claimed");
          },
          afterRenew: async () => {
            phases.push("renewed");
          },
          afterLeaseLost: async () => {
            phases.push("lost");
          },
          afterCancelled: async () => {},
        },
      });
      const claim = exact ? client.claimExactRun(input) : client.claimRun(input);
      assertEquals(await claim, claimedRun);
      const renewal = exact ? client.renewExactRunLease(input) : client.renewRunLease(input);
      assertEquals(await renewal, null);
      await assertRejects(
        () => client.appendRunEvents({ runId, conversationId: id, events: [] }),
        Error,
        "claim authority",
      );
      assertEquals(requests, 2);
      assertEquals(phases, ["claimed", "lost"]);
    });

    for (const phase of ["claim", "renewal"]) {
      it(`${family} ${phase} recovery does not restore a lease with ${outcome}`, async () => {
        const fencedRun = { ...claimedRun, execution_id: "execution-recovery" };
        const responses = [
          { outcome: "claimed", run: fencedRun, credentials },
          ...(phase === "renewal" ? [{ outcome: "renewed", run: fencedRun, credentials }] : []),
          { outcome, run: { ...fencedRun, status: "completed" }, credentials },
        ];
        const cursorFailure = async () => {
          throw new Error("ownership probe append cursor is unavailable");
        };
        let requests = 0;
        const bodies: unknown[] = [];
        const client = createExternalAgentWorkerClient({
          apiUrl: "https://api.example.test",
          authToken: "owner",
          fetch: (_url, init) => {
            bodies.push(JSON.parse(String(init?.body)));
            requests++;
            return Promise.resolve(Response.json(responses.shift()));
          },
          ownershipProbe: {
            afterClaim: phase === "claim" ? cursorFailure : async () => {},
            afterRenew: phase === "renewal" ? cursorFailure : async () => {},
            afterLeaseLost: async () => {},
            afterCancelled: async () => {},
          },
        });
        const claim = () => exact ? client.claimExactRun(input) : client.claimRun(input);
        const renew = () => exact ? client.renewExactRunLease(input) : client.renewRunLease(input);
        if (phase === "renewal") assertEquals(await claim(), fencedRun);
        await assertRejects(
          phase === "claim" ? claim : renew,
          Error,
          "ownership probe append cursor is unavailable",
        );
        await assertRejects(
          () => client.appendRunEvents({ runId, conversationId: id, events: [] }),
          Error,
          "claim authority",
        );
        assertEquals(requests, phase === "claim" ? 2 : 3);
        assertEquals(bodies.at(-1), {
          lease_duration_seconds: 30,
          execution_id: "execution-recovery",
        });
      });
    }
  }

  for (const claimOutcome of ["claimed", undefined]) {
    for (const leaseOutcome of ["renewed", undefined]) {
      it(`${family} claim ${claimOutcome ?? "without outcome"} and renewal ${leaseOutcome ?? "without outcome"} retain the lease`, async () => {
        const responses = [
          { outcome: claimOutcome, run: claimedRun, credentials },
          {
            outcome: leaseOutcome,
            run: { ...claimedRun, latest_external_event_sequence: 3 },
            credentials: { ...credentials, run_event_token: "renewed-writer" },
          },
          { ok: true },
        ];
        const requests: Request[] = [];
        const client = createExternalAgentWorkerClient({
          apiUrl: "https://api.example.test",
          authToken: "owner",
          fetch: (url, init) => {
            requests.push(new Request(url, init));
            return Promise.resolve(Response.json(responses.shift()));
          },
        });
        assertEquals(
          await (exact ? client.claimExactRun(input) : client.claimRun(input)),
          claimedRun,
        );
        assertEquals(
          await (exact ? client.renewExactRunLease(input) : client.renewRunLease(input)),
          { ...claimedRun, latest_external_event_sequence: 3 },
        );
        await client.appendRunEvents({ runId, conversationId: id, events: [] });
        const suffix = exact ? "/exact" : "";
        assertEquals(requests.map((request) => new URL(request.url).pathname), [
          `/agent-workers/workers/${id}/claim${suffix}`,
          `/agent-workers/workers/${id}/runs/${runId}/lease${suffix}`,
          `/runs/${id}/events`,
        ]);
        assertEquals(requests[2]?.headers.get("Authorization"), "Bearer renewed-writer");
      });
    }
  }

  for (const outcome of ["idle", undefined]) {
    it(`${family} idle claim ${outcome ?? "without outcome"} returns null`, async () => {
      const client = createExternalAgentWorkerClient({
        apiUrl: "https://api.example.test",
        authToken: "owner",
        fetch: () => Promise.resolve(Response.json({ outcome, run: null })),
      });
      assertEquals(await (exact ? client.claimExactRun(input) : client.claimRun(input)), null);
    });
  }

  it(`${family} explicit idle ignores a returned run and does not install its credentials`, async () => {
    const client = createExternalAgentWorkerClient({
      apiUrl: "https://api.example.test",
      authToken: "owner",
      fetch: () =>
        Promise.resolve(Response.json({ outcome: "idle", run: claimedRun, credentials })),
    });
    assertEquals(await (exact ? client.claimExactRun(input) : client.claimRun(input)), null);
    await assertRejects(
      () => client.appendRunEvents({ runId, conversationId: id, events: [] }),
      Error,
      "claim authority",
    );
  });
}

for (
  const method of [
    "heartbeat",
    "claimRun",
    "claimExactRun",
    "renewRunLease",
    "renewRunLeaseWithOutcome",
    "renewExactRunLease",
    "renewExactRunLeaseWithOutcome",
  ] as const
) {
  for (
    const header of [
      "7",
      "0",
      undefined,
      "unreadable",
      "-1",
      "1.5",
      "7seconds",
      "1e2",
      "Infinity",
      "9007199254740993",
    ]
  ) {
    for (const body of ['{"code":"RATE_LIMITED"}', "Too many requests"]) {
      it(`${method} exposes only valid Retry-After seconds (${header}) for ${body}`, async () => {
        const client = createExternalAgentWorkerClient({
          apiUrl: "https://api.example.test",
          authToken: "owner",
          fetch: () =>
            Promise.resolve(
              new Response(body, {
                status: 429,
                headers: header === undefined ? {} : { "Retry-After": header },
              }),
            ),
        });
        const error = await assertRejects(
          () => method === "heartbeat" ? client.heartbeat(id) : client[method](input),
          VeryfrontError,
        );
        assertInstanceOf(error, VeryfrontError);
        assertEquals(error.slug, NETWORK_ERROR.slug);
        assertEquals(error.status, NETWORK_ERROR.status);
        assertEquals(error.message, NETWORK_ERROR.create({ detail: body }).message);
        assertEquals(error.detail, body);
        assertEquals(error.context, {
          httpStatus: 429,
          ...(body.startsWith("{") ? { code: "RATE_LIMITED" } : {}),
          ...(header === "7" || header === "0" ? { retryAfterSeconds: Number(header) } : {}),
        });
      });
    }
  }
}

it("other HTTP statuses ignore Retry-After", async () => {
  const client = createExternalAgentWorkerClient({
    apiUrl: "https://api.example.test",
    authToken: "owner",
    fetch: () =>
      Promise.resolve(
        new Response("Unavailable", {
          status: 503,
          headers: { "Retry-After": "7" },
        }),
      ),
  });
  const error = await assertRejects(() => client.claimRun(input), VeryfrontError);
  assertInstanceOf(error, VeryfrontError);
  assertEquals(error.context, { httpStatus: 503 });
});

for (const method of ["claimRun", "claimExactRun"] as const) {
  for (
    const [status, body, context] of [
      [400, '{"code":"WORKER_DISABLED"}', { httpStatus: 400, code: "WORKER_DISABLED" }],
      [429, '{"code":"RATE_LIMITED"}', { httpStatus: 429, code: "RATE_LIMITED" }],
      [429, "Too many requests", { httpStatus: 429 }],
      [400, '{"code":42}', { httpStatus: 400 }],
    ] as const
  ) {
    it(`${method} exposes HTTP ${status} and any string problem code for ${body}`, async () => {
      let requests = 0;
      const client = createExternalAgentWorkerClient({
        apiUrl: "https://api.example.test",
        authToken: "owner",
        fetch: () => {
          requests++;
          return Promise.resolve(new Response(body, { status }));
        },
      });
      const error = await assertRejects(() => client[method](input), VeryfrontError);
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, NETWORK_ERROR.slug);
      assertEquals(error.status, NETWORK_ERROR.status);
      assertEquals(error.detail, body);
      assertEquals(error.context, context);
      assertEquals(requests, 1);
    });
  }
}

for (const method of ["updateRunSession", "recordSession"] as const) {
  it(`${method} exposes a structured lost-lease code`, async () => {
    const client = createExternalAgentWorkerClient({
      apiUrl: "https://api.example.test",
      authToken: "owner",
      fetch: () =>
        Promise.resolve(Response.json({
          slug: "validation-failed",
          code: "RUN_LEASE_LOST",
          detail: "Run lease is no longer held by this worker",
        }, { status: 400 })),
    });
    const error = await assertRejects(() =>
      client[method]({
        workerId: id,
        runId,
        sessionKey: "session",
      }), ExternalAgentWorkerRunLeaseLostError);
    assertInstanceOf(error, ExternalAgentWorkerRunLeaseLostError);
    assertEquals(error.code, "RUN_LEASE_LOST");
  });

  for (
    const [status, body] of [
      [400, JSON.stringify({ detail: "Run is not assigned to this agent implementation" })],
      [500, JSON.stringify({ code: "RUN_LEASE_LOST", detail: "Internal error" })],
      [400, JSON.stringify({ code: "OTHER", detail: "Other validation error" })],
      [400, "not JSON"],
      [400, "null"],
      [400, ""],
    ] as const
  ) {
    it(`${method} preserves NETWORK_ERROR for HTTP ${status}: ${body}`, async () => {
      const client = createExternalAgentWorkerClient({
        apiUrl: "https://api.example.test",
        authToken: "owner",
        fetch: () => Promise.resolve(new Response(body, { status })),
      });
      const error = await assertRejects(() =>
        client[method]({
          workerId: id,
          runId,
          sessionKey: "session",
        }), VeryfrontError);
      const expected = NETWORK_ERROR.create({
        detail: body || `Veryfront API returned HTTP ${status}`,
      });
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, expected.slug);
      assertEquals(error.message, expected.message);
    });
  }
}

it("other worker operations keep NETWORK_ERROR for a lost-lease problem", async () => {
  const body = JSON.stringify({ code: "RUN_LEASE_LOST" });
  const client = createExternalAgentWorkerClient({
    apiUrl: "https://api.example.test",
    authToken: "owner",
    fetch: () => Promise.resolve(new Response(body, { status: 400 })),
  });
  const error = await assertRejects(() => client.heartbeat(id), VeryfrontError);
  assertInstanceOf(error, VeryfrontError);
  assertEquals(error.slug, NETWORK_ERROR.slug);
  assertEquals(error.message, NETWORK_ERROR.create({ detail: body }).message);
  assertEquals(error.context, { httpStatus: 400, code: "RUN_LEASE_LOST" });
});
