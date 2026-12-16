import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas";
import { type Tool, tool } from "#veryfront/tool";
import { PermanentToolError } from "#veryfront/tool/permanent-tool-error.ts";
import { AgentRuntime, type AgentRuntimeInternalOptions } from "./index.ts";
import { scriptedModel, type ScriptedTurnScript } from "./model-runtime.test-helpers.ts";
import { startAgentRuntimeFork } from "../streaming/fork-runtime-stream.ts";
import { agent } from "#veryfront/agent/factory.ts";
import { agentAsTool } from "#veryfront/agent/composition/composition.ts";

/**
 * A tool failure that a retry cannot fix must not be retried, by the agent or
 * through a child agent, and the model must be told to report the failure
 * rather than answer as if the tool found nothing.
 */
describe("permanent tool failures", () => {
  const SCHEMA_FAILURE = "Bounded hosted knowledge request failed (schema)";
  const QUESTION = "How does Father Mapple get into his pulpit?";

  type Mode = "stream" | "generate";

  function createRuntime(input: {
    model: ReturnType<typeof scriptedModel>;
    failure: () => Error;
    onSearch: () => void;
    onInvoke?: (args: { prompt: string; tools?: string[] }) => unknown;
    internalOptions?: AgentRuntimeInternalOptions;
  }) {
    return new AgentRuntime("permanent-tool-failure", {
      model: input.model.modelId,
      system: "Answer from the book.",
      maxSteps: 4,
      skills: false,
      memory: { type: "buffer", maxMessages: 40 },
      tools: {
        search_knowledge: tool({
          id: "search_knowledge",
          description: "Search the book",
          inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
          execute: () => {
            input.onSearch();
            throw input.failure();
          },
        }),
        invoke_agent: tool({
          id: "invoke_agent",
          description: "Delegate to an agent",
          inputSchema: defineSchema((v) =>
            v.object({ prompt: v.string(), tools: v.array(v.string()).optional() })
          )(),
          execute: async (args: { prompt: string; tools?: string[] }) =>
            await input.onInvoke?.(args) ?? { text: "I could not find it in the book." },
        }),
      },
      resolveModelTransport: () => ({ model: input.model }),
    }, input.internalOptions);
  }

  function search(id: string): ScriptedTurnScript {
    return {
      toolCalls: [{ id, name: "search_knowledge", input: { query: "Father Mapple pulpit" } }],
    };
  }

  function delegate(id: string, tools: string[] | undefined): ScriptedTurnScript {
    return {
      toolCalls: [{
        id,
        name: "invoke_agent",
        input: tools === undefined
          ? { prompt: "Search the book" }
          : { prompt: "Search the book", tools },
      }],
    };
  }

  function alwaysSearches(only: Mode) {
    let call = 0;
    return scriptedModel([() => search(`search-${++call}`) as never], {
      only,
      repeatLastTurn: true,
    });
  }

  async function run(runtime: AgentRuntime, mode: Mode): Promise<void> {
    if (mode === "generate") {
      await runtime.generate(QUESTION);
      return;
    }
    await new Response(
      await runtime.stream([{
        id: "user-input",
        role: "user",
        parts: [{ type: "text", text: QUESTION }],
      }]),
    ).text();
  }

  function prompts(model: ReturnType<typeof scriptedModel>): string {
    return JSON.stringify(model.calls.at(-1)?.prompt);
  }

  for (const mode of ["stream", "generate"] as const) {
    it(`${mode}: calls a permanently failing tool once and tells the model to report it`, async () => {
      let searches = 0;
      const model = alwaysSearches(mode);
      const runtime = createRuntime({
        model,
        failure: () => new PermanentToolError(SCHEMA_FAILURE),
        onSearch: () => searches++,
      });

      await run(runtime, mode);

      assertEquals(searches, 1);
      assert(model.callCount > 1, "the model keeps asking for the tool");
      const prompt = prompts(model);
      assert(prompt.includes(SCHEMA_FAILURE), prompt);
      assert(prompt.includes("a retry cannot fix it"), prompt);
      assert(prompt.includes("Tell the user that search_knowledge failed"), prompt);
    });

    it(`${mode}: still retries a tool whose failure may be transient`, async () => {
      let searches = 0;
      const model = alwaysSearches(mode);
      const runtime = createRuntime({
        model,
        failure: () => new Error(SCHEMA_FAILURE),
        onSearch: () => searches++,
      });

      await run(runtime, mode);

      assertEquals(searches, model.callCount);
      assert(searches > 1);
    });

    it(`${mode}: does not delegate a permanently failing tool to a child agent`, async () => {
      let searches = 0;
      let invocations = 0;
      const model = scriptedModel([
        search("search-1"),
        delegate("delegate-1", ["search_knowledge"]),
        { text: "I can't search the book right now." },
      ] as never, { only: mode });
      const runtime = createRuntime({
        model,
        failure: () => new PermanentToolError(SCHEMA_FAILURE),
        onSearch: () => searches++,
        onInvoke: () => void invocations++,
      });

      await run(runtime, mode);

      assertEquals(searches, 1);
      assertEquals(invocations, 0);
      assert(prompts(model).includes("The agent was not invoked"), prompts(model));
    });

    it(`${mode}: does not delegate without a tools list once a tool failed for good`, async () => {
      // With no `tools`, the child inherits the parent's catalog, failed tool included.
      let invocations = 0;
      const model = scriptedModel([
        search("search-1"),
        delegate("delegate-1", undefined),
        { text: "I can't search the book right now." },
      ] as never, { only: mode });
      const runtime = createRuntime({
        model,
        failure: () => new PermanentToolError(SCHEMA_FAILURE),
        onSearch: () => {},
        onInvoke: () => void invocations++,
      });

      await run(runtime, mode);

      assertEquals(invocations, 0);
      const prompt = prompts(model);
      assert(prompt.includes("The agent was not invoked"), prompt);
      assert(prompt.includes("search_knowledge"), prompt);
    });

    it(`${mode}: still delegates with a tools list that leaves the failed tool out`, async () => {
      let invocations = 0;
      const model = scriptedModel([
        search("search-1"),
        delegate("delegate-1", ["web_search"]),
        { text: "Done." },
      ] as never, { only: mode });
      const runtime = createRuntime({
        model,
        failure: () => new PermanentToolError(SCHEMA_FAILURE),
        onSearch: () => {},
        onInvoke: () => void invocations++,
      });

      await run(runtime, mode);

      assertEquals(invocations, 1);
    });

    it(`${mode}: a child agent's permanent failure stops the parent too`, async () => {
      let searches = 0;
      let invocations = 0;
      const childModel = alwaysSearches("generate");
      const model = scriptedModel([
        delegate("delegate-1", ["search_knowledge"]),
        search("search-1"),
        delegate("delegate-2", undefined),
        { text: "I can't search the book right now." },
      ] as never, { only: mode });
      const runtime = createRuntime({
        model,
        failure: () => new PermanentToolError(SCHEMA_FAILURE),
        onSearch: () => searches++,
        onInvoke: async (args) => {
          invocations++;
          // An in-process child run, as a fork of the parent agent.
          const child = createRuntime({
            model: childModel,
            failure: () => new PermanentToolError(SCHEMA_FAILURE),
            onSearch: () => searches++,
          });
          const response = await child.generate(args.prompt);
          return { text: response.text };
        },
      });

      await run(runtime, mode);

      assertEquals(invocations, 1, "the parent does not delegate again");
      assertEquals(searches, 1, "neither the child nor the parent searches again");
    });
  }

  it("stream: a resumed tool call records its permanent failure for the run", async () => {
    let searches = 0;
    const model = alwaysSearches("stream");
    const runtime = createRuntime({
      model,
      failure: () => new PermanentToolError(SCHEMA_FAILURE),
      onSearch: () => searches++,
      internalOptions: {
        resumeToolCall: {
          id: "resumed-search",
          name: "search_knowledge",
          input: { query: "Father Mapple pulpit" },
        },
      },
    });

    await run(runtime, "stream");

    assertEquals(searches, 1);
    assert(model.callCount >= 1, "the model asks for the tool after the resumed call");
    assert(prompts(model).includes("Tell the user that search_knowledge failed"), prompts(model));
  });

  it("stream: a run resumed from its checkpoint does not call the failed tool again", async () => {
    let searches = 0;
    let continuation: unknown;
    const first = createRuntime({
      model: alwaysSearches("stream"),
      failure: () => new PermanentToolError(SCHEMA_FAILURE),
      onSearch: () => searches++,
      internalOptions: {
        persistRecoveryBoundary: (boundary) => {
          // The first boundary after the failure, as a host would persist it.
          if (
            continuation === undefined &&
            JSON.stringify(boundary.messages).includes(SCHEMA_FAILURE)
          ) continuation = JSON.parse(JSON.stringify(boundary.runtimeContinuation));
          return Promise.resolve();
        },
      },
    });
    await run(first, "stream");
    assertEquals(searches, 1);
    assert(continuation !== undefined, "the run saved a continuation after the failure");

    const model = alwaysSearches("stream");
    const resumed = createRuntime({
      model,
      failure: () => new PermanentToolError(SCHEMA_FAILURE),
      onSearch: () => searches++,
      internalOptions: { recoveryContinuation: continuation },
    });
    await run(resumed, "stream");

    assert(model.callCount >= 1, "the resumed model asks for the tool again");
    assertEquals(searches, 1, "the resumed run refuses the failed tool");
    assert(prompts(model).includes("Tell the user that search_knowledge failed"), prompts(model));
  });
});

/**
 * Every path a run takes to a tool shares one failure record for the run, and
 * the record keeps a failure with the binding that failed, not its name.
 */
describe("permanent tool failure record across run paths", () => {
  const FAILURE = "Bounded hosted knowledge request failed (schema)";
  const searchInput = { query: "Father Mapple pulpit" };
  const inputSchema = defineSchema((v) => v.object({ query: v.string() }))();
  const delegateSchema = defineSchema((v) => v.object({ prompt: v.string() }))();

  /** A search_knowledge binding that counts its executions. */
  function searchBinding(fails: boolean) {
    const counter = { calls: 0 };
    const binding: Tool = tool({
      id: "search_knowledge",
      description: "Search the book",
      inputSchema,
      execute: () => {
        counter.calls++;
        if (fails) throw new PermanentToolError(FAILURE);
        return { results: ["He climbs a rope ladder."] };
      },
    });
    return { binding, counter };
  }

  const searchCall = (id: string) => ({ id, name: "search_knowledge", input: searchInput });
  const delegateCall = (id: string) => ({
    id,
    name: "invoke_agent",
    input: { prompt: "Search the book" },
  });

  function runtime(
    id: string,
    tools: Record<string, Tool>,
    model: ReturnType<typeof scriptedModel>,
    internalOptions?: AgentRuntimeInternalOptions,
  ): AgentRuntime {
    return new AgentRuntime(id, {
      model: model.modelId,
      system: "Answer from the book.",
      maxSteps: 4,
      skills: false,
      tools,
      resolveModelTransport: () => ({ model }),
    }, internalOptions);
  }

  /** An invoke_agent tool that runs `child` in-process. */
  const invokeChild = (child: () => AgentRuntime): Tool =>
    tool({
      id: "invoke_agent",
      description: "Delegate to an agent",
      inputSchema: delegateSchema,
      execute: async ({ prompt }: { prompt: string }) => ({
        text: (await child().generate(prompt)).text,
      }),
    }) as Tool;

  /** A parent that delegates once, then searches with its own binding. */
  async function parentAfterChild(
    parentSearch: ReturnType<typeof searchBinding>,
    child: () => AgentRuntime,
  ): Promise<void> {
    const model = scriptedModel([
      { toolCalls: [delegateCall("delegate-1")] },
      { toolCalls: [searchCall("search-1")] },
      { text: "Done." },
    ] as never, { only: "generate" });
    await runtime("parent-agent", {
      search_knowledge: parentSearch.binding,
      invoke_agent: invokeChild(child),
    }, model).generate("How does Father Mapple get into his pulpit?");
  }

  const searchesForever = () =>
    scriptedModel([{ toolCalls: [searchCall("search")] }] as never, {
      only: "stream",
      repeatLastTurn: true,
    });

  const drain = async (agent: AgentRuntime) =>
    await new Response(
      await agent.stream([{ id: "u", role: "user", parts: [{ type: "text", text: "Find" }] }]),
    ).text();

  const childSearches = () =>
    scriptedModel([{ toolCalls: [searchCall("child-search")] }, { text: "Failed." }] as never, {
      only: "generate",
    });

  const cases: {
    path: string;
    /** Executions of each binding, by name. */
    expected: Record<string, number>;
    run: () => Promise<Record<string, number>>;
  }[] = [
    {
      path: "direct call: the run does not call the failed binding again",
      expected: { failing: 1 },
      run: async () => {
        const failing = searchBinding(true);
        const model = scriptedModel([{ toolCalls: [searchCall("search")] }] as never, {
          only: "generate",
          repeatLastTurn: true,
        });
        await runtime("agent", { search_knowledge: failing.binding }, model).generate("Find it");
        return { failing: failing.counter.calls };
      },
    },
    {
      path: "delegated child inheriting the binding: its failure stops the parent",
      expected: { failing: 1 },
      run: async () => {
        const failing = searchBinding(true);
        await parentAfterChild(
          failing,
          () => runtime("child-agent", { search_knowledge: failing.binding }, childSearches()),
        );
        return { failing: failing.counter.calls };
      },
    },
    {
      path: "child with its own same-named tool: its failure leaves the parent's binding alone",
      expected: { child: 1, parent: 1 },
      run: async () => {
        const childOwn = searchBinding(true);
        const parentOwn = searchBinding(false);
        await parentAfterChild(
          parentOwn,
          () => runtime("child-agent", { search_knowledge: childOwn.binding }, childSearches()),
        );
        return { child: childOwn.counter.calls, parent: parentOwn.counter.calls };
      },
    },
    {
      path: "checkpoint resume: the resumed run refuses the failed binding",
      expected: { failing: 1 },
      run: async () => {
        const failing = searchBinding(true);
        let continuation: unknown;
        await drain(runtime("agent", { search_knowledge: failing.binding }, searchesForever(), {
          persistRecoveryBoundary: (boundary) => {
            if (
              continuation === undefined && JSON.stringify(boundary.messages).includes(FAILURE)
            ) continuation = JSON.parse(JSON.stringify(boundary.runtimeContinuation));
            return Promise.resolve();
          },
        }));
        assert(continuation !== undefined, "the run saved a continuation after the failure");
        // A resumed process builds its tools again: a new implementation object.
        const rebuilt: Tool = { ...failing.binding };
        await drain(runtime("agent", { search_knowledge: rebuilt }, searchesForever(), {
          recoveryContinuation: continuation,
        }));
        return { failing: failing.counter.calls };
      },
    },
    {
      path: "checkpoint resume after a child failed the inherited binding: the parent refuses it",
      expected: { failing: 1 },
      run: async () => {
        const failing = searchBinding(true);
        const child = () =>
          runtime("child-agent", { search_knowledge: failing.binding }, childSearches());
        let continuation: unknown;
        await drain(runtime(
          "parent-agent",
          {
            search_knowledge: failing.binding,
            invoke_agent: invokeChild(child),
          },
          scriptedModel([
            { toolCalls: [delegateCall("delegate-1")] },
            { text: "The child could not search." },
          ] as never, { only: "stream" }),
          {
            persistRecoveryBoundary: (boundary) => {
              // The first boundary after the child failed the parent's tool.
              if (
                continuation === undefined && JSON.stringify(boundary.messages).includes("Failed.")
              ) continuation = JSON.parse(JSON.stringify(boundary.runtimeContinuation));
              return Promise.resolve();
            },
          },
        ));
        assertEquals(failing.counter.calls, 1, "the child called the tool");
        assert(continuation !== undefined, "the parent saved a continuation");
        const rebuilt: Tool = { ...failing.binding };
        await drain(runtime(
          "parent-agent",
          {
            search_knowledge: rebuilt,
            invoke_agent: invokeChild(child),
          },
          searchesForever(),
          { recoveryContinuation: continuation },
        ));
        return { failing: failing.counter.calls };
      },
    },
    {
      path: "resume, then a first-time child via agentAsTool: the child refuses the shared binding",
      expected: { failing: 1, rebuilt: 0 },
      run: async () => {
        const failing = searchBinding(true);
        const child = () =>
          runtime("child-agent", { search_knowledge: failing.binding }, childSearches());
        let continuation: unknown;
        await drain(runtime(
          "resumed-parent",
          { search_knowledge: failing.binding, invoke_agent: invokeChild(child) },
          scriptedModel([
            { toolCalls: [delegateCall("delegate-1")] },
            { text: "The child could not search." },
          ] as never, { only: "stream" }),
          {
            persistRecoveryBoundary: (boundary) => {
              if (
                continuation === undefined && JSON.stringify(boundary.messages).includes("Failed.")
              ) continuation = JSON.parse(JSON.stringify(boundary.runtimeContinuation));
              return Promise.resolve();
            },
          },
        ));
        assert(continuation !== undefined, "the parent saved a continuation");

        // A new process defines its tools and agents again, parent first.
        const rebuilt = searchBinding(true);
        const parentModel = scriptedModel([
          { toolCalls: [{ id: "delegate-2", name: "delegate", input: { input: "Search" } }] },
          { text: "Done." },
        ] as never, { only: "stream" });
        const childModel = scriptedModel([
          { toolCalls: [searchCall("first-child-search")] },
          { text: "Failed." },
        ] as never);
        // The child is defined only when the resumed parent first delegates to it.
        const firstTimeChild = () =>
          agent({
            id: "first-time-child",
            system: "Search the book.",
            model: childModel.modelId,
            skills: false,
            maxSteps: 3,
            tools: { search_knowledge: rebuilt.binding },
            resolveModelTransport: () => ({ model: childModel }),
          });
        const delegate: Tool = tool({
          id: "delegate",
          description: "Search the book with a child agent",
          inputSchema: defineSchema((v) => v.object({ input: v.string() }))(),
          execute: (input: { input: string }, context: unknown) =>
            agentAsTool(firstTimeChild(), "Search the book").execute(input, context as never),
        }) as Tool;
        const parent = runtime(
          "resumed-parent",
          {
            search_knowledge: rebuilt.binding,
            delegate,
          },
          parentModel,
          { recoveryContinuation: continuation },
        );
        await drain(parent);
        assertEquals(childModel.callCount > 0, true, "the child ran");
        return { failing: failing.counter.calls, rebuilt: rebuilt.counter.calls };
      },
    },
    {
      path: "standalone fork: a later step refuses a binding an earlier step saw fail",
      expected: { failing: 1, healthy: 1 },
      run: async () => {
        const failing = searchBinding(true);
        let reads = 0;
        const readChapter: Tool = tool({
          id: "read_chapter",
          description: "Read a chapter",
          inputSchema,
          execute: () => {
            reads++;
            return { text: "Chapter 8" };
          },
        });
        const model = scriptedModel([
          // A failed and a successful call: the fork takes another step.
          {
            toolCalls: [searchCall("search-1"), {
              id: "read-1",
              name: "read_chapter",
              input: searchInput,
            }],
          },
          // Only a refused call: the fork stops after this step.
          { toolCalls: [searchCall("search-2")] },
        ] as never, { only: "stream" });
        const fork = startAgentRuntimeFork({
          createModelRuntimeResolver: () => () => model,
          apiUrl: "http://localhost",
          authToken: "<TOKEN>",
          projectId: null,
          model: model.modelId!,
          maxSteps: 3,
          prompt: "How does Father Mapple get into his pulpit?",
          forkToolNames: ["search_knowledge", "read_chapter"],
          runtimeTools: {
            search_knowledge: failing.binding,
            read_chapter: readChapter,
          },
          buildInstructions: () => "Answer from the book.",
        });
        for await (const _part of fork.fullStream) {
          // Drain the fork so every step runs.
        }
        assertEquals(model.callCount, 2, "the fork ran a second step");
        return { failing: failing.counter.calls, healthy: reads };
      },
    },
  ];

  for (const { path, expected, run } of cases) {
    it(path, async () => {
      assertEquals(await run(), expected);
    });
  }
});
