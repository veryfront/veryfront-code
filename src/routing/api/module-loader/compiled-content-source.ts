/**
 * Reads a project's Markdown and MDX files as the modules they compile to.
 *
 * @module routing/api/module-loader/compiled-content-source
 */

import { injectNodePositions } from "#veryfront/transforms/plugins/babel-node-positions.ts";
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

/** Longer frontmatter gives no key, so its page is built each time. */
const MAX_KEY_FRONTMATTER_CHARS = 200_000;

/** What a value counts for by itself; JSON also writes the gaps of a list. */
function sizeOf(value: unknown): number {
  return typeof value === "string" || Array.isArray(value) ? value.length + 1 : 1;
}

/** Whether `value` is an object literal, a list or a Date, without a JSON form of its own. */
function isPlainObject(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype === Date.prototype) return Reflect.ownKeys(value).length === 0;
  return (prototype === null || prototype === Object.prototype || prototype === Array.prototype) &&
    !("toJSON" in value);
}

/**
 * Whether `frontmatter` is short and reads the same each time: no functions,
 * accessors or classes but Date. Runs none of its code, and stops at the limit
 * also when a few values are used many times.
 */
function isShortPlainData(frontmatter: Record<string, unknown>): boolean {
  let left = MAX_KEY_FRONTMATTER_CHARS;
  const values: unknown[] = [frontmatter];
  while (values.length > 0) {
    const value = values.pop();
    left -= sizeOf(value);
    if (left < 0 || typeof value === "function") return false;
    if (typeof value !== "object" || value === null) continue;
    if (!isPlainObject(value)) return false;
    for (const key in value) {
      const property = Object.getOwnPropertyDescriptor(value, key);
      left -= key.length + 1;
      if (left < 0 || !property || !("value" in property)) return false;
      values.push(property.value);
    }
  }
  return true;
}

/**
 * Names everything `inputs` adds to a build, so two builds share a name only
 * when they compile alike. `undefined` when the frontmatter is long or cannot
 * be named; such a page is built each time.
 */
export function contentInputsKey(
  inputs: ReadonlyMap<string, ContentCompileInput> = new Map(),
): string | undefined {
  try {
    const parts: unknown[] = [];
    for (const [path, { frontmatter = {}, studioEmbed }] of inputs) {
      if (!isShortPlainData(frontmatter)) return undefined;
      // The compiler puts the frontmatter in the module as this same JSON. A
      // given name also hides the file's own value, even when JSON drops it,
      // and the compiler compares `prose` with `false` before serializing.
      const json = JSON.stringify({ ...frontmatter });
      if (json.length > MAX_KEY_FRONTMATTER_CHARS) return undefined;
      parts.push(
        path,
        studioEmbed === true,
        Object.keys(frontmatter),
        frontmatter.prose === false,
        json,
      );
    }
    return JSON.stringify(parts);
  } catch {
    /* expected: a cycle or a big integer, which compiling reports if it matters */
    return undefined;
  }
}

/** A Markdown or MDX file that exists but does not compile. */
export class ContentCompileError extends Error {}

/** Runs expensive work on one file, now or when there is room for it. */
export type TakeTurn = <T>(work: () => Promise<T>) => Promise<T>;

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
  takeTurn: TakeTurn = (work) => work(),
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
      contents = takeTurn(() => compile(file));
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

/**
 * `snapshot`, with the place of each element of a `.tsx` or `.jsx` file in its
 * attributes. Studio selects elements by it. The server adds the same to the
 * pages of a preview that it renders itself.
 */
export function withNodePositions(
  snapshot: ProjectSourceSnapshot,
  projectDir: string,
  takeTurn: TakeTurn = (work) => work(),
): ProjectSourceSnapshot {
  const root = pathHelper.resolve(projectDir);
  const positioned = new Map<string, Promise<string>>();

  async function read(path: string): Promise<ProjectSourceFile> {
    const file = await snapshot.read(path);
    const { logicalPath } = file;
    if (!/\.[jt]sx$/i.test(logicalPath)) return file;
    let contents = positioned.get(logicalPath);
    if (contents === undefined) {
      const filePath = pathHelper.relative(root, pathHelper.resolve(logicalPath));
      contents = takeTurn(() => Promise.resolve(injectNodePositions(file.contents, { filePath })));
      positioned.set(logicalPath, contents);
    }
    return { ...file, contents: await contents };
  }

  return {
    ...snapshot,
    read,
    readTextFile: async (path) => (await read(path)).contents,
  };
}
