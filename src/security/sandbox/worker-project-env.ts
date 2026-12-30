/**
 * The project environment that code in a project's worker reads.
 *
 * @module security/sandbox/worker-project-env
 */

/** A copy of `env` without the server's own credential for the project. */
export function withoutServerOnlyVariables(
  env: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const copy = { ...env };
  delete copy.VERYFRONT_API_TOKEN;
  delete copy.VERYFRONT_API_TOKEN_FILE;
  return copy;
}
