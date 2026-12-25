import { createZodAdapter } from "../../extensions/ext-schema-zod/src/adapter.ts";
import { createEventParser } from "./parser.ts";
import type { SchemaValidator } from "#veryfront/extensions/schema/index.ts";
import "#veryfront/schemas/_test-setup.ts";
import "./test-setup.ts";
import { assert, assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  EVENT_SCHEMA_BY_TYPE,
  EVENT_TARGET_CATALOG,
  EVENT_TARGET_ENVELOPE_SCHEMA,
  EVENT_TARGET_PAYLOAD_EXAMPLES,
  EVENT_TYPES,
  type EventRecord,
  parseEvent,
  safeParseEvent,
} from "./index.ts";

type TargetExample =
  | typeof EVENT_TARGET_PAYLOAD_EXAMPLES.examples[number]
  | typeof EVENT_TARGET_PAYLOAD_EXAMPLES.negativeCases[number];

type EnvelopeContext = TargetExample["envelopeContext"];

function targetExamples(): typeof EVENT_TARGET_PAYLOAD_EXAMPLES.examples {
  return EVENT_TARGET_PAYLOAD_EXAMPLES.examples;
}

function targetNegativeCases(): typeof EVENT_TARGET_PAYLOAD_EXAMPLES.negativeCases {
  return EVENT_TARGET_PAYLOAD_EXAMPLES.negativeCases;
}

function definedEnvelopeContext(
  context: EnvelopeContext,
): Record<string, string> {
  const defined: Record<string, string> = {};
  for (const [key, value] of Object.entries(context)) {
    if (value !== undefined) {
      defined[key] = value;
    }
  }
  return defined;
}

function eventFor(example: TargetExample): Record<string, unknown> {
  return {
    specversion: "1.0",
    id: example.id,
    source: "https://example.test/producer",
    type: example.eventType,
    datacontenttype: "application/json",
    dataschema: example.schemaRef,
    data: structuredClone(example.data),
    ...definedEnvelopeContext(example.envelopeContext),
  };
}

describe("events/parser", () => {
  it("exports the 37 target types from the pinned catalog in order", () => {
    const catalogTypes = EVENT_TARGET_CATALOG.events.map((event) => event.type);
    assertEquals(EVENT_TYPES.length, 37);
    assertEquals([...EVENT_TYPES], catalogTypes);
    assertEquals(
      Object.keys(EVENT_SCHEMA_BY_TYPE),
      catalogTypes,
    );
  });

  it("parses every positive target fixture as an EventRecord", () => {
    assertEquals(targetExamples().length, 103);
    for (const example of targetExamples()) {
      const event = parseEvent(eventFor(example));
      assertEquals(event.type, example.eventType);
      assertEquals(event.dataschema, example.schemaRef);
      assertEquals<unknown>(event.data, example.data);
    }
  });

  for (const action of ["created", "updated"]) {
    it(`keeps choice flags and confirmation details in input-request.${action}`, () => {
      const fixture = targetExamples().find((example) =>
        example.id === `com.veryfront.input-request.${action}/minimal`
      );
      assert(fixture);
      const fields = [
        { name: "sources", type: "radio", multiple: true, allowOther: true },
        { name: "send", type: "confirm", details: [{ label: "Subject", value: "Report" }] },
      ];
      const inputRequest = { id: "input-a", status: "open", fields };
      const event = { ...eventFor(fixture), data: { inputRequest } };
      assertEquals<unknown>(parseEvent(event).data, event.data);
      for (
        const invalid of [
          { type: "radio", multiple: "yes" },
          { type: "select", allowOther: 1 },
          { type: "text", multiple: true },
          { type: "checkbox", details: [] },
          { type: "confirm", details: [{ label: "Subject" }] },
        ]
      ) {
        const field = { name: "field", ...invalid };
        const data = { inputRequest: { ...inputRequest, fields: [field] } };
        assert(!safeParseEvent({ ...event, data }).success);
      }
    });
  }

  it("rejects every negative target fixture", () => {
    assertEquals(targetNegativeCases().length, 280);
    for (const example of targetNegativeCases()) {
      const result = safeParseEvent(eventFor(example));
      assert(!result.success, `${example.id} unexpectedly parsed`);
    }
  });

  it("enforces exact dataschema selection for the event type", () => {
    const example = targetExamples().find((candidate) =>
      candidate.eventType === "com.veryfront.run.started"
    );
    assert(example);
    const result = safeParseEvent({
      ...eventFor(example),
      dataschema: "urn:example:wrong-schema",
    });
    assert(!result.success);
  });

  it("rejects legacy envelope wrappers and duplicated payload type fields", () => {
    const example = targetExamples().find((candidate) =>
      candidate.eventType === "com.veryfront.run.started"
    );
    assert(example);
    assert(!safeParseEvent({ ...eventFor(example), payload: {} }).success);
    assert(!safeParseEvent({ ...eventFor(example), event_type: example.eventType }).success);
    assert(
      !safeParseEvent({ ...eventFor(example), data: { type: example.eventType } }).success,
    );
  });

  it("enforces model-call usage scope and token subset semantics", () => {
    const attempt = targetExamples().find((candidate) =>
      candidate.eventType === "com.veryfront.model-call.usage.recorded" &&
      candidate.data.scope === "attempt"
    );
    const call = targetExamples().find((candidate) =>
      candidate.eventType === "com.veryfront.model-call.usage.recorded" &&
      candidate.data.scope === "call"
    );
    assert(attempt);
    assert(call);

    const missingAttempt = eventFor(attempt);
    delete missingAttempt.attemptid;
    assert(!safeParseEvent(missingAttempt).success);
    assert(!safeParseEvent({ ...eventFor(call), attemptid: "attempt-a" }).success);
    assert(
      !safeParseEvent({
        ...eventFor(call),
        data: { ...call.data, tokens: { input: 5, output: 4, cacheRead: 6 } },
      }).success,
    );
  });

  it("rejects recordedat on live stream signals", () => {
    const example = targetExamples().find((candidate) =>
      candidate.eventType === "com.veryfront.stream.heartbeat.emitted"
    );
    assert(example);
    assert(
      !safeParseEvent({
        ...eventFor(example),
        recordedat: "2026-10-05T10:00:00Z",
      }).success,
    );
  });

  it("rejects invalid CloudEvents string values on extension attributes", () => {
    const example = targetExamples().find((candidate) =>
      candidate.eventType === "com.veryfront.run.started"
    );
    assert(example);
    for (
      const [name, value] of [
        ["control", "bad\u0001"],
        ["surrogate", "bad\uD800"],
        ["noncharacter", "bad\uFDD0"],
      ]
    ) {
      const result = safeParseEvent({
        ...eventFor(example),
        customtag: value,
      });
      assert(!result.success, `${name} customtag unexpectedly parsed`);
      assertEquals(result.issues[0]?.instancePath, "/customtag");
    }
  });

  it("accepts valid CloudEvents extension attributes and freezes exported schemas", () => {
    const example = targetExamples().find((candidate) =>
      candidate.eventType === "com.veryfront.run.started"
    );
    assert(example);
    assertThrows(
      () => {
        (EVENT_TARGET_ENVELOPE_SCHEMA as { required?: readonly string[] }).required = [];
      },
      TypeError,
    );

    const event = parseEvent({
      ...eventFor(example),
      customtag: true,
    });
    assertEquals("customtag" in event && event.customtag, true);
  });

  it("accepts blank tracestate list members without counting them", () => {
    const example = targetExamples().find((candidate) =>
      candidate.eventType === "com.veryfront.run.started"
    );
    assert(example);
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    assert(
      safeParseEvent({
        ...eventFor(example),
        traceparent,
        tracestate: "a=b,, 	 ,c=d",
      }).success,
    );
    assert(
      safeParseEvent({
        ...eventFor(example),
        traceparent,
        tracestate: `${Array.from({ length: 32 }, (_, index) => `k${index}=v`).join(",")},,`,
      }).success,
    );
    assert(
      !safeParseEvent({
        ...eventFor(example),
        traceparent,
        tracestate: Array.from({ length: 33 }, (_, index) => `k${index}=v`).join(","),
      }).success,
    );
    for (const tracestate of ["a=b,\n,c=d", "a=b,\r,c=d", "a=b,\u00a0,c=d"]) {
      assert(
        !safeParseEvent({
          ...eventFor(example),
          traceparent,
          tracestate,
        }).success,
        `${JSON.stringify(tracestate)} unexpectedly parsed`,
      );
    }
  });

  it("keeps EventRecord discriminated by type for consumers", () => {
    const example = targetExamples().find((candidate) =>
      candidate.eventType === "com.veryfront.stream.closed"
    );
    assert(example);
    const event: EventRecord = parseEvent(eventFor(example));
    assertEquals(event.type, "com.veryfront.stream.closed");
    if (event.type === "com.veryfront.stream.closed") {
      assertEquals(
        event.dataschema,
        "urn:veryfront:run-events:target:payloads:1#/$defs/StreamClosed",
      );
      const reason: string = event.data.reason;
      assertEquals(reason, "completed");
    }
  });

  it("throws with a concise validation error from parseEvent", () => {
    const error = assertThrows(() => parseEvent({}));
    assert(error instanceof TypeError);
    assert(error.message.startsWith("Invalid Agent Events Protocol event"));
  });
});

it("accepts large model input snapshots without changing other pilot event budgets", () => {
  const example = targetExamples().find((value) =>
    value.eventType === "com.veryfront.model-call.input.captured"
  );
  assert(example);
  const key = "é".repeat(8192);
  const input = {
    messages: [],
    parameters: { providerOptions: { arbitrary: { [key]: "x".repeat(6 * 1024 * 1024) } } },
  };
  const event = {
    ...eventFor(example),
    data: { model: { provider: "example", name: "model-a" }, input },
  };
  const parser = createEventParser(createZodAdapter());
  assertEquals<unknown>(parseEvent(event), event);
  assertEquals<unknown>(parser.parseEvent(event), event);
  const ordinaryExample = targetExamples().find((value) =>
    value.eventType === "com.veryfront.message.text.delta.emitted"
  );
  assert(ordinaryExample);
  const ordinary = {
    ...eventFor(ordinaryExample),
    data: { ...ordinaryExample.data, delta: "x".repeat(2 * 1024 * 1024) },
  };
  assertEquals(safeParseEvent(ordinary).success, false);
  assertEquals(parser.safeParseEvent(ordinary).success, false);
});

function modelInputEvent(providerOptions: unknown): Record<string, unknown> {
  const example = targetExamples().find((value) =>
    value.eventType === "com.veryfront.model-call.input.captured"
  );
  assert(example);
  return {
    ...eventFor(example),
    data: {
      model: { provider: "example", name: "model-a" },
      input: { messages: [], parameters: { providerOptions } },
    },
  };
}

/** A conforming adapter whose own key limit is larger than the provider-options bound. */
function lenientKeyAdapter(): SchemaValidator {
  const adapter: SchemaValidator = Object.create(createZodAdapter());
  adapter.compileJsonSchema = <T>() => (value: unknown) => ({
    success: true as const,
    value: structuredClone(value) as T,
  });
  return adapter;
}

function nested(depth: number): Record<string, unknown> {
  let value: Record<string, unknown> = {};
  for (let level = 0; level < depth; level++) value = { a: value };
  return value;
}

it("holds captured provider options to the producer's bounds inside the larger model input budget", () => {
  const parser = createEventParser(createZodAdapter());
  // Root depth 0: a bucket chain reaching depth 64 is the deepest the producer records.
  const deepest = modelInputEvent({ bucket: nested(63) });
  assertEquals<unknown>(parseEvent(deepest), deepest);
  assertEquals<unknown>(parser.parseEvent(deepest), deepest);
  const oversized = [
    modelInputEvent({ bucket: nested(64) }),
    modelInputEvent({ bucket: { value: "x".repeat(8 * 1024 * 1024) } }),
    modelInputEvent({ bucket: { values: Array.from({ length: 65_536 }, () => 0) } }),
  ];
  const keyParser = createEventParser(lenientKeyAdapter());
  const longKey = modelInputEvent({ bucket: { ["k".repeat(16 * 1024 + 1)]: true } });
  const keyResult = keyParser.safeParseEvent(longKey);
  assertEquals(keyResult.success, false);
  if (!keyResult.success) {
    assertEquals(keyResult.issues[0]?.instancePath, "/data/input/parameters/providerOptions");
  }
  const longestKey = modelInputEvent({ bucket: { ["k".repeat(16 * 1024)]: true } });
  assertEquals<unknown>(keyParser.parseEvent(longestKey), longestKey);
  for (const event of oversized) {
    for (const result of [safeParseEvent(event), parser.safeParseEvent(event)]) {
      assertEquals(result.success, false);
      if (!result.success) {
        assertEquals(result.issues[0]?.instancePath, "/data/input/parameters/providerOptions");
      }
    }
  }
});

it("reads an event's type from caller input once, through the validated snapshot", () => {
  const parser = createEventParser(createZodAdapter());
  const event = modelInputEvent({ bucket: {} });
  for (const parse of [safeParseEvent, parser.safeParseEvent]) {
    let typeReads = 0;
    const proxy = new Proxy(event, {
      getOwnPropertyDescriptor(target, key) {
        if (key === "type") typeReads++;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    assertEquals(parse(proxy).success, true);
    assertEquals(typeReads, 1);
  }
});
