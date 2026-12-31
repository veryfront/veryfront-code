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
};
`;

/** Root middleware files, in the order the server looks for them. */
export const ROOT_MIDDLEWARE_FILES = ["middleware.ts", "middleware.js", "middleware.mjs"] as const;

/** Whether a config is still the generated one, whatever line endings Git gave it. */
export function isStarterConfig(source: string): boolean {
  return source.replaceAll("\r\n", "\n") === STARTER_CONFIG_SOURCE;
}
