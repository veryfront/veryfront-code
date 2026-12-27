import type { MDXFrontmatter } from "./types.ts";
import { type FrontmatterBinding, frontmatterExportStatement } from "./frontmatter-export.ts";

/**
 * Wrap compiled MDX in a module that exports its frontmatter. Pass the
 * `frontmatterBinding` the content processor reported for `mdxCode`.
 */
export function generateModuleCode(
  frontmatter: MDXFrontmatter,
  mdxCode: string,
  frontmatterBinding?: FrontmatterBinding,
): string {
  const { title = "", description = "", layout = true } = frontmatter;

  return `
// Auto-generated MDX module with frontmatter
${frontmatterExportStatement(frontmatterBinding, frontmatter)}
export const title = ${JSON.stringify(title)};
export const description = ${JSON.stringify(description)};
export const layout = ${JSON.stringify(layout)};

// Include the compiled MDX code as-is
${mdxCode}
`;
}
