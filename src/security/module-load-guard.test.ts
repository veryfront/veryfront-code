import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createLoadReporter,
  createModuleLoadGuard,
  moduleLoadGuardObstacle,
  type OutsideLoad,
  readModuleLoadGuardMode,
} from "./module-load-guard.ts";

const ROOT = "file:///tmp/deno-compile-server/";
const WORKER_THREADS = `${ROOT}src/security/guarded-worker-threads.ts`;
const PROJECT_WORKER = `${ROOT}src/security/sandbox/worker-script.ts`;
const EMBEDDED = new Set([
  "/tmp/deno-compile-server/src/server/start.ts",
  "/tmp/deno-compile-server/src/a file.ts",
  "/tmp/deno-compile-server/src/security/sandbox/worker-script.ts",
  "/tmp/deno-compile-server/node_modules/pkg/index.js",
]);
const IMPORT = { conditions: ["node", "import"], parentURL: `${ROOT}src/server/start.ts?v=1` };
const REQUIRE = { conditions: ["node", "require"], parentURL: `${ROOT}node_modules/pkg/index.js` };
const REFUSED = "not part of the server release";

function createGuard(mode: "report" | "block") {
  const loads: OutsideLoad[] = [];
  const guard = createModuleLoadGuard({
    mode,
    releaseRoot: ROOT,
    isEmbeddedFile: (path) => EMBEDDED.has(path),
    fileExists: (path) => !path.includes("missing"),
    hasBuiltin: (url) => url === "node:os",
    temporaryFolder: "/var/folders/T",
    projectWorkerUrl: PROJECT_WORKER,
    workerThreadsUrl: WORKER_THREADS,
    report: (load) => loads.push(load),
  });
  const load = (url: string, context = IMPORT) => {
    guard.resolve(url, context, (specifier) => ({ url: specifier }));
    return guard.load(url, context);
  };
  return { guard, load, loads };
}

describe("module load guard", () => {
  describe("mode", () => {
    for (
      const [value, mode] of [
        [undefined, "off"],
        ["", "off"],
        ["off", "off"],
        [" Report ", "report"],
        ["block", "block"],
      ] as const
    ) {
      it(`reads ${JSON.stringify(value)} as ${mode}`, () => {
        // An empty string stands in for an unset value, which would read the environment.
        assertEquals(readModuleLoadGuardMode(value ?? ""), mode);
      });
    }

    for (const value of ["1", "true", "on", "blocked"]) {
      it(`rejects ${value}`, () => {
        assertThrows(() => readModuleLoadGuardMode(value), Error, "must be off, report or block");
      });
    }

    it("applies only to a compiled server that does not run project code", () => {
      assertEquals(moduleLoadGuardObstacle(false, true), undefined);
      assertEquals(typeof moduleLoadGuardObstacle(false, false), "string");
      assertEquals(typeof moduleLoadGuardObstacle(true, true), "string");
    });
  });

  describe("release modules", () => {
    for (
      const url of [
        "node:os",
        `${ROOT}src/server/start.ts`,
        `${ROOT}src/server/start.ts?v=1#part`,
        `${ROOT}src/a%20file.ts`,
      ]
    ) {
      it(`loads ${url}`, () => {
        const { load, loads } = createGuard("block");
        assertEquals(load(url), { source: null, shortCircuit: true });
        assertEquals(loads, []);
      });
    }

    it("leaves a required module to the default loader", () => {
      const { load, loads } = createGuard("block");
      assertEquals(load(`${ROOT}node_modules/pkg/index.js`, REQUIRE), {
        source: null,
        format: "builtin",
        shortCircuit: true,
      });
      assertEquals(loads, []);
    });
  });

  describe("missing modules", () => {
    const beside = (specifier: string, context: { parentURL?: string }) => ({
      url: URL.parse(specifier, context.parentURL)?.href ?? null,
    });

    for (const specifier of ["pkg", "@scope/pkg/part", "#name", ""]) {
      it(`keeps the runtime's error for the package name ${JSON.stringify(specifier)}`, () => {
        const { guard, loads } = createGuard("block");
        const error = assertThrows(() => guard.resolve(specifier, IMPORT, beside), TypeError);
        // The runtime puts the text of this error in its own.
        assertEquals(
          String(error),
          `Import "${specifier}" not a dependency and not in import map from "${IMPORT.parentURL}"`,
        );
        assertEquals(loads, []);
      });
    }

    it("leaves paths, URLs and resolved packages alone", () => {
      const { guard, loads } = createGuard("block");
      for (const specifier of ["./start.ts", "../server/start.ts", "."]) {
        assertEquals(
          guard.resolve(specifier, IMPORT, beside).url,
          beside(specifier, IMPORT).url,
        );
      }
      // The import map can point a package name at the file next to its importer.
      assertEquals(
        guard.resolve("start.ts", IMPORT, beside).url,
        `${ROOT}src/server/start.ts`,
      );
      assertEquals(guard.resolve("http://[", IMPORT, beside).url, null);
      const url = `${ROOT}node_modules/pkg/index.js`;
      assertEquals(guard.resolve("pkg", IMPORT, () => ({ url })).url, url);
      assertEquals(loads, []);
    });

    it("keeps the runtime's error for a missing file", () => {
      const url = "file:///app/missing.mjs";
      for (const mode of ["report", "block"] as const) {
        const { load, loads } = createGuard(mode);
        const error = assertThrows(() => load(url), TypeError);
        assertEquals(String(error), `Module not found: ${url}`);
        assertEquals(loads, []);
      }
    });

    it("leaves a missing release file to the default loader in report mode", () => {
      const { load } = createGuard("report");
      assertEquals(load(`${ROOT}src/missing.ts`), { source: null, shortCircuit: true });
    });

    it("keeps the runtime's error for an unknown built-in module", () => {
      const { load } = createGuard("report");
      const error = assertThrows(
        () => load("node:unknown", REQUIRE),
        Error,
        "No such built-in module: node:unknown",
      );
      assertEquals(Reflect.get(error as Error, "code"), "ERR_UNKNOWN_BUILTIN_MODULE");
      assertEquals(load("node:os", REQUIRE).format, "builtin");
    });
  });

  describe("other modules", () => {
    const file = (folder: string) => ({ kind: "file", folder });
    const cases: Array<[string, Record<string, string>]> = [
      ["data:text/javascript,1", { kind: "data" }],
      ["blob:null/6b7f", { kind: "blob" }],
      ["https://example.com/module.js", { kind: "remote" }],
      ["custom:module", { kind: "other" }],
      [`${ROOT}src/planted.ts`, file("release")],
      [`${ROOT}src%2Fserver%2Fstart.ts`, file("release")],
      ["file:///tmp/deno-compile-server-2/src/server/start.ts", file("temporary")],
      ["file:///tmp/module.mjs", file("temporary")],
      ["file:///private/var/folders/T/module.mjs", file("temporary")],
      ["file:///app/module.mjs", file("other")],
    ];
    for (const [url, expected] of cases) {
      it(`refuses ${url} in block mode and reports it in report mode`, () => {
        const load = { via: "import", ...expected, importer: "src/server/start.ts" };
        const block = createGuard("block");
        assertThrows(
          () => block.load(url),
          TypeError,
          // The release does not have this file.
          expected.folder === "release" ? `Module not found: ${url}` : REFUSED,
        );
        assertEquals(block.loads, [load] as OutsideLoad[]);

        const report = createGuard("report");
        report.load(url);
        assertEquals(report.loads[0], load as OutsideLoad);
      });
    }

    it("names require and an importer outside the release", () => {
      const { load, loads } = createGuard("report");
      load("file:///tmp/module.cjs", { ...REQUIRE, parentURL: "file:///tmp/parent.cjs" });
      assertEquals(loads, [
        { via: "require", kind: "file", folder: "temporary", importer: "outside" },
      ]);
    });
  });

  describe("workers", () => {
    it("starts an embedded script", () => {
      const { guard, loads } = createGuard("block");
      const url = `${ROOT}src/server/start.ts`;
      assertEquals(guard.admitWorker(new URL(url)), url);
      assertEquals(guard.admitNodeWorker(new URL(url)), new URL(url));
      assertEquals(
        guard.admitNodeWorker("/tmp/deno-compile-server/src/server/start.ts"),
        new URL(url),
      );
      assertEquals(loads, []);
    });

    for (
      const [script, kind] of [
        ["data:text/javascript,1", "data"],
        [" data:text/javascript,1", "data"],
        ["da\nta:text/javascript,1", "data"],
        ["blob:null/6b7f", "blob"],
        [`${ROOT}src/planted.ts`, "file"],
        [PROJECT_WORKER, "project-worker"],
        [`${PROJECT_WORKER.replace(".ts", "%2Ets")}?v=1`, "project-worker"],
      ]
    ) {
      it(`refuses ${script}`, () => {
        const { guard, loads } = createGuard("block");
        assertThrows(() => guard.admitWorker(script!), TypeError, REFUSED);
        assertThrows(() => guard.admitNodeWorker(new URL(script!)), TypeError, REFUSED);
        assertEquals(loads.map((load) => [load.via, load.kind]), [
          ["worker", kind],
          ["worker", kind],
        ]);
      });
    }

    it("refuses a script that is not a URL", () => {
      const { guard, loads } = createGuard("block");
      assertThrows(() => guard.admitWorker("./worker.mjs"), TypeError, REFUSED);
      assertEquals(loads, [{ via: "worker", kind: "other" }]);
    });

    it("refuses source code and unknown paths for a Node worker", () => {
      const { guard } = createGuard("block");
      assertThrows(() => guard.admitNodeWorker("1", { eval: true }), TypeError, REFUSED);
      assertThrows(() => guard.admitNodeWorker("/app/worker.mjs"), TypeError, REFUSED);
    });

    it("reads a script URL once", () => {
      const { guard } = createGuard("block");
      let reads = 0;
      const script = {
        toString: () => reads++ === 0 ? `${ROOT}src/server/start.ts` : "data:text/javascript,1",
      };
      assertEquals(guard.admitWorker(script as unknown as URL), `${ROOT}src/server/start.ts`);
    });

    it("gives imports of node:worker_threads the guarded module", () => {
      const { guard } = createGuard("block");
      const next = () => ({ url: "node:worker_threads" });
      assertEquals(guard.resolve("worker_threads", IMPORT, next).url, WORKER_THREADS);
      assertEquals(
        guard.resolve("node:worker_threads", { ...IMPORT, parentURL: WORKER_THREADS }, next).url,
        "node:worker_threads",
      );
      assertEquals(guard.resolve("worker_threads", REQUIRE, next).url, "node:worker_threads");
    });
  });

  it("logs each distinct load once and stops at a limit", () => {
    const lines: unknown[][] = [];
    const log = (...args: unknown[]) => void lines.push(args);
    const report = createLoadReporter("report", { warn: log, error: log } as never);
    for (let round = 0; round < 2; round++) {
      for (let index = 0; index < 150; index++) {
        report({ via: "import", kind: "data", importer: `src/${index}.ts` });
      }
    }
    assertEquals(lines.length, 101);
    assertEquals(lines[0], ["Asked for a module outside the server release", {
      via: "import",
      kind: "data",
      importer: "src/0.ts",
    }]);
    assertEquals(lines[100]!.length, 1);
  });
});
