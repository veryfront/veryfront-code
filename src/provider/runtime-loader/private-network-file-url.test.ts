import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { LLMProviderConfig } from "#veryfront/extensions/llm/llm-provider.ts";
import type { DecisionQuestion } from "../decision-types.ts";
import {
  createOpenAIModelRuntime,
  createOpenAIResponsesRuntime,
  OpenAIProvider,
} from "../../../extensions/ext-llm-openai/src/openai-provider.ts";
import { createOpenAIDecisionsRuntime } from "../../../extensions/ext-llm-openai/src/openai-decisions.ts";
import {
  AnthropicProvider,
  createAnthropicModelRuntime,
} from "../../../extensions/ext-llm-anthropic/src/anthropic-provider.ts";
import {
  createGoogleModelRuntime,
  GoogleProvider,
} from "../../../extensions/ext-llm-google/src/google-provider.ts";

const OPT_OUT = "allowPrivateNetworkFileUrls";

/** A fetch that records each request body and answers with a 400. */
function recordingFetch() {
  const bodies: string[] = [];
  const fetch: typeof globalThis.fetch = (_input, init) => {
    bodies.push(typeof init?.body === "string" ? init.body : "");
    return Promise.resolve(
      Response.json({ error: { message: "rejected by test" } }, { status: 400 }),
    );
  };
  return { bodies, fetch };
}

function userPrompt(url: string, mediaType: string, type: "file" | "image" = "file") {
  return {
    prompt: [{
      role: "user" as const,
      content: [
        { type: "text" as const, text: "Summarize this." },
        { type, url, mediaType, filename: "report" },
      ],
    }],
    maxOutputTokens: 16,
  };
}

function questionWithImage(url: string): DecisionQuestion {
  return {
    name: "relevant",
    type: "predicate",
    instructions: [{ type: "text", text: "Relevant?" }, { type: "image", url }],
  };
}

describe("provider runtimes reject private-network file URLs by default", () => {
  const rejected: Array<{
    name: string;
    url: string;
    mediaType: string;
    run: (fetch: typeof globalThis.fetch, url: string, mediaType: string) => Promise<unknown>;
  }> = [
    {
      name: "OpenAI Responses document",
      url: "http://10.0.0.5/report.pdf",
      mediaType: "application/pdf",
      run: async (fetch, url, mediaType) =>
        await createOpenAIResponsesRuntime({ apiKey: "k", fetch }, "gpt-5")
          .doGenerate(userPrompt(url, mediaType)),
    },
    {
      name: "OpenAI Responses image",
      url: "http://localhost:3000/chart.png",
      mediaType: "image/png",
      run: async (fetch, url, mediaType) =>
        await createOpenAIResponsesRuntime({ apiKey: "k", fetch }, "gpt-5")
          .doStream(userPrompt(url, mediaType, "image")),
    },
    {
      name: "OpenAI Chat Completions image",
      url: "http://127.0.0.1/chart.png",
      mediaType: "image/png",
      run: async (fetch, url, mediaType) =>
        await createOpenAIModelRuntime({ apiKey: "k", fetch }, "gpt-4o")
          .doGenerate(userPrompt(url, mediaType, "image")),
    },
    {
      name: "Anthropic document",
      url: "http://192.168.1.4/report.pdf",
      mediaType: "application/pdf",
      run: async (fetch, url, mediaType) =>
        await createAnthropicModelRuntime({ apiKey: "k", fetch }, "claude-sonnet-4-6")
          .doGenerate(userPrompt(url, mediaType)),
    },
    {
      name: "Anthropic image",
      url: "http://[::1]/chart.png",
      mediaType: "image/png",
      run: async (fetch, url, mediaType) =>
        await createAnthropicModelRuntime({ apiKey: "k", fetch }, "claude-sonnet-4-6")
          .doStream(userPrompt(url, mediaType, "image")),
    },
    {
      name: "Google image",
      url: "http://172.16.0.2/chart.png",
      mediaType: "image/png",
      run: async (fetch, url, mediaType) =>
        await createGoogleModelRuntime({ apiKey: "k", fetch }, "gemini-2.5-flash")
          .doGenerate(userPrompt(url, mediaType, "image")),
    },
    {
      name: "Google image stream",
      url: "http://172.16.0.2/chart.png",
      mediaType: "image/png",
      run: async (fetch, url, mediaType) =>
        await createGoogleModelRuntime({ apiKey: "k", fetch }, "gemini-2.5-flash")
          .doStream(userPrompt(url, mediaType, "image")),
    },
    {
      name: "OpenAI Decisions image",
      url: "http://files.internal/chart.png",
      mediaType: "image/png",
      run: async (fetch, url) =>
        await createOpenAIDecisionsRuntime("gpt-6-luna", { credential: "k", fetch }).decide({
          input: [{ type: "image", url }],
          questions: [{ name: "relevant", type: "predicate", instructions: "Relevant?" }],
        }),
    },
    {
      name: "OpenAI Decisions question image",
      url: "http://10.1.2.3/chart.png",
      mediaType: "image/png",
      run: async (fetch, url) =>
        await createOpenAIDecisionsRuntime("gpt-6-luna", { credential: "k", fetch }).decide({
          input: "Is the chart relevant?",
          questions: [questionWithImage(url)],
        }),
    },
  ];

  for (const testCase of rejected) {
    it(`${testCase.name}: fails before the request is sent`, async () => {
      const { bodies, fetch } = recordingFetch();
      const error = await assertRejects(
        () => testCase.run(fetch, testCase.url, testCase.mediaType),
        TypeError,
      ) as TypeError;
      assertStringIncludes(error.message, "private-network or loopback host");
      assertStringIncludes(error.message, OPT_OUT);
      assertEquals(bodies.length, 0);
    });
  }
});

describe(`provider runtimes forward private-network file URLs with ${OPT_OUT}`, () => {
  const forwarded: Array<{
    name: string;
    url: string;
    mediaType: string;
    run: (config: LLMProviderConfig, url: string, mediaType: string) => Promise<unknown>;
  }> = [
    {
      name: "OpenAI Responses document",
      url: "http://10.0.0.5/report.pdf",
      mediaType: "application/pdf",
      run: async (config, url, mediaType) =>
        await new OpenAIProvider().createResponses("gpt-5", config)
          .doGenerate(userPrompt(url, mediaType)),
    },
    {
      name: "OpenAI Chat Completions image",
      url: "http://127.0.0.1/chart.png",
      mediaType: "image/png",
      run: async (config, url, mediaType) =>
        await new OpenAIProvider()
          .createModel("gpt-4o", { ...config, openAITransport: "chat-completions" })
          .doGenerate(userPrompt(url, mediaType, "image")),
    },
    {
      name: "Anthropic document",
      url: "http://192.168.1.4/report.pdf",
      mediaType: "application/pdf",
      run: async (config, url, mediaType) =>
        await new AnthropicProvider().createModel("claude-sonnet-4-6", config)
          .doGenerate(userPrompt(url, mediaType)),
    },
    {
      name: "Anthropic image stream",
      url: "http://[::1]/chart.png",
      mediaType: "image/png",
      run: async (config, url, mediaType) =>
        await new AnthropicProvider().createModel("claude-sonnet-4-6", config)
          .doStream(userPrompt(url, mediaType, "image")),
    },
    {
      name: "Google image",
      url: "http://172.16.0.2/chart.png",
      mediaType: "image/png",
      run: async (config, url, mediaType) =>
        await new GoogleProvider().createModel("gemini-2.5-flash", config)
          .doGenerate(userPrompt(url, mediaType, "image")),
    },
    {
      name: "Google image stream",
      url: "http://172.16.0.2/chart.png",
      mediaType: "image/png",
      run: async (config, url, mediaType) =>
        await new GoogleProvider().createModel("gemini-2.5-flash", config)
          .doStream(userPrompt(url, mediaType, "image")),
    },
    {
      name: "OpenAI Decisions image",
      url: "http://files.internal/chart.png",
      mediaType: "image/png",
      run: async (config, url) =>
        await new OpenAIProvider().createDecisions("gpt-6-luna", config).decide({
          input: [{ type: "image", url }],
          questions: [{ name: "relevant", type: "predicate", instructions: "Relevant?" }],
        }),
    },
    {
      name: "OpenAI Decisions question image",
      url: "http://10.1.2.3/chart.png",
      mediaType: "image/png",
      run: async (config, url) =>
        await new OpenAIProvider().createDecisions("gpt-6-luna", config).decide({
          input: "Is the chart relevant?",
          questions: [questionWithImage(url)],
        }),
    },
  ];

  for (const testCase of forwarded) {
    it(`${testCase.name}: sends the URL to the provider`, async () => {
      const { bodies, fetch } = recordingFetch();
      await assertRejects(() =>
        testCase.run(
          { credential: "k", fetch, [OPT_OUT]: true },
          testCase.url,
          testCase.mediaType,
        )
      );
      assertEquals(bodies.length >= 1, true);
      assertStringIncludes(bodies[0]!, JSON.stringify(testCase.url));
    });
  }

  it("keeps the check on for any value other than true", async () => {
    const { bodies, fetch } = recordingFetch();
    // Untyped config, as a JavaScript caller or a parsed config file passes it.
    const config = { credential: "k", fetch, [OPT_OUT]: "true" } as unknown as LLMProviderConfig;
    await assertRejects(
      async () =>
        await new OpenAIProvider()
          .createResponses("gpt-5", config)
          .doGenerate(userPrompt("http://10.0.0.5/report.pdf", "application/pdf")),
      TypeError,
      OPT_OUT,
    );
    assertEquals(bodies.length, 0);
  });
});

describe("a Decisions image URL that does not parse", () => {
  for (const allowPrivate of [false, true]) {
    it(`fails as a malformed URL, not a private host (${OPT_OUT}: ${allowPrivate})`, async () => {
      const { bodies, fetch } = recordingFetch();
      const error = await assertRejects(
        async () =>
          await new OpenAIProvider()
            .createDecisions("gpt-6-luna", { credential: "k", fetch, [OPT_OUT]: allowPrivate })
            .decide({
              input: [{ type: "image", url: "http://exa mple.com/chart.png" }],
              questions: [{ name: "relevant", type: "predicate", instructions: "Relevant?" }],
            }),
        TypeError,
      ) as TypeError;
      assertStringIncludes(error.message, "not an absolute URL");
      assertEquals(error.message.includes("private-network"), false);
      assertEquals(error.message.includes(OPT_OUT), false);
      assertEquals(bodies.length, 0);
    });
  }
});
