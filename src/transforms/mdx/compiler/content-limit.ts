/**
 * Bounds the Markdown and MDX that background work compiles.
 *
 * A file is compiled in one go in the server process, so a long one that no
 * visitor asked for would hold up those who did ask for something.
 *
 * @module transforms/mdx/compiler/content-limit
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { extractFrontmatter } from "./frontmatter-extractor.ts";

/** The characters of a file, with its frontmatter as it is after parsing. */
const MAX_BACKGROUND_CHARS = 200_000;

/** Holds what background work waits for before it compiles a file. */
const background = new AsyncLocalStorage<() => Promise<void>>();

/** Run `work` as background work, whose content is limited and compiled when `turn` resolves. */
export function runInBackground<T>(
  work: () => T,
  turn: () => Promise<void> = () => Promise.resolve(),
): T {
  return background.run(turn, work);
}

/** Wait until background work may compile a file. Other work doesn't wait. */
export async function takeContentTurn(): Promise<void> {
  await background.getStore()?.();
}

export function isInBackground(): boolean {
  return background.getStore() !== undefined;
}

/** Whether content is too long to compile in the background. */
export function isLongContent(content: string, frontmatter?: Record<string, unknown>): boolean {
  let left = MAX_BACKGROUND_CHARS - content.length;
  // An alias in the frontmatter counts each time it is used.
  const values: unknown[] = [frontmatter];
  while (left >= 0 && values.length > 0) {
    const value = values.pop();
    left -= typeof value === "string" ? value.length : 1;
    if (typeof value !== "object" || value === null) continue;
    for (const [key, item] of Object.entries(value)) {
      left -= key.length;
      if (left < 0) break;
      values.push(item);
    }
  }
  return left < 0;
}

/** The same, with the frontmatter that the content still has, as compiling adds it. */
function isLongFile(content: string, frontmatter?: Record<string, unknown>): boolean {
  // What is given is hashed as it is, also a value that an export replaces.
  if (isLongContent(content, frontmatter)) return true;
  const { body, frontmatter: all } = extractFrontmatter(content, frontmatter);
  return isLongContent(body, all);
}

/** Refuse long content in background work. */
export function assertContentLimit(
  content: string,
  frontmatter?: Record<string, unknown>,
  inBackground = isInBackground(),
): void {
  if (inBackground && isLongFile(content, frontmatter)) {
    throw new RangeError("The content is too long to compile in the background");
  }
}
