/** Read an environment variable under Deno or Node.js. */
export function getEnv(key: string): string | undefined {
  const { Deno, process } = globalThis as typeof globalThis & {
    Deno?: { env: { get(key: string): string | undefined } };
    process?: { env?: Record<string, string | undefined> };
  };
  if (typeof Deno !== "undefined") return Deno.env.get(key);

  if (typeof process !== "undefined" && process.env) return process.env[key];

  return undefined;
}
