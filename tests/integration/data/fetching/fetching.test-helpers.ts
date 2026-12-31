import "../../../_helpers/contract-init.ts";
import type { DataContext } from "#veryfront/data/index.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";

type StaticDataContext = Omit<DataContext, "request" | "query">;

export type { StaticDataContext };

export function withProductionContext<T>(fn: () => T | Promise<T>): T | Promise<T> {
  return runWithCacheKeyContext(
    { projectId: "test-project", mode: "production", versionId: "rel_test" },
    fn,
  );
}

export function makeContext(
  url: string,
  params: Record<string, string | string[]> = {},
): DataContext {
  const parsedUrl = new URL(url);
  return {
    params,
    query: parsedUrl.searchParams,
    request: new Request(url),
    url: parsedUrl,
  };
}

export function makeMockAdapter(envVars: Record<string, string> = {}): Partial<RuntimeAdapter> {
  return {
    env: {
      get: (key: string) => envVars[key],
      set: () => {},
      has: (key: string) => key in envVars,
      delete: () => {},
      toObject: () => envVars,
    },
  } as Partial<RuntimeAdapter>;
}

export function getProp(obj: unknown, key: string): unknown {
  return obj !== null && typeof obj === "object" ? Reflect.get(obj, key) : undefined;
}
