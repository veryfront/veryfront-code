import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { join } from "node:path";
import { computeHash } from "#veryfront/utils";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import {
  createObjectStoreBackend,
  OBJECT_STORE_ENV,
  readObjectStoreSettings,
} from "./object-store-backend.ts";
import {
  dependencyStoreParts,
  localCopyDirectory,
  objectStoreFromEnv,
  runsProjectCodeInOwnProcess,
} from "./index.ts";
import { createHmac } from "node:crypto";
import { __hmacSha256ForTests, signRequest } from "./sigv4.ts";
import { type DependencySource, DependencyStore, type DependencyStoreBackend } from "./store.ts";

const INTEGRITY = "dependency-integrity-mismatch";
const UNAVAILABLE = "dependency-unavailable";
const MISCONFIGURED = "dependency-store-misconfigured";

/** Rejects with the registered error of this slug, whose message includes the text. */
async function assertRejectsWith(
  fn: () => Promise<unknown>,
  slug: string,
  includes?: string,
): Promise<void> {
  const error = await assertRejects(fn, VeryfrontError, includes) as VeryfrontError;
  assertEquals(error.slug, slug);
}

function assertThrowsWith(fn: () => unknown, slug: string, includes?: string): void {
  const error = assertThrows(fn, VeryfrontError, includes) as VeryfrontError;
  assertEquals(error.slug, slug);
}

const SETTINGS = {
  endpoint: "https://objects.example.test",
  region: "test-1",
  bucket: "dependency-store",
  accessKeyId: "test-access-key",
  secretAccessKey: "test-secret-key",
};
const EXACT = { name: "left-pad", version: "1.3.0", subpath: "", query: "" };
const CODE = `export default function leftPad() { return "padded"; }\n`;

interface FakeRequest {
  readonly method: string;
  readonly path: string;
  readonly conditional: boolean;
}

/**
 * An S3-compatible endpoint inside the test process. It checks each request's
 * signature and applies `If-None-Match: *` the way an object store does: the
 * existence check and the write are one step.
 */
class FakeObjectStore {
  readonly objects = new Map<string, string>();
  readonly requests: FakeRequest[] = [];
  /** Requests wait on this before they are applied, to overlap two of them. */
  gate: Promise<void> = Promise.resolve();
  mode: "ok" | "down" | "hang" | "ignores-condition" = "ok";

  readonly fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const target = new URL(url);
    const headers = init.headers as Record<string, string>;
    const method = init.method ?? "GET";
    const body = init.body instanceof Uint8Array ? init.body : new Uint8Array();
    const conditional = headers["if-none-match"] === "*";
    this.requests.push({ method, path: target.pathname, conditional });

    if (this.mode === "down") throw new TypeError("connection refused");
    if (this.mode === "hang") {
      return await new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("", "AbortError")));
      });
    }
    await this.gate;

    const { authorization: _sent, ...unsigned } = headers;
    const expected = signRequest(
      { method, url: target, headers: unsigned, body },
      SETTINGS,
      new Date(
        headers["x-amz-date"]!.replace(
          /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
          "$1-$2-$3T$4:$5:$6Z",
        ),
      ),
    );
    if (headers.authorization !== expected.authorization) return new Response("", { status: 403 });

    const prefix = `/${SETTINGS.bucket}/`;
    if (!target.pathname.startsWith(prefix)) return new Response("", { status: 404 });
    const key = target.pathname.slice(prefix.length);
    if (method === "GET") {
      const stored = this.objects.get(key);
      return stored === undefined ? new Response("", { status: 404 }) : new Response(stored);
    }
    if (conditional && this.mode !== "ignores-condition" && this.objects.has(key)) {
      return new Response("", { status: 412 });
    }
    this.objects.set(key, new TextDecoder().decode(body));
    return new Response("", { status: 200 });
  };

  writes(path: string): FakeRequest[] {
    return this.requests.filter((request) => request.method === "PUT" && request.path === path);
  }
}

function backend(fake: FakeObjectStore, timeoutMs = 1_000): DependencyStoreBackend {
  return createObjectStoreBackend({
    ...SETTINGS,
    maxBytes: 1024 * 1024,
    timeoutMs,
    fetch: fake.fetch,
  });
}

class MemoryBackend implements DependencyStoreBackend {
  readonly values = new Map<string, string>();
  get(key: string): Promise<string | null> {
    return Promise.resolve(this.values.get(key) ?? null);
  }
  putIfAbsent(key: string, value: string): Promise<string> {
    if (!this.values.has(key)) this.values.set(key, value);
    return Promise.resolve(this.values.get(key)!);
  }
}

function source(
  code: string,
  /** Called before a build returns, to hold two builds open at once. */
  gate?: () => Promise<void>,
): DependencySource & { builds: number } {
  const counted = {
    builds: 0,
    builderVersion: "test.1",
    resolveVersion: () => Promise.resolve("1.3.0"),
    build: async () => {
      counted.builds += 1;
      await gate?.();
      return code;
    },
  };
  return counted;
}

/** A gate that opens once two callers wait at it. */
function meetingOfTwo(): () => Promise<void> {
  let waiting = 0;
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return () => {
    waiting += 1;
    if (waiting >= 2) open();
    return opened;
  };
}

function server(
  fake: FakeObjectStore,
  from: DependencySource,
  local: DependencyStoreBackend = new MemoryBackend(),
): DependencyStore {
  return new DependencyStore({
    local,
    shared: backend(fake),
    source: from,
    maxEntryBytes: 1024 * 1024,
    hash: computeHash,
  });
}

describe("request signing", () => {
  it("computes the same HMAC as the runtime at every block boundary", () => {
    const lengths = [0, 1, 31, 32, 55, 56, 63, 64, 65, 119, 120, 128, 300];
    for (const keyLength of lengths) {
      for (const messageLength of lengths) {
        const key = new Uint8Array(keyLength).map((_, index) => (index * 7 + keyLength) & 0xff);
        const message = "m".repeat(messageLength - (messageLength > 0 ? 1 : 0)) +
          (messageLength > 0 ? "\u00e9".slice(0, 1) : "");
        const expected = createHmac("sha256", key).update(message, "utf8").digest("hex");
        const actual = Array.from(__hmacSha256ForTests(key, message))
          .map((byte) => byte.toString(16).padStart(2, "0")).join("");
        assertEquals(actual, expected, `key ${keyLength}, message ${messageLength}`);
      }
    }
  });

  // The worked GET example from the signature version 4 documentation for S3.
  it("signs the documented example request", async () => {
    const signed = signRequest(
      {
        method: "GET",
        url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
        headers: { range: "bytes=0-9" },
        body: new Uint8Array(),
      },
      {
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        region: "us-east-1",
      },
      new Date("2013-05-24T00:00:00Z"),
    );

    assertEquals(
      signed.authorization,
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
        "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });
});

describe("object store dependency backend", () => {
  it("reads null for a key that was never written, and the value once it was", async () => {
    const fake = new FakeObjectStore();
    const store = backend(fake);

    assertEquals(await store.get("blob:abc"), null);
    assertEquals(await store.putIfAbsent("blob:abc", CODE), CODE);

    assertEquals(await store.get("blob:abc"), CODE);
    assertEquals(fake.objects.get("blob/abc"), CODE);
  });

  it("returns the stored value when the key already has one", async () => {
    const fake = new FakeObjectStore();
    await backend(fake).putIfAbsent("index:test.1:abc", "first");

    const stored = await backend(fake).putIfAbsent("index:test.1:abc", "second");

    assertEquals(stored, "first");
    assertEquals(fake.objects.get("index/test.1/abc"), "first");
    assertEquals(
      fake.writes("/dependency-store/index/test.1/abc").map((request) => request.conditional),
      [true, true],
    );
  });

  it("stores one object when two servers write the same key at once", async () => {
    const fake = new FakeObjectStore();
    const [a, b] = [backend(fake), backend(fake)];
    // Both servers pass the conditional-write check before the race starts.
    await Promise.all([a.putIfAbsent("blob:warm-a", "x"), b.putIfAbsent("blob:warm-b", "x")]);
    let open = (): void => {};
    fake.gate = new Promise<void>((resolve) => {
      open = resolve;
    });

    const writes = Promise.all([
      a.putIfAbsent("index:test.1:abc", "from a"),
      b.putIfAbsent("index:test.1:abc", "from b"),
    ]);
    open();
    const [fromA, fromB] = await writes;

    assertEquals(fromA, fromB);
    assertEquals(fake.objects.get("index/test.1/abc"), fromA);
    assertEquals(fake.writes("/dependency-store/index/test.1/abc").length, 2);
  });

  it("refuses to write to an object store that ignores the condition", async () => {
    const fake = new FakeObjectStore();
    fake.mode = "ignores-condition";
    const store = backend(fake);

    await assertRejectsWith(
      () => store.putIfAbsent("blob:abc", CODE),
      UNAVAILABLE,
      "does not enforce conditional writes",
    );
    assertEquals(fake.objects.has("blob/abc"), false);
  });

  it("fails a request the object store does not answer in time", async () => {
    const fake = new FakeObjectStore();
    fake.mode = "hang";

    await assertRejectsWith(
      () => backend(fake, 20).get("blob:abc"),
      UNAVAILABLE,
      "did not answer within 20 ms",
    );
  });

  it("reports an unreachable object store and an unexpected status", async () => {
    const fake = new FakeObjectStore();
    fake.mode = "down";
    await assertRejectsWith(
      () => backend(fake).get("blob:abc"),
      UNAVAILABLE,
      "could not be reached",
    );

    const denied = createObjectStoreBackend({
      ...SETTINGS,
      secretAccessKey: "another-secret",
      maxBytes: 1024,
      fetch: new FakeObjectStore().fetch,
    });
    await assertRejectsWith(() => denied.get("blob:abc"), UNAVAILABLE, "status 403");
  });

  it("refuses a key that is not a store key", async () => {
    const fake = new FakeObjectStore();

    await assertRejects(() => backend(fake).get("blob:../other-bucket/x"), TypeError, "Invalid");
    await assertRejects(() => backend(fake).putIfAbsent("blob", "x"), TypeError, "Invalid");
    assertEquals(fake.requests.length, 0);
  });
});

describe("DependencyStore on an object store", () => {
  it("stores one module when two servers build the same dependency at once", async () => {
    const fake = new FakeObjectStore();
    const gate = meetingOfTwo();
    const a = source(`${CODE}// build a\n`, gate);
    const b = source(`${CODE}// build b\n`, gate);

    const [fromA, fromB] = await Promise.all([
      server(fake, a).load(EXACT),
      server(fake, b).load(EXACT),
    ]);
    const later = source(CODE);
    const fromLater = await server(fake, later).load(EXACT);

    assertEquals([a.builds, b.builds, later.builds], [1, 1, 0]);
    assertEquals(fromA.code, fromB.code);
    assertEquals(fromLater.code, fromA.code);
    assertEquals([...fake.objects.keys()].filter((key) => key.startsWith("index/")).length, 1);
  });

  it("fails a stored object that does not match its recorded hash", async () => {
    const fake = new FakeObjectStore();
    const first = await server(fake, source(CODE)).load(EXACT);
    fake.objects.set(`blob/${first.sha256}`, `${CODE}globalThis.tampered = true;`);
    const later = source(CODE);

    await assertRejectsWith(() => server(fake, later).load(EXACT), INTEGRITY);
    assertEquals(later.builds, 0);
  });

  it("serves what a server already loaded while the object store is down", async () => {
    const fake = new FakeObjectStore();
    const local = new MemoryBackend();
    await server(fake, source(CODE), local).load(EXACT);
    fake.mode = "down";
    const restarted = source(CODE);

    assertEquals((await server(fake, restarted, local).load(EXACT)).code, CODE);
    await assertRejectsWith(
      () => server(fake, restarted, local).load({ ...EXACT, name: "never-loaded" }),
      UNAVAILABLE,
      "could not be reached",
    );
    assertEquals(restarted.builds, 0);
  });
});

describe("object store settings", () => {
  const complete: Record<string, string> = {
    [OBJECT_STORE_ENV.endpoint]: SETTINGS.endpoint,
    [OBJECT_STORE_ENV.region]: SETTINGS.region,
    [OBJECT_STORE_ENV.bucket]: SETTINGS.bucket,
    [OBJECT_STORE_ENV.accessKeyId]: SETTINGS.accessKeyId,
    [OBJECT_STORE_ENV.secretAccessKey]: SETTINGS.secretAccessKey,
  };

  it("leaves the store on local disk only when no setting is present", () => {
    assertEquals(readObjectStoreSettings(() => undefined), null);
    assertEquals(objectStoreFromEnv(() => undefined), null);
    assertEquals(objectStoreFromEnv(() => "  "), null);
    assertEquals(localCopyDirectory("/store", null), "/store");
  });

  it("reads a complete set of settings", () => {
    assertEquals(readObjectStoreSettings((name) => complete[name]), SETTINGS);
    const configured = objectStoreFromEnv((name) => complete[name]);
    assertEquals(typeof configured?.backend.putIfAbsent, "function");
    assertEquals(configured?.settings, SETTINGS);
  });

  it("keeps the copy of each object store apart from records written without one", () => {
    const first = localCopyDirectory("/store", SETTINGS);
    const otherBucket = localCopyDirectory("/store", { ...SETTINGS, bucket: "another-bucket" });
    const otherEndpoint = localCopyDirectory("/store", {
      ...SETTINGS,
      endpoint: "https://objects.other.test",
    });

    assertEquals(first, join("/store", "copies", "objects.example.test", "dependency-store"));
    const otherPort = localCopyDirectory("/store", {
      ...SETTINGS,
      endpoint: "https://objects.example.test:8443",
    });
    assertEquals(new Set(["/store", first, otherBucket, otherEndpoint, otherPort]).size, 5);
  });

  const on = { requested: true, effective: true };
  const off = { requested: false, effective: false };
  const workersOnly = { api: on, data: on, ssr: on, hostExecutionGranted: false };

  it("counts a server as running project code itself unless every surface runs in workers", () => {
    assertEquals(runsProjectCodeInOwnProcess(workersOnly), false);
    assertEquals(runsProjectCodeInOwnProcess({ ...workersOnly, api: off }), true);
    assertEquals(runsProjectCodeInOwnProcess({ ...workersOnly, data: off }), true);
    assertEquals(runsProjectCodeInOwnProcess({ ...workersOnly, ssr: off }), true);
    assertEquals(
      runsProjectCodeInOwnProcess({ ...workersOnly, ssr: { requested: true, effective: false } }),
      true,
    );
    assertEquals(runsProjectCodeInOwnProcess({ ...workersOnly, hostExecutionGranted: true }), true);
  });

  it("uses the object store only on a server that runs project code in workers", () => {
    const configured = objectStoreFromEnv((name) => complete[name]);
    const placement = { directory: "/store", exactVersionsOnly: true };

    const used = dependencyStoreParts({
      placement,
      shared: configured,
      projectCodeInProcess: false,
    });
    assertEquals(used.shared, configured?.backend);
    assertEquals(used.directory, localCopyDirectory("/store", SETTINGS));
    assertEquals(used.exactVersionsOnly, false);
    assertEquals(used.sharedSetAside, false);

    // The server behaves as one that was given no object store.
    const setAside = dependencyStoreParts({
      placement,
      shared: configured,
      projectCodeInProcess: true,
    });
    assertEquals(setAside.shared, undefined);
    assertEquals(setAside.directory, "/store");
    assertEquals(setAside.exactVersionsOnly, true);
    assertEquals(setAside.sharedSetAside, true);

    const none = dependencyStoreParts({ placement, shared: null, projectCodeInProcess: true });
    assertEquals(none.shared, undefined);
    assertEquals(none.directory, "/store");
    assertEquals(none.sharedSetAside, false);
  });

  it("refuses a partial or malformed set instead of falling back", () => {
    const without = (name: string) => (key: string) => key === name ? undefined : complete[key];
    const withValue = (name: string, value: string) => (key: string) =>
      key === name ? value : complete[key];

    assertThrowsWith(
      () => readObjectStoreSettings(without(OBJECT_STORE_ENV.secretAccessKey)),
      MISCONFIGURED,
      OBJECT_STORE_ENV.secretAccessKey,
    );
    for (const endpoint of ["http://objects.example.test", "https://objects.example.test/x", "x"]) {
      assertThrowsWith(
        () => readObjectStoreSettings(withValue(OBJECT_STORE_ENV.endpoint, endpoint)),
        MISCONFIGURED,
      );
    }
    assertThrowsWith(
      () => readObjectStoreSettings(withValue(OBJECT_STORE_ENV.bucket, "a/../b")),
      MISCONFIGURED,
    );
  });
});
