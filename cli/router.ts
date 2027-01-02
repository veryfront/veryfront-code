/**
 * Command routing logic for CLI
 *
 * @module cli/router
 */

import {
  isIntegrationErrorContext,
  readIntegrationErrorContext,
  readIntegrationThrowableContext,
} from "veryfront/internal/integrations/diagnostics";

import { cliErrorBoundary, type VeryfrontError } from "veryfront/internal/errors";
import { cliLogger, isVerbose, VERSION } from "#cli/utils";
import {
  getStructuredCommandHelp,
  getStructuredMainHelp,
  showCommandHelp,
  showMainHelp,
} from "./help/index.ts";
import { setColorOverride, shouldUseColor } from "./ui/colors.ts";
import { exitProcessAfterOutput, setQuietMode, setVerboseMode } from "./utils/index.ts";
import { ensureCliSchemaValidator } from "./shared/default-contracts.ts";
import {
  createErrorEnvelope,
  createSuccessEnvelope,
  type ErrorEnvelope,
  isJsonMode,
  outputJson,
  setJsonMode,
  setOutputPath,
} from "#cli/shared/json-output";
import { detectCI, setAutoConfirm, setNonInteractive } from "./shared/interactive.ts";
import type { ParsedArgs } from "./shared/types.ts";
import { redactForSerialization } from "veryfront/internal/utils";

type CommandHandler = (args: ParsedArgs) => Promise<void>;
type CommandLoader = () => Promise<CommandHandler>;

/**
 * Command registry mapping command names to their handlers.
 * Aliases (e.g. "preview" → serve, "g" → generate) are duplicate entries.
 */
const commands: Record<string, CommandLoader> = {
  "init": async () => (await import("#cli/commands/init/handler")).handleInitCommand,
  "dev": async () => (await import("./commands/dev/handler.ts")).handleDevCommand,
  "build": async () => (await import("./commands/build/handler.ts")).handleBuildCommand,
  "preview": async () => (await import("./commands/serve/handler.ts")).handleServeCommand,
  "serve": async () => (await import("./commands/serve/handler.ts")).handleServeCommand,
  "doctor": async () => (await import("./commands/doctor/handler.ts")).handleDoctorCommand,
  "clean": async () => (await import("./commands/clean/handler.ts")).handleCleanCommand,
  "analyze-chunks": async () =>
    (await import("./commands/analyze-chunks/handler.ts")).handleAnalyzeChunksCommand,
  "routes": async () => (await import("#cli/commands/routes/handler")).handleRoutesCommand,
  "studio": async () => (await import("./commands/studio/handler.ts")).handleStudioCommand,
  "styles": async () => (await import("./commands/styles/handler.ts")).handleStylesCommand,
  "lock": async () => (await import("./commands/lock/handler.ts")).handleLockCommand,
  "generate": async () => (await import("./commands/generate/handler.ts")).handleGenerateCommand,
  "g": async () => (await import("./commands/generate/handler.ts")).handleGenerateCommand,
  "pull": async () => (await import("./commands/pull/index.ts")).handlePullCommand,
  "push": async () => (await import("./commands/push/index.ts")).handlePushCommand,
  "api-keys": async () => (await import("./commands/api-keys/handler.ts")).handleApiKeysCommand,
  "project": async () => (await import("./commands/project/index.ts")).handleProjectCommand,
  "projects": async () => (await import("./commands/project/index.ts")).handleProjectCommand,
  "uploads": async () => (await import("./commands/uploads/index.ts")).handleUploadsCommand,
  "files": async () => (await import("./commands/files/index.ts")).handleFilesCommand,
  "sandbox": async () => (await import("./commands/sandbox/handler.ts")).handleSandboxCommand,
  "knowledge": async () => (await import("./commands/knowledge/index.ts")).handleKnowledgeCommand,
  "merge": async () => (await import("./commands/merge/handler.ts")).handleMergeCommand,
  "deploy": async () => (await import("./commands/deploy/handler.ts")).handleDeployCommand,
  "integration": async () =>
    (await import("./commands/integration/handler.ts")).handleIntegrationCommand,
  "env": async () => (await import("./commands/env/handler.ts")).handleEnvCommand,
  "up": async () => (await import("./commands/up/index.ts")).handleUpCommand,
  "schedule": async () => (await import("./commands/schedule/handler.ts")).handleScheduleCommand,
  "schedules": async () => (await import("./commands/schedules/handler.ts")).handleSchedulesCommand,
  "login": async () => async (args) => {
    const { hasProviderFlag, parseLoginMethod, reportRemovedProviderFlag } = await import(
      "./auth/utils.ts"
    );
    const method = parseLoginMethod(args);
    // --json keeps its structured usage error, including for the removed
    // --provider flag: machine-readable output must never become prose.
    if (isJsonMode() && (hasProviderFlag(args) || method)) {
      await outputCliJsonError("login", {
        code: "USAGE_ERROR",
        slug: "invalid-arguments",
        registrySlug: "invalid-argument",
        message: "Explicit login methods are not supported with --json.",
      });
      return exitProcessAfterOutput(2);
    }
    if (await reportRemovedProviderFlag("login", args)) {
      return exitProcessAfterOutput(2);
    }
    const { login } = await import("./auth/index.ts");
    if (!await login(method)) return exitProcessAfterOutput(1);
  },
  "logout": async () => async (args) => {
    const { reportRemovedProviderFlag } = await import("./auth/utils.ts");
    if (await reportRemovedProviderFlag("logout", args)) {
      return exitProcessAfterOutput(2);
    }
    const { logout } = await import("./auth/index.ts");
    await logout();
  },
  "whoami": async () => async () => {
    const { whoami } = await import("./auth/index.ts");
    // The exit code is the machine-readable answer: 0 authenticated, 1 not.
    if (!await whoami()) return exitProcessAfterOutput(1);
  },
  "install": async () => (await import("./commands/install/handler.ts")).handleInstallCommand,
  "uninstall": async () => (await import("./commands/install/handler.ts")).handleUninstallCommand,
  "demo": async () => (await import("./commands/demo/handler.ts")).handleDemoCommand,
  "extension": async () => (await import("./commands/extension/handler.ts")).handleExtensionCommand,
  "mcp": async () => (await import("./commands/mcp/handler.ts")).handleMCPCommand,
  "issues": async () => (await import("./commands/issues/index.ts")).handleIssuesCommand,
  "start": async () => (await import("./commands/start/handler.ts")).handleStartCommand,
  "task": async () => (await import("./commands/task/handler.ts")).handleTaskCommand,
  "chat": async () => (await import("./commands/chat/handler.ts")).handleChatCommand,
  "eval": async () => (await import("./commands/eval/handler.ts")).handleEvalCommand,
  "workflow": async () => (await import("./commands/workflow/handler.ts")).handleWorkflowCommand,
  "worker": async () => (await import("./commands/worker/handler.ts")).handleWorkerCommand,
  "schema": async () => (await import("./commands/schema/handler.ts")).handleSchemaCommand,
  "test": async () => (await import("./commands/test/handler.ts")).handleTestCommand,
  "lint": async () => (await import("./commands/lint/handler.ts")).handleLintCommand,
  "skills": async () => (await import("./commands/skills/handler.ts")).handleSkillsCommand,
  "config": async () => (await import("./commands/config/handler.ts")).handleConfigCommand,
  "open": async () => (await import("./commands/open/handler.ts")).handleOpenCommand,
  "link": async () => (await import("./commands/link/handler.ts")).handleLinkCommand,
  "unlink": async () => (await import("./commands/unlink/handler.ts")).handleUnlinkCommand,
  "docs": async () => async (args) => {
    const { runDocsCommandAndExit } = await import("./commands/docs/command.ts");
    const { parsedDocsArguments } = await import("./commands/docs/arguments.ts");
    return runDocsCommandAndExit(parsedDocsArguments(args));
  },
  "completions": async () =>
    (await import("./commands/completions/handler.ts")).handleCompletionsCommand,
  "webhook": async () => (await import("./commands/webhook/handler.ts")).handleWebhookCommand,
  "webhooks": async () => (await import("./commands/webhooks/handler.ts")).handleWebhooksCommand,
};

/**
 * Show help for a specific command or main help
 */
function showHelp(command?: string, showAll = false): void {
  if (command) {
    showCommandHelp(command);
    return;
  }
  showMainHelp(showAll);
}

async function outputHelpJson(command: string | undefined, showAll: boolean): Promise<boolean> {
  if (command) {
    const help = getStructuredCommandHelp(command);
    if (!help) {
      await outputCliJsonError("help", {
        code: "USAGE_ERROR",
        slug: "invalid-arguments",
        registrySlug: "unknown-command",
        message: `Unknown command: ${command}`,
      });
      return false;
    }

    await outputJson(createSuccessEnvelope("help", { topic: command, help }));
    return true;
  }

  await outputJson(createSuccessEnvelope("help", getStructuredMainHelp(showAll)));
  return true;
}

function commandNameForJson(args: ParsedArgs): string {
  const command = args._[0];
  return typeof command === "string" && command.length > 0 ? command : "cli";
}

const PROTECTED_DELETE_CONTEXT_LIMIT = 1_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundedProtectedDeleteContext(context: unknown): Record<string, unknown> | undefined {
  if (!isRecord(context) || !Array.isArray(context.protectedDeleted)) return undefined;
  const protectedDeleted = context.protectedDeleted;
  const bounded: string[] = [];
  for (const path of protectedDeleted) {
    if (typeof path === "string") bounded.push(path);
    if (bounded.length === PROTECTED_DELETE_CONTEXT_LIMIT) break;
  }
  const redactedBounded = redactForSerialization(bounded);
  if (!Array.isArray(redactedBounded)) return undefined;
  return {
    protectedDeleted: redactedBounded,
    ...(protectedDeleted.length > bounded.length
      ? {
        protectedDeletedTruncated: true,
        protectedDeletedOmitted: protectedDeleted.length - bounded.length,
      }
      : {}),
  };
}

function redactedProtectedDeleteContext(context: unknown): Record<string, unknown> | undefined {
  const redacted = redactForSerialization(context);
  if (!isRecord(redacted)) return undefined;
  const protectedDeleted = redacted.protectedDeleted;
  return Array.isArray(protectedDeleted) &&
      protectedDeleted.every((path) => typeof path === "string")
    ? { protectedDeleted }
    : undefined;
}

export function safeJsonErrorContext(
  context: unknown,
  originalError?: unknown,
): Record<string, unknown> | undefined {
  const integration = readIntegrationThrowableContext(originalError);
  if (integration) return integration;
  if (context === undefined) return undefined;
  if (isIntegrationErrorContext(context)) return readIntegrationErrorContext(context);
  const protectedContext = boundedProtectedDeleteContext(context) ??
    redactedProtectedDeleteContext(context);
  const tokenSource = isRecord(context)
    ? Object.getOwnPropertyDescriptor(context, "tokenSource")?.value
    : undefined;
  if (["env", "env-file", "config-file", "token-store", "unknown"].includes(tokenSource)) {
    return { ...protectedContext, tokenSource };
  }
  return protectedContext;
}

async function outputCliJsonError(
  command: string,
  error: ErrorEnvelope["error"],
): Promise<void> {
  await outputJson(createErrorEnvelope(command, error));
}

/** Classify a CLI failure from its registered exit-code contract. */
export function classifyCliError(
  error: Pick<VeryfrontError, "exitCode">,
): {
  code: "USAGE_ERROR" | "RUNTIME_ERROR";
  slug: "invalid-arguments" | "command-failed";
  exitCode: number;
} {
  const usageError = error.exitCode === 2;
  return {
    code: usageError ? "USAGE_ERROR" : "RUNTIME_ERROR",
    slug: usageError ? "invalid-arguments" : "command-failed",
    exitCode: error.exitCode ?? 1,
  };
}

/**
 * Route and execute the appropriate CLI command
 *
 * @param args - Parsed CLI arguments
 */
export async function routeCommand(args: ParsedArgs): Promise<void> {
  // Handle global flags
  if (args["no-color"]) setColorOverride(false);
  else if (args.color) setColorOverride(true);

  if (args.verbose) setVerboseMode(true);
  else if (args.quiet || args.q) setQuietMode(true);

  if (args.json || args.j) setJsonMode(true);
  // Sandbox output belongs to the terminal and knowledge export owns its archive path.
  if (args._[0] === "sandbox" || (args._[0] === "knowledge" && args._[1] === "export")) {
    setOutputPath(null);
  } else if (typeof args.output === "string") setOutputPath(args.output);
  else if (typeof args.o === "string") setOutputPath(args.o as string);

  const autoConfirm = args.yes === true || args.y === true;
  setNonInteractive(args["no-input"] === true || autoConfirm || detectCI());
  setAutoConfirm(autoConfirm);

  if (args["no-animation"]) {
    const { setAnimationDisabled } = await import("./shared/animation.ts");
    setAnimationDisabled(true);
  }

  // Start update check early so the network request runs during command execution
  const updateCheck = import("./shared/update-check.ts")
    .then(({ checkForUpdates }) => checkForUpdates(VERSION))
    .catch(() => {});

  if (args.version || args.v) {
    if (isJsonMode()) {
      await outputJson(createSuccessEnvelope("version", {
        version: VERSION,
        deno: Deno.version.deno,
        v8: Deno.version.v8,
        typescript: Deno.version.typescript,
        os: Deno.build.os,
        arch: Deno.build.arch,
        standalone: Deno.build.standalone ?? false,
      }));
      return exitProcessAfterOutput(0);
    }
    cliLogger.info(`Veryfront CLI v${VERSION}`);
    if (args.verbose) {
      cliLogger.info(
        `Deno ${Deno.version.deno} (V8 ${Deno.version.v8}, TypeScript ${Deno.version.typescript})`,
      );
      cliLogger.info(`OS: ${Deno.build.os} ${Deno.build.arch}`);
    }
    await updateCheck;
    return exitProcessAfterOutput(0);
  }

  const command = args._[0] as string | undefined;
  const secondCommand = args._[1];
  const duplicatedBinaryTarget = command === "veryfront" &&
      typeof secondCommand === "string" &&
      (secondCommand === "help" || Object.hasOwn(commands, secondCommand))
    ? secondCommand
    : undefined;

  if ((args.help || args.h) && !duplicatedBinaryTarget) {
    let helpTopic = command;
    if (command === "help") {
      helpTopic = typeof args._[1] === "string" ? args._[1] : undefined;
    }
    if (isJsonMode()) {
      const ok = await outputHelpJson(helpTopic, args.all === true);
      await updateCheck;
      return exitProcessAfterOutput(ok ? 0 : 2);
    }
    showHelp(helpTopic, args.all === true);
    await updateCheck;
    return exitProcessAfterOutput(0);
  }

  if (command === "help") {
    const topic = args._[1];
    const helpTopic = typeof topic === "string" ? topic : undefined;
    if (isJsonMode()) {
      const ok = await outputHelpJson(helpTopic, args.all === true);
      await updateCheck;
      return exitProcessAfterOutput(ok ? 0 : 2);
    }
    showHelp(helpTopic, args.all === true);
    await updateCheck;
    return exitProcessAfterOutput(0);
  }

  const loader = command ? commands[command] : undefined;

  if (command && !loader) {
    const { suggestCommand } = await import("./shared/suggest.ts");
    const { COMMANDS } = await import("./help/command-definitions.ts");
    // Use canonical command names from help registry (excludes aliases like "g", "preview")
    const canonicalNames = Object.keys(COMMANDS);
    const suggestions = duplicatedBinaryTarget
      ? [duplicatedBinaryTarget]
      : suggestCommand(command, canonicalNames);
    if (isJsonMode()) {
      await outputCliJsonError(command, {
        code: "USAGE_ERROR",
        slug: "unknown-command",
        message: `Unknown command: ${command}`,
        context: suggestions.length > 0 ? { suggestions } : {},
      });
      return exitProcessAfterOutput(2);
    }
    cliLogger.error(`Unknown command: ${command}\n`);
    if (duplicatedBinaryTarget) {
      cliLogger.info(
        '  You already included "veryfront". Remove the extra "veryfront" argument and run the command again.',
      );
    } else if (suggestions.length > 0) {
      cliLogger.info(`  Did you mean?`);
      for (const s of suggestions) {
        const desc = COMMANDS[s]?.description ?? "";
        cliLogger.info(`    ${s}    ${desc}`);
      }
    } else {
      showHelp();
    }
    return exitProcessAfterOutput(2);
  }

  await cliErrorBoundary(async () => {
    const handlerLoader = loader ?? commands.start;
    if (!handlerLoader) throw new Error("Start command is not registered");

    await ensureCliSchemaValidator();

    const handler = await handlerLoader();
    await handler(args);
  }, {
    onError: async (error, vfError) => {
      if (!isJsonMode()) {
        console.error((await import("veryfront/internal/errors")).formatCLIError(vfError, {
          color: shouldUseColor(),
          verbose: isVerbose(),
        }));
        return;
      }

      const message = vfError.detail ?? vfError.message;
      const classification = classifyCliError(vfError);
      await outputCliJsonError(commandNameForJson(args), {
        code: classification.code,
        slug: classification.slug,
        registrySlug: vfError.slug,
        message: vfError.detail ?? message,
        context: safeJsonErrorContext(vfError.context, error),
      });
    },
    getExitCode: (_error, vfError) => classifyCliError(vfError).exitCode,
    // The error just printed may still be queued for a pipe.
    exit: exitProcessAfterOutput,
  });

  // Wait for update check to finish (with timeout to avoid hanging)
  await Promise.race([
    updateCheck,
    new Promise((r) => setTimeout(r, 5000)),
  ]);
}
