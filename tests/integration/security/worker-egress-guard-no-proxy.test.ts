// Spawns a child Deno process with its own NO_PROXY, so it belongs in the
// integration suite rather than a hermetic unit module.
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";

/**
 * Runs both proxied guard paths in a child Deno process whose environment
 * holds `NO_PROXY`. Deno applies NO_PROXY even to an HttpClient given its own
 * proxy, and the environment is process-wide, so the case needs its own
 * process rather than an env edit that parallel test modules would also see.
 */
async function probeGuardUnderNoProxy(noProxy: string): Promise<{
  broker: { outcome: string; hits: number };
  pinned: { outcome: string; hits: number; pinnedDials: number };
}> {
  const guardModule =
    new URL("../../../src/security/sandbox/worker-egress-guard.ts", import.meta.url).href;
  const repoRoot = new URL("../../../", import.meta.url);
  const script = `
    import { guardedEgressFetch, startWorkerEgressBroker } from ${JSON.stringify(guardModule)};
    let hits = 0;
    const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, () => {
      hits++;
      return new Response("REACHED-INTERNAL");
    });
    const port = server.addr.port;
    const describeOutcome = async (request) => {
      try {
        const response = await request;
        return "status " + response.status + " " + await response.text();
      } catch (error) {
        return "blocked: " + (error instanceof Error ? error.message : String(error));
      }
    };

    const broker = startWorkerEgressBroker({ allowInternalEgress: false });
    const brokerOutcome = await describeOutcome(
      guardedEgressFetch("http://127.0.0.1:" + port + "/", undefined, {
        options: { httpBroker: broker.config.httpBroker },
      }),
    );
    broker.close();
    await broker.closed;
    const brokerHits = hits;

    hits = 0;
    let pinnedDials = 0;
    const pinnedOutcome = await describeOutcome(
      guardedEgressFetch("http://localhost:" + port + "/", undefined, {
        runtime: {
          connect: (options) => {
            pinnedDials++;
            return Deno.connect(options);
          },
        },
        options: {
          allowInternalEgress: true,
          resolveHost: () => Promise.resolve(["127.0.0.1"]),
        },
      }),
    );
    await server.shutdown();
    console.log(JSON.stringify({
      broker: { outcome: brokerOutcome, hits: brokerHits },
      pinned: { outcome: pinnedOutcome, hits, pinnedDials },
    }));
  `;
  const env = { ...Deno.env.toObject(), NO_PROXY: noProxy, no_proxy: noProxy };
  const output = await new Deno.Command(Deno.execPath(), {
    args: ["eval", "--ext=js", script],
    cwd: repoRoot,
    env,
    clearEnv: true,
    stdout: "piped",
    stderr: "piped",
    // A child that bypasses the guard can stall; bound it rather than hang the file.
    signal: AbortSignal.timeout(60_000),
  }).output();
  const stdout = new TextDecoder().decode(output.stdout).trim();
  if (!output.success) {
    throw new Error(`guard probe failed: ${new TextDecoder().decode(output.stderr)}`);
  }
  return JSON.parse(stdout.split("\n").at(-1) ?? "");
}

describe("worker-egress-guard under an inherited NO_PROXY", () => {
  for (
    const noProxy of ["127.0.0.1,localhost", "*", "127.0.0.0/8,.localhost", " ::1 , localhost "]
  ) {
    it(`refuses to send guarded requests around the egress proxy (NO_PROXY=${noProxy})`, async () => {
      const result = await probeGuardUnderNoProxy(noProxy);

      assertStringIncludes(result.broker.outcome, "blocked");
      assertEquals(result.broker.hits, 0, "an internal target must never be reached");
      assertStringIncludes(result.pinned.outcome, "blocked");
      assertEquals(
        result.pinned.hits,
        0,
        "a request that skips the pinned tunnel must not be sent",
      );
    });
  }

  it("still routes through the egress proxy when NO_PROXY does not match the target", async () => {
    const result = await probeGuardUnderNoProxy("example.com,10.0.0.0/8,.svc.cluster.local");

    assertStringIncludes(result.broker.outcome, "blocked");
    assertEquals(result.broker.hits, 0, "the SOCKS resolver still blocks the internal target");
    assertEquals(result.pinned.outcome, "status 200 REACHED-INTERNAL");
    assertEquals(result.pinned.pinnedDials, 1, "the request must travel through the pinned tunnel");
  });
});
