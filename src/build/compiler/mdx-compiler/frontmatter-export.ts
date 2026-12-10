const FRONTMATTER_DECLARATION = /^[ \t]*(?:export[ \t]+)?(?:const|let|var)[ \t]+frontmatter\b/m;
const FRONTMATTER_EXPORT = /^[ \t]*export[ \t]+(?:const|let|var)[ \t]+frontmatter\b/m;

/**
 * Build the statement that exports `frontmatter` from a module that wraps
 * compiled MDX.
 *
 * The content processor declares `frontmatter` itself so MDX body
 * expressions can read it. Export that binding instead of declaring a second
 * one, which would be a duplicate declaration. Declare it only when the
 * compiled code does not.
 */
export function frontmatterExportStatement(
  compiledCode: string,
  frontmatter: Record<string, unknown>,
): string {
  if (!FRONTMATTER_DECLARATION.test(compiledCode)) {
    return `export const frontmatter = ${JSON.stringify(frontmatter, null, 2)};`;
  }
  return FRONTMATTER_EXPORT.test(compiledCode) ? "" : "export { frontmatter };";
}
