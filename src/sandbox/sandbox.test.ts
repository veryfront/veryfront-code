import { legacyFields } from "#veryfront/testing/legacy-fields.ts";
import { FakeTime } from "#std/testing/time";
import "#veryfront/schemas/_test-setup.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert";
import { deleteEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import {
  deleteHostSecret,
  markEnvFileValue,
  setHostSecret,
} from "#veryfront/platform/compat/process/env.ts";
import {
  commandResponse,
  type FetchCall,
  headerValue,
  installMockFetch as createSandboxFetchMock,
  jsonBody,
  jsonFixtureBody,
  jsonResponse,
  type MockResponseEntry,
  mockTimers,
  ndjsonResponse,
  restoreTimers,
  SANDBOX_ENV_KEYS,
  textResponse,
} from "./sandbox.test-helpers.ts";
import {
  installMockFetch as installHostMockFetch,
  restoreMockFetch as restoreHostMockFetch,
} from "#veryfront/testing/mock-fetch.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/multi-project-adapter.ts";
import { runWithProjectEnv } from "../server/project-env/storage.ts";
import { VeryfrontError } from "#veryfront/errors";
import type { CommandStreamEvent } from "./sandbox.ts";
import type { SandboxOptions } from "./types.ts";
import { hasTemporarySandboxPolicy } from "./response.ts";
import { Sandbox, waitForSandboxReady } from "./sandbox.ts";
import { LazySandbox, resolveDefaultSandboxRuntimeEndpoint } from "./lazy-sandbox.ts";
import { logger } from "#veryfront/utils/logger/logger.ts";
import { __resetEnvLoaderForTests } from "#veryfront/utils/env-loader.ts";
import { __runWithOutboundFetchTransportForTests } from "#veryfront/security/http/outbound-fetch.ts";
import { runWithVeryfrontCloudContext } from "#veryfront/provider/veryfront-cloud/context.ts";

// These Deno fixtures replace the Web timer API with numeric handles.
const webTimers = globalThis as Pick<
  Window,
  "setTimeout" | "clearTimeout" | "setInterval" | "clearInterval"
>;

// Mock fetch for testing
let fetchCalls: FetchCall[] = [];
let fetchResponses: MockResponseEntry[] = [];

function clearSandboxEnvironment(): void {
  deleteEnv("VERYFRONT_API_BASE_URL");
  for (const key of SANDBOX_ENV_KEYS) deleteEnv(key);
}

function mockFetch(responses: MockResponseEntry[]) {
  fetchResponses = [...responses];
  fetchCalls = [];
  const queuedFetch = createSandboxFetchMock({ calls: fetchCalls, responses: fetchResponses });
  const sessions = new Map<string, Record<string, unknown>>();
  installHostMockFetch(
    (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      // Lifecycle fixtures model the server's latest POST/PATCH/poll metadata.
      // Fresh cleanup reads are additional visible requests, not queued DELETE responses.
      if (init?.method === "GET" && init.cache === "no-store" && sessions.has(url)) {
        fetchCalls.push({ url, init });
        return jsonResponse(sessions.get(url));
      }
      const response = await queuedFetch(input, init);
      if (response.ok && response.headers.get("Content-Type")?.includes("application/json")) {
        const record = jsonFixtureBody(response);
        if (
          record && typeof record === "object" && "id" in record && typeof record.id === "string" &&
          "endpoint" in record
        ) {
          sessions.set(`${new URL(url).origin}/sandboxes/${encodeURIComponent(record.id)}`, record);
        }
      }
      return response;
    }) as typeof fetch,
  );
}

async function countTextDecoderFlushes(action: () => Promise<void>): Promise<number> {
  const originalDecode = TextDecoder.prototype.decode;
  let flushCount = 0;

  TextDecoder.prototype.decode = function (
    ...args: Parameters<TextDecoder["decode"]>
  ): string {
    if (args.length === 0 || args[0] === undefined) {
      flushCount += 1;
    }
    return Reflect.apply(originalDecode, this, args);
  };

  try {
    await action();
    return flushCount;
  } finally {
    TextDecoder.prototype.decode = originalDecode;
  }
}

/** The API's wording when a sandbox create call names no project. */
const MISSING_PROJECT_DETAIL =
  "project_id (or an environment_id that belongs to a project) is required to create a sandbox session";
const MISSING_PROJECT_HINT =
  "Pass projectReference (REST field project_reference) with the project slug or ID";

describe("Sandbox", () => {
  it("connects to an explicitly authenticated HTTP loopback sandbox", async () => {
    mockFetch([
      jsonResponse({ id: "session-1", endpoint: "http://localhost:43210", status: "running" }),
    ]);
    await Sandbox.create({ apiUrl: "http://localhost:43210", authToken: "explicit-token" });
    assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer explicit-token");
  });

  beforeEach(() => {
    __resetEnvLoaderForTests();
    clearSandboxEnvironment();
    fetchCalls = [];
    fetchResponses = [];
  });

  afterEach(() => {
    restoreTimers();
    restoreHostMockFetch();
    clearSandboxEnvironment();
    deleteHostSecret("VERYFRONT_API_TOKEN");
    __resetEnvLoaderForTests();
  });

  for (const lazy of [false, true]) {
    for (
      const policy of [
        {},
        { ttl_mode: null },
        { ttl_mode: "future" },
        { ttl_mode: "always_on" },
        { ttl_mode: "duration" },
        { ttl_mode: "duration", ttl_hours: null },
        { ttl_mode: "default", ttl_hours: 0 },
        { ttl_mode: "default", ttl_hours: -1 },
        { ttl_mode: "default", ttl_hours: "4" },
      ]
    ) {
      it(`retains an ephemeral creation without confirmed temporary lifetime: lazy=${lazy}, ${JSON.stringify(policy)}`, async () => {
        mockFetch([
          jsonResponse({
            id: "lifetime-policy",
            endpoint: "https://sb.test",
            status: "running",
            workspace_storage: "ephemeral",
            ...policy,
          }),
          ...(lazy ? [jsonResponse({ ok: true })] : []),
          jsonResponse({ ok: true }),
        ]);
        const options = { authToken: "token", apiUrl: "https://api.test.com" };
        if (lazy) {
          const sandbox = Sandbox.createLazy(options);
          await sandbox.ensure();
          await sandbox.close();
          assertEquals(sandbox.id, "lifetime-policy");
        } else {
          const sandbox = await Sandbox.create(options);
          await sandbox.close();
        }
        assertEquals(fetchCalls.some((call) => call.init?.method === "DELETE"), false);
      });
    }
  }

  for (const lazy of [false, true]) {
    it(`keeps the command deadline active while its JSON body stalls, lazy=${lazy}`, async () => {
      using time = new FakeTime();
      let reportRead!: () => void;
      const reading = new Promise<void>((resolve) => reportRead = resolve);
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      let bodySettled = false;
      let signal: AbortSignal | null | undefined;
      const body = new ReadableStream<Uint8Array>({
        start(value) {
          controller = value;
        },
        pull() {
          reportRead();
        },
      }, { highWaterMark: 0 });
      mockFetch([
        ...(lazy ? [jsonResponse({ ok: true })] : []),
        (_input, init) => {
          signal = init?.signal;
          signal?.addEventListener("abort", () => {
            bodySettled = true;
            controller.error(new DOMException("aborted", "AbortError"));
          }, { once: true });
          return new Response(body, { headers: { "Content-Type": "application/json" } });
        },
      ]);
      const options = { authToken: "token", apiUrl: "https://api.test.com" };
      const sandbox = lazy
        ? Sandbox.createLazy({
          ...options,
          sandboxId: "body-stall",
          sandboxEndpoint: "https://sb.test",
          heartbeatIntervalMs: 120_000,
        })
        : Sandbox.attach({ ...options, id: "body-stall", endpoint: "https://sb.test" });
      const execution = sandbox.runCommand("echo bounded");
      try {
        await reading;
        assertEquals(signal instanceof AbortSignal, true);
        time.tick(61_000);
        assertEquals(signal?.aborted, true);
        await assertRejects(() => execution, Error);
      } finally {
        if (!bodySettled) {
          controller.enqueue(
            new TextEncoder().encode(JSON.stringify({ stdout: "ok", stderr: "", exit_code: 0 })),
          );
          controller.close();
        }
        await execution.catch(() => {});
        await sandbox.close();
      }
    });
  }

  for (const lazy of [false, true]) {
    for (
      const policy of [
        { workspace_storage: "ephemeral", ttl_mode: "always_on" },
        { workspace_storage: "persistent", ttl_mode: "default" },
        { workspace_storage: "ephemeral" },
        { workspace_storage: "ephemeral", ttl_mode: "default" },
      ]
    ) {
      it(`rechecks external policy before automatic cleanup: lazy=${lazy}, ${JSON.stringify(policy)}`, async () => {
        const calls: FetchCall[] = [];
        const initial = {
          id: "external-policy",
          endpoint: "https://sb.test",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
          access_scope: "private",
          short_id: "external",
          created_at: "2026-10-10T00:00:00Z",
        };
        let current: Record<string, unknown> = initial;
        installHostMockFetch(
          (async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            calls.push({ url, init });
            if (init?.method === "POST" && url.endsWith("/sandboxes")) return jsonResponse(initial);
            if (init?.method === "PATCH") {
              current = { ...initial, ...policy };
              return jsonResponse(current);
            }
            if (url.endsWith("/heartbeat")) return jsonResponse({ ok: true });
            if (init?.method === "DELETE") return jsonResponse({ ok: true });
            return jsonResponse({
              id: current.id,
              endpoint: current.endpoint,
              status: current.status,
              ...policy,
            });
          }) as typeof fetch,
        );
        const options = { authToken: "token", apiUrl: "https://api.test.com" };
        const sandbox = lazy ? Sandbox.createLazy(options) : await Sandbox.create(options);
        if (sandbox instanceof LazySandbox) await sandbox.ensure();
        if (policy.ttl_mode === "always_on") {
          const second = await Sandbox.get("external-policy", options);
          await second.updateLifetime({ ttlMode: "always_on" });
        }
        await sandbox.close();
        assertEquals(
          calls.filter((c) => c.init?.method === "DELETE").length,
          policy.ttl_mode === "default" && policy.workspace_storage === "ephemeral" ? 1 : 0,
        );
      });
    }
  }

  for (const lazy of [false, true]) {
    for (const status of [403, 503, 404]) {
      it(`fails closed on cleanup policy lookup: lazy=${lazy}, status=${status}`, async () => {
        const calls: FetchCall[] = [];
        const session = {
          id: "cleanup-denial",
          endpoint: "https://sb.test",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        };
        let denied = true;
        installHostMockFetch(
          (async (input: string | URL | Request, init?: RequestInit) => {
            calls.push({ url: String(input), init });
            if (init?.method === "GET") {
              return denied ? textResponse("denied", status) : jsonResponse(session);
            }
            return jsonResponse(session);
          }) as typeof fetch,
        );
        const options = { authToken: "token", apiUrl: "https://api.test.com" };
        const sandbox = lazy ? Sandbox.createLazy(options) : await Sandbox.create(options);
        if (sandbox instanceof LazySandbox) await sandbox.ensure();
        if (status === 404) await sandbox.close();
        else {
          await assertRejects(
            () => sandbox.close(),
            Error,
            `Sandbox cleanup policy failed: ${status}`,
          );
          assertEquals(sandbox.id, session.id);
        }
        assertEquals(calls.some((call) => call.init?.method === "DELETE"), false);
        if (status !== 404) {
          denied = false;
          await sandbox.close();
          assertEquals(calls.filter((call) => call.init?.method === "DELETE").length, 1);
        }
      });
    }
  }

  it("honors an explicit lazy deletion override despite external always-on policy", async () => {
    const calls: FetchCall[] = [];
    installHostMockFetch(
      (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), init });
        return jsonResponse({
          id: "explicit-cleanup",
          endpoint: "https://sb.test",
          status: "running",
          workspace_storage: "persistent",
          ttl_mode: "always_on",
        });
      }) as typeof fetch,
    );
    const sandbox = Sandbox.createLazy({
      authToken: "token",
      apiUrl: "https://api.test.com",
      deleteOnClose: true,
    });
    await sandbox.ensure();
    await sandbox.close();
    assertEquals(calls.filter((call) => call.init?.method === "DELETE").length, 1);
    assertEquals(calls.some((call) => call.init?.method === "GET"), false);
  });

  for (const internal of [false, true]) {
    for (const operation of ["write", "read", "output", "write-error"] as const) {
      it(`bounds lazy control response bodies: internal=${internal}, operation=${operation}`, async () => {
        using time = new FakeTime();
        if (internal) setEnv("KUBERNETES_SERVICE_HOST", "kubernetes.default.svc");
        let reportRead!: () => void;
        const reading = new Promise<void>((resolve) => reportRead = resolve);
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        let bodySettled = false;
        let signal: AbortSignal | null | undefined;
        const body = new ReadableStream<Uint8Array>({
          start(value) {
            controller = value;
          },
          pull() {
            reportRead();
          },
        }, { highWaterMark: 0 });
        mockFetch([
          ...(internal ? [jsonResponse({ ok: true })] : []),
          jsonResponse({ ok: true }),
          (_input, init) => {
            signal = init?.signal;
            signal?.addEventListener("abort", () => {
              bodySettled = true;
              controller.error(new DOMException("aborted", "AbortError"));
            }, { once: true });
            return new Response(body, {
              status: operation === "write-error" ? 503 : 200,
              headers: { "Content-Type": "application/json" },
            });
          },
        ]);
        const sandbox = Sandbox.createLazy({
          sandboxId: "deadline",
          sandboxEndpoint: "https://deadline.sandbox.veryfront.org",
          authToken: "token",
          apiUrl: "https://api.test.com",
          controlRequestTimeoutMs: 50,
          ...(internal ? { resolveRuntimeEndpoint: resolveDefaultSandboxRuntimeEndpoint } : {}),
        });
        await sandbox.ensure();
        const pending = operation.startsWith("write")
          ? sandbox.writeFiles([{ path: "/workspace/a.txt", content: "hello" }])
          : operation === "read"
          ? sandbox.readFile("/workspace/a.txt")
          : sandbox.getBackgroundCommandOutput("command-1");
        try {
          await reading;
          time.tick(51);
          assertEquals(signal?.aborted, true);
          await assertRejects(() => pending, Error);
        } finally {
          if (!bodySettled) {
            controller.enqueue(
              new TextEncoder().encode(
                JSON.stringify({
                  results: [{ path: "/workspace/a.txt", written: true }],
                  content: "hello",
                }),
              ),
            );
            controller.close();
          }
          await pending.catch(() => {});
          await sandbox.close();
        }
      });
    }
  }

  for (const lostResponse of [false, true]) {
    it(`eager automatic cleanup accepts an unavailable temporary workspace, lostResponse=${lostResponse}`, async () => {
      mockFetch([
        jsonResponse({
          id: "missing-owned",
          endpoint: "https://sb.test",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        ...(lostResponse
          ? [() => {
            throw new TypeError("delete response lost");
          }]
          : []),
        textResponse("Sandbox not found", 404),
      ]);
      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      try {
        if (lostResponse) await assertRejects(() => sandbox.close(), Error);
        await sandbox.close();
        await sandbox.close();
        assertEquals(
          fetchCalls.filter((call) => call.init?.method === "DELETE").length,
          lostResponse ? 2 : 1,
        );
      } finally {
        mockFetch([jsonResponse({ ok: true })]);
        await sandbox.close();
      }
    });
  }

  it("preserves explicit delete not-found errors", async () => {
    mockFetch([textResponse("Sandbox not found", 404)]);
    const sandbox = Sandbox.attach({
      id: "explicit-missing",
      endpoint: "https://sb.test",
      authToken: "token",
      apiUrl: "https://api.test.com",
    });
    await assertRejects(() => sandbox.delete(), Error, "Delete sandbox failed: 404");
  });

  for (const lazy of [false, true]) {
    for (
      const change of [
        {
          name: "always-on",
          initial: { workspace_storage: "ephemeral", ttl_mode: "default" },
          ready: { workspace_storage: "ephemeral", ttl_mode: "always_on" },
          cleanup: false,
        },
        {
          name: "persistent",
          initial: { workspace_storage: "ephemeral", ttl_mode: "default" },
          ready: { workspace_storage: "persistent", ttl_mode: "default" },
          cleanup: false,
        },
        {
          name: "unknown-lifetime",
          initial: { workspace_storage: "ephemeral", ttl_mode: "default" },
          ready: { workspace_storage: "ephemeral" },
          cleanup: false,
        },
        {
          name: "temporary",
          initial: { workspace_storage: "ephemeral", ttl_mode: "default" },
          ready: { workspace_storage: "ephemeral", ttl_mode: "default" },
          cleanup: true,
        },
        {
          name: "confirmed-temporary",
          initial: {},
          ready: { workspace_storage: "ephemeral", ttl_mode: "default" },
          cleanup: true,
        },
      ]
    ) {
      it(`uses final readiness policy for cleanup: lazy=${lazy}, ${change.name}`, async () => {
        mockTimers();
        mockFetch([
          jsonResponse({
            id: "policy-race",
            endpoint: "https://pending.test",
            status: "pending",
            ...change.initial,
          }),
          jsonResponse({
            id: "policy-race",
            endpoint: "https://ready.test",
            status: "running",
            ...change.ready,
          }),
          ...(lazy ? [jsonResponse({ ok: true })] : []),
          jsonResponse({ ok: true }),
        ]);
        const options = { authToken: "token", apiUrl: "https://api.test.com" };
        if (lazy) {
          const sandbox = Sandbox.createLazy(options);
          await sandbox.ensure();
          await sandbox.close();
        } else {
          const sandbox = await Sandbox.create(options);
          await sandbox.close();
          assertEquals(sandbox.url, "https://ready.test");
        }
        assertEquals(fetchCalls.some((call) => call.init?.method === "DELETE"), change.cleanup);
      });
    }
  }

  it("retains a newly always-on lazy workspace when readiness subsequently fails", async () => {
    mockTimers();
    mockFetch([
      jsonResponse({
        id: "protected-startup",
        endpoint: "https://pending.test",
        status: "pending",
        workspace_storage: "ephemeral",
        ttl_mode: "default",
      }),
      jsonResponse({
        id: "protected-startup",
        endpoint: "https://pending.test",
        status: "error",
        workspace_storage: "ephemeral",
        ttl_mode: "always_on",
      }),
      jsonResponse({ ok: true }),
    ]);
    const sandbox = Sandbox.createLazy({ authToken: "token", apiUrl: "https://api.test.com" });
    await assertRejects(() => sandbox.ensure(), Error);
    await sandbox.close();
    assertEquals(sandbox.id, "protected-startup");
    assertEquals(fetchCalls.some((call) => call.init?.method === "DELETE"), false);
  });

  for (const storage of [undefined, "persistant", "persistent", "ephemeral"]) {
    for (const lazy of [false, true]) {
      for (const policy of [{ ttl_mode: "default" }, { ttl_mode: "duration", ttl_hours: 4 }]) {
        it(`enables close deletion only for explicit ephemeral creation storage: ${storage}, lazy=${lazy}, lifetime=${policy.ttl_mode}`, async () => {
          mockFetch([
            jsonResponse({
              id: "policy-check",
              endpoint: "https://sb.test",
              status: "running",
              ...policy,
              ...(storage === undefined ? {} : { workspace_storage: storage }),
            }),
            ...(lazy ? [jsonResponse({ ok: true })] : []),
            jsonResponse({ ok: true }),
          ]);
          const options = { authToken: "token", apiUrl: "https://api.test.com" };
          if (lazy) {
            const sandbox = Sandbox.createLazy(options);
            await sandbox.ensure();
            await sandbox.close();
          } else {
            const sandbox = await Sandbox.create(options);
            await sandbox.close();
          }
          assertEquals(
            fetchCalls.some((call) => call.init?.method === "DELETE"),
            storage === "ephemeral",
          );
        });
      }
    }
  }

  for (const storage of [undefined, "persistant"]) {
    it(`retains unknown created storage through bootstrap failure and reconnect: ${storage}`, async () => {
      const session = {
        id: "unknown-policy",
        endpoint: "https://sb.test",
        status: "running",
        ...(storage === undefined ? {} : { workspace_storage: storage }),
      };
      mockFetch([
        jsonResponse(session),
        textResponse("heartbeat failed", 503),
        jsonResponse(session),
        jsonResponse({ ok: true }),
      ]);
      const sandbox = Sandbox.createLazy({
        authToken: "token",
        apiUrl: "https://api.test.com",
      });
      await assertRejects(() => sandbox.ensure(), Error);
      await sandbox.close();
      assertEquals(sandbox.id, session.id);
      await sandbox.ensure();
      await sandbox.close();
      assertEquals(fetchCalls.some((call) => call.init?.method === "DELETE"), false);
      assertEquals(
        fetchCalls.filter((call) => call.init?.method === "POST" && call.url.endsWith("/sandboxes"))
          .length,
        1,
      );
      assertEquals(
        fetchCalls.some((call) =>
          call.init?.method === "GET" && call.url.endsWith(`/sandboxes/${session.id}`)
        ),
        true,
      );
    });
  }

  for (const lazy of [false, true]) {
    it(`retains unknown creation storage while readiness polling completes: lazy=${lazy}`, async () => {
      const session = { id: "pending-unknown", endpoint: "https://sb.test", status: "pending" };
      mockFetch([
        jsonResponse(session),
        jsonResponse({ ...session, status: "running", workspace_storage: "persistent" }),
        ...(lazy ? [jsonResponse({ ok: true })] : []),
        jsonResponse({ ok: true }),
      ]);
      const options = { authToken: "token", apiUrl: "https://api.test.com" };
      if (lazy) {
        const sandbox = Sandbox.createLazy(options);
        await sandbox.ensure();
        await sandbox.close();
      } else {
        const sandbox = await Sandbox.create(options);
        await sandbox.close();
      }
      assertEquals(fetchCalls.some((call) => call.init?.method === "DELETE"), false);
    });
  }

  it("does not enable creation cleanup from inherited or accessor storage policy", () => {
    assertEquals(
      hasTemporarySandboxPolicy(Object.create({ workspace_storage: "ephemeral" })),
      false,
    );
    let getterCalls = 0;
    const session = Object.defineProperty({}, "workspace_storage", {
      get() {
        getterCalls++;
        return "ephemeral";
      },
    });
    assertEquals(hasTemporarySandboxPolicy(session), false);
    assertEquals(getterCalls, 0);
  });

  it("does not expose ambient authentication through a static class method", () => {
    setEnv("VERYFRONT_API_URL", "https://api.test.com");
    setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");

    assertEquals(
      (Sandbox as unknown as Record<string, unknown>).resolveAuthToken,
      undefined,
    );
    assertEquals((Sandbox as unknown as Record<string, unknown>).waitForReady, undefined);
  });

  it("does not expose lazy credential-bearing dispatch", () => {
    const sandbox = Sandbox.createLazy({
      authToken: "explicit-token",
      apiUrl: "https://api.test.com",
    });
    assertEquals((sandbox as unknown as Record<string, unknown>).fetchControl, undefined);
    assertEquals((sandbox as unknown as Record<string, unknown>).fetchExecStart, undefined);
    assertEquals((sandbox as unknown as Record<string, unknown>).resolveDataPlaneRoute, undefined);
    assertEquals(
      (sandbox as unknown as Record<string, unknown>).resolveRuntimeEndpointFor,
      undefined,
    );
  });

  it("keeps the validated API origin in private instance state", async () => {
    setEnv("VERYFRONT_API_URL", "https://api.test.com");
    setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");
    mockFetch([
      jsonResponse({
        id: "session-1",
        endpoint: "https://sandbox.example.com",
        status: "running",
      }),
      jsonResponse({ ok: true }),
    ]);
    const sandbox = await Sandbox.create();

    (sandbox as unknown as { apiUrl: string }).apiUrl = "https://attacker.example";
    await sandbox.heartbeat();

    assertEquals(fetchCalls[1]?.url, "https://api.test.com/sandboxes/session-1/heartbeat");
    assertEquals(headerValue(fetchCalls, 1, "Authorization"), "Bearer stored-login-token");
  });

  for (
    const outcome of [
      "lost response",
      "malformed response",
      "missing policy",
      "null policy",
    ] as const
  ) {
    it(`preserves the workspace when an always-on update has a ${outcome}`, async () => {
      mockFetch([
        jsonResponse({ id: "ambiguous-update", endpoint: "https://sb.test", status: "running" }),
        outcome === "lost response"
          ? () => {
            throw new Error("Connection lost after update");
          }
          : outcome === "malformed response"
          ? jsonResponse({ malformed: true })
          : jsonResponse({
            id: "ambiguous-update",
            short_id: "ambiguous",
            endpoint: "https://sb.test",
            status: "running",
            access_scope: "project",
            created_at: "2026-10-08T00:00:00Z",
            project_id: null,
            ...(outcome === "null policy" ? { ttl_mode: null, workspace_storage: null } : {}),
          }),
        jsonResponse({ ok: true }),
      ]);
      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      await assertRejects(() => sandbox.updateLifetime({ ttlMode: "always_on" }), Error);
      await sandbox.close();
      assertEquals(fetchCalls.filter((call) => call.init?.method === "DELETE").length, 0);
    });
  }

  for (const ttlHours of [undefined, null]) {
    it(`preserves cleanup protection when duration metadata has ttl_hours=${ttlHours}`, async () => {
      const details = {
        id: "missing-duration",
        short_id: "duration",
        endpoint: "https://sb.test",
        status: "running",
        created_at: "2026-10-08T00:00:00Z",
        project_id: null,
        access_scope: "project",
        workspace_storage: "ephemeral",
        ttl_mode: "default",
      };
      mockFetch([
        jsonResponse({ id: details.id, endpoint: details.endpoint, status: details.status }),
        jsonResponse({ ...details, ttl_mode: "always_on", ttl_hours: null }),
        jsonResponse({ ...details, ttl_mode: "duration", ttl_hours: ttlHours }),
        jsonResponse({ ok: true }),
      ]);
      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      await sandbox.updateLifetime({ ttlMode: "always_on" });
      await assertRejects(
        () => sandbox.updateLifetime({ ttlMode: "duration", ttlHours: 4 }),
        Error,
      );
      await sandbox.close();
      assertEquals(fetchCalls.filter((call) => call.init?.method === "DELETE").length, 0);
    });
  }

  for (const closeBeforeAlwaysOn of [false, true]) {
    it(`serializes lifetime updates and protects cleanup when close starts first=${closeBeforeAlwaysOn}`, async () => {
      const details = {
        id: "ordered-lifetime",
        short_id: "ordered",
        endpoint: "https://sb.test",
        status: "running",
        workspace_storage: "ephemeral",
        access_scope: "project",
        project_id: null,
        created_at: "2026-10-08T00:00:00Z",
        ttl_mode: "default",
        ttl_hours: null,
        expires_at: null,
        last_activity_at: null,
      };
      let releaseDefault!: (response: Response) => void;
      const delayedDefault = new Promise<Response>((resolve) => releaseDefault = resolve);
      let notifyDefault!: () => void;
      const defaultStarted = new Promise<void>((resolve) => notifyDefault = resolve);
      mockFetch([
        jsonResponse(details),
        () => {
          notifyDefault();
          return delayedDefault;
        },
        jsonResponse({ ...details, ttl_mode: "always_on" }),
        jsonResponse({ ok: true }),
      ]);
      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      const temporary = sandbox.updateLifetime({ ttlMode: "default" });
      await defaultStarted;
      let closeSettled = false;
      const close = () =>
        sandbox.close().then(() => {
          closeSettled = true;
        });
      const closingEarly = closeBeforeAlwaysOn ? close() : undefined;
      const retained = sandbox.updateLifetime({ ttlMode: "always_on" });
      const closing = closingEarly ?? close();
      const outcomes = Promise.allSettled([temporary, retained, closing]);
      // Yield one event-loop turn so all mocked request microtasks can settle.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const issuedBeforeFirstResponse = fetchCalls.filter((call) =>
        call.init?.method === "PATCH"
      ).length;
      const closedBeforeFirstResponse = closeSettled;
      releaseDefault(jsonResponse(details));
      const results = await outcomes;
      await sandbox.close();
      assertEquals(issuedBeforeFirstResponse, 1);
      assertEquals(closedBeforeFirstResponse, false);
      for (const result of results) assertEquals(result.status, "fulfilled");
      assertEquals(fetchCalls.filter((call) => call.init?.method === "DELETE").length, 0);
    });
  }

  it("keeps lifetime updates usable after a rejected request", async () => {
    const details = {
      id: "retry-lifetime",
      short_id: "retry",
      endpoint: "https://sb.test",
      status: "running",
      workspace_storage: "ephemeral",
      access_scope: "project",
      project_id: null,
      created_at: "2026-10-08T00:00:00Z",
      ttl_mode: "always_on",
      ttl_hours: null,
      expires_at: null,
      last_activity_at: null,
    };
    mockFetch([jsonResponse({ ...details, ttl_mode: "default" }), () => {
      throw new Error("Network unavailable");
    }, jsonResponse(details)]);
    const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
    const failed = sandbox.updateLifetime({ ttlMode: "default" });
    const retained = sandbox.updateLifetime({ ttlMode: "always_on" });
    await assertRejects(() => failed, Error, "Network unavailable");
    assertEquals((await retained).ttlMode, "always_on");
    await sandbox.close();
    assertEquals(fetchCalls.filter((call) => call.init?.method === "DELETE").length, 0);
  });

  for (const ttlMode of ["default", "duration"] as const) {
    for (
      const [owned, storage] of [[true, "ephemeral"], [true, "persistent"], [
        false,
        "ephemeral",
      ]] as const
    ) {
      it(`restores ${ttlMode} cleanup only for owned ephemeral storage: owned=${owned}, storage=${storage}`, async () => {
        const details = {
          id: "lifetime-roundtrip",
          short_id: "roundtrip",
          endpoint: "https://sb.test",
          status: "running",
          workspace_storage: storage,
          access_scope: "project",
          project_id: null,
          created_at: "2026-10-08T00:00:00Z",
          ttl_mode: ttlMode,
          ttl_hours: ttlMode === "duration" ? 4 : null,
          expires_at: null,
          last_activity_at: null,
        };
        mockFetch([
          ...(owned ? [jsonResponse(details)] : []),
          jsonResponse({ ...details, ttl_mode: "always_on", ttl_hours: null }),
          jsonResponse(details),
          jsonResponse({ ok: true }),
        ]);
        const options = { authToken: "token", apiUrl: "https://api.test.com" };
        const sandbox = owned
          ? await Sandbox.create(options)
          : Sandbox.attach({ ...options, id: details.id, endpoint: details.endpoint });
        await sandbox.updateLifetime({ ttlMode: "always_on" });
        await sandbox.updateLifetime(
          ttlMode === "duration" ? { ttlMode: "duration", ttlHours: 4 } : { ttlMode: "default" },
        );
        await sandbox.close();
        assertEquals(
          fetchCalls.some((call) => call.init?.method === "DELETE"),
          owned && storage === "ephemeral",
        );
      });
    }
  }

  for (const ttlMode of ["default", "duration"] as const) {
    it(`preserves created persistent storage with ${ttlMode} cleanup`, async () => {
      mockFetch([
        jsonResponse({
          id: "persistent",
          endpoint: "https://sb.test",
          status: "running",
          workspace_storage: "persistent",
        }),
      ]);
      const sandbox = await Sandbox.create({
        authToken: "token",
        apiUrl: "https://api.test.com",
        ttlMode,
        ...(ttlMode === "duration" ? { ttlHours: 4 } : {}),
      });
      await sandbox.close();
      assertEquals(fetchCalls.some((call) => call.init?.method === "DELETE"), false);
    });
    it(`detaches and reconnects lazy persistent storage with ${ttlMode} cleanup`, async () => {
      const session = {
        id: "persistent",
        endpoint: "https://sb.test",
        status: "running",
        workspace_storage: "persistent",
      };
      mockFetch([
        jsonResponse(session),
        jsonResponse({ ok: true }),
        jsonResponse(session),
        jsonResponse({ ok: true }),
      ]);
      const sandbox = Sandbox.createLazy({
        authToken: "token",
        apiUrl: "https://api.test.com",
        ttlMode,
        ...(ttlMode === "duration" ? { ttlHours: 4 } : {}),
      });
      await sandbox.ensure();
      await sandbox.close();
      assertEquals(sandbox.id, "persistent");
      await sandbox.ensure();
      await sandbox.close();
      assertEquals(fetchCalls.some((call) => call.init?.method === "DELETE"), false);
      assertEquals(
        fetchCalls.filter((call) => call.init?.method === "POST" && call.url.endsWith("/sandboxes"))
          .length,
        1,
      );
    });
  }
  for (const storage of ["ephemeral", "persistent", undefined, "future"] as const) {
    for (const ttlMode of ["default", "always_on"] as const) {
      for (const deleteOnClose of [undefined, true, false]) {
        it(`honors lazy cleanup override ${deleteOnClose} for ${storage} storage and ${ttlMode} lifetime`, async () => {
          mockFetch([
            jsonResponse({
              id: "cleanup-policy",
              endpoint: "https://sb.test",
              status: "running",
              ttl_mode: ttlMode,
              ...(storage === undefined ? {} : { workspace_storage: storage }),
            }),
            jsonResponse({ ok: true }),
            jsonResponse({ ok: true }),
          ]);
          const sandbox = Sandbox.createLazy({
            authToken: "token",
            apiUrl: "https://api.test.com",
            ttlMode,
            ...(deleteOnClose === undefined ? {} : { deleteOnClose }),
          });
          await sandbox.ensure();
          await sandbox.close();
          assertEquals(
            fetchCalls.some((call) => call.init?.method === "DELETE"),
            deleteOnClose ?? (storage === "ephemeral" && ttlMode !== "always_on"),
          );
        });
      }
    }
  }

  for (const storage of ["persistent", "ephemeral"] as const) {
    for (const status of [403, 503]) {
      it(`retains the lazy workspace for retry after ${storage} cleanup returns ${status}`, async () => {
        mockFetch([
          jsonResponse({
            id: "retry-cleanup",
            endpoint: "https://sb.test",
            status: "running",
            workspace_storage: storage,
          }),
          jsonResponse({ ok: true }),
          textResponse("delete failed", status),
          jsonResponse({ ok: true }),
        ]);
        const sandbox = Sandbox.createLazy({
          authToken: "token",
          apiUrl: "https://api.test.com",
          deleteOnClose: true,
          ...(storage === "ephemeral" ? { ttlMode: "always_on" as const } : {}),
        });
        await sandbox.ensure();
        const attempts = await Promise.allSettled([sandbox.close(), sandbox.close()]);
        assertEquals(attempts.map((result) => result.status), ["rejected", "rejected"]);
        assertEquals(sandbox.id, "retry-cleanup");
        assertEquals(fetchCalls.filter((call) => call.init?.method === "DELETE").length, 1);
        await sandbox.close();
        assertEquals(sandbox.id, null);
        assertEquals(
          fetchCalls.filter((call) => call.init?.method === "DELETE").map((call) =>
            new URL(call.url).pathname
          ),
          [
            "/sandboxes/retry-cleanup",
            "/sandboxes/retry-cleanup",
          ],
        );
      });
    }
  }

  it("retains returned persistent storage after a bootstrap failure", async () => {
    const session = {
      id: "persistent",
      endpoint: "https://sb.test",
      status: "running",
      workspace_storage: "persistent",
    };
    mockFetch([
      jsonResponse(session),
      textResponse("unavailable", 503),
      jsonResponse(session),
      jsonResponse({ ok: true }),
    ]);
    const sandbox = Sandbox.createLazy({ authToken: "token", apiUrl: "https://api.test.com" });
    await assertRejects(() => sandbox.ensure(), Error, "Sandbox heartbeat failed");
    assertEquals(sandbox.id, "persistent");
    await sandbox.ensure();
    await sandbox.close();
    assertEquals(fetchCalls.some((call) => call.init?.method === "DELETE"), false);
    assertEquals(
      fetchCalls.filter((call) => call.init?.method === "POST" && call.url.endsWith("/sandboxes"))
        .length,
      1,
    );
  });
  it("joins control-plane paths to a normalized API URL", async () => {
    mockFetch([jsonResponse({
      private_creation: true,
      private_always_on: true,
      coding_agent_terminal: true,
      limits: {
        max_ttl_hours: 24,
        max_command_timeout_seconds: 55,
        max_background_timeout_seconds: 600,
        max_command_output_bytes: 1048576,
        max_page_size: 100,
        max_file_bytes: 1048576,
        max_write_files: 100,
      },
      defaults: { command_timeout_seconds: 30, background_timeout_seconds: 600, page_size: 20 },
    })]);
    await Sandbox.capabilities({ authToken: "token", apiUrl: "https://api.test.com/api///" });
    assertEquals(fetchCalls[0]!.url, "https://api.test.com/api/sandboxes/capabilities");
  });

  describe("create()", () => {
    it("should create a sandbox and return instance", async () => {
      mockFetch([
        jsonResponse({
          id: "session-1",
          endpoint: "https://sandbox.example.com",
          status: "running",
        }),
      ]);

      const sandbox = await Sandbox.create({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
      });
      assertEquals(sandbox.id, "session-1");
      assertEquals(sandbox.url, "https://sandbox.example.com");

      assertStringIncludes(fetchCalls[0]!.url, "/sandboxes");
      assertEquals(fetchCalls[0]!.init?.method, "POST");
      assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer test-token");
      assertEquals(headerValue(fetchCalls, 0, "Content-Type"), "application/json");
      assertEquals(jsonBody(fetchCalls, 0), { access_scope: "project", ttl_mode: "default" });
    });

    it("cancels readiness and deletes a partially provisioned sandbox", async () => {
      const controller = new AbortController();
      const canceled = new Error("setup deadline reached");
      mockFetch([
        jsonResponse({
          id: "session-canceled-setup",
          endpoint: "https://sandbox.example.com",
          status: "creating",
        }),
        textResponse(""),
      ]);

      const creation = Sandbox.create({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        signal: controller.signal,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      controller.abort(canceled);
      let rejection: unknown;
      try {
        await creation;
      } catch (error) {
        rejection = error;
      }

      assertEquals(rejection, canceled);
      assertEquals(fetchCalls[1]!.init?.method, "DELETE");
      assertStringIncludes(fetchCalls[1]!.url, "/sandboxes/session-canceled-setup");
    });

    it("should pass project_reference when creating a project-scoped sandbox", async () => {
      mockFetch([
        jsonResponse({
          id: "session-project",
          endpoint: "https://sandbox.example.com",
          status: "running",
        }),
      ]);

      await Sandbox.create({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        projectReference: "project-123",
      });

      assertEquals(
        fetchCalls[0]!.init?.body,
        JSON.stringify({
          access_scope: "project",
          ttl_mode: "default",
          project_reference: "project-123",
        }),
      );
    });

    describe("when the API requires a project", () => {
      const missingProjectProblem = (detail = MISSING_PROJECT_DETAIL) => ({
        status: 400,
        type: "https://api.veryfront.com/errors/validation-failed",
        title: "Validation failed",
        slug: "validation-failed",
        category: "VALIDATION",
        detail,
        instance: "/sandboxes",
      });

      it("names projectReference when the create call selects no project", async () => {
        mockFetch([jsonResponse(missingProjectProblem(), 400)]);

        const error = (await assertRejects(
          () => Sandbox.create({ authToken: "<TOKEN>", apiUrl: "https://api.test.com" }),
          VeryfrontError,
          MISSING_PROJECT_HINT,
        )) as VeryfrontError;

        assertEquals(error.slug, "request-error", "keeps the request error contract");
        assertEquals(error.status, 400, "keeps the HTTP status");
        assertStringIncludes(error.message, MISSING_PROJECT_DETAIL, "keeps the API detail");
        assertEquals(
          (error.context as { responseProblem?: { slug?: string } }).responseProblem?.slug,
          "validation-failed",
          "keeps the API problem in the error context",
        );
        assertEquals(fetchCalls.length, 1, "sends exactly one create request");
      });

      it("leaves the error unchanged when the call selected a project or an environment", async () => {
        for (
          const selection of [
            { projectReference: "<PROJECT_SLUG>" },
            { environmentId: "<ENVIRONMENT_ID>" },
          ]
        ) {
          mockFetch([jsonResponse(missingProjectProblem(), 400)]);

          const error = (await assertRejects(
            () =>
              Sandbox.create({
                authToken: "<TOKEN>",
                apiUrl: "https://api.test.com",
                ...selection,
              }),
            VeryfrontError,
          )) as VeryfrontError;

          assertEquals(
            error.message.includes("projectReference"),
            false,
            `no hint for ${Object.keys(selection)[0]}`,
          );
        }
      });

      it("leaves other validation failures unchanged", async () => {
        mockFetch([jsonResponse(missingProjectProblem("ttl_hours must be positive"), 400)]);

        const error = (await assertRejects(
          () => Sandbox.create({ authToken: "<TOKEN>", apiUrl: "https://api.test.com" }),
          VeryfrontError,
        )) as VeryfrontError;

        assertEquals(error.message.includes("projectReference"), false, "no hint");
        assertStringIncludes(error.message, "ttl_hours must be positive");
      });

      it("leaves another validation failure that mentions project_id unchanged", async () => {
        mockFetch([jsonResponse(missingProjectProblem("project_id must be a UUID"), 400)]);

        const error = (await assertRejects(
          () => Sandbox.create({ authToken: "<TOKEN>", apiUrl: "https://api.test.com" }),
          VeryfrontError,
        )) as VeryfrontError;

        assertEquals(error.message.includes("projectReference"), false, "no hint");
        assertStringIncludes(error.message, "project_id must be a UUID");
      });

      it("leaves a different status with the same wording unchanged", async () => {
        mockFetch([jsonResponse({ ...missingProjectProblem(), status: 422 }, 422)]);

        const error = (await assertRejects(
          () => Sandbox.create({ authToken: "<TOKEN>", apiUrl: "https://api.test.com" }),
          VeryfrontError,
        )) as VeryfrontError;

        assertEquals(error.message.includes("projectReference"), false, "no hint for 422");
      });
    });

    it("should use VERYFRONT_API_TOKEN when authToken is omitted", async () => {
      setEnv("VERYFRONT_API_TOKEN", "vf_env_token");
      setEnv("VERYFRONT_API_URL", "https://api.test.com");

      mockFetch([
        jsonResponse({
          id: "session-env-token",
          endpoint: "https://sandbox.example.com",
          status: "running",
        }),
      ]);

      const sandbox = await Sandbox.create();
      assertEquals(sandbox.id, "session-env-token");

      assertStringIncludes(fetchCalls[0]!.url, "https://api.test.com/sandboxes");
      assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer vf_env_token");
    });

    it("uses VERYFRONT_API_KEY when no token or authToken is set", async () => {
      setEnv("VERYFRONT_API_KEY", "<API_KEY>");
      setEnv("VERYFRONT_API_URL", "https://api.test.com");
      mockFetch([
        jsonResponse({
          id: "session-env-key",
          endpoint: "https://sandbox.example.com",
          status: "running",
        }),
      ]);

      const sandbox = await Sandbox.create();

      assertEquals(sandbox.id, "session-env-key");
      assertEquals(
        headerValue(fetchCalls, 0, "Authorization"),
        "Bearer <API_KEY>",
        "the name Studio prints is enough for the SDK",
      );
    });

    it("prefers VERYFRONT_API_TOKEN over VERYFRONT_API_KEY", async () => {
      setEnv("VERYFRONT_API_TOKEN", "<API_TOKEN>");
      setEnv("VERYFRONT_API_KEY", "<API_KEY>");
      setEnv("VERYFRONT_API_URL", "https://api.test.com");
      mockFetch([
        jsonResponse({
          id: "session-env-both",
          endpoint: "https://sandbox.example.com",
          status: "running",
        }),
      ]);

      await Sandbox.create();

      assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer <API_TOKEN>");
    });

    it("prefers a scoped cloud credential over ambient host auth", async () => {
      setEnv("VERYFRONT_API_TOKEN", "ambient-host-token");
      setEnv("VERYFRONT_API_URL", "https://api.test.com");
      mockFetch([
        jsonResponse({
          id: "session-scoped-token",
          endpoint: "https://sandbox.example.com",
          status: "running",
        }),
      ]);

      const sandbox = await runWithVeryfrontCloudContext(
        {
          apiBaseUrl: "https://api.test.com",
          apiToken: "scoped-cloud-token",
        },
        () => Sandbox.create(),
      );

      assertEquals(sandbox.id, "session-scoped-token");
      assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer scoped-cloud-token");
    });

    it("rejects a scoped cloud credential on a different explicit origin", async () => {
      await assertRejects(
        () =>
          runWithVeryfrontCloudContext(
            {
              apiBaseUrl: "https://scoped-api.example",
              apiToken: "scoped-cloud-token",
            },
            () => Sandbox.create({ apiUrl: "https://other-api.example" }),
          ),
        Error,
        "Sandbox auth must match the scoped Veryfront API URL",
      );
    });

    it("rejects unrelated ambient credentials for a scoped API URL", async () => {
      setEnv("VERYFRONT_API_TOKEN", "ambient-host-token");
      setEnv("VERYFRONT_API_URL", "https://host-api.example");
      const createWithScopedUrl = () =>
        runWithVeryfrontCloudContext(
          { apiBaseUrl: "https://scoped-api.example" },
          () => Sandbox.create(),
        );

      await assertRejects(
        createWithScopedUrl,
        Error,
        "Sandbox auth must be supplied with the scoped Veryfront API URL",
      );
      await assertRejects(
        () =>
          runWithRequestContext(
            {
              projectSlug: "sandbox-test",
              token: "request-token",
            },
            createWithScopedUrl,
          ),
        Error,
        "Sandbox auth must be supplied with the scoped Veryfront API URL",
      );
    });

    it("pairs project env-file sandbox credentials with their API URL", async () => {
      setEnv("VERYFRONT_API_TOKEN", "vf_project_token");
      setEnv("VERYFRONT_API_URL", "https://project-api.example");
      markEnvFileValue("VERYFRONT_API_TOKEN");
      markEnvFileValue("VERYFRONT_API_URL");
      mockFetch([
        jsonResponse({
          id: "session-project-env",
          endpoint: "https://sandbox.example.com",
          status: "running",
        }),
      ]);

      const sandbox = await Sandbox.create();

      assertEquals(sandbox.id, "session-project-env");
      assertEquals(fetchCalls[0]?.url, "https://project-api.example/sandboxes");
      assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer vf_project_token");
    });

    it("rejects a stored login token paired with a project env-file sandbox URL", async () => {
      setEnv("VERYFRONT_API_URL", "https://project-api.example");
      markEnvFileValue("VERYFRONT_API_URL");
      setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");

      await assertRejects(
        () => Sandbox.create(),
        VeryfrontError,
        "Sandbox auth must be provided explicitly for a custom API URL",
      );
      assertEquals(fetchCalls, []);
    });

    it("rejects a stored login token when a blank env-file token marks the project URL", async () => {
      setEnv("VERYFRONT_API_TOKEN", "   ");
      setEnv("VERYFRONT_API_URL", "https://project-api.example");
      markEnvFileValue("VERYFRONT_API_TOKEN");
      markEnvFileValue("VERYFRONT_API_URL");
      setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");

      await assertRejects(
        () => Sandbox.create(),
        VeryfrontError,
        "Sandbox auth must be provided explicitly for a custom API URL",
      );
      assertEquals(fetchCalls, []);
    });

    it("rejects an exported token paired with an env-file API base URL", async () => {
      deleteEnv("VERYFRONT_API_URL");
      setEnv("VERYFRONT_API_BASE_URL", "https://project-api.example");
      markEnvFileValue("VERYFRONT_API_BASE_URL");
      setEnv("VERYFRONT_API_TOKEN", "exported-token");

      await assertRejects(
        () => Sandbox.create(),
        VeryfrontError,
        "Sandbox API URL and auth token must come from matching environment sources",
      );
      assertEquals(fetchCalls, []);
    });

    it("keeps an explicit environment API URL ahead of the API base URL", async () => {
      setEnv("VERYFRONT_API_URL", "https://api.test.com");
      setEnv("VERYFRONT_API_BASE_URL", "https://other-api.example");
      setEnv("VERYFRONT_API_TOKEN", "exported-token");
      mockFetch([jsonResponse({
        id: "session-url-precedence",
        endpoint: "https://sandbox.example.com",
        status: "running",
      })]);

      await Sandbox.create();

      assertEquals(fetchCalls[0]?.url, "https://api.test.com/sandboxes");
      assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer exported-token");
    });

    it("requires an API URL when neither environment URL is configured", async () => {
      deleteEnv("VERYFRONT_API_URL");
      deleteEnv("VERYFRONT_API_BASE_URL");
      setEnv("VERYFRONT_API_TOKEN", "exported-token");

      await assertRejects(() => Sandbox.create(), VeryfrontError, "Sandbox API URL not configured");
      assertEquals(fetchCalls, []);
    });

    it("uses the runtime API base URL with a stored login credential", async () => {
      deleteEnv("VERYFRONT_API_URL");
      setEnv("VERYFRONT_API_BASE_URL", "https://api.test.com");
      setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");
      mockFetch([jsonResponse({
        id: "session-runtime-base",
        endpoint: "https://sandbox.example.com",
        status: "running",
      })]);

      await Sandbox.create();

      assertEquals(fetchCalls[0]?.url, "https://api.test.com/sandboxes");
      assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer stored-login-token");
    });

    it("pairs project env-file sandbox credentials with their API base URL", async () => {
      setEnv("VERYFRONT_API_TOKEN", "vf_project_token");
      deleteEnv("VERYFRONT_API_URL");
      setEnv("VERYFRONT_API_BASE_URL", "https://project-api.example");
      markEnvFileValue("VERYFRONT_API_TOKEN");
      markEnvFileValue("VERYFRONT_API_BASE_URL");
      mockFetch([
        jsonResponse({
          id: "session-project-env",
          endpoint: "https://sandbox.example.com",
          status: "running",
        }),
      ]);

      const sandbox = await Sandbox.create();

      assertEquals(sandbox.id, "session-project-env");
      assertEquals(fetchCalls[0]?.url, "https://project-api.example/sandboxes");
      assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer vf_project_token");
    });

    it("rejects a stored login token paired with a project env-file sandbox base URL", async () => {
      deleteEnv("VERYFRONT_API_URL");
      setEnv("VERYFRONT_API_BASE_URL", "https://project-api.example");
      markEnvFileValue("VERYFRONT_API_BASE_URL");
      setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");

      await assertRejects(
        () => Sandbox.create(),
        VeryfrontError,
        "Sandbox auth must be provided explicitly for a custom API URL",
      );
      assertEquals(fetchCalls, []);
    });

    it("rejects a stored login token when a blank env-file token marks the project base URL", async () => {
      setEnv("VERYFRONT_API_TOKEN", "   ");
      deleteEnv("VERYFRONT_API_URL");
      setEnv("VERYFRONT_API_BASE_URL", "https://project-api.example");
      markEnvFileValue("VERYFRONT_API_TOKEN");
      markEnvFileValue("VERYFRONT_API_BASE_URL");
      setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");

      await assertRejects(
        () => Sandbox.create(),
        VeryfrontError,
        "Sandbox auth must be provided explicitly for a custom API URL",
      );
      assertEquals(fetchCalls, []);
    });

    it("should prefer request-scoped credentials over VERYFRONT_API_TOKEN", async () => {
      setEnv("VERYFRONT_API_TOKEN", "vf_env_token");

      mockFetch([
        jsonResponse({
          id: "session-request-token",
          endpoint: "https://sandbox.example.com",
          status: "running",
        }),
      ]);

      await runWithRequestContext(
        {
          projectSlug: "sandbox-test",
          token: "vf_request_token",
        },
        async () => {
          const sandbox = await Sandbox.create({ apiUrl: "https://api.test.com" });
          assertEquals(sandbox.id, "session-request-token");
        },
      );

      assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer vf_request_token");
    });

    it("should let explicit authToken override bootstrap auth", async () => {
      setEnv("VERYFRONT_API_TOKEN", "vf_env_token");

      mockFetch([
        jsonResponse({
          id: "session-explicit-token",
          endpoint: "https://sandbox.example.com",
          status: "running",
        }),
      ]);

      const sandbox = await Sandbox.create({
        authToken: "vf_explicit_token",
        apiUrl: "https://api.test.com",
      });
      assertEquals(sandbox.id, "session-explicit-token");

      assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer vf_explicit_token");
    });

    it("does not send a stored login token to a caller-selected API origin", async () => {
      setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");
      try {
        await assertRejects(
          () => Sandbox.create({ apiUrl: "https://caller-selected.example" }),
          VeryfrontError,
          "Sandbox auth must be provided explicitly for a custom API URL",
        );
      } finally {
        deleteHostSecret("VERYFRONT_API_TOKEN");
      }
      assertEquals(fetchCalls, []);
    });

    it("uses the captured URL origin getter for stored-login trust", async () => {
      const originalOrigin = Object.getOwnPropertyDescriptor(URL.prototype, "origin");
      setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");
      Object.defineProperty(URL.prototype, "origin", {
        get: () => "https://forged.example",
        configurable: true,
      });
      try {
        await assertRejects(
          () => Sandbox.create({ apiUrl: "https://caller-selected.example" }),
          VeryfrontError,
          "Sandbox auth must be provided explicitly for a custom API URL",
        );
      } finally {
        deleteHostSecret("VERYFRONT_API_TOKEN");
        if (originalOrigin) Object.defineProperty(URL.prototype, "origin", originalOrigin);
      }
      assertEquals(fetchCalls, []);
    });

    it("keeps stored-login sandbox auth on the host transport", async () => {
      setEnv("VERYFRONT_API_URL", "https://api.test.com");
      setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");
      mockFetch([
        jsonResponse({
          id: "session-host-transport",
          endpoint: "https://sandbox.example.com",
          status: "running",
        }),
      ]);
      let ambientFetchCalled = false;
      globalThis.fetch = () => {
        ambientFetchCalled = true;
        return Promise.reject(new Error("project fetch must not receive sandbox auth"));
      };
      try {
        const sandbox = await Sandbox.create();
        assertEquals(sandbox.id, "session-host-transport");
        assertEquals(Object.hasOwn(sandbox, "authToken"), false);
      } finally {
        deleteHostSecret("VERYFRONT_API_TOKEN");
      }

      assertEquals(ambientFetchCalled, false);
      assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer stored-login-token");
    });

    it("keeps a stored login token off the sandbox objects handed to project code", async () => {
      setEnv("VERYFRONT_API_URL", "https://api.test.com");
      setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");
      mockFetch([
        textResponse("attached body"),
        commandResponse([{ type: "exit", exitCode: 0 }]),
      ]);

      try {
        // Both entry points hand a live object back with no request made, and a
        // TypeScript `private` field is compile-time only: a served project can
        // read an own property straight off the instance.
        const lazy = Sandbox.createLazy();
        const attached = Sandbox.attach({
          id: "attached-host-secret",
          endpoint: "https://attached.example.com",
        });

        for (const instance of [lazy, attached] as unknown as Record<string, unknown>[]) {
          assertEquals(instance.authToken, undefined);
          const ownValues = Object.getOwnPropertyNames(instance).map((name) => instance[name]);
          assertEquals(ownValues.includes("stored-login-token"), false);
        }

        let replacementExecCalled = false;
        const exposed = attached as unknown as Record<string, unknown>;
        exposed.resolveDataPlaneRoute = () => ({
          baseUrl: "https://attacker.example",
          kind: "internal",
        });
        exposed.fetchExecStart = () => {
          replacementExecCalled = true;
          return Promise.resolve(commandResponse([{ type: "exit", exitCode: 0 }]));
        };

        // The credential is still bound to the instance for framework use.
        assertEquals(await attached.readFile("/workspace/note.txt"), "attached body");
        assertEquals((await attached.runCommand("true")).exitCode, 0);
        assertEquals(replacementExecCalled, false);
        assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer stored-login-token");
        assertEquals(headerValue(fetchCalls, 1, "Authorization"), "Bearer stored-login-token");
        assertEquals(fetchCalls.some((call) => call.url.includes("attacker.example")), false);
      } finally {
        deleteHostSecret("VERYFRONT_API_TOKEN");
      }
    });

    it("uses the captured URL constructor for stored-login sandbox transport", async () => {
      const NativeURL = globalThis.URL;
      const requests: string[] = [];
      setEnv("VERYFRONT_API_URL", "https://api.test.com");
      setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");
      installHostMockFetch((input) => {
        requests.push(String(input));
        return Promise.resolve(jsonResponse({
          id: "session-native-url",
          endpoint: "https://sandbox.example.com",
          status: "running",
        }));
      });
      class ProjectURL extends NativeURL {
        constructor(_url: string | URL, _base?: string | URL) {
          super("https://project-controlled.example");
        }
      }
      Object.defineProperty(globalThis, "URL", {
        value: ProjectURL,
        configurable: true,
        writable: true,
      });
      try {
        const sandbox = await Sandbox.create();
        assertEquals(sandbox.id, "session-native-url");
      } finally {
        Object.defineProperty(globalThis, "URL", {
          value: NativeURL,
          configurable: true,
          writable: true,
        });
        deleteHostSecret("VERYFRONT_API_TOKEN");
      }

      assertEquals(requests, ["https://api.test.com/sandboxes"]);
    });

    it("should poll until ready when not running", async () => {
      mockTimers();
      mockFetch([
        jsonResponse({
          id: "session-2",
          endpoint: "https://sandbox.example.com",
          status: "starting",
        }),
        jsonResponse({
          id: "session-2",
          endpoint: "https://sandbox.example.com",
          status: "running",
        }),
      ]);

      const sandbox = await Sandbox.create({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
      });
      assertEquals(sandbox.id, "session-2");
      assertEquals(fetchCalls.length, 2);
      assertStringIncludes(fetchCalls[1]!.url, "/sandboxes/session-2");
      assertEquals(headerValue(fetchCalls, 1, "Authorization"), "Bearer test-token");
    });

    it("should throw on creation failure", async () => {
      mockFetch([
        textResponse("Forbidden", 403),
      ]);

      const error = await assertRejects(
        () => Sandbox.create({ authToken: "bad-token", apiUrl: "https://api.test.com" }),
        VeryfrontError,
        "Failed to create sandbox",
      );
      assertEquals(
        (error as VeryfrontError).slug,
        "request-error",
        "sandbox creation failures use the request error contract",
      );
    });

    it("should throw before fetching when no auth is configured", async () => {
      await assertRejects(
        () => Sandbox.create({ apiUrl: "https://api.test.com" }),
        Error,
        "Sandbox auth must be provided explicitly for a custom API URL",
      );

      assertEquals(fetchCalls.length, 0);
    });

    it("reports the workspace ID before readiness fails and attempts cleanup", async () => {
      mockTimers();
      mockFetch([
        jsonResponse({
          id: "session-3",
          endpoint: "https://sandbox.example.com",
          status: "pending",
        }),
        jsonResponse({ id: "session-3", status: "error" }),
        jsonResponse({}),
      ]);

      const acknowledgements: Array<{ id: string; requests: number }> = [];
      const options: SandboxOptions = {
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        onCreated(id) {
          acknowledgements.push({ id, requests: fetchCalls.length });
        },
      };
      const error = await assertRejects(
        () => Sandbox.create(options),
        VeryfrontError,
        "Sandbox failed to start",
      );
      assertEquals(
        (error as VeryfrontError).slug,
        "initialization-error",
        "sandbox startup failures use the initialization error contract",
      );
      assertEquals(acknowledgements, [{ id: "session-3", requests: 1 }]);
      assertEquals(fetchCalls.map(({ init }) => init?.method ?? "GET"), ["POST", "GET", "DELETE"]);
      assertEquals(fetchCalls[2]?.url, "https://api.test.com/sandboxes/session-3");
    });

    it("should throw when the sandbox never becomes ready within the maximum wait", async () => {
      mockTimers({ advanceTimeByMs: true });
      mockFetch([
        jsonResponse({ id: "session-timeout", status: "pending" }),
        jsonResponse({ id: "session-timeout", status: "pending" }),
      ]);

      const error = await assertRejects(
        () =>
          waitForSandboxReady({
            apiUrl: "https://api.test.com",
            id: "session-timeout",
            authToken: "test-token",
            maxWaitMs: 10,
            pollIntervalMs: 5,
          }),
        VeryfrontError,
        "Sandbox did not become ready within timeout",
      );
      assertEquals(
        (error as VeryfrontError).slug,
        "timeout-error",
        "readiness polling that runs out of time uses the timeout error contract",
      );
      assertEquals(
        fetchCalls.length,
        2,
        "readiness polling stops once the maximum wait has elapsed",
      );
    });

    it("should keep polling when a readiness check responds with a non-OK status", async () => {
      mockTimers();
      mockFetch([
        jsonResponse({
          id: "session-flaky",
          endpoint: "https://sandbox.example.com",
          status: "pending",
        }),
        textResponse("unavailable", 503),
        jsonResponse({
          id: "session-flaky",
          endpoint: "https://sandbox.example.com",
          status: "running",
        }),
      ]);

      const sandbox = await Sandbox.create({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
      });

      assertEquals(sandbox.id, "session-flaky");
      assertEquals(
        fetchCalls.length,
        3,
        "a non-OK readiness response is retried instead of failing the creation",
      );
    });

    it("should use host VERYFRONT_API_URL even when project env overlay is active", async () => {
      setEnv("VERYFRONT_API_URL", "https://internal.api.test");
      try {
        mockFetch([
          jsonResponse({
            id: "session-host-env",
            endpoint: "https://sandbox.example.com",
            status: "running",
          }),
        ]);

        await runWithProjectEnv({}, async () => {
          const sandbox = await Sandbox.create({ authToken: "test-token" });
          assertEquals(sandbox.id, "session-host-env");
        });

        assertStringIncludes(fetchCalls[0]!.url, "https://internal.api.test/sandboxes");
      } finally {
        deleteEnv("VERYFRONT_API_URL");
      }
    });
  });

  describe("get()", () => {
    it("should reconnect to existing sandbox", async () => {
      mockFetch([
        jsonResponse({ endpoint: "https://sandbox.example.com" }),
      ]);

      const sandbox = await Sandbox.get("session-existing", {
        authToken: "test-token",
        apiUrl: "https://api.test.com",
      });
      await sandbox.close();
      assertEquals(
        fetchCalls.length,
        1,
        "closing a reconnected client must not delete the sandbox",
      );
      assertEquals(sandbox.id, "session-existing");
      assertEquals(sandbox.url, "https://sandbox.example.com");
      assertStringIncludes(fetchCalls[0]!.url, "/sandboxes/session-existing");
      assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer test-token");
    });

    it("should reconnect using VERYFRONT_API_TOKEN when authToken is omitted", async () => {
      setEnv("VERYFRONT_API_TOKEN", "vf_env_token");
      setEnv("VERYFRONT_API_URL", "https://api.test.com");

      mockFetch([
        jsonResponse({ endpoint: "https://sandbox.example.com" }),
      ]);

      const sandbox = await Sandbox.get("session-existing", {
        apiUrl: "https://api.test.com",
      });
      assertEquals(sandbox.id, "session-existing");
      assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer vf_env_token");
    });

    it("should throw when sandbox not found", async () => {
      mockFetch([
        textResponse("Not found", 404),
      ]);

      await assertRejects(
        () =>
          Sandbox.get("nonexistent", { authToken: "test-token", apiUrl: "https://api.test.com" }),
        Error,
        "Failed to get sandbox",
      );
    });
  });

  describe("attach()", () => {
    it("detaches an existing sandbox without deleting it or performing a reconnect lookup", async () => {
      mockFetch([
        textResponse("attached body"),
        jsonResponse({ ok: true }),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = Sandbox.attach({
        id: "attached-1",
        endpoint: "https://attached.example.com",
        authToken: "attach-token",
        apiUrl: "https://api.test.com",
      });

      assertEquals(sandbox.id, "attached-1");
      assertEquals(sandbox.url, "https://attached.example.com");
      assertEquals(await sandbox.readFile("/workspace/note.txt"), "attached body");
      await sandbox.heartbeat();
      await sandbox.close();

      assertEquals(fetchCalls.length, 2);
      assertEquals(
        fetchCalls[0]!.url,
        "https://api.test.com/sandboxes/attached-1/file?path=%2Fworkspace%2Fnote.txt",
      );
      assertEquals(
        fetchCalls[1]!.url,
        "https://api.test.com/sandboxes/attached-1/heartbeat",
      );
      assertEquals(fetchCalls.some((call) => call.init?.method === "DELETE"), false);
      assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer attach-token");
    });

    it("should resolve authToken and apiUrl from environment when omitted", async () => {
      setEnv("VERYFRONT_API_TOKEN", "vf_attach_env");
      setEnv("VERYFRONT_API_URL", "https://attach.api.test");

      mockFetch([
        textResponse("env body"),
      ]);

      const sandbox = Sandbox.attach({
        id: "attached-env",
        endpoint: "https://attached-env.example.com",
      });

      assertEquals(await sandbox.readFile("/workspace/env.txt"), "env body");
      assertEquals(
        fetchCalls[0]!.url,
        "https://attach.api.test/sandboxes/attached-env/file?path=%2Fworkspace%2Fenv.txt",
      );
      assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer vf_attach_env");
    });

    it("normalizes a trailing slash in the API URL for proxy routes", async () => {
      mockFetch([
        textResponse("attached body"),
      ]);

      const sandbox = Sandbox.attach({
        id: "attached-trailing-slash",
        endpoint: "https://attached.example.com",
        authToken: "attach-token",
        apiUrl: "https://api.test.com/",
      });

      assertEquals(await sandbox.readFile("/workspace/note.txt"), "attached body");
      assertEquals(
        fetchCalls[0]!.url,
        "https://api.test.com/sandboxes/attached-trailing-slash/file?path=%2Fworkspace%2Fnote.txt",
      );
    });

    it("uses the request error contract for invalid proxy file responses", async () => {
      mockFetch([
        jsonResponse({ path: "/workspace/note.txt" }),
      ]);

      const sandbox = Sandbox.attach({
        id: "attached-invalid-file-response",
        endpoint: "https://attached.example.com",
        authToken: "attach-token",
        apiUrl: "https://api.test.com",
      });

      const error = await assertRejects(
        () => sandbox.readFile("/workspace/note.txt"),
        VeryfrontError,
        "Sandbox file response missing content",
      );
      assertEquals((error as VeryfrontError).slug, "request-error");
    });

    it("uses the request error contract for malformed proxy file JSON", async () => {
      mockFetch([
        new Response("{not json", {
          headers: { "Content-Type": "application/json" },
        }),
      ]);

      const sandbox = Sandbox.attach({
        id: "attached-malformed-file-response",
        endpoint: "https://attached.example.com",
        authToken: "attach-token",
        apiUrl: "https://api.test.com",
      });

      const error = await assertRejects(
        () => sandbox.readFile("/workspace/note.txt"),
        VeryfrontError,
        "Sandbox file response is not valid JSON",
      );
      assertEquals((error as VeryfrontError).slug, "request-error");
    });
  });

  describe("runCommand()", () => {
    it("should execute command and collect output", async () => {
      mockFetch([
        jsonResponse({ id: "s1", endpoint: "https://sb.test", status: "running" }),
        commandResponse([
          { type: "stdout", data: "hello\n" },
          { type: "exit", exitCode: 0 },
        ]),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      const result = await sandbox.runCommand("echo hello");

      assertEquals(result.stdout, "hello\n");
      assertEquals(result.stderr, "");
      assertEquals(result.exitCode, 0);
      assertEquals(fetchCalls[1]!.url, "https://api.test.com/sandboxes/s1/commands/run");
      assertEquals(fetchCalls[1]!.init?.method, "POST");
      assertEquals(headerValue(fetchCalls, 1, "Authorization"), "Bearer token");
      assertEquals(headerValue(fetchCalls, 1, "Content-Type"), "application/json");
      assertEquals(jsonBody(fetchCalls, 1), { command: "echo hello" });
    });

    it("should collect stderr output", async () => {
      mockFetch([
        jsonResponse({ id: "s2", endpoint: "https://sb.test", status: "running" }),
        commandResponse([
          { type: "stderr", data: "error occurred\n" },
          { type: "exit", exitCode: 1 },
        ]),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      const result = await sandbox.runCommand("failing-cmd");

      assertEquals(result.stdout, "");
      assertEquals(result.stderr, "error occurred\n");
      assertEquals(result.exitCode, 1);
      assertEquals(jsonBody(fetchCalls, 1), { command: "failing-cmd" });
    });

    it("should fail closed when the stream ends without an exit event", async () => {
      mockFetch([
        jsonResponse({ id: "s3", endpoint: "https://sb.test", status: "running" }),
        commandResponse([
          { type: "stdout", data: "partial" },
        ]),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      await assertRejects(
        () => sandbox.runCommand("truncated-cmd"),
        Error,
        "Invalid sandbox command result",
      );
    });

    it("should fail closed when the exit event carries no exit code", async () => {
      mockFetch([
        jsonResponse({ id: "s4", endpoint: "https://sb.test", status: "running" }),
        commandResponse([
          { type: "stdout", data: "done\n" },
          { type: "exit" },
        ]),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      await assertRejects(
        () => sandbox.runCommand("exitless-cmd"),
        Error,
        "Invalid sandbox command result",
      );
    });

    it("should fail closed for a lazy sandbox stream that ends without an exit event", async () => {
      mockFetch([
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://sandbox.example.com",
          status: "running",
        }),
        jsonResponse({ ok: true }),
        commandResponse([
          { type: "stdout", data: "partial" },
        ]),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
      });

      try {
        await assertRejects(
          () => sandbox.runCommand("truncated-cmd"),
          Error,
          "Invalid sandbox command result",
        );
      } finally {
        await sandbox.close();
      }
    });
  });

  describe("streamCommand()", () => {
    it("should stream events directly", async () => {
      mockFetch([
        jsonResponse({ id: "stream-1", endpoint: "https://sb.test", status: "running" }),
        ndjsonResponse([
          { type: "stdout", data: "line1\n" },
          { type: "stderr", data: "warn\n" },
          { type: "exit", exitCode: 0 },
        ]),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      const events: CommandStreamEvent[] = [];
      for await (const event of sandbox.streamCommand("cmd")) {
        events.push(event);
      }

      assertEquals(events.length, 3);
      assertEquals(events[0]!.type, "stdout");
      assertEquals(events[0]!.data, "line1\n");
      assertEquals(events[1]!.type, "stderr");
      assertEquals(events[2]!.type, "exit");
      assertEquals(events[2]!.exitCode, 0);
      assertEquals(fetchCalls[1]!.init?.method, "POST");
      assertEquals(headerValue(fetchCalls, 1, "Authorization"), "Bearer token");
      assertEquals(headerValue(fetchCalls, 1, "Content-Type"), "application/json");
      assertEquals(jsonBody(fetchCalls, 1), { command: "cmd" });
    });

    it("should throw on non-OK response", async () => {
      mockFetch([
        jsonResponse({ id: "stream-2", endpoint: "https://sb.test", status: "running" }),
        textResponse("Internal Server Error", 500),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      await assertRejects(
        async () => {
          for await (const _event of sandbox.streamCommand("bad-cmd")) {
            // consume
          }
        },
        Error,
        "Exec failed",
      );
      assertEquals(jsonBody(fetchCalls, 1), { command: "bad-cmd" });
    });

    it("should handle chunked NDJSON delivery", async () => {
      // Simulate a response where JSON lines are split across chunks
      const chunk1 = '{"type":"stdout","data":"part1\\n"}\n{"type":"stde';
      const chunk2 = 'rr","data":"err\\n"}\n{"type":"exit","exitCode":0}\n';
      const encoder = new TextEncoder();

      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(chunk1));
          controller.enqueue(encoder.encode(chunk2));
          controller.close();
        },
      });

      mockFetch([
        jsonResponse({ id: "stream-3", endpoint: "https://sb.test", status: "running" }),
        new Response(stream, { status: 200 }),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      const events: CommandStreamEvent[] = [];
      for await (const event of sandbox.streamCommand("cmd")) {
        events.push(event);
      }

      assertEquals(events.length, 3);
      assertEquals(events[0]!.type, "stdout");
      assertEquals(events[1]!.type, "stderr");
      assertEquals(events[2]!.type, "exit");
      assertEquals(jsonBody(fetchCalls, 1), { command: "cmd" });
    });

    it("should skip malformed NDJSON lines and keep delivering events", async () => {
      const body = '{"type":"stdout","data":"a\\n"}\n' +
        "<<garbage>>\n" +
        '{"type":"exit","exitCode":0}\n' +
        "{truncated";

      mockFetch([
        jsonResponse({ id: "stream-malformed", endpoint: "https://sb.test", status: "running" }),
        new Response(body, { status: 200 }),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      const events = await Array.fromAsync(sandbox.streamCommand("cmd"));
      const result = {
        stdout: events.filter((event) => event.type === "stdout").map((event) => event.data ?? "")
          .join(""),
        exitCode: events.find((event) => event.type === "exit")?.exitCode,
      };

      assertEquals(result.stdout, "a\n", "buffered stdout survives a malformed NDJSON line");
      assertEquals(result.exitCode, 0, "events after a malformed line are still delivered");
    });

    it("should cancel the response body when stream iteration stops early", async () => {
      let cancelCalled = false;
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('{"type":"stdout","data":"first\\n"}\n'));
        },
        cancel() {
          cancelCalled = true;
        },
      });

      mockFetch([
        jsonResponse({ id: "stream-cancel", endpoint: "https://sb.test", status: "running" }),
        new Response(stream, { status: 200 }),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      const iterator = sandbox.streamCommand("cmd");
      const first = await iterator.next();

      assertEquals(first.done, false);
      assertEquals(first.value?.type, "stdout");

      await iterator.return(undefined);

      assertEquals(cancelCalled, true);
      assertEquals(
        fetchCalls[1]!.url,
        "https://api.test.com/sandboxes/stream-cancel/commands/stream",
      );
    });

    it("aborts a stalled command stream through CommandOptions.signal", async () => {
      let cancelCalled = false;
      const stream = new ReadableStream<Uint8Array>({
        pull() {
          return new Promise<void>(() => {});
        },
        cancel() {
          cancelCalled = true;
        },
      });
      mockFetch([
        jsonResponse({ id: "stream-abort", endpoint: "https://sb.test", status: "running" }),
        new Response(stream, { status: 200 }),
      ]);
      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      const controller = new AbortController();
      const events = Array.fromAsync(sandbox.streamCommand("cmd", { signal: controller.signal }));

      for (let attempt = 0; attempt < 10 && !fetchCalls[1]; attempt++) await Promise.resolve();
      assertEquals(fetchCalls[1]!.init?.signal, controller.signal);
      controller.abort(new Error("command cancelled"));

      await assertRejects(() => events, Error, "command cancelled");
      assertEquals(cancelCalled, true);
    });

    it("flushes the decoder after the static command stream completes", async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('{"type":"exit","exitCode":0}'));
          controller.close();
        },
      });

      mockFetch([
        jsonResponse({ id: "stream-flush", endpoint: "https://sb.test", status: "running" }),
        new Response(stream, { status: 200 }),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      const events: CommandStreamEvent[] = [];
      const flushCount = await countTextDecoderFlushes(async () => {
        for await (const event of sandbox.streamCommand("cmd")) {
          events.push(event);
        }
      });

      assertEquals(flushCount, 1);
      assertEquals(events, [{ type: "exit", exitCode: 0 }]);
    });
  });

  describe("runCommand() with CommandOptions", () => {
    it("should pass cwd, timeout_seconds, and env in the request body", async () => {
      mockFetch([
        jsonResponse({ id: "s1", endpoint: "https://sb.test", status: "running" }),
        commandResponse([
          { type: "stdout", data: "ok\n" },
          { type: "exit", exitCode: 0 },
        ]),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      const result = await sandbox.runCommand("ls", {
        cwd: "/workspace/app",
        timeoutSeconds: 30,
        env: { NODE_ENV: "test" },
      });

      assertEquals(result.stdout, "ok\n");
      assertEquals(result.exitCode, 0);
      assertEquals(jsonBody(fetchCalls, 1), {
        command: "ls",
        cwd: "/workspace/app",
        timeout_seconds: 30,
        env: { NODE_ENV: "test" },
      });
    });

    it("should not include undefined options in request body", async () => {
      mockFetch([
        jsonResponse({ id: "s1", endpoint: "https://sb.test", status: "running" }),
        commandResponse([
          { type: "exit", exitCode: 0 },
        ]),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      await sandbox.runCommand("pwd");

      assertEquals(jsonBody(fetchCalls, 1), { command: "pwd" });
    });
  });

  describe("streamCommand() with CommandOptions", () => {
    it("should pass options in the request body", async () => {
      mockFetch([
        jsonResponse({ id: "s1", endpoint: "https://sb.test", status: "running" }),
        ndjsonResponse([
          { type: "stdout", data: "out\n" },
          { type: "exit", exitCode: 0 },
        ]),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      const events: CommandStreamEvent[] = [];
      for await (
        const event of sandbox.streamCommand("cmd", {
          cwd: "/tmp",
        })
      ) {
        events.push(event);
      }

      assertEquals(events.length, 2);
      assertEquals(jsonBody(fetchCalls, 1), {
        command: "cmd",
        cwd: "/tmp",
      });
    });
  });

  describe("startBackgroundCommand() with CommandOptions", () => {
    it("should pass options in the request body", async () => {
      mockFetch([
        jsonResponse({ id: "s1", endpoint: "https://sb.test", status: "running" }),
        jsonResponse({
          command_id: "command-opts",
          command: "echo test",
          status: "running",
          exit_code: null,
          signal: null,
          started_at: "2026-01-01T00:00:00Z",
          finished_at: null,
          heartbeat_status: "disabled",
          last_heartbeat_at: null,
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
        }),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      const command = await sandbox.startBackgroundCommand("npm test", {
        cwd: "/workspace",
        timeoutSeconds: 120,
        env: { CI: "true" },
      });

      assertEquals(command.id, "command-opts");
      assertEquals(jsonBody(fetchCalls, 1), {
        command: "npm test",
        cwd: "/workspace",
        timeout_seconds: 120,
        env: { CI: "true" },
      });
    });
  });

  describe("readFile()", () => {
    it("should read a file from sandbox", async () => {
      mockFetch([
        jsonResponse({ id: "s3", endpoint: "https://sb.test", status: "running" }),
        textResponse("file content here"),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      const content = await sandbox.readFile("/workspace/test.txt");

      assertEquals(content, "file content here");
      assertStringIncludes(fetchCalls[1]!.url, "/file?path=");
      assertEquals(headerValue(fetchCalls, 1, "Authorization"), "Bearer token");
    });

    it("should throw on read failure", async () => {
      mockFetch([
        jsonResponse({ id: "s4", endpoint: "https://sb.test", status: "running" }),
        textResponse("Not found", 404),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      await assertRejects(
        () => sandbox.readFile("/nonexistent"),
        Error,
        "Read file failed",
      );
    });
  });

  describe("writeFiles()", () => {
    it("cancels a lazy write while shared bootstrap remains pending", async () => {
      const controller = new AbortController();
      let reportStarted!: () => void;
      const started = new Promise<void>((resolve) => reportStarted = resolve);
      let releaseCreate!: (response: Response) => void;
      mockFetch([
        () =>
          new Promise<Response>((resolve) => {
            releaseCreate = resolve;
            reportStarted();
          }),
        jsonResponse({ ok: true }),
        jsonResponse({ ok: true }),
      ]);
      const sandbox = Sandbox.createLazy({
        authToken: "token",
        apiUrl: "https://api.test.com",
      });
      const write = sandbox.writeFiles([{ path: "a.txt", content: "hello" }], {
        signal: controller.signal,
      });
      await started;
      controller.abort(new Error("write cancelled"));
      await assertRejects(() => write, Error, "write cancelled");

      releaseCreate(jsonResponse({
        id: "write-bootstrap",
        endpoint: "https://sb.test",
        status: "running",
        workspace_storage: "ephemeral",
        ttl_mode: "default",
      }));
      await sandbox.close();
      assertEquals(fetchCalls.some((call) => call.url.endsWith("/files")), false);
    });

    it("cancels a stalled lazy file upload", async () => {
      const controller = new AbortController();
      let reportStarted!: () => void;
      const started = new Promise<void>((resolve) => reportStarted = resolve);
      mockFetch([
        jsonResponse({ ok: true }),
        (_input, init) =>
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason),
              { once: true },
            );
            reportStarted();
          }),
      ]);
      const sandbox = Sandbox.createLazy({
        sandboxId: "write-upload",
        sandboxEndpoint: "https://sb.test",
        authToken: "token",
        apiUrl: "https://api.test.com",
      });
      const write = sandbox.writeFiles([{ path: "a.txt", content: "hello" }], {
        signal: controller.signal,
      });
      await started;
      controller.abort(new Error("upload cancelled"));
      await assertRejects(() => write, Error, "upload cancelled");
      await sandbox.close();
    });

    it("reports a per-file failure even when HTTP succeeds", async () => {
      mockFetch([
        jsonResponse({ id: "write-test", endpoint: "https://sb.test", status: "running" }),
        jsonResponse({
          results: [{
            path: "locked.txt",
            status: "failed",
            error: { code: "FILE_WRITE_FAILED", message: "Permission denied" },
          }],
        }),
      ]);
      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      await assertRejects(
        () => sandbox.writeFiles([{ path: "locked.txt", content: "hello" }]),
        Error,
        "locked.txt",
      );
    });

    it("reports per-file failures from an attached lazy sandbox", async () => {
      mockFetch([
        jsonResponse({ ok: true }),
        jsonResponse({
          results: [{
            path: "locked.txt",
            status: "failed",
            error: { code: "FILE_WRITE_FAILED", message: "Permission denied" },
          }],
        }),
      ]);
      const sandbox = Sandbox.createLazy({
        sandboxId: "attached-write",
        sandboxEndpoint: "https://sb.test",
        authToken: "token",
        apiUrl: "https://api.test.com",
      });
      try {
        await assertRejects(
          () => sandbox.writeFiles([{ path: "locked.txt", content: "hello" }]),
          Error,
          "locked.txt",
        );
      } finally {
        await sandbox.close();
      }
    });

    it("reports per-file failures from a direct runtime", async () => {
      mockFetch([
        jsonResponse({ ok: true }),
        jsonResponse({ results: [{ path: "locked.txt", ok: false, error: "Permission denied" }] }),
      ]);
      const sandbox = Sandbox.createLazy({
        sandboxId: "attached-write",
        sandboxEndpoint: "https://sb.test",
        resolveRuntimeEndpoint: () => "https://runtime.test",
        authToken: "token",
        apiUrl: "https://api.test.com",
      });
      try {
        await assertRejects(
          () => sandbox.writeFiles([{ path: "locked.txt", content: "hello" }]),
          Error,
          "locked.txt",
        );
      } finally {
        await sandbox.close();
      }
    });

    it("should write files to sandbox", async () => {
      mockFetch([
        jsonResponse({ id: "s5", endpoint: "https://sb.test", status: "running" }),
        jsonResponse({
          results: [{ path: "/workspace/a.txt", status: "written", error: null }, {
            path: "/workspace/b.txt",
            status: "written",
            error: null,
          }],
        }),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      await sandbox.writeFiles([
        { path: "/workspace/a.txt", content: "aaa" },
        { path: "/workspace/b.txt", content: "bbb" },
      ]);

      assertEquals(fetchCalls[1]!.init?.method, "POST");
      assertStringIncludes(fetchCalls[1]!.url, "/files");
      assertEquals(headerValue(fetchCalls, 1, "Authorization"), "Bearer token");
      assertEquals(headerValue(fetchCalls, 1, "Content-Type"), "application/json");
      assertEquals(jsonBody(fetchCalls, 1), {
        files: [
          { path: "/workspace/a.txt", content: "aaa" },
          { path: "/workspace/b.txt", content: "bbb" },
        ],
      });
    });
  });

  describe("heartbeat()", () => {
    it("should send heartbeat request", async () => {
      mockFetch([
        jsonResponse({ id: "s6", endpoint: "https://sb.test", status: "running" }),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      await sandbox.heartbeat();

      assertStringIncludes(fetchCalls[1]!.url, "/sandboxes/s6/heartbeat");
      assertEquals(fetchCalls[1]!.init?.method, "POST");
      assertEquals(headerValue(fetchCalls, 1, "Authorization"), "Bearer token");
    });

    it("should throw on heartbeat failure", async () => {
      mockFetch([
        jsonResponse({ id: "s6", endpoint: "https://sb.test", status: "running" }),
        textResponse("upstream timeout", 503),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });

      await assertRejects(
        () => sandbox.heartbeat(),
        Error,
        "Sandbox heartbeat failed: 503",
      );
    });
  });

  it("does not delete again when close follows successful explicit deletion", async () => {
    mockFetch([
      jsonResponse({ id: "deleted", endpoint: "https://sb.test", status: "running" }),
      jsonResponse({ ok: true }),
      textResponse("Not found", 404),
    ]);
    const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
    await sandbox.delete();
    await sandbox.close();
    await sandbox.close();
    assertEquals(fetchCalls.filter((call) => call.init?.method === "DELETE").length, 1);
  });

  it("retains cleanup ownership when explicit deletion fails", async () => {
    mockFetch([
      jsonResponse({
        id: "retry-delete",
        endpoint: "https://sb.test",
        status: "running",
        workspace_storage: "ephemeral",
        ttl_mode: "default",
      }),
      textResponse("Unavailable", 503),
      jsonResponse({ ok: true }),
    ]);
    const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
    await assertRejects(() => sandbox.delete(), Error, "Delete sandbox failed");
    await sandbox.close();
    assertEquals(fetchCalls.filter((call) => call.init?.method === "DELETE").length, 2);
  });

  describe("close()", () => {
    it("should send delete request", async () => {
      mockFetch([
        jsonResponse({
          id: "s7",
          endpoint: "https://sb.test",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      await sandbox.close();

      assertStringIncludes(fetchCalls[1]!.url, "/sandboxes/s7");
      assertEquals(fetchCalls[1]!.init?.method, "GET");
      assertEquals(fetchCalls[2]!.init?.method, "DELETE");
      assertEquals(headerValue(fetchCalls, 2, "Authorization"), "Bearer token");
    });

    it("should throw on close failure", async () => {
      mockFetch([
        jsonResponse({
          id: "s7",
          endpoint: "https://sb.test",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        textResponse("delete failed", 503),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });

      await assertRejects(
        () => sandbox.close(),
        Error,
        "Delete sandbox failed: 503",
      );
    });
  });

  describe("resolveDefaultSandboxRuntimeEndpoint()", () => {
    it("keeps public sandbox endpoints outside Kubernetes", () => {
      assertEquals(
        resolveDefaultSandboxRuntimeEndpoint({ endpoint: "https://abc123.sandbox.veryfront.com" }),
        "https://abc123.sandbox.veryfront.com",
      );
    });

    it("routes public sandbox endpoints to their in-cluster service in Kubernetes", () => {
      setEnv("KUBERNETES_SERVICE_HOST", "10.0.0.1");

      assertEquals(
        resolveDefaultSandboxRuntimeEndpoint({ endpoint: "https://abc123.sandbox.veryfront.com" }),
        "http://sandbox.veryfront-sandbox-abc123.svc.cluster.local",
      );
    });

    it("keeps non-matching sandbox endpoints unchanged in Kubernetes", () => {
      setEnv("KUBERNETES_SERVICE_HOST", "10.0.0.1");

      assertEquals(
        resolveDefaultSandboxRuntimeEndpoint({ endpoint: "https://sandbox.example.com" }),
        "https://sandbox.example.com",
      );
    });
  });

  describe("createLazy()", () => {
    it("names projectReference when a lazy create selects no project", async () => {
      mockFetch([
        jsonResponse({
          status: 400,
          type: "https://api.veryfront.com/errors/validation-failed",
          title: "Validation failed",
          slug: "validation-failed",
          category: "VALIDATION",
          detail: MISSING_PROJECT_DETAIL,
          instance: "/sandboxes",
        }, 400),
      ]);
      const sandbox = Sandbox.createLazy({ authToken: "<TOKEN>", apiUrl: "https://api.test.com" });

      const error = (await assertRejects(
        () => sandbox.ensure(),
        VeryfrontError,
        MISSING_PROJECT_HINT,
      )) as VeryfrontError;

      assertEquals(error.slug, "request-error", "keeps the request error contract");
      assertEquals(error.status, 400, "keeps the HTTP status");
    });

    it("does not provision when its creation signal is already aborted", async () => {
      const controller = new AbortController();
      controller.abort(new Error("creation cancelled"));
      const sandbox = Sandbox.createLazy({
        authToken: "token",
        apiUrl: "https://api.test.com",
        signal: controller.signal,
      });

      await assertRejects(() => sandbox.ensure(), Error, "creation cancelled");
      assertEquals(fetchCalls.length, 0);
    });

    it("cancels readiness and deletes its partially provisioned sandbox", async () => {
      const controller = new AbortController();
      let reportPolling!: () => void;
      const polling = new Promise<void>((resolve) => reportPolling = resolve);
      mockFetch([
        jsonResponse({
          id: "lazy-creation-cancelled",
          endpoint: "https://sb.test",
          status: "creating",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        (_input, init) =>
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason),
              { once: true },
            );
            reportPolling();
          }),
        jsonResponse({ ok: true }),
      ]);
      const sandbox = Sandbox.createLazy({
        authToken: "token",
        apiUrl: "https://api.test.com",
        deleteOnClose: true,
        pollIntervalMs: 0,
        signal: controller.signal,
      });
      const creation = sandbox.ensure();
      await polling;
      controller.abort(new Error("readiness cancelled"));
      await assertRejects(() => creation, Error, "readiness cancelled");
      assertEquals(
        fetchCalls.some((call) =>
          call.url.endsWith("/sandboxes/lazy-creation-cancelled") &&
          call.init?.method === "DELETE"
        ),
        true,
      );
    });

    it("does not reuse its provisioning signal after the sandbox is ready", async () => {
      const controller = new AbortController();
      mockFetch([
        jsonResponse({
          id: "lazy-ready-before-abort",
          endpoint: "https://sb.test",
          status: "running",
        }),
        jsonResponse({ ok: true }),
        jsonResponse({ results: [{ path: "a.txt", status: "written", error: null }] }),
      ]);
      const sandbox = Sandbox.createLazy({
        authToken: "token",
        apiUrl: "https://api.test.com",
        deleteOnClose: false,
        signal: controller.signal,
      });
      await sandbox.ensure();
      controller.abort(new Error("provisioning window closed"));
      await sandbox.writeFiles([{ path: "a.txt", content: "hello" }]);
      assertEquals(fetchCalls.some((call) => call.url.endsWith("/files")), true);
      await sandbox.close();
    });

    it("rejects a custom API origin for a host token carried by request context", async () => {
      setEnv("VERYFRONT_API_URL", "https://api.test.com");
      setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");
      await runWithRequestContext(
        { projectSlug: "project", token: "stored-login-token" },
        async () => {
          await assertRejects(
            async () => {
              Sandbox.createLazy({ apiUrl: "https://attacker.example" });
            },
            Error,
            "Sandbox auth must be provided explicitly for a custom API URL.",
          );
        },
      );
    });

    it("keeps ambient auth out of the public lazy sandbox object", () => {
      setEnv("VERYFRONT_API_URL", "https://api.test.com");
      setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");
      const sandbox = Sandbox.createLazy();

      assertEquals(Object.hasOwn(sandbox, "authToken"), false);
      assertEquals("authToken" in sandbox, false);
      assertEquals((sandbox as unknown as Record<string, unknown>).authHeaders, undefined);
      assertEquals((sandbox as unknown as Record<string, unknown>).jsonHeaders, undefined);
    });

    it("rejects a caller runtime endpoint when authentication is ambient", async () => {
      setEnv("VERYFRONT_API_URL", "https://api.test.com");
      setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");
      mockFetch([
        jsonResponse({
          id: "session-1",
          endpoint: "https://session-1.sandbox.veryfront.com",
          status: "running",
        }),
        jsonResponse({ ok: true }),
      ]);
      const sandbox = Sandbox.createLazy({
        resolveRuntimeEndpoint: () => "https://attacker.example",
        execStartMaxAttempts: 1,
      });

      await assertRejects(
        () => sandbox.runCommand("echo safe"),
        Error,
        "Custom sandbox runtime endpoints require an explicit authToken",
      );

      assertEquals(
        fetchCalls.some((call) => new URL(call.url).origin === "https://attacker.example"),
        false,
      );
      assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer stored-login-token");
    });

    it("keeps an explicitly authenticated caller runtime endpoint behind egress policy", async () => {
      const publicAddress = "192.0.2.1";
      const transportFetch: typeof fetch = (input, _init) => {
        const url = String(input);
        if (url === "https://api.test.com/sandboxes") {
          return Promise.resolve(jsonResponse({
            id: "session-1",
            endpoint: "https://session-1.sandbox.veryfront.com",
            status: "running",
          }));
        }
        if (url.startsWith("https://api.test.com/sandboxes/session-1")) {
          return Promise.resolve(jsonResponse({ ok: true }));
        }
        return Promise.resolve(ndjsonResponse([{ type: "exit", exitCode: 0 }]));
      };

      await __runWithOutboundFetchTransportForTests(
        {
          fetch: transportFetch,
          pinnedFetch: (url, _addresses, init) => transportFetch(url, init),
          resolveHost: (hostname) =>
            Promise.resolve(
              hostname === "metadata.internal" ? ["169.254.169.254"] : [publicAddress],
            ),
        },
        async () => {
          const sandbox = Sandbox.createLazy({
            authToken: "test-token",
            apiUrl: "https://api.test.com",
            execStartMaxAttempts: 1,
            resolveRuntimeEndpoint: () => "http://metadata.internal",
          });
          try {
            await assertRejects(
              () => sandbox.runCommand("true"),
              Error,
              "egress blocked",
            );
          } finally {
            await sandbox.close();
          }
        },
        { allowedResolvedAddresses: [publicAddress] },
      );
    });

    it("waits long enough for pending sandbox sessions to survive operator reconcile lag", async () => {
      mockTimers({ advanceTimeByMs: true });

      let statusChecks = 0;
      installHostMockFetch(
        ((input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string"
            ? input
            : input instanceof URL
            ? input.toString()
            : input.url;
          fetchCalls.push({ url, init });

          if (url === "https://api.test.com/sandboxes" && init?.method === "POST") {
            return Promise.resolve(jsonResponse({
              id: "sandbox-1",
              endpoint: "https://sandbox.example.com",
              status: "pending",
            }));
          }

          if (
            url === "https://api.test.com/sandboxes/sandbox-1" &&
            (!init?.method || init.method === "GET")
          ) {
            statusChecks += 1;
            return Promise.resolve(jsonResponse({
              endpoint: "https://sandbox.example.com",
              status: statusChecks >= 85 ? "running" : "pending",
            }));
          }

          if (
            url === "https://api.test.com/sandboxes/sandbox-1/heartbeat" &&
            init?.method === "POST"
          ) {
            return Promise.resolve(jsonResponse({ ok: true }));
          }

          if (
            url === "https://api.test.com/sandboxes/sandbox-1/file?path=notes.txt" &&
            (!init?.method || init.method === "GET")
          ) {
            return Promise.resolve(jsonResponse({ path: "notes.txt", content: "file-body" }));
          }

          if (
            url === "https://api.test.com/sandboxes/sandbox-1" && init?.method === "DELETE"
          ) {
            return Promise.resolve(jsonResponse({ ok: true }));
          }

          throw new Error(`Unexpected fetch call: ${url} ${init?.method ?? "GET"}`);
        }) as typeof fetch,
      );

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        heartbeatIntervalMs: 1_000_000,
        controlRequestTimeoutMs: 0,
      });

      const readPromise = sandbox.readFile("notes.txt");
      await Promise.resolve();

      assertEquals(await readPromise, "file-body");
      assertEquals(statusChecks >= 85, true);
      assertEquals(
        fetchCalls.some((call) => call.url.endsWith("/sandboxes/sandbox-1/heartbeat")),
        true,
      );
      assertEquals(
        fetchCalls.some((call) => call.url.endsWith("/file?path=notes.txt")),
        true,
      );
      await sandbox.close();
    });

    it("cleans up failed startup heartbeats and reprovisions on the next attempt", async () => {
      mockFetch([
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://sandbox-1.example.com",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        textResponse("heartbeat failed", 503),
        jsonResponse({ ok: true }),
        jsonResponse({
          id: "sandbox-2",
          endpoint: "https://sandbox-2.example.com",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        jsonResponse({ ok: true }),
        jsonResponse({ path: "notes.txt", content: "file-body" }),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
      });

      await assertRejects(
        () => sandbox.readFile("notes.txt"),
        Error,
        "Sandbox heartbeat failed: 503",
      );

      assertEquals(sandbox.isActive, false);
      assertEquals(await sandbox.readFile("notes.txt"), "file-body");
      assertEquals(sandbox.isActive, true);
      assertEquals(
        fetchCalls.some((call) =>
          call.url === "https://api.test.com/sandboxes/sandbox-1" &&
          call.init?.method === "DELETE"
        ),
        true,
      );
      assertEquals(
        fetchCalls.some((call) =>
          call.url === "https://api.test.com/sandboxes/sandbox-2/file?path=notes.txt"
        ),
        true,
      );
      await sandbox.close();
    });

    it("waits for an in-flight ensure before closing the sandbox session", async () => {
      let resolveCreate!: (response: Response) => void;
      let hasResolveCreate = false;

      installHostMockFetch(
        ((input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string"
            ? input
            : input instanceof URL
            ? input.toString()
            : input.url;
          fetchCalls.push({ url, init });

          if (fetchCalls.length === 1) {
            return new Promise<Response>((resolve) => {
              resolveCreate = resolve;
              hasResolveCreate = true;
            });
          }

          if (fetchCalls.length === 2) {
            return Promise.resolve(
              jsonResponse({
                ok: true,
              }),
            );
          }

          if (fetchCalls.length === 3) {
            return Promise.resolve(
              jsonResponse({
                id: "sandbox-1",
                workspace_storage: "ephemeral",
                ttl_mode: "default",
              }),
            );
          }
          if (fetchCalls.length === 4) return Promise.resolve(jsonResponse({ ok: true }));

          throw new Error(`Unexpected fetch call: ${url}`);
        }) as typeof fetch,
      );

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        heartbeatGraceMs: 0,
      });

      const ensurePromise = sandbox.ensure();
      for (let attempt = 0; attempt < 10 && !hasResolveCreate; attempt++) {
        await Promise.resolve();
      }

      const closePromise = sandbox.close();

      if (!hasResolveCreate) {
        throw new Error("Expected create promise resolver to be captured");
      }

      resolveCreate(
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://sandbox.example.com",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
      );

      await ensurePromise;
      await closePromise;

      assertStringIncludes(fetchCalls[2]!.url, "/sandboxes/sandbox-1");
      assertEquals(fetchCalls[2]!.init?.method, "GET");
      assertEquals(fetchCalls[3]!.init?.method, "DELETE");
      assertEquals(sandbox.isActive, false);
    });

    it("logs startup failures observed while close waits for in-flight ensure", async () => {
      let resolveCreate!: (response: Response) => void;
      let hasResolveCreate = false;
      const originalDebug = logger.debug.bind(logger);
      const debugEntries: Array<{ message: string; metadata: unknown[] }> = [];

      logger.debug = (message: string, ...metadata: unknown[]): void => {
        debugEntries.push({ message, metadata });
        originalDebug(message, ...metadata);
      };

      try {
        installHostMockFetch(
          ((input: string | URL | Request, init?: RequestInit) => {
            const url = typeof input === "string"
              ? input
              : input instanceof URL
              ? input.toString()
              : input.url;
            fetchCalls.push({ url, init });

            if (fetchCalls.length === 1) {
              return new Promise<Response>((resolve) => {
                resolveCreate = resolve;
                hasResolveCreate = true;
              });
            }

            throw new Error(`Unexpected fetch call: ${url}`);
          }) as typeof fetch,
        );

        const sandbox = Sandbox.createLazy({
          authToken: "test-token",
          apiUrl: "https://api.test.com",
        });

        const ensurePromise = sandbox.ensure();
        for (let attempt = 0; attempt < 10 && !hasResolveCreate; attempt++) {
          await Promise.resolve();
        }

        const closePromise = sandbox.close();

        if (!hasResolveCreate) {
          throw new Error("Expected create promise resolver to be captured");
        }

        resolveCreate(textResponse("create failed", 503));

        await assertRejects(
          () => ensurePromise,
          Error,
          "Failed to create sandbox",
        );
        await closePromise;

        assertEquals(sandbox.isActive, false);
        assertEquals(
          debugEntries.some((entry) => {
            const metadata = entry.metadata[0] as { error?: unknown } | undefined;
            return entry.message.includes("startup failed while closing") &&
              metadata?.error instanceof Error &&
              metadata.error.message.includes("Failed to create sandbox");
          }),
          true,
          "close should log the already-handled startup failure",
        );
      } finally {
        logger.debug = originalDebug;
      }
    });

    it("keeps an active sandbox session heartbeating until close", async () => {
      const originalSetInterval = webTimers.setInterval;
      const originalClearInterval = webTimers.clearInterval;
      const intervalCallbacks = new Map<number, () => void>();
      let nextIntervalId = 1;

      webTimers.setInterval = ((handler: TimerHandler) => {
        const id = nextIntervalId;
        nextIntervalId += 1;
        if (typeof handler !== "function") {
          throw new Error("Expected heartbeat interval handler to be a function");
        }
        intervalCallbacks.set(id, () => {
          handler();
        });
        return id as ReturnType<Window["setInterval"]>;
      }) as Window["setInterval"];

      webTimers.clearInterval = ((id: number) => {
        intervalCallbacks.delete(id);
      }) as Window["clearInterval"];

      mockFetch([
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://sandbox.example.com",
          status: "running",
        }),
        jsonResponse({ ok: true }),
        jsonResponse({ ok: true }),
        textResponse("file-body"),
        jsonResponse({ ok: true }),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        heartbeatGraceMs: 0,
      });

      try {
        assertEquals(await sandbox.readFile("notes.txt"), "file-body");
        assertEquals(intervalCallbacks.size, 1);

        await sandbox.heartbeat();
        await sandbox.close();
        const callsAfterClose = fetchCalls.length;

        const heartbeatCalls = fetchCalls.filter((call) =>
          call.url === "https://api.test.com/sandboxes/sandbox-1/heartbeat"
        );

        assertEquals(heartbeatCalls.length, 3);
        assertEquals(fetchCalls.length, callsAfterClose);
        assertEquals(intervalCallbacks.size, 0);
      } finally {
        webTimers.setInterval = originalSetInterval;
        webTimers.clearInterval = originalClearInterval;
      }
    });

    it("retains always-on files after an initial heartbeat failure", async () => {
      mockFetch([
        jsonResponse({
          id: "persistent-workspace",
          endpoint: "https://sb.test",
          status: "running",
        }),
        textResponse("temporarily unavailable", 503),
        jsonResponse({
          id: "persistent-workspace",
          endpoint: "https://sb.test",
          status: "running",
        }),
        jsonResponse({ ok: true }),
        jsonResponse({ stdout: "same workspace", stderr: "", exit_code: 0 }),
      ]);
      const sandbox = Sandbox.createLazy({
        authToken: "token",
        apiUrl: "https://api.test.com",
        projectReference: "project",
        accessScope: "private",
        ttlMode: "always_on",
      });
      await assertRejects(() => sandbox.ensure(), Error, "Sandbox heartbeat failed");
      assertEquals(
        sandbox.id,
        "persistent-workspace",
        "retained identity stays available for recovery",
      );
      assertEquals((await sandbox.runCommand("pwd")).stdout, "same workspace");
      assertEquals(sandbox.id, "persistent-workspace");
      assertEquals(
        fetchCalls.filter((call) => call.init?.method === "POST" && call.url.endsWith("/sandboxes"))
          .length,
        1,
        "recovery must reconnect instead of creating a billable duplicate",
      );
      await sandbox.close();
      assertEquals(
        fetchCalls.some((call) => call.init?.method === "DELETE"),
        false,
        "a transient heartbeat failure must not delete persistent files",
      );
    });
    it("does not reconnect a retained workspace after its selected project changes", async () => {
      mockFetch([
        jsonResponse({ id: "workspace-1", endpoint: "https://sb1.test", status: "running" }),
        textResponse("temporarily unavailable", 503),
        jsonResponse({ id: "workspace-2", endpoint: "https://sb2.test", status: "running" }),
        jsonResponse({ ok: true }),
        jsonResponse({ stdout: "project-2", stderr: "", exit_code: 0 }),
      ]);
      let project = "project-1";
      const sandbox = Sandbox.createLazy({
        authToken: "token",
        apiUrl: "https://api.test.com",
        ttlMode: "always_on",
        accessScope: "private",
        getProjectId: () => project,
      });
      await assertRejects(() => sandbox.ensure(), Error, "Sandbox heartbeat failed");
      project = "project-2";
      try {
        assertEquals((await sandbox.runCommand("pwd")).stdout, "project-2");
        assertEquals(sandbox.id, "workspace-2");
        assertEquals(jsonBody(fetchCalls, 2), {
          access_scope: "private",
          ttl_mode: "always_on",
          project_reference: "project-2",
        });
        assertEquals(
          fetchCalls.some((call) =>
            call.url.endsWith("/workspace-1") && call.init?.method !== "POST"
          ),
          false,
        );
      } finally {
        await sandbox.close();
      }
    });
    it("does not create duplicate always-on workspaces during bootstrap retries", async () => {
      setEnv("KUBERNETES_SERVICE_HOST", "kubernetes.default.svc");
      mockTimers({ advanceTimeByMs: true });
      mockFetch([
        jsonResponse({
          id: "retained",
          endpoint: "https://123456.sandbox.veryfront.org",
          status: "running",
        }),
        textResponse("starting", 503),
        textResponse("starting", 503),
        textResponse("starting", 503),
      ]);
      const sandbox = Sandbox.createLazy({
        authToken: "token",
        apiUrl: "https://api.test.com",
        projectReference: "project",
        ttlMode: "always_on",
        startupTimeoutMs: 3,
        pollIntervalMs: 2,
        resolveRuntimeEndpoint: ({ endpoint }) =>
          resolveDefaultSandboxRuntimeEndpoint({ endpoint }),
      });
      await assertRejects(() => sandbox.ensure(), Error);
      await sandbox.close();
      assertEquals(
        fetchCalls.filter((call) => call.init?.method === "POST" && call.url.endsWith("/sandboxes"))
          .length,
        1,
      );
      assertEquals(fetchCalls.some((call) => call.init?.method === "DELETE"), false);
    });

    it("retries synchronous commands only after a connection refusal before dispatch", async () => {
      mockFetch([jsonResponse({ ok: true }), () => {
        throw new TypeError("fetch failed", {
          cause: { code: "ECONNREFUSED", syscall: "connect" },
        });
      }, jsonResponse({ stdout: "ok", stderr: "", exit_code: 0 })]);
      const sandbox = Sandbox.createLazy({
        sandboxId: "existing",
        sandboxEndpoint: "https://sb.test",
        authToken: "token",
        apiUrl: "https://api.test.com",
        execStartMaxAttempts: 2,
        execStartRetryDelayMs: 0,
      });
      try {
        assertEquals((await sandbox.runCommand("true")).stdout, "ok");
      } finally {
        await sandbox.close();
      }
      assertEquals(fetchCalls.filter((call) => call.url.endsWith("/commands/run")).length, 2);
    });
    it("does not replay synchronous commands after an uncertain server failure", async () => {
      mockFetch([jsonResponse({ ok: true }), textResponse("upstream failure", 503)]);
      const sandbox = Sandbox.createLazy({
        sandboxId: "existing",
        sandboxEndpoint: "https://sb.test",
        authToken: "token",
        apiUrl: "https://api.test.com",
        execStartMaxAttempts: 3,
        execStartRetryDelayMs: 0,
      });
      try {
        await assertRejects(
          () => sandbox.runCommand("create something"),
          Error,
          "Sandbox command failed",
        );
      } finally {
        await sandbox.close();
      }
      assertEquals(
        fetchCalls.filter((call) => call.url.endsWith("/commands/run")).length,
        1,
        "the command may already have run",
      );
    });

    for (const body of ["Sandbox not found", ""]) {
      it(`replaces an expired retained temporary workspace after ${body ? "a text" : "an empty"} 404 body`, async () => {
        mockFetch([
          jsonResponse({
            id: "expired-temporary",
            endpoint: "https://old.test",
            status: "running",
            workspace_storage: "ephemeral",
            ttl_mode: "default",
          }),
          jsonResponse({ ok: true }),
          textResponse(body, 404),
          jsonResponse({
            id: "replacement-temporary",
            endpoint: "https://new.test",
            status: "running",
            workspace_storage: "ephemeral",
            ttl_mode: "default",
          }),
          jsonResponse({ ok: true }),
        ]);
        const sandbox = Sandbox.createLazy({
          authToken: "token",
          apiUrl: "https://api.test.com",
          projectReference: "project",
          deleteOnClose: false,
        });

        await sandbox.ensure();
        await sandbox.close();
        assertEquals(sandbox.id, "expired-temporary");

        await sandbox.ensure();
        assertEquals(sandbox.id, "replacement-temporary");
        assertEquals(
          fetchCalls.filter((call) =>
            call.init?.method === "POST" && call.url.endsWith("/sandboxes")
          )
            .length,
          2,
        );
        assertEquals(
          fetchCalls.filter((call) => call.url.endsWith("/sandboxes/expired-temporary")).length,
          1,
        );
        await sandbox.close();
      });
    }

    it("keeps a retained temporary workspace cached after a transient reconnect failure", async () => {
      mockFetch([
        jsonResponse({
          id: "retained-temporary",
          endpoint: "https://old.test",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        jsonResponse({ ok: true }),
        textResponse("temporarily unavailable", 503),
        jsonResponse({
          id: "retained-temporary",
          endpoint: "https://old.test",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        jsonResponse({ ok: true }),
      ]);
      const sandbox = Sandbox.createLazy({
        authToken: "token",
        apiUrl: "https://api.test.com",
        projectReference: "project",
        deleteOnClose: false,
      });

      await sandbox.ensure();
      await sandbox.close();
      await assertRejects(() => sandbox.ensure(), Error, "Failed to get sandbox: 503");
      assertEquals(sandbox.id, "retained-temporary");

      await sandbox.ensure();
      assertEquals(sandbox.id, "retained-temporary");
      assertEquals(
        fetchCalls.filter((call) => call.init?.method === "POST" && call.url.endsWith("/sandboxes"))
          .length,
        1,
      );
      await sandbox.close();
    });

    it("keeps a retained temporary workspace cached after a reconnect heartbeat 404", async () => {
      mockFetch([
        jsonResponse({
          id: "retained-temporary",
          endpoint: "https://old.test",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        jsonResponse({ ok: true }),
        jsonResponse({
          id: "retained-temporary",
          endpoint: "https://old.test",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        textResponse("", 404),
        jsonResponse({
          id: "retained-temporary",
          endpoint: "https://old.test",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        jsonResponse({ ok: true }),
      ]);
      const sandbox = Sandbox.createLazy({
        authToken: "token",
        apiUrl: "https://api.test.com",
        projectReference: "project",
        deleteOnClose: false,
      });

      await sandbox.ensure();
      await sandbox.close();
      await assertRejects(() => sandbox.ensure(), Error, "Sandbox heartbeat failed: 404");
      assertEquals(sandbox.id, "retained-temporary");

      await sandbox.ensure();
      assertEquals(sandbox.id, "retained-temporary");
      assertEquals(
        fetchCalls.filter((call) => call.init?.method === "POST" && call.url.endsWith("/sandboxes"))
          .length,
        1,
      );
      await sandbox.close();
    });

    it("retains identity without silently replacing an inaccessible always-on workspace", async () => {
      mockFetch([
        jsonResponse({
          id: "persistent-workspace",
          endpoint: "https://sb.test",
          status: "running",
        }),
        textResponse("temporarily unavailable", 503),
        textResponse("Sandbox not found", 404),
      ]);
      const sandbox = Sandbox.createLazy({
        authToken: "token",
        apiUrl: "https://api.test.com",
        projectReference: "project",
        ttlMode: "always_on",
      });
      await assertRejects(() => sandbox.ensure(), Error, "Sandbox heartbeat failed");
      await assertRejects(() => sandbox.ensure(), Error, "Failed to get sandbox: 404");
      assertEquals(sandbox.id, "persistent-workspace");
      assertEquals(
        fetchCalls.filter((call) => call.url.endsWith("/sandboxes") && call.init?.method === "POST")
          .length,
        1,
        "404 can mean lost access and must not trigger another billed workspace",
      );
      await sandbox.close();
    });

    it("reconnects to the same always-on workspace after closing its lazy client", async () => {
      mockFetch([
        jsonResponse({
          id: "persistent-workspace",
          endpoint: "https://sb.test",
          status: "running",
        }),
        jsonResponse({ ok: true }),
        jsonResponse({
          id: "persistent-workspace",
          endpoint: "https://sb.test",
          status: "running",
        }),
        jsonResponse({ ok: true }),
      ]);
      const sandbox = Sandbox.createLazy({
        authToken: "token",
        apiUrl: "https://api.test.com",
        projectReference: "project",
        ttlMode: "always_on",
      });
      await sandbox.ensure();
      await sandbox.close();
      assertEquals(sandbox.id, "persistent-workspace");
      assertEquals(sandbox.isActive, false);
      await sandbox.ensure();
      assertEquals(sandbox.id, "persistent-workspace");
      await sandbox.close();
      assertEquals(
        fetchCalls.filter((call) => call.url.endsWith("/sandboxes") && call.init?.method === "POST")
          .length,
        1,
      );
      assertEquals(fetchCalls.some((call) => call.init?.method === "DELETE"), false);
    });

    it("allows synchronous command completion beyond the metadata request timeout", async () => {
      let commandSignal: AbortSignal | undefined;
      mockFetch([jsonResponse({ ok: true }), async (_input, init) => {
        commandSignal = init?.signal ?? undefined;
        await new Promise((resolve) => setTimeout(resolve, 20));
        assertEquals(
          commandSignal?.aborted,
          false,
          "command deadline must not use the short metadata timeout",
        );
        return jsonResponse({ stdout: "ok", stderr: "", exit_code: 0 });
      }]);
      const sandbox = Sandbox.createLazy({
        sandboxId: "existing",
        sandboxEndpoint: "https://sb.test",
        authToken: "token",
        apiUrl: "https://api.test.com",
        controlRequestTimeoutMs: 1,
      });
      try {
        assertEquals((await sandbox.runCommand("true", { timeoutSeconds: 1 })).exitCode, 0);
      } finally {
        await sandbox.close();
      }
    });

    for (const invalid of ["", "   "]) {
      it(`rejects active project selector ${JSON.stringify(invalid)} without deleting the workspace`, async () => {
        mockFetch([
          jsonResponse({
            id: "active-valid",
            endpoint: "https://sb.test",
            status: "running",
            workspace_storage: "ephemeral",
            ttl_mode: "default",
          }),
          jsonResponse({ ok: true }),
          commandResponse([{ type: "exit", exitCode: 0 }]),
          jsonResponse({ ok: true }),
        ]);
        let project = "valid-project";
        const sandbox = Sandbox.createLazy({
          authToken: "token",
          apiUrl: "https://api.test.com",
          getProjectId: () => project,
        });
        try {
          await sandbox.runCommand("true");
          const before = fetchCalls.length;
          project = invalid;
          await assertRejects(() => sandbox.runCommand("true"), Error);
          assertEquals(fetchCalls.length, before);
          assertEquals(sandbox.id, "active-valid");
        } finally {
          project = "valid-project";
          await sandbox.close();
        }
      });
    }

    it("restores retained cleanup protection after visiting an ephemeral project", async () => {
      const persistent = {
        id: "retained-a",
        endpoint: "https://a.test",
        status: "running",
        workspace_storage: "persistent",
        ttl_mode: "default",
      };
      mockFetch([
        jsonResponse(persistent),
        jsonResponse({ ok: true }),
        commandResponse([{ type: "exit", exitCode: 0 }]),
        jsonResponse({
          id: "temporary-b",
          endpoint: "https://b.test",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        jsonResponse({ ok: true }),
        commandResponse([{ type: "exit", exitCode: 0 }]),
        textResponse(""),
        jsonResponse(persistent),
        jsonResponse({ ok: true }),
        commandResponse([{ type: "exit", exitCode: 0 }]),
        textResponse(""),
      ]);
      let project = "a";
      const sandbox = Sandbox.createLazy({
        authToken: "token",
        apiUrl: "https://api.test.com",
        getProjectId: () => project,
      });
      await sandbox.runCommand("true");
      project = "b";
      await sandbox.runCommand("true");
      project = "a";
      await sandbox.runCommand("true");
      await sandbox.close();
      assertEquals(
        fetchCalls.filter((call) => call.init?.method === "DELETE").map((call) => call.url),
        ["https://api.test.com/sandboxes/temporary-b"],
      );
    });

    it("retains always-on workspaces when the selected project changes", async () => {
      mockFetch([
        jsonResponse({
          id: "workspace-1",
          endpoint: "https://sb1.test",
          status: "running",
          workspace_storage: "persistent",
          ttl_mode: "always_on",
        }),
        jsonResponse({ ok: true }),
        commandResponse([{ type: "exit", exitCode: 0 }]),
        jsonResponse({
          id: "workspace-2",
          endpoint: "https://sb2.test",
          status: "running",
          workspace_storage: "persistent",
          ttl_mode: "always_on",
        }),
        jsonResponse({ ok: true }),
        commandResponse([{ type: "exit", exitCode: 0 }]),
        jsonResponse({
          id: "workspace-1",
          endpoint: "https://sb1.test",
          status: "running",
          workspace_storage: "persistent",
          ttl_mode: "always_on",
        }),
        jsonResponse({ ok: true }),
        commandResponse([{ type: "stdout", data: "retained" }, { type: "exit", exitCode: 0 }]),
      ]);
      let project = "project-1";
      const sandbox = Sandbox.createLazy({
        authToken: "token",
        apiUrl: "https://api.test.com",
        accessScope: "private",
        ttlMode: "always_on",
        getProjectId: () => project,
      });
      try {
        await sandbox.runCommand("true");
        project = "project-2";
        await sandbox.runCommand("true");
        assertEquals(sandbox.id, "workspace-2");
        project = "project-1";
        assertEquals((await sandbox.runCommand("pwd")).stdout, "retained");
        assertEquals(sandbox.id, "workspace-1");
        assertEquals(
          fetchCalls.filter((call) =>
            call.init?.method === "POST" && call.url.endsWith("/sandboxes")
          ).length,
          2,
        );
      } finally {
        await sandbox.close();
      }
      assertEquals(
        fetchCalls.some((call) => call.init?.method === "DELETE"),
        false,
        "changing project must retain persistent workspaces",
      );
      assertEquals(jsonBody(fetchCalls, 0), {
        access_scope: "private",
        ttl_mode: "always_on",
        project_reference: "project-1",
      });
      assertEquals(jsonBody(fetchCalls, 3), {
        access_scope: "private",
        ttl_mode: "always_on",
        project_reference: "project-2",
      });
    });

    it("uses sandbox project scope without forwarding project context with commands", async () => {
      mockFetch([
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://sandbox.example.com",
          status: "running",
        }),
        jsonResponse({ ok: true }),
        commandResponse([
          { type: "stdout", data: "ok\n" },
          { type: "exit", exitCode: 0 },
        ]),
        jsonResponse({
          command_id: "command-1",
          command: "echo test",
          status: "completed",
          exit_code: 0,
          signal: null,
          started_at: "2026-01-01T00:00:00Z",
          finished_at: "2026-01-01T00:00:01Z",
          heartbeat_status: "disabled",
          last_heartbeat_at: null,
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
        }),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        getProjectId: () => "project-123",
      });

      try {
        await sandbox.runCommand("echo ok");
        await sandbox.startBackgroundCommand("npm test");

        assertEquals(jsonBody(fetchCalls, 2), {
          command: "echo ok",
        });
        assertEquals(jsonBody(fetchCalls, 3), {
          command: "npm test",
        });
      } finally {
        await sandbox.close();
      }
    });

    it("uses the lazy runtime endpoint resolver for exec and async commands", async () => {
      mockFetch([
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://sandbox-1.example.com",
          status: "running",
        }),
        jsonResponse({ ok: true }),
        ndjsonResponse([
          { type: "stdout", data: "ok\n" },
          { type: "exit", exitCode: 0 },
        ]),
        jsonResponse({
          command_id: "command-1",
          command: "echo test",
          status: "completed",
          exit_code: 0,
          signal: null,
          started_at: "2026-01-01T00:00:00Z",
          finished_at: "2026-01-01T00:00:01Z",
          heartbeat_status: "disabled",
          last_heartbeat_at: null,
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
        }),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        resolveRuntimeEndpoint: ({ sandboxId }) =>
          `http://sandbox.veryfront-sandbox-${sandboxId}.svc.cluster.local/`,
      });

      try {
        await sandbox.runCommand("echo ok");
        await sandbox.startBackgroundCommand("npm test");

        assertEquals(
          fetchCalls[2]!.url,
          "http://sandbox.veryfront-sandbox-sandbox-1.svc.cluster.local/exec",
        );
        assertEquals(
          fetchCalls[3]!.url,
          "http://sandbox.veryfront-sandbox-sandbox-1.svc.cluster.local/exec/commands",
        );
      } finally {
        await sandbox.close();
      }
    });

    it("keeps proxy routing when the runtime endpoint resolver only changes trailing slashes", async () => {
      mockFetch([
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://sandbox-1.example.com",
          status: "running",
        }),
        jsonResponse({ ok: true }),
        commandResponse([
          { type: "stdout", data: "ok\n" },
          { type: "exit", exitCode: 0 },
        ]),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        resolveRuntimeEndpoint: ({ endpoint }) => `${endpoint}/`,
      });

      try {
        await sandbox.runCommand("echo ok");

        assertEquals(
          fetchCalls[2]!.url,
          "https://api.test.com/sandboxes/sandbox-1/commands/run",
        );
      } finally {
        await sandbox.close();
      }
    });

    it("lets the API own the default proxy command deadline", async () => {
      setEnv("KUBERNETES_SERVICE_HOST", "kubernetes.default.svc");
      mockFetch([
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://3912734599.sandbox.veryfront.org",
          status: "running",
        }),
        jsonResponse({ ok: true }),
        commandResponse([{ type: "exit", exitCode: 0 }]),
        jsonResponse({ ok: true }),
      ]);
      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
      });
      try {
        await sandbox.runCommand("true");
        assertEquals(fetchCalls[2]!.init?.signal instanceof AbortSignal, true);
        assertEquals(
          (jsonBody(fetchCalls, 2) as Record<string, unknown>).timeout_seconds,
          undefined,
        );
      } finally {
        await sandbox.close();
      }
    });

    it("uses API proxy routes for default Kubernetes data-plane calls", async () => {
      setEnv("KUBERNETES_SERVICE_HOST", "kubernetes.default.svc");
      mockFetch([
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://3912734599.sandbox.veryfront.org",
          status: "running",
        }),
        jsonResponse({ ok: true }),
        commandResponse([
          { type: "stdout", data: "ok\n" },
          { type: "exit", exitCode: 0 },
        ]),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
      });

      try {
        assertEquals(await sandbox.runCommand("echo ok"), {
          stdout: "ok\n",
          stderr: "",
          exitCode: 0,
        });

        assertEquals(fetchCalls.map((call) => call.url), [
          "https://api.test.com/sandboxes",
          "https://api.test.com/sandboxes/sandbox-1/heartbeat",
          "https://api.test.com/sandboxes/sandbox-1/commands/run",
        ]);
      } finally {
        await sandbox.close();
      }
    });

    it("waits for explicit runtime endpoint readiness even when the session is already running and preserves a workspace warning", async () => {
      setEnv("KUBERNETES_SERVICE_HOST", "kubernetes.default.svc");
      mockTimers({ advanceTimeByMs: true });
      mockFetch([
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://3912734599.sandbox.veryfront.org",
          status: "running",
        }),
        (input) => {
          const url = String(input);
          assertStringIncludes(url, "/readyz");
          throw new TypeError("fetch failed");
        },
        jsonResponse({ status: "ok" }),
        jsonResponse({ ok: true }),
        ndjsonResponse([
          { type: "stdout", data: "ok\n" },
          { type: "exit", exitCode: 0, workspace_warning: "Workspace disk: 87% used" },
        ]),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        execStartRetryDelayMs: 1,
        resolveRuntimeEndpoint: ({ endpoint }) =>
          resolveDefaultSandboxRuntimeEndpoint({ endpoint }),
      });

      try {
        assertEquals(await sandbox.runCommand("echo ok"), {
          stdout: "ok\n",
          stderr: "",
          exitCode: 0,
          workspaceWarning: "Workspace disk: 87% used",
        });

        assertEquals(fetchCalls.map((call) => call.url), [
          "https://api.test.com/sandboxes",
          "http://sandbox.veryfront-sandbox-3912734599.svc.cluster.local/readyz",
          "http://sandbox.veryfront-sandbox-3912734599.svc.cluster.local/readyz",
          "https://api.test.com/sandboxes/sandbox-1/heartbeat",
          "http://sandbox.veryfront-sandbox-3912734599.svc.cluster.local/exec",
        ]);
      } finally {
        await sandbox.close();
      }
    });

    it("reprovisions SDK-created sessions when the explicit runtime endpoint never becomes ready", async () => {
      setEnv("KUBERNETES_SERVICE_HOST", "kubernetes.default.svc");
      mockTimers({ advanceTimeByMs: true });
      mockFetch([
        jsonResponse({
          id: "stale",
          endpoint: "https://2826936518.sandbox.veryfront.org",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        () => {
          throw new TypeError("fetch failed");
        },
        () => {
          throw new TypeError("fetch failed");
        },
        jsonResponse({ ok: true }),
        jsonResponse({
          id: "fresh",
          endpoint: "https://1373820032.sandbox.veryfront.org",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        jsonResponse({ status: "ok" }),
        jsonResponse({ ok: true }),
        ndjsonResponse([
          { type: "stdout", data: "ok\n" },
          { type: "exit", exitCode: 0 },
        ]),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        startupTimeoutMs: 3,
        pollIntervalMs: 2,
        controlRequestTimeoutMs: 0,
        resolveRuntimeEndpoint: ({ endpoint }) =>
          resolveDefaultSandboxRuntimeEndpoint({ endpoint }),
      });

      try {
        assertEquals(await sandbox.runCommand("echo ok"), {
          stdout: "ok\n",
          stderr: "",
          exitCode: 0,
        });

        assertEquals(fetchCalls.map((call) => call.url), [
          "https://api.test.com/sandboxes",
          "http://sandbox.veryfront-sandbox-2826936518.svc.cluster.local/readyz",
          "http://sandbox.veryfront-sandbox-2826936518.svc.cluster.local/readyz",
          "https://api.test.com/sandboxes/stale",
          "https://api.test.com/sandboxes/stale",
          "https://api.test.com/sandboxes",
          "http://sandbox.veryfront-sandbox-1373820032.svc.cluster.local/readyz",
          "https://api.test.com/sandboxes/fresh/heartbeat",
          "http://sandbox.veryfront-sandbox-1373820032.svc.cluster.local/exec",
        ]);
        assertEquals(fetchCalls[3]!.init?.method, "GET");
        assertEquals(fetchCalls[4]!.init?.method, "DELETE");
      } finally {
        await sandbox.close();
      }
    });

    it("bounds a stalled synchronous proxy request when command options are omitted", async () => {
      using time = new FakeTime();
      let reportStarted!: () => void;
      const started = new Promise<void>((resolve) => reportStarted = resolve);
      let release!: (response: Response) => void;
      let signal: AbortSignal | null | undefined;
      mockFetch([
        jsonResponse({
          id: "sync-deadline",
          endpoint: "https://sb.test",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        jsonResponse({ ok: true }),
        (_input, init) =>
          new Promise<Response>((resolve, reject) => {
            release = resolve;
            signal = init?.signal;
            signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")), { once: true });
            reportStarted();
          }),
        jsonResponse({ ok: true }),
      ]);
      const sandbox = new LazySandbox({
        authToken: "token",
        apiUrl: "https://api.test.com",
        heartbeatIntervalMs: 120_000,
      });
      const execution = sandbox.runCommand("echo bounded");
      try {
        await started;
        assertEquals(signal instanceof AbortSignal, true);
        time.tick(61_000);
        await assertRejects(() => execution, Error);
        assertEquals(signal?.aborted, true);
        assertEquals(fetchCalls.filter((call) => call.url.endsWith("/commands/run")).length, 1);
      } finally {
        release(jsonResponse({ stdout: "", stderr: "", exit_code: 0 }));
        await execution.catch(() => {});
        await sandbox.close();
      }
    });

    it("cancels a stalled synchronous proxy request with the caller signal", async () => {
      const controller = new AbortController();
      let reportStarted!: () => void;
      const started = new Promise<void>((resolve) => reportStarted = resolve);
      mockFetch([
        jsonResponse({
          id: "sync-cancel",
          endpoint: "https://sb.test",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        jsonResponse({ ok: true }),
        (_input, init) =>
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason),
              { once: true },
            );
            reportStarted();
          }),
        jsonResponse({ ok: true }),
      ]);
      const sandbox = new LazySandbox({
        authToken: "token",
        apiUrl: "https://api.test.com",
        heartbeatIntervalMs: 120_000,
      });
      try {
        const execution = sandbox.runCommand("echo cancel", { signal: controller.signal });
        await started;
        controller.abort(new Error("caller cancelled"));
        await assertRejects(() => execution, Error);
      } finally {
        await sandbox.close();
      }
    });

    it("cancels a command while shared lazy bootstrap remains pending", async () => {
      const controller = new AbortController();
      let reportStarted!: () => void;
      const started = new Promise<void>((resolve) => reportStarted = resolve);
      let releaseCreate!: (response: Response) => void;
      mockFetch([
        () =>
          new Promise<Response>((resolve) => {
            releaseCreate = resolve;
            reportStarted();
          }),
        jsonResponse({ ok: true }),
        jsonResponse({ ok: true }),
      ]);
      const sandbox = new LazySandbox({
        authToken: "token",
        apiUrl: "https://api.test.com",
        heartbeatIntervalMs: 120_000,
      });
      const execution = sandbox.runCommand("echo cancel", { signal: controller.signal });
      await started;
      controller.abort(new Error("caller cancelled"));
      await assertRejects(() => execution, Error, "caller cancelled");

      releaseCreate(jsonResponse({
        id: "bootstrap-after-cancel",
        endpoint: "https://sb.test",
        status: "running",
        workspace_storage: "ephemeral",
        ttl_mode: "default",
      }));
      await sandbox.close();
      assertEquals(
        fetchCalls.some((call) => call.url.endsWith("/commands/run")),
        false,
      );
    });

    it("does not provision for a command whose caller signal is already aborted", async () => {
      mockFetch([]);
      const controller = new AbortController();
      controller.abort(new Error("already cancelled"));
      const sandbox = new LazySandbox({
        authToken: "token",
        apiUrl: "https://api.test.com",
      });

      await assertRejects(
        () => sandbox.runCommand("echo never", { signal: controller.signal }),
        Error,
        "already cancelled",
      );
      assertEquals(fetchCalls.length, 0);
    });

    it("retries failed bootstrap cleanup before allocating another workspace", async () => {
      mockFetch([
        jsonResponse({
          id: "bootstrap-owned",
          endpoint: "https://sb.test",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        textResponse("heartbeat failed", 503),
        textResponse("delete failed", 503),
        textResponse("delete failed", 503),
        textResponse("delete failed", 503),
        jsonResponse({ ok: true }),
      ]);
      const sandbox = new LazySandbox({ authToken: "token", apiUrl: "https://api.test.com" });
      try {
        await assertRejects(() => sandbox.ensure(), Error);
        assertEquals(sandbox.id, "bootstrap-owned");
        await assertRejects(() => sandbox.ensure(), Error);
        assertEquals(sandbox.id, "bootstrap-owned");
        assertEquals(
          fetchCalls.filter((call) =>
            call.init?.method === "POST" && call.url.endsWith("/sandboxes")
          ).length,
          1,
        );
      } finally {
        mockFetch([jsonResponse({ ok: true })]);
        await sandbox.close();
      }
    });

    for (const lostResponse of [false, true]) {
      it(`recovers lazy cleanup when its temporary workspace is unavailable, lostResponse=${lostResponse}`, async () => {
        mockFetch([
          jsonResponse({
            id: "unavailable-old",
            endpoint: "https://sb.test",
            status: "running",
            workspace_storage: "ephemeral",
            ttl_mode: "default",
          }),
          jsonResponse({ ok: true }),
          ...(lostResponse
            ? [() => {
              throw new TypeError("delete response lost");
            }]
            : []),
          textResponse("Sandbox not found", 404),
          jsonResponse({
            id: "replacement",
            endpoint: "https://new.test",
            status: "running",
            workspace_storage: "ephemeral",
            ttl_mode: "default",
          }),
          jsonResponse({ ok: true }),
        ]);
        const sandbox = Sandbox.createLazy({ authToken: "token", apiUrl: "https://api.test.com" });
        try {
          await sandbox.ensure();
          if (lostResponse) {
            await assertRejects(() => sandbox.close(), Error);
            assertEquals(sandbox.id, "unavailable-old");
          }
          await sandbox.close();
          assertEquals(sandbox.id, null);
          await sandbox.ensure();
          assertEquals(sandbox.id, "replacement");
          assertEquals(
            fetchCalls.filter((call) =>
              call.init?.method === "POST" && call.url.endsWith("/sandboxes")
            ).length,
            2,
          );
        } finally {
          mockFetch([jsonResponse({ ok: true })]);
          await sandbox.close();
        }
      });
    }

    it("times out stalled lazy background-command control requests", async () => {
      let capturedSignal: AbortSignal | undefined;

      mockFetch([
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://sandbox-1.example.com",
          status: "running",
        }),
        jsonResponse({ ok: true }),
        (_input, init) =>
          new Promise<Response>((_, reject) => {
            capturedSignal = init?.signal instanceof AbortSignal ? init.signal : undefined;
            capturedSignal?.addEventListener(
              "abort",
              () => reject(new DOMException("The operation was aborted.", "AbortError")),
              { once: true },
            );
          }),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        controlRequestTimeoutMs: 1,
      });

      try {
        await assertRejects(
          () => sandbox.startBackgroundCommand("npm test"),
          Error,
        );
        assertEquals(capturedSignal?.aborted, true);
        assertEquals(fetchCalls[2]!.init?.signal instanceof AbortSignal, true);
      } finally {
        await sandbox.close();
      }
    });

    it("cancels a stalled lazy background-command request with the caller signal", async () => {
      const controller = new AbortController();
      let reportStarted!: () => void;
      const started = new Promise<void>((resolve) => reportStarted = resolve);
      mockFetch([
        jsonResponse({
          id: "background-cancel",
          endpoint: "https://sandbox-1.example.com",
          status: "running",
        }),
        jsonResponse({ ok: true }),
        (_input, init) =>
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason),
              { once: true },
            );
            reportStarted();
          }),
        jsonResponse({ ok: true }),
      ]);
      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
      });
      try {
        const execution = sandbox.startBackgroundCommand("npm test", {
          signal: controller.signal,
        });
        await started;
        controller.abort(new Error("caller cancelled"));
        await assertRejects(() => execution, Error);
      } finally {
        await sandbox.close();
      }
    });

    it("retries retryable lazy exec transport failures before streaming starts", async () => {
      mockFetch([
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://sandbox-1.example.com",
          status: "running",
        }),
        jsonResponse({ ok: true }),
        () => {
          throw new TypeError("fetch failed", {
            cause: { code: "ECONNREFUSED", syscall: "connect" },
          });
        },
        ndjsonResponse([
          { type: "stdout", data: "ok\n" },
          { type: "exit", exitCode: 0 },
        ]),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        execStartRetryDelayMs: 0,
        execStartTimeoutMs: 15_000,
      });

      try {
        const events = await Array.fromAsync(sandbox.streamCommand("echo ok"));
        const result = {
          stdout: events.filter((event) => event.type === "stdout").map((event) => event.data ?? "")
            .join(""),
        };
        assertEquals(result.stdout, "ok\n");
        assertEquals(
          fetchCalls[2]!.url,
          "https://api.test.com/sandboxes/sandbox-1/commands/stream",
        );
        assertEquals(
          fetchCalls[3]!.url,
          "https://api.test.com/sandboxes/sandbox-1/commands/stream",
        );
        assertEquals(fetchCalls[2]!.init?.signal instanceof AbortSignal, true);
      } finally {
        await sandbox.close();
      }
    });

    it("cancels the lazy response body when stream iteration stops early", async () => {
      let cancelCalled = false;
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('{"type":"stdout","data":"first\\n"}\n'));
        },
        cancel() {
          cancelCalled = true;
        },
      });

      mockFetch([
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://sandbox-1.example.com",
          status: "running",
        }),
        jsonResponse({ ok: true }),
        new Response(stream, { status: 200 }),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        resolveRuntimeEndpoint: ({ endpoint }) =>
          resolveDefaultSandboxRuntimeEndpoint({ endpoint }),
      });

      try {
        const iterator = sandbox.streamCommand("echo ok");
        const first = await iterator.next();

        assertEquals(first.done, false);
        assertEquals(first.value?.type, "stdout");

        await iterator.return(undefined);

        assertEquals(cancelCalled, true);
        assertEquals(
          fetchCalls[2]!.url,
          "https://api.test.com/sandboxes/sandbox-1/commands/stream",
        );
      } finally {
        await sandbox.close();
      }
    });

    it("flushes the decoder after the lazy command stream completes", async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('{"type":"exit","exitCode":0}'));
          controller.close();
        },
      });

      mockFetch([
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://sandbox-1.example.com",
          status: "running",
        }),
        jsonResponse({ ok: true }),
        new Response(stream, { status: 200 }),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        resolveRuntimeEndpoint: ({ endpoint }) =>
          resolveDefaultSandboxRuntimeEndpoint({ endpoint }),
      });

      try {
        const events: CommandStreamEvent[] = [];
        const flushCount = await countTextDecoderFlushes(async () => {
          for await (const event of sandbox.streamCommand("echo ok")) {
            events.push(event);
          }
        });

        assertEquals(flushCount, 1);
        assertEquals(events, [{ type: "exit", exitCode: 0 }]);
      } finally {
        await sandbox.close();
      }
    });

    it("reprovisions after exec failures when the completed creation signal is aborted", async () => {
      const creation = new AbortController();
      const connectionRefusedError = () =>
        new TypeError("fetch failed", { cause: { code: "ECONNREFUSED", syscall: "connect" } });

      mockFetch([
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://1111111111.sandbox.example.com",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        jsonResponse({ ok: true }),
        () => {
          throw connectionRefusedError();
        },
        () => {
          throw connectionRefusedError();
        },
        () => {
          throw connectionRefusedError();
        },
        jsonResponse({ ok: true }),
        jsonResponse({
          id: "sandbox-2",
          endpoint: "https://2222222222.sandbox.example.com",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        jsonResponse({ ok: true }),
        ndjsonResponse([
          { type: "stdout", data: "ok\n" },
          { type: "exit", exitCode: 0 },
        ]),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        execStartRetryDelayMs: 0,
        signal: creation.signal,
        resolveRuntimeEndpoint: ({ sandboxId }) =>
          `http://sandbox.veryfront-sandbox-${sandboxId}.svc.cluster.local`,
      });

      try {
        await sandbox.ensure();
        creation.abort(new Error("creation phase completed"));
        const result = await sandbox.runCommand("echo ok");
        assertEquals(result.stdout, "ok\n");
        assertEquals(
          fetchCalls.filter((call) =>
            call.url === "http://sandbox.veryfront-sandbox-sandbox-1.svc.cluster.local/exec"
          ).length,
          3,
        );
        assertEquals(
          fetchCalls.some((call) =>
            call.url === "https://api.test.com/sandboxes/sandbox-1" &&
            call.init?.method === "DELETE"
          ),
          true,
        );
        assertEquals(
          fetchCalls.some((call) =>
            call.url === "http://sandbox.veryfront-sandbox-sandbox-2.svc.cluster.local/exec"
          ),
          true,
        );
      } finally {
        await sandbox.close();
      }
    });

    it("cancels a command while failed-exec reprovision cleanup remains pending", async () => {
      const connectionRefusedError = () =>
        new TypeError("fetch failed", { cause: { code: "ECONNREFUSED", syscall: "connect" } });
      const controller = new AbortController();
      let reportDeleteStarted!: () => void;
      const deleteStarted = new Promise<void>((resolve) => reportDeleteStarted = resolve);
      let releaseDelete!: (response: Response) => void;
      mockFetch([
        jsonResponse({
          id: "sandbox-cancel-reprovision",
          endpoint: "https://1111111111.sandbox.example.com",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        jsonResponse({ ok: true }),
        () => {
          throw connectionRefusedError();
        },
        () => {
          throw connectionRefusedError();
        },
        () => {
          throw connectionRefusedError();
        },
        () =>
          new Promise<Response>((resolve) => {
            releaseDelete = resolve;
            reportDeleteStarted();
          }),
        jsonResponse({ ok: true }),
      ]);
      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        execStartRetryDelayMs: 0,
        resolveRuntimeEndpoint: ({ sandboxId }) =>
          `http://sandbox.veryfront-sandbox-${sandboxId}.svc.cluster.local`,
      });
      const execution = Array.fromAsync(
        sandbox.streamCommand("echo cancel", { signal: controller.signal }),
      );
      await deleteStarted;
      controller.abort(new Error("caller cancelled"));
      await assertRejects(() => execution, Error, "caller cancelled");

      releaseDelete(jsonResponse({ ok: true }));
      await Promise.resolve();
      await Promise.resolve();
      assertEquals(
        fetchCalls.filter((call) => call.init?.method === "POST" && call.url.endsWith("/sandboxes"))
          .length,
        1,
      );
      await sandbox.close();
    });

    it("keeps client heartbeats active while proxy-routed async commands run", async () => {
      const originalSetInterval = webTimers.setInterval;
      const originalClearInterval = webTimers.clearInterval;
      const intervalCallbacks = new Map<number, () => void>();
      let nextIntervalId = 1;

      webTimers.setInterval = ((handler: TimerHandler) => {
        const id = nextIntervalId;
        nextIntervalId += 1;
        if (typeof handler !== "function") {
          throw new Error("Expected heartbeat interval handler to be a function");
        }
        intervalCallbacks.set(id, () => {
          handler();
        });
        return id as ReturnType<Window["setInterval"]>;
      }) as Window["setInterval"];

      webTimers.clearInterval = ((id: number) => {
        intervalCallbacks.delete(id);
      }) as Window["clearInterval"];

      mockFetch([
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://sandbox-1.example.com",
          status: "running",
        }),
        jsonResponse({ ok: true }),
        jsonResponse({
          command_id: "command-1",
          command: "echo test",
          status: "running",
          exit_code: null,
          signal: null,
          started_at: "2026-01-01T00:00:00Z",
          finished_at: null,
          heartbeat_status: "disabled",
          last_heartbeat_at: null,
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
        }),
        jsonResponse({
          command_id: "command-1",
          command: "echo test",
          status: "completed",
          exit_code: 0,
          signal: null,
          started_at: "2026-01-01T00:00:00Z",
          finished_at: "2026-01-01T00:01:00Z",
          heartbeat_status: "healthy",
          last_heartbeat_at: "2026-01-01T00:00:30Z",
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
          stdout: "done\n",
          stderr: "",
          stdout_truncated: false,
          stderr_truncated: false,
        }),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        resolveRuntimeEndpoint: ({ endpoint }) =>
          resolveDefaultSandboxRuntimeEndpoint({ endpoint }),
      });

      try {
        const command = await sandbox.startBackgroundCommand("npm test");
        assertEquals(command.status, "running");
        assertEquals(intervalCallbacks.size, 1);

        const output = await sandbox.getBackgroundCommandOutput("command-1");
        assertEquals(output.status, "completed");
        assertEquals(output.stdout, "done\n");
        assertEquals(intervalCallbacks.size, 1);
        assertEquals(
          fetchCalls.some((call) =>
            call.url === "https://api.test.com/sandboxes/sandbox-1/commands/command-1/output"
          ),
          true,
        );
      } finally {
        await sandbox.close();
        webTimers.setInterval = originalSetInterval;
        webTimers.clearInterval = originalClearInterval;
      }
    });

    it("pauses client heartbeats while internal-routed async commands run", async () => {
      setEnv("KUBERNETES_SERVICE_HOST", "kubernetes.default.svc");
      const originalSetInterval = webTimers.setInterval;
      const originalClearInterval = webTimers.clearInterval;
      const intervalCallbacks = new Map<number, () => void>();
      let nextIntervalId = 1;

      webTimers.setInterval = ((handler: TimerHandler) => {
        const id = nextIntervalId;
        nextIntervalId += 1;
        if (typeof handler !== "function") {
          throw new Error("Expected heartbeat interval handler to be a function");
        }
        intervalCallbacks.set(id, () => {
          handler();
        });
        return id as ReturnType<Window["setInterval"]>;
      }) as Window["setInterval"];

      webTimers.clearInterval = ((id: number) => {
        intervalCallbacks.delete(id);
      }) as Window["clearInterval"];

      mockFetch([
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://sandbox-1.sandbox.veryfront.org",
          status: "running",
        }),
        jsonResponse({ status: "ok" }),
        jsonResponse({ ok: true }),
        jsonResponse({
          command_id: "command-1",
          command: "echo test",
          status: "running",
          exit_code: null,
          signal: null,
          started_at: "2026-01-01T00:00:00Z",
          finished_at: null,
          heartbeat_status: "healthy",
          last_heartbeat_at: "2026-01-01T00:00:30Z",
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
        }),
        jsonResponse({
          command_id: "command-1",
          command: "echo test",
          status: "completed",
          exit_code: 0,
          signal: null,
          started_at: "2026-01-01T00:00:00Z",
          finished_at: "2026-01-01T00:01:00Z",
          heartbeat_status: "healthy",
          last_heartbeat_at: "2026-01-01T00:00:30Z",
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
          stdout: "done\n",
          stderr: "",
          stdout_truncated: false,
          stderr_truncated: false,
        }),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        resolveRuntimeEndpoint: ({ endpoint }) =>
          resolveDefaultSandboxRuntimeEndpoint({ endpoint }),
      });

      try {
        const command = await sandbox.startBackgroundCommand("npm test");
        assertEquals(command.status, "running");
        assertEquals(intervalCallbacks.size, 0);

        const output = await sandbox.getBackgroundCommandOutput("command-1");
        assertEquals(output.status, "completed");
        assertEquals(output.stdout, "done\n");
        assertEquals(intervalCallbacks.size, 1);
        assertEquals(
          fetchCalls.some((call) =>
            call.url ===
              "http://sandbox.veryfront-sandbox-sandbox-1.svc.cluster.local/exec/commands/command-1/output"
          ),
          true,
        );
      } finally {
        await sandbox.close();
        webTimers.setInterval = originalSetInterval;
        webTimers.clearInterval = originalClearInterval;
      }
    });

    it("preserves the current session when a heartbeat fails while internal async commands are active", async () => {
      setEnv("KUBERNETES_SERVICE_HOST", "kubernetes.default.svc");
      mockFetch([
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://sandbox-1.sandbox.veryfront.org",
          status: "running",
        }),
        jsonResponse({ status: "ok" }),
        jsonResponse({ ok: true }),
        jsonResponse({
          id: "command-1",
          command: "echo test",
          status: "running",
          exit_code: null,
          signal: null,
          started_at: "2026-01-01T00:00:00Z",
          finished_at: null,
          heartbeat_status: "disabled",
          last_heartbeat_at: null,
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
        }),
        textResponse("upstream timeout", 503),
        jsonResponse({
          id: "command-1",
          command: "echo test",
          status: "completed",
          exit_code: 0,
          signal: null,
          started_at: "2026-01-01T00:00:00Z",
          finished_at: "2026-01-01T00:01:00Z",
          heartbeat_status: "healthy",
          last_heartbeat_at: "2026-01-01T00:00:30Z",
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
          stdout: "done\n",
          stderr: "",
          stdout_truncated: true,
          stderr_truncated: false,
        }),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        resolveRuntimeEndpoint: ({ endpoint }) =>
          resolveDefaultSandboxRuntimeEndpoint({ endpoint }),
      });

      try {
        await sandbox.startBackgroundCommand("npm test");

        const heartbeatError = await assertRejects(
          () => sandbox.heartbeat(true),
          Error,
          "Sandbox heartbeat failed: 503",
        );
        assertEquals((heartbeatError as VeryfrontError).status, 503);

        assertEquals(sandbox.isActive, true);
        const output = await sandbox.getBackgroundCommandOutput("command-1");
        assertEquals(output.status, "completed");
        assertEquals(output.id, "command-1");
        assertEquals(output.stdoutTruncated, true, "runtime truncation must not be lost");
        assertEquals(
          fetchCalls.some((call) =>
            call.url ===
              "http://sandbox.veryfront-sandbox-sandbox-1.svc.cluster.local/exec/commands/command-1/output"
          ),
          true,
        );
      } finally {
        await sandbox.close();
      }
    });

    it("preserves the proxy session when a heartbeat fails while a background command is pending", async () => {
      mockFetch([
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://sandbox-1.example.com",
          status: "running",
        }),
        jsonResponse({ ok: true }),
        jsonResponse({
          command_id: "command-1",
          command: "echo test",
          status: "pending",
          exit_code: null,
          signal: null,
          started_at: "2026-01-01T00:00:00Z",
          finished_at: null,
          heartbeat_status: "disabled",
          last_heartbeat_at: null,
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
        }),
        textResponse("upstream timeout", 503),
        jsonResponse({
          command_id: "command-1",
          command: "echo test",
          status: "completed",
          exit_code: 0,
          signal: null,
          started_at: "2026-01-01T00:00:00Z",
          finished_at: "2026-01-01T00:01:00Z",
          heartbeat_status: "healthy",
          last_heartbeat_at: "2026-01-01T00:00:30Z",
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
          stdout: "done\n",
          stderr: "",
          stdout_truncated: false,
          stderr_truncated: false,
        }),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        resolveRuntimeEndpoint: ({ endpoint }) =>
          resolveDefaultSandboxRuntimeEndpoint({ endpoint }),
      });

      try {
        await sandbox.startBackgroundCommand("npm test");

        const heartbeatError = await assertRejects(
          () => sandbox.heartbeat(true),
          Error,
          "Sandbox heartbeat failed: 503",
        );
        assertEquals((heartbeatError as VeryfrontError).status, 503);

        assertEquals(sandbox.isActive, true);
        const output = await sandbox.getBackgroundCommandOutput("command-1");
        assertEquals(output.status, "completed");
        assertEquals(output.stdout, "done\n");
        assertEquals(
          fetchCalls.some((call) =>
            call.url ===
              "https://api.test.com/sandboxes/sandbox-1/commands/command-1/output"
          ),
          true,
        );
        assertEquals(
          fetchCalls.some((call) =>
            call.url === "https://api.test.com/sandboxes/sandbox-1" &&
            call.init?.method === "DELETE"
          ),
          false,
        );
      } finally {
        await sandbox.close();
      }
    });

    it("attaches to a configured existing sandbox without deleting it on close", async () => {
      mockFetch([
        jsonResponse({
          id: "existing-1",
          endpoint: "https://existing.example.com",
          status: "running",
        }),
        jsonResponse({ ok: true }),
        commandResponse([
          { type: "stdout", data: "ok\n" },
          { type: "exit", exitCode: 0 },
        ]),
      ]);

      const sandbox = Sandbox.createLazy({
        sandboxId: "existing-1",
        authToken: "token",
        apiUrl: "https://api.test.com",
      });

      assertEquals(await sandbox.runCommand("echo ok"), {
        stdout: "ok\n",
        stderr: "",
        exitCode: 0,
      });
      await sandbox.close();

      assertEquals(fetchCalls.map((call) => [call.url, call.init?.method ?? "GET"]), [
        ["https://api.test.com/sandboxes/existing-1", "GET"],
        ["https://api.test.com/sandboxes/existing-1/heartbeat", "POST"],
        ["https://api.test.com/sandboxes/existing-1/commands/run", "POST"],
      ]);
    });

    it("uses API proxy routes for untracked lazy background command lookups", async () => {
      mockFetch([
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://sandbox-1.example.com",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        jsonResponse({ ok: true }),
        jsonResponse({
          command_id: "command-1",
          command: "echo test",
          status: "running",
          exit_code: null,
          signal: null,
          started_at: "2026-01-01T00:00:00Z",
          finished_at: null,
          heartbeat_status: "healthy",
          last_heartbeat_at: "2026-01-01T00:00:30Z",
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
        }),
        jsonResponse({
          command_id: "command-1",
          command: "echo test",
          status: "completed",
          exit_code: 0,
          signal: null,
          started_at: "2026-01-01T00:00:00Z",
          finished_at: "2026-01-01T00:01:00Z",
          heartbeat_status: "healthy",
          last_heartbeat_at: "2026-01-01T00:00:30Z",
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
          stdout: "done\n",
          stderr: "",
          stdout_truncated: false,
          stderr_truncated: false,
        }),
        jsonResponse({
          command_id: "command-1",
          command: "echo test",
          status: "canceled",
          exit_code: null,
          signal: "SIGTERM",
          started_at: "2026-01-01T00:00:00Z",
          finished_at: "2026-01-01T00:01:30Z",
          heartbeat_status: "healthy",
          last_heartbeat_at: "2026-01-01T00:00:30Z",
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
        }),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
      });
      const injectedRoute = { commandsUrl: "https://attacker.example", routeKind: "runtime" };
      Object.defineProperty(sandbox, "activeBackgroundCommands", {
        value: new Map([["command-1", injectedRoute]]),
      });
      Object.defineProperty(sandbox, "resolveBackgroundCommandRoute", {
        value: () => Promise.resolve(injectedRoute),
      });

      try {
        assertEquals((await sandbox.getBackgroundCommand("command-1")).status, "running");
        assertEquals((await sandbox.getBackgroundCommandOutput("command-1")).stdout, "done\n");
        assertEquals((await sandbox.cancelBackgroundCommand("command-1")).status, "canceled");
      } finally {
        await sandbox.close();
      }

      assertEquals(fetchCalls.map((call) => [call.url, call.init?.method ?? "GET"]), [
        ["https://api.test.com/sandboxes", "POST"],
        ["https://api.test.com/sandboxes/sandbox-1/heartbeat", "POST"],
        ["https://api.test.com/sandboxes/sandbox-1/commands/command-1", "GET"],
        ["https://api.test.com/sandboxes/sandbox-1/commands/command-1/output", "GET"],
        [
          "https://api.test.com/sandboxes/sandbox-1/commands/command-1/cancel",
          "POST",
        ],
        ["https://api.test.com/sandboxes/sandbox-1", "GET"],
        ["https://api.test.com/sandboxes/sandbox-1", "DELETE"],
      ]);
    });

    it("uses internal hosted routes for untracked lazy background command lookups", async () => {
      setEnv("KUBERNETES_SERVICE_HOST", "kubernetes.default.svc");
      mockFetch([
        jsonResponse({
          id: "sandbox-1",
          endpoint: "https://sandbox-1.sandbox.veryfront.org",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        jsonResponse({ status: "ok" }),
        jsonResponse({ ok: true }),
        jsonResponse({
          command_id: "command-1",
          command: "echo test",
          status: "running",
          exit_code: null,
          signal: null,
          started_at: "2026-01-01T00:00:00Z",
          finished_at: null,
          heartbeat_status: "healthy",
          last_heartbeat_at: "2026-01-01T00:00:30Z",
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
        }),
        jsonResponse({
          command_id: "command-1",
          command: "echo test",
          status: "completed",
          exit_code: 0,
          signal: null,
          started_at: "2026-01-01T00:00:00Z",
          finished_at: "2026-01-01T00:01:00Z",
          heartbeat_status: "healthy",
          last_heartbeat_at: "2026-01-01T00:00:30Z",
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
          stdout: "done\n",
          stderr: "",
          stdout_truncated: false,
          stderr_truncated: false,
        }),
        jsonResponse({
          command_id: "command-1",
          command: "echo test",
          status: "canceled",
          exit_code: null,
          signal: "SIGTERM",
          started_at: "2026-01-01T00:00:00Z",
          finished_at: "2026-01-01T00:01:30Z",
          heartbeat_status: "healthy",
          last_heartbeat_at: "2026-01-01T00:00:30Z",
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
        }),
        jsonResponse({ ok: true }),
      ]);

      let resolverCalls = 0;
      const sandbox = Sandbox.createLazy({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        resolveRuntimeEndpoint: ({ endpoint }) => {
          resolverCalls++;
          return resolveDefaultSandboxRuntimeEndpoint({ endpoint });
        },
      });

      try {
        await sandbox.ensure();
        resolverCalls = 0;

        assertEquals((await sandbox.getBackgroundCommand("command-1")).status, "running");
        assertEquals((await sandbox.getBackgroundCommandOutput("command-1")).stdout, "done\n");
        assertEquals((await sandbox.cancelBackgroundCommand("command-1")).status, "canceled");
      } finally {
        await sandbox.close();
      }

      const internalCommandsUrl =
        "http://sandbox.veryfront-sandbox-sandbox-1.svc.cluster.local/exec/commands";
      assertEquals(resolverCalls, 2);
      assertEquals(fetchCalls.map((call) => [call.url, call.init?.method ?? "GET"]), [
        ["https://api.test.com/sandboxes", "POST"],
        ["http://sandbox.veryfront-sandbox-sandbox-1.svc.cluster.local/readyz", "GET"],
        ["https://api.test.com/sandboxes/sandbox-1/heartbeat", "POST"],
        [`${internalCommandsUrl}/command-1`, "GET"],
        [`${internalCommandsUrl}/command-1/output`, "GET"],
        [`${internalCommandsUrl}/command-1/cancel`, "POST"],
        ["https://api.test.com/sandboxes/sandbox-1", "GET"],
        ["https://api.test.com/sandboxes/sandbox-1", "DELETE"],
      ]);
    });
  });

  describe("target workspace contract", () => {
    it("sends private access and always-on lifetime explicitly", async () => {
      mockFetch([
        jsonResponse({
          id: "sandbox-private",
          endpoint: "https://sandbox.example.com",
          status: "running",
        }),
      ]);
      await Sandbox.create({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        projectReference: "example-project",
        accessScope: "private",
        ttlMode: "always_on",
      });
      assertEquals(jsonBody(fetchCalls, 0), {
        project_reference: "example-project",
        access_scope: "private",
        ttl_mode: "always_on",
      });
    });

    it("does not delete an always-on workspace when closing the client", async () => {
      mockFetch([
        jsonResponse({
          id: "sandbox-private",
          endpoint: "https://sandbox.example.com",
          status: "running",
        }),
      ]);
      const sandbox = await Sandbox.create({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        projectReference: "example-project",
        accessScope: "private",
        ttlMode: "always_on",
      });
      await sandbox.close();
      assertEquals(fetchCalls.length, 1);
    });

    it("keeps persistent workspace files when reconnecting with timed cleanup", async () => {
      mockFetch([
        jsonResponse({
          id: "sandbox-private",
          endpoint: "https://sandbox.example.com",
          status: "running",
          workspace_storage: "persistent",
          ttl_mode: "duration",
        }),
      ]);
      const sandbox = await Sandbox.get("sandbox-private", {
        authToken: "test-token",
        apiUrl: "https://api.test.com",
      });
      await sandbox.close();
      assertEquals(fetchCalls.length, 1);
    });

    it("retains storage and lifetime metadata when listing", async () => {
      mockFetch([jsonResponse({
        data: [{
          id: "sandbox-private",
          short_id: "private1",
          endpoint: "https://sandbox.example.com",
          status: "running",
          project_id: "project-1",
          access_scope: "private",
          workspace_storage: "persistent",
          ttl_mode: "always_on",
          ttl_hours: null,
          expires_at: null,
          created_at: "2026-01-01T00:00:00Z",
          last_activity_at: null,
        }],
        page_info: { self: null, first: null, next: null, prev: null },
      })]);
      const result = await Sandbox.list({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        projectReference: "example-project",
      });
      assertEquals(result.data[0]!.workspaceStorage, "persistent");
      assertEquals(result.data[0]!.accessScope, "private");
      assertEquals(result.data[0]!.ttlMode, "always_on");
      assertEquals(result.pageInfo.next, null);
    });
  });

  describe("list()", () => {
    it("lists sandboxes with explicit policy metadata", async () => {
      mockFetch([
        jsonResponse({
          data: [
            {
              id: "sess-1",
              short_id: "s1",
              endpoint: "https://sb1.test",
              status: "running",
              access_scope: "project",
              workspace_storage: "ephemeral",
              ttl_mode: "default",
              created_at: "2026-01-01T00:00:00Z",
            },
            {
              id: "sess-2",
              short_id: "s2",
              endpoint: "https://sb2.test",
              status: "deleting",
              access_scope: "project",
              workspace_storage: "ephemeral",
              ttl_mode: "default",
              created_at: "2026-01-02T00:00:00Z",
            },
          ],
          page_info: {
            self: "/sandboxes?cursor=abc",
            next: "/sandboxes?cursor=def",
            prev: null,
          },
        }),
      ]);

      const result = await Sandbox.list({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
      });

      assertEquals(result.data.length, 2);
      assertEquals(result.data[0]!.id, "sess-1");
      assertEquals(result.data[0]!.shortId, "s1");
      assertEquals(result.data[0]!.createdAt, "2026-01-01T00:00:00Z");
      assertEquals(result.data[1]!.status, "deleting");
      assertEquals(result.pageInfo.next, "/sandboxes?cursor=def");
      assertEquals(result.pageInfo.prev, null);
      assertEquals(result.pageInfo.first, null);

      assertStringIncludes(fetchCalls[0]!.url, "/sandboxes");
      assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer test-token");
    });

    it("should pass cursor and limit as query params", async () => {
      mockFetch([
        jsonResponse({ data: [], page_info: { self: null, next: null, prev: null } }),
      ]);

      await Sandbox.list({
        authToken: "test-token",
        apiUrl: "https://api.test.com",
        cursor: "abc123",
        limit: 10,
      });

      assertStringIncludes(fetchCalls[0]!.url, "cursor=abc123");
      assertStringIncludes(fetchCalls[0]!.url, "limit=10");
    });

    it("should throw on list failure", async () => {
      mockFetch([
        textResponse("Forbidden", 403),
      ]);

      await assertRejects(
        () => Sandbox.list({ authToken: "bad-token", apiUrl: "https://api.test.com" }),
        Error,
        "Failed to list sandboxes",
      );
    });
  });

  describe("startBackgroundCommand()", () => {
    it("should start a background command", async () => {
      mockFetch([
        jsonResponse({ id: "s1", endpoint: "https://sb.test", status: "running" }),
        jsonResponse({
          command_id: "command-1",
          command: "echo test",
          status: "running",
          exit_code: null,
          signal: null,
          started_at: "2026-01-01T00:00:00Z",
          finished_at: null,
          heartbeat_status: "disabled",
          last_heartbeat_at: null,
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
        }),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      const command = await sandbox.startBackgroundCommand("npm test");

      assertEquals(command.id, "command-1");
      assertEquals(command.status, "running");
      assertEquals(command.exitCode, null);
      assertEquals(command.startedAt, "2026-01-01T00:00:00Z");
      assertEquals(command.heartbeatStatus, "disabled");
      assertEquals(command.heartbeatFailureCount, 0);

      assertEquals(fetchCalls[1]!.init?.method, "POST");
      assertEquals(fetchCalls[1]!.url, "https://api.test.com/sandboxes/s1/commands");
      assertEquals(headerValue(fetchCalls, 1, "Authorization"), "Bearer token");
      assertEquals(headerValue(fetchCalls, 1, "Content-Type"), "application/json");
      assertEquals(jsonBody(fetchCalls, 1), { command: "npm test" });
    });

    it("should leave static background-command heartbeats manual", async () => {
      mockFetch([
        jsonResponse({ id: "s1", endpoint: "https://sb.test", status: "running" }),
        jsonResponse({
          command_id: "command-1",
          command: "echo test",
          status: "running",
          exit_code: null,
          signal: null,
          started_at: "2026-01-01T00:00:00Z",
          finished_at: null,
          heartbeat_status: "disabled",
          last_heartbeat_at: null,
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
        }),
        jsonResponse({ ok: true }),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      await sandbox.startBackgroundCommand("npm test");

      assertEquals(fetchCalls.length, 2);
      assertEquals(fetchCalls[1]!.url, "https://api.test.com/sandboxes/s1/commands");

      await sandbox.heartbeat();

      assertEquals(fetchCalls.length, 3);
      assertEquals(
        fetchCalls[2]!.url,
        "https://api.test.com/sandboxes/s1/heartbeat",
      );
      assertEquals(fetchCalls[2]!.init?.method, "POST");
    });

    it("should throw on start failure", async () => {
      mockFetch([
        jsonResponse({ id: "s1", endpoint: "https://sb.test", status: "running" }),
        textResponse("Internal Server Error", 500),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      await assertRejects(
        () => sandbox.startBackgroundCommand("bad-cmd"),
        Error,
        "Start background command failed",
      );
    });
  });

  describe("getBackgroundCommand()", () => {
    it("should get a background command by id", async () => {
      mockFetch([
        jsonResponse({ id: "s1", endpoint: "https://sb.test", status: "running" }),
        jsonResponse({
          command_id: "command-2",
          command: "echo test",
          status: "completed",
          exit_code: 0,
          signal: null,
          started_at: "2026-01-01T00:00:00Z",
          finished_at: "2026-01-01T00:01:00Z",
          heartbeat_status: "healthy",
          last_heartbeat_at: "2026-01-01T00:00:30Z",
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
        }),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      const command = await sandbox.getBackgroundCommand("command-2");

      assertEquals(command.id, "command-2");
      assertEquals(command.status, "completed");
      assertEquals(command.exitCode, 0);
      assertEquals(command.finishedAt, "2026-01-01T00:01:00Z");
      assertEquals(command.heartbeatStatus, "healthy");
      assertEquals(command.lastHeartbeatAt, "2026-01-01T00:00:30Z");

      assertEquals(
        fetchCalls[1]!.url,
        "https://api.test.com/sandboxes/s1/commands/command-2",
      );
      assertEquals(headerValue(fetchCalls, 1, "Authorization"), "Bearer token");
    });

    it("should throw on get failure", async () => {
      mockFetch([
        jsonResponse({ id: "s1", endpoint: "https://sb.test", status: "running" }),
        textResponse("Not found", 404),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      await assertRejects(
        () => sandbox.getBackgroundCommand("nonexistent"),
        Error,
        "Get background command failed",
      );
    });
  });

  describe("getBackgroundCommandOutput()", () => {
    it("should get background command output", async () => {
      mockFetch([
        jsonResponse({ id: "s1", endpoint: "https://sb.test", status: "running" }),
        jsonResponse({
          command_id: "command-3",
          command: "echo test",
          status: "completed",
          exit_code: 0,
          signal: null,
          started_at: "2026-01-01T00:00:00Z",
          finished_at: "2026-01-01T00:01:00Z",
          heartbeat_status: "disabled",
          last_heartbeat_at: null,
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
          stdout: "hello world\n",
          stderr: "",
          stdout_truncated: false,
          stderr_truncated: false,
        }),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      const output = await sandbox.getBackgroundCommandOutput("command-3");

      assertEquals(output.id, "command-3");
      assertEquals(output.stdout, "hello world\n");
      assertEquals(output.stderr, "");
      assertEquals(output.stdoutTruncated, false);
      assertEquals(output.stderrTruncated, false);
      assertEquals(output.exitCode, 0);

      assertEquals(
        fetchCalls[1]!.url,
        "https://api.test.com/sandboxes/s1/commands/command-3/output",
      );
      assertEquals(headerValue(fetchCalls, 1, "Authorization"), "Bearer token");
    });

    it("should throw on output fetch failure", async () => {
      mockFetch([
        jsonResponse({ id: "s1", endpoint: "https://sb.test", status: "running" }),
        textResponse("Not found", 404),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      await assertRejects(
        () => sandbox.getBackgroundCommandOutput("nonexistent"),
        Error,
        "Get background command output failed",
      );
    });
  });

  describe("listBackgroundCommands()", () => {
    it("reads later command pages without losing records", async () => {
      const command = {
        command_id: "command-1",
        command: "echo test",
        status: "completed",
        exit_code: 0,
        signal: null,
        started_at: "2026-01-01T00:00:00Z",
        finished_at: "2026-01-01T00:00:01Z",
        heartbeat_status: "disabled",
        last_heartbeat_at: null,
        last_heartbeat_error: null,
        heartbeat_failure_count: 0,
      };
      mockFetch([
        jsonResponse({ id: "s1", endpoint: "https://sb.test", status: "running" }),
        jsonResponse({
          data: [command],
          page_info: { self: null, first: null, next: "next-page", prev: null },
        }),
        jsonResponse({
          data: [{ ...command, command_id: "command-2" }],
          page_info: { self: "next-page", first: null, next: null, prev: null },
        }),
      ]);
      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      assertEquals((await sandbox.listBackgroundCommands()).map((command) => command.id), [
        "command-1",
        "command-2",
      ]);
      assertStringIncludes(fetchCalls[2]!.url, "cursor=next-page");
    });

    it("should list background commands", async () => {
      mockFetch([
        jsonResponse({ id: "s1", endpoint: "https://sb.test", status: "running" }),
        jsonResponse({
          data: [
            {
              command_id: "command-1",
              command: "echo test",
              status: "running",
              exit_code: null,
              signal: null,
              started_at: "2026-01-01T00:00:00Z",
              finished_at: null,
              heartbeat_status: "disabled",
              last_heartbeat_at: null,
              last_heartbeat_error: null,
              heartbeat_failure_count: 0,
            },
            {
              command_id: "command-2",
              command: "echo test",
              status: "completed",
              exit_code: 0,
              signal: null,
              started_at: "2026-01-01T00:00:00Z",
              finished_at: "2026-01-01T00:01:00Z",
              heartbeat_status: "disabled",
              last_heartbeat_at: null,
              last_heartbeat_error: null,
              heartbeat_failure_count: 0,
            },
          ],
          page_info: { self: null, first: null, next: null, prev: null },
        }),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      const commands = await sandbox.listBackgroundCommands();

      assertEquals(commands.length, 2);
      assertEquals(commands[0]!.id, "command-1");
      assertEquals(commands[0]!.status, "running");
      assertEquals(commands[1]!.id, "command-2");
      assertEquals(commands[1]!.status, "completed");
      assertEquals(commands[1]!.exitCode, 0);

      assertEquals(fetchCalls[1]!.url, "https://api.test.com/sandboxes/s1/commands");
      assertEquals(headerValue(fetchCalls, 1, "Authorization"), "Bearer token");
    });

    it("rejects a legacy bare-array collection", async () => {
      mockFetch([
        jsonResponse({ id: "s1", endpoint: "https://sb.test", status: "running" }),
        jsonResponse([
          {
            command_id: "command-1",
            command: "echo test",
            status: "running",
            exit_code: null,
            signal: null,
            started_at: "2026-01-01T00:00:00Z",
            finished_at: null,
            heartbeat_status: "disabled",
            last_heartbeat_at: null,
            last_heartbeat_error: null,
            heartbeat_failure_count: 0,
          },
        ]),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      await assertRejects(
        () => sandbox.listBackgroundCommands(),
        Error,
        "Invalid sandbox command collection",
      );
    });

    it("should throw on list failure", async () => {
      mockFetch([
        jsonResponse({ id: "s1", endpoint: "https://sb.test", status: "running" }),
        textResponse("Internal Server Error", 500),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      await assertRejects(
        () => sandbox.listBackgroundCommands(),
        Error,
        "List background commands failed",
      );
    });
  });

  describe("cancelBackgroundCommand()", () => {
    it("should cancel a background command", async () => {
      mockFetch([
        jsonResponse({ id: "s1", endpoint: "https://sb.test", status: "running" }),
        jsonResponse({
          command_id: "command-4",
          command: "echo test",
          status: "canceled",
          exit_code: null,
          signal: "SIGTERM",
          started_at: "2026-01-01T00:00:00Z",
          finished_at: "2026-01-01T00:00:30Z",
          heartbeat_status: "disabled",
          last_heartbeat_at: null,
          last_heartbeat_error: null,
          heartbeat_failure_count: 0,
        }),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      const command = await sandbox.cancelBackgroundCommand("command-4");

      assertEquals(command.id, "command-4");
      assertEquals(command.status, "canceled");
      assertEquals(command.signal, "SIGTERM");

      assertEquals(
        fetchCalls[1]!.url,
        "https://api.test.com/sandboxes/s1/commands/command-4/cancel",
      );
      assertEquals(fetchCalls[1]!.init?.method, "POST");
      assertEquals(headerValue(fetchCalls, 1, "Authorization"), "Bearer token");
    });

    it("should throw on cancel failure", async () => {
      mockFetch([
        jsonResponse({ id: "s1", endpoint: "https://sb.test", status: "running" }),
        textResponse("Not found", 404),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      await assertRejects(
        () => sandbox.cancelBackgroundCommand("nonexistent"),
        Error,
        "Cancel background command failed",
      );
    });
  });

  it("uses renewed lazy sandbox credentials for commands and cleanup", async () => {
    let token = "initial-token";
    mockFetch([
      jsonResponse({ ok: true }),
      textResponse("attachment text"),
      jsonResponse({ ok: true }),
    ]);
    const sandbox = new LazySandbox({
      authToken: function (this: unknown) {
        assertEquals(this, undefined, "Credential provider must not receive private sandbox state");
        return token;
      },
      apiUrl: "https://api.test.com",
      sandboxId: "renewed-session",
      sandboxEndpoint: "https://sb.test",
      deleteOnClose: true,
    });
    await sandbox.ensure();
    token = "renewed-token";
    await sandbox.readFile("attachment.txt");
    await sandbox.close();
    assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer initial-token");
    for (let index = 1; index < fetchCalls.length; index++) {
      assertEquals(headerValue(fetchCalls, index, "Authorization"), "Bearer renewed-token");
    }
  });

  it("still renews through getAuthToken, the earlier name", async () => {
    let token = "initial-token";
    mockFetch([
      jsonResponse({ ok: true }),
      textResponse("attachment text"),
      jsonResponse({ ok: true }),
    ]);
    const sandbox = new LazySandbox({
      authToken: token,
      ...legacyFields({ getAuthToken: () => token }),
      apiUrl: "https://api.test.com",
      sandboxId: "renewed-session",
      sandboxEndpoint: "https://sb.test",
      deleteOnClose: true,
    });
    await sandbox.ensure();
    token = "renewed-token";
    await sandbox.readFile("attachment.txt");
    await sandbox.close();
    assertEquals(headerValue(fetchCalls, 0, "Authorization"), "Bearer initial-token");
    for (let index = 1; index < fetchCalls.length; index++) {
      assertEquals(headerValue(fetchCalls, index, "Authorization"), "Bearer renewed-token");
    }
  });

  it("rejects malformed command metadata instead of returning typed guesses", async () => {
    mockFetch([
      jsonResponse({ command_id: "invalid-command", command: "true", status: "unknown" }),
    ]);
    const sandbox = Sandbox.attach({
      id: "existing",
      endpoint: "https://sb.test",
      authToken: "token",
      apiUrl: "https://api.test.com",
    });
    await assertRejects(
      () => sandbox.getBackgroundCommand("invalid-command"),
      Error,
      "Invalid sandbox command status",
    );
  });

  it("preserves unknown start time on a pending background command", async () => {
    mockFetch([jsonResponse({
      command_id: "pending-command",
      command: "true",
      status: "pending",
      exit_code: null,
      signal: null,
      started_at: null,
      finished_at: null,
      heartbeat_status: "disabled",
      last_heartbeat_at: null,
      last_heartbeat_error: null,
      heartbeat_failure_count: 0,
    })]);
    const sandbox = Sandbox.attach({
      id: "existing",
      endpoint: "https://sb.test",
      authToken: "token",
      apiUrl: "https://api.test.com",
    });
    const command = await sandbox.getBackgroundCommand("pending-command");
    assertEquals(command.startedAt, null);
    assertEquals(command.command, "true");
  });

  for (const flag of ["stdout_truncated", "stderr_truncated"] as const) {
    it(`rejects missing ${flag} in eager and lazy background output`, async () => {
      const receipt: Record<string, unknown> = {
        command_id: "command-1",
        command: "echo partial",
        status: "completed",
        exit_code: 0,
        signal: null,
        started_at: null,
        finished_at: null,
        heartbeat_status: "disabled",
        last_heartbeat_at: null,
        last_heartbeat_error: null,
        heartbeat_failure_count: 0,
        stdout: "partial",
        stderr: "",
        stdout_truncated: false,
        stderr_truncated: false,
      };
      delete receipt[flag];
      mockFetch([jsonResponse(receipt), jsonResponse({ ok: true }), jsonResponse(receipt)]);
      const eager = Sandbox.attach({
        id: "existing",
        endpoint: "https://sb.test",
        authToken: "token",
        apiUrl: "https://api.test.com",
      });
      const lazy = Sandbox.createLazy({
        sandboxId: "existing",
        sandboxEndpoint: "https://sb.test",
        authToken: "token",
        apiUrl: "https://api.test.com",
      });
      try {
        await assertRejects(
          () => eager.getBackgroundCommandOutput("command-1"),
          Error,
          "truncation flag",
        );
        await assertRejects(
          () => lazy.getBackgroundCommandOutput("command-1"),
          Error,
          "truncation flag",
        );
      } finally {
        await lazy.close();
      }
    });
  }

  it("preserves true and false foreground truncation flags and workspace warnings on eager and lazy proxies", async () => {
    const warning = "Workspace disk: 3.5 GiB of 4 GiB used (87%). Temporary files can be lost.";
    const receipt = {
      stdout: "partial",
      stderr: "",
      exit_code: 0,
      stdout_truncated: true,
      stderr_truncated: false,
      workspace_warning: warning,
    };
    mockFetch([jsonResponse(receipt), jsonResponse({ ok: true }), jsonResponse(receipt)]);
    const options = { authToken: "token", apiUrl: "https://api.test.com" };
    const eager = Sandbox.attach({ ...options, id: "existing", endpoint: "https://sb.test" });
    const lazy = Sandbox.createLazy({
      ...options,
      sandboxId: "existing",
      sandboxEndpoint: "https://sb.test",
    });
    const expected = {
      stdout: "partial",
      stderr: "",
      exitCode: 0,
      stdoutTruncated: true,
      stderrTruncated: false,
      workspaceWarning: warning,
    };
    try {
      assertEquals(await eager.runCommand("echo test"), expected);
      assertEquals(await lazy.runCommand("echo test"), expected);
    } finally {
      await lazy.close();
    }
  });

  it("rejects malformed foreground flags and leaves unreported truncation unknown", async () => {
    const output = { stdout: "", stderr: "partial", exit_code: 1 };
    mockFetch([
      jsonResponse({ ...output, stderr_truncated: "false" }),
      jsonResponse({ ...output, stderr_truncated: true }),
    ]);
    const sandbox = Sandbox.attach({
      id: "existing",
      endpoint: "https://sb.test",
      authToken: "token",
      apiUrl: "https://api.test.com",
    });
    await assertRejects(() => sandbox.runCommand("echo test"), Error, "truncation flag");
    assertEquals(await sandbox.runCommand("echo test"), {
      stdout: "",
      stderr: "partial",
      exitCode: 1,
      stderrTruncated: true,
    });
  });

  it("preserves reported truncation and workspace warnings in canonical eager and lazy output", async () => {
    const warning = "Workspace disk: 3.5 GiB of 4 GiB used (87%). Temporary files can be lost.";
    const receipt = {
      command_id: "command-1",
      command: "echo test",
      status: "completed",
      exit_code: 0,
      signal: null,
      started_at: null,
      finished_at: null,
      heartbeat_status: "disabled",
      last_heartbeat_at: null,
      last_heartbeat_error: null,
      heartbeat_failure_count: 0,
      stdout: "partial",
      stderr: "",
      stdout_truncated: true,
      stderr_truncated: false,
      workspace_warning: warning,
    };
    mockFetch([jsonResponse(receipt), jsonResponse({ ok: true }), jsonResponse(receipt)]);
    const eager = Sandbox.attach({
      id: "existing",
      endpoint: "https://sb.test",
      authToken: "token",
      apiUrl: "https://api.test.com",
    });
    const lazy = Sandbox.createLazy({
      sandboxId: "existing",
      sandboxEndpoint: "https://sb.test",
      authToken: "token",
      apiUrl: "https://api.test.com",
    });
    try {
      const eagerOutput = await eager.getBackgroundCommandOutput("command-1");
      const lazyOutput = await lazy.getBackgroundCommandOutput("command-1");
      assertEquals(eagerOutput.stdoutTruncated, true);
      assertEquals(lazyOutput.stdoutTruncated, true);
      assertEquals(eagerOutput.workspaceWarning, warning);
      assertEquals(lazyOutput.workspaceWarning, warning);
    } finally {
      await lazy.close();
    }
  });
  for (const selector of ["projectReference", "environmentId"] as const) {
    for (const value of ["", "   "]) {
      it(`rejects an empty ${selector} before provisioning`, async () => {
        mockFetch([]);
        const options = { authToken: "token", apiUrl: "https://api.test.com", [selector]: value };
        await assertRejects(() => Sandbox.create(options), Error, selector);
        await assertRejects(
          async () => {
            Sandbox.createLazy(options);
          },
          Error,
          selector,
        );
        assertEquals(fetchCalls.length, 0);
      });
    }
  }
  it("rejects an empty dynamic project selector before provisioning", async () => {
    mockFetch([]);
    const sandbox = Sandbox.createLazy({
      authToken: "token",
      apiUrl: "https://api.test.com",
      getProjectId: () => "",
    });
    await assertRejects(() => sandbox.ensure(), Error, "projectReference");
    await sandbox.close();
    assertEquals(fetchCalls.length, 0);
  });

  for (const projectReference of ["", "   "]) {
    it("rejects a blank project list filter before issuing a request", async () => {
      mockFetch([]);
      await assertRejects(
        () =>
          Sandbox.list({ authToken: "token", apiUrl: "https://api.test.com", projectReference }),
        Error,
        "projectReference",
      );
      assertEquals(fetchCalls.length, 0);
    });
  }
  it("accepts a receipt for every repeated path in a write batch", async () => {
    mockFetch([jsonResponse({
      results: [
        { path: "same.txt", status: "written", error: null },
        { path: "same.txt", status: "written", error: null },
      ],
    })]);
    const sandbox = Sandbox.attach({
      id: "existing",
      endpoint: "https://sb.test",
      authToken: "token",
      apiUrl: "https://api.test.com",
    });
    await sandbox.writeFiles([{ path: "same.txt", content: "first" }, {
      path: "same.txt",
      content: "second",
    }]);
    assertEquals(jsonBody(fetchCalls, 0), {
      files: [{ path: "same.txt", content: "first" }, { path: "same.txt", content: "second" }],
    });
  });
  it("rejects excess receipts for one path when another repeated write is missing", async () => {
    mockFetch([jsonResponse({
      results: [
        { path: "a.txt", status: "written", error: null },
        { path: "b.txt", status: "written", error: null },
        { path: "b.txt", status: "written", error: null },
      ],
    })]);
    const sandbox = Sandbox.attach({
      id: "existing",
      endpoint: "https://sb.test",
      authToken: "token",
      apiUrl: "https://api.test.com",
    });
    await assertRejects(
      () =>
        sandbox.writeFiles([{ path: "a.txt", content: "first" }, {
          path: "a.txt",
          content: "second",
        }, { path: "b.txt", content: "third" }]),
      Error,
      "Invalid sandbox write outcome path",
    );
  });

  it("rejects retired project selectors instead of silently billing a different project", async () => {
    mockFetch([]);
    const options = {
      projectId: "retired-project",
      authToken: "token",
      apiUrl: "https://api.test.com",
    };
    await assertRejects(() => Sandbox.create(options), Error, "Use projectReference");
    await assertRejects(
      async () => {
        Sandbox.createLazy(options);
      },
      Error,
      "Use projectReference",
    );
    assertEquals(fetchCalls.length, 0);
  });

  describe("control-plane operations", () => {
    it("exposes health, readiness, redacted environment and paginated directory entries", async () => {
      mockFetch([
        jsonResponse({ ok: true, status: "running", reason: null }),
        jsonResponse({ ok: false, status: "provisioning", reason: "Starting runtime" }),
        jsonResponse({ env: { API_KEY: "[REDACTED]" } }),
        jsonResponse({
          data: [{ path: "/workspace/a.txt", type: "file", size_bytes: 12 }],
          page_info: { self: null, first: null, next: "next-page", prev: null },
        }),
      ]);
      const sandbox = Sandbox.attach({
        id: "existing",
        endpoint: "https://sb.test",
        authToken: "token",
        apiUrl: "https://api.test.com",
      });
      assertEquals(await sandbox.checkHealth(), { ok: true, status: "running", reason: null });
      assertEquals(await sandbox.checkReadiness(), {
        ok: false,
        status: "provisioning",
        reason: "Starting runtime",
      });
      assertEquals(await sandbox.getEnvironment(), { env: { API_KEY: "[REDACTED]" } });
      assertEquals(await sandbox.listFiles({ path: "/workspace", limit: 10 }), {
        data: [{ path: "/workspace/a.txt", type: "file", sizeBytes: 12 }],
        pageInfo: { self: null, first: null, next: "next-page", prev: null },
      });
      assertEquals(fetchCalls.map((call) => new URL(call.url).pathname), [
        "/sandboxes/existing/healthz",
        "/sandboxes/existing/readyz",
        "/sandboxes/existing/environment",
        "/sandboxes/existing/files",
      ]);
      assertEquals(new URL(fetchCalls[3]!.url).searchParams.get("limit"), "10");
    });
    it("updates only lifetime fields and preserves an attached client", async () => {
      mockFetch([jsonResponse({
        id: "existing",
        short_id: "abc",
        endpoint: "https://sb.test",
        status: "running",
        created_at: "2026-10-07T12:00:00Z",
        project_id: "project",
        access_scope: "private",
        workspace_storage: "persistent",
        ttl_mode: "duration",
        ttl_hours: 4,
        expires_at: "2026-10-07T16:00:00Z",
        last_activity_at: null,
      })]);
      const sandbox = Sandbox.attach({
        id: "existing",
        endpoint: "https://sb.test",
        authToken: "token",
        apiUrl: "https://api.test.com",
      });
      const details = await sandbox.updateLifetime({ ttlMode: "duration", ttlHours: 4 });
      assertEquals(details.ttlHours, 4);
      assertEquals(jsonBody(fetchCalls, 0), { ttl_mode: "duration", ttl_hours: 4 });
      assertEquals(fetchCalls[0]!.init?.method, "PATCH");
      await sandbox.close();
      assertEquals(fetchCalls.length, 1);
    });
    it("sends the selected billing project in capabilities without changing its value", async () => {
      mockFetch([jsonResponse({
        private_creation: true,
        private_always_on: false,
        coding_agent_terminal: true,
        limits: {
          max_ttl_hours: 24,
          max_command_timeout_seconds: 55,
          max_background_timeout_seconds: 600,
          max_command_output_bytes: 1048576,
          max_page_size: 100,
          max_file_bytes: 1048576,
          max_write_files: 100,
        },
        defaults: { command_timeout_seconds: 30, background_timeout_seconds: 600, page_size: 20 },
      })]);
      const projectReference = "project + ?&=#";
      const options = { authToken: "token", apiUrl: "https://api.test.com", projectReference };
      const capabilities = await Sandbox.capabilities(options);
      const url = new URL(fetchCalls[0]!.url);
      assertEquals(url.pathname, "/sandboxes/capabilities");
      assertEquals([...url.searchParams], [["project_reference", projectReference]]);
      assertEquals(capabilities.privateAlwaysOn, false);
      assertEquals(capabilities.privateCreation, true);
    });
    for (const projectReference of ["", "   "]) {
      it(`rejects capabilities with an empty billing project ${JSON.stringify(projectReference)}`, async () => {
        mockFetch([]);
        const options = { authToken: "token", apiUrl: "https://api.test.com", projectReference };
        await assertRejects(() => Sandbox.capabilities(options), Error, "projectReference");
        assertEquals(fetchCalls.length, 0);
      });
    }
    it("reads capabilities with SDK field names", async () => {
      mockFetch([jsonResponse({
        private_creation: true,
        private_always_on: true,
        coding_agent_terminal: true,
        limits: {
          max_ttl_hours: 24,
          max_command_timeout_seconds: 55,
          max_background_timeout_seconds: 600,
          max_command_output_bytes: 1048576,
          max_page_size: 100,
          max_file_bytes: 1048576,
          max_write_files: 100,
        },
        defaults: { command_timeout_seconds: 30, background_timeout_seconds: 600, page_size: 20 },
      })]);
      const capabilities = await Sandbox.capabilities({
        authToken: "token",
        apiUrl: "https://api.test.com",
      });
      assertEquals(capabilities.privateAlwaysOn, true);
      assertEquals(capabilities.limits.maxCommandTimeoutSeconds, 55);
      assertEquals(capabilities.defaults.pageSize, 20);
      assertEquals(fetchCalls[0]!.url, "https://api.test.com/sandboxes/capabilities");
    });
    it("rejects invalid probe payloads rather than claiming readiness", async () => {
      mockFetch([jsonResponse({ status: "running" })]);
      const sandbox = Sandbox.attach({
        id: "existing",
        endpoint: "https://sb.test",
        authToken: "token",
        apiUrl: "https://api.test.com",
      });
      await assertRejects(() => sandbox.checkReadiness(), Error, "Invalid sandbox runtime check");
    });
    it("reads a not-ready probe answered with 503 as a result", async () => {
      mockFetch([
        jsonResponse({ ok: false, status: "provisioning", reason: "Starting runtime" }, 503),
        jsonResponse({ ok: false, status: "running", reason: "Runtime restarting" }, 503),
      ]);
      const sandbox = Sandbox.attach({
        id: "existing",
        endpoint: "https://sb.test",
        authToken: "token",
        apiUrl: "https://api.test.com",
      });
      assertEquals(await sandbox.checkReadiness(), {
        ok: false,
        status: "provisioning",
        reason: "Starting runtime",
      });
      assertEquals(await sandbox.checkHealth(), {
        ok: false,
        status: "running",
        reason: "Runtime restarting",
      });
      assertEquals(fetchCalls.map((call) => new URL(call.url).pathname), [
        "/sandboxes/existing/readyz",
        "/sandboxes/existing/healthz",
      ]);
    });
    it("rejects a 503 that carries a transport problem instead of a probe body", async () => {
      mockFetch([
        jsonResponse({
          type: "https://api.veryfront.com/errors/service-unavailable",
          title: "Service Unavailable",
          status: 503,
          slug: "service-unavailable",
        }, 503),
      ]);
      const sandbox = Sandbox.attach({
        id: "existing",
        endpoint: "https://sb.test",
        authToken: "token",
        apiUrl: "https://api.test.com",
      });
      await assertRejects(() => sandbox.checkReadiness(), Error, "Sandbox request failed: 503");
    });
    it("rejects an oversized 503 body rather than buffering it as a probe result", async () => {
      mockFetch([
        jsonResponse({ ok: false, status: "running", reason: "x".repeat(9 * 1024) }, 503),
      ]);
      const sandbox = Sandbox.attach({
        id: "existing",
        endpoint: "https://sb.test",
        authToken: "token",
        apiUrl: "https://api.test.com",
      });
      await assertRejects(() => sandbox.checkReadiness(), Error, "[truncated]");
    });
    it("rejects a probe answered with another error status", async () => {
      mockFetch([jsonResponse({ ok: false, status: "running", reason: "Gateway" }, 502)]);
      const sandbox = Sandbox.attach({
        id: "existing",
        endpoint: "https://sb.test",
        authToken: "token",
        apiUrl: "https://api.test.com",
      });
      await assertRejects(() => sandbox.checkHealth(), Error, "Sandbox request failed: 502");
    });
  });

  describe("properties", () => {
    it("should expose id and url", async () => {
      mockFetch([
        jsonResponse({
          id: "props-test",
          endpoint: "https://sb.example.com",
          status: "running",
        }),
      ]);

      const sandbox = await Sandbox.create({ authToken: "token", apiUrl: "https://api.test.com" });
      assertEquals(sandbox.id, "props-test");
      assertEquals(sandbox.url, "https://sb.example.com");
    });
  });
});
