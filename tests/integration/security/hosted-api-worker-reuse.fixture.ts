/**
 * Subprocess fixture for `hosted-api-worker-reuse.test.ts`.
 *
 * Serves app-router API routes through the hosted proxy runtime with API
 * worker isolation on, then checks which project workers the pool holds.
 * The scenario is the first argument.
 */
import { getProjectEnv } from "#veryfront/server/project-env/storage.ts";
import "../../_helpers/contract-init.ts";
import {
  assert,
  assertEquals,
  assertNotEquals,
} from "#veryfront/testing/assert.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { createVeryfrontHandler } from "#veryfront/server/runtime-handler/index.ts";
import { resetApiHandler } from "#veryfront/server/handlers/request/api/pages-api-handler.ts";
import { getWorkerPool } from "#veryfront/security/sandbox/worker-pool.ts";

const scenario = Deno.args[0];
Deno.env.set("OTEL_TRACES_ENABLED", "false");
Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
Deno.env.set("PROXY_MODE", "1");
Deno.env.set("VERYFRONT_API_INTERNAL_USER", "fixture");
Deno.env.set("VERYFRONT_API_INTERNAL_PASS", "fixture-password");
Deno.env.set("VERYFRONT_HOST_ALLOW_INTERNAL_EGRESS", "false");
Deno.env.set("LOG_LEVEL", "error");
Deno.env.delete("SERVER_ID");
Deno.env.delete("ENVIRONMENT_IDS");

/** The value the control plane returns for GREETING; the env scenario changes it. */
let greeting = "hello";
const control = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen() {} },
  () =>
    Response.json({ data: [{ key: "GREETING", value: greeting }] }, {
      headers: { connection: "close" },
    }),
);
const origin = `http://127.0.0.1:${control.addr.port}`;
Deno.env.set("VERYFRONT_HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS", origin);
Deno.env.set("VERYFRONT_API_BASE_URL", `${origin}/api`);

const adapter = createMockAdapter();
const readAdapterEnv = adapter.env.get.bind(adapter.env);
adapter.env.get = (key) => getProjectEnv(key) ?? readAdapterEnv(key);
adapter.env.set("VERYFRONT_API_BASE_URL", `${origin}/api`);
// One shared source tree, as in a hosted runtime that serves every project
// from the same base directory. No project config file: a hosted release
// without one gets the framework defaults.
const projectDir = "/virtual/app";
adapter.fs.files.set(
  `${projectDir}/app/api/ping/route.ts`,
  `export function GET(_request, context) {
    return new Response(context.env.GREETING ?? "unset");
  }`,
);

const handler = createVeryfrontHandler(projectDir, adapter, {
  projectDir,
  allowHostProjectCodeExecution: true,
  config: { fs: { veryfront: { proxyMode: true } } },
});
const app = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen() {} },
  handler,
);

interface Target {
  project: string;
  release?: string;
  token?: string;
}

async function ping(target: Target): Promise<string> {
  const production = target.release !== undefined;
  const res = await fetch(`http://127.0.0.1:${app.addr.port}/api/ping`, {
    headers: {
      "x-project-slug": target.project,
      "x-project-id": target.project,
      "x-token": target.token ?? `token-${target.project}`,
      "x-environment-id": `env-${target.project}`,
      "x-environment-name": production ? "production" : "preview",
      "x-environment": production ? "production" : "preview",
      ...(production ? { "x-release-id": target.release! } : {}),
    },
  });
  const body = await res.text();
  assertEquals(res.status, 200, body);
  return body;
}

/** Live API workers in the pool, with the requests each one served. */
function apiWorkers(): Array<{ key: string; requestCount: number }> {
  return Object.entries(getWorkerPool().getStats().workers)
    .filter(([key]) => key.includes(":api:"))
    .map(([key, stats]) => ({ key, requestCount: stats.requestCount }));
}

function assertRequestCounts(expected: number[], context: string): void {
  const workers = apiWorkers();
  assertEquals(
    workers.map((worker) => worker.requestCount).sort(),
    [...expected].sort(),
    `${context}: ${JSON.stringify(workers)}`,
  );
}

const REQUESTS = 5;

try {
  switch (scenario) {
    case "production-release":
    case "preview": {
      // Sequential requests for one project, branch, env and release share
      // one warm worker.
      const target = scenario === "preview"
        ? { project: "project-a" }
        : { project: "project-a", release: "release-1" };
      for (let request = 0; request < REQUESTS; request++) {
        assertEquals(await ping(target), "hello");
      }
      assertRequestCounts([REQUESTS], "one project");
      break;
    }
    case "new-release": {
      // A new release starts a new worker; each release keeps its own.
      for (let request = 0; request < 3; request++) {
        await ping({ project: "project-a", release: "release-1" });
      }
      for (let request = 0; request < 3; request++) {
        await ping({ project: "project-a", release: "release-2" });
      }
      assertRequestCounts([3, 3], "two releases");
      break;
    }
    case "env-change": {
      // A changed env value starts a new worker, and no request after the
      // change sees the old value. The changed value is read on the next env
      // fetch, here forced with a new credential.
      for (let request = 0; request < 3; request++) {
        assertEquals(
          await ping({ project: "project-a", release: "release-1" }),
          "hello",
        );
      }
      greeting = "changed";
      for (let request = 0; request < 3; request++) {
        assertEquals(
          await ping({
            project: "project-a",
            release: "release-1",
            token: "token-rotated",
          }),
          "changed",
        );
      }
      assertRequestCounts([3, 3], "env change");
      break;
    }
    case "two-projects": {
      // Two projects on the same source tree never share a worker, even with
      // the same release id and env values.
      for (let request = 0; request < 3; request++) {
        await ping({ project: "project-a", release: "release-1" });
        await ping({ project: "project-b", release: "release-1" });
      }
      assertRequestCounts([3, 3], "two projects");
      const [first, second] = apiWorkers();
      assert(first && second);
      assertNotEquals(first.key, second.key);
      break;
    }
    default:
      throw new Error(`Unknown scenario: ${scenario}`);
  }
} finally {
  await resetApiHandler();
  // Live workers would keep this process running until their idle timeout.
  await getWorkerPool().shutdown();
  await app.shutdown();
  await control.shutdown();
}
// Runtime caches keep unrelated timers alive for about 30 s after the last
// request. The scenario has passed; do not wait for them.
Deno.exit(0);
