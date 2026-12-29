import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import {
  executorBootstrapInstallationName,
  executorBootstrapInstallations,
  executorBootstrapTestGroups,
} from "../agent/executor-node-bootstrap-groups.fixture.ts";
import { executorInstallationError } from "../agent/executor-runtime-entrypoint.fixture.ts";

it("reports the installation failure before child process warnings in TAP", () => {
  const cause = new Error("Executor channel read failed");
  const warning = "[MODULE_TYPELESS_PACKAGE_JSON] Warning";
  const failure = executorInstallationError(cause, warning);
  assertEquals(failure.message, `Executor installation failed: ${cause.message}\n${warning}`);
  assert(failure.cause === cause);
});

it("keeps cold executor installations inside independent child budgets without omitting coverage", () => {
  // Recorded integration CI costs from run 36805880628, rounded up. Cold
  // loader startup also consumes the wrapper's unchanged 25-second budget.
  const coldCases = [
    ...executorBootstrapInstallations.map((installation) => ({
      name: executorBootstrapInstallationName(installation),
      // CI run 46093271162: cold project installations took up to 7.1s each.
      cost: installation[0] === "project-tools"
        ? 7200
        : installation[0] === "runtime"
        ? 6000
        : 11200,
    })),
    // Run 52419335687 also spent 28.57s on the two project-run cases together.
    { name: "rejects borrowed captured run context before loading project code", cost: 9550 },
    { name: "installs exact captured run context before project code", cost: 19025 },
  ];
  const cases = [
    ...coldCases,
    {
      name: "rejects missing first-party runtime contracts before reading an allocation key",
      cost: 2,
    },
    { name: "accepts native Node when a Deno compatibility namespace is present", cost: 2 },
    { name: "rejects missing and noncanonical bootstrap values before reading a key", cost: 2 },
    { name: "requires the schema validator before key I/O", cost: 2 },
    { name: "rejects an expired allocation before key I/O", cost: 2 },
    { name: "expires during delayed key acquisition and wipes the late key", cost: 61 },
    { name: "rejects short or oversized keys, wipes them, and sanitizes reader errors", cost: 2 },
    {
      name: "reads only fixed environment names and exposes a ready authenticated echo channel",
      cost: 2,
    },
    { name: "rejects an incorrect key without resolving channel readiness", cost: 2 },
    { name: "close before attachment settles readiness and releases listeners", cost: 2 },
    { name: "close after attachment aborts a pending operation and both channels", cost: 2 },
    { name: "abort before attachment settles readiness and releases listeners", cost: 2 },
    { name: "abort after attachment aborts a pending operation and both channels", cost: 2 },
    { name: "aborts pending key acquisition and wipes bytes from a late reader", cost: 2 },
    { name: "rejects already-aborted startup before reading a key", cost: 2 },
    { name: "accepts the maximum canonical generation and workload lifetime", cost: 2 },
    { name: "enforces the validated workload lifetime before attachment", cost: 1002 },
    {
      name: "limits authenticated channel readiness to the absolute allocation deadline",
      cost: 100,
    },
    { name: "caps channel calls and closes attached I/O at the allocation deadline", cost: 200 },
  ];
  const coldStartup = 3_000;
  const childBudget = 25_000;
  assert(
    coldStartup + cases.reduce((sum, test) => sum + test.cost, 0) > childBudget,
    "The recorded aggregate workload must reproduce the old child cancellation",
  );
  const suite = "fixed Node executor bootstrap";
  const groups = executorBootstrapTestGroups();
  const patterns = groups.map((group) => new RegExp(group.pattern));
  assertEquals(
    patterns.some((pattern) => pattern.test(suite)),
    false,
    "Matching the suite bypasses child filtering",
  );
  for (const test of cases) {
    assertEquals(
      patterns.filter((pattern) => pattern.test(`${suite} ${test.name}`)).length,
      1,
      test.name,
    );
  }
  const names = coldCases.map((test) => `${suite} ${test.name}`);
  assertEquals(groups.length, coldCases.length + 1);
  for (const [index, group] of groups.slice(0, -1).entries()) {
    assertEquals(group.expectedTests, 1, `Cold installs share a child budget: ${group.name}`);
    assertEquals(
      names.filter((name) => patterns[index]!.test(name)).length,
      group.expectedTests,
      `Completion count must match the actual installation matrix: ${group.name}`,
    );
  }
  for (const pattern of patterns) {
    const selected = cases.filter((test) => pattern.test(`${suite} ${test.name}`));
    assert(selected.length > 0);
    const elapsed = coldStartup + selected.reduce((sum, test) => sum + test.cost, 0);
    assert(
      elapsed < childBudget,
      `Cold native test group needs ${elapsed}ms, exceeds its 25000ms budget`,
    );
  }
});

it("does not eagerly load unrelated profile tooling before cold executor tests", async () => {
  const fixture = await readFile(
    new URL("../agent/executor-runtime-entrypoint.fixture.ts", import.meta.url),
    "utf8",
  );
  // Node filters test names after evaluating static imports. Each profile must
  // pay only for its own broker helpers inside the unchanged child budget.
  const staticImports = [
    ...fixture.matchAll(/(?:^|\n)import\s+(?!type\b)[^;]*?\sfrom\s*["']([^"']+)["'];/g),
  ]
    .map((match) => match[1]);
  for (
    const module of [
      "executor-model-bridge.ts",
      "executor-discovery-schema.ts",
      "executor-project-tools.ts",
      "executor-http.ts",
      "application-configuration.ts",
      "executor-runtime-entrypoint.ts",
    ]
  ) {
    assertEquals(
      staticImports.some((specifier) => specifier?.endsWith(`/${module}`)),
      false,
      `${module} must load only in the profile that uses it`,
    );
  }
});

it("transforms executor TypeScript without starting esbuild and retains the JSX fallback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vf-executor-loader-"));
  const plain = join(dir, "plain.ts");
  const typed = "export const value: number = 42;";
  const ts = join(dir, "enum.ts");
  const tsx = join(dir, "view.tsx");
  const disposable = join(dir, "disposable.ts");
  const source = "enum Answer { Value = 42 }; export default Answer.Value;";
  try {
    await writeFile(plain, typed);
    await writeFile(ts, source);
    await writeFile(tsx, "export default <div />;");
    await writeFile(
      disposable,
      "const log: string[] = [];\nexport async function run(): Promise<string[]> {\n  await using _res = { async [Symbol.asyncDispose]() { log.push(\"disposed\"); } };\n  return log;\n}\nexport const after = () => log.slice();",
    );
    const resolver = fileURLToPath(new URL("../../node/resolver-sync.mjs", import.meta.url));
    const hooks = new URL("../../node/resolver-hooks.mjs", import.meta.url).href;
    const child = spawn("node", [
      "--enable-source-maps",
      "--import",
      resolver,
      "--input-type=module",
      "--eval",
      `import { loadSync } from ${JSON.stringify(hooks)};
      import { pathToFileURL } from "node:url";
      import { registerHooks } from "node:module";
      const guard = registerHooks({
        resolve(specifier, context, next) {
          if (specifier === "esbuild") throw new Error("Cold TypeScript load started esbuild");
          return next(specifier, context);
        },
      });
      const plain = pathToFileURL(${JSON.stringify(plain)}).href;
      const stripped = loadSync(plain, {}, () => { throw new Error("Unexpected fallback"); });
      const ts = pathToFileURL(${JSON.stringify(ts)}).href;
      const tsx = pathToFileURL(${JSON.stringify(tsx)}).href;
      const result = loadSync(ts, {}, () => { throw new Error("Unexpected fallback"); });
      const value = (await import(ts)).default;
      guard.deregister();
      const using = pathToFileURL(${JSON.stringify(disposable)}).href;
      const lowered = loadSync(using, {}, () => { throw new Error("Unexpected fallback"); });
      const mod = await import(using);
      await mod.run();
      const disposed = mod.after();
      const view = loadSync(tsx, {}, () => { throw new Error("Unexpected fallback"); });
      console.log(JSON.stringify({
        plain: stripped.source, loweredUsing: !/\\busing\\s/.test(lowered.source), disposed, format: result.format, source: result.source, value, jsxFormat: view.format
      }));`,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => stdout += chunk);
    child.stderr.on("data", (chunk) => stderr += chunk);
    const exit = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    assertEquals(exit, 0, stderr);
    const result = JSON.parse(stdout);
    assert(!result.plain.includes(": number"));
    assertEquals(result.plain.indexOf("42"), typed.indexOf("42"));
    assertEquals(result.format, "module");
    assertEquals(result.value, 42);
    assertEquals(result.jsxFormat, "module");
    assert(result.loweredUsing, "await using must be lowered for Node 22");
    assertEquals(result.disposed, ["disposed"]);
    assert(!result.source.includes("enum Answer"));
    assert(result.source.includes("sourceMappingURL="));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
