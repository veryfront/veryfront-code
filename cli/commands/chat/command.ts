/**
 * Chat command — ask one project agent a question and print its reply.
 *
 * Every agent-built flow ends with "ask the agent X and check the answer". The
 * only other headless paths are `veryfront eval`, which needs an eval file
 * written first, and `veryfront project runs`, which only reaches Cloud runs,
 * so verifying a local agent meant driving the browser chat. This runs the
 * agent in the CLI's own process against the local project, the same way
 * `veryfront eval` runs an agent target.
 */

import { INVALID_ARGUMENT } from "veryfront/errors";
import type { Agent, AgentResponse } from "veryfront/agent";
import { trustOperatorConfiguredVeryfrontApiOrigins } from "#cli/outbound-fetch";
import { withProjectSourceContext } from "#cli/shared/project-source-context";
import {
  createErrorEnvelope,
  createSuccessEnvelope,
  isJsonMode,
  outputJson,
} from "#cli/shared/json-output";
import { cliLogger, exitProcessAfterOutput } from "#cli/utils";
import { refreshEnvironmentConfig } from "#cli/environment-config";
import { loadAdditionalEnv, supportsEnvFiles } from "veryfront/utils/env-loader";
import {
  releaseProjectCliExtensions,
  setupDefaultProjectCliExtensions,
} from "../../shared/project-extensions.ts";
import {
  discoverProjectAgentRuntime,
  type ProjectAgentRuntimeDiscovery,
  runWithProjectAgentRuntime,
} from "../../../src/agent/project/agent-runtime.ts";
import { runWithLocalEvalIdentity } from "../../../src/runtime/local-eval-context.ts";
import { MAX_TIMER_DELAY_MS, normalizeTimerDurationMs } from "../../../src/utils/timer.ts";
import type { ChatArgs } from "./handler.ts";

/**
 * Default time one message may run. A provider stream has no idle deadline once
 * its response headers arrive, so without a limit a stalled stream holds the
 * command open for as long as the calling agent waits on it — the failure this
 * command exists to remove. Long enough for a multi-step agent, short enough
 * that a caller sees an answer or a reason.
 */
export const DEFAULT_CHAT_TIMEOUT_SECONDS = 300;

/** Raced against `generate()`, so a deadline holds even without cancellation. */
const CHAT_TIMED_OUT = Symbol("chat-timed-out");

/** A tool call reported with the reply, for a caller that checks what ran. */
export interface ChatToolCall {
  id: string;
  name: string;
  status: "ok" | "error";
  input: Record<string, unknown>;
  output?: unknown;
  error?: string;
}

export interface ChatOptions extends ChatArgs {
  projectDir?: string;
}

interface ChatCommandDependencies {
  discoverProjectAgentRuntime?: typeof discoverProjectAgentRuntime;
  loadProjectEnv?: (projectDir: string) => Promise<void>;
}

/**
 * Load the selected project's `.env` files before anything reads the
 * environment.
 *
 * CLI startup loads the working directory's env files before the project is
 * known, so `--project-dir <elsewhere>` would otherwise resolve config, auth and
 * the agent's model without the credentials that project defines — an agent
 * with its own `OPENAI_API_KEY` would fail for a missing key. Each directory is
 * read at most once and a value the shell or the cwd already set is never
 * replaced, exactly as `loadDevProjectEnv` does for `veryfront dev --project`.
 */
async function loadChatProjectEnv(projectDir: string): Promise<void> {
  if (!supportsEnvFiles()) return;
  await loadAdditionalEnv({ cwd: projectDir });
  refreshEnvironmentConfig();
}

/** Normalize the reply's tool calls into the shape `--json` publishes. */
export function formatChatToolCalls(response: AgentResponse): ChatToolCall[] {
  return response.toolCalls.map((toolCall) => ({
    id: toolCall.id,
    name: toolCall.name,
    status: toolCall.status === "error" ? "error" as const : "ok" as const,
    input: toolCall.args,
    ...(Object.hasOwn(toolCall, "result") ? { output: toolCall.result } : {}),
    ...(toolCall.error ? { error: toolCall.error } : {}),
  }));
}

/** Resolve the message deadline in milliseconds; 0 disables it. */
export function resolveChatTimeoutMs(options: Pick<ChatOptions, "timeout">): number {
  const seconds = options.timeout ?? DEFAULT_CHAT_TIMEOUT_SECONDS;
  if (seconds === 0) return 0;
  try {
    return normalizeTimerDurationMs(seconds * 1000, "--timeout");
  } catch {
    throw INVALID_ARGUMENT.create({
      detail: `Invalid --timeout: use 0 to disable the limit, or a number of seconds up to ${
        Math.floor(MAX_TIMER_DELAY_MS / 1000)
      }.`,
    });
  }
}

async function outputChatUsageError(message: string): Promise<2> {
  if (isJsonMode()) {
    await outputJson(createErrorEnvelope("chat", {
      code: "USAGE_ERROR",
      slug: "chat-usage-error",
      message,
    }));
  } else {
    cliLogger.error(message);
  }
  return 2;
}

async function outputAgentNotFound(agentId: string, available: string[]): Promise<1> {
  if (isJsonMode()) {
    await outputJson(createErrorEnvelope("chat", {
      code: "NOT_FOUND",
      slug: "chat-agent-not-found",
      message: `Agent "${agentId}" not found`,
      context: { available },
    }));
  } else {
    cliLogger.error(`Agent "${agentId}" not found.`);
    if (available.length > 0) {
      cliLogger.info("Available agents:");
      for (const id of available) cliLogger.info(`  - ${id}`);
    } else {
      cliLogger.info("No agents found. Create an agent file in agents/.");
    }
  }
  return 1;
}

/**
 * Report a reply the agent did not finish. The text it did produce stays in the
 * output: a caller that checks an answer needs to see what came back, and the
 * non-zero exit already says it is not an answer.
 */
async function outputIncompleteReply(
  agentId: string,
  runId: string,
  response: AgentResponse,
): Promise<1> {
  const message = response.status === "error"
    ? response.text || "The agent run failed."
    : `The agent run ended as "${response.status}" without completing.`;

  if (isJsonMode()) {
    await outputJson(createErrorEnvelope("chat", {
      code: "AGENT_RUN_FAILED",
      slug: "chat-agent-run-failed",
      message,
      context: {
        agentId,
        runId,
        status: response.status,
        text: response.text,
        toolCalls: formatChatToolCalls(response),
      },
    }));
  } else {
    cliLogger.error(message);
  }
  return 1;
}

async function outputTimedOut(agentId: string, runId: string, timeoutMs: number): Promise<1> {
  const message = `The agent did not answer within ${
    timeoutMs / 1000
  }s. Raise --timeout, or pass 0 to wait.`;

  if (isJsonMode()) {
    await outputJson(createErrorEnvelope("chat", {
      code: "DEADLINE_EXCEEDED",
      slug: "chat-timeout",
      message,
      context: { agentId, runId, timeoutMs },
    }));
  } else {
    cliLogger.error(message);
  }
  return 1;
}

async function outputReply(
  agentId: string,
  runId: string,
  response: AgentResponse,
  options: ChatOptions,
): Promise<0> {
  const toolCalls = formatChatToolCalls(response);

  if (isJsonMode()) {
    await outputJson(createSuccessEnvelope("chat", {
      agentId,
      runId,
      status: response.status,
      text: response.text,
      toolCalls,
      ...(response.usage ? { usage: response.usage } : {}),
      ...(response.data !== undefined ? { data: response.data } : {}),
    }));
  } else {
    // The reply goes straight to stdout, never through the diagnostic logger:
    // `--quiet` and `LOG_LEVEL=WARN` filter `info`, which would exit 0 with no
    // answer at all, and the logger decorates every line it writes. A caller
    // reading an answer out of stdout gets the reply alone.
    console.log(response.text);
    if (options.debug && toolCalls.length > 0) {
      cliLogger.info("");
      cliLogger.info("Tool calls:");
      for (const toolCall of toolCalls) {
        cliLogger.info(`  - ${toolCall.name} (${toolCall.status})`);
      }
    }
  }
  return 0;
}

/** Send one message to a project agent. Returns the command's exit code. */
export async function runChatCommand(
  options: ChatOptions,
  dependencies: ChatCommandDependencies = {},
): Promise<number> {
  const agentId = options.agent?.trim();
  if (!agentId) {
    return await outputChatUsageError(
      'An agent id is required. Usage: veryfront chat <agent-id> "<message>"',
    );
  }

  const message = options.message;
  if (message === undefined || message.trim().length === 0) {
    return await outputChatUsageError(
      `A message is required. Usage: veryfront chat ${agentId} "<message>"`,
    );
  }

  let timeoutMs: number;
  try {
    timeoutMs = resolveChatTimeoutMs(options);
  } catch (error) {
    return await outputChatUsageError(error instanceof Error ? error.message : String(error));
  }

  const projectDir = options.projectDir ?? Deno.cwd();
  await (dependencies.loadProjectEnv ?? loadChatProjectEnv)(projectDir);

  const discoverRuntime: (
    input: Parameters<typeof discoverProjectAgentRuntime>[0],
  ) => Promise<ProjectAgentRuntimeDiscovery> = dependencies.discoverProjectAgentRuntime ??
    discoverProjectAgentRuntime;

  return await withProjectSourceContext(projectDir, async (context) => {
    const { adapter, config, configCacheKey } = context;

    const discovery = await discoverRuntime({
      projectDir,
      adapter,
      config,
      fsAdapter: adapter.fs,
      cacheKey: configCacheKey,
      verbose: options.debug,
      // The CLI executes source from the operator-selected local project.
      allowHostProjectCodeExecution: true,
    });

    if (options.debug) {
      for (const error of discovery.errors) {
        cliLogger.warn(`Agent discovery warning: ${error.file}: ${error.error.message}`);
      }
    }

    const agent = discovery.agents.get(agentId);
    if (!agent) {
      return await outputAgentNotFound(agentId, [...discovery.agents.keys()]);
    }

    const extensions = await setupDefaultProjectCliExtensions({
      projectDir,
      config,
      logger: cliLogger.component("chat-extensions"),
    });
    try {
      return await runWithProjectAgentRuntime(
        discovery,
        () => sendChatMessage(agent, message, { agentId, options, timeoutMs }),
      );
    } finally {
      await releaseProjectCliExtensions(extensions);
    }
  });
}

async function sendChatMessage(
  agent: Agent,
  message: string,
  input: { agentId: string; options: ChatOptions; timeoutMs: number },
): Promise<number> {
  const { agentId, options, timeoutMs } = input;
  // The CLI runs the agent loop itself, so no broker issued a canonical run id.
  // This is the same host-created local identity `veryfront eval` scopes, and
  // it carries no durable writer authority.
  return await runWithLocalEvalIdentity(async (runId) => {
    const request = {
      input: message,
      context: {
        runId,
        // A host-created local run authorizes no tool the project did not
        // already grant this agent.
        runIdBindsToolAuthorization: false,
      },
      ...(options.model ? { model: options.model } : {}),
      ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
    };

    if (timeoutMs === 0) {
      return await reportReply(agentId, runId, await agent.generate(request), options);
    }

    // Identity, not the message, decides what this command timed out: an agent
    // that rejects with its signal's reason hands this exact value back.
    const timeoutReason = new Error(
      `The agent did not answer within ${timeoutMs / 1000}s (--timeout).`,
    );
    const controller = new AbortController();
    let deadlineFired = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    // The deadline returns control on its own instead of only aborting the
    // signal. An agent awaiting a tool that ignores cancellation never settles
    // `generate()` — local tool execution awaits the project's callback
    // directly — so aborting alone would leave the caller waiting past its
    // deadline, which is the stall this command exists to end.
    const timedOut = new Promise<typeof CHAT_TIMED_OUT>((resolve) => {
      deadline = setTimeout(() => {
        deadlineFired = true;
        controller.abort(timeoutReason);
        resolve(CHAT_TIMED_OUT);
      }, timeoutMs);
    });

    // A project's own agent can still read `abortSignal`, the name used before 0.1.1296.
    const cancellation = { signal: controller.signal, abortSignal: controller.signal };
    const generated = agent.generate({ ...request, ...cancellation });
    // A rejection that arrives after the deadline already won the race is
    // nobody's to report, and an unobserved one would take the process down.
    generated.catch(() => {});

    try {
      const outcome = await Promise.race([generated, timedOut]);
      if (outcome === CHAT_TIMED_OUT) return await outputTimedOut(agentId, runId, timeoutMs);
      return await reportReply(agentId, runId, outcome, options);
    } catch (error) {
      // Once the deadline fired, this command's own abort is why the run ended,
      // whatever shape the agent rejected with. Any other failure — no model, a
      // missing connection — keeps its own reason for the CLI error boundary.
      if (!deadlineFired) throw error;
      return await outputTimedOut(agentId, runId, timeoutMs);
    } finally {
      if (deadline !== undefined) clearTimeout(deadline);
    }
  });
}

async function reportReply(
  agentId: string,
  runId: string,
  response: AgentResponse,
  options: ChatOptions,
): Promise<number> {
  return response.status === "completed"
    ? await outputReply(agentId, runId, response, options)
    : await outputIncompleteReply(agentId, runId, response);
}

export async function chatCommand(options: ChatOptions): Promise<void> {
  // Seal the operator's exported Veryfront API origin before project config or
  // agent modules load, so a staging, VPN, or self-hosted API that resolves to
  // a private address stays reachable while project code cannot widen the set.
  trustOperatorConfiguredVeryfrontApiOrigins();
  return exitProcessAfterOutput(await runChatCommand(options));
}
