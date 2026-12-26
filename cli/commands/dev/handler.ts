/**
 * Dev command handler
 */

import { defineSchema, lazySchema } from "veryfront/schemas";
import { isAbsolute, join } from "veryfront/internal/platform/path";
import { cwd } from "veryfront/internal/platform";
import { type HostRuntime, liveHostRuntime } from "#cli/host-runtime";
import { createFileSystem } from "veryfront/internal/platform";
import { setEnv } from "#cli/process-env";
import { cliLogger, DEFAULT_DEV_SERVER_PORT, logWarning, showHeader } from "#cli/utils";
import { refreshLoggerConfig } from "#cli/logger-config";
import { createArgParser, parseArgsOrThrow } from "#cli/shared/args";
import { ensureCliBundlerContracts } from "#cli/shared/default-contracts";
import { isValidPortEnv, parsePortEnv, resolveEnvironmentPort } from "#cli/shared/port-env";
import type { ParsedArgs } from "#cli/shared/types";
import { refreshEnvironmentConfig } from "#cli/environment-config";
import { loadAdditionalEnv, supportsEnvFiles } from "veryfront/utils/env-loader";
import { INVALID_ARGUMENT } from "veryfront/errors";
import { isTruthyEnvValue } from "veryfront/internal/utils";

const getDevArgsSchema = defineSchema((v) =>
  v.object({
    cloud: v.boolean().optional(),
    noCloud: v.boolean().optional(),
    port: v.number().int().min(0).max(65535).default(DEFAULT_DEV_SERVER_PORT),
    project: v.string().optional(),
    env: v.string().min(1).optional(),
    hmr: v.boolean().default(true),
    noHmr: v.boolean().default(false),
    noSync: v.boolean().default(false),
    open: v.boolean().default(false),
    debug: v.boolean().default(false),
  }).refine((args) => !(args.cloud && args.noCloud), "Choose either --cloud or --no-cloud")
);

const DevArgsSchema = lazySchema(getDevArgsSchema);

const parseDevArgsBase = createArgParser(DevArgsSchema, {
  cloud: { keys: ["cloud"], type: "boolean" },
  noCloud: { keys: ["no-cloud"], type: "boolean" },
  port: { keys: ["port", "p"], type: "number" },
  project: { keys: ["project"], type: "string" },
  env: { keys: ["env"], type: "string" },
  hmr: { keys: ["hmr"], type: "boolean" },
  noHmr: { keys: ["no-hmr"], type: "boolean" },
  noSync: { keys: ["no-sync"], type: "boolean" },
  open: { keys: ["open"], type: "boolean" },
  debug: { keys: ["debug", "d"], type: "boolean" },
}, { rejectUnknown: true });

/** Environment equivalent of `--no-sync`, for CI and scripted local runs. */
export const DEV_NO_SYNC_ENV = "VERYFRONT_DEV_NO_SYNC";

/**
 * Parses dev command arguments, honouring `PORT` / `VERYFRONT_PORT` as
 * lower-precedence defaults when no explicit `--port` / `-p` is given, and
 * `VERYFRONT_DEV_NO_SYNC` as the environment form of `--no-sync`.
 */
export function parseDevArgs(
  args: ParsedArgs,
  host: HostRuntime = liveHostRuntime(),
): ReturnType<typeof parseDevArgsBase> {
  const result = parseDevArgsBase(args);
  if (!result.success) return result;

  return {
    success: true,
    data: {
      ...result.data,
      cloud: result.data.noCloud ? false : result.data.cloud,
      port: args.port === undefined && args.p === undefined
        ? resolveEnvironmentPort(host, DEFAULT_DEV_SERVER_PORT)
        : result.data.port,
      noSync: result.data.noSync || isTruthyEnvValue(host.env.get(DEV_NO_SYNC_ENV)),
    },
  };
}

async function resolveProjectDir(projectArg: string | undefined): Promise<string> {
  if (projectArg) {
    const projectDir = isAbsolute(projectArg) ? projectArg : join(cwd(), projectArg);
    cliLogger.debug("Using project directory from --project flag", { projectDir });
    return projectDir;
  }

  const projectDir = cwd();
  const fs = createFileSystem();

  const configPaths = ["veryfront.config.ts", "veryfront.config.js"].map((file) =>
    join(projectDir, file)
  );

  for (const configPath of configPaths) {
    if (await fs.exists(configPath)) return projectDir;
  }

  cliLogger.debug("No veryfront config found, using defaults");
  return projectDir;
}

/** Read `--project`, rejecting a flag given without a directory. */
function devProjectArg(args: ParsedArgs): string | undefined {
  const project = args.project;
  if (project === undefined) return undefined;
  if (typeof project === "string" && project.trim() !== "") return project;
  throw INVALID_ARGUMENT.create({
    detail: "Invalid dev arguments: --project requires a directory",
    context: { command: "dev", issues: [] },
  });
}

/** Env loading steps, replaceable in tests. */
export interface DevProjectEnvDeps {
  supportsEnvFiles: () => boolean;
  loadAdditionalEnv: (options: { cwd: string }) => Promise<void>;
  refreshEnvironmentConfig: () => void;
}

const liveDevProjectEnvDeps: DevProjectEnvDeps = {
  supportsEnvFiles,
  loadAdditionalEnv,
  refreshEnvironmentConfig,
};

/**
 * Resolve the project directory and load its env files when it is not the cwd.
 *
 * CLI startup loads the cwd's env files before the project is known, and
 * server bootstrap skips loading once that happened. Runs before parsing, so
 * project values such as `PORT` count as env defaults. Values already set, from
 * the shell or the cwd, still win. The cwd itself is never read twice.
 */
export async function loadDevProjectEnv(
  args: ParsedArgs,
  deps: DevProjectEnvDeps = liveDevProjectEnvDeps,
): Promise<string> {
  const projectDir = await resolveProjectDir(devProjectArg(args));
  if (deps.supportsEnvFiles()) {
    await deps.loadAdditionalEnv({ cwd: projectDir });
    deps.refreshEnvironmentConfig();
  }
  return projectDir;
}

export async function handleDevCommand(args: ParsedArgs): Promise<void> {
  const host = liveHostRuntime();
  const projectDir = await loadDevProjectEnv(args);
  const opts = parseArgsOrThrow(parseDevArgs, "dev", args);
  showHeader();

  // Warn when `PORT` is set but `--port` overrides it. The developer set an
  // env var that the server is not going to use, and silent divergence is the
  // original defect this fixes. Only `PORT` is surfaced here (not
  // `VERYFRONT_PORT`) because `PORT` is the near-universal convention that
  // developers arriving from Next.js, Vite, Heroku, and Railway expect to work.
  //
  // `portExplicit` is also used to carry provenance into devCommand so that
  // `PORT=3000` is honoured even when 3000 equals the hardcoded default. The
  // sentinel `port !== 3000` check in devCommand must not swallow an explicit
  // env var that happens to equal the default value.
  const portExplicit = args.port !== undefined ||
    args.p !== undefined ||
    isValidPortEnv(host, "PORT") ||
    isValidPortEnv(host, "VERYFRONT_PORT");
  if (args.port !== undefined || args.p !== undefined) {
    const portFromEnv = parsePortEnv(host, "PORT");
    if (portFromEnv !== undefined && opts.port !== portFromEnv) {
      logWarning(
        `PORT=${portFromEnv} is set but --port ${opts.port} takes precedence`,
      );
    }
  }

  await ensureCliBundlerContracts();

  // Enable verbose logging when --debug flag is passed
  if (opts.debug) {
    setEnv("LOG_LEVEL", "DEBUG");
    setEnv("VERYFRONT_DEBUG", "1");
    refreshLoggerConfig();
  }

  const { devCommand } = await import("./index.ts");
  const { done } = await devCommand({
    port: opts.port,
    portExplicit,
    projectDir,
    environment: opts.env,
    hmr: opts.hmr && !opts.noHmr,
    open: opts.open,
    cloud: opts.cloud,
    noSync: opts.noSync,
    // Clear stale ESM caches to prevent module resolution issues from previous
    // runs. devCommand does this only once it has resolved the dev port and
    // found it free. The caches are shared with any dev server already running
    // against this project.
    clearLocalCaches: true,
  });

  // Block until the dev server shuts down.
  // Without this, main.ts reaches exitProcess(0) and terminates immediately.
  await done;
}
