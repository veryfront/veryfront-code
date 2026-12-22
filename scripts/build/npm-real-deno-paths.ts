/**
 * npm CLI agent workflow modules that must reach the real `globalThis.Deno`
 * (or the platform helpers) when the npm package runs under Deno, instead of
 * the DNT Deno shim. Paths are relative to the npm `esm/` output directory;
 * the matching source is the same path with a `.ts` extension.
 */
export const NPM_REAL_DENO_PATH_MODULES: readonly string[] = Object.freeze([
  "cli/commands/mcp/handler.js",
  "cli/commands/lint/handler.js",
  "cli/commands/test/handler.js",
  "cli/commands/serve/split-mode.js",
  "cli/shared/animation.js",
  "cli/utils/write-run-result.js",
  "src/platform/compat/stdin.js",
  "src/platform/compat/process/lifecycle.js",
]);

/** DNT shim members these modules must not use, with the expected replacement. */
const SHIMMED_DENO_MEMBERS: readonly (readonly [string, string])[] = [
  ["addSignalListener", "real globalThis.Deno for signal handlers"],
  ["stdin", "real globalThis.Deno for stdin"],
  ["stdout", "real globalThis.Deno for stdout"],
  ["Command", "real globalThis.Deno or platform runCommand for subprocesses"],
  ["env", "platform env helpers"],
  ["connect", "real globalThis.Deno for TCP readiness checks"],
];

/** Returns one message per DNT Deno shim member that `source` still uses. */
export function findDntDenoShimUses(path: string, source: string): string[] {
  return SHIMMED_DENO_MEMBERS
    .filter(([member]) => source.includes(`dntShim.Deno.${member}`))
    .map(([member, replacement]) =>
      `${path} uses dntShim.Deno.${member}; it must use ${replacement}`
    );
}

/**
 * Fails the npm build when a generated agent workflow module still routes one
 * of the listed Deno APIs through the DNT shim.
 */
export async function verifyNpmRealDenoPaths(esmDir: string): Promise<void> {
  const errors: string[] = [];
  for (const modulePath of NPM_REAL_DENO_PATH_MODULES) {
    const path = `${esmDir}/${modulePath}`;
    errors.push(...findDntDenoShimUses(path, await Deno.readTextFile(path)));
  }
  if (errors.length > 0) {
    throw new Error(
      `npm CLI agent workflow modules use the DNT Deno shim:\n${
        errors.join("\n")
      }`,
    );
  }
  console.log(
    `✅ Verified ${NPM_REAL_DENO_PATH_MODULES.length} npm CLI agent workflow modules use the real Deno global`,
  );
}
