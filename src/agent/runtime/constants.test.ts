import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  SERVED_MODEL_ROWS,
  UNSERVED_MODEL_ROWS,
} from "#veryfront/provider/veryfront-cloud/catalog-client.test-helpers.ts";
import {
  __resetLoggerConfigForTests,
  __subscribeLogRecordEmitter,
  type LogEntry,
  LogLevel,
  setLogLevel,
} from "#veryfront/utils/logger/logger.ts";
import {
  __resetUnknownModelWarningsForTests,
  ANTHROPIC_FALLBACK_MODEL_MAX_OUTPUT_TOKENS,
  FALLBACK_MODEL_MAX_OUTPUT_TOKENS,
  getModelMaxOutputTokens,
  UNKNOWN_MODEL_MAX_OUTPUT_TOKENS_WARNING,
} from "./constants.ts";

/** Capture the unknown-model warning emitted while `run` executes. */
function captureUnknownModelWarnings(run: () => void): LogEntry[] {
  const records: LogEntry[] = [];
  // The warning is emitted once per distinct id, and an ambient LOG_LEVEL above
  // warn would suppress it -- pin both so the assertion means the same thing in
  // any shell and in CI.
  __resetUnknownModelWarningsForTests();
  setLogLevel(LogLevel.WARN);
  const unsubscribe = __subscribeLogRecordEmitter((entry) => {
    if (entry.message === UNKNOWN_MODEL_MAX_OUTPUT_TOKENS_WARNING) records.push(entry);
  });
  try {
    run();
  } finally {
    unsubscribe();
    __resetLoggerConfigForTests();
  }
  return records;
}

describe("getModelMaxOutputTokens", () => {
  it("returns known limit for Anthropic Opus", () => {
    assertEquals(getModelMaxOutputTokens("anthropic/claude-opus-4-8"), 128_000);
  });

  it("returns known limit for Anthropic Sonnet", () => {
    assertEquals(getModelMaxOutputTokens("anthropic/claude-sonnet-4-6"), 64_000);
  });

  it("returns the documented 128K limit for Claude 5 models", () => {
    // https://platform.claude.com/docs/en/about-claude/models/overview: max output 128K tokens.
    for (
      const id of [
        "claude-sonnet-5",
        "claude-sonnet-5-5",
        "claude-opus-5",
        "claude-opus-5-5",
        "claude-haiku-5-5",
        "claude-fable-5",
        "claude-fable-5-1",
        "claude-fable-5-2",
      ]
    ) {
      assertEquals(getModelMaxOutputTokens(`anthropic/${id}`), 128_000, id);
      assertEquals(getModelMaxOutputTokens(`veryfront-cloud/anthropic/${id}`), 128_000, id);
    }
  });

  it("strips veryfront-cloud/ prefix before matching", () => {
    assertEquals(getModelMaxOutputTokens("veryfront-cloud/anthropic/claude-opus-4-8"), 128_000);
    assertEquals(getModelMaxOutputTokens("veryfront-cloud/openai/gpt-5.5"), 128_000);
  });

  it("uses Gemini limits for direct Google runtime model ids", () => {
    assertEquals(getModelMaxOutputTokens("google/gemini-3.1-pro-preview"), 65_536);
    assertEquals(getModelMaxOutputTokens("google/gemini-3.5-flash"), 65_536);
  });

  it("returns known limits for Mistral models", () => {
    assertEquals(getModelMaxOutputTokens("mistral/mistral-large-2512"), 1_024);
    assertEquals(getModelMaxOutputTokens("mistral/mistral-small-2503"), 16_384);
    assertEquals(getModelMaxOutputTokens("veryfront-cloud/mistral/mistral-small-2503"), 16_384);
  });

  it("returns a large limit for Kimi thinking models so reasoning_content does not exhaust the budget", () => {
    assertEquals(getModelMaxOutputTokens("moonshotai/kimi-k2"), 32_000);
    assertEquals(getModelMaxOutputTokens("veryfront-cloud/moonshotai/kimi-k2"), 32_000);
    assertEquals(getModelMaxOutputTokens("moonshotai/kimi-k2.6"), 32_000);
    assertEquals(getModelMaxOutputTokens("veryfront-cloud/moonshotai/kimi-k2.6"), 32_000);
    assertEquals(getModelMaxOutputTokens("moonshotai/kimi-k2.5"), 32_000);
  });

  it("returns a large limit for the OpenAI GPT-5.4 thinking family (incl. the default agent model gpt-5.4-nano)", () => {
    assertEquals(getModelMaxOutputTokens("openai/gpt-5.4"), 128_000);
    assertEquals(getModelMaxOutputTokens("openai/gpt-5.4-mini"), 128_000);
    assertEquals(getModelMaxOutputTokens("openai/gpt-5.4-nano"), 128_000);
    assertEquals(getModelMaxOutputTokens("veryfront-cloud/openai/gpt-5-nano"), 128_000);
  });

  // The GPT-5.6 tier was missing, so it fell back
  // to 4_096 and truncated structured output.
  it("returns the documented limit for the OpenAI GPT-5.6 family", () => {
    assertEquals(getModelMaxOutputTokens("openai/gpt-5.6-luna"), 128_000);
    assertEquals(getModelMaxOutputTokens("openai/gpt-5.6-sol"), 128_000);
    assertEquals(getModelMaxOutputTokens("openai/gpt-5.6-terra"), 128_000);
    assertEquals(getModelMaxOutputTokens("veryfront-cloud/openai/gpt-5.6-luna"), 128_000);
    // OpenAI routes the bare gpt-5.6 alias to GPT-5.6 Sol.
    assertEquals(getModelMaxOutputTokens("openai/gpt-5.6"), 128_000);
    assertEquals(getModelMaxOutputTokens("veryfront-cloud/openai/gpt-5.6"), 128_000);
  });

  it("takes the served catalog output limit for a model the table does not list", () => {
    assertEquals(getModelMaxOutputTokens("veryfront-cloud/acme/new-model", 100_000), 100_000);
    // A table entry is a deliberate budget, so it still wins over the served ceiling.
    assertEquals(getModelMaxOutputTokens("mistral/mistral-large-2512", 128_000), 1_024);
  });

  it("gives an unlisted Claude id a 32K budget instead of the 4K fallback", () => {
    // Every current Claude model documents at least 32K max output.
    assertEquals(
      getModelMaxOutputTokens("anthropic/claude-opus-6"),
      ANTHROPIC_FALLBACK_MODEL_MAX_OUTPUT_TOKENS,
    );
    assertEquals(
      getModelMaxOutputTokens("veryfront-cloud/anthropic/claude-sonnet-5-7"),
      ANTHROPIC_FALLBACK_MODEL_MAX_OUTPUT_TOKENS,
    );
    assertEquals(ANTHROPIC_FALLBACK_MODEL_MAX_OUTPUT_TOKENS, 32_000);
  });

  it("returns the safe fallback limit for unknown models", () => {
    assertEquals(getModelMaxOutputTokens("unknown/model"), FALLBACK_MODEL_MAX_OUTPUT_TOKENS);
  });

  // The table is keyed by exact model id, so the
  // undated spelling of a dated model missed it and silently collapsed to the
  // 4_096 fallback while its dated sibling got 64_000.
  it("resolves an undated model id to the same limit as its dated sibling", () => {
    assertEquals(getModelMaxOutputTokens("anthropic/claude-haiku-4-5-20251001"), 64_000);
    assertEquals(getModelMaxOutputTokens("anthropic/claude-haiku-4-5"), 64_000);
    assertEquals(getModelMaxOutputTokens("veryfront-cloud/anthropic/claude-haiku-4-5"), 64_000);
  });

  it("resolves an unlisted snapshot date to the model's limit", () => {
    assertEquals(getModelMaxOutputTokens("anthropic/claude-haiku-4-5-20260101"), 64_000);
  });

  it("matches model ids case-insensitively", () => {
    assertEquals(getModelMaxOutputTokens("Anthropic/Claude-Haiku-4-5"), 64_000);
  });

  it("warns with the model id when an unknown model falls back", () => {
    const records = captureUnknownModelWarnings(() => {
      assertEquals(getModelMaxOutputTokens("unknown/model"), FALLBACK_MODEL_MAX_OUTPUT_TOKENS);
    });
    assertEquals(records.length, 1);
    const warning = records[0];
    assertExists(warning);
    assertEquals(warning.level, "warn");
    assertEquals(warning.context?.model, "unknown/model");
    assertEquals(warning.context?.max_output_limit, FALLBACK_MODEL_MAX_OUTPUT_TOKENS);
  });

  it("stays quiet for models the table covers", () => {
    const records = captureUnknownModelWarnings(() => {
      getModelMaxOutputTokens("anthropic/claude-haiku-4-5");
      getModelMaxOutputTokens("veryfront-cloud/openai/gpt-5.5");
      getModelMaxOutputTokens("google/gemini-2.5-pro");
    });
    assertEquals(records, []);
  });
});

/** The models the served catalog fixtures list, with whether each thinks. */
const CATALOG_MODELS = [...SERVED_MODEL_ROWS, ...UNSERVED_MODEL_ROWS].map((row) => ({
  modelId: row.modelId,
  thinking: (row.capabilities as Record<string, unknown>).thinking === true,
}));

describe("MODEL_MAX_OUTPUT_TOKENS covers the catalog", () => {
  // Every catalog model MUST have an explicit budget. A missing entry falls back
  // to FALLBACK_MODEL_MAX_OUTPUT_TOKENS (4_096), which truncates thinking models
  // before they emit any answer content (see veryfront-code#2791). This test
  // keeps the token table in sync with the catalog so a newly added model
  // cannot regress into that class of bug unnoticed.
  it("every catalog model has an explicit max-output-token budget (not just the fallback)", () => {
    const missing = CATALOG_MODELS
      .filter((model) =>
        getModelMaxOutputTokens(model.modelId) === FALLBACK_MODEL_MAX_OUTPUT_TOKENS
      )
      .map((model) => model.modelId);
    assertEquals(missing, []);
  });

  // Agent definitions are written with the undated
  // spelling as often as the dated one. Both must carry the same budget.
  it("every dated catalog model gives its undated id the same budget", () => {
    const mismatched = CATALOG_MODELS
      .filter((model) => /-\d{8}$/.test(model.modelId))
      .map((model) => ({
        modelId: model.modelId,
        dated: getModelMaxOutputTokens(model.modelId),
        undated: getModelMaxOutputTokens(model.modelId.replace(/-\d{8}$/, "")),
      }))
      .filter((entry) => entry.dated !== entry.undated)
      .map((entry) => `${entry.modelId}=${entry.dated} vs undated=${entry.undated}`);
    assertEquals(mismatched, []);
  });

  it("every thinking model gets enough budget for reasoning plus an answer", () => {
    // Thinking models stream reasoning_content ahead of the answer; the budget
    // must comfortably exceed the reasoning burst. Non-thinking models are
    // exempt (e.g. mistral-large-2512 is intentionally quota-capped at 1_024).
    const FLOOR = 16_000;
    const tooLow = CATALOG_MODELS
      .filter((model) => model.thinking && getModelMaxOutputTokens(model.modelId) < FLOOR)
      .map((model) => `${model.modelId}=${getModelMaxOutputTokens(model.modelId)}`);
    assertEquals(tooLow, []);
  });

  // Codex P2 on veryfront-code#4514: the first version stopped INSERTING at the
  // cap but still returned true, so every id past it warned on every call --
  // the exact log flood the cap exists to prevent.
  it("stops warning once the dedup cap is reached", () => {
    const records = captureUnknownModelWarnings(() => {
      for (let i = 0; i < 300; i++) getModelMaxOutputTokens(`unknown/model-${i}`);
      // Well past the 256 cap: these must be silent, not warn every call.
      for (let i = 0; i < 5; i++) getModelMaxOutputTokens("unknown/model-well-past-the-cap");
    });
    assertEquals(records.length <= 256, true);
    const pastCap = records.filter((entry) =>
      entry.context?.model === "unknown/model-well-past-the-cap"
    );
    assertEquals(pastCap.length, 0);
  });

  // Codex P2: a model id is caller-supplied and can be as large as the request
  // body allows, so the entry count alone does not bound retained memory.
  it("bounds the retained length of an oversized model id", () => {
    const huge = `unknown/${"x".repeat(50_000)}`;
    const records = captureUnknownModelWarnings(() => {
      getModelMaxOutputTokens(huge);
      // Same id: deduped on the truncated key, so exactly one warning.
      getModelMaxOutputTokens(huge);
    });
    assertEquals(records.length, 1);
    // The emitted value is bounded too: logging a caller-controlled id whole
    // would put untrusted request content in the logs and let a few requests
    // produce megabytes of them.
    const logged = String(records[0]?.context?.model ?? "");
    assertEquals(logged.length < 400, true);
    assertEquals(logged.includes("more characters]"), true);
    assertEquals(logged.startsWith("unknown/xxx"), true);
  });
});
