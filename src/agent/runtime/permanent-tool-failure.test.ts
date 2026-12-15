import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas";
import { tool } from "#veryfront/tool";
import { PermanentToolError } from "#veryfront/tool/permanent-tool-error.ts";
import { AgentRuntime } from "./index.ts";
import { scriptedModel } from "./model-runtime.test-helpers.ts";

/**
 * A tool failure that a retry cannot fix must not be retried, by the agent or
 * through a child agent, and the model must be told to report the failure
 * rather than answer as if the tool found nothing.
 */
describe("permanent tool failures", () => {
  const SCHEMA_FAILURE = "Bounded hosted knowledge request failed (schema)";

  function createRuntime(input: {
    model: ReturnType<typeof scriptedModel>;
    failure: () => Error;
    onSearch: () => void;
    onInvoke?: () => void;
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
          execute: () => {
            input.onInvoke?.();
            return { text: "I could not find it in the book." };
          },
        }),
      },
      resolveModelTransport: () => ({ model: input.model }),
    });
  }

  function alwaysSearches(only: "stream" | "generate") {
    let call = 0;
    return scriptedModel([() => ({
      toolCalls: [{
        id: `search-${++call}`,
        name: "search_knowledge",
        input: { query: "Father Mapple pulpit" },
      }],
    })], { only, repeatLastTurn: true });
  }

  async function run(runtime: AgentRuntime, mode: "stream" | "generate"): Promise<void> {
    if (mode === "generate") {
      await runtime.generate("How does Father Mapple get into his pulpit?");
      return;
    }
    await new Response(
      await runtime.stream([{
        id: "user-input",
        role: "user",
        parts: [{ type: "text", text: "How does Father Mapple get into his pulpit?" }],
      }]),
    ).text();
  }

  function lastPrompt(model: ReturnType<typeof scriptedModel>): string {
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
      const prompt = lastPrompt(model);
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
        {
          toolCalls: [{
            id: "search-1",
            name: "search_knowledge",
            input: { query: "Father Mapple pulpit" },
          }],
        },
        {
          toolCalls: [{
            id: "delegate-1",
            name: "invoke_agent",
            input: { prompt: "Search the book", tools: ["search_knowledge"] },
          }],
        },
        { text: "I can't search the book right now." },
      ], { only: mode });
      const runtime = createRuntime({
        model,
        failure: () => new PermanentToolError(SCHEMA_FAILURE),
        onSearch: () => searches++,
        onInvoke: () => invocations++,
      });

      await run(runtime, mode);

      assertEquals(searches, 1);
      assertEquals(invocations, 0);
      const prompt = lastPrompt(model);
      assert(prompt.includes("The agent was not invoked"), prompt);
    });
  }
});
