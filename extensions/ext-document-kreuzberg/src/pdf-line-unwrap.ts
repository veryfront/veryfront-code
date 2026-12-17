/**
 * Whitespace-only line unwrap for extracted PDF text.
 *
 * PDF text layers keep every visual line break, so one paragraph comes back
 * as several short lines. Both extraction paths (native Kreuzberg and PDFium)
 * return one line per visual line and no blank line between paragraphs, so a
 * soft wrap is recognised by both lines: the line before it runs close to the
 * widest line of the text (a wrapped line fills the column, while table rows,
 * list entries and short labels do not), and the line after it starts with a
 * lowercase letter, which a new paragraph, heading or footnote rarely does.
 *
 * The unwrap only replaces the line break of a soft wrap, and the spaces or
 * tabs around it, with one space. It never adds, removes or moves any other
 * character: digits such as footnote markers stay where they were extracted,
 * and a line that ends with a hyphen keeps its line break.
 *
 * @module extensions/ext-document-kreuzberg/pdf-line-unwrap
 */

/** A generated page marker, a heading, a table row or another HTML comment. */
const STRUCTURAL_LINE = /^(?:<!--|#{1,6}\s|\|)/;

/** A list item numbered with a lowercase letter or roman numeral: `a) ...`, `xviii. ...`. */
const LOWERCASE_LIST_ITEM = /^(?:[a-z]|[ivxlcdm]+)[.)]\s/;

/** A wrapped line fills at least this share of the widest line's width. */
const WRAPPED_LINE_MIN_WIDTH_RATIO = 0.6;

const STARTS_LOWERCASE = /^\p{Ll}/u;

/** True when the break between `previous` and `next` wraps one paragraph. */
function isSoftLineBreak(previous: string, next: string, minWrappedWidth: number): boolean {
  const before = previous.trim();
  const after = next.trimStart();
  if (!before || before.length < minWrappedWidth || !STARTS_LOWERCASE.test(after)) return false;
  if (before.endsWith("-") || STRUCTURAL_LINE.test(before)) return false;
  return !LOWERCASE_LIST_ITEM.test(after);
}

/**
 * Joins the soft line breaks inside paragraphs of extracted PDF text with a
 * single space. Blank lines, page markers, headings, list items, table rows,
 * hyphenated line ends and every non-whitespace character are kept.
 */
export function unwrapPdfSoftLineBreaks(text: string): string {
  const lines = text.split("\n");
  let widest = 0;
  for (const line of lines) widest = Math.max(widest, line.trim().length);
  const minWrappedWidth = widest * WRAPPED_LINE_MIN_WIDTH_RATIO;
  const parts: string[] = [lines[0] ?? ""];
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (isSoftLineBreak(lines[index - 1]!, line, minWrappedWidth)) {
      // Trim only the line before the break (it may end in "\r"), never the
      // text joined so far, so a long paragraph costs linear time.
      parts[parts.length - 1] = parts.at(-1)!.trimEnd();
      parts.push(" ", line.trimStart());
    } else {
      parts.push("\n", line);
    }
  }
  return parts.join("");
}
