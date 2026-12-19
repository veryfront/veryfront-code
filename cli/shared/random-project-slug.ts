/**
 * Random project names, shared by `veryfront init` and every service that
 * creates projects on a user's behalf, so a project named in Studio reads like
 * one named on the command line.
 *
 * @module cli/shared/random-project-slug
 */

import { ADJECTIVES, NOUNS } from "./slug-words.ts";

/**
 * A random two-word project slug, such as `amber-canyon`.
 *
 * @param random Returns a number in [0, 1); `Math.random` by default.
 * @returns An adjective and a noun joined by a hyphen, both lowercase.
 */
export function generateRandomSlug(random: () => number = Math.random): string {
  const adjective = ADJECTIVES[Math.floor(random() * ADJECTIVES.length)];
  const noun = NOUNS[Math.floor(random() * NOUNS.length)];
  return `${adjective}-${noun}`;
}
