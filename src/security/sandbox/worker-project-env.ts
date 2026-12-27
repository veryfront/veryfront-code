/**
 * The project environment a worker receives when it renders or runs work.
 *
 * @module security/sandbox/worker-project-env
 */

/** Variables that hold the server's own credential for the project. */
const SERVER_ONLY_VARIABLES = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_TOKEN_FILE"];

/** A copy of `env` without the variables that stay in the server. */
export function withoutServerOnlyVariables(
  env: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const copy = { ...env };
  for (const name of SERVER_ONLY_VARIABLES) delete copy[name];
  return copy;
}
