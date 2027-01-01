import { logger } from "#veryfront/utils";

const apply = Reflect.apply;
const stringIncludes = String.prototype.includes;

function includes(value: string, search: string): boolean {
  return apply(stringIncludes, value, [search]);
}

/** Maximum decoded provider SSE data retained or parsed in one pass. */
export const MAX_PROVIDER_SSE_BUFFER_CODE_UNITS = 8 * 1024 * 1024;

function parseBoundedSseChunk(chunk: string, maximumCodeUnits: number): {
  events: Array<unknown | "[DONE]">;
  remainder: string;
} {
  if (typeof chunk !== "string") {
    throw new TypeError("Provider SSE chunk must be a string");
  }
  if (chunk.length > maximumCodeUnits) {
    throw new RangeError(
      `Provider SSE buffer exceeded ${maximumCodeUnits} code units`,
    );
  }
  return parseSseBlocks(chunk);
}

/**
 * Parse a bounded provider SSE buffer.
 *
 * CR, LF, and CRLF framing are accepted. Malformed JSON and buffers above the
 * fixed retention limit fail closed rather than being silently discarded.
 */
export function parseSseChunk(chunk: string): {
  events: Array<unknown | "[DONE]">;
  remainder: string;
} {
  return parseBoundedSseChunk(chunk, MAX_PROVIDER_SSE_BUFFER_CODE_UNITS);
}

/**
 * Parse the final unterminated SSE block without making the synthetic frame
 * delimiter count against the caller-visible retention boundary.
 */
export function parseFinalSseChunk(chunk: string): {
  events: Array<unknown | "[DONE]">;
  remainder: string;
} {
  if (typeof chunk !== "string") {
    throw new TypeError("Provider SSE chunk must be a string");
  }
  if (chunk.length > MAX_PROVIDER_SSE_BUFFER_CODE_UNITS) {
    throw new RangeError(
      `Provider SSE buffer exceeded ${MAX_PROVIDER_SSE_BUFFER_CODE_UNITS} code units`,
    );
  }
  return parseBoundedSseChunk(
    `${chunk}\n\n`,
    MAX_PROVIDER_SSE_BUFFER_CODE_UNITS + 2,
  );
}

function* memberNames(payload: string) {
  for (let start = payload.indexOf('"'); start !== -1;) {
    let end = start + 1;
    while (end < payload.length && payload[end] !== '"') {
      end += payload[end] === "\\" ? 2 : 1;
    }
    if (end >= payload.length) throw new SyntaxError("Unterminated JSON string");
    let next = end + 1;
    while (next < payload.length && /[ \t\r\n]/.test(payload[next]!)) next++;
    if (payload[next] === ":") yield { start, end: end + 1 };
    start = payload.indexOf('"', next);
  }
}

function restoreObjectKeys(record: Record<string, unknown>, names: Map<string, string>) {
  const entries = Object.entries(record);
  for (const [key] of entries) delete record[key];
  for (const [key, child] of entries) {
    Object.defineProperty(record, names.get(key) ?? key, {
      value: child,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
}

// Avoid a recursive reviver so deep events retain the native parser's depth range.
function restoreMemberNames(root: unknown, names: Map<string, string>): unknown {
  const pending: object[] = [];
  function visit(value: unknown) {
    if (value && typeof value === "object") pending.push(value);
  }
  visit(root);
  while (pending.length) {
    const value = pending.pop()!;
    if (Array.isArray(value)) {
      for (const child of value) visit(child);
      continue;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    for (const key of keys) visit(record[key]);
    if (keys.some((key) => names.has(key))) restoreObjectKeys(record, names);
  }
  return root;
}

// V8 can reuse a previous object's backslash key for an escaped quote at the
// same position. Decode escaped names as standalone strings and substitute a
// reversible spelling without JSON escapes. Equal names keep the same spelling
// so JSON.parse still applies its normal last-value rule for duplicates.
function parseEventJson(payload: string): unknown {
  if (!includes(payload, "\\")) return JSON.parse(payload);
  const names = new Map<string, string>();
  const parts: string[] = [];
  let from = 0;
  for (const { start, end } of memberNames(payload)) {
    const raw = payload.slice(start, end);
    if (!includes(raw, "\\") && !includes(raw, "~")) continue;
    const key: string = JSON.parse(raw);
    const token = JSON.stringify(key).slice(1, -1)
      .replaceAll("~", "~~").replaceAll("\\", "~b").replaceAll('"', "~q");
    if (token !== key) names.set(token, key);
    parts.push(payload.slice(from, start), `"${token}"`);
    from = end;
  }
  if (!from) return JSON.parse(payload);
  parts.push(payload.slice(from));
  const result: unknown = JSON.parse(parts.join(""));
  return names.size ? restoreMemberNames(result, names) : result;
}

function parseSseBlocks(chunk: string): {
  events: Array<unknown | "[DONE]">;
  remainder: string;
} {
  // An event ends at a blank line: two line endings in a row. A CR counts as
  // a line ending of its own only when no LF follows it, so a single CRLF is
  // never read as CR plus LF (a blank line) and split one event in two.
  const blocks = chunk.split(/(?:\r\n|\r(?!\n)|\n)(?:\r\n|\r(?!\n)|\n)/);
  const remainder = blocks.pop() ?? "";
  if (remainder.length > MAX_PROVIDER_SSE_BUFFER_CODE_UNITS) {
    throw new RangeError(
      `Provider SSE remainder exceeded ${MAX_PROVIDER_SSE_BUFFER_CODE_UNITS} code units`,
    );
  }
  const events = blocks.flatMap((block) => {
    const dataLines = block.split(/\r\n|\r|\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart());

    if (!dataLines.length) {
      return [];
    }

    const payload = dataLines.join("\n").trim();
    if (payload === "[DONE]") {
      return ["[DONE]" as const];
    }

    try {
      return [parseEventJson(payload)];
    } catch (error) {
      logger.debug("Rejected malformed SSE event", {
        errorName: error instanceof Error ? error.name : typeof error,
        payloadLength: payload.length,
      });
      // Native JSON parse errors can embed the rejected payload in their
      // message. Do not retain that error as a public cause.
      throw new SyntaxError("Provider SSE event contained malformed JSON");
    }
  });

  return { events, remainder };
}
