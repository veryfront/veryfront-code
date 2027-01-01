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

function isCanonicalRelativePath(path: string): boolean {
  if (
    path.length > MAX_KNOWLEDGE_PATH_LENGTH ||
    path.trim() !== path ||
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

function frontmatterLines(lines: readonly string[]): readonly string[] | null {
  if (lines[0]?.trim() !== "---") return null;
  const close = lines.indexOf("---", 1);
  return close < 0 ? null : lines.slice(1, close);
}

function cleanUploadName(value: string): string {
  // Studio names uploads <timestamp>-<nonce>_<filename>.
  return value.trim().replace(/^(?:\d{13}-[a-z0-9]{6}_)+/i, "");
}

function isPublicTitle(display: string, uploadId?: string): boolean {
  return Boolean(display) &&
    !/knowledge[/\\]|https?:\/\/|veryfront\.(?:org|com)\//i.test(display) &&
    !(uploadId && display.includes(uploadId)) &&
    !/\b[0-7][0-9A-HJKMNP-TV-Z]{25}\b/i.test(display);
}

/** Format an explicit title for both citation paths. Only file reads can supply a heading. */
export function knowledgeCitationTitle(
  title: string,
  source?: string,
  uploadId?: string,
): string {
  const name = cleanUploadName(title);
  const filename = cleanUploadName(source ?? "");
  // Ingest appends a part number to the title of each split file. Only
  // recognize it when the original filename confirms the document name.
  const stem = filename.replace(/\.[a-z0-9]+$/i, "");
  const matches = stem === name || stem === name.replace(/ \(part [1-9]\d* of [1-9]\d*\)$/, "");
  const display = filename && matches && !/[/\\]/.test(filename) ? filename : name;
  return isPublicTitle(display, uploadId) ? display : "Document";
}

function readableKnowledgeStem(filename: string): string | null {
  // Legacy ingest flattens the Studio batch directory into the file name.
  // Slugging also turns the upload prefix's trailing underscore into a hyphen.
  const stem = filename.trim()
    .replace(/\.[a-z0-9]+$/i, "")
    .replace(/-source-(?:[a-f0-9]{16}|[a-f0-9]{64})$/i, "")
    .replace(/^knowledge-ingest-\d{17}-[a-f0-9]{8}-/i, "")
    .replace(/^(?:\d{13}-[a-z0-9]{6}(?:[-_]|$))+/i, "");
  if (/^knowledge-ingest-\d/i.test(stem)) return null;
  if (/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i.test(stem)) return null;
  return stem;
}

/** Use only the file stem, keeping directories and opaque upload names out of citations. */
export function knowledgeFilenameTitle(path: string, uploadId?: string): string | null {
  if (!isCanonicalRelativePath(path)) return null;
  const filename = path.slice(path.lastIndexOf("/") + 1);
  const stem = readableKnowledgeStem(decodeURIComponent(filename));
  if (!stem || (uploadId && stem.includes(uploadId))) return null;
  const words = stem.replace(/[-_\s]+/gu, " ").trim();
  if (/\b[a-f0-9]{16,}\b/i.test(words)) return null;
  const title = words.charAt(0).toUpperCase() + words.slice(1);
  return isPublicTitle(title, uploadId) ? title : null;
}

/** The document's title: its frontmatter `title`, else its first top-level heading. */
function readDocumentTitle(content: string): string | null {
  const lines = content.split("\n").map((line) => line.trimEnd());
  const frontmatter = frontmatterLines(lines);
  const field = (key: string) => {
    const line = frontmatter?.find((line) => line.startsWith(key + ":"));
    return line && unquote(line.slice(key.length + 1));
  };
  const body = frontmatter ? lines.slice(frontmatter.length + 2) : lines;
  const title = field("title") || body.find((line) => line.startsWith("# "))?.slice(2).trim();
  return title ? knowledgeCitationTitle(title, field("source"), field("source_upload_id")) : null;
}

/** Opaque citation id for a knowledge document: stable for one path, never the path itself. */
export function knowledgeDocumentSourceId(path: string): string {
  return "kd_" + fnv1aHash("a:" + path) + fnv1aHash("b:" + path);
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
    !path.startsWith(KNOWLEDGE_PATH_PREFIX) || !isCanonicalRelativePath(path) ||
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
