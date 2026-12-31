import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { HandlerContext } from "../../types.ts";
import type { SSRRenderOptions, SSRServiceLike } from "../../../services/rendering/ssr.service.ts";

export function createMockAdapter(): RuntimeAdapter {
  const adapter = {
    id: "memory",
    name: "mock",
    capabilities: {
      typescript: true,
      jsx: true,
      fileWatcher: false,
      shell: false,
      kvStore: false,
      workers: false,
    },
    fs: {
      symlinkSemantics: "none" as const,
      exists: () => Promise.resolve(false),
      readFile: () => Promise.resolve(""),
      readFileBytesWithinLimit: () =>
        Promise.reject(Object.assign(new Error("No test file"), { code: "ENOENT" })),
      writeFile: () => Promise.resolve(),
      readDir: async function* () {},
      mkdir: () => Promise.resolve(),
      remove: () => Promise.resolve(),
      stat: () => Promise.resolve({ isFile: false, isDirectory: false, size: 0, mtime: null }),
    },
    env: {
      get: () => undefined,
      set: () => {},
      delete: () => {},
      toObject: () => ({}),
    },
    server: { createHandler: () => () => new Response() },
    serve: (): ReturnType<RuntimeAdapter["serve"]> =>
      Promise.resolve({
        close: () => Promise.resolve(),
        stop: () => Promise.resolve(),
        addr: { hostname: "localhost", port: 0 },
      }),
  };
  return adapter as RuntimeAdapter & typeof adapter;
}

export function makeCtx(overrides: Partial<HandlerContext> = {}): HandlerContext {
  return {
    projectDir: "/tmp/test-project",
    adapter: createMockAdapter(),
    securityConfig: null,
    ...overrides,
  };
}

/** Create a mock SSRService for handler tests. */
export function createMockSSRService(
  overrides: Partial<SSRServiceLike> = {},
): SSRServiceLike {
  return {
    checkMemoryPressure: () => ({
      shouldReject: false,
      heapUsedMB: 50,
      heapLimitMB: 500,
      heapUsedPercent: 10,
    }),
    renderPage: (_ctx: HandlerContext, _options: SSRRenderOptions) =>
      Promise.resolve({
        status: 200,
        html: "<html>mock render</html>",
        isStreaming: false,
        cacheStrategy: "short" as const,
        slug: "test",
      }),
    createMemoryPressureResult: (slug: string) => ({
      status: 503,
      html: "<html>memory pressure</html>",
      isStreaming: false,
      cacheStrategy: "no-cache" as const,
      slug,
    }),
    ...overrides,
  };
}
