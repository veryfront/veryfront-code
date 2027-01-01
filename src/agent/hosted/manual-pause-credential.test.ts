import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  activateHostedAgentPauseCapability,
  bindHostedAgentPauseLifetime,
  createRunBoundAgentManualPause,
  hasHostedAgentPauseStopped,
  inheritHostedAgentPauseCapability,
  registerHostedAgentPauseFactory,
} from "./manual-pause-credential.ts";
import { isAgentManualPauseBoundary } from "../runtime/manual-pause.ts";

const checkpoint = {
  version: 1 as const,
  nextStep: 1,
  messages: [],
  toolCalls: [],
  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  latestAssistantText: "",
  completed: false,
  recoveredEmptyResponse: false,
  recoveredInterruptedLocalToolBatch: false,
};

it("binds a deferred pause transport once to the detached execution lifetime", async () => {
  const execution = new AbortController();
  let requests = 0;
  let probes = 0;
  const capability = createRunBoundAgentManualPause({
    apiUrl: "https://api.example.com",
    runId: "run_pause_test",
    token: "pause-test-token",
    signal: undefined,
    fetch: (url, init) => {
      assert(init && "signal" in init, "fetch must receive request options");
      assertEquals((init && "signal" in init ? init.signal : undefined)?.aborted, false);
      if (String(url).endsWith("?boundary=true")) {
        probes++;
        return Promise.resolve(
          Response.json({ stop: false, checkpoint: null, pauseRequested: false }),
        );
      }
      requests++;
      assertEquals((init && "signal" in init ? init.signal : undefined)?.aborted, false);
      if (requests === 2) {
        execution.abort();
        return Promise.resolve(new Response(null, { status: 503 }));
      }
      return Promise.resolve(Response.json({ stop: false, checkpoint: null }));
    },
  });
  await assertRejects(() => capability.load(), Error, "manual pause boundary");
  assertEquals(requests, 0);
  const lifecycle = {};
  inheritHostedAgentPauseCapability(lifecycle, capability);
  bindHostedAgentPauseLifetime(lifecycle, execution.signal);
  assertThrows(
    () => bindHostedAgentPauseLifetime(lifecycle, new AbortController().signal),
    TypeError,
    "already bound",
  );
  assertEquals(await capability.load(), null);
  const error = await assertRejects(() => capability.load());
  assertEquals(isAgentManualPauseBoundary(error), false);
  assertEquals(hasHostedAgentPauseStopped(capability), false);
  assertEquals(requests, 2);
  assertEquals(probes, 1);
});

describe("hosted agent pause capability", () => {
  it("replays identical checkpoint bytes after a lost acknowledgement", async () => {
    const bodies: string[] = [];
    const authority = createRunBoundAgentManualPause({
      apiUrl: "https://api.example.com",
      runId: "run_pause_test",
      token: "pause-test-token",
      signal: new AbortController().signal,
      fetch: async (url, init) => {
        assert(init && "body" in init, "fetch must receive request options");
        assertEquals(String(url), "https://api.example.com/runs/run_pause_test/pause-ack");
        assertEquals(
          new Headers(init && "headers" in init ? init.headers : undefined).get("Authorization"),
          "Bearer pause-test-token",
        );
        assertEquals(init && "redirect" in init ? init.redirect : undefined, "error");
        bodies.push(String(init && "body" in init ? init.body : undefined));
        if (bodies.length === 1) throw new TypeError("Reply was lost after commit");
        return Response.json({ stop: true });
      },
    });
    assertEquals(await authority.acknowledge(checkpoint), true);
    assertEquals(bodies.length, 2);
    assertEquals(bodies[0], bodies[1]);
    assertEquals(JSON.parse(bodies[0]!), { checkpoint, settlement_required: true });
    assertEquals(JSON.stringify(authority).includes("pause-test-token"), false);
  });

  it("holds the boundary through malformed replies and loads the private continuation", async () => {
    let attempts = 0;
    const authority = createRunBoundAgentManualPause({
      apiUrl: "https://api.example.com",
      runId: "run_pause_test",
      token: "pause-test-token",
      signal: new AbortController().signal,
      fetch: (url, init) => {
        assert(init && "method" in init, "fetch must receive request options");
        if (init?.method === "GET") {
          if (String(url).endsWith("?boundary=true")) {
            return Promise.resolve(
              Response.json({ stop: false, checkpoint: null, pauseRequested: false }),
            );
          }
          assertEquals(String(url), "https://api.example.com/runs/run_pause_test/pause-checkpoint");
          return Promise.resolve(Response.json({ stop: false, checkpoint }));
        }
        attempts++;
        return Promise.resolve(Response.json(attempts === 1 ? {} : { stop: false }));
      },
    });
    assertEquals(await authority.load(), checkpoint);
    assertEquals(await authority.acknowledge(checkpoint), false);
    assertEquals(attempts, 2);
  });

  it("cancels and retries server-error replies until an acknowledgement settles", async () => {
    const statuses: number[] = [];
    let cancelled = 0;
    const authority = createRunBoundAgentManualPause({
      apiUrl: "https://api.example.com",
      runId: "run_pause_test",
      token: "pause-test-token",
      signal: new AbortController().signal,
      fetch: () => {
        const status = statuses.length === 0 ? 503 : 200;
        statuses.push(status);
        if (status === 200) return Promise.resolve(Response.json({ stop: true }));
        const body = new ReadableStream<Uint8Array>({
          cancel() {
            cancelled++;
          },
        });
        return Promise.resolve(new Response(body, { status }));
      },
    });
    assertEquals(await authority.acknowledge(checkpoint), true);
    assertEquals(statuses, [503, 200]);
    assertEquals(cancelled, 1);
    assertEquals(hasHostedAgentPauseStopped(authority), true);
  });

  it("holds the boundary without retrying when the API rejects the pause request", async () => {
    let attempts = 0;
    let cancelled = 0;
    const authority = createRunBoundAgentManualPause({
      apiUrl: "https://api.example.com//",
      runId: "run_pause_test",
      token: "pause-test-token",
      signal: new AbortController().signal,
      fetch: (url) => {
        assertEquals(String(url), "https://api.example.com/runs/run_pause_test/pause-ack");
        attempts++;
        const body = new ReadableStream<Uint8Array>({
          cancel() {
            cancelled++;
          },
        });
        return Promise.resolve(new Response(body, { status: 409 }));
      },
    });
    const error = await assertRejects(() => authority.acknowledge(checkpoint));
    assertEquals(isAgentManualPauseBoundary(error), false);
    assertEquals(attempts, 1);
    assertEquals(cancelled, 1);
    assertEquals(hasHostedAgentPauseStopped(authority), false);
  });

  it("stays stopped when the checkpoint load reports the run was stopped", async () => {
    const authority = createRunBoundAgentManualPause({
      apiUrl: "https://api.example.com",
      runId: "run_pause_test",
      token: "pause-test-token",
      signal: new AbortController().signal,
      fetch: () => Promise.resolve(Response.json({ stop: true, checkpoint: null })),
    });
    const error = await assertRejects(() => authority.load());
    assertEquals(isAgentManualPauseBoundary(error), true);
    assertEquals(hasHostedAgentPauseStopped(authority), true);
  });

  it("never contacts the API once the pause lifetime has ended", async () => {
    const lifetime = new AbortController();
    lifetime.abort();
    let attempts = 0;
    const authority = createRunBoundAgentManualPause({
      apiUrl: "https://api.example.com",
      runId: "run_pause_test",
      token: "pause-test-token",
      signal: lifetime.signal,
      fetch: () => {
        attempts++;
        return Promise.resolve(Response.json({ stop: false, checkpoint: null }));
      },
    });
    const error = await assertRejects(() => authority.load());
    assertEquals(isAgentManualPauseBoundary(error), false);
    assertEquals(attempts, 0);
    assertEquals(hasHostedAgentPauseStopped(authority), false);
  });
});

for (const operation of ["requested", "acknowledge", "release"] as const) {
  it(`does not publish an unconfirmed pause when ${operation} starts after cancellation`, async () => {
    const lifetime = new AbortController();
    lifetime.abort();
    let attempts = 0;
    const authority = createRunBoundAgentManualPause({
      apiUrl: "https://api.example.com",
      runId: "run_pause_test",
      token: "pause-test-token",
      signal: lifetime.signal,
      fetch: () => {
        attempts++;
        return Promise.resolve(Response.json({ stop: false, checkpoint: null }));
      },
    });
    const error = await assertRejects(() =>
      operation === "acknowledge" ? authority.acknowledge(checkpoint) : authority[operation]!()
    );
    assertEquals(isAgentManualPauseBoundary(error), false);
    assertEquals(hasHostedAgentPauseStopped(authority), false);
    assertEquals(attempts, 0);
  });
}

it("cancels a lost read probe without marking the run paused", async () => {
  const lifetime = new AbortController();
  const authority = createRunBoundAgentManualPause({
    apiUrl: "https://api.example.com",
    runId: "run_pause_test",
    token: "pause-test-token",
    signal: lifetime.signal,
    fetch: () => {
      lifetime.abort();
      return Promise.reject(new TypeError("Probe cancelled"));
    },
  });
  const error = await assertRejects(() => authority.requested!());
  assertEquals(isAgentManualPauseBoundary(error), false);
  assertEquals(hasHostedAgentPauseStopped(authority), false);
});

for (const nextStep of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
  it(`rejects an unsupported continuation step ${nextStep} before transport`, async () => {
    let attempts = 0;
    const authority = createRunBoundAgentManualPause({
      apiUrl: "https://api.example.com",
      runId: "run_pause_test",
      token: "pause-test-token",
      signal: new AbortController().signal,
      fetch: () => {
        attempts++;
        return Promise.resolve(Response.json({ stop: true }));
      },
    });
    await assertRejects(() => authority.acknowledge({ ...checkpoint, nextStep }));
    assertEquals(attempts, 0);
    assertEquals(hasHostedAgentPauseStopped(authority), false);
  });
}

for (const nextStep of [10_001, Number.MAX_SAFE_INTEGER]) {
  it(`acknowledges a supported continuation at step ${nextStep}`, async () => {
    let sent: unknown;
    const authority = createRunBoundAgentManualPause({
      apiUrl: "https://api.example.com",
      runId: "run_pause_test",
      token: "pause-test-token",
      signal: new AbortController().signal,
      fetch: (_url, init) => {
        assert(init && "body" in init, "fetch must receive request options");
        sent = JSON.parse(init!.body as string);
        return Promise.resolve(Response.json({ stop: true }));
      },
    });
    const saved = { ...checkpoint, nextStep };
    assertEquals(await authority.acknowledge(saved), true);
    assertEquals(sent, { checkpoint: saved, settlement_required: true });
  });
}

for (const stop of [false, true]) {
  it(`publishes a stopped flag only for an authoritative boundary stop (${stop})`, async () => {
    const authority = createRunBoundAgentManualPause({
      apiUrl: "https://api.example.com",
      runId: "run_pause_test",
      token: "pause-test-token",
      signal: new AbortController().signal,
      fetch: () => Promise.resolve(Response.json({ stop, checkpoint: null, pauseRequested: true })),
    });
    if (stop) {
      const error = await assertRejects(() => authority.requested!());
      assertEquals(isAgentManualPauseBoundary(error), true);
    } else assertEquals(await authority.requested!(), true);
    assertEquals(hasHostedAgentPauseStopped(authority), stop);
  });
}

for (const reply of ["lost", "server-error", "malformed"] as const) {
  it(`keeps an uncertain acknowledgement held after ${reply} and cancellation`, async () => {
    const lifetime = new AbortController();
    const authority = createRunBoundAgentManualPause({
      apiUrl: "https://api.example.com",
      runId: "run_pause_test",
      token: "pause-test-token",
      signal: lifetime.signal,
      fetch: () => {
        lifetime.abort();
        if (reply === "lost") return Promise.reject(new TypeError("Reply lost after commit"));
        return Promise.resolve(
          reply === "server-error"
            ? new Response(null, { status: 503 })
            : Response.json({ unexpected: true }),
        );
      },
    });
    const error = await assertRejects(() => authority.acknowledge(checkpoint));
    assertEquals(isAgentManualPauseBoundary(error), true);
    assertEquals(hasHostedAgentPauseStopped(authority), true);
  });
}

it("does not erase an unknown acknowledgement when a later retry is rejected", async () => {
  let attempts = 0;
  const authority = createRunBoundAgentManualPause({
    apiUrl: "https://api.example.com",
    runId: "run_pause_test",
    token: "pause-test-token",
    signal: new AbortController().signal,
    fetch: () => {
      if (++attempts === 1) return Promise.reject(new TypeError("Reply lost after commit"));
      return Promise.resolve(new Response(null, { status: 409 }));
    },
  });
  const error = await assertRejects(() => authority.acknowledge(checkpoint));
  assertEquals(isAgentManualPauseBoundary(error), true);
  assertEquals(hasHostedAgentPauseStopped(authority), true);
  assertEquals(attempts, 2);
});

it("cancels an unconfirmed retirement hold without claiming a durable pause", async () => {
  const lifetime = new AbortController();
  const authority = createRunBoundAgentManualPause({
    apiUrl: "https://api.example.com",
    runId: "run_pause_test",
    token: "pause-test-token",
    signal: lifetime.signal,
    fetch: (_url, init) => {
      assert(init && "method" in init, "fetch must receive request options");
      if (init?.method === "POST") return Promise.resolve(Response.json({ stop: true }));
      lifetime.abort();
      return Promise.reject(new TypeError("Retirement probe cancelled"));
    },
  });
  const error = await assertRejects(() => authority.release!());
  assertEquals(isAgentManualPauseBoundary(error), false);
  assertEquals(hasHostedAgentPauseStopped(authority), false);
});

for (const abortLifetime of ["execution", "session"] as const) {
  it(`keeps a lazy inherited pause capability held when ${abortLifetime} ends`, async () => {
    const execution = new AbortController();
    const session = new AbortController();
    const ingress = {};
    const prepared = {};
    const clonedStart = {};
    const runtime = {};
    let constructions = 0;
    registerHostedAgentPauseFactory(ingress, (signal) => {
      constructions++;
      return createRunBoundAgentManualPause({
        apiUrl: "https://api.example.com",
        runId: "run_pause_test",
        token: "pause-test-token",
        signal,
        fetch: () => {
          (abortLifetime === "execution" ? execution : session).abort();
          throw new TypeError("Acknowledgement reply lost after commit");
        },
      });
    });
    inheritHostedAgentPauseCapability(prepared, ingress, execution.signal);
    inheritHostedAgentPauseCapability(clonedStart, prepared);
    assertEquals(constructions, 0);
    const capability = activateHostedAgentPauseCapability(clonedStart, session.signal)!;
    inheritHostedAgentPauseCapability(runtime, clonedStart);
    assertEquals(constructions, 1);
    let boundary: unknown;
    try {
      await capability.acknowledge(checkpoint);
    } catch (error) {
      boundary = error;
    }
    assertEquals(isAgentManualPauseBoundary(boundary), true);
    assertEquals(hasHostedAgentPauseStopped(runtime), true);
    assertEquals(JSON.stringify(runtime), "{}");
    assertEquals(activateHostedAgentPauseCapability(clonedStart, session.signal), capability);
    assertEquals(constructions, 1);
  });
}

it("checks pause intent without sending the continuation", async () => {
  const authority = createRunBoundAgentManualPause({
    apiUrl: "https://api.example.com",
    runId: "run_pause_test",
    token: "pause-test-token",
    signal: new AbortController().signal,
    fetch: (url, init) => {
      assert(init && "body" in init, "fetch must receive request options");
      assertEquals(
        String(url),
        "https://api.example.com/runs/run_pause_test/pause-checkpoint?boundary=true",
      );
      assertEquals(init && "body" in init ? init.body : undefined, undefined);
      return Promise.resolve(
        Response.json({ stop: false, checkpoint: null, pauseRequested: false }),
      );
    },
  });
  assertEquals(await authority.requested?.(), false);
});

it("retains checkpoint writes after resuming a durable continuation", async () => {
  const authority = createRunBoundAgentManualPause({
    apiUrl: "https://api.example.com",
    runId: "run_pause_test",
    token: "pause-test-token",
    signal: new AbortController().signal,
    fetch: (url) =>
      Promise.resolve(
        Response.json(
          String(url).endsWith("?boundary=true")
            ? { stop: false, checkpoint: null, pauseRequested: false }
            : { stop: false, checkpoint },
        ),
      ),
  });
  assertEquals(await authority.load(), checkpoint);
  assertEquals(await authority.requested?.(), true);
});

it("keeps acknowledgement checkpoints for a control plane without boundary probes", async () => {
  const authority = createRunBoundAgentManualPause({
    apiUrl: "https://api.example.com",
    runId: "run_pause_test",
    token: "pause-test-token",
    signal: new AbortController().signal,
    fetch: () => Promise.resolve(Response.json({ stop: false, checkpoint: null })),
  });
  assertEquals(await authority.requested?.(), true);
});

it("holds execution through a pause API outage until a valid reply arrives", async () => {
  let attempts = 0;
  const carrier = {};
  const authority = createRunBoundAgentManualPause({
    apiUrl: "https://api.example.com",
    runId: "run_pause_test",
    token: "pause-test-token",
    signal: new AbortController().signal,
    fetch: () => {
      assertEquals(hasHostedAgentPauseStopped(carrier), false);
      attempts++;
      return Promise.resolve(
        attempts <= 3
          ? new Response(null, { status: 503 })
          : Response.json({ stop: false, checkpoint: null, pauseRequested: false }),
      );
    },
  });
  inheritHostedAgentPauseCapability(carrier, authority);
  assertEquals(await authority.requested?.(), false);
  assertEquals(attempts, 4);
  assertEquals(hasHostedAgentPauseStopped(carrier), false);
});

it("retires a resumed continuation only after the dispatch gate confirms no pause", async () => {
  const authority = createRunBoundAgentManualPause({
    apiUrl: "https://api.example.com",
    runId: "run_pause_test",
    token: "pause-test-token",
    signal: AbortSignal.timeout(3000),
    fetch: (url, init) => {
      assert(init && "body" in init, "fetch must receive request options");
      if (init?.method === "POST") {
        assertEquals(JSON.parse(String(init.body)), { checkpoint: null });
        return Promise.resolve(Response.json({ stop: false }));
      }
      return Promise.resolve(
        Response.json(
          String(url).includes("?boundary=true")
            ? { stop: false, checkpoint: null, pauseRequested: false }
            : { stop: false, checkpoint },
        ),
      );
    },
  });
  await authority.load();
  assertEquals(await authority.requested?.(), true);
  assertEquals(await authority.release?.(), false);
  assertEquals(await authority.requested?.(), false);
});

it("loads a checkpoint at its byte budget with response envelope overhead", async () => {
  const nearLimit = { ...checkpoint, latestAssistantText: "" };
  nearLimit.latestAssistantText = "x".repeat(2 * 1024 * 1024 - JSON.stringify(nearLimit).length);
  const authority = createRunBoundAgentManualPause({
    apiUrl: "https://api.example.com",
    runId: "run_pause_test",
    token: "pause-test-token",
    signal: AbortSignal.timeout(3000),
    fetch: () => Promise.resolve(Response.json({ stop: false, checkpoint: nearLimit })),
  });
  const loaded = await authority.load() as typeof nearLimit;
  assertEquals(loaded.latestAssistantText.length, nearLimit.latestAssistantText.length);
});

it("sends the first boundary probe with the checkpoint load and answers from it", async () => {
  const urls: string[] = [];
  let releaseLoad: (() => void) | undefined;
  const loadHeld = new Promise<void>((resolve) => releaseLoad = resolve);
  const authority = createRunBoundAgentManualPause({
    apiUrl: "https://api.example.com",
    runId: "run_pause_test",
    token: "pause-test-token",
    signal: new AbortController().signal,
    fetch: async (url) => {
      urls.push(String(url));
      if (String(url).endsWith("?boundary=true")) {
        return Response.json({ stop: false, checkpoint: null, pauseRequested: false });
      }
      await loadHeld;
      return Response.json({ stop: false, checkpoint: null });
    },
  });
  const loading = authority.load();
  await Promise.resolve();
  assertEquals(urls, [
    "https://api.example.com/runs/run_pause_test/pause-checkpoint",
    "https://api.example.com/runs/run_pause_test/pause-checkpoint?boundary=true",
  ]);
  releaseLoad!();
  assertEquals(await loading, null);
  assertEquals(await authority.requested?.(), false);
  assertEquals(await authority.requested?.(), false);
  assertEquals(urls.length, 3);
});

it("asks again at the first boundary when the early probe got no usable reply", async () => {
  const replies = [
    new Response(null, { status: 503 }),
    Response.json({
      stop: false,
      checkpoint: null,
      pauseRequested: true,
    }),
  ];
  let probes = 0;
  const authority = createRunBoundAgentManualPause({
    apiUrl: "https://api.example.com",
    runId: "run_pause_test",
    token: "pause-test-token",
    signal: new AbortController().signal,
    fetch: (url) => {
      if (!String(url).endsWith("?boundary=true")) {
        return Promise.resolve(Response.json({ stop: false, checkpoint: null }));
      }
      return Promise.resolve(replies[probes++]!);
    },
  });
  assertEquals(await authority.load(), null);
  assertEquals(await authority.requested?.(), true);
  assertEquals(probes, 2);
});

function earlyProbeAuthority(input: {
  signal: AbortSignal;
  load: (attempt: number) => Response;
  probe: (attempt: number) => Response;
}) {
  const counts = { loads: 0, probes: 0 };
  const authority = createRunBoundAgentManualPause({
    apiUrl: "https://api.example.com",
    runId: "run_pause_test",
    token: "pause-test-token",
    signal: input.signal,
    fetch: (url) =>
      Promise.resolve(
        String(url).endsWith("?boundary=true")
          ? input.probe(++counts.probes)
          : input.load(++counts.loads),
      ),
  });
  return { authority, counts };
}

const noPause = () => Response.json({ stop: false, checkpoint: null, pauseRequested: false });
const loaded = () => Response.json({ stop: false, checkpoint: null });

it("honours a lifetime that ended between the load and the first boundary", async () => {
  const lifetime = new AbortController();
  const { authority, counts } = earlyProbeAuthority({
    signal: lifetime.signal,
    load: loaded,
    probe: noPause,
  });
  assertEquals(await authority.load(), null);
  lifetime.abort();
  const error = await assertRejects(() => authority.requested!());
  assertEquals(isAgentManualPauseBoundary(error), false);
  assertEquals(counts.probes, 1);
});

it("asks again at the first boundary when the checkpoint load had to retry", async () => {
  const { authority, counts } = earlyProbeAuthority({
    signal: new AbortController().signal,
    load: (attempt) => attempt === 1 ? new Response(null, { status: 503 }) : loaded(),
    probe: (attempt) =>
      attempt === 1
        ? noPause()
        : Response.json({ stop: false, checkpoint: null, pauseRequested: true }),
  });
  assertEquals(await authority.load(), null);
  assertEquals(await authority.requested?.(), true);
  assertEquals(counts, { loads: 2, probes: 2 });
});

it("asks again at the first boundary when the early answer is too old", async () => {
  const { authority, counts } = earlyProbeAuthority({
    signal: new AbortController().signal,
    load: loaded,
    probe: (attempt) =>
      attempt === 1
        ? noPause()
        : Response.json({ stop: false, checkpoint: null, pauseRequested: true }),
  });
  assertEquals(await authority.load(), null);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assertEquals(await authority.requested?.(), true);
  assertEquals(counts.probes, 2);
});

it("answers the first boundary from a slow early probe that just arrived", async () => {
  const { authority, counts } = earlyProbeAuthority({
    signal: new AbortController().signal,
    load: loaded,
    probe: (attempt) => {
      if (attempt > 1) {
        return Response.json({ stop: false, checkpoint: null, pauseRequested: true });
      }
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          await new Promise((resolve) => setTimeout(resolve, 600));
          controller.enqueue(
            new TextEncoder().encode('{"stop":false,"checkpoint":null,"pauseRequested":false}'),
          );
          controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "application/json" } });
    },
  });
  assertEquals(await authority.load(), null);
  assertEquals(await authority.requested?.(), false);
  assertEquals(counts.probes, 1);
});

it("stops at the first boundary when the early probe reports a stop", async () => {
  const { authority, counts } = earlyProbeAuthority({
    signal: new AbortController().signal,
    load: loaded,
    probe: () => Response.json({ stop: true, checkpoint: null }),
  });
  assertEquals(await authority.load(), null);
  const error = await assertRejects(() => authority.requested!());
  assertEquals(isAgentManualPauseBoundary(error), true);
  assertEquals(hasHostedAgentPauseStopped(authority), true);
  assertEquals(counts.probes, 1);
});
