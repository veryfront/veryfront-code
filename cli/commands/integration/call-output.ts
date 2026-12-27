import { isRecord, sanitizeLogText } from "#veryfront/utils/logger/core.ts";

function formatText(text: string): string {
  return text.split("\n").map(sanitizeLogText).join("\n");
}

function formatField(name: string, value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  return `${sanitizeLogText(name)}: ${sanitizeLogText(text)}`;
}

function formatRecordRow(record: Record<string, unknown>): string {
  return Object.entries(record).map(([name, value]) => formatField(name, value)).join(", ") || "{}";
}

function formatStructuredContent(content: Record<string, unknown>): string[] {
  // The integration API wraps native strings in { data: string }.
  if (Object.keys(content).length === 1 && typeof content.data === "string") {
    return [formatText(content.data)];
  }
  return Object.entries(content).flatMap(([name, value]) => {
    if (Array.isArray(value) && value.length > 0 && value.every(isRecord)) {
      return [
        `${sanitizeLogText(name)}:`,
        ...value.map((record) => `  ${formatRecordRow(record)}`),
      ];
    }
    return [formatField(name, value)];
  });
}

function formatContentBlock(block: unknown): string {
  if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
    return formatText(block.text);
  }
  return sanitizeLogText(JSON.stringify(block) ?? String(block));
}

export function formatIntegrationCallOutput(outcome: unknown): string {
  if (!isRecord(outcome) || outcome.status !== "success" || !isRecord(outcome.result)) {
    return JSON.stringify(outcome, null, 2);
  }
  const { structuredContent, content } = outcome.result;
  const lines = isRecord(structuredContent) ? formatStructuredContent(structuredContent) : [];
  if (Array.isArray(content)) {
    for (const block of content) lines.push(formatContentBlock(block));
  }
  return lines.length > 0 ? lines.join("\n") : "No result content.";
}
