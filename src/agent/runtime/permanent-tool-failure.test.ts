import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas";
import { tool } from "#veryfront/tool";
import { PermanentToolError } from "#veryfront/tool/permanent-tool-error.ts";
import { AgentRuntime, type AgentRuntimeInternalOptions } from "./index.ts";
import { scriptedModel, type ScriptedTurnScript } from "./model-runtime.test-helpers.ts";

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
