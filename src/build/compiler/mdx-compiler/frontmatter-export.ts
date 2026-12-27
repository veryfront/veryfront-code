import type { ContentProcessingResult } from "#veryfront/extensions/content/index.ts";

/** How compiled MDX binds `frontmatter`, as the content processor reports it. */
export type FrontmatterBinding = ContentProcessingResult["frontmatterBinding"];

/**
 * Build the statement that exports `frontmatter` from a module that wraps
 * compiled MDX.
 *
 * The content processor declares `frontmatter` itself so MDX body
 * expressions can read it, and reports that binding from the parsed module.
 * Export that binding instead of declaring a second one, which would be a
 * duplicate declaration. Declare it only when the processor reports no
 * binding.
 */
export function frontmatterExportStatement(
  binding: FrontmatterBinding,
  frontmatter: Record<string, unknown>,
): string {
  if (binding === "exported") return "";
  if (binding === "local") return "export { frontmatter };";
  return `export const frontmatter = ${JSON.stringify(frontmatter, null, 2)};`;
}
