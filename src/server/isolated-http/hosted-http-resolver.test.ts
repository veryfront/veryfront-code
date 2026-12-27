import "#veryfront/schemas/_test-setup.ts";
import { FakeTime } from "#std/testing/time";
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { HostedExecutorAllocatorClient } from "#veryfront/agent/hosted/executor-session.ts";
import { getExecutorHttpInstallSchema } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { snapshotExecutorHttpApplicationConfiguration } from "./application-configuration.ts";
import { createHostedHttpIngress } from "./hosted-http-ingress.ts";
import {
  buildHostedHttpGenerationBindingInput,
  createHostedHttpResolver,
  createHostedHttpSourceRecordLookup,
  type HostedHttpResolverApi,
  type HostedHttpResolverOptions,
} from "./hosted-http-resolver.ts";

const SOURCE_API = "https://source-api.veryfront.test";
const REPOSITORY = "ghcr.io/veryfront/tenant-source";
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const FOREIGN_PROJECT_ID = "99999999-9999-4999-8999-999999999999";
const RELEASE_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_RELEASE_ID = "33333333-3333-4333-8333-333333333333";
const IMAGE = `${REPOSITORY}@sha256:${"b".repeat(64)}`;

const SERVICE_ACCOUNT_ID = "service-account-renderer";

/** Unsigned JWT with the given payload; the resolver reads claims, the API verifies. */
function jwt(claims: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  return `${encode({ alg: "RS256", typ: "JWT" })}.${encode(claims)}.signature`;
}

function serviceToken(projectId: string): string {
  return jwt({
    userId: SERVICE_ACCOUNT_ID,
    scope: ["projects:read", "files:read"],
    projectId,
    iat: 1_700_000_000,
    exp: 1_700_604_800,
  });
}

const authority = Object.freeze({
  projectId: PROJECT_ID,
  projectSlug: "project-a",
  releaseId: RELEASE_ID,
  environmentId: "environment-a",
  environmentName: "staging",
  sourceToken: serviceToken(PROJECT_ID),
});

function record(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 1,
    status: "resolved",
    api_origin: SOURCE_API,
    project_id: PROJECT_ID,
    release_id: RELEASE_ID,
    manifest_hash: "c".repeat(64),
    image: IMAGE,
    ...overrides,
  };
}

/** In-memory API that records which reads happened, in order. */
function fakeApi(overrides: Partial<HostedHttpResolverApi> = {}) {
  const calls: string[] = [];
  let variables: Record<string, string> = {
    APP_MESSAGE: "hello",
    OTEL_TRACES_ENABLED: "true",
    OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example",
  };
  const api: HostedHttpResolverApi = {
    readProject(value) {
      calls.push(`project:${value.sourceToken}`);
      return overrides.readProject?.(value, new AbortController().signal) ??
        Promise.resolve({ id: PROJECT_ID, name: "A", slug: "project-a" });
    },
    authorizeEnvironment(value, signal) {
      calls.push(`environment:${value.sourceToken}`);
      return overrides.authorizeEnvironment?.(value, signal) ??
        Promise.resolve(value.environmentId);
    },
    readEnvironment(value, signal) {
      calls.push(`variables:${value.sourceToken}`);
      return overrides.readEnvironment?.(value, signal) ?? Promise.resolve(variables);
    },
  };
  return {
    api,
    calls,
    setVariables(next: Record<string, string>) {
      variables = next;
    },
  };
}

const allocator: HostedExecutorAllocatorClient = {
  allocate: () => Promise.reject(new Error("not used")),
  observe: () => Promise.reject(new Error("not used")),
  renew: () => Promise.reject(new Error("not used")),
  release: () => Promise.reject(new Error("not used")),
};

function options(overrides: Partial<HostedHttpResolverOptions> = {}): HostedHttpResolverOptions {
  return {
    apiBaseUrl: "https://api.veryfront.test/api/",
    sourceApiOrigin: SOURCE_API,
    sourceImageRepository: REPOSITORY,
    serviceAccountId: SERVICE_ACCOUNT_ID,
    lookupSourceImage: createHostedHttpSourceRecordLookup([record()]),
    session: {
      expectedBrokerInstanceId: "broker-pod-uid",
      allocator,
      connectTransport: () => Promise.reject(new Error("not used")),
    },
    api: fakeApi().api,
    ...overrides,
  };
}

const signal = () => new AbortController().signal;

describe("hosted HTTP resolver", () => {
  it("orders resolutions by when authorization began, not when they finish", async () => {
    using time = new FakeTime(1_000_000);
    const stalled = Promise.withResolvers<Record<string, string>>();
    const fake = fakeApi({
      readEnvironment: (value) =>
        value.releaseId === RELEASE_ID ? stalled.promise : Promise.resolve({ APP_MESSAGE: "new" }),
    });
    const resolve = createHostedHttpResolver(options({
      api: fake.api,
      lookupSourceImage: createHostedHttpSourceRecordLookup([
        record(),
        record({ release_id: OTHER_RELEASE_ID }),
      ]),
    }));
    const earlier = resolve(authority, signal());
    time.tick(5);
    const later = await resolve({ ...authority, releaseId: OTHER_RELEASE_ID }, signal());
    stalled.resolve({ APP_MESSAGE: "old" });
    const finishedLast = await earlier;
    assertEquals(finishedLast.session.request.requestedAt, 1_000_000);
    assertEquals(later.session.request.requestedAt, 1_000_005);
  });

  it("authorizes identity with the source token before reading project variables", async () => {
    const fake = fakeApi();
    const resolve = createHostedHttpResolver(options({ api: fake.api }));
    const resolved = await resolve(authority, signal());

    assertEquals(fake.calls.slice(0, 2).toSorted(), [
      `environment:${authority.sourceToken}`,
      `project:${authority.sourceToken}`,
    ]);
    assertEquals(fake.calls[2], `variables:${authority.sourceToken}`);
    assertEquals(resolved.session.expectedImage, IMAGE);
    assertEquals(resolved.session.expectedBrokerInstanceId, "broker-pod-uid");
    assertEquals(resolved.session.request.owner, { scopeKind: "project", projectId: PROJECT_ID });
    assertEquals(resolved.session.request.source, { type: "release", releaseId: RELEASE_ID });
    assertEquals(resolved.session.request.executionProfile, "http");
    assert(resolved.session.request.requestedAt < resolved.session.request.prepareDeadlineAt);
    assertEquals(resolved.installation.environmentId, "environment-a");
    assertEquals(resolved.configuration?.variables, { APP_MESSAGE: "hello" });
    assertEquals(resolved.configuration?.projectSlug, "project-a");
    assertEquals(resolved.configuration?.configurationId, resolved.installation.configurationId);
    assertEquals(resolved.projectTracing?.status, "enabled");
    const installation = getExecutorHttpInstallSchema().parse({
      ...resolved.installation,
      binding: {
        allocationId: resolved.session.request.allocationId,
        invocationId: resolved.session.request.invocationId,
        generation: 1,
      },
    });
    snapshotExecutorHttpApplicationConfiguration(resolved.configuration, installation);
  });

  it("derives one opaque configuration identity per authorized configuration", async () => {
    const fake = fakeApi();
    const resolve = createHostedHttpResolver(options({ api: fake.api }));
    const first = await resolve(authority, signal());
    const same = await resolve(authority, signal());
    fake.setVariables({ APP_MESSAGE: "bye" });
    const changed = await resolve(authority, signal());
    assertEquals(first.installation.configurationId, same.installation.configurationId);
    assertNotEquals(first.installation.configurationId, changed.installation.configurationId);
    assert(!first.installation.configurationId.includes("hello"));
    assertNotEquals(first.session.request.allocationId, same.session.request.allocationId);
  });

  it("derives the same configuration identity on every replica with a shared key", async () => {
    const key = new Uint8Array(32).fill(7);
    const first = await createHostedHttpResolver(options({ configurationKey: key }))(
      authority,
      signal(),
    );
    const second = await createHostedHttpResolver(options({ configurationKey: key }))(
      authority,
      signal(),
    );
    const otherKey = await createHostedHttpResolver(
      options({ configurationKey: new Uint8Array(32).fill(8) }),
    )(authority, signal());
    assertEquals(first.installation.configurationId, second.installation.configurationId);
    assertNotEquals(first.installation.configurationId, otherKey.installation.configurationId);
  });

  it("wipes its raw copy of the configuration key once the key is imported", async () => {
    const key = new Uint8Array(32).fill(7);
    const subtle = crypto.subtle as SubtleCrypto & { importKey: SubtleCrypto["importKey"] };
    const importKey = subtle.importKey;
    const imported: Uint8Array[] = [];
    subtle.importKey = ((format: "raw", data: Uint8Array, ...rest: unknown[]) => {
      imported.push(data);
      return (importKey as (...args: unknown[]) => Promise<CryptoKey>).call(
        subtle,
        format,
        data,
        ...rest,
      );
    }) as SubtleCrypto["importKey"];
    try {
      const resolve = createHostedHttpResolver(options({ configurationKey: key }));
      const first = await resolve(authority, signal());
      const second = await resolve(authority, signal());
      assertEquals(first.installation.configurationId, second.installation.configurationId);
      assertEquals(imported.length, 1);
      assertNotEquals(imported[0], key);
      assertEquals(imported[0]!.every((byte) => byte === 0), true);
      // The caller's buffer is the caller's to wipe.
      assertEquals(key.every((byte) => byte === 7), true);
    } finally {
      delete (subtle as { importKey?: unknown }).importKey;
    }
  });

  it("keeps configuration identities distinct for lone surrogates", async () => {
    const fake = fakeApi();
    const resolve = createHostedHttpResolver(options({ api: fake.api }));
    fake.setVariables({ APP_VALUE: "\uD800" });
    const surrogate = await resolve(authority, signal());
    fake.setVariables({ APP_VALUE: "\uFFFD" });
    const replacement = await resolve(authority, signal());
    assertEquals(surrogate.configuration?.variables.APP_VALUE, "\uD800");
    assertNotEquals(
      surrogate.installation.configurationId,
      replacement.installation.configurationId,
    );
  });

  it("derives a distinct configuration identity for a renamed slug or environment", async () => {
    // One resolver, so one HMAC key: only the identity fields differ between calls.
    const resolve = createHostedHttpResolver(options({
      api: fakeApi({
        readProject: (value) =>
          Promise.resolve({ id: PROJECT_ID, name: "A", slug: value.projectSlug }),
      }).api,
    }));
    const baseline = await resolve(authority, signal());
    const same = await resolve(authority, signal());
    const renamedSlug = await resolve({ ...authority, projectSlug: "project-renamed" }, signal());
    const renamedEnvironment = await resolve(
      { ...authority, environmentName: "staging-renamed" },
      signal(),
    );
    assertEquals(baseline.installation.configurationId, same.installation.configurationId);
    const ids = [baseline, renamedSlug, renamedEnvironment].map((resolved) =>
      resolved.installation.configurationId
    );
    assertEquals(new Set(ids).size, 3);
    assertEquals(renamedSlug.configuration?.projectSlug, "project-renamed");
    assertEquals(renamedEnvironment.configuration?.environmentName, "staging-renamed");
  });

  it("refuses a resolution that outlives its deadline and releases the ingress permit", async () => {
    using time = new FakeTime(1_000_000);
    let readStarted = Promise.withResolvers<void>();
    let stalled = 0;
    let stall = true;
    const fake = fakeApi({
      // A variables endpoint that never answers; only an abort ends the read.
      readEnvironment: (_value, readSignal) =>
        stall
          ? new Promise((_resolve, reject) => {
            stalled++;
            readStarted.resolve();
            readSignal.addEventListener("abort", () => reject(readSignal.reason), { once: true });
          })
          : Promise.resolve({ APP_MESSAGE: "hello" }),
    });
    const resolve = createHostedHttpResolver(options({ api: fake.api, resolutionTimeoutMs: 20 }));
    const timedOut = assertRejects(() => resolve(authority, signal()), DOMException, "timed out");
    await readStarted.promise;
    time.tick(20);
    await timedOut;
    assertEquals(stalled, 1);

    let dispatches = 0;
    const ingress = createHostedHttpIngress({
      maxPreparing: 1,
      broker: {
        fetch() {
          dispatches++;
          return Promise.resolve(new Response("isolated"));
        },
      },
      resolve,
    });
    const selection = {
      ...authority,
      mode: "production" as const,
      hostMode: "production" as const,
      proxyTrusted: true,
    };
    readStarted = Promise.withResolvers<void>();
    const firstPending = ingress(new Request("https://app.example/page"), selection);
    await readStarted.promise;
    time.tick(20);
    const first = await firstPending;
    assertEquals(first.status, 503);
    assertEquals(first.headers.get("cache-control"), "no-store");
    await first.body?.cancel();
    stall = false;
    // Recovery has the same deadline; crypto scheduling must not advance the test clock.
    const second = await ingress(new Request("https://app.example/page"), selection);
    assertEquals(await second.text(), "isolated");
    assertEquals(dispatches, 1);
  });

  it("refuses new resolutions while work that ignored its deadline is still pending", async () => {
    const stalled: Array<(value: unknown) => void> = [];
    let lookups = 0;
    const resolve = createHostedHttpResolver(options({
      resolutionTimeoutMs: 20,
      maxPendingResolutions: 2,
      // Ignores its abort signal and settles only when released.
      lookupSourceImage: () => {
        lookups++;
        return new Promise((settle) => stalled.push(settle));
      },
    }));
    await assertRejects(() => resolve(authority, signal()), DOMException, "timed out");
    await assertRejects(() => resolve(authority, signal()), DOMException, "timed out");
    assertEquals(lookups, 2);

    // At the bound a resolution is refused before any read starts.
    await assertRejects(() => resolve(authority, signal()), Error, "capacity is exhausted");
    assertEquals(lookups, 2);

    // Once the detached work settles, resolutions are admitted again.
    for (const settle of stalled.splice(0)) settle(record());
    await new Promise((done) => setTimeout(done, 0));
    await assertRejects(() => resolve(authority, signal()), DOMException, "timed out");
    assertEquals(lookups, 3);
    for (const settle of stalled.splice(0)) settle(record());
  });

  it("keeps a check that ignored cancellation in admission after a sibling refuses", async () => {
    const stalled: Array<(value: unknown) => void> = [];
    let lookups = 0;
    const resolve = createHostedHttpResolver(options({
      maxPendingResolutions: 2,
      api: fakeApi({
        // Refuses at once, so the resolution settles while the lookup is still running.
        authorizeEnvironment: () => Promise.reject(new Error("environment mismatch")),
      }).api,
      // Ignores its abort signal and settles only when released.
      lookupSourceImage: () => {
        lookups++;
        return new Promise((settle) => stalled.push(settle));
      },
    }));
    await assertRejects(() => resolve(authority, signal()), Error, "environment mismatch");
    await assertRejects(() => resolve(authority, signal()), Error, "environment mismatch");
    assertEquals(lookups, 2);

    // Both lookups are still running, so a third resolution starts no read.
    await assertRejects(() => resolve(authority, signal()), Error, "capacity is exhausted");
    assertEquals(lookups, 2);

    for (const settle of stalled.splice(0)) settle(record());
    await new Promise((done) => setTimeout(done, 0));
    await assertRejects(() => resolve(authority, signal()), Error, "environment mismatch");
    assertEquals(lookups, 3);
    for (const settle of stalled.splice(0)) settle(record());
  });

  it("returns at the deadline even when an operation ignores its abort signal", async () => {
    using time = new FakeTime(1_000_000);
    let lookupStarted = Promise.withResolvers<void>();
    let ignore = true;
    let lookups = 0;
    const resolve = createHostedHttpResolver(options({
      resolutionTimeoutMs: 20,
      // Never settles, even after abort, while `ignore` is set.
      lookupSourceImage: () => {
        lookups++;
        lookupStarted.resolve();
        return ignore ? new Promise(() => {}) : Promise.resolve(record());
      },
    }));
    const timedOut = assertRejects(() => resolve(authority, signal()), DOMException, "timed out");
    await lookupStarted.promise;
    time.tick(20);
    await timedOut;

    let dispatches = 0;
    const ingress = createHostedHttpIngress({
      maxPreparing: 1,
      broker: {
        fetch() {
          dispatches++;
          return Promise.resolve(new Response("isolated"));
        },
      },
      resolve,
    });
    const selection = {
      ...authority,
      mode: "production" as const,
      hostMode: "production" as const,
      proxyTrusted: true,
    };
    lookupStarted = Promise.withResolvers<void>();
    const firstPending = ingress(new Request("https://app.example/page"), selection);
    await lookupStarted.promise;
    time.tick(20);
    const first = await firstPending;
    assertEquals(first.status, 503);
    await first.body?.cancel();
    ignore = false;
    const second = await ingress(new Request("https://app.example/page"), selection);
    assertEquals(await second.text(), "isolated");
    assertEquals([lookups, dispatches], [3, 1]);
  });

  it("refuses a missing or oversized source token without any read", async () => {
    const fake = fakeApi();
    const resolve = createHostedHttpResolver(options({ api: fake.api }));
    await assertRejects(() => resolve({ ...authority, sourceToken: "" }, signal()));
    await assertRejects(() => resolve({ ...authority, sourceToken: "x".repeat(8193) }, signal()));
    assertEquals(fake.calls, []);
  });

  it("applies the installed source credential rule: no whitespace or non-ASCII", async () => {
    const fake = fakeApi();
    const resolve = createHostedHttpResolver(options({ api: fake.api }));
    for (const sourceToken of [`${authority.sourceToken} `, `${authority.sourceToken}\né`]) {
      await assertRejects(() => resolve({ ...authority, sourceToken }, signal()));
    }
    assertEquals(fake.calls, []);
  });

  it("refuses credentials that are not bound to the requested project before any read", async () => {
    for (
      const [name, sourceToken] of [
        ["service credential for another project", serviceToken(FOREIGN_PROJECT_ID)],
        ["service credential without a project", jwt({ userId: SERVICE_ACCOUNT_ID, scope: [] })],
        ["user session", jwt({ userId: "user-1", scope: ["projects:read"] })],
        [
          "user session naming the project",
          jwt({ userId: "user-1", scope: ["projects:read"], projectId: PROJECT_ID }),
        ],
        [
          "user-scoped service credential",
          jwt({
            userId: SERVICE_ACCOUNT_ID,
            scope: ["projects:read", "user_read_id_user-1"],
            projectId: PROJECT_ID,
          }),
        ],
        ["credential without scopes", jwt({ userId: SERVICE_ACCOUNT_ID, projectId: PROJECT_ID })],
        ["opaque API key", "vf_api_key_0123456789abcdef"],
        [
          "run-event writer credential",
          jwt({
            userId: SERVICE_ACCOUNT_ID,
            serviceAccountId: SERVICE_ACCOUNT_ID,
            actorType: "service_account",
            tokenUse: "run_event_writer",
            scope: ["projects:read", "runs:write"],
            projectId: PROJECT_ID,
          }),
        ],
        [
          "run-write scope without purpose claims",
          jwt({
            userId: SERVICE_ACCOUNT_ID,
            scope: ["projects:read", "runs:write"],
            projectId: PROJECT_ID,
          }),
        ],
        [
          "managed source read claims",
          jwt({
            userId: SERVICE_ACCOUNT_ID,
            tokenUse: "managed_source_read",
            scope: ["projects:read", "files:read"],
            projectId: PROJECT_ID,
          }),
        ],
        [
          "scopes without projects:read",
          jwt({ userId: SERVICE_ACCOUNT_ID, scope: ["files:read"], projectId: PROJECT_ID }),
        ],
        ["malformed payload", "header.not-base64!.signature"],
        [
          "credential without iat",
          jwt({
            userId: SERVICE_ACCOUNT_ID,
            scope: ["projects:read"],
            projectId: PROJECT_ID,
            exp: 1_700_604_800,
          }),
        ],
        [
          "credential without exp",
          jwt({
            userId: SERVICE_ACCOUNT_ID,
            scope: ["projects:read"],
            projectId: PROJECT_ID,
            iat: 1_700_000_000,
          }),
        ],
        [
          "credential with non-numeric iat and exp",
          jwt({
            userId: SERVICE_ACCOUNT_ID,
            scope: ["projects:read"],
            projectId: PROJECT_ID,
            iat: "1700000000",
            exp: "1700604800",
          }),
        ],
        [
          "credential expiring before issue",
          jwt({
            userId: SERVICE_ACCOUNT_ID,
            scope: ["projects:read"],
            projectId: PROJECT_ID,
            iat: 1_700_604_800,
            exp: 1_700_000_000,
          }),
        ],
        [
          "credential with an additional claim",
          jwt({
            userId: SERVICE_ACCOUNT_ID,
            scope: ["projects:read"],
            projectId: PROJECT_ID,
            iat: 1_700_000_000,
            exp: 1_700_604_800,
            aud: "veryfront",
          }),
        ],
      ] as const
    ) {
      const fake = fakeApi();
      const lookups: unknown[] = [];
      const resolve = createHostedHttpResolver(options({
        api: fake.api,
        lookupSourceImage: (request) => {
          lookups.push(request);
          return Promise.resolve(record());
        },
      }));
      await assertRejects(() => resolve({ ...authority, sourceToken }, signal()), Error, "", name);
      assertEquals([fake.calls, lookups], [[], []], name);
    }
  });

  it("accepts the edge proxy credential with its standard claims and default scopes", async () => {
    const token = jwt({
      userId: SERVICE_ACCOUNT_ID,
      scope: [
        "projects:read",
        "components:read",
        "files:read",
        "pages:read",
        "users:read",
        "conversations:read",
        "cache:read",
        "cache:write",
        "cache:delete",
      ],
      projectId: PROJECT_ID,
      iat: 1_700_000_000,
      exp: 1_700_604_800,
    });
    const resolve = createHostedHttpResolver(options());
    const resolved = await resolve({ ...authority, sourceToken: token }, signal());
    assertEquals(resolved.session.expectedImage, IMAGE);
  });

  it("accepts only distribution repository names, without tag, digest or invalid port", () => {
    createHostedHttpResolver(
      options({ sourceImageRepository: "registry.example:5000/team/source" }),
    );
    createHostedHttpResolver(options({ sourceImageRepository: "localhost:5000/source" }));
    createHostedHttpResolver(options({ sourceImageRepository: "registry.example:65535/source" }));
    createHostedHttpResolver(options({ sourceImageRepository: "registry.example:1/source" }));
    createHostedHttpResolver(options({ sourceImageRepository: "ghcr.io/team/source__x.y-z" }));
    createHostedHttpResolver(options({ sourceImageRepository: "source" }));
    createHostedHttpResolver(options({ sourceImageRepository: "a".repeat(255) }));
    createHostedHttpResolver(
      options({ sourceImageRepository: `${"a".repeat(63)}.example/team/source` }),
    );
    for (
      const repository of [
        "registry.example:99999/team/source",
        "registry.example:65536/team/source",
        "registry.example:0/team/source",
        "registry.example:00000/team/source",
        "ghcr.io/team/source-",
        "ghcr.io/team/-source",
        "ghcr.io/team//source",
        "ghcr.io/team/source.",
        "ghcr.io/Team/source",
        "-registry.example/source",
        "registry.example:5000:1/source",
        `${"a".repeat(64)}.example/team/source`,
        `${Array.from({ length: 5 }, () => "a".repeat(63)).join(".")}/source`,
        "a".repeat(256),
        "",
        "ghcr.io/veryfront/tenant-source:latest",
        "registry.example:5000/team/source:v1",
        `ghcr.io/veryfront/tenant-source@sha256:${"a".repeat(64)}`,
        "registry.example:5000",
        "source:123",
      ]
    ) {
      assertThrows(
        () => createHostedHttpResolver(options({ sourceImageRepository: repository })),
        TypeError,
        undefined,
        repository,
      );
    }
  });

  it("refuses a rejected token or a foreign slug before reading project variables", async () => {
    for (
      const readProject of [
        () => Promise.reject(new Error("401")),
        () => Promise.resolve({ id: PROJECT_ID, name: "A", slug: "project-b" }),
        () => Promise.resolve({ id: FOREIGN_PROJECT_ID, name: "A", slug: "project-a" }),
        () => Promise.resolve("not a project"),
      ]
    ) {
      const fake = fakeApi({ readProject });
      const resolve = createHostedHttpResolver(options({ api: fake.api }));
      await assertRejects(() => resolve(authority, signal()));
      assertEquals(fake.calls.some((call) => call.startsWith("variables")), false);
    }
  });

  it("refuses an environment or release mismatch and cancels the other checks", async () => {
    let lookupAborted = false;
    const fake = fakeApi({
      authorizeEnvironment: () => Promise.reject(new Error("release mismatch")),
    });
    const resolve = createHostedHttpResolver(options({
      api: fake.api,
      lookupSourceImage: (_request, lookupSignal) =>
        new Promise((_resolve, reject) => {
          lookupSignal.addEventListener("abort", () => {
            lookupAborted = true;
            reject(lookupSignal.reason);
          });
        }),
    }));
    await assertRejects(() => resolve(authority, signal()), Error, "release mismatch");
    assert(lookupAborted, "the pending lookup must be canceled and settled");
    assertEquals(fake.calls.some((call) => call.startsWith("variables")), false);
  });

  it("refuses a published image that belongs to another project", async () => {
    const fake = fakeApi();
    const lookups: unknown[] = [];
    const resolve = createHostedHttpResolver(options({
      api: fake.api,
      lookupSourceImage(request) {
        lookups.push(request);
        return Promise.resolve(record({ project_id: FOREIGN_PROJECT_ID }));
      },
    }));
    await assertRejects(() => resolve(authority, signal()));
    assertEquals(lookups, [{ projectId: PROJECT_ID, releaseId: RELEASE_ID }]);
    assertEquals(fake.calls.some((call) => call.startsWith("variables")), false);
  });

  it("refuses publication records for another release, origin or repository", async () => {
    for (
      const mismatch of [
        { release_id: OTHER_RELEASE_ID },
        { api_origin: "https://other-api.veryfront.test" },
        { image: `ghcr.io/attacker/source@sha256:${"b".repeat(64)}` },
        { image: `${REPOSITORY}:latest` },
        { status: "pending" },
        { schema_version: 2 },
      ]
    ) {
      const resolve = createHostedHttpResolver(options({
        lookupSourceImage: () => Promise.resolve(record(mismatch)),
      }));
      await assertRejects(() => resolve(authority, signal()));
    }
    // A custom lookup's record has the same per-record budget as the host list.
    const oversized = createHostedHttpResolver(options({
      lookupSourceImage: () => Promise.resolve(record({ note: "x".repeat(20 * 1024) })),
    }));
    await assertRejects(() => oversized(authority, signal()));
    const trailing = createHostedHttpResolver(options({
      lookupSourceImage: () => Promise.resolve(record({ api_origin: `${SOURCE_API}/` })),
    }));
    assertEquals((await trailing(authority, signal())).session.expectedImage, IMAGE);
    // An explicit default port names the same origin on either side.
    for (
      const [configured, published] of [
        [`${SOURCE_API}:443`, `${SOURCE_API}:443`],
        [SOURCE_API, `${SOURCE_API}:443/`],
        [`${SOURCE_API}:443`, SOURCE_API],
      ]
    ) {
      const resolveDefaultPort = createHostedHttpResolver(options({
        sourceApiOrigin: configured,
        lookupSourceImage: () => Promise.resolve(record({ api_origin: published })),
      }));
      assertEquals(
        (await resolveDefaultPort(authority, signal())).session.expectedImage,
        IMAGE,
        `${configured} / ${published}`,
      );
    }
    // A different port or a path is a different origin.
    for (
      const published of [
        `${SOURCE_API}:8443`,
        `${SOURCE_API}/api`,
        "http://source-api.veryfront.test",
      ]
    ) {
      const resolveOther = createHostedHttpResolver(options({
        lookupSourceImage: () => Promise.resolve(record({ api_origin: published })),
      }));
      await assertRejects(() => resolveOther(authority, signal()), Error, "", published);
    }
  });

  it("refuses a release with no publication record and an aborted lookup", async () => {
    const lookup = createHostedHttpSourceRecordLookup([
      record({ project_id: FOREIGN_PROJECT_ID }),
    ]);
    const resolve = createHostedHttpResolver(options({ lookupSourceImage: lookup }));
    await assertRejects(() => resolve(authority, signal()));
    const aborted = new AbortController();
    aborted.abort();
    await assertRejects(() =>
      Promise.resolve().then(() =>
        lookup({ projectId: FOREIGN_PROJECT_ID, releaseId: RELEASE_ID }, aborted.signal)
      )
    );
  });

  it("rejects host configuration it cannot enforce", () => {
    for (
      const invalid of [
        { apiBaseUrl: "http://api.veryfront.test" },
        { apiBaseUrl: "not a url" },
        { apiBaseUrl: "https://api.veryfront.test/api?" },
        { apiBaseUrl: "https://api.veryfront.test/api#" },
        { apiBaseUrl: "https://api.veryfront.test:0/api" },
        { sourceApiOrigin: "https://source.test:0" },
        { sourceApiOrigin: "https://source.test?" },
        { sourceApiOrigin: "https://source.test/path" },
        { sourceImageRepository: "" },
        { lookupSourceImage: undefined as never },
        { session: { ...options().session, expectedBrokerInstanceId: "" } },
        { session: { ...options().session, expectedBrokerInstanceId: "broker pod" } },
        { session: { ...options().session, expectedBrokerInstanceId: "-broker" } },
        { session: { ...options().session, expectedBrokerInstanceId: "b".repeat(129) } },
        { session: { ...options().session, expectedBrokerInstanceId: 7 as never } },
        { session: { ...options().session, ownerSignal: {} as never } },
        { session: undefined as never },
        { session: { ...options().session, pollIntervalMs: 0 } },
        { session: { ...options().session, requestTimeoutMs: 30_001 } },
        { session: { ...options().session, cleanupTimeoutMs: 1.5 } },
        { session: { ...options().session, allocator: null as never } },
        { session: { ...options().session, allocator: {} as never } },
        { session: { ...options().session, allocator: [] as never } },
        {
          session: {
            ...options().session,
            allocator: { ...options().session.allocator, release: undefined as never },
          },
        },
        { serviceAccountId: "" },
        { serviceAccountId: undefined as never },
        { configurationKey: new Uint8Array(16) },
        { resolutionTimeoutMs: 0 },
        { resolutionTimeoutMs: 60_001 },
        { maxPendingResolutions: 0 },
        { maxPendingResolutions: 4097 },
        { prepareTimeoutMs: 0 },
        { hardTimeoutMs: 10 },
        { prepareTimeoutMs: 120_000, hardTimeoutMs: 60_000 },
      ]
    ) {
      assertThrows(() => createHostedHttpResolver(options(invalid)), TypeError);
    }
  });

  it("refuses invalid, oversized or ambiguous publication records", () => {
    assertThrows(
      () =>
        createHostedHttpSourceRecordLookup([
          record(),
          record({ image: `${REPOSITORY}@sha256:${"e".repeat(64)}` }),
        ]),
      TypeError,
      "conflict",
    );
    assertThrows(() => createHostedHttpSourceRecordLookup([{ project_id: PROJECT_ID }]), TypeError);
    assertThrows(() => createHostedHttpSourceRecordLookup({} as never), TypeError);
    // One record over its own budget, and a list over the shared budget.
    assertThrows(
      () => createHostedHttpSourceRecordLookup([record({ note: "x".repeat(20 * 1024) })]),
      TypeError,
    );
    assertThrows(
      () =>
        createHostedHttpSourceRecordLookup(
          Array.from({ length: 400 }, (_, index) =>
            record({
              release_id: `22222222-2222-4222-8222-${String(index).padStart(12, "0")}`,
              note: "x".repeat(12 * 1024),
            })),
        ),
      TypeError,
      "bounded list",
    );
    assertThrows(
      () =>
        createHostedHttpSourceRecordLookup([
          record(),
          record({ api_origin: "https://other-api.veryfront.test" }),
        ]),
      TypeError,
      "conflict",
    );
    // Canonically equivalent but distinct metadata keys, in opposite insertion orders.
    createHostedHttpSourceRecordLookup([
      { ...record(), "\u00e9": 1, "e\u0301": 2 },
      { "e\u0301": 2, "\u00e9": 1, ...record() },
    ]);
    // An identical duplicate, in any key order, is accepted.
    createHostedHttpSourceRecordLookup([record(), { ...record(), schema_version: 1 }]);
    createHostedHttpSourceRecordLookup([record(), record()]);
  });

  it("builds the generation binding inputs from the resolved installation", async () => {
    const resolve = createHostedHttpResolver(options());
    const resolved = await resolve(authority, signal());
    const binding = buildHostedHttpGenerationBindingInput(resolved);
    assertEquals(binding, {
      projectId: PROJECT_ID,
      environmentId: "environment-a",
      sourceSnapshotId: IMAGE,
      configurationId: resolved.installation.configurationId,
    });
    assert(Object.isFrozen(binding));
    assertThrows(
      () =>
        buildHostedHttpGenerationBindingInput({
          ...resolved,
          installation: {
            ...resolved.installation,
            owner: { scopeKind: "project", projectId: FOREIGN_PROJECT_ID },
          },
        }),
      TypeError,
    );
    assertThrows(
      () =>
        buildHostedHttpGenerationBindingInput({
          ...resolved,
          installation: {
            ...resolved.installation,
            source: { type: "release", releaseId: OTHER_RELEASE_ID },
          },
        }),
      TypeError,
      "one release",
    );
  });
});
