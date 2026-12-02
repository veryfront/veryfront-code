import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { LLMProviderConfig } from "#veryfront/extensions/llm/llm-provider.ts";
import type { DecisionQuestion } from "../decision-types.ts";
import { assertProviderFetchableFileUrl } from "./inline-file.ts";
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
      // Private hostnames are internal details and stay out of errors.
      assertEquals(error.message.includes(new URL(testCase.url).hostname), false);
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

function textPrompt(providerOptions: Record<string, unknown>) {
  return {
    prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "Hi" }] }],
    maxOutputTokens: 16,
    providerOptions,
  };
}

function anthropicImageMessages(url: string) {
  return [{
    role: "user",
    content: [{ type: "image", source: { type: "url", url } }],
  }];
}

function anthropicToolResultMessages(url: string) {
  return [
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_1", name: "chart", input: {} }],
    },
    {
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: "toolu_1",
        content: [{ type: "image", source: { type: "url", url } }],
      }],
    },
  ];
}

function googleFileContents(url: string) {
  return [{ role: "user", parts: [{ fileData: { mimeType: "image/png", fileUri: url } }] }];
}

describe("provider options that replace the conversation", () => {
  const cases: Array<{
    name: string;
    run: (config: LLMProviderConfig, url: string) => Promise<unknown>;
  }> = [
    {
      name: "Anthropic providerOptions messages",
      run: async (config, url) =>
        await new AnthropicProvider().createModel("claude-sonnet-4-6", config)
          .doGenerate(textPrompt({ anthropic: { messages: anthropicImageMessages(url) } })),
    },
    {
      name: "Anthropic providerOptions tool result image, streamed",
      run: async (config, url) =>
        await new AnthropicProvider().createModel("claude-sonnet-4-6", config)
          .doStream(textPrompt({ anthropic: { messages: anthropicToolResultMessages(url) } })),
    },
    {
      name: "Google providerOptions contents",
      run: async (config, url) =>
        await new GoogleProvider().createModel("gemini-2.5-flash", config)
          .doGenerate(textPrompt({ google: { contents: googleFileContents(url) } })),
    },
    {
      name: "Google providerOptions contents, streamed",
      run: async (config, url) =>
        await new GoogleProvider().createModel("gemini-2.5-flash", config)
          .doStream(textPrompt({ google: { contents: googleFileContents(url) } })),
    },
  ];

  for (const testCase of cases) {
    it(`${testCase.name}: rejects a private-network file URL before the request`, async () => {
      const { bodies, fetch } = recordingFetch();
      const error = await assertRejects(
        () => testCase.run({ credential: "k", fetch }, "http://10.0.0.9/chart.png"),
        TypeError,
      ) as TypeError;
      assertStringIncludes(error.message, "private-network or loopback host");
      assertStringIncludes(error.message, OPT_OUT);
      assertEquals(error.message.includes("10.0.0.9"), false);
      assertEquals(bodies.length, 0);
    });

    it(`${testCase.name}: sends a private-network file URL with ${OPT_OUT}`, async () => {
      const { bodies, fetch } = recordingFetch();
      const url = "http://10.0.0.9/chart.png";
      await assertRejects(() => testCase.run({ credential: "k", fetch, [OPT_OUT]: true }, url));
      assertEquals(bodies.length >= 1, true);
      assertStringIncludes(bodies[0]!, JSON.stringify(url));
    });

    it(`${testCase.name}: sends a public file URL`, async () => {
      const { bodies, fetch } = recordingFetch();
      const url = "https://example.com/chart.png";
      await assertRejects(() => testCase.run({ credential: "k", fetch }, url));
      assertEquals(bodies.length >= 1, true);
      assertStringIncludes(bodies[0]!, JSON.stringify(url));
    });
  }

  it("fails closed on an accessor in a raw message without calling it", async () => {
    const { bodies, fetch } = recordingFetch();
    let getterCalls = 0;
    const source = { type: "url" } as Record<string, unknown>;
    Object.defineProperty(source, "url", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "http://10.0.0.9/chart.png";
      },
    });
    const messages = [{ role: "user", content: [{ type: "image", source }] }];
    await assertRejects(
      async () =>
        await new AnthropicProvider()
          .createModel("claude-sonnet-4-6", { credential: "k", fetch })
          .doGenerate(textPrompt({ anthropic: { messages } })),
      TypeError,
    );
    assertEquals(getterCalls, 0);
    assertEquals(bodies.length, 0);
  });
});

describe("tool arguments that look like file references", () => {
  // Tool history is sent to the model as data; the provider never fetches it.
  const lookalike = {
    type: "url",
    url: "http://localhost/callback",
    fileUri: "http://10.0.0.9/chart.png",
    fileData: { mimeType: "image/png", fileUri: "http://10.0.0.9/chart.png" },
    source: { type: "url", url: "http://10.0.0.9/chart.png" },
  };
  const toolPrompt = {
    prompt: [
      { role: "user" as const, content: [{ type: "text" as const, text: "Call it." }] },
      {
        role: "assistant" as const,
        content: [{
          type: "tool-call" as const,
          toolCallId: "tool_1",
          toolName: "lookup",
          input: lookalike,
        }],
      },
      {
        role: "tool" as const,
        content: [{
          type: "tool-result" as const,
          toolCallId: "tool_1",
          toolName: "lookup",
          output: { type: "json" as const, value: lookalike },
        }],
      },
    ],
    maxOutputTokens: 16,
  };
  const cases: Array<{ name: string; run: (fetch: typeof globalThis.fetch) => Promise<unknown> }> =
    [
      {
        name: "Anthropic tool call from the prompt",
        run: async (fetch) =>
          await new AnthropicProvider()
            .createModel("claude-sonnet-4-6", { credential: "k", fetch })
            .doGenerate(toolPrompt),
      },
      {
        name: "Google tool call from the prompt",
        run: async (fetch) =>
          await new GoogleProvider()
            .createModel("gemini-2.5-flash", { credential: "k", fetch })
            .doGenerate(toolPrompt),
      },
      {
        name: "Anthropic tool_use input in providerOptions messages",
        run: async (fetch) =>
          await new AnthropicProvider()
            .createModel("claude-sonnet-4-6", { credential: "k", fetch })
            .doGenerate(textPrompt({
              anthropic: {
                messages: [
                  {
                    role: "assistant",
                    content: [{ type: "tool_use", id: "toolu_1", name: "x", input: lookalike }],
                  },
                  {
                    role: "user",
                    content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }],
                  },
                ],
              },
            })),
      },
      {
        name: "Google functionCall args in providerOptions contents",
        run: async (fetch) =>
          await new GoogleProvider()
            .createModel("gemini-2.5-flash", { credential: "k", fetch })
            .doGenerate(textPrompt({
              google: {
                contents: [
                  { role: "user", parts: [{ text: "Call it." }] },
                  { role: "model", parts: [{ functionCall: { name: "x", args: lookalike } }] },
                  {
                    role: "user",
                    parts: [{ functionResponse: { name: "x", response: lookalike } }],
                  },
                ],
              },
            })),
      },
    ];

  for (const testCase of cases) {
    it(`${testCase.name}: is sent to the provider`, async () => {
      const { bodies, fetch } = recordingFetch();
      await assertRejects(() => testCase.run(fetch));
      assertEquals(bodies.length >= 1, true);
      assertStringIncludes(bodies[0]!, "http://localhost/callback");
    });
  }
});

describe("raw conversation arrays that JSON serializes past Object.keys", () => {
  const url = "http://10.0.0.9/chart.png";

  function nonEnumerableElement(element: unknown): unknown[] {
    const array: unknown[] = [];
    Object.defineProperty(array, "0", {
      configurable: true,
      enumerable: false,
      value: element,
      writable: true,
    });
    return array;
  }

  function inheritedGetterElement(element: unknown, onGet: () => void): unknown[] {
    const prototype = Object.create(Array.prototype);
    Object.defineProperty(prototype, "0", {
      configurable: true,
      get() {
        onGet();
        return element;
      },
    });
    const array: unknown[] = new Array(1);
    Object.setPrototypeOf(array, prototype);
    return array;
  }

  const anthropicImage = { type: "image", source: { type: "url", url } };
  const googleFile = { fileData: { mimeType: "image/png", fileUri: url } };
  const cases: Array<{
    name: string;
    run: (fetch: typeof globalThis.fetch, array: unknown[]) => Promise<unknown>;
    element: unknown;
  }> = [
    {
      name: "Anthropic message content",
      element: anthropicImage,
      run: async (fetch, content) =>
        await new AnthropicProvider()
          .createModel("claude-sonnet-4-6", { credential: "k", fetch })
          .doGenerate(textPrompt({ anthropic: { messages: [{ role: "user", content }] } })),
    },
    {
      name: "Google parts",
      element: googleFile,
      run: async (fetch, parts) =>
        await new GoogleProvider()
          .createModel("gemini-2.5-flash", { credential: "k", fetch })
          .doGenerate(textPrompt({ google: { contents: [{ role: "user", parts }] } })),
    },
  ];

  it("checks an object shared with a position that is not a file reference", async () => {
    const { bodies, fetch } = recordingFetch();
    const shared = { mimeType: "image/png", fileUri: url };
    // The second part is visited first; the shared object must still be
    // checked where it is a file reference.
    const parts = [{ fileData: shared }, { note: shared }];
    await assertRejects(
      async () =>
        await new GoogleProvider()
          .createModel("gemini-2.5-flash", { credential: "k", fetch })
          .doGenerate(textPrompt({ google: { contents: [{ role: "user", parts }] } })),
      TypeError,
      "private-network or loopback host",
    );
    assertEquals(bodies.length, 0);
  });

  for (const testCase of cases) {
    it(`${testCase.name}: checks a non-enumerable element`, async () => {
      const { bodies, fetch } = recordingFetch();
      await assertRejects(
        () => testCase.run(fetch, nonEnumerableElement(testCase.element)),
        TypeError,
      );
      assertEquals(bodies.length, 0);
    });

    it(`${testCase.name}: fails closed on an inherited element getter`, async () => {
      const { bodies, fetch } = recordingFetch();
      let getterCalls = 0;
      const array = inheritedGetterElement(testCase.element, () => getterCalls++);
      await assertRejects(() => testCase.run(fetch, array), TypeError);
      assertEquals(getterCalls, 0);
      assertEquals(bodies.length, 0);
    });
  }
});

describe(`assertProviderFetchableFileUrl with ${OPT_OUT}`, () => {
  for (const url of ["file:///tmp/report.pdf", "blob:https://example.com/0f3c"]) {
    it(`still rejects the non-network URL ${url}`, () => {
      for (const allowPrivateNetworkUrls of [false, true]) {
        const error = assertThrows(
          () =>
            assertProviderFetchableFileUrl(
              "Custom",
              { url, mediaType: "application/pdf" },
              { allowPrivateNetworkUrls },
            ),
          TypeError,
        ) as TypeError;
        assertStringIncludes(error.message, "Send an https URL or inline data");
        assertEquals(error.message.includes(OPT_OUT), false);
      }
    });
  }

  it("still accepts an inline data URL and a private host", () => {
    const policy = { allowPrivateNetworkUrls: true };
    assertProviderFetchableFileUrl(
      "Custom",
      { url: "data:image/png;base64,AAAA", mediaType: "image/png" },
      policy,
    );
    assertProviderFetchableFileUrl(
      "Custom",
      { url: "http://10.0.0.5/report.pdf", mediaType: "application/pdf" },
      policy,
    );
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
