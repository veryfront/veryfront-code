/**
 * Human-readable labels for the built-in metrics.
 *
 * A metric summary is keyed by its factory name, and a bare `agent.calledTool` does not tell a
 * reader which tool the eval actually asserted on. Each label is built from the metric name plus
 * the config its factory captured, so the parameter that makes the assertion specific travels with
 * the result into reports and CLI output.
 *
 * A label names the check, not its outcome: the same label travels on passed and failed results.
 * The verdict carries the outcome, and the explanation says why a check failed.
 *
 * @module
 */

/** Longest metric parameter rendered inline before it is elided. Keeps CLI lines from wrapping. */
const MAX_PARAM_LENGTH = 40;

// Null-prototype: a metric named `toString` or `constructor` must miss the table, not inherit a
// function off `Object.prototype` and hand it back as a label.
const STATIC_LABELS: Record<string, string> = Object.assign(Object.create(null), {
  "answer.exactMatch": "Answer matches the reference exactly",
  "answer.jsonMatch": "Answer matches the expected JSON",
  "answer.groundedness": "Answer is grounded in its sources",
  "agent.noFailedTools": "Agent has no failed tool calls",
  "knowledge.citationPrecision": "Knowledge citation precision",
  "knowledge.citationRecall": "Knowledge citation recall",
  "ops.tokens": "Token usage within budget",
  "judge.rubric": "LLM as a judge",
});

function readString(config: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = config?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readNumber(config: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = config?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Render a parameter on one line of bounded length. */
export function elide(value: string): string {
  const line = value.replace(/[\s\p{Cc}]+/gu, " ").trim();
  // Count code points, so the cut never splits a surrogate pair. The slice holds enough of them.
  const characters = Array.from(line.slice(0, 2 * (MAX_PARAM_LENGTH + 1)));
  return characters.length <= MAX_PARAM_LENGTH
    ? line
    : `${characters.slice(0, MAX_PARAM_LENGTH - 1).join("")}…`;
}

/** Longest list of names rendered inline before the rest are counted. */
const MAX_LISTED_NAMES = 3;

/** Quote the distinct names in a list, up to a limit, on one line. */
export function quoteNames(names: string[]): string {
  const distinct = [...new Set(names)];
  const listed = distinct.slice(0, MAX_LISTED_NAMES).map((name) => `"${elide(name)}"`).join(", ");
  const hidden = distinct.length - MAX_LISTED_NAMES;
  return hidden > 0 ? `${listed} and ${hidden} more` : listed;
}

/**
 * Describe a metric in prose. Returns `undefined` for names with no known phrasing so callers can
 * fall back to the raw metric name rather than print a worse guess.
 */
export function formatEvalMetricLabel(
  name: string,
  config?: Record<string, unknown>,
): string | undefined {
  switch (name) {
    case "answer.contains": {
      const text = readString(config, "text");
      return text ? `Answer contains "${elide(text)}"` : "Answer contains the expected text";
    }
    case "answer.regex": {
      const pattern = readString(config, "pattern");
      return pattern
        ? `Answer matches pattern ${elide(pattern)}`
        : "Answer matches the expected pattern";
    }
    case "agent.calledTool": {
      const tool = readString(config, "tool");
      return tool ? `Agent calls tool "${elide(tool)}"` : "Agent calls the expected tool";
    }
    case "agent.notCalledTool": {
      const tool = readString(config, "tool");
      return tool
        ? `Agent does not call tool "${elide(tool)}"`
        : "Agent does not call the excluded tool";
    }
    case "agent.toolCallCount": {
      const tool = readString(config, "tool");
      return tool
        ? `Call count for tool "${elide(tool)}" within range`
        : "Tool call count within range";
    }
    case "knowledge.recallAtK": {
      const k = readNumber(config, "k");
      return k === undefined ? "Knowledge recall" : `Knowledge recall@${k}`;
    }
    case "knowledge.precisionAtK": {
      const k = readNumber(config, "k");
      return k === undefined ? "Knowledge precision" : `Knowledge precision@${k}`;
    }
    case "knowledge.mrr": {
      const k = readNumber(config, "k");
      return k === undefined ? "Knowledge MRR" : `Knowledge MRR@${k}`;
    }
    case "ops.latency": {
      const maxMs = readNumber(config, "maxMs");
      return maxMs === undefined ? "Latency within budget" : `Latency within ${maxMs}ms`;
    }
    case "ops.cost": {
      const maxCredits = readNumber(config, "maxCredits");
      return maxCredits === undefined ? "Cost within budget" : `Cost within ${maxCredits} credits`;
    }
    default:
      return STATIC_LABELS[name];
  }
}
