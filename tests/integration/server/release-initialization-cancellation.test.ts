import "#veryfront/schemas/_test-setup.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { observeFetchRequestInit, withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { MultiProjectFSAdapter } from "#veryfront/platform/adapters/fs/veryfront/multi-project-adapter.ts";
import { wrapFSAdapter } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { withRequestTimeout } from "#veryfront/server/runtime-handler/timeout-manager.ts";
import { deriveProjectCspOrigins } from "#veryfront/server/runtime-handler/project-runtime-context.ts";
import { prepareDeclarativeConfigContext } from "#veryfront/config/declarative-evaluator.ts";
import { resolveAdapter } from "#veryfront/server/runtime-handler/adapter-factory.ts";
import { ProjectDiscoveryCache } from "#veryfront/server/runtime-handler/local-project-discovery.ts";
import { parseProjectDomain } from "#veryfront/server/utils/domain-parser.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";

const PRODUCTION = {
  projectSlug: "acme",
  projectId: "proj_acme",
  token: "tok",
  releaseId: "rel_1",
  branch: null,
  environmentName: "production",
};

const pathname = "/.well-known/agent-card.json";

describe("hosted release initialization", () => {
  for (const phase of ["config load", "CSP derivation"]) {
    it(`stops a disconnected agent-card request during ${phase}`, async () => {
      const caller = new AbortController();
      const fs = new MultiProjectFSAdapter({
        veryfront: {
          apiBaseUrl: "https://api.example.com",
          proxyMode: true,
          cache: { enabled: false },
        },
      });
      const adapter = { fs: wrapFSAdapter(fs) } as unknown as RuntimeAdapter;
      const paths: string[] = [];
      let metadataAborted = false;
      try {
        await withMockFetch((input, init) => {
          paths.push(new URL(input instanceof Request ? input.url : String(input)).pathname);
          const signal = observeFetchRequestInit(init).signal;
          caller.abort();
          metadataAborted = signal?.aborted === true;
          // Settle even on the broken path, where the transport never sees the disconnect.
          return Promise.resolve(new Response(null, { status: 404 }));
        }, async () => {
          const { response, settled } = await withRequestTimeout(
            async (signal) => {
              const context = { ...PRODUCTION, adapter, signal };
              if (phase === "config load") {
                await resolveAdapter({
                  ...PRODUCTION,
                  adapter,
                  projectDir: "/base/project",
                  config: undefined,
                  proxyToken: context.token,
                  proxyEnv: "production",
                  parsedDomain: parseProjectDomain("acme.example.com"),
                  req: new Request(`https://acme.example.com${pathname}`, { signal }),
                  pathname,
                  isProxyMode: true,
                  proxyTrusted: true,
                  cache: new ProjectDiscoveryCache(),
                  prepareHostedConfigContext: async () => ({
                    sourceContext: {
                      productionMode: true,
                      releaseId: context.releaseId,
                      environmentName: context.environmentName,
                    },
                    preparedContext: await prepareDeclarativeConfigContext({
                      environmentName: context.environmentName,
                      environment: {},
                    }),
                  }),
                });
              } else {
                await deriveProjectCspOrigins(context);
              }
              // An abandoned request must never enter the next rendering phase.
              return await fs.runWithContext(
                context.projectSlug,
                context.token,
                () => Promise.resolve(new Response("continued")),
                context.projectId,
                {
                  productionMode: true,
                  releaseId: context.releaseId,
                  environmentName: context.environmentName,
                },
              );
            },
            pathname,
            "GET",
            { signal: caller.signal },
          );
          await settled;
          assertEquals(paths, ["/projects/proj_acme"]);
          assertEquals(metadataAborted, true);
          assertEquals(response.status, 499);
          assertEquals(fs.getManagerStats().adapters, 0);
        });
      } finally {
        fs.dispose();
      }
    });
  }
});
