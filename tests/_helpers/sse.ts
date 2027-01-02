import fc from "npm:fast-check@4.11.1";

/** Values include both JSON escapes and characters spanning several UTF-8 bytes. */
export const sseCases = fc.record({
  values: fc.array(
    fc.string({ maxLength: 14 }).map((s) => `é${s}🌍\n"`),
    { minLength: 1, maxLength: 4 },
  ),
  eol: fc.constantFrom("\n", "\r\n", "\r"),
  multiline: fc.boolean(),
  terminated: fc.boolean(),
  cuts: fc.array(fc.nat(), { maxLength: 18 }),
});

export function dataLines(value: unknown, multiline: boolean, eol: string): string {
  return JSON.stringify(value, null, multiline ? 1 : undefined).split("\n")
    .map((line) => "data: " + line).join(eol);
}

/** Encode once so cuts can bisect a code point or the CRLF of a field or separator. */
export function byteStream(text: string, cuts: number[]): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  const offsets = new Set(cuts.map((n) => n % (bytes.length + 1)));
  offsets.add(bytes.findIndex((byte) => byte >= 0xc0) + 1);
  offsets.add(bytes.findIndex((byte, i) => byte === 13 && bytes[i + 1] === 10) + 1);
  offsets.add(bytes.length);
  return new ReadableStream({
    start(controller) {
      let start = 0;
      for (const end of [...offsets].sort((a, b) => a - b)) {
        if (end > start) controller.enqueue(bytes.subarray(start, end));
        start = end;
      }
      controller.close();
    },
  });
}
