/**
 * Reads a project's Markdown and MDX files as the modules they compile to.
 *
 * @module routing/api/module-loader/compiled-content-source
 */

import * as pathHelper from "#veryfront/compat/path";
import {
  assertContentLimit,
  isInBackground,
} from "#veryfront/transforms/mdx/compiler/content-limit.ts";
import { compileContent } from "#veryfront/transforms/mdx/compiler/index.ts";
import { isContentModulePath } from "./isolated-page-entry.ts";
import type { ProjectSourceFile, ProjectSourceSnapshot } from "./project-source-snapshot.ts";

/** How the host compiles one of the page's content files. */
export interface ContentCompileInput {
  /** Added to the file's own frontmatter. */
  frontmatter?: Record<string, unknown>;
  /** Mark elements with their source position. */
  studioEmbed?: boolean;
}

/** Deeper frontmatter is not named by a key, so its page is built each time. */
const MAX_KEY_DEPTH = 64;

function keyText(text: string): string {
  return `${text.length}:${text}`;
}

/** Names a frontmatter value, or `undefined` for one that is not plain data. */
function valueKey(value: unknown, depth = 0): string | undefined {
  if (value === null || value === undefined || typeof value === "boolean") return `(${value})`;
  if (typeof value === "number") return `(${Object.is(value, -0) ? "-0" : value})`;
  if (typeof value === "string") return `"${keyText(value)}`;
  if (typeof value !== "object" || depth === MAX_KEY_DEPTH) return undefined;
  if (value instanceof Date) return `@${value.getTime()};`;
  const isList = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (!isList && prototype !== Object.prototype && prototype !== null) return undefined;
  let key = isList ? `[${value.length};` : "{";
  for (const [name, item] of Object.entries(value)) {
    const itemKey = valueKey(item, depth + 1);
    if (itemKey === undefined) return undefined;
    key += keyText(name) + itemKey;
  }
  return `${key}}`;
}

/**
 * Names everything `inputs` adds to a build, so two builds share a name only
 * when they compile alike. `undefined` when a value cannot be named.
 */
export function contentInputsKey(
  inputs: ReadonlyMap<string, ContentCompileInput> = new Map(),
): string | undefined {
  let key = "";
  for (const [path, { frontmatter, studioEmbed }] of inputs) {
    const frontmatterKey = valueKey(frontmatter);
    if (frontmatterKey === undefined) return undefined;
    key += `${keyText(path)}${studioEmbed === true ? "+" : "-"}${frontmatterKey}`;
  }
  return key;
}

/** A Markdown or MDX file that exists but does not compile. */
export class ContentCompileError extends Error {}

/**
 * `snapshot`, with every `.md` and `.mdx` module read as compiled JavaScript.
 * Compiling evaluates nothing, and the bundler checks the result like any other
 * project module. Imports stay as written, for the bundler to resolve.
 */
export function withCompiledContent(
  snapshot: ProjectSourceSnapshot,
  projectDir: string,
  /** By absolute path; other files compile with their own frontmatter only. */
  inputs: ReadonlyMap<string, ContentCompileInput> = new Map(),
): ProjectSourceSnapshot {
  const compiled = new Map<string, Promise<string>>();
  // The bundler reads files outside the work that asked for the build.
  const inBackground = isInBackground();

  async function compile({ logicalPath, contents }: ProjectSourceFile): Promise<string> {
    const { frontmatter, studioEmbed } = inputs.get(pathHelper.resolve(logicalPath)) ?? {};
    try {
      assertContentLimit(contents, frontmatter, inBackground);
      const { compiledCode } = await compileContent(
        "production",
        projectDir,
        contents,
        frontmatter,
        logicalPath,
        "server",
        undefined,
        studioEmbed,
        true,
      );
      return compiledCode;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ContentCompileError(message, { cause: error });
    }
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
