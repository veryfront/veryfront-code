/**
 * Reads a project's Markdown and MDX files as the modules they compile to.
 *
 * @module routing/api/module-loader/compiled-content-source
 */

import * as pathHelper from "#veryfront/compat/path";
import { compileContent } from "#veryfront/transforms/mdx/compiler/index.ts";
import { isContentModulePath } from "./isolated-page-entry.ts";
import type { ProjectSourceFile, ProjectSourceSnapshot } from "./project-source-snapshot.ts";

export interface ContentCompileInput {
  /** Frontmatter the host adds to a file's own, by absolute path. */
  frontmatter?: ReadonlyMap<string, Record<string, unknown>>;
  /** Mark elements with their source position. */
  studioEmbed?: boolean;
}

/**
 * `snapshot`, with every `.md` and `.mdx` module read as compiled JavaScript.
 * Compiling evaluates nothing, and the bundler checks the result like any other
 * project module. Imports stay as written, for the bundler to resolve.
 */
export function withCompiledContent(
  snapshot: ProjectSourceSnapshot,
  projectDir: string,
  { frontmatter, studioEmbed }: ContentCompileInput = {},
): ProjectSourceSnapshot {
  const compiled = new Map<string, Promise<string>>();

  async function compile({ logicalPath, contents }: ProjectSourceFile): Promise<string> {
    const { compiledCode } = await compileContent(
      "production",
      projectDir,
      contents,
      frontmatter?.get(pathHelper.resolve(logicalPath)),
      logicalPath,
      "server",
      undefined,
      studioEmbed,
      true,
    );
    return compiledCode;
  }

  async function read(path: string): Promise<ProjectSourceFile> {
    const file = await snapshot.read(path);
    if (!isContentModulePath(file.logicalPath)) return file;
    let contents = compiled.get(file.logicalPath);
    if (contents === undefined) {
      contents = compile(file);
      compiled.set(file.logicalPath, contents);
    }
    return { ...file, contents: await contents };
  }

  return {
    ...snapshot,
    read,
    readTextFile: async (path) => (await read(path)).contents,
  };
}
