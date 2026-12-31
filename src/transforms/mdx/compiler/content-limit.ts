/**
 * Bounds the Markdown and MDX that background work compiles.
 *
 * A file is compiled in one go in the server process, so a long one that no
 * visitor asked for would hold up those who did ask for something.
 *
 * @module transforms/mdx/compiler/content-limit
 */

import { AsyncLocalStorage } from "node:async_hooks";

export const MAX_BACKGROUND_CONTENT_CHARS = 200_000;

const background = new AsyncLocalStorage<true>();

/** Run `work` so that it compiles no longer file than the limit. */
export function withBackgroundContentLimit<T>(work: () => T): T {
  return background.run(true, work);
}

/** Checks content against the limit of the work that asks for this function. */
export function contentLimitCheck(): (content: string) => void {
  if (!background.getStore()) return () => {};
  return (content) => {
    if (content.length > MAX_BACKGROUND_CONTENT_CHARS) {
      throw new RangeError("The content is too long to compile in the background");
    }
  };
}
