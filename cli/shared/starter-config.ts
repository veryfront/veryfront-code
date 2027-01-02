/**
 * The `veryfront.config.ts` that a project from a bundled starter begins with.
 *
 * It holds only settings that a new project should have and that cannot be the
 * framework default, because existing projects may depend on the old behavior.
 *
 * @module cli/shared/starter-config
 */

/** File name of the generated config. */
export const STARTER_CONFIG_FILE = "veryfront.config.ts";

/**
 * Contents of the generated config. It never names a project, and imports
 * nothing: Deno loads it directly, also when `veryfront` can't be resolved
 * from the project.
 */
export const STARTER_CONFIG_SOURCE = `export default {
  // Give root middleware one address for each page, so a check on /admin also covers /admin/.
  middleware: { normalizeUrl: true },
  // Keep page code on the server. Files that start with "use client" also run in the browser.
  experimental: { rsc: true },
};
`;

/** Configs that earlier versions generated. Projects still have them, so keep every one. */
const EARLIER_STARTER_CONFIG_SOURCES: readonly string[] = [
  `export default {
  // Give root middleware one address for each page, so a check on /admin also covers /admin/.
  middleware: { normalizeUrl: true },
};
`,
];

/** Root middleware files, in the order the server looks for them. */
export const ROOT_MIDDLEWARE_FILES = ["middleware.ts", "middleware.js", "middleware.mjs"] as const;

/** Whether a config is still a generated one, whatever line endings Git gave it. */
export function isStarterConfig(source: string): boolean {
  const normalized = source.replaceAll("\r\n", "\n");
  return normalized === STARTER_CONFIG_SOURCE ||
    EARLIER_STARTER_CONFIG_SOURCES.includes(normalized);
}
