import { dirname, resolve } from "#veryfront/compat/path";
import { RENDER_ERROR } from "#veryfront/errors";
import { replaceSpecifiers } from "#veryfront/transforms/esm/lexer.ts";
import { frameworkSourceKeyOf } from "#veryfront/transforms/mdx/esm-module-loader/resolution/module-path.ts";
import { assertContainedProjectAliasPath } from "#veryfront/transforms/shared/alias-containment.ts";
import { splitSpecifierSuffix } from "#veryfront/transforms/shared/specifier-suffix.ts";
import { toCanonicalProjectRelativePath } from "#veryfront/utils/project-relative-path.ts";
import { type CompilationMode, compileContent, type ContentProcessingResult } from "./index.ts";

export async function compileServerContent(
  mode: CompilationMode,
  projectDir: string,
  content: string,
  frontmatter: Record<string, unknown> | undefined,
  filePath: string | undefined,
  options: { hosted: boolean; studioEmbed?: boolean },
): Promise<ContentProcessingResult> {
  const hosted = options.hosted && filePath !== undefined;
  const bundle = await compileContent(
    mode,
    projectDir,
    content,
    frontmatter,
    filePath,
    "server",
    undefined,
    options.studioEmbed,
    hosted ? true : undefined,
  );

  if (hosted) {
    // Hosted project files live in the project adapter. Resolve only authored
    // relative imports to the same project alias consumed by the SSR loader.
    bundle.compiledCode = await replaceSpecifiers(bundle.compiledCode, (specifier) => {
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) return null;
      const sourcePath = toCanonicalProjectRelativePath(projectDir, filePath, "MDX source");
      const sourceDir = dirname(resolve(projectDir, sourcePath));
      const { path: importPath, suffix } = splitSpecifierSuffix(specifier);
      const projectPath = toCanonicalProjectRelativePath(
        projectDir,
        resolve(sourceDir, importPath),
        "MDX import",
      );
      if (frameworkSourceKeyOf(projectPath) !== null) {
        throw RENDER_ERROR.create({ detail: "MDX relative import must refer to a project file" });
      }
      assertContainedProjectAliasPath(projectPath);
      return `@/${projectPath}${suffix}`;
    });
  }

  return bundle;
}
