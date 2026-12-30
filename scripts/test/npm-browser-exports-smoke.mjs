import { readFileSync, writeFileSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import process from "node:process";
import { BROWSER_SAFE_EXPORTS } from "../build/browser-safe-exports.mjs";

// Resolve the consumer's actual bundler, never a repository-installed esbuild.
const bundlerRequire = createRequire(
  resolve(
    process.cwd(),
    "node_modules/@veryfront/ext-bundler-esbuild/package.json",
  ),
);
const { build } = bundlerRequire("esbuild");

// The browser replacement must never weaken Node's request-owned context.
const nativeContext = await import(pathToFileURL(resolve(
  process.cwd(),
  "node_modules/veryfront/esm/src/platform/compat/async-context.js",
)));
if (nativeContext.AsyncLocalStorage !== AsyncLocalStorage) {
  throw new Error("The packed Node runtime lost native AsyncLocalStorage");
}

for (const entry of BROWSER_SAFE_EXPORTS) {
  const specifier = `veryfront/${entry.slice(2)}`;
  const result = await build({
    stdin: {
      contents: `import * as entry from ${
        JSON.stringify(specifier)
      }; globalThis.browserExports = entry;`,
      resolveDir: process.cwd(),
    },
    bundle: true,
    platform: "browser",
    format: "esm",
    write: false,
    metafile: true,
    // These peers are supplied by the browser application. Everything else
    // must resolve, including third-party packages and lazy split chunks.
    external: ["react", "react/*", "react-dom", "react-dom/*"],
  });
  const leaked = Object.keys(result.metafile.inputs).filter((path) =>
    /(?:_dnt\.(?:shims|polyfills)\.js|@deno\/shim-)/.test(path)
  );
  if (leaked.length) {
    throw new Error(`${specifier} bundles server shims:\n${leaked.join("\n")}`);
  }
  console.log(`Browser bundle OK: ${specifier}`);
}

// Execute the installed public entry in a DOM realm without process, require,
// Buffer, or Node builtin shims. Use contract-generated examples, not schemas
// maintained by the consumer.
const fixtures = JSON.parse(readFileSync("runs-browser-fixtures.json", "utf8"));
const contract = await build({
  stdin: {
    contents:
      'import * as contract from "veryfront/runs/contract"; globalThis.runsContract = contract;',
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "browser",
  format: "iife",
  write: false,
  metafile: true,
});
const serverInputs = Object.keys(contract.metafile.inputs).filter((path) =>
  /(?:_dnt|node:|platform\/|target\/(?:client|transport|index)\.js)/.test(path)
);
if (serverInputs.length) {
  throw new Error(`Runs contract loads server modules: ${serverInputs}`);
}
writeFileSync(
  "runs-contract-browser.js",
  contract.outputFiles[0].text + `
    const fixtures = ${JSON.stringify(fixtures)};
    if (typeof process !== "undefined" || typeof require !== "undefined" || typeof Buffer !== "undefined") {
      throw new Error("Node globals leaked into the browser");
    }
    const { validateRunsResponse, RUNS_OPERATIONS } = runsContract;
    if (RUNS_OPERATIONS.getRun.path !== "/runs/{run_id}") throw new Error("Missing operation routes");
    const created = fixtures.createRun.response.body;
    const receipt = { run_id: created.id, status: created.status };
    const cases = [
      ["CreateRunResult", created, { trigger: null }],
      ["CreateRunResult", receipt, { run_id: null }],
      ["CreatedRun", created, { status: "unknown" }],
      ["RunCreationReceipt", receipt, { input: null }],
      ["OkResponse", fixtures.deleteRun.response.body, { ok: false }],
      ["Run", fixtures.getRun.response.body, { status: 42 }],
      ["ListRunsResponse", fixtures.listRuns.response.body, { data: {} }],
      ["RunWait", { reason: "timer", resume_at: "2099-01-01T00:00:00Z" }, { reason: "invalid" }],
      ["InputRequest", fixtures.getInputRequest.response.body, { fields: false }],
      ["ListRunEventsResponse", fixtures.listRunEvents.response.body, { data: {} }],
      ["RunEventSnapshot", fixtures.getRunSnapshot.response.body, { after_event_id: -1 }],
      ["RunEventSummary", fixtures.getRunEventsSummary.response.body, { total: "0" }],
      ["ListRunEventTypesResponse", fixtures.listRunEventTypes.response.body, { data: [{}] }],
    ];
    for (const [schema, body, invalidFields] of cases) {
      const valid = validateRunsResponse(schema, body);
      if (!valid.ok) throw new Error(schema + " rejected: " + JSON.stringify(valid.issues));
      for (const malformed of [null, {}, { ...body, ...invalidFields }]) {
        if (validateRunsResponse(schema, malformed).ok) throw new Error(schema + " accepted malformed resource");
      }
    }
`,
);
