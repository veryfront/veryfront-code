import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { computeHash } from "#veryfront/utils";
import {
  DependencyIntegrityError,
  type DependencySource,
  DependencyStore,
  type DependencyStoreBackend,
  DependencyUnavailableError,
} from "./store.ts";
import { createDiskDependencyBackend } from "./disk-backend.ts";
import {
  createEsmShDependencySource,
  dependencyEntryUrl,
  type RegistryResponse,
} from "./esm-sh-source.ts";

const EXACT = { name: "left-pad", version: "1.3.0", subpath: "", query: "" };
const RANGE = { ...EXACT, version: "^1.0.0" };
const CODE = `export default function leftPad() { return "padded"; }\n`;

/** Write-once storage, as one server's disk or as the backend servers share. */
class MapBackend implements DependencyStoreBackend {
  readonly values = new Map<string, string>();
  down = false;
  get(key: string): Promise<string | null> {
    if (this.down) return Promise.reject(new Error("backend down"));
    return Promise.resolve(this.values.get(key) ?? null);
  }
  putIfAbsent(key: string, value: string): Promise<string> {
    if (this.down) return Promise.reject(new Error("backend down"));
    if (!this.values.has(key)) this.values.set(key, value);
    return Promise.resolve(this.values.get(key)!);
  }
  keys(kind: string): string[] {
    return [...this.values.keys()].filter((key) => key.startsWith(`${kind}:`));
  }
}

interface FakeSource extends DependencySource {
  readonly calls: { resolve: number; build: number };
}

function fakeSource(
  options: {
    code?: string;
    version?: string;
    builderVersion?: string;
    /** Resolves when this source may return, to hold two builds open at once. */
    gate?: Promise<void>;
  } = {},
): FakeSource {
  const calls = { resolve: 0, build: 0 };
  return {
    calls,
    builderVersion: options.builderVersion ?? "test.1",
    async resolveVersion() {
      calls.resolve += 1;
      await options.gate;
      return options.version ?? "1.3.0";
    },
    async build() {
      calls.build += 1;
      await options.gate;
      return options.code ?? CODE;
    },
  };
}

/** One server: its own local storage and memory, on the shared backend. */
function server(
  source: DependencySource,
  shared?: DependencyStoreBackend,
  extra: { local?: DependencyStoreBackend; maxEntryBytes?: number } = {},
): DependencyStore {
  return new DependencyStore({
    local: extra.local ?? new MapBackend(),
    shared,
    source,
    maxEntryBytes: extra.maxEntryBytes ?? 1024 * 1024,
    hash: computeHash,
  });
}

describe("DependencyStore", () => {
  it("builds a dependency once and stores it under the hash of its text", async () => {
    const shared = new MapBackend();
    const source = fakeSource();
    const store = server(source, shared);

    const [first, second] = await Promise.all([store.load(EXACT), store.load(EXACT)]);
    const third = await store.load(EXACT);

    assertEquals(source.calls, { resolve: 0, build: 1 });
    assertEquals(first.sha256, await computeHash(CODE));
    assertEquals(shared.values.get(`blob:${first.sha256}`), CODE);
    assertEquals([second.code, third.code], [CODE, CODE]);
  });

  it("only downloads on a server that did not build the dependency", async () => {
    const shared = new MapBackend();
    await server(fakeSource(), shared).load(EXACT);
    const later = fakeSource({ code: "export default 'a different build';" });

    const entry = await server(later, shared).load(EXACT);

    assertEquals(entry.code, CODE);
    assertEquals(later.calls, { resolve: 0, build: 0 });
  });

  it("stores one module when two servers build the same dependency at once", async () => {
    const shared = new MapBackend();
    let open = (): void => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    // The build source does not return identical bytes for identical input.
    const a = fakeSource({ code: `${CODE}// build a\n`, gate });
    const b = fakeSource({ code: `${CODE}// build b\n`, gate });

    const loads = Promise.all([server(a, shared).load(EXACT), server(b, shared).load(EXACT)]);
    open();
    const [fromA, fromB] = await loads;
    const later = fakeSource();
    const fromLater = await server(later, shared).load(EXACT);

    assertEquals([a.calls.build, b.calls.build, later.calls.build], [1, 1, 0]);
    assertEquals(shared.keys("index").length, 1);
    assertEquals(fromA.code, fromB.code);
    assertEquals(fromA.sha256, await computeHash(fromA.code));
    assertEquals(fromLater.code, fromA.code);
  });

  it("does not read a module built under another builder version", async () => {
    const shared = new MapBackend();
    const oldRules = fakeSource({ builderVersion: "test.1", code: "export default 'old';" });
    const newRules = fakeSource({ builderVersion: "test.2", code: "export default 'new';" });
    const oldServer = server(oldRules, shared);

    const before = await oldServer.load(EXACT);
    const after = await server(newRules, shared).load(EXACT);
    const stillOld = await server(fakeSource({ builderVersion: "test.1" }), shared).load(EXACT);

    assertEquals([before.code, after.code], ["export default 'old';", "export default 'new';"]);
    assertEquals(newRules.calls.build, 1);
    assertEquals(stillOld.code, before.code);
    assertEquals(shared.keys("index").length, 2);
  });

  it("gives every server the version a range first resolved to", async () => {
    const shared = new MapBackend();
    let open = (): void => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const a = fakeSource({ version: "1.3.0", gate });
    const b = fakeSource({ version: "1.4.0", gate });

    const loads = Promise.all([server(a, shared).load(RANGE), server(b, shared).load(RANGE)]);
    open();
    const [fromA, fromB] = await loads;
    const later = fakeSource({ version: "1.9.9" });
    const fromLater = await server(later, shared).load(RANGE);

    assertEquals(shared.keys("resolve").length, 1);
    assertEquals(fromA.version, fromB.version);
    assertEquals(fromLater.version, fromA.version);
    assertEquals(later.calls, { resolve: 0, build: 0 });
  });

  it("fails a stored module that does not match its recorded hash, without rebuilding", async () => {
    const shared = new MapBackend();
    const first = await server(fakeSource(), shared).load(EXACT);
    shared.values.set(`blob:${first.sha256}`, `${CODE}globalThis.tampered = true;`);
    const later = fakeSource();

    const error = await assertRejects(
      () => server(later, shared).load(EXACT),
      DependencyIntegrityError,
    );

    assertStringIncludes((error as Error).message, `expected sha256-${first.sha256}`);
    assertEquals(later.calls.build, 0);
  });

  it("serves what a server already loaded while the shared backend is down", async () => {
    const shared = new MapBackend();
    const local = new MapBackend();
    await server(fakeSource(), shared, { local }).load(RANGE);
    shared.down = true;
    const restarted = fakeSource();

    // A new process on the same disk: nothing is held in memory.
    const entry = await server(restarted, shared, { local }).load(RANGE);

    assertEquals(entry.code, CODE);
    assertEquals(restarted.calls, { resolve: 0, build: 0 });
    await assertRejects(
      () => server(restarted, shared, { local }).load({ ...EXACT, name: "never-loaded" }),
      Error,
      "backend down",
    );
    assertEquals(restarted.calls.build, 0);
  });

  it("stores nothing when the build source is unavailable, and builds on the next use", async () => {
    const shared = new MapBackend();
    let available = false;
    const source: DependencySource = {
      builderVersion: "test.1",
      resolveVersion: () => Promise.resolve("1.3.0"),
      build: () =>
        available
          ? Promise.resolve(CODE)
          : Promise.reject(new DependencyUnavailableError("build source is unreachable")),
    };
    const store = server(source, shared);

    await assertRejects(() => store.load(EXACT), DependencyUnavailableError, "unreachable");
    assertEquals(shared.values.size, 0);
    available = true;

    assertEquals((await store.load(EXACT)).code, CODE);
  });

  it("refuses a dependency larger than the entry limit", async () => {
    const shared = new MapBackend();
    const store = server(fakeSource(), shared, { maxEntryBytes: 16 });

    await assertRejects(() => store.load(EXACT), DependencyUnavailableError, "16-byte limit");
    assertEquals(shared.values.size, 0);
  });
});

describe("disk dependency backend", () => {
  it("keeps the first value written to a key", async () => {
    const directory = await makeTempDir({ prefix: "dependency-store-" });
    const backend = createDiskDependencyBackend(directory);
    const other = createDiskDependencyBackend(directory);

    assertEquals(await backend.get("blob:abc"), null);
    const stored = await Promise.all(
      ["one", "two", "three", "four"].map((value, index) =>
        (index % 2 === 0 ? backend : other).putIfAbsent("index:test.1:abc", value)
      ),
    );

    assertEquals(new Set(stored).size, 1);
    assertEquals(await other.get("index:test.1:abc"), stored[0]);
    assertEquals(await backend.putIfAbsent("index:test.1:abc", "late"), stored[0]);
  });

  it("works as a store that survives a restart", async () => {
    const directory = await makeTempDir({ prefix: "dependency-store-" });
    const first = fakeSource();
    await server(first, undefined, { local: createDiskDependencyBackend(directory) }).load(RANGE);
    const restarted = fakeSource({ code: "export default 'rebuilt';", version: "1.9.9" });

    const entry = await server(restarted, undefined, {
      local: createDiskDependencyBackend(directory),
    }).load(RANGE);

    assertEquals([entry.version, entry.code], ["1.3.0", CODE]);
    assertEquals(restarted.calls, { resolve: 0, build: 0 });
  });

  it("refuses a key that is not a store key", async () => {
    const backend = createDiskDependencyBackend(await makeTempDir({ prefix: "dependency-store-" }));

    await assertRejects(() => backend.get("blob:../../etc/passwd"), TypeError, "Invalid");
    await assertRejects(() => backend.putIfAbsent("blob", "x"), TypeError, "Invalid");
  });
});

describe("esm.sh dependency source", () => {
  const ENTRY = "https://esm.sh/left-pad@1.3.0?external=react,react-dom&target=node&bundle";

  function registry(modules: Record<string, Partial<RegistryResponse>>) {
    const requests: string[] = [];
    const fetch = (url: string): Promise<RegistryResponse> => {
      requests.push(url);
      const found = modules[url];
      if (!found) return Promise.resolve({ status: 404, buildPath: null, text: "" });
      return Promise.resolve({ status: 200, buildPath: null, text: "", ...found });
    };
    return { fetch, requests };
  }

  it("asks for one bundled module that leaves React to the linking build", () => {
    assertEquals(dependencyEntryUrl(EXACT), ENTRY);
    assertEquals(
      dependencyEntryUrl({ name: "react-dom", version: "19.2.4", subpath: "/server", query: "" }),
      "https://esm.sh/react-dom@19.2.4/server?external=react&target=node&bundle",
    );
    assertEquals(
      dependencyEntryUrl({ ...EXACT, query: "deps=a%401&external=b&target=es2022" }),
      "https://esm.sh/left-pad@1.3.0?external=b,react,react-dom&target=es2022&bundle&deps=a%401",
    );
  });

  it("reads the exact version from the build path, then from the module", async () => {
    const byHeader = registry({
      "https://esm.sh/left-pad@^1.0.0?external=react,react-dom&target=node&bundle": {
        buildPath: "/left-pad@1.3.0/node/left-pad.bundle.mjs",
      },
    });
    const byBody = registry({
      "https://esm.sh/@scope/pad?external=react,react-dom&target=node&bundle": {
        text: `/* esm.sh - @scope/pad@2.0.1 */\nexport * from "/@scope/pad@2.0.1/node/pad.mjs";`,
      },
    });

    assertEquals(
      await createEsmShDependencySource(byHeader).resolveVersion({ ...EXACT, version: "^1.0.0" }),
      "1.3.0",
    );
    assertEquals(
      await createEsmShDependencySource(byBody).resolveVersion({
        name: "@scope/pad",
        version: null,
        subpath: "",
        query: "",
      }),
      "2.0.1",
    );
  });

  it("bundles the registry's modules into one and keeps bare imports", async () => {
    const { fetch, requests } = registry({
      [ENTRY]: { text: `export { default } from "/left-pad@1.3.0/node/left-pad.bundle.mjs";` },
      "https://esm.sh/left-pad@1.3.0/node/left-pad.bundle.mjs": {
        text: `import { createElement } from "react";\nimport { sep } from "node:path";\n` +
          `import { pad } from "./pad.mjs";\n` +
          `export default function leftPad() { return [pad, sep, createElement]; }`,
      },
      "https://esm.sh/left-pad@1.3.0/node/pad.mjs": { text: `export const pad = "inlined-pad";` },
    });

    const code = await createEsmShDependencySource({ fetch }).build(EXACT);

    assertEquals(requests.length, 3);
    assertStringIncludes(code, "inlined-pad");
    assertStringIncludes(code, `from "react"`);
    assertStringIncludes(code, `from "node:path"`);
    assertEquals(/(?:from|import)\s*\(?\s*["']https?:/.test(code), false);
  });

  it("reports an unreachable or failing build source by the dependency's name", async () => {
    const unreachable = createEsmShDependencySource({
      fetch: () => Promise.reject(new TypeError("network down")),
    });
    const failing = createEsmShDependencySource({
      fetch: () => Promise.resolve({ status: 503, buildPath: null, text: "" }),
    });

    await assertRejects(
      () => unreachable.build(EXACT),
      DependencyUnavailableError,
      "left-pad@1.3.0 is not in the dependency store and its build source is unreachable",
    );
    await assertRejects(() => failing.build(EXACT), DependencyUnavailableError, "answered 503");
    await assertRejects(
      () => createEsmShDependencySource(registry({})).resolveVersion(EXACT),
      DependencyUnavailableError,
      "was not found (404)",
    );
  });
});
