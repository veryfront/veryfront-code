import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { computeHash } from "#veryfront/utils";
import {
  DependencyIntegrityError,
  type DependencySource,
  DependencyStore,
  type DependencyStoreBackend,
  DependencyUnavailableError,
} from "./store.ts";
import {
  createEsmShDependencySource,
  dependencyEntryUrl,
  type RegistryResponse,
} from "./esm-sh-source.ts";

const EXACT = { name: "left-pad", version: "1.3.0", subpath: "", query: "" };
const CODE = `export default function leftPad() { return "padded"; }\n`;

class MapBackend implements DependencyStoreBackend {
  readonly values = new Map<string, string>();
  readonly ttls = new Map<string, number | undefined>();
  writes = 0;
  get(key: string): Promise<string | null> {
    return Promise.resolve(this.values.get(key) ?? null);
  }
  set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    this.writes += 1;
    this.values.set(key, value);
    this.ttls.set(key, ttlSeconds);
    return Promise.resolve();
  }
}

function countingSource(code = CODE, version = "1.3.0") {
  const calls = { resolve: 0, build: 0 };
  const source: DependencySource = {
    resolveVersion() {
      calls.resolve += 1;
      return Promise.resolve(version);
    },
    build() {
      calls.build += 1;
      return Promise.resolve(code);
    },
  };
  return { source, calls };
}

function createStore(
  backend: DependencyStoreBackend | null,
  source: DependencySource,
  extra: { maxEntryBytes?: number; entryTtlSeconds?: number; now?: () => number } = {},
): DependencyStore {
  return new DependencyStore({
    backend: () => Promise.resolve(backend),
    source,
    maxEntryBytes: extra.maxEntryBytes ?? 1024 * 1024,
    entryTtlSeconds: extra.entryTtlSeconds,
    hash: computeHash,
    now: extra.now,
  });
}

describe("DependencyStore", () => {
  it("builds a dependency once and stores it under the hash of its text", async () => {
    const backend = new MapBackend();
    const { source, calls } = countingSource();
    const store = createStore(backend, source);

    const [first, second] = await Promise.all([store.load(EXACT), store.load(EXACT)]);
    const third = await store.load(EXACT);

    assertEquals(calls, { resolve: 0, build: 1 });
    assertEquals(first.sha256, await computeHash(CODE));
    assertEquals(backend.values.get(`v1:blob:${first.sha256}`), CODE);
    assertEquals([second.code, third.code], [CODE, CODE]);
  });

  it("serves another server from the shared backend without the build source", async () => {
    const backend = new MapBackend();
    await createStore(backend, countingSource().source).load(EXACT);
    const second = countingSource("export default 'a different build';");

    const entry = await createStore(backend, second.source).load(EXACT);

    assertEquals(entry.code, CODE);
    assertEquals(second.calls, { resolve: 0, build: 0 });
  });

  it("fails a stored module that does not match its recorded hash, without refetching", async () => {
    const backend = new MapBackend();
    const first = await createStore(backend, countingSource().source).load(EXACT);
    backend.values.set(`v1:blob:${first.sha256}`, `${CODE}globalThis.tampered = true;`);
    const second = countingSource();

    const error = await assertRejects(
      () => createStore(backend, second.source).load(EXACT),
      DependencyIntegrityError,
    );

    assertStringIncludes((error as Error).message, `expected sha256-${first.sha256}`);
    assertEquals(second.calls.build, 0);
  });

  it("records the exact version a range resolves to, for every server", async () => {
    const backend = new MapBackend();
    const first = countingSource();
    const range = { ...EXACT, version: "^1.0.0" };
    await createStore(backend, first.source).load(range);
    const second = countingSource(CODE, "1.9.9");

    const entry = await createStore(backend, second.source).load(range);

    assertEquals(first.calls.resolve, 1);
    assertEquals(second.calls, { resolve: 0, build: 0 });
    assertEquals(entry.version, "1.3.0");
  });

  it("stores nothing when the build source is unavailable, and builds on the next use", async () => {
    const backend = new MapBackend();
    let available = false;
    const source: DependencySource = {
      resolveVersion: () => Promise.resolve("1.3.0"),
      build: () =>
        available
          ? Promise.resolve(CODE)
          : Promise.reject(new DependencyUnavailableError("build source is unreachable")),
    };
    const store = createStore(backend, source);

    await assertRejects(() => store.load(EXACT), DependencyUnavailableError, "unreachable");
    assertEquals(backend.values.size, 0);
    available = true;

    assertEquals((await store.load(EXACT)).code, CODE);
  });

  it("refuses a dependency larger than the entry limit", async () => {
    const backend = new MapBackend();
    const store = createStore(backend, countingSource().source, { maxEntryBytes: 16 });

    await assertRejects(() => store.load(EXACT), DependencyUnavailableError, "16-byte limit");
    assertEquals(backend.values.size, 0);
  });

  it("rewrites a module in use before its lifetime runs out", async () => {
    const backend = new MapBackend();
    let now = 0;
    const store = createStore(backend, countingSource().source, {
      entryTtlSeconds: 100,
      now: () => now,
    });
    await store.load(EXACT);
    const writesAfterBuild = backend.writes;

    now = 40_000;
    await store.load(EXACT);
    assertEquals(backend.writes, writesAfterBuild);
    now = 60_000;
    await store.load(EXACT);

    assertEquals(backend.writes, writesAfterBuild * 2);
    assertEquals([...backend.ttls.values()], [100, 100]);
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
