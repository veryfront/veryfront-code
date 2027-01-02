/**
 * Veryfront CLI entry point.
 *
 * @module cli
 *
 * @example
 * ```sh
 * npx veryfront@latest dev
 * ```
 */

// A server binary starts itself with this argument to run one project's code
// in a process of its own. Checked first: a runner loads none of the CLI.
if (Deno.args[0] === "__veryfront_internal_project_runner") {
  const { runProjectRunner } = await import("veryfront/security/sandbox/project-runner-main");
  await runProjectRunner();
}

if (Deno.args[0] === "__veryfront_internal_scaffold_writer") {
  const { exitSecureScaffoldWriterProcess } = await import("./scaffold/secure-writer.ts");
  await exitSecureScaffoldWriterProcess();
}

const { ignoreClosedOutputPipes } = await import("./utils/exit-after-output.ts");
ignoreClosedOutputPipes();

// Set the CLI logger preset before importing modules that may log during initialization.
const { setLoggerPreset, setLoggerStderrOnly } = await import("#cli/logger-config");
setLoggerPreset("cli");
// Argument-parser dependencies can log before the command is known. Keep
// startup diagnostics off stdout until the protocol mode is established.
setLoggerStderrOnly(true);

// Documentation is available even outside a project or with broken application configuration.
const { earlyDocsArguments } = await import("./commands/docs/arguments.ts");
const docsArgs = earlyDocsArguments(Deno.args);
if (docsArgs) {
  const { runDocsCommandAndExit } = await import("./commands/docs/command.ts");
  await runDocsCommandAndExit(docsArgs);
}

// Establish machine-output mode before startup modules can emit diagnostics.
const { parseCliArgs } = await import("./shared/args.ts");
const args = parseCliArgs(Deno.args);
setLoggerStderrOnly(args._[0] === "mcp");
const ndjsonRuns = args.ndjson === true &&
  (args._[0] === "project" || args._[0] === "projects") && args._[1] === "runs";
if (args.json || args.j || ndjsonRuns) {
  const { setJsonMode } = await import("./shared/json-output.ts");
  setJsonMode(true);
}

// Extract the esbuild binary before importing feature modules that may load esbuild.
await import("veryfront/platform/esbuild-init");
// Compiled-binary discovery loads its runtime module registry on first use, so
// commands that never discover project code do not import every public entry
// point. The specifier stays a string literal so `deno compile` embeds it.
const { registerDiscoveryRuntimeModulesLoader } = await import(
  "veryfront/discovery/runtime-modules"
);
registerDiscoveryRuntimeModulesLoader(() =>
  import("veryfront/discovery/runtime-modules-bootstrap")
);

// All imports below must be dynamic to ensure esbuild init completes first
const { hasEnvLoaded, loadEnv, markEnvLoaded, supportsEnvFiles } = await import(
  "veryfront/utils/env-loader"
);

/** Load `.env` files and initialize environment config if not already done. */
async function ensureEnvLoaded(): Promise<void> {
  if (hasEnvLoaded()) return;

  if (supportsEnvFiles()) {
    try {
      await loadEnv();
    } catch (e) {
      // Missing .env is fine; log other errors for debuggability
      if (e instanceof Deno.errors.NotFound === false) {
        console.error(`Warning: failed to load .env: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  markEnvLoaded();

  const { initEnvironmentConfig } = await import(
    "veryfront/config"
  );
  initEnvironmentConfig();
}

await ensureEnvLoaded();
const { routeCommand } = await import("./router.ts");
await routeCommand(args);

// Exit cleanly after one-shot commands. Long-running commands (dev, start, mcp)
// never return from routeCommand, so this only runs for commands like deploy, push, init, build.
// The exit waits for printed output that a pipe has not taken yet.
const { exitProcessAfterOutput } = await import("./utils/index.ts");
await exitProcessAfterOutput(0);
