import { isDeepStrictEqual } from "node:util";
import { isRecord, sanitizeLogText } from "veryfront/internal/utils/logger";

function formatText(text: string, indent = ""): string {
  return text.split(/\r?\n/).map(sanitizeLogText).map((line) => line && indent + line).join("\n");
}

function formatField(name: string, value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  return `${sanitizeLogText(name)}: ${sanitizeLogText(text)}`;
}

function formatRecordRow(record: Record<string, unknown>): string {
  return Object.entries(record).map(([name, value]) => formatField(name, value)).join(", ") || "{}";
}

function formatStructuredContent(content: Record<string, unknown>): string[] {
  // The API can attach an ignored-arguments notice to a wrapped native string.
  const entries = Object.entries(content);
  const wrapped = entries.every(([key]) => key === "data" || key === "veryfront_ignored_arguments");
  return entries.flatMap(([name, value]) => {
    if (wrapped && name === "data" && typeof value === "string") return [formatText(value)];
    if (typeof value === "string" && value.includes("\n")) {
      return [`${sanitizeLogText(name)}:`, formatText(value, "  ")];
    }
    if (Array.isArray(value) && value.length > 0 && value.every(isRecord)) {
      return [
        `${sanitizeLogText(name)}:`,
        ...value.map((record) => `  ${formatRecordRow(record)}`),
      ];
    }
    return [formatField(name, value)];
  });
}

function mirrorsStructuredContent(text: string, structured: unknown): boolean {
  if (!isRecord(structured) || !text.trimStart().startsWith("{")) return false;
  try {
    return isDeepStrictEqual(JSON.parse(text), structured);
  } catch {
    return false;
  }
}

function formatContentBlock(block: unknown, structured: unknown): string | undefined {
  if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
    if (mirrorsStructuredContent(block.text, structured)) return undefined;
    return formatText(block.text);
  }
  return sanitizeLogText(JSON.stringify(block) ?? String(block));
}

function formatResultContent(result: Record<string, unknown>, conditionDetail?: string): string[] {
  const { structuredContent, content } = result;
  const lines = isRecord(structuredContent) ? formatStructuredContent(structuredContent) : [];
  if (Array.isArray(content)) {
    for (const block of content) {
      if (
        conditionDetail && isRecord(block) && block.type === "text" &&
        typeof block.text === "string" && sanitizeLogText(block.text).trim() === conditionDetail
      ) continue;
      const line = formatContentBlock(block, structuredContent);
      if (line !== undefined) lines.push(line);
    }
  }
  return lines;
}

export function formatIntegrationCallOutput(outcome: unknown): string {
  if (!isRecord(outcome) || outcome.status !== "success" || !isRecord(outcome.result)) {
    return JSON.stringify(outcome, null, 2);
  }
  const lines = formatResultContent(outcome.result);
  return lines.length > 0 ? lines.join("\n") : "No result content.";
}

export function formatIntegrationCallErrorOutput(
  outcome: unknown,
  message: string,
  nextStep?: string,
): string {
  const lines = [message];
  const result = isRecord(outcome) && isRecord(outcome.result) ? outcome.result : undefined;
  let detail = "";
  if (
    isRecord(outcome) && isRecord(outcome.condition) && typeof outcome.condition.slug === "string"
  ) {
    const slug = sanitizeLogText(outcome.condition.slug);
    // The client projects validated condition identity fields onto the outcome.
    // Optional detail is retained in the native tool metadata.
    const meta = isRecord(result?._meta) ? result._meta : undefined;
    const condition = meta?.condition;
    detail = isRecord(condition) && condition.slug === outcome.condition.slug &&
        typeof condition.detail === "string"
      ? sanitizeLogText(condition.detail).trim()
      : "";
    lines.push(detail ? `${slug}: ${detail}` : slug);
  }
  if (result) lines.push(...formatResultContent(result, detail));
  if (nextStep) lines.push(nextStep);
  return lines.join("\n");
}
