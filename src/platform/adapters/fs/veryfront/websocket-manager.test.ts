import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import type { ProjectFile, VeryfrontApiClient } from "../../veryfront-api-client/index.ts";
import type { FileCache } from "../cache/file-cache.ts";
import type { InvalidationCallbacks } from "./types.ts";
import {
  buildDirCacheKeyPrefix,
  buildFileCacheKeyPrefix,
  buildFileListCacheKey,
  buildStatCacheKeyPrefix,
} from "./cache-keys.ts";
import { WebSocketManager } from "./websocket-manager.ts";
import { REQUEST_ERROR } from "#veryfront/errors/error-registry/server.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import {
  createPreparedDeclarativeConfigWorkerPayload,
  prepareDeclarativeConfigContext,
} from "#veryfront/config/declarative-evaluator.ts";
import { declarativeConfigWorkerRunnerInternals } from "#veryfront/config/declarative-evaluator-worker-runner.ts";
import {
  buildReloadProjectContext,
  getReconnectDelay,
  isTerminalWebSocketCloseCode,
  parsePokeWebSocketMessage,
} from "./websocket-manager-helpers.ts";
import {
  __resetLoggerConfigForTests,
  __subscribeLogRecordEmitter,
} from "#veryfront/utils/logger/logger.ts";
import { clearAllPendingInvalidations, isPrefixBeingInvalidated } from "./invalidation-state.ts";

// These Deno fixtures replace the Web timer API with numeric handles.
const webTimers = globalThis as Pick<
  Window,
  "setTimeout" | "clearTimeout" | "setInterval" | "clearInterval"
>;

interface TimerEntry {
  delay: number;
  callback: () => void;
}

function makeProjectFile(path: string, content: string): ProjectFile {
  return {
    path,
    content,
    type: "page",
    size: content.length,
    updated_at: "2026-08-17T00:00:00.000Z",
  };
}

class MockWebSocket {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readyState = MockWebSocket.OPEN;
  onopen: ((this: WebSocket, ev: Event) => unknown) | null = null;
  onmessage: ((this: WebSocket, ev: MessageEvent) => unknown) | null = null;
  onclose: ((this: WebSocket, ev: CloseEvent) => unknown) | null = null;
  onerror: ((this: WebSocket, ev: Event) => unknown) | null = null;

  protocols: string | string[] | undefined;
  sentMessages: string[] = [];

  constructor(readonly url: string, protocols?: string | string[]) {
    this.protocols = protocols;
    MockWebSocket.instances.push(this);
  }

  close(): void {
    this.readyState = MockWebSocket.CLOSED;
  }

  send(data: string): void {
    this.sentMessages.push(data);
  }

  emitClose(code?: number, reason?: string): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.call(
      this as unknown as WebSocket,
      new CloseEvent("close", { code, reason }),
    );
  }
}

function deliverPoke(socket: MockWebSocket, data: Record<string, unknown>): void {
  socket.onmessage?.call(
    socket as unknown as WebSocket,
    new MessageEvent("message", { data: JSON.stringify({ type: "poke", data }) }),
  );
}

function captureConsoleMethod(
  method: "debug" | "log" | "warn",
): { getOutput: () => string; reset: () => void; restore: () => void } {
  const original = console[method];
  let capturedOutput = "";

  console[method] = ((msg: string) => {
    capturedOutput = msg;
  }) as typeof console[typeof method];

  return {
    getOutput: () => capturedOutput,
    reset: () => {
      capturedOutput = "";
    },
    restore: () => {
      console[method] = original;
    },
  };
}

function withJsonLogFormat<T>(fn: () => T): T {
  const previousLogFormat = Deno.env.get("LOG_FORMAT");
  const previousLogLevel = Deno.env.get("LOG_LEVEL");
  Deno.env.set("LOG_FORMAT", "json");
  Deno.env.set("LOG_LEVEL", "DEBUG");
  __resetLoggerConfigForTests();

  try {
    return fn();
  } finally {
    if (previousLogFormat == null) Deno.env.delete("LOG_FORMAT");
    else Deno.env.set("LOG_FORMAT", previousLogFormat);
    if (previousLogLevel == null) Deno.env.delete("LOG_LEVEL");
    else Deno.env.set("LOG_LEVEL", previousLogLevel);
    __resetLoggerConfigForTests();
  }
}

function createWebSocketManager(options: {
  apiBaseUrl?: string;
  projectSlug?: string;
  /** Branch this preview is pinned to; `null` previews the default branch. */
  branch?: string | null;
  /** Request-scoped branch override on a reused contextual adapter. */
  effectiveBranch?: string | null;
  getEffectiveContentContext?: () => {
    sourceType: "branch";
    projectSlug: string;
    branch?: string;
  };
  client?: Partial<VeryfrontApiClient>;
  invalidationCallbacks?: InvalidationCallbacks;
  pregenerateStyles?: (
    files: Array<{ path: string; content?: string }>,
  ) => Promise<{ hash: string; assetPath: string } | undefined>;
  clearMemoryCaches?: () => void;
  getFileListCacheKey?: () => string | undefined;
  getSourceSnapshotVersion?: () => number;
  replaceSourceSnapshot?: (
    cacheKey: string,
    files: Array<{ path: string; content?: string }>,
    expectedSnapshotVersion?: number,
  ) => Promise<number | undefined>;
  canPatchReservedDataPaths?: (changedPaths: readonly string[]) => boolean;
  refreshReservedDataPaths?: (
    changedPaths: readonly string[],
  ) => Promise<"data" | "definition" | undefined>;
  cache?: Partial<FileCache>;
} = {}): WebSocketManager {
  const cache = {
    deleteByPrefixAsync: async () => 0,
    deleteByPrefixAndSuffixAsync: async () => 0,
    ...options.cache,
  } as unknown as FileCache;

  const client = {
    getProjectId: () => "project-1",
    listAllFiles: async () => [],
    ...options.client,
  } as unknown as VeryfrontApiClient;

  const invalidationCallbacks: InvalidationCallbacks = options.invalidationCallbacks ?? {};
  const branch = options.branch === null ? undefined : options.branch ?? "main";

  return new WebSocketManager({
    apiBaseUrl: options.apiBaseUrl ?? "https://api.example.com/api",
    apiToken: "test-token",
    projectSlug: options.projectSlug ?? "test-project",
    cache,
    client,
    invalidationCallbacks,
    getContentContext: () => ({
      sourceType: "branch",
      projectSlug: "test-project",
      branch,
    }),
    getEffectiveContentContext: options.getEffectiveContentContext ??
      (options.effectiveBranch === undefined ? undefined : () => ({
        sourceType: "branch",
        projectSlug: "test-project",
        branch: options.effectiveBranch ?? undefined,
      })),
    getContentSource: () => ({ type: "branch", branch }),
    getProjectDir: () => undefined,
    clearMemoryCaches: options.clearMemoryCaches ?? (() => {}),
    getFileListCacheKey: options.getFileListCacheKey,
    getSourceSnapshotVersion: options.getSourceSnapshotVersion,
    replaceSourceSnapshot: options.replaceSourceSnapshot ?? (async () => 0),
    canPatchReservedDataPaths: options.canPatchReservedDataPaths,
    refreshReservedDataPaths: options.refreshReservedDataPaths,
    pregenerateStyles: options.pregenerateStyles,
    createWebSocket: (url, protocols) => new globalThis.WebSocket(url, protocols),
  });
}

describe("WebSocketManager", () => {
  it("buildReloadProjectContext maps branch previews to preview environment", () => {
    const context = buildReloadProjectContext(
      { sourceType: "branch", projectSlug: "test-project", branch: "feat-x", releaseId: "rel-1" },
      "test-project",
      "project-1",
      { hash: "hash-1", assetPath: "/_vf/css/hash-1.css" },
    );

    assertEquals(context.environment, "preview");
    assertEquals(context.branch, "feat-x");
    assertEquals(context.releaseId, "rel-1");
    assertEquals(context.styleArtifactHash, "hash-1");
  });

  it("getReconnectDelay caps exponential backoff at the configured maximum", () => {
    assertEquals(getReconnectDelay(1), 5000);
    assertEquals(getReconnectDelay(2), 10000);
    assertEquals(getReconnectDelay(6), 120000);
    assertEquals(getReconnectDelay(10), 120000);
  });

  it("isTerminalWebSocketCloseCode names only what the API refuses for good", () => {
    assertEquals(isTerminalWebSocketCloseCode(4401), true);
    assertEquals(isTerminalWebSocketCloseCode(4403), true);
    assertEquals(isTerminalWebSocketCloseCode(4404), true);
    // The outages reconnecting exists for: an abnormal close, a server error, a clean shutdown and
    // a code the API does not use.
    assertEquals(isTerminalWebSocketCloseCode(1006), false);
    assertEquals(isTerminalWebSocketCloseCode(1011), false);
    assertEquals(isTerminalWebSocketCloseCode(1000), false);
    assertEquals(isTerminalWebSocketCloseCode(4500), false);
  });

  describe("parsePokeWebSocketMessage", () => {
    it("parses poke messages with object payloads", () => {
      const parsed = parsePokeWebSocketMessage(JSON.stringify({
        type: "poke",
        data: {
          changedPaths: ["app/page.tsx"],
          branchName: "main",
        },
      }));

      assertEquals(parsed, {
        type: "poke",
        payload: {
          changedPaths: ["app/page.tsx"],
          branchName: "main",
        },
      });
    });

    it("parses entity_updated messages and normalizes primitive payloads", () => {
      assertEquals(
        parsePokeWebSocketMessage(JSON.stringify({
          type: "entity_updated",
          data: "ignored",
        })),
        {
          type: "entity_updated",
          payload: {},
        },
      );
    });

    it("ignores non-poke messages and non-object frames", () => {
      assertEquals(parsePokeWebSocketMessage(JSON.stringify({ type: "noop", data: {} })), null);
      assertEquals(parsePokeWebSocketMessage(JSON.stringify(null)), null);
    });

    it("returns null for malformed JSON (parser logs the error at warn)", () => {
      assertEquals(parsePokeWebSocketMessage("{"), null);
    });

    it("does not log malformed WebSocket payload content", () => {
      const sentinel = "VF_MALFORMED_WS_PAYLOAD_MUST_NOT_REACH_LOGS_4b8e";
      const warnCapture = captureConsoleMethod("warn");

      try {
        withJsonLogFormat(() => {
          assertEquals(parsePokeWebSocketMessage(`{${sentinel}`), null);
        });
        assertEquals(warnCapture.getOutput().includes(sentinel), false);
      } finally {
        warnCapture.restore();
      }
    });
  });
  let originalWebSocket: typeof WebSocket;
  let originalSetTimeout: Window["setTimeout"];
  let originalClearTimeout: Window["clearTimeout"];
  let originalSetInterval: Window["setInterval"];
  let heartbeatCallback: (() => void) | undefined;
  let nextTimerId = 1;
  let scheduledTimers = new Map<ReturnType<Window["setTimeout"]>, TimerEntry>();

  const runOnlyScheduledTimer = (): number => {
    assertEquals(scheduledTimers.size, 1);
    const [timerId, timer] = Array.from(scheduledTimers.entries())[0]!;
    scheduledTimers.delete(timerId);
    timer.callback();
    return timer.delay;
  };

  const flushMicrotasks = async (): Promise<void> => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
  };

  beforeEach(() => {
    clearAllPendingInvalidations();
    MockWebSocket.instances = [];
    nextTimerId = 1;
    scheduledTimers = new Map<ReturnType<Window["setTimeout"]>, TimerEntry>();

    originalWebSocket = globalThis.WebSocket;
    originalSetTimeout = webTimers.setTimeout;
    originalClearTimeout = webTimers.clearTimeout;
    originalSetInterval = webTimers.setInterval;
    heartbeatCallback = undefined;

    webTimers.setInterval = ((handler: TimerHandler): ReturnType<Window["setInterval"]> => {
      heartbeatCallback = typeof handler === "function" ? handler as () => void : () => {};
      return 999 as unknown as ReturnType<Window["setInterval"]>;
    }) as Window["setInterval"];

    (globalThis as typeof globalThis & { WebSocket: typeof WebSocket }).WebSocket =
      MockWebSocket as unknown as typeof WebSocket;

    webTimers.setTimeout =
      ((handler: TimerHandler, timeout?: number): ReturnType<Window["setTimeout"]> => {
        const id = nextTimerId as ReturnType<Window["setTimeout"]>;
        nextTimerId++;

        const callback = typeof handler === "function"
          ? () => {
            (handler as (...args: unknown[]) => unknown)();
          }
          : () => {};

        scheduledTimers.set(id, { delay: timeout ?? 0, callback });
        return id;
      }) as Window["setTimeout"];

    webTimers.clearTimeout = ((id?: ReturnType<Window["setTimeout"]>): void => {
      if (id !== undefined) scheduledTimers.delete(id);
    }) as Window["clearTimeout"];
  });

  afterEach(() => {
    clearAllPendingInvalidations();
    (globalThis as typeof globalThis & { WebSocket: typeof WebSocket }).WebSocket =
      originalWebSocket;
    webTimers.setTimeout = originalSetTimeout;
    webTimers.clearTimeout = originalClearTimeout;
    webTimers.setInterval = originalSetInterval;
  });

  it("should not add an extra retry delay after reaching reconnect failure cap", () => {
    const manager = createWebSocketManager();
    manager.connect("project-1");
    assertEquals(MockWebSocket.instances.length, 1);

    const observedDelays: number[] = [];

    for (let attempt = 0; attempt < 10; attempt++) {
      const socket = MockWebSocket.instances.at(-1);
      assertExists(socket);
      socket.emitClose();
      observedDelays.push(runOnlyScheduledTimer());
    }

    assertEquals(observedDelays, [
      5000,
      10000,
      20000,
      40000,
      80000,
      120000,
      120000,
      120000,
      120000,
      120000,
    ]);
    assertEquals(MockWebSocket.instances.length, 11);
    assertEquals(scheduledTimers.size, 0);

    manager.dispose();
  });

  // The API answers a connection it refuses for good with 4401, 4403 or 4404 instead of destroying
  // the handshake, because a destroyed handshake reaches this client as 1006 — the same thing a
  // dropped network looks like — and the ladder then retried the refused token forever
  // (veryfront-issue-inbox#6127: 151 refused upgrades over 9 projects in 27 minutes on staging).
  for (const closeCode of [4401, 4403, 4404]) {
    it(`stops the reconnect ladder when the API refuses the connection with ${closeCode}`, () => {
      const manager = createWebSocketManager();
      manager.connect("project-1");
      assertEquals(MockWebSocket.instances.length, 1);

      const socket = MockWebSocket.instances.at(-1);
      assertExists(socket);
      socket.emitClose(closeCode, "UNAUTHORIZED");

      assertEquals(scheduledTimers.size, 0, "no reconnect is scheduled after a refusal");
      assertEquals(MockWebSocket.instances.length, 1, "no further connection is opened");

      // Every other entry point is held by the same refusal, not just the ladder.
      manager.connect("project-1");
      assertEquals(MockWebSocket.instances.length, 1);

      manager.dispose();
    });
  }

  it("keeps reconnecting after a 1006 close, which is a dropped network and not a refusal", () => {
    const manager = createWebSocketManager();
    manager.connect("project-1");

    const socket = MockWebSocket.instances.at(-1);
    assertExists(socket);
    socket.emitClose(1006);

    assertEquals(runOnlyScheduledTimer(), 5000);
    assertEquals(MockWebSocket.instances.length, 2);

    manager.dispose();
  });

  it("refuses the token the socket was opened with, not the one that replaced it meanwhile", () => {
    // `setRequestToken` and `clearRequestToken` swap the token on this manager without replacing
    // the socket, so a refusal read at close time could mark a perfectly good replacement
    // credential as refused and leave the preview disconnected.
    const manager = createWebSocketManager();
    manager.connect("project-1");

    const socket = MockWebSocket.instances.at(-1);
    assertExists(socket);
    manager.setApiToken("replacement-token");
    socket.emitClose(4401, "UNAUTHORIZED");

    assertEquals(
      MockWebSocket.instances.length,
      2,
      "the replacement credential reconnects automatically",
    );
    assertEquals(MockWebSocket.instances.at(-1)?.protocols, ["bearer-replacement-token"]);

    manager.dispose();
  });

  it("offers a replacement token one connection after a refusal", () => {
    const manager = createWebSocketManager();
    manager.connect("project-1");

    const refused = MockWebSocket.instances.at(-1);
    assertExists(refused);
    refused.emitClose(4401, "UNAUTHORIZED");
    assertEquals(MockWebSocket.instances.length, 1);

    // A request-scoped token comes and goes on the same manager, so the refusal binds to the
    // credential that earned it: a different one is still worth a connection.
    manager.setApiToken("fresh-token");

    assertEquals(MockWebSocket.instances.length, 2);
    assertEquals(MockWebSocket.instances.at(-1)?.protocols, ["bearer-fresh-token"]);

    // Putting the refused token back refuses it again without another round trip.
    MockWebSocket.instances.at(-1)?.emitClose(1000);
    runOnlyScheduledTimer();
    const reconnected = MockWebSocket.instances.length;
    manager.setApiToken("test-token");
    manager.connect("project-1");
    assertEquals(MockWebSocket.instances.length, reconnected);

    manager.dispose();
  });

  for (const disconnect of ["network close", "heartbeat timeout"]) {
    it(`recovers with a fresh token after a refused retry following ${disconnect}`, () => {
      const manager = createWebSocketManager();
      try {
        manager.connect("project-1");
        MockWebSocket.instances.at(-1)?.emitClose(4401);
        manager.setApiToken("replacement-token");
        const socket = MockWebSocket.instances.at(-1);
        assertExists(socket);
        assertEquals(MockWebSocket.instances.length, 2);
        socket.onopen?.call(socket as unknown as WebSocket, new Event("open"));

        manager.setApiToken("test-token");
        if (disconnect === "network close") {
          socket.emitClose(1006);
          runOnlyScheduledTimer();
        } else {
          (manager as unknown as { wsLastPong: number }).wsLastPong = Date.now() - 300_001;
          assertExists(heartbeatCallback);
          heartbeatCallback();
        }
        assertEquals(MockWebSocket.instances.length, 2, "the refused token stays blocked");
        assertEquals(scheduledTimers.size, 0, "no further retry is scheduled");

        manager.setApiToken("fresh-token");
        assertEquals(MockWebSocket.instances.length, 3, "a fresh credential resumes the project");
        assertEquals(MockWebSocket.instances.at(-1)?.protocols, ["bearer-fresh-token"]);
        manager.setApiToken("another-token");
        assertEquals(MockWebSocket.instances.length, 3, "the active socket is left alone");
      } finally {
        manager.dispose();
      }
    });
  }

  it("does not open a connection for token setters before initialization or after disposal", () => {
    const manager = createWebSocketManager();
    manager.setApiToken("initial-token");
    assertEquals(MockWebSocket.instances.length, 0);
    manager.connect("project-1");
    MockWebSocket.instances.at(-1)?.emitClose(4403);
    manager.dispose();
    manager.setApiToken("fresh-token");
    assertEquals(MockWebSocket.instances.length, 1);
  });

  it("does not duplicate a recovered socket when request credentials change again", () => {
    const manager = createWebSocketManager();
    manager.connect("project-1");
    MockWebSocket.instances.at(-1)?.emitClose(4404);
    manager.setApiToken("test-token");
    assertEquals(MockWebSocket.instances.length, 1, "same refused token stays stopped");
    manager.setApiToken("fresh-token");
    assertEquals(MockWebSocket.instances.length, 2);
    manager.setApiToken("another-token");
    assertEquals(MockWebSocket.instances.length, 2, "active socket is left alone");
    assertEquals(scheduledTimers.size, 0);
    manager.dispose();
  });

  it("contains a null worker error during poke refresh and keeps serving later pokes after reconnect", async () => {
    if (!isDeno) return;
    const context = await prepareDeclarativeConfigContext({
      environmentName: "preview",
      environment: {},
    });
    const payload = createPreparedDeclarativeConfigWorkerPayload(
      "export default { title: 'test' };",
      context,
      "veryfront.config.ts",
    );
    const controller = new AbortController();
    const failures: ErrorEvent[] = [];
    class AbortingWorker extends EventTarget {
      postMessage() {
        controller.abort();
      }
      terminate() {
        const event = new ErrorEvent("error", {
          error: null,
          message: "Uncaught null",
          cancelable: true,
        });
        failures.push(event);
        this.dispatchEvent(event);
      }
    }
    let refreshCalls = 0;
    let reloadCalls = 0;
    const manager = createWebSocketManager({
      pregenerateStyles: async () => {
        if (++refreshCalls === 1) {
          await declarativeConfigWorkerRunnerInternals.evaluateWithEndpointFactory(
            payload,
            { signal: controller.signal },
            async () =>
              declarativeConfigWorkerRunnerInternals.createDenoWorkerEndpoint(
                AbortingWorker as unknown as typeof Worker,
              ),
          );
        }
        return undefined;
      },
      invalidationCallbacks: {
        triggerReload: () => {
          reloadCalls++;
        },
      },
    });
    try {
      manager.connect("project-1");
      const socket = MockWebSocket.instances[0]!;
      deliverPoke(socket, { changedPaths: ["app/page.tsx"] });
      runOnlyScheduledTimer();
      await new Promise<void>((resolve) => originalSetTimeout(resolve, 0));
      assertEquals(failures.length, 1);
      assertEquals(
        failures[0]!.defaultPrevented,
        true,
        "worker failure must not escape the poke refresh",
      );
      assertEquals(reloadCalls, 1);
      socket.emitClose();
      runOnlyScheduledTimer();
      deliverPoke(MockWebSocket.instances.at(-1)!, { changedPaths: ["app/page.tsx"] });
      runOnlyScheduledTimer();
      await flushMicrotasks();
      assertEquals(refreshCalls, 2);
      assertEquals(reloadCalls, 2);
      assertEquals(isPrefixBeingInvalidated("file:branch:test-project:main:"), false);
    } finally {
      manager.dispose();
    }
  });

  it("should return initial poke metrics", () => {
    const manager = createWebSocketManager();
    const metrics = manager.getPokeMetrics();
    assertEquals(metrics.received, 0);
    assertEquals(metrics.invalidationsTriggered, 0);
    assertEquals(metrics.lastPokeTime, 0);
    assertEquals(metrics.connectionId, null);
    manager.dispose();
  });

  it("should not connect when disposed", () => {
    const manager = createWebSocketManager();
    manager.dispose();
    manager.connect("project-1");
    assertEquals(MockWebSocket.instances.length, 0);
  });

  it("should handle dispose when no WebSocket is connected", () => {
    const manager = createWebSocketManager();
    manager.dispose();
    // Should not throw
  });

  it("should handle dispose when WebSocket is connected", () => {
    const manager = createWebSocketManager();
    manager.connect("project-1");
    assertEquals(MockWebSocket.instances.length, 1);
    manager.dispose();
    const socket = MockWebSocket.instances[0];
    assertExists(socket);
    assertEquals(socket.readyState, MockWebSocket.CLOSED);
  });

  it("should set connection ID after connect", () => {
    const manager = createWebSocketManager();
    manager.connect("project-1");

    const socket = MockWebSocket.instances[0];
    assertExists(socket);

    // Simulate onopen
    socket.onopen?.call(socket as unknown as WebSocket, new Event("open"));

    const metrics = manager.getPokeMetrics();
    assertExists(metrics.connectionId);

    manager.dispose();
  });

  it("closes and replaces a socket whose pong is older than the heartbeat timeout", () => {
    const manager = createWebSocketManager();
    manager.connect("project-1");

    const socket = MockWebSocket.instances[0];
    assertExists(socket);
    socket.onopen?.call(socket as unknown as WebSocket, new Event("open"));

    const runHeartbeat = heartbeatCallback;
    assertExists(runHeartbeat, "connecting must arm the heartbeat interval");

    (manager as unknown as { wsLastPong: number }).wsLastPong = Date.now() - (300_000 + 1);
    runHeartbeat();

    assertEquals(
      socket.onclose,
      null,
      "onclose is detached before closing so it cannot double-reconnect",
    );
    assertEquals(socket.readyState, MockWebSocket.CLOSED, "the dead socket is closed");
    assertEquals(
      MockWebSocket.instances.length,
      2,
      "exactly one replacement socket is opened",
    );

    manager.dispose();
  });

  it("correlates accepted pokes across replicas without exposing payload fields", () => {
    const records: Record<string, unknown>[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((entry) => {
      if (entry.context?.previewFreshnessEvent) records.push(entry.context);
    });
    try {
      const manager = createWebSocketManager();
      manager.connect("project-1");
      const socket = MockWebSocket.instances[0];
      assertExists(socket);
      const payload = { branchName: "main", changedPaths: ["pages/private.tsx"], timestamp: 1234 };
      deliverPoke(socket, payload);
      deliverPoke(socket, { ...payload, branchName: "other" });
      assertEquals(records.map((record) => record.previewFreshnessEvent), [
        "poke_received",
        "poke_accepted",
        "poke_received",
        "poke_skipped",
      ]);
      const [received, accepted, skippedReceived, skipped] = records;
      assertExists(received);
      assertExists(accepted);
      assertExists(skippedReceived);
      assertExists(skipped);
      assertEquals(received.pokeId, accepted.pokeId);
      assertEquals(skipped.reason, "other_branch");
      assertEquals(skippedReceived.pokeId, skipped.pokeId);
      assertEquals(typeof received.replicaId, "string");
      assertEquals(typeof received.sourceId, "string");
      assertEquals(JSON.stringify(records).includes("private.tsx"), false);
      manager.dispose();
    } finally {
      unsubscribe();
    }
  });

  it("records a receipt with a reason when a retired credential drops the poke", () => {
    const records: Record<string, unknown>[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((entry) => {
      if (entry.context?.previewFreshnessEvent) records.push(entry.context);
    });
    try {
      const manager = createWebSocketManager({
        invalidationCallbacks: { isCredentialExpired: () => true, evictCurrentAdapter: () => {} },
      });
      manager.connect("project-1");
      const socket = MockWebSocket.instances[0];
      assertExists(socket);
      deliverPoke(socket, { branchName: "main", timestamp: 1 });
      assertEquals(records.map((record) => [record.previewFreshnessEvent, record.reason]), [
        ["poke_received", undefined],
        ["poke_skipped", "credential_unusable"],
      ]);
      const [received, skipped] = records;
      assertExists(received);
      assertExists(skipped);
      assertEquals(received.pokeId, skipped.pokeId);
      manager.dispose();
    } finally {
      unsubscribe();
    }
  });

  for (
    const [mode, data] of [
      ["selective", { changedPaths: ["app/page.tsx"], branchName: "main" }],
      ["full", { branchName: "main" }],
    ] as const
  ) {
    it(`records invalidation completion for the ${mode} path`, async () => {
      const records: Record<string, unknown>[] = [];
      const unsubscribe = __subscribeLogRecordEmitter((entry) => {
        if (entry.context?.previewFreshnessEvent) records.push(entry.context);
      });
      try {
        const manager = createWebSocketManager();
        manager.connect("project-1");
        const socket = MockWebSocket.instances[0];
        assertExists(socket);
        deliverPoke(socket, data);
        assertEquals(runOnlyScheduledTimer(), 100);
        for (
          let attempt = 0;
          attempt < 20 &&
          !records.some((record) => record.previewFreshnessEvent === "invalidation_complete");
          attempt++
        ) {
          await flushMicrotasks();
        }
        const accepted = records.find((record) => record.previewFreshnessEvent === "poke_accepted");
        const completed = records.find((record) =>
          record.previewFreshnessEvent === "invalidation_complete"
        );
        assertExists(accepted);
        assertExists(completed);
        assertEquals(completed.sourceId, accepted.sourceId);
        assertEquals(completed.replicaId, accepted.replicaId);
        manager.dispose();
      } finally {
        unsubscribe();
      }
    });
  }

  it("does not log fields from valid WebSocket poke payloads", () => {
    const sentinel = "VF_WS_PAYLOAD_MUST_NOT_REACH_LOGS_38c1";
    const originalMethods = {
      debug: console.debug,
      log: console.log,
      warn: console.warn,
      error: console.error,
    };
    const output: string[] = [];
    const capture = (...args: unknown[]) => {
      output.push(args.map((arg) => typeof arg === "string" ? arg : JSON.stringify(arg)).join(" "));
    };
    console.debug = capture;
    console.log = capture;
    console.warn = capture;
    console.error = capture;

    try {
      withJsonLogFormat(() => {
        const manager = createWebSocketManager();
        manager.connect("project-1");
        const socket = MockWebSocket.instances[0];
        assertExists(socket);

        socket.onmessage?.call(
          socket as unknown as WebSocket,
          new MessageEvent("message", {
            data: JSON.stringify({
              type: "poke",
              data: {
                changedPaths: [`pages/${sentinel}.tsx`],
                entityId: sentinel,
                entityType: sentinel,
                action: sentinel,
                branchId: sentinel,
                branchName: "main",
                releaseId: sentinel,
                environmentName: sentinel,
              },
            }),
          }),
        );
        manager.dispose();
      });

      assertEquals(output.join("\n").includes(sentinel), false);
    } finally {
      console.debug = originalMethods.debug;
      console.log = originalMethods.log;
      console.warn = originalMethods.warn;
      console.error = originalMethods.error;
    }
  });

  it("should reset consecutive failures on open", () => {
    const manager = createWebSocketManager();
    manager.connect("project-1");

    // First close to create a failure
    const socket1 = MockWebSocket.instances[0];
    assertExists(socket1);
    socket1.emitClose();

    // Run timer to reconnect
    runOnlyScheduledTimer();

    // Second socket opens successfully
    const socket2 = MockWebSocket.instances[1];
    assertExists(socket2);
    socket2.onopen?.call(socket2 as unknown as WebSocket, new Event("open"));

    // Close again - delay should reset to 5000 (first failure)
    socket2.emitClose();

    // Find the reconnect timer among scheduled timers (may have heartbeat too)
    const timers = Array.from(scheduledTimers.values());
    const reconnectTimer = timers.find((t) => t.delay === 5000);
    assertExists(reconnectTimer);

    manager.dispose();
  });

  it("should handle error event without crashing", () => {
    const manager = createWebSocketManager();
    manager.connect("project-1");

    const socket = MockWebSocket.instances[0];
    assertExists(socket);

    // Simulate error
    socket.onerror?.call(socket as unknown as WebSocket, new Event("error"));

    // Should not crash
    manager.dispose();
  });

  it("should reset failure counter after reaching max failures", () => {
    const manager = createWebSocketManager();
    manager.connect("project-1");

    // Simulate 10 failures
    for (let i = 0; i < 10; i++) {
      const socket = MockWebSocket.instances.at(-1);
      assertExists(socket);
      socket.emitClose();
      runOnlyScheduledTimer();
    }

    // On the next connect, the counter should have been reset
    // The 11th socket close should use the base delay (5000)
    const socket = MockWebSocket.instances.at(-1);
    assertExists(socket);
    socket.emitClose();
    const delay = runOnlyScheduledTimer();
    assertEquals(delay, 5000);

    manager.dispose();
  });

  it("should handle WebSocket constructor throwing", () => {
    const OriginalMockWebSocket = (globalThis as any).WebSocket;
    (globalThis as any).WebSocket = function () {
      throw new Error("Connection failed");
    };

    try {
      const manager = createWebSocketManager();
      manager.connect("project-1");

      // Should have scheduled a reconnect timer
      assertEquals(scheduledTimers.size, 1);
      const [, timer] = Array.from(scheduledTimers.entries())[0]!;
      assertEquals(timer.delay, 5000);

      manager.dispose();
    } finally {
      (globalThis as any).WebSocket = OriginalMockWebSocket;
    }
  });

  it("should include projectSlug in connection lifecycle logs", () => {
    const debugCapture = captureConsoleMethod("debug");
    const logCapture = captureConsoleMethod("log");
    const warnCapture = captureConsoleMethod("warn");

    try {
      withJsonLogFormat(() => {
        const manager = createWebSocketManager();
        manager.connect("project-1");

        const connectEntry = JSON.parse(debugCapture.getOutput()) as {
          message: string;
          projectSlug?: string;
        };
        assertEquals(connectEntry.message, "Connecting to WebSocket");
        assertEquals(connectEntry.projectSlug, "test-project");

        const socket = MockWebSocket.instances[0];
        assertExists(socket);

        debugCapture.reset();
        socket.emitClose();

        const closeEntry = JSON.parse(warnCapture.getOutput()) as {
          message: string;
          projectSlug?: string;
          project_id?: string;
          context?: {
            delayMs?: number;
            consecutiveFailures?: number;
            projectId?: string;
            url?: string;
          };
        };
        assertEquals(closeEntry.message, "WebSocket reconnect scheduled after close");
        assertEquals(closeEntry.projectSlug, "test-project");
        assertEquals(closeEntry.project_id, "project-1");
        assertEquals(closeEntry.context?.projectId, "project-1");
        assertEquals(closeEntry.context?.url, "wss://api.example.com/ws/project-1/events");
        assertEquals(closeEntry.context?.delayMs, 5000);
        assertEquals(closeEntry.context?.consecutiveFailures, 1);

        logCapture.reset();
        runOnlyScheduledTimer();
        const reconnectedSocket = MockWebSocket.instances[1];
        assertExists(reconnectedSocket);
        reconnectedSocket.onopen?.call(
          reconnectedSocket as unknown as WebSocket,
          new Event("open"),
        );

        const recoveryEntry = JSON.parse(logCapture.getOutput()) as {
          message: string;
          projectSlug?: string;
          project_id?: string;
          context?: {
            consecutiveFailures?: number;
            projectId?: string;
          };
        };
        assertEquals(recoveryEntry.message, "WebSocket reconnect recovered");
        assertEquals(recoveryEntry.projectSlug, "test-project");
        assertEquals(recoveryEntry.project_id, "project-1");
        assertEquals(recoveryEntry.context?.projectId, "project-1");
        assertEquals(recoveryEntry.context?.consecutiveFailures, 1);

        warnCapture.reset();
        socket.onerror?.call(socket as unknown as WebSocket, new Event("error"));

        const errorEntry = JSON.parse(warnCapture.getOutput()) as {
          message: string;
          projectSlug?: string;
        };
        assertEquals(errorEntry.message, "WebSocket error");
        assertEquals(errorEntry.projectSlug, "test-project");

        manager.dispose();
      });
    } finally {
      debugCapture.restore();
      logCapture.restore();
      warnCapture.restore();
    }
  });

  it("redacts WebSocket URL credentials from reconnect warnings", () => {
    const warnCapture = captureConsoleMethod("warn");

    try {
      withJsonLogFormat(() => {
        const manager = createWebSocketManager({
          apiBaseUrl: "https://user:secret@api.example.com/api",
        });
        manager.connect("project-1");

        const socket = MockWebSocket.instances[0];
        assertExists(socket);
        socket.emitClose();

        const rawLog = warnCapture.getOutput();
        assertEquals(rawLog.includes("user:secret"), false);
        assertEquals(rawLog.includes("secret@"), false);

        const closeEntry = JSON.parse(rawLog) as {
          message: string;
          context?: {
            url?: string;
          };
        };
        assertEquals(closeEntry.message, "WebSocket reconnect scheduled after close");
        assertEquals(closeEntry.context?.url, "wss://api.example.com/ws/project-1/events");

        manager.dispose();
      });
    } finally {
      warnCapture.restore();
    }
  });

  it("should include projectSlug when WebSocket connection setup fails", () => {
    const warnCapture = captureConsoleMethod("warn");
    const OriginalMockWebSocket = (globalThis as any).WebSocket;
    (globalThis as any).WebSocket = function () {
      throw new Error("Connection failed");
    };

    try {
      withJsonLogFormat(() => {
        const manager = createWebSocketManager();
        manager.connect("project-1");

        const entry = JSON.parse(warnCapture.getOutput()) as {
          message: string;
          projectSlug?: string;
        };
        assertEquals(entry.message, "Failed to connect WebSocket");
        assertEquals(entry.projectSlug, "test-project");

        manager.dispose();
      });
    } finally {
      (globalThis as any).WebSocket = OriginalMockWebSocket;
      warnCapture.restore();
    }
  });

  it("should derive ws:// from http:// base URL", () => {
    const cache = {
      deleteByPrefixAsync: async () => 0,
      deleteByPrefixAndSuffixAsync: async () => 0,
    } as unknown as FileCache;

    const client = {
      getProjectId: () => "project-1",
      listAllFiles: async () => [],
    } as unknown as VeryfrontApiClient;

    const manager = new WebSocketManager({
      apiBaseUrl: "http://api.example.com/api",
      apiToken: "test-token",
      projectSlug: "test-project",
      cache,
      client,
      invalidationCallbacks: {},
      getContentContext: () => ({
        sourceType: "branch",
        projectSlug: "test-project",
        branch: "main",
      }),
      getContentSource: () => ({ type: "branch", branch: "main" }),
      getProjectDir: () => undefined,
      clearMemoryCaches: () => {},
      replaceSourceSnapshot: async () => 0,
      createWebSocket: (url, protocols) => new globalThis.WebSocket(url, protocols),
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances.at(-1);
    assertExists(socket);

    // http:// base URL should produce ws:// WebSocket URL
    assertEquals(socket.url.startsWith("ws://"), true);
    // Token is sent via subprotocol, not query string
    assertEquals(socket.url.includes("token="), false);
    assertEquals(socket.protocols, ["bearer-test-token"]);

    manager.dispose();
  });

  it("uses the latest API token when opening a WebSocket", () => {
    const manager = createWebSocketManager();

    manager.connect("project-1");
    let socket = MockWebSocket.instances.at(-1);
    assertExists(socket);
    assertEquals(socket.protocols, ["bearer-test-token"]);

    manager.setApiToken("fresh-request-token");
    socket.emitClose();

    runOnlyScheduledTimer();

    socket = MockWebSocket.instances.at(-1);
    assertExists(socket);
    assertEquals(socket.protocols, ["bearer-fresh-request-token"]);

    manager.dispose();
  });

  it("should derive wss:// from https:// base URL", () => {
    const cache = {
      deleteByPrefixAsync: async () => 0,
      deleteByPrefixAndSuffixAsync: async () => 0,
    } as unknown as FileCache;

    const client = {
      getProjectId: () => "project-1",
      listAllFiles: async () => [],
    } as unknown as VeryfrontApiClient;

    const manager = new WebSocketManager({
      apiBaseUrl: "https://api.example.com/api",
      apiToken: "test-token",
      projectSlug: "test-project",
      cache,
      client,
      invalidationCallbacks: {},
      getContentContext: () => ({
        sourceType: "branch",
        projectSlug: "test-project",
        branch: "main",
      }),
      getContentSource: () => ({ type: "branch", branch: "main" }),
      getProjectDir: () => undefined,
      clearMemoryCaches: () => {},
      replaceSourceSnapshot: async () => 0,
      createWebSocket: (url, protocols) => new globalThis.WebSocket(url, protocols),
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances.at(-1);
    assertExists(socket);

    // https:// base URL should produce wss:// WebSocket URL
    assertEquals(socket.url.startsWith("wss://"), true);

    manager.dispose();
  });

  it("should keep ws:// for K8s internal service hostnames", () => {
    const cache = {
      deleteByPrefixAsync: async () => 0,
      deleteByPrefixAndSuffixAsync: async () => 0,
    } as unknown as FileCache;

    const client = {
      getProjectId: () => "project-1",
      listAllFiles: async () => [],
    } as unknown as VeryfrontApiClient;

    const manager = new WebSocketManager({
      apiBaseUrl: "http://veryfront-api:80",
      apiToken: "test-token",
      projectSlug: "test-project",
      cache,
      client,
      invalidationCallbacks: {},
      getContentContext: () => ({
        sourceType: "branch",
        projectSlug: "test-project",
        branch: "main",
      }),
      getContentSource: () => ({ type: "branch", branch: "main" }),
      getProjectDir: () => undefined,
      clearMemoryCaches: () => {},
      replaceSourceSnapshot: async () => 0,
      createWebSocket: (url, protocols) => new globalThis.WebSocket(url, protocols),
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances.at(-1);
    assertExists(socket);

    // K8s internal service (http://) should stay as ws://
    assertEquals(socket.url.startsWith("ws://"), true);

    manager.dispose();
  });

  it("should keep ws:// for localhost connections", () => {
    const cache = {
      deleteByPrefixAsync: async () => 0,
      deleteByPrefixAndSuffixAsync: async () => 0,
    } as unknown as FileCache;

    const client = {
      getProjectId: () => "project-1",
      listAllFiles: async () => [],
    } as unknown as VeryfrontApiClient;

    const manager = new WebSocketManager({
      apiBaseUrl: "http://localhost:8080/api",
      apiToken: "test-token",
      projectSlug: "test-project",
      cache,
      client,
      invalidationCallbacks: {},
      getContentContext: () => ({
        sourceType: "branch",
        projectSlug: "test-project",
        branch: "main",
      }),
      getContentSource: () => ({ type: "branch", branch: "main" }),
      getProjectDir: () => undefined,
      clearMemoryCaches: () => {},
      replaceSourceSnapshot: async () => 0,
      createWebSocket: (url, protocols) => new globalThis.WebSocket(url, protocols),
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances.at(-1);
    assertExists(socket);

    // localhost should stay as ws://
    assertEquals(socket.url.startsWith("ws://"), true);

    manager.dispose();
  });

  it("should keep ws:// for IPv6 loopback connections", () => {
    const cache = {
      deleteByPrefixAsync: async () => 0,
      deleteByPrefixAndSuffixAsync: async () => 0,
    } as unknown as FileCache;

    const client = {
      getProjectId: () => "project-1",
      listAllFiles: async () => [],
    } as unknown as VeryfrontApiClient;

    const manager = new WebSocketManager({
      apiBaseUrl: "http://[::1]:8080/api",
      apiToken: "test-token",
      projectSlug: "test-project",
      cache,
      client,
      invalidationCallbacks: {},
      getContentContext: () => ({
        sourceType: "branch",
        projectSlug: "test-project",
        branch: "main",
      }),
      getContentSource: () => ({ type: "branch", branch: "main" }),
      getProjectDir: () => undefined,
      clearMemoryCaches: () => {},
      replaceSourceSnapshot: async () => 0,
      createWebSocket: (url, protocols) => new globalThis.WebSocket(url, protocols),
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances.at(-1);
    assertExists(socket);

    // IPv6 loopback should stay as ws://
    assertEquals(socket.url.startsWith("ws://"), true);

    manager.dispose();
  });

  it("invalidates a poked branch without reloading a different active branch", async () => {
    let clearCalls = 0;
    let reloadCalls = 0;
    const deletedPrefixes: string[] = [];
    const manager = createWebSocketManager({
      branch: "feature-x",
      clearMemoryCaches: () => {
        clearCalls++;
      },
      invalidationCallbacks: {
        triggerReload: () => {
          reloadCalls++;
        },
      },
      cache: {
        deleteByPrefixAsync: (prefix: string) => {
          deletedPrefixes.push(prefix);
          return Promise.resolve(0);
        },
      },
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances[0];
    assertExists(socket);

    deliverPoke(socket, { changedPaths: ["app/page.tsx"], branchName: "main" });

    assertEquals(clearCalls, 0, "a poke for another branch must not flush the preview caches");
    assertEquals(reloadCalls, 0, "a poke for another branch must not republish a reload");
    await Promise.resolve();
    assertEquals(deletedPrefixes, [
      "file:branch:test-project:main",
      "stat:branch:test-project:main",
      "dir:branch:test-project:main",
      "files:branch:test-project:main",
    ]);

    manager.dispose();
  });

  it("clears encoded listing keys on a broad publish for slugs that need encoding", async () => {
    const longEnvironment = "e".repeat(300);
    const listingKeys = (projectSlug: string): string[] => [
      buildFileListCacheKey({ sourceType: "release", projectSlug, releaseId: "rel-1" }),
      buildFileListCacheKey({
        sourceType: "environment",
        projectSlug,
        environmentName: "production",
        releaseId: "rel-1",
      }),
      buildFileListCacheKey({
        sourceType: "environment",
        projectSlug,
        environmentName: longEnvironment,
        releaseId: "rel-1",
      }),
    ];

    for (const projectSlug of ["acme:shop", "tenant-vf-sanitized"]) {
      const published = listingKeys(projectSlug);
      assertEquals(published.some((key) => key.includes(":encoded:")), true);
      assertEquals(published.some((key) => key.includes(":hashed:")), true);
      const otherProjects = [...listingKeys("acme"), ...listingKeys("tenant")];
      const keys = new Set([...published, ...otherProjects]);
      const manager = createWebSocketManager({
        projectSlug,
        cache: {
          deleteByPrefixAsync: (prefix: string) => {
            let deleted = 0;
            for (const key of keys) {
              if (key.startsWith(prefix) && keys.delete(key)) deleted++;
            }
            return Promise.resolve(deleted);
          },
        },
      });

      manager.connect("project-1");
      const socket = MockWebSocket.instances.at(-1);
      assertExists(socket);

      deliverPoke(socket, { entityType: "deployment" });
      await Promise.resolve();

      assertEquals([...keys].sort(), otherProjects.sort(), projectSlug);
      manager.dispose();
    }
  });

  it("keeps another project's operation keys on a broad publish for a colon slug", async () => {
    const builders = [buildFileCacheKeyPrefix, buildStatCacheKeyPrefix, buildDirCacheKeyPrefix];
    const operationKeys = (projectSlug: string): string[] =>
      builders.flatMap((build) => [
        `${build({ sourceType: "release", projectSlug, releaseId: "shop" })}:app/page.tsx`,
        `${
          build({
            sourceType: "environment",
            projectSlug,
            environmentName: "shop",
            releaseId: "rel-1",
          })
        }:app/page.tsx`,
      ]);
    const published = operationKeys("acme:shop");
    const otherProject = operationKeys("acme");
    const keys = new Set([...published, ...otherProject]);
    const manager = createWebSocketManager({
      projectSlug: "acme:shop",
      cache: {
        deleteByPrefixAsync: (prefix: string) => {
          let deleted = 0;
          for (const key of keys) {
            if (key.startsWith(prefix) && keys.delete(key)) deleted++;
          }
          return Promise.resolve(deleted);
        },
      },
    });
    try {
      manager.connect("project-1");
      const socket = MockWebSocket.instances.at(-1);
      assertExists(socket);
      deliverPoke(socket, { entityType: "deployment" });
      for (const key of otherProject) assertEquals(isPrefixBeingInvalidated(key), false);
      await flushMicrotasks();
      assertEquals([...keys].sort(), otherProject.sort());
    } finally {
      manager.dispose();
    }
  });

  it("blocks all derived reads until an inactive branch cache clear completes", async () => {
    const deletions = new Map<string, PromiseWithResolvers<number>>();
    const manager = createWebSocketManager({
      branch: "feature-x",
      cache: {
        deleteByPrefixAsync: (prefix: string) => {
          const deletion = Promise.withResolvers<number>();
          deletions.set(prefix, deletion);
          return deletion.promise;
        },
      },
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances[0];
    assertExists(socket);
    deliverPoke(socket, { changedPaths: ["app/page.tsx"], branchName: "main" });

    for (
      const prefix of [
        "file:branch:test-project:main",
        "stat:branch:test-project:main",
        "dir:branch:test-project:main",
      ]
    ) {
      assertEquals(isPrefixBeingInvalidated(prefix), true);
    }

    for (const deletion of deletions.values()) deletion.resolve(0);
    await flushMicrotasks();

    for (
      const prefix of [
        "file:branch:test-project:main",
        "stat:branch:test-project:main",
        "dir:branch:test-project:main",
      ]
    ) {
      assertEquals(isPrefixBeingInvalidated(prefix), false);
    }
    manager.dispose();
  });

  it("retains derived read blocks when an inactive branch cache clear fails", async () => {
    const manager = createWebSocketManager({
      branch: "feature-x",
      cache: {
        deleteByPrefixAsync: (prefix: string) =>
          prefix.startsWith("stat:")
            ? Promise.reject(new Error("cache unavailable"))
            : Promise.resolve(0),
      },
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances[0];
    assertExists(socket);
    deliverPoke(socket, { changedPaths: ["app/page.tsx"], branchName: "main" });
    await flushMicrotasks();

    for (
      const prefix of [
        "file:branch:test-project:main",
        "stat:branch:test-project:main",
        "dir:branch:test-project:main",
      ]
    ) {
      assertEquals(isPrefixBeingInvalidated(prefix), true);
    }
    manager.dispose();
  });

  it("retains the accepted request branch through debounced invalidation", async () => {
    let clearCalls = 0;
    let effectiveBranch = "feature-x";
    let reloadBranch: string | null | undefined;
    const manager = createWebSocketManager({
      branch: "main",
      getEffectiveContentContext: () => ({
        sourceType: "branch",
        projectSlug: "test-project",
        branch: effectiveBranch,
      }),
      clearMemoryCaches: () => {
        clearCalls++;
      },
      invalidationCallbacks: {
        triggerReload: (_paths, context) => {
          reloadBranch = context?.branch;
        },
      },
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances[0];
    assertExists(socket);
    deliverPoke(socket, { changedPaths: ["app/page.tsx"], branchName: "feature-x" });

    assertEquals(clearCalls, 1);
    effectiveBranch = "feature-y";
    assertEquals(runOnlyScheduledTimer(), 100);
    await flushMicrotasks();
    assertEquals(reloadBranch, "feature-x");
    manager.dispose();
  });

  it("queues selective invalidations separately for overlapping request branches", async () => {
    let effectiveBranch = "feature-a";
    const reloadBranches: Array<string | null | undefined> = [];
    const manager = createWebSocketManager({
      branch: "main",
      getEffectiveContentContext: () => ({
        sourceType: "branch",
        projectSlug: "test-project",
        branch: effectiveBranch,
      }),
      invalidationCallbacks: {
        triggerReload: (_paths, context) => reloadBranches.push(context?.branch),
      },
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances[0];
    assertExists(socket);
    deliverPoke(socket, { changedPaths: ["app/a.tsx"], branchName: "feature-a" });
    effectiveBranch = "feature-b";
    deliverPoke(socket, { changedPaths: ["app/b.tsx"], branchName: "feature-b" });

    assertEquals(runOnlyScheduledTimer(), 100);
    for (let attempt = 0; attempt < 20 && reloadBranches.length < 2; attempt++) {
      await Promise.resolve();
    }
    assertEquals(reloadBranches, ["feature-a", "feature-b"]);
    manager.dispose();
  });

  it("continues queued branch invalidations after one batch fails", async () => {
    let effectiveBranch = "feature-a";
    const reloadBranches: Array<string | null | undefined> = [];
    const manager = createWebSocketManager({
      branch: "main",
      getEffectiveContentContext: () => ({
        sourceType: "branch",
        projectSlug: "test-project",
        branch: effectiveBranch,
      }),
      invalidationCallbacks: {
        triggerReload: (_paths, context) => {
          if (context?.branch === "feature-a") throw new Error("first branch reload failed");
          reloadBranches.push(context?.branch);
        },
      },
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances[0];
    assertExists(socket);
    deliverPoke(socket, { changedPaths: ["app/a.tsx"], branchName: "feature-a" });
    effectiveBranch = "feature-b";
    deliverPoke(socket, { changedPaths: ["app/b.tsx"], branchName: "feature-b" });

    assertEquals(runOnlyScheduledTimer(), 100);
    for (let attempt = 0; attempt < 20 && reloadBranches.length < 1; attempt++) {
      await Promise.resolve();
    }
    assertEquals(reloadBranches, ["feature-b"]);
    manager.dispose();
  });

  it("retains the accepted request branch through full invalidation", async () => {
    let effectiveBranch = "feature-a";
    let reloadBranch: string | null | undefined;
    const manager = createWebSocketManager({
      branch: "main",
      getEffectiveContentContext: () => ({
        sourceType: "branch",
        projectSlug: "test-project",
        branch: effectiveBranch,
      }),
      invalidationCallbacks: {
        triggerReload: (_paths, context) => {
          reloadBranch = context?.branch;
        },
      },
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances[0];
    assertExists(socket);
    deliverPoke(socket, { branchName: "feature-a" });
    effectiveBranch = "feature-b";

    assertEquals(runOnlyScheduledTimer(), 100);
    await flushMicrotasks();
    assertEquals(reloadBranch, "feature-a");
    manager.dispose();
  });

  it("continues queued full branch invalidations after one batch fails", async () => {
    let effectiveBranch = "feature-a";
    const reloadBranches: Array<string | null | undefined> = [];
    const manager = createWebSocketManager({
      branch: "main",
      getEffectiveContentContext: () => ({
        sourceType: "branch",
        projectSlug: "test-project",
        branch: effectiveBranch,
      }),
      invalidationCallbacks: {
        triggerReload: (_paths, context) => {
          if (context?.branch === "feature-a") throw new Error("first branch reload failed");
          reloadBranches.push(context?.branch);
        },
      },
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances[0];
    assertExists(socket);
    deliverPoke(socket, { branchName: "feature-a" });
    effectiveBranch = "feature-b";
    deliverPoke(socket, { branchName: "feature-b" });

    assertEquals(runOnlyScheduledTimer(), 100);
    for (let attempt = 0; attempt < 20 && reloadBranches.length < 1; attempt++) {
      await Promise.resolve();
    }
    assertEquals(reloadBranches, ["feature-b"]);
    manager.dispose();
  });

  for (const mode of ["full", "selective"] as const) {
    it(`finalizes ${mode} invalidation and processes later pokes while reload is pending`, async () => {
      let resolveReload!: () => void;
      const pendingReload = new Promise<void>((resolve) => {
        resolveReload = resolve;
      });
      let reloadCalls = 0;
      let evictions = 0;
      const manager = createWebSocketManager({
        invalidationCallbacks: {
          triggerReload: () => {
            reloadCalls++;
            return reloadCalls === 1 ? pendingReload : Promise.resolve();
          },
          evictCurrentAdapter: () => {
            evictions++;
          },
        },
      });
      const poke = mode === "selective"
        ? { branchName: "main", changedPaths: ["app/page.tsx"] }
        : { branchName: "main" };
      const eventLoopTurn = () => new Promise<void>((resolve) => originalSetTimeout(resolve, 0));
      try {
        manager.connect("project-1");
        const socket = MockWebSocket.instances[0];
        assertExists(socket);
        deliverPoke(socket, poke);
        assertEquals(runOnlyScheduledTimer(), 100);
        await eventLoopTurn();
        assertEquals(reloadCalls, 1);
        assertEquals(evictions, 1, "reload completion must not delay adapter eviction");
        assertEquals(isPrefixBeingInvalidated("file:branch:test-project:main"), false);
        const ackCount = () =>
          socket.sentMessages.map((message) => JSON.parse(message))
            .filter((message) => message.type === "poke_ack").length;
        assertEquals(ackCount(), 1);

        deliverPoke(socket, poke);
        assertEquals(runOnlyScheduledTimer(), 100);
        await eventLoopTurn();
        assertEquals(reloadCalls, 2);
        assertEquals(evictions, 2);
        assertEquals(ackCount(), 2);
        assertEquals(isPrefixBeingInvalidated("file:branch:test-project:main"), false);

        resolveReload();
        await eventLoopTurn();
        assertEquals(evictions, 2, "settling an older reload must not evict a newer adapter");
        assertEquals(ackCount(), 2);
      } finally {
        resolveReload();
        manager.dispose();
      }
    });

    for (const rejection of [null, new Error("reload failed")]) {
      it(`contains async ${mode} reload rejection (${String(rejection)}) and recovers after reconnect`, async () => {
        const unhandled: unknown[] = [];
        const errors: string[] = [];
        const originalError = console.error;
        const previousFormat = Deno.env.get("LOG_FORMAT");
        Deno.env.set("LOG_FORMAT", "json");
        __resetLoggerConfigForTests();
        console.error = (message: unknown) => errors.push(String(message));
        const onUnhandled = (event: PromiseRejectionEvent): void => {
          unhandled.push(event.reason);
          event.preventDefault();
        };
        globalThis.addEventListener("unhandledrejection", onUnhandled);
        let failReload = true;
        let completedReloads = 0;
        let evictions = 0;
        const manager = createWebSocketManager({
          invalidationCallbacks: {
            triggerReload: () => {
              if (failReload) return Promise.reject(rejection);
              completedReloads++;
              return Promise.resolve();
            },
            evictCurrentAdapter: () => {
              evictions++;
            },
          },
        });
        const poke = mode === "selective"
          ? { branchName: "main", changedPaths: ["app/page.tsx"] }
          : { branchName: "main" };
        const eventLoopTurn = () => new Promise<void>((resolve) => originalSetTimeout(resolve, 0));

        try {
          manager.connect("project-1");
          const socket = MockWebSocket.instances[0];
          assertExists(socket);
          deliverPoke(socket, poke);
          assertEquals(runOnlyScheduledTimer(), 100);
          await eventLoopTurn();
          assertEquals(unhandled, [], "reload rejection must reach the queue catch");
          const errorEntries = errors.map((entry) => JSON.parse(entry));
          const queuedError = errorEntries.find((entry) =>
            entry.message === `Queued ${mode} invalidation failed`
          );
          assertExists(queuedError);
          assertEquals(queuedError.projectSlug, "test-project");
          assertEquals(isPrefixBeingInvalidated("file:branch:test-project:main"), false);
          assertEquals(evictions, 1, "completed cache invalidation must evict the adapter");
          const acknowledgements = socket.sentMessages.map((message) => JSON.parse(message))
            .filter((message) => message.type === "poke_ack");
          assertEquals(acknowledgements.length, 1);
          assertEquals(acknowledgements[0].data.invalidationType, mode);

          failReload = false;
          deliverPoke(socket, poke);
          assertEquals(runOnlyScheduledTimer(), 100);
          await eventLoopTurn();
          assertEquals(completedReloads, 1, "later pokes must complete on the same socket");

          socket.emitClose();
          assertEquals(runOnlyScheduledTimer(), 5000);
          const reconnectedSocket = MockWebSocket.instances[1];
          assertExists(reconnectedSocket);
          reconnectedSocket.onopen?.call(
            reconnectedSocket as unknown as WebSocket,
            new Event("open"),
          );
          deliverPoke(reconnectedSocket, poke);
          assertEquals(runOnlyScheduledTimer(), 100);
          await eventLoopTurn();
          assertEquals(completedReloads, 2, "later pokes must complete after reconnect");
          assertEquals(unhandled, []);
        } finally {
          manager.dispose();
          globalThis.removeEventListener("unhandledrejection", onUnhandled);
          console.error = originalError;
          if (previousFormat === undefined) Deno.env.delete("LOG_FORMAT");
          else Deno.env.set("LOG_FORMAT", previousFormat);
          __resetLoggerConfigForTests();
        }
      });
    }
  }

  it("ignores branchId-only pokes on the default-branch preview", () => {
    let clearCalls = 0;
    let reloadCalls = 0;
    const manager = createWebSocketManager({
      branch: null,
      clearMemoryCaches: () => {
        clearCalls++;
      },
      invalidationCallbacks: {
        triggerReload: () => {
          reloadCalls++;
        },
      },
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances[0];
    assertExists(socket);

    deliverPoke(socket, { changedPaths: ["app/page.tsx"], branchId: "br-1" });

    assertEquals(
      clearCalls,
      0,
      "a branchId-only poke must not flush the default-branch preview caches",
    );
    assertEquals(reloadCalls, 0, "a branchId-only poke must not republish a reload");

    manager.dispose();
  });

  it("ignores unscoped pokes while previewing a named branch", () => {
    let clearCalls = 0;
    let reloadCalls = 0;
    const manager = createWebSocketManager({
      branch: "feature-x",
      clearMemoryCaches: () => {
        clearCalls++;
      },
      invalidationCallbacks: {
        triggerReload: () => {
          reloadCalls++;
        },
      },
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances[0];
    assertExists(socket);

    deliverPoke(socket, { changedPaths: ["app/page.tsx"] });

    assertEquals(
      clearCalls,
      0,
      "an unscoped poke targets the default branch, not a named branch preview",
    );
    assertEquals(reloadCalls, 0, "an unscoped poke must not republish a reload on a named branch");

    manager.dispose();
  });

  it("accepts a poke scoped to the previewed branch", () => {
    let clearCalls = 0;
    const manager = createWebSocketManager({
      branch: "feature-x",
      clearMemoryCaches: () => {
        clearCalls++;
      },
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances[0];
    assertExists(socket);

    deliverPoke(socket, { changedPaths: ["app/page.tsx"], branchName: "feature-x" });

    assertEquals(clearCalls, 1, "a poke for the previewed branch must flush the preview caches");

    manager.dispose();
  });

  it("includes pregenerated preview stylesheet metadata in reload callbacks", async () => {
    let capturedProject: InvalidationCallbacks extends {
      triggerReload?: (changedPaths?: string[], project?: infer T) => void;
    } ? T | undefined
      : never;
    let capturedChangedPaths: string[] | undefined;
    const styleEvents: string[] = [];

    const manager = createWebSocketManager({
      client: {
        listAllFiles: async () => [{
          path: "app/page.tsx",
          type: "page",
          size: 32,
          updated_at: "2026-03-22T00:00:00.000Z",
          content: "<div class='text-red-500'/>",
        }],
      },
      invalidationCallbacks: {
        clearProjectCSSCache: () => {
          styleEvents.push("invalidate");
        },
        triggerReload: (changedPaths, project) => {
          capturedChangedPaths = changedPaths;
          capturedProject = project;
        },
      },
      replaceSourceSnapshot: () => {
        styleEvents.push("replace-snapshot");
        return Promise.resolve(1);
      },
      pregenerateStyles: async () => {
        styleEvents.push("pregenerate");
        return {
          hash: "hash-1",
          assetPath: "/_vf/css/hash-1.css",
        };
      },
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances[0];
    assertExists(socket);

    socket.onmessage?.call(
      socket as unknown as WebSocket,
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "poke",
          data: {
            changedPaths: ["app/page.tsx"],
            branchName: "main",
          },
        }),
      }),
    );

    assertEquals(runOnlyScheduledTimer(), 100);
    await flushMicrotasks();

    assertEquals(capturedChangedPaths, ["app/page.tsx"]);
    assertEquals(capturedProject?.styleArtifactHash, "hash-1");
    assertEquals(capturedProject?.styleAssetPath, "/_vf/css/hash-1.css");
    // The CSS caches are dropped once, after the new source snapshot is
    // installed: clearing before that would only drop entries a concurrent
    // request can refill from the snapshot the poke is replacing.
    assertEquals(styleEvents, [
      "replace-snapshot",
      "invalidate",
      "pregenerate",
    ]);

    manager.dispose();
  });

  it("does not clear the CSS caches twice when style pre-generation fails", async () => {
    // The catch around the snapshot swap exists for a poke that never reached
    // the clear. Style pre-generation runs after it, so a throw there must not
    // drop the caches a second time.
    const styleEvents: string[] = [];

    const manager = createWebSocketManager({
      client: {
        listAllFiles: async () => [{
          path: "app/page.tsx",
          type: "page",
          size: 32,
          updated_at: "2026-03-22T00:00:00.000Z",
          content: "<div class='text-red-500'/>",
        }],
      },
      invalidationCallbacks: {
        clearProjectCSSCache: () => {
          styleEvents.push("invalidate");
        },
      },
      replaceSourceSnapshot: () => {
        styleEvents.push("replace-snapshot");
        return Promise.resolve(1);
      },
      pregenerateStyles: () => {
        styleEvents.push("pregenerate-failed");
        return Promise.reject(new Error("pre-generation failed"));
      },
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances[0];
    assertExists(socket);

    deliverPoke(socket, { changedPaths: ["app/page.tsx"], branchName: "main" });

    assertEquals(runOnlyScheduledTimer(), 100);
    await flushMicrotasks();

    assertEquals(styleEvents, [
      "replace-snapshot",
      "invalidate",
      "pregenerate-failed",
    ]);

    manager.dispose();
  });

  it("clears the CSS caches when a full invalidation's source fetch fails", async () => {
    const styleEvents: string[] = [];

    const manager = createWebSocketManager({
      client: {
        listAllFiles: () => Promise.reject(new Error("fetch failed")),
      },
      invalidationCallbacks: {
        clearProjectCSSCache: () => {
          styleEvents.push("invalidate");
        },
        triggerReload: () => {
          styleEvents.push("reload");
        },
      },
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances[0];
    assertExists(socket);

    deliverPoke(socket, { branchName: "main" });

    assertEquals(runOnlyScheduledTimer(), 100);
    await flushMicrotasks();

    assertEquals(styleEvents, ["invalidate", "reload"]);
    manager.dispose();
  });

  it("clears the CSS caches when the source fetch fails before any clear ran", async () => {
    const styleEvents: string[] = [];

    const manager = createWebSocketManager({
      client: {
        listAllFiles: () => Promise.reject(new Error("fetch failed")),
      },
      invalidationCallbacks: {
        clearProjectCSSCache: () => {
          styleEvents.push("invalidate");
        },
      },
      replaceSourceSnapshot: () => {
        styleEvents.push("replace-snapshot");
        return Promise.resolve(1);
      },
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances[0];
    assertExists(socket);

    deliverPoke(socket, { changedPaths: ["app/page.tsx"], branchName: "main" });

    assertEquals(runOnlyScheduledTimer(), 100);
    await flushMicrotasks();

    assertEquals(styleEvents, ["invalidate"]);

    manager.dispose();
  });

  it("passes the pre-fetch source generation to selective snapshot replacement", async () => {
    const fetchStarted = Promise.withResolvers<void>();
    const releaseFetch = Promise.withResolvers<ProjectFile[]>();
    let sourceSnapshotVersion = 1;
    let replacementVersion: number | undefined;
    let replacementCacheKey: string | undefined;
    const manager = createWebSocketManager({
      client: {
        listAllFiles: () => {
          fetchStarted.resolve();
          return releaseFetch.promise;
        },
      },
      clearMemoryCaches: () => {
        sourceSnapshotVersion++;
      },
      getFileListCacheKey: () => "files:branch:test-project:feature",
      getSourceSnapshotVersion: () => sourceSnapshotVersion,
      replaceSourceSnapshot: (cacheKey, _files, expectedSnapshotVersion) => {
        replacementCacheKey = cacheKey;
        replacementVersion = expectedSnapshotVersion;
        return Promise.resolve(
          expectedSnapshotVersion === sourceSnapshotVersion ? sourceSnapshotVersion : undefined,
        );
      },
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances[0];
    assertExists(socket);
    socket.onmessage?.call(
      socket as unknown as WebSocket,
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "poke",
          data: { changedPaths: ["app/page.tsx"], branchName: "main" },
        }),
      }),
    );

    assertEquals(runOnlyScheduledTimer(), 100);
    await fetchStarted.promise;
    sourceSnapshotVersion++;
    releaseFetch.resolve([makeProjectFile("app/page.tsx", "v1")]);
    await flushMicrotasks();

    assertEquals(
      replacementVersion,
      2,
      "replacement must receive the generation captured before the file-list fetch",
    );
    assertEquals(replacementCacheKey, "files:branch:test-project:main");
    manager.dispose();
  });

  it("does not pregenerate styles for a superseded selective snapshot", async () => {
    const fetchStarted = Promise.withResolvers<void>();
    const releaseFetch = Promise.withResolvers<ProjectFile[]>();
    let sourceSnapshotVersion = 1;
    let pregenerateCalls = 0;
    let publishedStyleHash: string | undefined;
    let reloadCalls = 0;
    const manager = createWebSocketManager({
      client: {
        listAllFiles: () => {
          fetchStarted.resolve();
          return releaseFetch.promise;
        },
      },
      clearMemoryCaches: () => {
        sourceSnapshotVersion++;
      },
      getSourceSnapshotVersion: () => sourceSnapshotVersion,
      replaceSourceSnapshot: (_cacheKey, _files, expectedSnapshotVersion) =>
        Promise.resolve(
          expectedSnapshotVersion === sourceSnapshotVersion ? sourceSnapshotVersion : undefined,
        ),
      pregenerateStyles: () => {
        pregenerateCalls++;
        return Promise.resolve({
          hash: "stale-hash",
          assetPath: "/_vf/css/stale-hash.css",
        });
      },
      invalidationCallbacks: {
        triggerReload: (_changedPaths, project) => {
          reloadCalls++;
          publishedStyleHash = project?.styleArtifactHash;
        },
      },
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances[0];
    assertExists(socket);
    const poke = () =>
      socket.onmessage?.call(
        socket as unknown as WebSocket,
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "poke",
            data: { changedPaths: ["app/page.tsx"], branchName: "main" },
          }),
        }),
      );

    poke();
    assertEquals(runOnlyScheduledTimer(), 100);
    await fetchStarted.promise;
    poke();
    releaseFetch.resolve([makeProjectFile("app/page.tsx", "v1")]);
    await flushMicrotasks();

    assertEquals(pregenerateCalls, 0);
    assertEquals(publishedStyleHash, undefined);
    assertEquals(reloadCalls, 0, "a rejected selective snapshot must not publish a reload");
    manager.dispose();
  });

  it("does not publish styles superseded during selective pregeneration", async () => {
    const pregenerationStarted = Promise.withResolvers<void>();
    const releasePregeneration = Promise.withResolvers<{
      hash: string;
      assetPath: string;
    }>();
    let sourceSnapshotVersion = 1;
    let publishedStyleHash: string | undefined;
    let reloadCalls = 0;
    let evictCalls = 0;
    const manager = createWebSocketManager({
      client: {
        listAllFiles: () => Promise.resolve([makeProjectFile("app/page.tsx", "v1")]),
      },
      clearMemoryCaches: () => {
        sourceSnapshotVersion++;
      },
      getSourceSnapshotVersion: () => sourceSnapshotVersion,
      replaceSourceSnapshot: () => {
        sourceSnapshotVersion++;
        return Promise.resolve(sourceSnapshotVersion);
      },
      pregenerateStyles: () => {
        pregenerationStarted.resolve();
        return releasePregeneration.promise;
      },
      invalidationCallbacks: {
        triggerReload: (_changedPaths, project) => {
          reloadCalls++;
          publishedStyleHash = project?.styleArtifactHash;
        },
        evictCurrentAdapter: () => {
          evictCalls++;
          manager.dispose();
        },
      },
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances[0];
    assertExists(socket);
    const poke = () =>
      socket.onmessage?.call(
        socket as unknown as WebSocket,
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "poke",
            data: { changedPaths: ["app/page.tsx"], branchName: "main" },
          }),
        }),
      );

    poke();
    assertEquals(runOnlyScheduledTimer(), 100);
    await pregenerationStarted.promise;
    poke();
    releasePregeneration.resolve({
      hash: "stale-hash",
      assetPath: "/_vf/css/stale-hash.css",
    });
    await flushMicrotasks();

    assertEquals(publishedStyleHash, undefined);
    assertEquals(reloadCalls, 0, "a superseded selective invalidation must not publish a reload");
    assertEquals(evictCalls, 0, "a superseded invalidation must not cancel the newer poke");

    assertEquals(
      runOnlyScheduledTimer(),
      100,
      "the newer selective invalidation must remain queued",
    );
    await flushMicrotasks();
    assertEquals(reloadCalls, 1, "the newer selective invalidation must publish its reload");
    assertEquals(evictCalls, 1, "the adapter may be evicted after the newer invalidation succeeds");
  });

  it("discards full styles superseded during pregeneration", async () => {
    const fetchStarted = Promise.withResolvers<void>();
    const releaseFetch = Promise.withResolvers<ProjectFile[]>();
    const pregenerationStarted = Promise.withResolvers<void>();
    const releasePregeneration = Promise.withResolvers<{
      hash: string;
      assetPath: string;
    }>();
    let sourceSnapshotVersion = 1;
    let replacementVersion: number | undefined;
    let replacementCacheKey: string | undefined;
    let pregenerateCalls = 0;
    let publishedStyleHash: string | undefined;
    let reloadCalls = 0;
    let evictCalls = 0;
    const manager = createWebSocketManager({
      client: {
        listAllFiles: () => {
          fetchStarted.resolve();
          return releaseFetch.promise;
        },
      },
      clearMemoryCaches: () => {
        sourceSnapshotVersion++;
      },
      getFileListCacheKey: () => "files:branch:test-project:feature",
      getSourceSnapshotVersion: () => sourceSnapshotVersion,
      replaceSourceSnapshot: (cacheKey, _files, expectedSnapshotVersion) => {
        replacementCacheKey = cacheKey;
        replacementVersion = expectedSnapshotVersion;
        if (expectedSnapshotVersion !== sourceSnapshotVersion) {
          return Promise.resolve(undefined);
        }
        sourceSnapshotVersion++;
        return Promise.resolve(sourceSnapshotVersion);
      },
      pregenerateStyles: () => {
        pregenerateCalls++;
        pregenerationStarted.resolve();
        return releasePregeneration.promise;
      },
      invalidationCallbacks: {
        triggerReload: (_changedPaths, project) => {
          reloadCalls++;
          publishedStyleHash = project?.styleArtifactHash;
        },
        evictCurrentAdapter: () => {
          evictCalls++;
        },
      },
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances[0];
    assertExists(socket);
    socket.onmessage?.call(
      socket as unknown as WebSocket,
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "poke",
          data: { branchName: "main" },
        }),
      }),
    );

    assertEquals(runOnlyScheduledTimer(), 100);
    await fetchStarted.promise;
    releaseFetch.resolve([makeProjectFile("app/page.tsx", "v1")]);
    await pregenerationStarted.promise;
    socket.onmessage?.call(
      socket as unknown as WebSocket,
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "poke",
          data: { branchName: "main" },
        }),
      }),
    );
    releasePregeneration.resolve({
      hash: "stale-hash",
      assetPath: "/_vf/css/stale-hash.css",
    });
    await flushMicrotasks();

    assertEquals(
      replacementVersion,
      3,
      "replacement must receive the generation captured after the full invalidation clear",
    );
    assertEquals(replacementCacheKey, "files:branch:test-project:main");
    assertEquals(pregenerateCalls, 1);
    assertEquals(publishedStyleHash, undefined);
    assertEquals(reloadCalls, 0, "a superseded full invalidation must not publish a reload");
    assertEquals(evictCalls, 0, "a superseded full invalidation must preserve the newer poke");
    manager.dispose();
  });

  it("evicts the current adapter after successful selective invalidation", async () => {
    let evicted = 0;

    const manager = createWebSocketManager({
      client: {
        listAllFiles: async () => [{
          path: "pages/index.mdx",
          type: "page",
          size: 10,
          updated_at: "2026-04-03T00:00:00.000Z",
          content: "# Hello",
        }],
      },
      invalidationCallbacks: {
        evictCurrentAdapter: () => {
          evicted++;
        },
      },
    });

    manager.connect("project-1");
    const socket = MockWebSocket.instances[0];
    assertExists(socket);

    socket.onmessage?.call(
      socket as unknown as WebSocket,
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "poke",
          data: {
            changedPaths: ["pages/index.mdx"],
            branchName: "main",
          },
        }),
      }),
    );

    assertEquals(runOnlyScheduledTimer(), 100);
    await flushMicrotasks();

    assertEquals(evicted, 1);

    manager.dispose();
  });

  describe("reserved data pokes", () => {
    const runScheduledTimers = (): void => {
      const timers = Array.from(scheduledTimers.entries());
      scheduledTimers.clear();
      for (const [, timer] of timers) timer.callback();
    };

    function createReservedDataManager(
      kind: "data" | "definition" | undefined,
      events: string[],
    ): WebSocketManager {
      return createWebSocketManager({
        client: {
          listAllFiles: () => {
            events.push("list");
            return Promise.resolve([]);
          },
        },
        cache: {
          deleteByPrefixAsync: (prefix: string) => {
            events.push(`delete:${prefix}`);
            return Promise.resolve(0);
          },
        },
        clearMemoryCaches: () => {
          events.push("clear-memory");
        },
        canPatchReservedDataPaths: (paths) =>
          paths.every((path) => path.startsWith("knowledge/") && path.endsWith(".md")),
        refreshReservedDataPaths: (paths) => {
          events.push(`patch:${paths.join(",")}`);
          return Promise.resolve(kind);
        },
        invalidationCallbacks: {
          clearSSRModuleCacheForProject: () => {
            events.push("clear-ssr");
          },
          clearProjectDiscoveryCacheForProject: () => {
            events.push("clear-discovery");
          },
          clearRendererCacheForProject: () => {
            events.push("clear-renderer");
          },
          clearProjectCSSCache: () => {
            events.push("clear-css");
          },
          triggerReload: (changedPaths) => {
            events.push(`reload:${changedPaths?.join(",")}`);
          },
          evictCurrentAdapter: () => {
            events.push("evict");
          },
        },
      });
    }

    async function pokeOnce(manager: WebSocketManager, changedPaths: string[][]) {
      manager.connect("project-1");
      const socket = MockWebSocket.instances[0];
      assertExists(socket);
      for (const paths of changedPaths) {
        deliverPoke(socket, { changedPaths: paths, branchName: "main" });
      }
      runScheduledTimers();
      await flushMicrotasks();
    }

    it("patches data files without clearing, re-listing or evicting the adapter", async () => {
      const events: string[] = [];
      const manager = createReservedDataManager("data", events);
      await pokeOnce(manager, [["knowledge/a.md"], ["knowledge/b.md"]]);

      assertEquals(events, [
        "patch:knowledge/a.md,knowledge/b.md",
        "clear-renderer",
        "reload:knowledge/a.md,knowledge/b.md",
      ]);
      manager.dispose();
    });

    it("drops derived caches for a possible Markdown definition", async () => {
      const events: string[] = [];
      const manager = createReservedDataManager("definition", events);
      await pokeOnce(manager, [["knowledge/agent/AGENT.md"]]);

      assertEquals(events, [
        "patch:knowledge/agent/AGENT.md",
        "clear-ssr",
        "clear-discovery",
        "clear-renderer",
        "clear-css",
        "reload:knowledge/agent/AGENT.md",
      ]);
      manager.dispose();
    });

    it("clears and re-lists when the data files cannot be patched", async () => {
      const events: string[] = [];
      const manager = createReservedDataManager(undefined, events);
      await pokeOnce(manager, [["knowledge/a.md"]]);

      assertEquals(events.slice(0, 2), ["patch:knowledge/a.md", "clear-memory"]);
      assertEquals(events.includes("delete:files:branch:"), true);
      assertEquals(events.includes("list"), true);
      assertEquals(events.at(-1), "evict");
      manager.dispose();
    });

    it("clears and re-lists a batch that also changed source files", async () => {
      const events: string[] = [];
      const manager = createReservedDataManager("data", events);
      await pokeOnce(manager, [["knowledge/a.md"], ["agents/support.ts"]]);

      assertEquals(events[0], "clear-memory");
      assertEquals(events.some((event) => event.startsWith("patch:")), false);
      assertEquals(events.includes("list"), true);
      manager.dispose();
    });
  });

  describe("adapters no request is using", () => {
    const runScheduledTimers = (): void => {
      const timers = Array.from(scheduledTimers.entries());
      scheduledTimers.clear();
      for (const [, timer] of timers) timer.callback();
    };

    function createRunAdapterManager(options: {
      inUse: boolean;
      listCalls: { count: number };
      evictions: { count: number };
      deletedPrefixes?: string[];
    }): WebSocketManager {
      return createWebSocketManager({
        client: {
          listAllFiles: () => {
            options.listCalls.count++;
            return Promise.resolve([makeProjectFile("data/rows.json", "[]")]);
          },
        },
        cache: {
          deleteByPrefixAsync: (prefix: string) => {
            options.deletedPrefixes?.push(prefix);
            return Promise.resolve(0);
          },
        },
        invalidationCallbacks: {
          isAdapterInUse: () => options.inUse,
          evictCurrentAdapter: () => {
            options.evictions.count++;
          },
        },
      });
    }

    it("does not re-list the project for finished-run adapters on a write", async () => {
      const listCalls = { count: 0 };
      const evictions = { count: 0 };
      const deletedPrefixes: string[] = [];
      const finishedRuns = [1, 2, 3].map(() =>
        createRunAdapterManager({ inUse: false, listCalls, evictions, deletedPrefixes })
      );
      for (const manager of finishedRuns) manager.connect("project-1");
      assertEquals(MockWebSocket.instances.length, finishedRuns.length);

      for (const socket of MockWebSocket.instances) {
        deliverPoke(socket, { changedPaths: ["data/rows.json"], branchName: "main" });
      }
      runScheduledTimers();
      await flushMicrotasks();

      assertEquals(listCalls.count, 0, "a finished run's adapter must not list the project");
      assertEquals(
        evictions.count,
        finishedRuns.length,
        "each unused adapter must be evicted so later writes reach none of them",
      );
      assertEquals(
        deletedPrefixes,
        finishedRuns.map(() => "files:branch:"),
        "the pre-write listing must not answer the next read",
      );
      for (const manager of finishedRuns) manager.dispose();
    });

    it("does not re-list the project for an unused adapter on a full invalidation", async () => {
      const listCalls = { count: 0 };
      const evictions = { count: 0 };
      const deletedPrefixes: string[] = [];
      const manager = createRunAdapterManager({
        inUse: false,
        listCalls,
        evictions,
        deletedPrefixes,
      });
      manager.connect("project-1");
      const socket = MockWebSocket.instances[0];
      assertExists(socket);

      deliverPoke(socket, { branchName: "main" });
      runScheduledTimers();
      await flushMicrotasks();

      assertEquals(listCalls.count, 0);
      assertEquals(evictions.count, 1);
      // The poke carries its source, so only that branch's entries are cleared.
      for (const operation of ["file", "stat", "dir"]) {
        assertEquals(deletedPrefixes.includes(`${operation}:branch:test-project:main:`), true);
        for (const sourceType of ["branch", "release", "env"]) {
          assertEquals(deletedPrefixes.includes(`${operation}:${sourceType}:`), false);
          assertEquals(deletedPrefixes.includes(`${operation}:${sourceType}-v2:`), false);
        }
      }
      manager.dispose();
    });

    it("still reloads and clears styles when it skips the re-list", async () => {
      const events: string[] = [];
      const manager = createWebSocketManager({
        client: {
          listAllFiles: () => Promise.reject(new Error("must not list")),
        },
        invalidationCallbacks: {
          isAdapterInUse: () => false,
          clearProjectCSSCache: () => {
            events.push("clear-css");
          },
          triggerReload: (changedPaths) => {
            events.push(`reload:${changedPaths?.join(",")}`);
          },
          evictCurrentAdapter: () => {
            events.push("evict");
          },
        },
      });
      manager.connect("project-1");
      const socket = MockWebSocket.instances[0];
      assertExists(socket);

      deliverPoke(socket, { changedPaths: ["data/rows.json"], branchName: "main" });
      runScheduledTimers();
      await flushMicrotasks();

      assertEquals(events, ["clear-css", "reload:data/rows.json", "evict"]);
      manager.dispose();
    });

    it("evicts an unused adapter even when clearing its styles fails", async () => {
      const evictions = { count: 0 };
      const manager = createWebSocketManager({
        invalidationCallbacks: {
          isAdapterInUse: () => false,
          clearProjectCSSCache: () => Promise.reject(new Error("css store unavailable")),
          evictCurrentAdapter: () => {
            evictions.count++;
          },
        },
      });
      manager.connect("project-1");
      const socket = MockWebSocket.instances[0];
      assertExists(socket);

      deliverPoke(socket, { changedPaths: ["data/rows.json"], branchName: "main" });
      runScheduledTimers();
      await flushMicrotasks();

      assertEquals(evictions.count, 1);
      manager.dispose();
    });

    it("does not evict an unused adapter while a newer write is pending", async () => {
      let sourceSnapshotVersion = 1;
      const firstDeletesStarted = Promise.withResolvers<void>();
      const releaseFirstDeletes = Promise.withResolvers<number>();
      let deleteCalls = 0;
      const evictions = { count: 0 };
      const manager = createWebSocketManager({
        cache: {
          deleteByPrefixAndSuffixAsync: () => {
            deleteCalls++;
            if (deleteCalls > 1) return Promise.resolve(0);
            firstDeletesStarted.resolve();
            return releaseFirstDeletes.promise;
          },
        },
        clearMemoryCaches: () => {
          sourceSnapshotVersion++;
        },
        getSourceSnapshotVersion: () => sourceSnapshotVersion,
        invalidationCallbacks: {
          isAdapterInUse: () => false,
          evictCurrentAdapter: () => {
            evictions.count++;
          },
        },
      });
      manager.connect("project-1");
      const socket = MockWebSocket.instances[0];
      assertExists(socket);

      deliverPoke(socket, { changedPaths: ["data/a.json"], branchName: "main" });
      runScheduledTimers();
      await firstDeletesStarted.promise;
      deliverPoke(socket, { changedPaths: ["data/b.json"], branchName: "main" });
      releaseFirstDeletes.resolve(0);
      await flushMicrotasks();

      assertEquals(evictions.count, 0, "evicting now would cancel the newer write");

      runScheduledTimers();
      await flushMicrotasks();

      assertEquals(evictions.count, 1, "the newer write evicts once it completes");
      manager.dispose();
    });

    it("does not evict an unused adapter when a newer full poke arrives during its deletes", async () => {
      const firstDeletesStarted = Promise.withResolvers<void>();
      const releaseFirstDeletes = Promise.withResolvers<number>();
      let blockDeletes = true;
      const evictions = { count: 0 };
      const manager = createWebSocketManager({
        cache: {
          deleteByPrefixAsync: () => {
            if (!blockDeletes) return Promise.resolve(0);
            firstDeletesStarted.resolve();
            return releaseFirstDeletes.promise;
          },
        },
        invalidationCallbacks: {
          isAdapterInUse: () => false,
          evictCurrentAdapter: () => {
            evictions.count++;
          },
        },
      });
      manager.connect("project-1");
      const socket = MockWebSocket.instances[0];
      assertExists(socket);

      deliverPoke(socket, { branchName: "main" });
      runScheduledTimers();
      await firstDeletesStarted.promise;
      blockDeletes = false;
      deliverPoke(socket, { branchName: "main" });
      releaseFirstDeletes.resolve(0);
      await flushMicrotasks();

      assertEquals(evictions.count, 0, "evicting now would cancel the newer full poke");

      runScheduledTimers();
      await flushMicrotasks();

      assertEquals(evictions.count, 1, "the newer full poke evicts once it completes");
      manager.dispose();
    });

    it("re-lists an active run's adapter once for a burst of writes", async () => {
      const listCalls = { count: 0 };
      const evictions = { count: 0 };
      const manager = createRunAdapterManager({ inUse: true, listCalls, evictions });
      manager.connect("project-1");
      const socket = MockWebSocket.instances[0];
      assertExists(socket);

      for (const path of ["data/a.json", "data/b.json", "data/c.json"]) {
        deliverPoke(socket, { changedPaths: [path], branchName: "main" });
      }
      runScheduledTimers();
      await flushMicrotasks();

      assertEquals(listCalls.count, 1, "one coalesced re-list per active adapter");
      manager.dispose();
    });
  });

  describe("adapters whose credential the API no longer accepts", () => {
    const runScheduledTimers = (): void => {
      const timers = Array.from(scheduledTimers.entries());
      scheduledTimers.clear();
      for (const [, timer] of timers) timer.callback();
    };

    const rejectedCredential = (status: number) =>
      REQUEST_ERROR.create({
        detail: `HTTP ${status}: Invalid authentication token`,
        context: { upstreamStatus: status },
      });

    it("retires an adapter whose credential expired instead of invalidating under it", async () => {
      const cacheCalls: string[] = [];
      const evictions = { count: 0 };
      const domainCacheClears = { count: 0 };
      const manager = createWebSocketManager({
        cache: {
          deleteByPrefixAsync: (prefix: string) => {
            cacheCalls.push(prefix);
            return Promise.resolve(0);
          },
          deleteByPrefixAndSuffixAsync: (prefix: string, suffix: string) => {
            cacheCalls.push(`${prefix}*:${suffix}`);
            return Promise.resolve(0);
          },
        },
        invalidationCallbacks: {
          isCredentialExpired: () => true,
          clearDomainCache: () => {
            domainCacheClears.count++;
          },
          evictCurrentAdapter: () => {
            evictions.count++;
          },
        },
      });
      manager.connect("project-1");
      const socket = MockWebSocket.instances[0];
      assertExists(socket);

      deliverPoke(socket, { changedPaths: ["data/rows.json"], branchName: "main" });
      deliverPoke(socket, { branchName: "main" });
      runScheduledTimers();
      await flushMicrotasks();

      assertEquals(cacheCalls, [], "an expired credential must not reach the cache API");
      assertEquals(evictions.count, 1, "the adapter retires on the first poke after expiry");
      assertEquals(domainCacheClears.count, 2, "the process-wide domain cache is still cleared");
      manager.dispose();
    });

    it("retires an adapter whose credential expired between the poke and its batch", async () => {
      let expired = false;
      const cacheCalls: string[] = [];
      const evictions = { count: 0 };
      const manager = createWebSocketManager({
        cache: {
          deleteByPrefixAsync: (prefix: string) => {
            cacheCalls.push(prefix);
            return Promise.resolve(0);
          },
          deleteByPrefixAndSuffixAsync: (prefix: string, suffix: string) => {
            cacheCalls.push(`${prefix}*:${suffix}`);
            return Promise.resolve(0);
          },
        },
        invalidationCallbacks: {
          isCredentialExpired: () => expired,
          evictCurrentAdapter: () => {
            evictions.count++;
          },
        },
      });
      manager.connect("project-1");
      const socket = MockWebSocket.instances[0];
      assertExists(socket);

      deliverPoke(socket, { changedPaths: ["data/rows.json"], branchName: "main" });
      deliverPoke(socket, { branchName: "main" });
      expired = true;
      runScheduledTimers();
      await flushMicrotasks();

      assertEquals(cacheCalls, [], "a batch that runs after expiry must not reach the cache API");
      assertEquals(evictions.count, 1);
      manager.dispose();
    });

    it("ignores later pokes once the API rejected the adapter's credential", async () => {
      let deleteCalls = 0;
      const evictions = { count: 0 };
      const manager = createWebSocketManager({
        cache: {
          deleteByPrefixAndSuffixAsync: () => {
            deleteCalls++;
            return Promise.reject(rejectedCredential(401));
          },
        },
        invalidationCallbacks: {
          evictCurrentAdapter: () => {
            evictions.count++;
          },
        },
      });
      manager.connect("project-1");
      const socket = MockWebSocket.instances[0];
      assertExists(socket);

      deliverPoke(socket, { changedPaths: ["data/rows.json"], branchName: "main" });
      runScheduledTimers();
      await flushMicrotasks();
      const rejectedCalls = deleteCalls;

      deliverPoke(socket, { changedPaths: ["data/other.json"], branchName: "main" });
      runScheduledTimers();
      await flushMicrotasks();

      assertEquals(deleteCalls, rejectedCalls, "a refused credential is not tried again");
      assertEquals(evictions.count, 1);
      manager.dispose();
    });

    it("retires an adapter whose cross-branch cache clear the API rejected", async () => {
      let deleteCalls = 0;
      const evictions = { count: 0 };
      const manager = createWebSocketManager({
        branch: "feature-x",
        cache: {
          deleteByPrefixAsync: () => {
            deleteCalls++;
            return Promise.reject(rejectedCredential(401));
          },
        },
        invalidationCallbacks: {
          evictCurrentAdapter: () => {
            evictions.count++;
          },
        },
      });
      manager.connect("project-1");
      const socket = MockWebSocket.instances[0];
      assertExists(socket);

      deliverPoke(socket, { changedPaths: ["app/page.tsx"], branchName: "main" });
      await flushMicrotasks();
      const rejectedCalls = deleteCalls;
      deliverPoke(socket, { changedPaths: ["app/other.tsx"], branchName: "main" });
      await flushMicrotasks();

      assertEquals(evictions.count, 1);
      assertEquals(deleteCalls, rejectedCalls, "a refused credential is not tried again");
      manager.dispose();
    });

    it("keeps handling pokes for a standalone adapter that cannot be replaced", async () => {
      let deleteCalls = 0;
      const manager = createWebSocketManager({
        cache: {
          deleteByPrefixAndSuffixAsync: () => {
            deleteCalls++;
            return Promise.reject(rejectedCredential(401));
          },
        },
      });
      manager.connect("project-1");
      const socket = MockWebSocket.instances[0];
      assertExists(socket);

      deliverPoke(socket, { changedPaths: ["data/rows.json"], branchName: "main" });
      runScheduledTimers();
      await flushMicrotasks();
      const firstCalls = deleteCalls;
      deliverPoke(socket, { changedPaths: ["data/other.json"], branchName: "main" });
      runScheduledTimers();
      await flushMicrotasks();

      assertEquals(firstCalls > 0, true);
      // The second batch also repeats the first, which failed.
      assertEquals(
        deleteCalls >= firstCalls * 2,
        true,
        "a recovered credential must still invalidate",
      );
      manager.dispose();
    });

    it("evicts an adapter whose queued invalidation the API rejected for its credential", async () => {
      for (const status of [401, 403]) {
        const evictions = { count: 0 };
        const manager = createWebSocketManager({
          cache: {
            deleteByPrefixAndSuffixAsync: () => Promise.reject(rejectedCredential(status)),
          },
          invalidationCallbacks: {
            isCredentialExpired: () => false,
            evictCurrentAdapter: () => {
              evictions.count++;
            },
          },
        });
        manager.connect("project-1");
        const socket = MockWebSocket.instances.at(-1);
        assertExists(socket);

        deliverPoke(socket, { changedPaths: ["data/rows.json"], branchName: "main" });
        runScheduledTimers();
        await flushMicrotasks();

        assertEquals(evictions.count, 1, `HTTP ${status} retires the adapter`);
        manager.dispose();
      }
    });

    it("evicts an adapter whose queued full invalidation the API rejected", async () => {
      const evictions = { count: 0 };
      const manager = createWebSocketManager({
        cache: {
          deleteByPrefixAsync: () => Promise.reject(rejectedCredential(401)),
        },
        invalidationCallbacks: {
          evictCurrentAdapter: () => {
            evictions.count++;
          },
        },
      });
      manager.connect("project-1");
      const socket = MockWebSocket.instances[0];
      assertExists(socket);

      deliverPoke(socket, { branchName: "main" });
      runScheduledTimers();
      await flushMicrotasks();

      assertEquals(evictions.count, 1);
      manager.dispose();
    });

    it("keeps an adapter whose invalidation failed for another reason", async () => {
      const evictions = { count: 0 };
      const manager = createWebSocketManager({
        cache: {
          deleteByPrefixAndSuffixAsync: () => Promise.reject(rejectedCredential(502)),
        },
        invalidationCallbacks: {
          evictCurrentAdapter: () => {
            evictions.count++;
          },
        },
      });
      manager.connect("project-1");
      const socket = MockWebSocket.instances[0];
      assertExists(socket);

      deliverPoke(socket, { changedPaths: ["data/rows.json"], branchName: "main" });
      runScheduledTimers();
      await flushMicrotasks();

      assertEquals(evictions.count, 0, "a backend outage says nothing about the credential");
      manager.dispose();
    });
  });
});
