import type { MDXFrontmatter } from "./types.ts";
import { frontmatterExportStatement } from "./frontmatter-export.ts";

export function generateModuleCode(frontmatter: MDXFrontmatter, mdxCode: string): string {
  const { title = "", description = "", layout = true } = frontmatter;

  return `
// Auto-generated MDX module with frontmatter
${frontmatterExportStatement(mdxCode, frontmatter)}
export const title = ${JSON.stringify(title)};
export const description = ${JSON.stringify(description)};
export const layout = ${JSON.stringify(layout)};

// Include the compiled MDX code as-is
${mdxCode}
`;
}
