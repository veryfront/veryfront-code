/**
 * Snippet Text — a retrieved passage as the plain text a reader sees, without
 * the markdown it was stored in ("## Wind Safety Tip" reads "Wind Safety Tip").
 *
 * @module react/components/chat/components/snippet-text
 */

/** A passage's markdown marks taken out, its words and line breaks kept. */
export function snippetText(markdown: string): string {
  return markdown
    // Images and links keep their text.
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    // Headings, quotes and list marks at the start of a line.
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, "")
    // Rules and table pipes.
    .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, "")
    .replace(/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-*:?[ \t]*$/gm, "")
    .replace(/[ \t]*\|[ \t]*/g, " ")
    // Bold, italic, strike and code, at word edges only, so snake_case stays.
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, "$1$2")
    .replace(/(^|[^\w])_(?=\S)([^_\n]*?\S)_(?!\w)/g, "$1$2")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    // One line break between lines, however far apart they were stored.
    .replace(/\n{2,}/g, "\n")
    .trim();
}
