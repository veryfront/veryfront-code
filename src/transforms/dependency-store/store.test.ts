import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { join } from "node:path";
import { computeHash } from "#veryfront/utils";
import { dependencyStorePlacement, storeMaxBytes } from "./index.ts";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import { locateImportMetaSites } from "#veryfront/routing/api/module-loader/source-capability-analyzer.ts";
import {
  type DependencySource,
  DependencyStore,
  type DependencyStoreBackend,
  dependencyUnavailableError,
} from "./store.ts";
import {
  createEsmShDependencySource,
  dependencyEntryUrl,
  type RegistryResponse,
} from "./esm-sh-source.ts";

const INTEGRITY = "dependency-integrity-mismatch";
const UNAVAILABLE = "dependency-unavailable";

/** Rejects with the registered error of this slug, whose message includes the text. */
async function assertRejectsWith(
  fn: () => Promise<unknown>,
  slug: string,
  includes?: string,
): Promise<VeryfrontError> {
  const error = await assertRejects(fn, VeryfrontError, includes) as VeryfrontError;
  assertEquals(error.slug, slug);
  return error;
}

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

/**
 * A gate that opens once `count` callers wait at it, so that many servers are
 * inside the same step at the same moment however the scheduler runs them.
 */
function meetingOf(count: number): () => Promise<void> {
  let waiting = 0;
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return () => {
    waiting += 1;
    if (waiting >= count) open();
    return opened;
  };
}

interface FakeSource extends DependencySource {
  readonly calls: { resolve: number; build: number };
}

function fakeSource(
  options: {
    code?: string;
    version?: string;
    builderVersion?: string;
    /** Called before this source returns, to hold two builds open at once. */
    gate?: () => Promise<void>;
  } = {},
): FakeSource {
  const calls = { resolve: 0, build: 0 };
  return {
    calls,
    builderVersion: options.builderVersion ?? "test.1",
    async resolveVersion() {
      calls.resolve += 1;
      await options.gate?.();
      return options.version ?? "1.3.0";
    },
    async build() {
      calls.build += 1;
      await options.gate?.();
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
    const gate = meetingOf(2);
    // The build source does not return identical bytes for identical input.
    const a = fakeSource({ code: `${CODE}// build a\n`, gate });
    const b = fakeSource({ code: `${CODE}// build b\n`, gate });

    const loads = Promise.all([server(a, shared).load(EXACT), server(b, shared).load(EXACT)]);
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
    const gate = meetingOf(2);
    const a = fakeSource({ version: "1.3.0", gate });
    const b = fakeSource({ version: "1.4.0", gate });

    const loads = Promise.all([server(a, shared).load(RANGE), server(b, shared).load(RANGE)]);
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

    const error = await assertRejectsWith(
      () => server(later, shared).load(EXACT),
      INTEGRITY,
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
          : Promise.reject(dependencyUnavailableError("build source is unreachable")),
    };
    const store = server(source, shared);

    await assertRejectsWith(() => store.load(EXACT), UNAVAILABLE, "unreachable");
    assertEquals(shared.values.size, 0);
    available = true;

    assertEquals((await store.load(EXACT)).code, CODE);
  });

  it("builds a limited number of dependencies at once", async () => {
    let building = 0;
    let peak = 0;
    const source: DependencySource = {
      builderVersion: "test.1",
      resolveVersion: () => Promise.resolve("1.3.0"),
      async build(request) {
        building += 1;
        peak = Math.max(peak, building);
        await new Promise((resolve) => setTimeout(resolve, 5));
        building -= 1;
        return `export default "${request.name}";\n`;
      },
    };
    const store = new DependencyStore({
      local: new MapBackend(),
      source,
      maxEntryBytes: 1024 * 1024,
      maxConcurrentBuilds: 2,
      hash: computeHash,
    });

    const entries = await Promise.all(
      ["a", "b", "c", "d", "e", "f"].map((name) => store.load({ ...EXACT, name })),
    );

    assertEquals(entries.map((entry) => entry.name), ["a", "b", "c", "d", "e", "f"]);
    assertEquals(peak, 2);
  });

  it("holds a limited number of resolved versions in memory", async () => {
    const local = new MapBackend();
    let reads = 0;
    const get = local.get.bind(local);
    local.get = (key) => {
      if (key.startsWith("resolve:")) reads += 1;
      return get(key);
    };
    const source = fakeSource();
    const store = new DependencyStore({
      local,
      source,
      maxEntryBytes: 1024 * 1024,
      maxHeldVersions: 1,
      hash: computeHash,
    });

    await store.load(RANGE);
    await store.load({ ...RANGE, name: "right-pad" });
    const again = await store.load(RANGE);

    // The first range was dropped from memory and read from the store again.
    assertEquals(reads, 3);
    assertEquals(again.version, "1.3.0");
    assertEquals(source.calls.resolve, 2);
  });

  it("links exact versions only when told its storage is not shared", async () => {
    const source = fakeSource();
    const store = new DependencyStore({
      local: new MapBackend(),
      source,
      maxEntryBytes: 1024 * 1024,
      hash: computeHash,
      exactVersionsOnly: true,
    });

    assertEquals((await store.load(EXACT)).code, CODE);
    await assertRejectsWith(() => store.load(RANGE), UNAVAILABLE, "needs an exact version");
    await assertRejectsWith(
      () => store.load({ ...EXACT, version: null }),
      UNAVAILABLE,
      "left-pad@1.2.3",
    );
    assertEquals(source.calls.resolve, 0);
  });

  it("reads the directory's size limit, and refuses one that is not a size", () => {
    assertEquals(storeMaxBytes(undefined), 10 * 1024 * 1024 * 1024);
    assertEquals(storeMaxBytes(" 5000 "), 5000);
    for (const bad of ["0", "-1", "1.5", "10GB"]) {
      assertThrows(() => storeMaxBytes(bad), Error, "VERYFRONT_DEPENDENCY_STORE_MAX_BYTES");
    }
  });

  it("places the store where the operator said, or under the server's own cache", () => {
    const base = { cacheBaseDir: "/cache", configuredDirectory: undefined };
    assertEquals(dependencyStorePlacement({ ...base, production: true }), {
      directory: join("/cache", "veryfront-dependency-store"),
      exactVersionsOnly: true,
    });
    assertEquals(
      dependencyStorePlacement({ ...base, production: false }).exactVersionsOnly,
      false,
    );
    assertEquals(
      dependencyStorePlacement({ ...base, configuredDirectory: "/shared", production: true }),
      { directory: "/shared", exactVersionsOnly: false },
    );
  });

  it("refuses a dependency larger than the entry limit", async () => {
    const shared = new MapBackend();
    const store = server(fakeSource(), shared, { maxEntryBytes: 16 });

    await assertRejectsWith(() => store.load(EXACT), UNAVAILABLE, "16-byte limit");
    assertEquals(shared.values.size, 0);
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
      "https://esm.sh/react-dom@19.2.4/server?external=react,react-dom&target=node&bundle",
    );
    // Only a peer's own entry module contains the peer.
    assertEquals(
      dependencyEntryUrl({ name: "react", version: "19.2.4", subpath: "", query: "" }),
      "https://esm.sh/react@19.2.4?external=react-dom&target=node&bundle",
    );
    assertEquals(
      dependencyEntryUrl({
        name: "react",
        version: "19.2.4",
        subpath: "/compiler-runtime",
        query: "",
      }),
      "https://esm.sh/react@19.2.4/compiler-runtime?external=react,react-dom&target=node&bundle",
    );
    assertEquals(
      dependencyEntryUrl({ ...EXACT, query: "deps=a%401&external=b&target=es2022" }),
      "https://esm.sh/left-pad@1.3.0?external=b,react,react-dom&target=es2022&bundle&deps=a%401",
    );
  });

  it("reads the version of the requested package, not of another one named first", async () => {
    const entry = "https://esm.sh/foo@^1?external=react,react-dom&target=node&bundle";
    const other = registry({
      [entry]: {
        text: `import "/@scope/foo@2.0.0/node/foo.mjs";\nexport * from "/foo@1.4.0/node/foo.mjs";`,
      },
    });
    const outside = registry({ [entry]: { buildPath: "/foo@2.0.0/node/foo.bundle.mjs" } });
    const request = { name: "foo", version: "^1", subpath: "", query: "" };

    assertEquals(await createEsmShDependencySource(other).resolveVersion(request), "1.4.0");
    await assertRejectsWith(
      () => createEsmShDependencySource(outside).resolveVersion(request),
      UNAVAILABLE,
      "outside the requested ^1",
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

  it("stops a build whose modules add up to more than its limit", async () => {
    const filler = "x".repeat(600);
    const { fetch, requests } = registry({
      [ENTRY]: { text: `import "./a.mjs";\nexport const entry = "${filler}";` },
      "https://esm.sh/a.mjs": { text: `import "./b.mjs";\nexport const a = "${filler}";` },
      "https://esm.sh/b.mjs": { text: `import "./c.mjs";\nexport const b = "${filler}";` },
      "https://esm.sh/c.mjs": { text: `export const c = "${filler}";` },
    });

    await assertRejectsWith(
      () => createEsmShDependencySource({ fetch, maxBuildBytes: 1500 }).build(EXACT),
      UNAVAILABLE,
      "over the 1500-byte limit",
    );
    // The last module is never asked for.
    assertEquals(requests.length, 3);
  });

  it("refuses a module that loads a restricted built-in module, however it is written", async () => {
    const sources = [
      `import vm from "node:vm";\nexport default vm;`,
      `import vm from "vm";\nexport default vm;`,
      `const vm = require("node:vm");\nexport default vm;`,
      `const { createRequire } = require("module");\nexport default createRequire;`,
    ];
    for (const text of sources) {
      const { fetch } = registry({ [ENTRY]: { text } });
      await assertRejectsWith(
        () => createEsmShDependencySource({ fetch }).build(EXACT),
        UNAVAILABLE,
        "left-pad@1.3.0 is importing",
      );
    }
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

  it("finds a module's import.meta reads where it is told to, and by default off the build's thread", async () => {
    const { fetch } = registry({
      [ENTRY]: { text: `export { here } from "./here.mjs";` },
      "https://esm.sh/here.mjs": { text: `export const here = import.meta.url;` },
    });
    const located: string[] = [];
    const supplied = await createEsmShDependencySource({
      fetch,
      locateImportMeta: (source) => {
        located.push(source);
        return locateImportMetaSites(source);
      },
    }).build(EXACT);

    // Only the module that reads its location is parsed.
    assertEquals(located, [`export const here = import.meta.url;`]);
    assertStringIncludes(supplied, `"https://esm.sh/here.mjs"`);
    assertEquals(supplied.includes("import.meta"), false);
    // The default locator gives the same module.
    assertEquals(await createEsmShDependencySource({ fetch }).build(EXACT), supplied);
  });

  /** Base64, since Bun gives a percent-encoded `data:` module no exports. */
  async function importBuilt(code: string): Promise<Record<string, unknown>> {
    const bytes = new TextEncoder().encode(code);
    return await import(`data:text/javascript;base64,${btoa(String.fromCharCode(...bytes))}`);
  }

  it("bundles a module that is JavaScript but not TypeScript", async () => {
    const { fetch } = registry({
      [ENTRY]: { text: `export { here, pick } from "./here.mjs";` },
      "https://esm.sh/here.mjs": {
        // An arrow function in a conditional's last branch: the TypeScript
        // grammar reads `(b) : c =>` as a typed arrow function and fails.
        text: `const a = 1, b = 2;\nexport const pick = a ? (b) : c => c;\n` +
          `export const here = import.meta.url;`,
      },
    });

    const code = await createEsmShDependencySource({ fetch }).build(EXACT);

    assertStringIncludes(code, `"https://esm.sh/here.mjs"`);
    assertEquals(code.includes("import.meta"), false);
    const built = await importBuilt(code);
    assertEquals(built.pick, 2);
  });

  it("keeps import.meta.resolve of a package name throwing where the package guards it", async () => {
    const { fetch } = registry({
      [ENTRY]: { text: `export { assets, near, none } from "./here.mjs";` },
      "https://esm.sh/here.mjs": {
        text: `export function assets() {\n` +
          `  try { return import.meta.resolve("some-package/package.json"); } catch { return "guarded"; }\n` +
          `}\n` +
          `export function none() { return import.meta.resolve("some-package"); }\n` +
          `export const near = import.meta.resolve("./near.mjs");`,
      },
    });

    const code = await createEsmShDependencySource({ fetch }).build(EXACT);

    assertEquals(code.includes("import.meta"), false);
    const built = await importBuilt(code);
    assertEquals(built.near, "https://esm.sh/near.mjs");
    assertEquals((built.assets as () => string)(), "guarded");
    assertThrows(
      () => (built.none as () => string)(),
      TypeError,
      "A package name cannot be resolved",
    );
  });

  it("bundles a module that looks up import.meta.env, giving it no value", async () => {
    const { fetch } = registry({
      [ENTRY]: { text: `export * from "./modes.mjs";` },
      "https://esm.sh/modes.mjs": {
        // The first is how jotai 2.10.3 and zustand 5.0.2 middleware are published.
        text: `export const guarded = (import.meta.env?import.meta.env.MODE:void 0)!=="production";
export const optional = import.meta.env?.MODE ?? "none";
export const typed = typeof import.meta !== "undefined" && import.meta.env ? "set" : "unset";
export const names = Object.keys(import.meta.env ?? {});
export const shadowed = ((undefined) => import.meta.env)(1);
export const unguarded = () => import.meta.env.MODE;`,
      },
    });

    const code = await createEsmShDependencySource({ fetch }).build(EXACT);

    assertEquals(code.includes("import.meta"), false);
    const built = await importBuilt(code);
    assertEquals(
      [built.guarded, built.optional, built.typed, built.names, built.shadowed],
      [true, "none", "unset", [], undefined],
    );
    // It throws where it is read, as it does in a browser, not for the whole build.
    assertThrows(() => (built.unguarded as () => string)(), TypeError);
  });

  it("still refuses import.meta uses it cannot bind to the module, naming each", async () => {
    for (
      const [text, form] of [
        [`export const meta = import.meta;`, "it uses the import.meta object itself"],
        [`export const { env } = import.meta;`, "it uses the import.meta object itself"],
        [`import.meta.env = {};`, "it uses the import.meta object itself"],
        [
          `export const resolve = import.meta.resolve;`,
          "it uses import.meta.resolve without calling it",
        ],
        [
          `export const found = (name) => import.meta.resolve(name);`,
          "it calls import.meta.resolve with an argument that is not a fixed string",
        ],
        [
          `export const none = () => import.meta.resolve();`,
          "it calls import.meta.resolve without exactly one argument",
        ],
        [
          `export const from = (parent) => import.meta.resolve("./near.mjs", parent);`,
          "it calls import.meta.resolve without exactly one argument",
        ],
        [`export const broken = import.meta.url +;`, "its source cannot be parsed"],
      ] as const
    ) {
      const { fetch } = registry({
        [ENTRY]: { text: `export * from "./here.mjs";` },
        "https://esm.sh/here.mjs": { text },
      });
      await assertRejectsWith(
        () => createEsmShDependencySource({ fetch }).build(EXACT),
        UNAVAILABLE,
        "Dependency left-pad@1.3.0 uses import.meta in a way that cannot be kept when it is " +
          `bundled: ${form}. Use another version of left-pad, or another package.`,
      );
    }
  });

  it("reports an unreachable or failing build source by the dependency's name", async () => {
    const unreachable = createEsmShDependencySource({
      fetch: () => Promise.reject(new TypeError("network down")),
    });
    const failing = createEsmShDependencySource({
      fetch: () => Promise.resolve({ status: 503, buildPath: null, text: "" }),
    });

    await assertRejectsWith(
      () => unreachable.build(EXACT),
      UNAVAILABLE,
      "left-pad@1.3.0 is not in the dependency store and its build source is unreachable",
    );
    await assertRejectsWith(() => failing.build(EXACT), UNAVAILABLE, "answered 503");
    await assertRejectsWith(
      () => createEsmShDependencySource(registry({})).resolveVersion(EXACT),
      UNAVAILABLE,
      "was not found (404)",
    );
  });
});
