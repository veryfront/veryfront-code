import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { __resetLoggerConfigForTests, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import { MAX_PROVIDER_SSE_BUFFER_CODE_UNITS, parseSseChunk } from "./provider-sse.ts";

function captureThrownError(
  fn: () => unknown,
  expectedType?: typeof Error,
  messageIncludes?: string,
): Error {
  try {
    fn();
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const actualName = error.name;
    if (expectedType && !(error instanceof expectedType)) {
      throw new Error(`Expected ${expectedType.name}, received ${actualName}`);
    }
    if (messageIncludes && !error.message.includes(messageIncludes)) {
      throw new Error(`Expected error message to include ${messageIncludes}`);
    }
    return error;
  }
  throw new Error("Expected function to throw");
}

describe("provider/runtime-loader/provider-sse", () => {
  it("rejects malformed events without logging provider payload content", () => {
    const originalDebug = console.debug;
    const secret = "private-model-output";
    const payload = `{"text":"${secret}"`;
    let output = "";
    console.debug = (message: string) => {
      output = message;
    };
    const originalFormat = Deno.env.get("LOG_FORMAT");
    const originalLevel = Deno.env.get("LOG_LEVEL");
    Deno.env.set("LOG_FORMAT", "json");
    Deno.env.set("LOG_LEVEL", "DEBUG");
    __resetLoggerConfigForTests();

    try {
      const error = captureThrownError(
        () => parseSseChunk(`data: ${payload}\n\n`),
        SyntaxError,
        "contained malformed JSON",
      );
      assertEquals(error.message.includes(secret), false);
      assertEquals(error.cause, undefined);
    } finally {
      console.debug = originalDebug;
      if (originalFormat === undefined) Deno.env.delete("LOG_FORMAT");
      else Deno.env.set("LOG_FORMAT", originalFormat);
      if (originalLevel === undefined) Deno.env.delete("LOG_LEVEL");
      else Deno.env.set("LOG_LEVEL", originalLevel);
      __resetLoggerConfigForTests();
    }

    assertEquals(output.includes(secret), false);
    const entry = JSON.parse(output) as LogEntry;
    assertEquals(entry.context?.payloadLength, payload.length);
    assertEquals("payload" in (entry.context ?? {}), false);
  });

  it("parses SSE events framed with CR-only line endings", () => {
    assertEquals(parseSseChunk('data: {"ok":true}\r\r'), {
      events: [{ ok: true }],
      remainder: "",
    });
  });

  it("keeps escaped quote and backslash keys distinct across consecutive events", () => {
    const events = [{ "": "", "\\": 1 }, { "": "", '"': 2 }];
    const stream = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
    assertEquals(parseSseChunk(stream).events, events);
  });

  it("preserves nested names, literal prototype keys and the last duplicate value", () => {
    const payload = '{"0":[{"\\\\":1,"\\"":2,"__proto__":3,"\\u0061":4,"a":5}]}';
    assertEquals(parseSseChunk("data: " + payload + "\n\n").events, [
      { "0": [{ "\\": 1, '"': 2, ["__proto__"]: 3, a: 5 }] },
    ]);
  });

  it("keeps literal aliases and marker-like names in insertion order", () => {
    const payload = '{"a":1,"~0":2,"\\u0061":3,"~~0":4,"a":5,"\\u007e0":6}';
    const result = parseSseChunk("data: " + payload + "\n\n").events;
    assertEquals(JSON.stringify(result), '[{"a":5,"~0":6,"~~0":4}]');
  });

  it("separates escaped controls and quotes from their literal spellings", () => {
    const event = { "\0": 1, "~00": 2, '"': 3, "~22": 4, "\\": 5, "~5c": 6, nested: { ok: true } };
    assertEquals(parseSseChunk("data: " + JSON.stringify(event) + "\n\n").events, [event]);
    assertEquals(parseSseChunk('data: {"\\u0061" : "b"}\n\n').events, [{ a: "b" }]);
  });

  it("handles escaped names under deep arrays without recursive traversal", () => {
    const payload = "[".repeat(10_000) + '{"\\"":1}' + "]".repeat(10_000);
    let value = parseSseChunk("data: " + payload + "\n\n").events[0];
    while (Array.isArray(value)) value = value[0];
    assertEquals(value, { '"': 1 });
  });

  it("refuses malformed escaped keys and incomplete strings", () => {
    for (const payload of ['{"\\q":1}', '{"a":"\\', '{"\\t":1,}']) {
      assertThrows(() => parseSseChunk("data: " + payload + "\n\n"), SyntaxError, "malformed JSON");
    }
  });

  it("bounds delimiter-free provider SSE data", () => {
    assertThrows(
      () => parseSseChunk("x".repeat(MAX_PROVIDER_SSE_BUFFER_CODE_UNITS + 1)),
      RangeError,
      "buffer exceeded",
    );
  });

  // Found by provider-sse.property.test.ts: a single CRLF was read as CR plus
  // LF, a blank line, which cut a multi-line data field in two.
  it("keeps a data field continued over CRLF lines in one event", () => {
    assertEquals(parseSseChunk('data: {\r\ndata: "a": 1\r\ndata: }\r\n\r\n'), {
      events: [{ a: 1 }],
      remainder: "",
    });
  });
});
