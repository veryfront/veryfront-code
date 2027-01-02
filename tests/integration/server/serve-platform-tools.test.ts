/** The platform tools of agents on a server that `veryfront serve` starts. */
import "#veryfront/schemas/_test-setup.ts";
import { runProductionServer } from "#cli/commands/serve/command";
import { getRuntimeRemoteToolSources } from "#veryfront/agent/runtime/mcp-server-tool-sources.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import {
  type StartProductionServerOptions,
  startProductionServerWithDependencies,
} from "#veryfront/server/production-server.ts";
import {
  getTrustedProjectEnvIdentity,
  runWithTrustedProjectEnv,
  type TrustedProjectEnvIdentity,
} from "#veryfront/server/project-env/storage.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { withEnv } from "#veryfront/testing";
import { describe, it } from "#veryfront/testing/bdd.ts";

/** What `veryfront serve` passes to the server it starts. */
async function getServeOptions(): Promise<StartProductionServerOptions> {
  let captured: StartProductionServerOptions | undefined;
  await runProductionServer({
    mode: "production",
    port: 0,
    bindAddress: "127.0.0.1",
    splitMode: false,
    useBinary: false,
    binaryPath: "./bin/veryfront",
    debug: false,
  }, {
    ensureBundlerContracts: () => Promise.resolve(),
    initializeErrorReporting: () => Promise.resolve(),
    initializeRuntime: () => Promise.resolve(),
    startServer: async (options) => {
      captured = options;
      // Ends the command, which otherwise waits for a signal.
      await options.onMemoryRecycle?.({ rssMB: 2, rssThresholdMB: 1, consecutiveSamples: 1 });
      return { ready: Promise.resolve(), stop: () => Promise.resolve() };
    },
    gracefullyShutdown: () => Promise.resolve(true),
    registerTerminationSignals: () => {},
    exit: () => {},
    reporter: {
      captureApplicationError: () => undefined,
      flushApplicationErrors: () => Promise.resolve(true),
    },
  });
  assertExists(captured);
  return captured;
}

function countSources() {
  const count = (explicit: boolean) => {
    try {
      return getRuntimeRemoteToolSources({
        system: "Use files.",
        tools: { get_file: true },
        ...(explicit ? { mcpServers: [{ kind: "veryfront-api" }] } : {}),
      })?.length ?? 0;
    } catch (error) {
      return String(error);
    }
  };
  return { implicit: count(false), explicit: count(true) };
}

/** Start the server and ask for a page whose middleware answers with `answer`. */
async function ask(proxyMode: boolean, answer: () => unknown): Promise<unknown> {
  // The command has ended, and with it what it lends to its server.
  const { signal: _signal, onMemoryRecycle: _onMemoryRecycle, ...options } =
    await getServeOptions();
  let handler: Parameters<RuntimeAdapter["serve"]>[0] | undefined;
  const adapter: RuntimeAdapter = {
    ...createMockAdapter(),
    serve: (serverHandler, { onListen }) => {
      handler = serverHandler;
      const addr = { hostname: "127.0.0.1", port: 0 };
      onListen?.(addr);
      return Promise.resolve({ stop: () => Promise.resolve(), addr });
    },
  };
  const server = await startProductionServerWithDependencies(
    { ...options, adapter, unhandledRejectionGuard: false },
    {
      bootstrap: () =>
        Promise.resolve({
          adapter,
          config: {
            middleware: { custom: [() => Promise.resolve(Response.json(answer()))] },
            ...(proxyMode ? { fs: { veryfront: { proxyMode } } } : {}),
          },
          usingFSAdapter: false,
          fsAdapterType: "MockRuntimeAdapter",
          extensionLoader: {} as never,
          dispose: () => {},
        }),
    },
  );
  try {
    if (proxyMode) return undefined;
    const response = await handler!(new Request("http://localhost:3000/page"));
    if (!(response instanceof Response)) throw new TypeError("Expected a response");
    return await response.json();
  } finally {
    await server.stop();
  }
}

// The process remembers what it serves, so these steps run in this order.
describe("platform tools on a production server", () => {
  const env = {
    VERYFRONT_API_TOKEN: "synthetic",
    VERYFRONT_API_URL: "https://api.example.test",
    VERYFRONT_PROJECT_SLUG: "acme",
  };

  it("are available to the project of `veryfront serve`", async () => {
    await withEnv(env, async () => {
      const answer = await ask(
        false,
        () => ({ hasIdentity: getTrustedProjectEnvIdentity() !== undefined, ...countSources() }),
      );
      // `serve` names the project after its folder, not after VERYFRONT_PROJECT_SLUG.
      assertEquals(answer, { hasIdentity: true, implicit: 1, explicit: 1 });
    });
  });

  it("need the same project on a server for many projects", async () => {
    const projectId = "11111111-1111-4111-8111-111111111111";
    const pinnedId = "22222222-2222-4222-8222-222222222222";
    await withEnv({
      ...env,
      VERYFRONT_PROJECT_ID: projectId,
      // The server can be pinned to another project than its credential is for.
      VERYFRONT_HOST_DEDICATED_PROJECT_ID: pinnedId,
    }, async () => {
      await ask(true, () => null);
      const inProject = (identity: TrustedProjectEnvIdentity) =>
        runWithTrustedProjectEnv({}, identity, () => countSources().implicit);
      assertEquals(
        {
          own: inProject({ projectId, projectSlug: "acme" }),
          pinned: inProject({ projectId: pinnedId, projectSlug: "other" }),
          ownSlug: inProject({ projectSlug: "acme" }),
          otherSlug: inProject({ projectSlug: "other" }),
          unknown: countSources().implicit,
        },
        { own: 1, pinned: 0, ownSlug: 1, otherSlug: 0, unknown: 0 },
      );
    });
  });
});
