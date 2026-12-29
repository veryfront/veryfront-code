/**
 * Snippet Text — a retrieved passage as the plain text a reader sees, without
 * the markdown it was stored in ("## Wind Safety Tip" reads "Wind Safety Tip").
 * Code keeps every character: only its backticks and fences go.
 *
 * @module react/components/chat/components/snippet-text
 */

const FENCE = /^[ \t]*(?:```|~~~)/;
const RULE = /^[ \t]*(?:[-*_][ \t]*){3,}$/;
const TABLE_DIVIDER = /^[ \t|:-]*-{3,}[ \t|:-]*$/;
const TABLE_ROW = /^[ \t]*\|.*\|[ \t]*$/;
const CODE_SPAN = /(`[^`\n]+`)/;

/** A passage's markdown marks taken out, its words and line breaks kept. */
export function snippetText(markdown: string): string {
  const lines: string[] = [];
  let inFence = false;
  for (const line of markdown.split("\n")) {
    if (FENCE.test(line)) {
      inFence = !inFence;
      continue;
    }
    lines.push(inFence ? line : plainLine(line));
  }
  return lines
    .map((line) => line.trim())
    .join("\n")
    // One line break between lines, however far apart they were stored.
    .replace(/\n{2,}/g, "\n")
    .trim();
}

/** One line of prose: its block marks dropped, its inline marks dropped outside code. */
function plainLine(line: string): string {
  if (RULE.test(line) || TABLE_DIVIDER.test(line)) return "";
  const isTableRow = TABLE_ROW.test(line);
  const text = line
    .replace(/^[ \t]*#{1,6}[ \t]+/, "")
    .replace(/^[ \t]*>[ \t]?/, "")
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/, "");
  return text
    .split(CODE_SPAN)
    .map((part, index) => index % 2 === 1 ? part.slice(1, -1) : plainInline(part, isTableRow))
    .join("");
}

/** Prose outside code: links, emphasis and, in a table row, its cell pipes. */
function plainInline(text: string, isTableRow: boolean): string {
  const plain = text
    // Images and links keep their text.
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    // Bold, italic and strike, at word edges only, so snake_case stays.
    .replace(/(\*\*|__)(?=\S)(.*?\S)\1/g, "$2")
    .replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?![\w*])/g, "$1$2")
    .replace(/(^|[^\w])_(?=\S)([^_]*?\S)_(?!\w)/g, "$1$2")
    .replace(/~~(?=\S)(.*?\S)~~/g, "$1");
  return isTableRow ? plain.replace(/[ \t]*\|[ \t]*/g, " ") : plain;
}
