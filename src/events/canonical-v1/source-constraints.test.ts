import "../test-setup.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { parseRunReadMemberV1, parseStreamMemberV1 } from "./parser.ts";

function requested(fields: Record<string, unknown>) {
  return {
    kind: "canonical" as const,
    metadata: {
      event_id: 1,
      run_id: "run_test",
      storage: "persisted" as const,
      view: "diagnostic" as const,
      recorded_at: "2026-10-12T00:00:00Z",
      event_class: null,
      is_error: false,
      span_id: null,
      turn_id: null,
      unrecoverable_fields: [],
    },
    event: {
      specversion: "1.0" as const,
      vfversion: "1" as const,
      id: "1",
      source: "https://events.test.invalid/store/runs/run_test",
      subject: "run_test",
      runid: "run_test",
      runkind: "agent" as const,
      recordedat: "2026-10-12T00:00:00Z",
      type: "com.veryfront.run.requested",
      datacontenttype: "application/json" as const,
      dataschema: "urn:veryfront:events:1:data:run.requested:diagnostic",
      data: {
        type: "com.veryfront.run.requested",
        messages: [],
        tools: [],
        context: [],
        integrationConnectionBindings: [],
        agentSource: { type: "branch", branch: "main" },
        ...fields,
      },
    },
  };
}

describe("canonical producer source refinements", () => {
  it("counts bounded payload strings in UTF-16 code units", async () => {
    const valid = requested({ context: [{ type: "text", text: "😀".repeat(8192) }] });
    assertEquals<unknown>(await parseRunReadMemberV1(valid), valid);
    await assertRejects(
      () =>
        parseRunReadMemberV1(requested({ context: [{ type: "text", text: "😀".repeat(8193) }] })),
      TypeError,
    );
  });
  it("enforces JSON context byte limits after structural validation", async () => {
    const valid = requested({ context: [{ type: "json", data: { x: "é".repeat(8188) } }] });
    assertEquals<unknown>(await parseRunReadMemberV1(valid), valid);
    await assertRejects(
      () =>
        parseRunReadMemberV1(
          requested({ context: [{ type: "json", data: { x: "é".repeat(8189) } }] }),
        ),
      TypeError,
    );
  });
  it("rejects untrimmed binding identifiers and preserves accepted data", async () => {
    const valid = requested({
      integrationConnectionBindings: [{
        integration: "github",
        connectionId: "11111111-1111-4111-8111-111111111111",
        connectionGenerationId: "11111111-1111-4111-8111-111111111111",
        ownerId: "11111111-1111-4111-8111-111111111111",
        scope: "user",
        ownerKind: "user",
      }],
    });
    assertEquals<unknown>(await parseRunReadMemberV1(valid), valid);
    await assertRejects(
      () =>
        parseRunReadMemberV1(
          requested({
            integrationConnectionBindings: [{
              integration: " github ",
              connectionId: "11111111-1111-4111-8111-111111111111",
              connectionGenerationId: "11111111-1111-4111-8111-111111111111",
              ownerId: "11111111-1111-4111-8111-111111111111",
              scope: "user",
              ownerKind: "user",
            }],
          }),
        ),
      TypeError,
    );
  });
});

function captured(fields: Record<string, unknown>, view = "diagnostic") {
  const base = requested({});
  const type = "com.veryfront.model-call.input.captured";
  return {
    ...base,
    metadata: { ...base.metadata, view },
    event: {
      ...base.event,
      type,
      dataschema: `urn:veryfront:events:1:data:model-call.input.captured:${view}`,
      data: { type, ...fields },
    },
  };
}

it("retains assistant provider metadata in captured history and streams", async () => {
  const assistant = {
    role: "assistant",
    content: [{ type: "tool-call", toolCallId: "call", toolName: "invoke_agent", input: {} }],
  };
  const providerMetadata = {
    google: { rawAssistantParts: [{ thoughtSignature: "test-signature" }] },
    anthropic: { rawAssistantMessages: [[{ type: "text", text: "Invoke child" }]] },
    futureProvider: { nested: [null, false, 0, "", { enabled: false }] },
  };
  const member = captured({
    messages: [
      assistant,
      { ...assistant, providerMetadata: {} },
      { ...assistant, providerMetadata },
    ],
  });
  assertEquals<unknown>(await parseRunReadMemberV1(member), member);
  assertEquals<unknown>(await parseStreamMemberV1(member), member);
});

it("accepts only JSON objects on assistant messages and keeps public inputs type-only", async () => {
  const assistant = { role: "assistant", content: [], providerMetadata: {} };
  for (
    const message of [
      ...[null, [], false, 0, "metadata"].map((providerMetadata) => ({
        ...assistant,
        providerMetadata,
      })),
      { ...assistant, providerMetadata: { nested: [undefined] } },
      { ...assistant, role: "system", content: "system" },
      { ...assistant, role: "user" },
      { ...assistant, role: "tool" },
      { ...assistant, unsupportedControl: {} },
    ]
  ) {
    await assertRejects(() => parseRunReadMemberV1(captured({ messages: [message] })), TypeError);
  }
  const visible = captured({}, "public");
  assertEquals<unknown>(await parseRunReadMemberV1(visible), visible);
  await assertRejects(
    () => parseRunReadMemberV1(captured({ messages: [assistant] }, "public")),
    TypeError,
  );
});

it("retains complete native provider buckets through canonical model input decoding", async () => {
  const providerOptions = {
    anthropic: { thinking: { type: "adaptive" }, output_config: { effort: "high" } },
    arbitrary: { nested: [null, true, 2, "text"], ["é".repeat(8192)]: "x".repeat(6 * 1024 * 1024) },
  };
  const member = captured({ messages: [], request: { providerOptions, parallelToolCalls: false } });
  assertEquals<unknown>(await parseRunReadMemberV1(member), member);
  for (const bad of [null, [], 1, { ["é".repeat(8192) + "x"]: true }]) {
    await assertRejects(
      () =>
        parseRunReadMemberV1(
          captured({ messages: [], request: { providerOptions: { ignored: bad } } }),
        ),
      TypeError,
    );
  }
});

it("holds canonical provider options to the producer's bounds inside the member budget", async () => {
  const memberWith = (providerOptions: unknown) =>
    captured({ messages: [], request: { providerOptions } });
  const nested = (depth: number) => {
    let value: Record<string, unknown> = {};
    for (let level = 0; level < depth; level++) value = { a: value };
    return value;
  };
  // Root depth 0: a bucket chain reaching depth 64 is the deepest the producer records.
  const deepest = memberWith({ bucket: nested(63) });
  assertEquals<unknown>(await parseRunReadMemberV1(deepest), deepest);
  for (
    const providerOptions of [
      { bucket: nested(64) },
      { bucket: { value: "x".repeat(8 * 1024 * 1024) } },
      { bucket: { values: Array.from({ length: 65_536 }, () => 0) } },
    ]
  ) {
    await assertRejects(
      () => parseRunReadMemberV1(memberWith(providerOptions)),
      TypeError,
      "provider options exceed their capture bounds",
    );
  }
});
