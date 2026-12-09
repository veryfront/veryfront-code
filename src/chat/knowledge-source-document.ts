import type { ChatMessageMetadata, ChatUiMessageChunk } from "./protocol.ts";
import { lookup as lookupMediaType } from "#veryfront/platform/compat/media-types.ts";
import { fnv1aHash } from "#veryfront/utils/hash-utils.ts";

const GET_FILE_TOOL_NAMES: ReadonlySet<string> = new Set(["get_file", "veryfront__get_file"]);
const KNOWLEDGE_PATH_PREFIX = "knowledge/";
const MAX_KNOWLEDGE_PATH_LENGTH = 4_096;

type SourceDocumentChunk = Extract<
  ChatUiMessageChunk<ChatMessageMetadata>,
  { type: "source-document" }
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveStructuredOutput(output: unknown): Record<string, unknown> | null {
  if (!isRecord(output)) {
    return null;
  }

  if (isRecord(output.structuredContent)) {
    return output.structuredContent;
  }

  if (isRecord(output.structured_content)) {
    return output.structured_content;
  }

  return output;
}

function containsControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit <= 0x1f || codeUnit === 0x7f) {
      return true;
    }
  }
  return false;
}

function isCanonicalKnowledgePath(path: string): boolean {
  if (
    path.length <= KNOWLEDGE_PATH_PREFIX.length ||
    path.length > MAX_KNOWLEDGE_PATH_LENGTH ||
    path.trim() !== path ||
    !path.startsWith(KNOWLEDGE_PATH_PREFIX) ||
    path.includes("\\") ||
    containsControlCharacter(path)
  ) {
    return false;
  }

  for (const segment of path.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return false;
    }

    try {
      const decoded = decodeURIComponent(segment);
      if (
        decoded === "." ||
        decoded === ".." ||
        decoded.includes("/") ||
        decoded.includes("\\") ||
        containsControlCharacter(decoded)
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }

  return true;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  const quote = trimmed[0];
  return (quote === '"' || quote === "'") && trimmed.endsWith(quote) && trimmed.length >= 2
    ? trimmed.slice(1, -1).trim()
    : trimmed;
}

/** The document's title: its frontmatter `title`, else its first top-level heading. */
function readDocumentTitle(content: string): string | null {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content);
  if (frontmatter) {
    for (const line of frontmatter[1]!.split(/\r?\n/u)) {
      const field = /^title:\s*(.+)$/u.exec(line);
      const title = field ? unquote(field[1]!) : "";
      if (title.length > 0) return title;
    }
  }
  const body = frontmatter ? content.slice(frontmatter[0].length) : content;
  const heading = /^#[ \t]+(.+?)[ \t#]*$/mu.exec(body);
  const title = heading?.[1]?.trim() ?? "";
  return title.length > 0 ? title : null;
}

/** Opaque citation id for a knowledge document: stable for one path, never the path itself. */
export function knowledgeDocumentSourceId(path: string): string {
  return `kd_${fnv1aHash(`a:${path}`)}${fnv1aHash(`b:${path}`)}`;
}

/**
 * Derive a citation from a successful project knowledge file read. The citation
 * names the document by its title and an opaque id, never by its knowledge path.
 */
export function deriveKnowledgeSourceDocumentChunk(input: {
  toolName: string | undefined;
  output: unknown;
}): SourceDocumentChunk | null {
  if (!input.toolName || !GET_FILE_TOOL_NAMES.has(input.toolName)) {
    return null;
  }

  const output = resolveStructuredOutput(input.output);
  const path = output?.path;
  const content = output?.content;
  if (
    typeof path !== "string" ||
    !isCanonicalKnowledgePath(path) ||
    typeof content !== "string"
  ) {
    return null;
  }

  const title = readDocumentTitle(content);
  if (!title) {
    return null;
  }

  return {
    type: "source-document",
    sourceId: knowledgeDocumentSourceId(path),
    mediaType: lookupMediaType(path) ?? "text/plain",
    title,
  };
}
