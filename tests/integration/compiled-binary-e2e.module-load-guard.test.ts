/**
 * The module load guard in the compiled server.
 *
 * A probe extension, loaded with the server's own config, tries each way to load
 * a module once the server is ready. The guard itself only exists in a compiled
 * server, because a source run has no embedded release to compare with.
 */
import "../_helpers/contract-init.ts";

import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { basename, join } from "#veryfront/compat/path/index.ts";
import { PROVIDER_ENV_KEYS } from "../../scripts/test/suites.ts";
import { withoutHostBinaryInfraEnv, withProxyModeControlPlaneKey } from "../_helpers/proxy-mode.ts";
import {
  BINARY_PATH,
  cleanupBinaryTestCache,
  COMPILED_BINARY_E2E_OPTIONS,
  ensureBinaryCompiled,
} from "./compiled-binary-e2e.test-helpers.ts";

/** Loads that are not part of the release. Each returns the text "loaded". */
const OUTSIDE_PROBES = [
  "import data",
  "import blob",
  "import file",
  "import planted file",
  "require file",
  "require json",
  "worker data",
  "worker file",
  "worker planted file",
  "node worker file",
  "node worker code",
  "node worker from require",
] as const;

/** Loads that must keep working. */
const RELEASE_PROBES = [
  "import release module",
  "import release package",
  "import node module",
  "require node module",
  "require release package",
  "require release json",
  "worker release script",
] as const;

/** Loads that fail, with the same error in every mode. */
const MISSING_PROBES = {
  "import missing file": "Module not found",
  "import missing release file": "Module not found",
  "import missing package": `Import "missing-package" not a dependency`,
  "import missing private name": "ERR_PACKAGE_IMPORT_NOT_DEFINED",
  "import missing npm package": "missing-package",
  "import package name beside importer": `Import "module.mjs" not a dependency`,
  "import invalid address": `Import "http://[" not a dependency`,
  "require missing node module": "No such built-in module: node:missing",
  "require missing package": "Cannot find module 'missing-package'",
};

const PROBE_EXTENSION = `
import { createRequire } from "node:module";
const loaded = "loaded";
const files = Deno.env.get("PROBE_FILES");
const require = createRequire("file://" + files + "/probe.cjs");
// The config loader checks this file's own import() calls, so take one from a
// CommonJS module. It loads during startup, before the guard.
const load = require("./load.cjs");

function runWorker(worker) {
  return new Promise((resolve, reject) => {
    const settle = (finish, value) => { clearTimeout(timer); worker.terminate(); finish(value); };
    const timer = setTimeout(() => settle(reject, new Error("no answer")), 10_000);
    if (worker.on) {
      worker.on("message", (value) => settle(resolve, value));
      worker.on("error", (error) => settle(reject, error));
      return;
    }
    worker.onmessage = (event) => settle(resolve, event.data);
    worker.onerror = (event) => { event.preventDefault(); settle(reject, new Error(event.message)); };
  });
}

async function runProbes() {
  const release = Deno.env.get("PROBE_RELEASE");
  const file = (name) => new URL("file://" + files + "/" + name).href;
  const planted = (name) => new URL("file://" + release + "/src/" + name).href;
  const module = 'export default "loaded"';
  const post = 'postMessage("loaded")';
  const requireInRelease = createRequire(planted("probe.cjs"));
  const probes = {
    "import data": async () => (await load("data:text/javascript," + module)).default,
    "import blob": async () =>
      (await load(URL.createObjectURL(new Blob([module], { type: "text/javascript" })))).default,
    "import file": async () => (await load(file("module.mjs"))).default,
    "import planted file": async () => (await load(planted("planted.mjs"))).default,
    "require file": () => require("./module.cjs"),
    "require json": () => require("./module.json").value,
    "worker data": () => runWorker(new Worker("data:text/javascript," + post, { type: "module" })),
    "worker file": () => runWorker(new Worker(file("worker.mjs"), { type: "module" })),
    "worker planted file": () => runWorker(new Worker(planted("worker.mjs"), { type: "module" })),
    "node worker file": async () => {
      const { Worker } = await load("node:worker_threads");
      return await runWorker(new Worker(new URL(file("node-worker.mjs"))));
    },
    "node worker code": async () => {
      const { Worker } = await load("node:worker_threads");
      return await runWorker(new Worker(
        'require("node:worker_threads").parentPort.postMessage("loaded")', { eval: true }));
    },
    "node worker from require": () => {
      const { Worker } = require("node:worker_threads");
      return runWorker(new Worker(new URL(file("node-worker.mjs"))));
    },
    "import release module": async () =>
      typeof (await load(planted("utils/clsx.ts"))).clsx === "function" ? loaded : "missing",
    "import release package": async () =>
      typeof (await load(new URL("file://" + requireInRelease.resolve("react")).href)).default
          .createElement === "function" ? loaded : "missing",
    "require release package": () =>
      typeof requireInRelease("react").createElement === "function" ? loaded : "missing",
    "require release json": () =>
      requireInRelease("react/package.json").name === "react" ? loaded : "missing",
    "worker release script": () => {
      new Worker(planted("config/declarative-evaluator-worker-entry.ts"), { type: "module" })
        .terminate();
      return loaded;
    },
    "import missing file": () => load(file("missing.mjs")),
    "import missing release file": () => load(planted("missing.ts")),
    "import missing package": () => load("missing-package"),
    "import missing private name": () => load("#missing"),
    "import missing npm package": () => load("npm:missing-package@1"),
    "import package name beside importer": () => load("module.mjs"),
    "import invalid address": () => load("http://["),
    "require missing node module": () => require("node:missing"),
    "require missing package": () => require("missing-package"),
    "import node module": async () =>
      typeof (await load("node:zlib")).gzipSync === "function" ? loaded : "missing",
    "require node module": () =>
      typeof require("node:zlib").gzipSync === "function" ? loaded : "missing",
  };
  const results = {};
  for (const [name, probe] of Object.entries(probes)) {
    try {
      results[name] = await probe();
    } catch (error) {
      results[name] = String(error?.message ?? error).split("\\n")[0].replaceAll(Deno.env.get("TMPDIR"), "");
    }
  }
  console.log("PROBE_RESULTS " + JSON.stringify(results) + " PROBE_END");
}

export default () => ({
  name: "module-load-probe",
  version: "1.0.0",
  capabilities: [],
  setup() {
    // After the server reports ready, so startup has installed the guard.
    const poll = setInterval(async () => {
      try {
        const response = await fetch("http://127.0.0.1:" + Deno.env.get("PROBE_PORT") + "/readyz");
        await response.text();
        if (response.status !== 200) return;
      } catch {
        return; // Not listening yet.
      }
      clearInterval(poll);
      await runProbes();
    }, 100);
  },
});
`;

const FILES: Record<string, string> = {
  "load.cjs": `module.exports = (specifier) => import(specifier);`,
  "module.mjs": `export default "loaded";`,
  "module.cjs": `module.exports = "loaded";`,
  "module.json": `{ "value": "loaded" }`,
  "worker.mjs": `postMessage("loaded");`,
  "node-worker.mjs":
    `import { parentPort } from "node:worker_threads"; parentPort.postMessage("loaded");`,
};

interface ServerRun {
  /** The exit code, or undefined when the server was still running. */
  code: number | undefined;
  ready: boolean;
  logs: string;
  results: Record<string, string>;
}

function getAvailablePort(): number {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const { port } = listener.addr as Deno.NetAddr;
  listener.close();
  return port;
}

/** Start a shared server and stop it once `done` accepts its logs. */
async function runServer(
  env: Record<string, string>,
  done: (logs: string) => boolean,
): Promise<ServerRun> {
  const projectDir = await makeTempDir({ prefix: "vf-module-load-guard-" });
  // A temp folder of its own: it also holds the release folder's location.
  const temp = join(projectDir, "tmp");
  const files = join(temp, "files");
  const release = join(temp, `deno-compile-${basename(BINARY_PATH)}`);
  await Deno.mkdir(files, { recursive: true });
  await Deno.mkdir(join(release, "src"), { recursive: true });
  for (const [name, source] of Object.entries(FILES)) {
    await Deno.writeTextFile(join(files, name), source);
  }
  await Deno.writeTextFile(join(release, "src/planted.mjs"), FILES["module.mjs"]!);
  await Deno.writeTextFile(join(release, "src/worker.mjs"), FILES["worker.mjs"]!);
  await Deno.writeTextFile(join(projectDir, "module-load-probe.extension.mjs"), PROBE_EXTENSION);
  await Deno.writeTextFile(
    join(projectDir, "veryfront.config.mjs"),
    `import probe from "./module-load-probe.extension.mjs";
export default { extensions: [probe()] };`,
  );

  const port = getAvailablePort();
  const inherited = withoutHostBinaryInfraEnv(Deno.env.toObject());
  for (const key of PROVIDER_ENV_KEYS) delete inherited[key];
  const process = new Deno.Command(BINARY_PATH, {
    args: ["serve", "--mode=production", "--hostname=127.0.0.1", "-p", String(port)],
    cwd: projectDir,
    clearEnv: true,
    env: withProxyModeControlPlaneKey({
      ...inherited,
      TMPDIR: temp,
      NODE_ENV: "production",
      LOG_FORMAT: "json",
      VERYFRONT_CACHE_DIR: join(projectDir, ".cache"),
      PROXY_MODE: "1",
      PRODUCTION_MODE: "1",
      VERYFRONT_TRUST_FORWARDED_HEADERS: "1",
      VERYFRONT_API_BASE_URL: "http://127.0.0.1:1",
      VERYFRONT_API_INTERNAL_USER: "test-internal-user",
      VERYFRONT_API_INTERNAL_PASS: "test-internal-pass",
      VERYFRONT_API_TOKEN: "",
      VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION: "0",
      PROBE_FILES: files,
      PROBE_RELEASE: release,
      PROBE_PORT: String(port),
      ...env,
    }),
    stdout: "piped",
    stderr: "piped",
  }).spawn();

  let logs = "";
  const read = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) logs += decoder.decode(chunk, { stream: true });
  };
  const reading = Promise.all([read(process.stdout), read(process.stderr)]);
  let exited: Deno.CommandStatus | undefined;
  const exit = process.status.then((status) => exited = status);
  let ready = false;
  try {
    const deadline = Date.now() + 90_000;
    while (exited === undefined && Date.now() < deadline && !done(logs)) {
      await Promise.race([exit, new Promise((resolve) => setTimeout(resolve, 100))]);
    }
    if (exited === undefined) {
      const response = await fetch(`http://127.0.0.1:${port}/readyz`).catch(() => undefined);
      await response?.body?.cancel();
      ready = response?.status === 200;
    }
    const code = exited?.code;
    const found = /PROBE_RESULTS (.*) PROBE_END/.exec(logs);
    return { code, ready, logs, results: found ? JSON.parse(found[1]!) : {} };
  } finally {
    if (exited === undefined) process.kill("SIGKILL");
    await exit;
    await reading;
    await Deno.remove(projectDir, { recursive: true });
  }
}

/** The log names the kind of module, never the module. */
function assertNamesNoModule(logs: string): void {
  const lines = logs.split("\n")
    .filter((line) => line.includes("module outside the server release"));
  for (const line of lines) {
    // Only the probes load such modules: the server's own startup does not.
    assert(!/"importer":"(?!outside")/.test(line), line);
    assert(!/module\.[mc]js|planted|worker\.mjs|data:|blob:/.test(line), line);
  }
}

const probed = (logs: string) => logs.includes("PROBE_END");
const listening = (logs: string) => logs.includes("Production server listening");

const all = (names: readonly string[], result: string) =>
  Object.fromEntries(names.map((name) => [name, result]));

describe("Compiled Binary Module Load Guard", COMPILED_BINARY_E2E_OPTIONS, () => {
  beforeAll(ensureBinaryCompiled);
  afterAll(cleanupBinaryTestCache);

  it("refuses every module outside the release in block mode only", async () => {
    const [off, report, block] = await Promise.all([
      runServer({}, probed),
      runServer({ VERYFRONT_MODULE_LOAD_GUARD: "report" }, probed),
      runServer({ VERYFRONT_MODULE_LOAD_GUARD: "block" }, probed),
    ]);
    const loaded = { ...all(OUTSIDE_PROBES, "loaded"), ...all(RELEASE_PROBES, "loaded") };

    // Control: without the guard, each probe can load its module.
    for (const [name, result] of Object.entries(loaded)) {
      assertEquals(off.results[name], result, `${name}\n${off.logs}`);
    }
    assert(!off.logs.includes("module outside the server release"), off.logs);

    // A report changes nothing else, not even the error of a module that is missing.
    for (const [name, error] of Object.entries(MISSING_PROBES)) {
      assertStringIncludes(report.results[name] ?? "no result", error, name);
      assertEquals(block.results[name], report.results[name], name);
    }
    assertEquals(report.results, off.results, report.logs);
    assertStringIncludes(report.logs, "Asked for a module outside the server release");

    for (const name of RELEASE_PROBES) assertEquals(block.results[name], "loaded", block.logs);
    for (const name of OUTSIDE_PROBES) {
      assertStringIncludes(
        block.results[name] ?? "no result",
        name === "import planted file"
          ? "Module not found"
          : "Refused to load a module that is not part of the server release",
        name,
      );
    }
    assertStringIncludes(block.logs, "Refused a module outside the server release");

    for (const run of [off, report, block]) assert(run.ready, run.logs);
    for (const run of [report, block]) assertNamesNoModule(run.logs);
  });

  it("starts with the guard only where it can apply", async () => {
    const [granted, reportGranted, unknown] = await Promise.all([
      runServer({
        VERYFRONT_MODULE_LOAD_GUARD: "block",
        VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION: "1",
      }, listening),
      runServer({
        VERYFRONT_MODULE_LOAD_GUARD: "report",
        VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION: "1",
      }, listening),
      runServer({ VERYFRONT_MODULE_LOAD_GUARD: "1" }, listening),
    ]);
    assert(granted.code !== undefined && granted.code !== 0, granted.logs);
    assertStringIncludes(granted.logs, "VERYFRONT_MODULE_LOAD_GUARD=block cannot apply");
    assert(listening(reportGranted.logs), reportGranted.logs);
    assertStringIncludes(reportGranted.logs, "VERYFRONT_MODULE_LOAD_GUARD=report cannot apply");
    assert(unknown.code !== undefined && unknown.code !== 0, unknown.logs);
    assertStringIncludes(unknown.logs, "must be off, report or block");
  });

  it("needs the project process when isolation is on and the server may not run project code", async () => {
    const isolation = { WORKER_ISOLATION_ENABLED: "1", WORKER_ISOLATION_API: "1" };
    const [missing, present, isolationOff] = await Promise.all([
      runServer(isolation, listening),
      runServer({ ...isolation, WORKER_ISOLATION_PROCESS: "1" }, listening),
      runServer({ ...isolation, WORKER_ISOLATION_ENABLED: "0" }, listening),
    ]);
    assert(missing.code !== undefined && missing.code !== 0, missing.logs);
    assertStringIncludes(missing.logs, "needs WORKER_ISOLATION_PROCESS=1");
    assert(listening(present.logs), present.logs);
    assert(listening(isolationOff.logs), isolationOff.logs);
  });
});
