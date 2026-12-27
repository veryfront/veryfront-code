import { resolve as resolveContract } from "#veryfront/extensions/contracts.ts";
import type { ContentProcessor } from "#veryfront/extensions/content/index.ts";
import type { CompileOptions, MDXFrontmatter } from "./types.ts";
import type { FrontmatterBinding } from "./frontmatter-export.ts";

interface ProcessedMDX {
  code: string;
  imports: string[];
  frontmatterBinding: FrontmatterBinding;
}

/**
 * Compile an MDX body whose YAML block and export constants were already
 * removed. Pass the removed values as `frontmatter` so the compiled body can
 * read them through its `frontmatter` binding.
 */
export async function compileMDX(
  content: string,
  options: CompileOptions,
  frontmatter?: MDXFrontmatter,
): Promise<ProcessedMDX> {
  const processor = resolveContract<ContentProcessor>("ContentProcessor");
  const compiled = await processor.compileMdx({
    projectDir: options.projectDir,
    content,
    frontmatter,
    mode: options.mode,
    target: "server",
  });

  return {
    code: compiled.compiledCode,
    imports: extractImports(compiled.compiledCode),
    frontmatterBinding: compiled.frontmatterBinding,
  };
}

function extractImports(code: string): string[] {
  const imports: string[] = [];
  const importRegex = /import\s+(?:(?:\{[^}]*\}|\*\s+as\s+\w+|\w+)\s+from\s+)?['"]([^'"]+)['"]/g;

  for (const match of code.matchAll(importRegex)) {
    const specifier = match[1];
    if (specifier) imports.push(specifier);
  }

  return imports;
}
