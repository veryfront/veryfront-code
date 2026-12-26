import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { RedisClient } from "veryfront/internal/extensions/distributed";
import { openRedisClient } from "./redis-client-manager.ts";
import { createRedisRuntimeProvider, withNumericScanCursor } from "./redis-runtime-provider.ts";
import type { NodeRedisClient } from "veryfront/internal/extensions/distributed";

interface FakeRedisClient extends RedisClient {
  disconnectCalls: number;
}

async function drainMicrotasks(): Promise<void> {
  for (let index = 0; index < 8; index++) await Promise.resolve();
}

async function raceWithTimeout<T>(promise: Promise<T>): Promise<T | "timeout"> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<"timeout">((resolve) => {
        timeout = setTimeout(() => resolve("timeout"), 100);
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

function createClient(
  operations: {
    connect?: () => Promise<void>;
    disconnect?: () => Promise<void>;
  } = {},
): FakeRedisClient {
  return {
    disconnectCalls: 0,
    connect: operations.connect ?? (() => Promise.resolve()),
    disconnect() {
      this.disconnectCalls++;
      return operations.disconnect?.() ?? Promise.resolve();
    },
    get: () => Promise.resolve(null),
    mGet: (keys) => Promise.resolve(keys.map(() => null)),
    set: () => Promise.resolve("OK"),
    del: () => Promise.resolve(0),
    scan: () => Promise.resolve({ cursor: 0, keys: [] }),
    expire: () => Promise.resolve(1),
    eval: () => Promise.resolve([1, 1_000]),
    incr: () => Promise.resolve(1),
    pExpire: () => Promise.resolve(true),
    pTTL: () => Promise.resolve(1_000),
    info: () => Promise.resolve(""),
    on: () => undefined,
  };
}

describe("Redis runtime provider owned clients", () => {
  it("invalidates a previously loaded module when the provider closes", async () => {
    const provider = createRedisRuntimeProvider();
    const module = await provider.loadModule();
    await provider.close();

    assertThrows(
      () => module.createClient({}),
      Error,
      "provider is closed",
    );
  });

  it("keeps shared-client disconnect idempotent after provider close", async () => {
    const provider = createRedisRuntimeProvider();

    await provider.close();
    await provider.disconnectClient();
    await provider.disconnectClient();
  });

  it("does not manufacture optional hooks omitted by a compatible client", async () => {
    const client = createClient();
    delete (client as Partial<RedisClient>).on;
    delete (client as Partial<RedisClient>).info;
    const provider = createRedisRuntimeProvider({
      openClient: () => Promise.resolve(client),
    });

    const handle = await provider.openClient();
    assertEquals(handle.client.on, undefined);
    assertEquals(handle.client.ttl, undefined);
    assertEquals(handle.client.info, undefined);

    await handle.close();
    await provider.close();
  });

  it("preserves inherited optional data methods with their original receiver", async () => {
    const client = createClient();
    delete (client as Partial<RedisClient>).on;
    delete (client as Partial<RedisClient>).info;
    let onReceiver: unknown;
    let ttlReceiver: unknown;
    let infoReceiver: unknown;
    Object.setPrototypeOf(client, {
      on(this: FakeRedisClient) {
        onReceiver = this;
      },
      ttl(this: FakeRedisClient) {
        ttlReceiver = this;
        return Promise.resolve(42);
      },
      info(this: FakeRedisClient) {
        infoReceiver = this;
        return Promise.resolve("redis_version:7.4.1");
      },
    });
    const provider = createRedisRuntimeProvider({
      openClient: () => Promise.resolve(client),
    });

    const handle = await provider.openClient();
    handle.client.on?.("error", () => undefined);
    assertEquals(await handle.client.ttl?.("key"), 42);
    assertEquals(await handle.client.info?.("server"), "redis_version:7.4.1");
    assertEquals(onReceiver === client, true);
    assertEquals(ttlReceiver === client, true);
    assertEquals(infoReceiver === client, true);

    await handle.close();
    await provider.close();
  });

  it("omits optional accessors without invoking them", async () => {
    const client = createClient();
    let accessorCalls = 0;
    Object.defineProperty(client, "on", {
      configurable: true,
      get() {
        accessorCalls++;
        return () => undefined;
      },
    });
    const provider = createRedisRuntimeProvider({
      openClient: () => Promise.resolve(client),
    });

    const handle = await provider.openClient();
    assertEquals(handle.client.on, undefined);
    assertEquals(accessorCalls, 0);

    await handle.close();
    await provider.close();
  });

  it("disposes a connection that finishes opening during provider close", async () => {
    const client = createClient();
    let openStartedResolve: (() => void) | undefined;
    const openStarted = new Promise<void>((resolve) => {
      openStartedResolve = resolve;
    });
    let releaseOpen: ((client: RedisClient) => void) | undefined;
    const openingGate = new Promise<RedisClient>((resolve) => {
      releaseOpen = resolve;
    });
    const provider = createRedisRuntimeProvider({
      openClient: () => {
        openStartedResolve?.();
        return openingGate;
      },
    });

    const opening = provider.openClient();
    await openStarted;
    const closing = provider.close();
    releaseOpen?.(client);

    await assertRejects(() => opening, Error, "closing");
    await closing;
    assertEquals(client.disconnectCalls, 1);
  });

  it("aborts and disconnects a client whose connect never settles", async () => {
    let connectStartedResolve: (() => void) | undefined;
    const connectStarted = new Promise<void>((resolve) => {
      connectStartedResolve = resolve;
    });
    const client = createClient({
      connect: () => {
        connectStartedResolve?.();
        return new Promise<void>(() => {});
      },
    });
    const provider = createRedisRuntimeProvider({
      clientManagerDependencies: {
        getEnv: () => undefined,
        loadFactory: () => Promise.resolve(() => client),
      },
    });
    const opening = provider.openClient({ url: "redis://cache.example.test" });
    await connectStarted;

    const closeResult = await raceWithTimeout(provider.close());

    assertEquals(closeResult, undefined);
    await assertRejects(() => opening, Error, "closing");
    assertEquals(client.disconnectCalls, 1);
  });

  it("treats a client closed by a failed connect as already disposed", async () => {
    const connectError = new Error("connect failed");
    let isOpen = true;
    const client = createClient({
      connect: () => {
        isOpen = false;
        return Promise.reject(connectError);
      },
      disconnect: () => Promise.reject(new Error("closed client must not be disconnected")),
    });
    Object.defineProperty(client, "isOpen", {
      configurable: true,
      get: () => isOpen,
    });
    const provider = createRedisRuntimeProvider({
      clientManagerDependencies: {
        getEnv: () => undefined,
        loadFactory: () => Promise.resolve(() => client),
      },
    });

    const openingError = await assertRejects(() =>
      provider.openClient({ url: "redis://cache.example.test" })
    );
    assertEquals(openingError, connectError);

    await provider.close();
    await provider.close();
    assertEquals(client.disconnectCalls, 0);
  });

  it("disconnects again when an aborted connection settles late", async () => {
    let connectStartedResolve: (() => void) | undefined;
    const connectStarted = new Promise<void>((resolve) => {
      connectStartedResolve = resolve;
    });
    let releaseConnect: (() => void) | undefined;
    const connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    const client = createClient({
      connect: () => {
        connectStartedResolve?.();
        return connectGate;
      },
    });
    const provider = createRedisRuntimeProvider({
      openClient: (options, lifecycle) =>
        openRedisClient(
          options,
          {
            getEnv: () => undefined,
            loadFactory: () => Promise.resolve(() => client),
          },
          lifecycle,
        ),
    });
    const opening = provider.openClient({ url: "redis://cache.example.test" });
    await connectStarted;

    await provider.close();
    await assertRejects(() => opening, Error, "closing");
    assertEquals(client.disconnectCalls, 1);

    releaseConnect?.();
    await drainMicrotasks();
    assertEquals(client.disconnectCalls, 2);
  });

  it("retries failed teardown and remains idempotent after success", async () => {
    let disconnectAttempts = 0;
    const client = createClient({
      disconnect: () => {
        disconnectAttempts++;
        return disconnectAttempts === 1
          ? Promise.reject(new Error("disconnect failed"))
          : Promise.resolve();
      },
    });
    const provider = createRedisRuntimeProvider({
      openClient: () => Promise.resolve(client),
    });
    await provider.openClient();

    await assertRejects(() => provider.close(), Error, "disconnect failed");
    await provider.close();
    await provider.close();

    assertEquals(client.disconnectCalls, 2);
  });

  it("retains a provisional client when setup cleanup fails", async () => {
    let disconnectAttempts = 0;
    const client = createClient({
      connect: () => Promise.reject(new Error("connect failed")),
      disconnect: () => {
        disconnectAttempts++;
        return disconnectAttempts === 1
          ? Promise.reject(new Error("cleanup failed"))
          : Promise.resolve();
      },
    });
    const provider = createRedisRuntimeProvider({
      openClient: (options) =>
        openRedisClient(options, {
          getEnv: () => undefined,
          loadFactory: () => Promise.resolve(() => client),
        }),
    });

    let setupError: unknown;
    try {
      await provider.openClient({ url: "redis://cache.example.test" });
    } catch (error) {
      setupError = error;
    }
    assertEquals(setupError instanceof AggregateError, true);
    assertEquals(
      setupError !== null && typeof setupError === "object" && "client" in setupError,
      false,
    );

    await provider.close();
    assertEquals(client.disconnectCalls, 2);
  });
});

describe("withNumericScanCursor (#2109)", () => {
  it("sends the SCAN cursor to redis v5 as a string and returns it as a number", async () => {
    // redis v5 rejects a numeric cursor while encoding the command, so the
    // approval claim recovery scan never reached Redis.
    const calls: unknown[][] = [];
    const client = withNumericScanCursor({
      scan: (...args: unknown[]) => {
        calls.push(args);
        return Promise.resolve({ cursor: "0", keys: ["k1"] });
      },
    } as unknown as NodeRedisClient);

    assertEquals(await client.scan(7, { MATCH: "prefix:*", COUNT: 100 }), {
      cursor: 0,
      keys: ["k1"],
    });
    assertEquals(calls, [["7", { MATCH: "prefix:*", COUNT: 100 }]]);
  });

  it("keeps the other client methods", () => {
    const get = () => Promise.resolve("value");
    const client = withNumericScanCursor({ get, scan: get } as unknown as NodeRedisClient);

    assertEquals(client.get, get);
  });
});

it("keeps the readiness projection live while adapting numeric scan cursors", () => {
  let ready = false;
  const original = {
    get isReady() {
      return ready;
    },
  };
  const client = withNumericScanCursor(original as unknown as NodeRedisClient);
  assertEquals(client.isReady, false);
  ready = true;
  assertEquals(client.isReady, true);
  ready = false;
  assertEquals(client.isReady, false);
});
