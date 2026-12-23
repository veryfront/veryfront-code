import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { ensureBuiltinSchemaValidator } from "#veryfront/extensions/builtin-schema-validator.ts";
import type { Agent, AgentResponse } from "veryfront/agent";
import {
  clearProjectAgentRuntimeRegistries,
  type ProjectAgentRuntimeDiscovery,
} from "../../../src/agent/project/agent-runtime.ts";
import { normalizeSourceIntegrationPolicy } from "../../../src/integrations/source-policy.ts";
import { setJsonMode } from "../../shared/json-output.ts";
import { setQuietMode } from "../../utils/index.ts";
import { DEFAULT_CHAT_TIMEOUT_SECONDS, resolveChatTimeoutMs, runChatCommand } from "./command.ts";
import { type ChatArgs, parseChatArgs } from "./handler.ts";

/**
 * A project directory that is never created. Agent discovery is injected, so
 * the command only resolves project config from this path, and an absent config
 * file loads the framework defaults. Creating a real directory would give this
 * unit a filesystem effect the semantic unit-boundary audit rejects.
 */
const PROJECT_DIR = "/veryfront-chat-command-test-project";

function createEmptyDiscovery(): ProjectAgentRuntimeDiscovery {
  return {
    tools: new Map(),
    agents: new Map(),
    skills: new Map(),
    resources: new Map(),
    prompts: new Map(),
    workflows: new Map(),
    tasks: new Map(),
    schedules: new Map(),
    webhooks: new Map(),
    evals: new Map(),
    errors: [],
    sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
  };
}

function createChatOptions(overrides: Partial<ChatArgs> = {}): ChatArgs & { projectDir: string } {
  const parsed = parseChatArgs({ _: ["chat"] });
  if (!parsed.success) throw new Error("Failed to create chat options fixture");
  return { ...parsed.data, projectDir: PROJECT_DIR, ...overrides };
}

/** An agent that answers with fixed text, recording what the command sent it. */
function createFixtureAgent(
  response: Partial<AgentResponse> & { text: string },
  record?: { inputs: unknown[] },
): Agent {
  return {
    id: "assistant",
    config: {},
    generate: (input: unknown) => {
      record?.inputs.push(input);
      return Promise.resolve(
        {
          messages: [],
          status: "completed",
          toolCalls: [],
          ...response,
        } satisfies AgentResponse,
      );
    },
  } as unknown as Agent;
}

function withFixtureAgent(
  response: Partial<AgentResponse> & { text: string },
  record?: { inputs: unknown[] },
): ProjectAgentRuntimeDiscovery {
  const discovery = createEmptyDiscovery();
  discovery.agents.set("assistant", createFixtureAgent(response, record));
  return discovery;
}

/**
 * Inject discovery and env loading. Loading the project's env files is a
 * filesystem effect the semantic unit-boundary audit rejects in a unit test, so
 * every case here replaces it; the cases that assert the load itself record it.
 */
function injecting(discovery: ProjectAgentRuntimeDiscovery, steps?: string[]) {
  return {
    discoverProjectAgentRuntime: () => {
      steps?.push("discover");
      return Promise.resolve(discovery);
    },
    loadProjectEnv: (projectDir: string) => {
      steps?.push(`load-env:${projectDir}`);
      return Promise.resolve();
    },
  };
}

async function captureConsoleOutput(fn: () => Promise<unknown>): Promise<{
  stdout: string[];
  stderr: string[];
}> {
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  const stdout: string[] = [];
  const stderr: string[] = [];
  console.log = (...args: unknown[]) => {
    stdout.push(args.map(String).join(" "));
  };
  console.warn = (...args: unknown[]) => {
    stderr.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
    stderr.push(args.map(String).join(" "));
  };
  try {
    await fn();
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  }
  return { stdout, stderr };
}

describe("chat command", () => {
  beforeEach(() => ensureBuiltinSchemaValidator());

  afterEach(() => {
    setJsonMode(false);
    clearProjectAgentRuntimeRegistries();
  });

  it("parses the agent id and message as positional arguments", () => {
    const parsed = parseChatArgs({
      _: ["chat", "assistant", "What is 128 divided by 8?"],
      json: true,
    });

    assertEquals(parsed.success, true);
    if (!parsed.success) return;
    assertEquals(parsed.data.agent, "assistant");
    assertEquals(parsed.data.message, "What is 128 divided by 8?");
  });

  it("prints the agent's reply without a browser", async () => {
    const record = { inputs: [] as unknown[] };
    const discovery = withFixtureAgent({ text: "16" }, record);

    const { stdout } = await captureConsoleOutput(async () => {
      const exitCode = await runChatCommand(
        createChatOptions({ agent: "assistant", message: "What is 128 divided by 8?" }),
        injecting(discovery),
      );
      assertEquals(exitCode, 0);
    });

    assertStringIncludes(stdout.join("\n"), "16");
    assertEquals((record.inputs[0] as { input: string }).input, "What is 128 divided by 8?");
  });

  it("scopes a host-created local run id that claims no tool authorization", async () => {
    const record = { inputs: [] as unknown[] };
    const discovery = withFixtureAgent({ text: "16" }, record);

    await captureConsoleOutput(() =>
      runChatCommand(
        createChatOptions({ agent: "assistant", message: "hi" }),
        injecting(discovery),
      )
    );

    const context = (record.inputs[0] as { context: Record<string, unknown> }).context;
    assertEquals(typeof context.runId, "string");
    assertEquals(context.runIdBindsToolAuthorization, false);
  });

  it("reports the reply, its tool calls and the run id as JSON", async () => {
    const discovery = withFixtureAgent({
      text: "16",
      toolCalls: [{
        id: "call-1",
        name: "calculator",
        args: { expression: "128/8" },
        status: "completed",
        result: 16,
      }],
    });

    setJsonMode(true);
    const { stdout } = await captureConsoleOutput(async () => {
      const exitCode = await runChatCommand(
        createChatOptions({ agent: "assistant", message: "What is 128 divided by 8?" }),
        injecting(discovery),
      );
      assertEquals(exitCode, 0);
    });

    const envelope = JSON.parse(stdout.join("\n"));
    assertEquals(envelope.success, true);
    assertEquals(envelope.command, "chat");
    assertEquals(envelope.data.text, "16");
    assertEquals(envelope.data.agentId, "assistant");
    assertEquals(typeof envelope.data.runId, "string");
    assertEquals(envelope.data.toolCalls, [{
      id: "call-1",
      name: "calculator",
      status: "ok",
      input: { expression: "128/8" },
      output: 16,
    }]);
  });

  it("fails with the reason when the agent run errors", async () => {
    const discovery = withFixtureAgent({ text: "No model is configured.", status: "error" });

    const { stderr } = await captureConsoleOutput(async () => {
      const exitCode = await runChatCommand(
        createChatOptions({ agent: "assistant", message: "hi" }),
        injecting(discovery),
      );
      assertEquals(exitCode, 1);
    });

    assertStringIncludes(stderr.join("\n"), "No model is configured.");
  });

  it("lists the project's agents when the requested one is missing", async () => {
    const discovery = withFixtureAgent({ text: "16" });

    const { stdout, stderr } = await captureConsoleOutput(async () => {
      const exitCode = await runChatCommand(
        createChatOptions({ agent: "typo", message: "hi" }),
        injecting(discovery),
      );
      assertEquals(exitCode, 1);
    });

    assertStringIncludes(stderr.join("\n"), 'Agent "typo" not found');
    assertStringIncludes(stdout.join("\n"), "assistant");
  });

  it("reports a usage error when the message is missing", async () => {
    const { stderr } = await captureConsoleOutput(async () => {
      const exitCode = await runChatCommand(createChatOptions({ agent: "assistant" }));
      assertEquals(exitCode, 2);
    });

    assertStringIncludes(stderr.join("\n"), "A message is required");
  });

  it("reports a usage error when the agent id is missing", async () => {
    const { stderr } = await captureConsoleOutput(async () => {
      const exitCode = await runChatCommand(createChatOptions({ message: "hi" }));
      assertEquals(exitCode, 2);
    });

    assertStringIncludes(stderr.join("\n"), "An agent id is required");
  });

  it("resolves the message deadline, and lets 0 disable it", () => {
    assertEquals(resolveChatTimeoutMs({ timeout: undefined }), DEFAULT_CHAT_TIMEOUT_SECONDS * 1000);
    assertEquals(resolveChatTimeoutMs({ timeout: 30 }), 30_000);
    assertEquals(resolveChatTimeoutMs({ timeout: 0 }), 0);
  });

  it("aborts a message that outruns its deadline", async () => {
    const discovery = createEmptyDiscovery();
    discovery.agents.set("assistant", {
      id: "assistant",
      config: {},
      generate: (input: { abortSignal?: AbortSignal }) =>
        new Promise<AgentResponse>((_resolve, reject) => {
          // An agent that honours the signal rejects with its exact reason, so
          // the command can tell its own deadline from a provider failure.
          input.abortSignal?.addEventListener("abort", () => {
            const reason: unknown = input.abortSignal?.reason;
            reject(reason instanceof Error ? reason : new Error(String(reason)));
          });
        }),
    } as unknown as Agent);

    const { stderr } = await captureConsoleOutput(async () => {
      const exitCode = await runChatCommand(
        createChatOptions({
          agent: "assistant",
          message: "hi",
          // One millisecond: the smallest deadline a portable timer takes.
          timeout: 0.001,
        }),
        injecting(discovery),
      );
      assertEquals(exitCode, 1);
    });

    assertStringIncludes(stderr.join("\n"), "did not answer within");
  });

  it("ends a message whose agent never reacts to the abort", async () => {
    const discovery = createEmptyDiscovery();
    let settle: (() => void) | undefined;
    discovery.agents.set("assistant", {
      id: "assistant",
      config: {},
      // An agent awaiting a tool that ignores cancellation: aborting the signal
      // settles nothing, so only racing the deadline returns control.
      generate: () =>
        new Promise<AgentResponse>((resolve) => {
          settle = () =>
            resolve({ messages: [], status: "completed", toolCalls: [], text: "late" });
        }),
    } as unknown as Agent);

    const { stderr } = await captureConsoleOutput(async () => {
      const exitCode = await runChatCommand(
        createChatOptions({ agent: "assistant", message: "hi", timeout: 0.001 }),
        injecting(discovery),
      );
      assertEquals(exitCode, 1);
    });

    assertStringIncludes(stderr.join("\n"), "did not answer within");
    // Let the abandoned run settle, so the reply nobody reported is observed.
    settle?.();
  });

  it("prints the reply even when diagnostic logging is quiet", async () => {
    const discovery = withFixtureAgent({ text: "16" });

    setQuietMode(true);
    try {
      const { stdout } = await captureConsoleOutput(async () => {
        const exitCode = await runChatCommand(
          createChatOptions({ agent: "assistant", message: "What is 128 divided by 8?" }),
          injecting(discovery),
        );
        assertEquals(exitCode, 0);
      });

      assertEquals(stdout.join("\n").trim(), "16");
    } finally {
      setQuietMode(false);
    }
  });

  it("loads the selected project's environment before agent discovery", async () => {
    const discovery = withFixtureAgent({ text: "16" });
    const steps: string[] = [];

    await captureConsoleOutput(() =>
      runChatCommand(
        createChatOptions({ agent: "assistant", message: "hi" }),
        injecting(discovery, steps),
      )
    );

    assertEquals(steps, [`load-env:${PROJECT_DIR}`, "discover"]);
  });
});
