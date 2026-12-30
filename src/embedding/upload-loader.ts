import { tryResolve } from "#veryfront/extensions/contracts.ts";
import type { DocumentExtractor } from "#veryfront/extensions/compat/native-services.ts";
import { INITIALIZATION_ERROR } from "#veryfront/errors";
import { utf8ByteLength } from "#veryfront/utils/utf8-byte-length.ts";

export class UploadTextTooLarge extends Error {}

/**
 * Extracts embedding-ready text or Markdown from upload formats.
 *
 * Text and CSV are handled inline (CSV uses a RAG-optimized format that
 * denormalizes headers into every row). All other formats (PDF, DOCX, XLSX,
 * PPTX, HTML, RTF, EPUB, etc.) are delegated to the `DocumentExtractor`
 * extension contract, which owns kreuzberg, Markdown extraction, and Worker
 * isolation on Deno.
 *
 * @example
 * ```ts
 * const markdown = await loadUpload(buffer, "application/pdf");
 * ```
 */
export async function loadUpload(buffer: ArrayBuffer, mimeType: string): Promise<string> {
  return await extractUploadText(buffer, mimeType, Infinity);
}

export async function extractUploadText(
  buffer: ArrayBuffer,
  mimeType: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const text = await extractText(buffer, mimeType, maxBytes, signal);
  signal?.throwIfAborted();
  if (maxBytes !== Infinity && utf8ByteLength(text, maxBytes) > maxBytes) {
    throw new UploadTextTooLarge();
  }
  return text;
}

async function extractText(
  buffer: ArrayBuffer,
  mimeType: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  // CSV gets RAG-optimized formatting (headers denormalized into every row)
  if (mimeType === "text/csv" || mimeType === "application/csv") {
    return extractCSV(buffer, maxBytes);
  }

  // Plain text and markdown, no extraction needed.
  if (
    mimeType === "text/plain" ||
    mimeType === "text/markdown" ||
    mimeType === "text/mdx"
  ) {
    return new TextDecoder().decode(buffer);
  }

  // Everything else (PDF, DOCX, XLSX, PPTX, HTML, XML, etc.) uses DocumentExtractor.
  // Synchronous registry check so the missing-extension error surfaces
  // directly from `loadUpload()` rather than through a spawned Worker.
  const extractor = tryResolve<DocumentExtractor>("DocumentExtractor");
  if (!extractor?.extractInWorker) {
    throw INITIALIZATION_ERROR.create({
      detail: "Document extraction requires a DocumentExtractor extension. " +
        "Install @veryfront/ext-document-kreuzberg and add it to your extensions configuration.",
    });
  }
  return extractor.extractInWorker(buffer, mimeType, { signal });
}

function extractCSV(buffer: ArrayBuffer, maxBytes: number): string {
  const text = new TextDecoder().decode(buffer);
  const lines = text.split("\n").filter((line) => line.trim());
  if (lines.length < 2) return text;

  const headers = parseCSVLine(lines[0] ?? "");
  let remaining = maxBytes;
  const rows = lines.slice(1).map((line, index) => {
    const values = parseCSVLine(line);
    const row = headers
      .map((header, i) => `${header}: ${values[i] ?? ""}`)
      .join(", ");
    // Repeated headers can expand a small source into many large rows.
    if (index > 0) remaining--;
    if (remaining < 0) throw new UploadTextTooLarge();
    remaining -= utf8ByteLength(row, remaining);
    if (remaining < 0) throw new UploadTextTooLarge();
    return row;
  });

  return rows.join("\n");
}

function parseCSVLine(line: string): string[] {
  const values: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (char === '"') {
      // RFC 4180: doubled quote inside a quoted field is a literal quote
      if (inQuotes && i + 1 < line.length && line[i + 1] === '"') {
        current += '"';
        i++; // skip the second quote
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === "," && !inQuotes) {
      values.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  values.push(current.trim());
  return values;
}
