import {
  assertEquals,
  assertExists,
  assertRejects,
  assertStrictEquals,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ResolvedAgentOutputSchema } from "../output-schema.ts";
import {
  getFinalAssistantText,
  parseStructuredOutput,
  tryParseMaxStepsOutput,
  withCachedMaxStepsOutputParse,
} from "./structured-output.ts";

describe("runtime structured output", () => {
  const schema: Pick<ResolvedAgentOutputSchema, "responseFormat" | "enforcement"> = {
    responseFormat: { type: "json_schema", name: "response", schema: {} },
    enforcement: "enforced",
  };

  it("uses the last assistant text even when the turn ends with a tool result", () => {
    assertEquals(getFinalAssistantText([]), "");
    assertEquals(
      getFinalAssistantText([
        { id: "first", role: "assistant", parts: [{ type: "text", text: "first" }] },
        { id: "last", role: "assistant", parts: [{ type: "text", text: "last" }] },
        { id: "result", role: "tool", parts: [] },
      ]),
      "last",
    );
  });

  it("rejects invalid output on completion and reports the error at the step limit", async () => {
    const rejecting = { ...schema, parseOutput: () => Promise.reject(new Error("incomplete")) };
    await assertRejects(() => parseStructuredOutput(rejecting, "{"), Error, "incomplete");
    const result = await tryParseMaxStepsOutput("{", rejecting);
    assertEquals(result, { parsed: false, outputSchemaError: "incomplete" });
    assertStrictEquals(withCachedMaxStepsOutputParse(rejecting, result, "{"), rejecting);
  });

  it("reuses a successful undefined transform only for the same final text", async () => {
    const seen: string[] = [];
    const transform = {
      ...schema,
      parseOutput(text: string) {
        seen.push(text);
        return Promise.resolve(undefined);
      },
    };
    const result = await tryParseMaxStepsOutput("{}", transform);
    assertEquals(result, { parsed: true, object: undefined });
    const cached = withCachedMaxStepsOutputParse(transform, result, "{}");
    assertExists(cached);
    assertEquals(await cached.parseOutput("{}"), undefined);
    await cached.parseOutput("{ }");
    assertEquals(seen, ["{}", "{ }"]);
  });
});
