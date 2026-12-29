import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { runtime } from "#veryfront/platform/adapters/registry.ts";
import { enableSSRFetchInterception, setSSRServerPort } from "#veryfront/rendering/ssr-globals.ts";
import {
  startProductionServer,
  type StartProductionServerOptions,
} from "../../../../src/server/production-server.ts";
import type { TestContext } from "../../../_helpers/context.ts";

type FixtureOptions = Pick<
  StartProductionServerOptions,
  "debug" | "defaultEnvironment" | "localProjects" | "signal"
>;

export async function startFixture(context: TestContext, options: FixtureOptions = {}) {
  // Let the real listener choose its port. A probe that closes before bootstrap
  // leaves the address available to unrelated listeners in parallel tests.
  const base = await runtime.get();
  let port = 0;
  const adapter: RuntimeAdapter = {
    ...base,
    async serve(handler, serveOptions) {
      const listener = await base.serve(handler, serveOptions);
      port = listener.addr.port;
      return listener;
    },
  };

  const server = await startProductionServer({
    projectDir: context.projectDir,
    port: 0,
    bindAddress: "127.0.0.1",
    defaultProjectSlug: context.projectId,
    defaultProjectId: context.projectId,
    adapter,
    ...options,
  });
  context.trackResource(server);
  await server.ready;
  if (!port) throw new Error("The production test server did not bind a port");

  // Startup configures relative SSR fetches with the requested port before bind.
  setSSRServerPort(port);
  enableSSRFetchInterception();
  return { server, port };
}
