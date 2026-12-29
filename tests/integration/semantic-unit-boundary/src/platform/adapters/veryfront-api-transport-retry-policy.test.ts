import {
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  createCanonicalVeryfrontApiTransport,
  createVeryfrontApiTransport,
  type VeryfrontApiTransportConfig,
} from "#veryfront/platform/adapters/veryfront-api-transport.ts";
import { VeryfrontAPIOperations } from "#veryfront/platform/adapters/veryfront-api-client/operations.ts";

const BASE_URL = "https://api.example.com";
const ONE_RETRY = { maxRetries: 1, initialDelay: 0, maxDelay: 0 };

/** Count the requests one call sends when the first answer is `first`, then 200. */
async function countRequests(
  first: () => Response | Promise<Response>,
  init: { method: string; headers?: HeadersInit; replaySafe?: boolean },
  shouldRetry?: VeryfrontApiTransportConfig<unknown>["shouldRetry"],
): Promise<number> {
  let requests = 0;
  const transport = createVeryfrontApiTransport<unknown>({
    baseUrl: BASE_URL,
    getToken: () => "token",
    retry: ONE_RETRY,
    shouldRetry,
  });
  await withMockFetch(
    () => {
      requests += 1;
      return requests === 1 ? Promise.resolve().then(first) : Promise.resolve(Response.json({}));
    },
    () => transport.request("/runs/run-1", init).catch(() => undefined),
  );
  return requests;
}

const unavailable = () => new Response(null, { status: 503, statusText: "Unavailable" });
const connectionReset = (): Response => {
  throw new TypeError("connection reset");
};

describe("Veryfront API transport default retry policy", () => {
  it("sends an unprotected mutation once after a 503 or a network failure", async () => {
    for (const method of ["POST", "PATCH", "patch"]) {
      assertEquals(await countRequests(unavailable, { method }), 1, `${method} 503`);
      assertEquals(await countRequests(connectionReset, { method }), 1, `${method} network`);
    }
  });

  it("retries an unprotected mutation the server rejected with 429", async () => {
    const limited = () => new Response(null, { status: 429, statusText: "Too Many Requests" });
    assertEquals(await countRequests(limited, { method: "POST" }), 2);
  });

  it("keeps bounded retries for idempotent methods", async () => {
    for (const method of ["GET", "HEAD", "OPTIONS", "PUT", "DELETE"]) {
      assertEquals(await countRequests(unavailable, { method }), 2, `${method} 503`);
      assertEquals(await countRequests(connectionReset, { method }), 2, `${method} network`);
    }
  });

  it("keeps bounded retries for a mutation that carries an Idempotency-Key", async () => {
    const headers = { "idempotency-key": "run-1:patch" };
    assertEquals(await countRequests(unavailable, { method: "PATCH", headers }), 2);
    assertEquals(await countRequests(connectionReset, { method: "POST", headers }), 2);
  });

  it("treats an Idempotency-Key from the default headers as protection", async () => {
    let requests = 0;
    const transport = createVeryfrontApiTransport<unknown>({
      baseUrl: BASE_URL,
      getToken: () => "token",
      retry: ONE_RETRY,
      defaultHeaders: { "Idempotency-Key": "run-1" },
    });
    await withMockFetch(
      () => {
        requests += 1;
        return Promise.resolve(requests === 1 ? unavailable() : Response.json({}));
      },
      () => transport.request("/runs/run-1", { method: "POST" }),
    );
    assertEquals(requests, 2);
  });

  it("keeps the transport error shape when it declines to resend", async () => {
    const transport = createVeryfrontApiTransport<unknown>({
      baseUrl: BASE_URL,
      getToken: () => "token",
      retry: { maxRetries: 2, initialDelay: 0, maxDelay: 0 },
    });
    const error = await withMockFetch(
      () => Promise.reject(new TypeError("connection reset")),
      () => assertRejects(() => transport.request("/runs/run-1", { method: "POST" })),
    );
    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "api-client-error");
    assertStringIncludes(error.message, "after 0 retries");

    const attempts: number[] = [];
    const wrapped = createVeryfrontApiTransport<unknown>({
      baseUrl: BASE_URL,
      getToken: () => "token",
      retry: ONE_RETRY,
      wrapFinalError: (lastError, lastAttempt) => {
        attempts.push(lastAttempt);
        return new Error(`host:${lastError.message}`);
      },
    });
    const hostError = await withMockFetch(
      () => Promise.resolve(unavailable()),
      () => assertRejects(() => wrapped.request("/runs/run-1", { method: "PATCH" })),
    );
    assertInstanceOf(hostError, Error);
    assertStringIncludes(hostError.message, "host:");
    assertEquals(attempts, [0]);
  });

  it("keeps bounded retries for a mutation the caller marks replay-safe", async () => {
    assertEquals(await countRequests(unavailable, { method: "POST", replaySafe: true }), 2);
    assertEquals(await countRequests(connectionReset, { method: "PATCH", replaySafe: true }), 2);
    assertEquals(await countRequests(unavailable, { method: "POST", replaySafe: false }), 1);
  });

  it("does not count a blank Idempotency-Key as protection", async () => {
    for (const key of ["", "  "]) {
      const headers = { "Idempotency-Key": key };
      assertEquals(await countRequests(unavailable, { method: "POST", headers }), 1, `"${key}"`);
    }
  });

  it("retries a 429 whose error body fails to download", async () => {
    const brokenLimit = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new TypeError("connection reset"));
          },
        }),
        { status: 429, statusText: "Too Many Requests" },
      );
    assertEquals(await countRequests(brokenLimit, { method: "POST" }), 2);
  });

  it("sends an unprotected mutation once when the 429 came after a redirect", async () => {
    const redirectedLimit = () => {
      const response = new Response(null, { status: 429, statusText: "Too Many Requests" });
      Object.defineProperty(response, "redirected", { value: true });
      return response;
    };
    assertEquals(await countRequests(redirectedLimit, { method: "POST" }), 1);
  });

  it("never retries a protected mutation on a 4xx other than 429", async () => {
    const conflict = () => new Response(null, { status: 409, statusText: "Conflict" });
    const headers = { "Idempotency-Key": "k" };
    assertEquals(await countRequests(conflict, { method: "POST", headers }), 1);
  });

  it("lets an explicit host shouldRetry decide for every method", async () => {
    const always = () => true;
    const never = () => false;
    assertEquals(await countRequests(unavailable, { method: "POST" }, always), 2);
    assertEquals(await countRequests(unavailable, { method: "GET" }, never), 1);
  });

  it("applies the default policy when a JavaScript caller passes a null shouldRetry", async () => {
    const absent = null as unknown as VeryfrontApiTransportConfig<unknown>["shouldRetry"];
    assertEquals(await countRequests(unavailable, { method: "POST" }, absent), 1);
  });

  it("applies the policy to the canonical transport", async () => {
    let requests = 0;
    const transport = createCanonicalVeryfrontApiTransport(BASE_URL, () => "token", ONE_RETRY);
    await withMockFetch(
      () => {
        requests += 1;
        return Promise.resolve(unavailable());
      },
      () =>
        assertRejects(() =>
          transport.request("/runs/run-1", { method: "PATCH", body: JSON.stringify({}) })
        ),
    );
    assertEquals(requests, 1);
  });
});

describe("VeryfrontAPIOperations retries replay-safe POSTs", () => {
  const MAX_RETRIES = 3;
  const project = "project-1";
  const version = "v1";
  const cases: Array<[string, boolean, (ops: VeryfrontAPIOperations) => Promise<unknown>]> = [
    [
      "writeReleaseAsset",
      true,
      (ops) =>
        ops.writeReleaseAsset(project, version, "sha256-abc", "text/css", new Uint8Array([1])),
    ],
    [
      "lookupReleaseAssets",
      true,
      (ops) => ops.lookupReleaseAssets(project, version, ["a".repeat(64)]),
    ],
    [
      "startReleaseAssetManifestBuild",
      true,
      (ops) => ops.startReleaseAssetManifestBuild(project, version),
    ],
    [
      "updateReleaseAssetManifestState",
      true,
      (ops) => ops.updateReleaseAssetManifestState(project, version, "failed", "boom"),
    ],
    ["createDependencyArtifactBuildResult", true, (ops) =>
      ops.createDependencyArtifactBuildResult(
        "artifact-1",
        1,
        { outcome: "failed" } as Parameters<
          VeryfrontAPIOperations["createDependencyArtifactBuildResult"]
        >[2],
      )],
    [
      "resolveDependencies",
      true,
      (ops) => ops.resolveDependencies(project, { specifiers: ["react"] }),
    ],
    ["startStyleArtifactBuild", true, (ops) =>
      ops.startStyleArtifactBuild(
        project,
        {
          styleProfileHash: "hash",
          branch: "main",
        } as Parameters<VeryfrontAPIOperations["startStyleArtifactBuild"]>[1],
      )],
    ["startStyleArtifactBuild with force", false, (ops) =>
      ops.startStyleArtifactBuild(
        project,
        {
          styleProfileHash: "hash",
          branch: "main",
          force: true,
        } as Parameters<VeryfrontAPIOperations["startStyleArtifactBuild"]>[1],
      )],
  ];

  for (const [name, retried, call] of cases) {
    it(`${name} sends ${retried ? "every retry" : "once"} on a constant 503`, async () => {
      let requests = 0;
      const ops = new VeryfrontAPIOperations(BASE_URL, "token", {
        maxRetries: MAX_RETRIES,
        initialDelay: 0,
        maxDelay: 0,
      });
      await withMockFetch(
        () => {
          requests += 1;
          return Promise.resolve(unavailable());
        },
        () => assertRejects(() => call(ops)),
      );
      assertEquals(requests, retried ? MAX_RETRIES + 1 : 1);
    });
  }
});
