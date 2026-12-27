/**
 * Subprocess fixture for `workflow-process-recovery.test.ts`: one server of a shared runtime.
 *
 * It reads one execute request per line from stdin, as `{ runId, request }`, sends it to itself
 * the way the control plane does, and prints `answer <JSON>`. Run state is kept in Redis, so
 * another process of this fixture can continue the run.
 */
import "../../_helpers/contract-init.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { fromFileUrl } from "#veryfront/compat/path";
import { register } from "#veryfront/extensions/contracts.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { ProjectWorker } from "#veryfront/security/sandbox/project-worker.ts";
import { __setWorkerPoolForTests, WorkerPool } from "#veryfront/security/sandbox/worker-pool.ts";
import { createControlPlaneSignature } from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import { createVeryfrontHandler } from "#veryfront/server/runtime-handler/index.ts";
import { createRedisRuntimeProvider } from "../../../extensions/ext-redis/src/redis-runtime-provider.ts";
import { readLines } from "../../_helpers/read-lines.ts";

const PROJECT = Deno.args[0]!;

const control = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen() {} },
  () => Response.json({ data: [] }),
);
const origin = `http://127.0.0.1:${control.addr.port}`;
for (
  const [name, value] of Object.entries({
    OTEL_TRACES_ENABLED: "false",
    PROXY_MODE: "1",
    VERYFRONT_TRUST_FORWARDED_HEADERS: "1",
    VERYFRONT_API_INTERNAL_USER: "fixture",
    VERYFRONT_API_INTERNAL_PASS: "fixture-password",
    VERYFRONT_API_BASE_URL: `${origin}/api`,
    VERYFRONT_HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS: origin,
  })
) Deno.env.set(name, value);

register("RedisRuntimeProvider", createRedisRuntimeProvider());

const step = (id: string, body: string) =>
  `step("${id}", { input: {}, tool: tool({
    id: "${id}",
    description: "Reports its process",
    inputSchema: defineSchema((v) => v.object({}))(),
    execute: async () => {
      console.log("step ${id} " + Deno.pid + " end");
      ${body}
    },
  }) })`;
const source = `
  import { step, waitForApproval, workflow } from "veryfront/workflow";
  import { tool } from "veryfront/tool";
  import { defineSchema } from "veryfront/schemas";
  console.log("module " + Deno.pid + " end");
  export const review = workflow({
    id: "review",
    steps: [
      ${step("before", "return { pid: Deno.pid };")},
      waitForApproval("decide", { message: "Continue?" }),
      ${step("after", "return { pid: Deno.pid };")},
    ],
    output: (context) => ({ before: context.before.pid, after: context.after.pid }),
  });
  export const interrupted = workflow({
    id: "interrupted",
    steps: [
      ${step("effect", "await new Promise(() => setInterval(() => {}, 1_000));")},
      ${step("next", "return {};")},
    ],
  });
`;

const projectDir = "/virtual/app";
const adapter = createMockAdapter();
adapter.env.set("VERYFRONT_API_BASE_URL", `${origin}/api`);
adapter.fs.files.set(`${projectDir}/workflows/recovery.ts`, source);
// Discovery of hosted source uses paths relative to the project.
adapter.fs.files.set("workflows/recovery.ts", source);
// The hosted source adapter enters one project per request.
Object.assign(adapter.fs, {
  isMultiProjectMode: () => true,
  runWithContext: (
    _slug: string,
    _token: string,
    operation: () => Promise<unknown>,
    projectId: string,
    options: { releaseId: string },
  ) =>
    runWithCacheKeyContext(
      { projectId, mode: "production", versionId: options.releaseId },
      operation,
    ),
});

// Run from source, project code also loads the framework, and React for it. A compiled server
// embeds both. The process a worker runs in stays the pool's decision.
const frameworkPaths = ["src", "react", "extensions", "node_modules", "npm/node_modules"]
  .map((dir) => fromFileUrl(new URL(`../../../${dir}`, import.meta.url)));
__setWorkerPoolForTests(
  new WorkerPool({}, {
    createWorker: (options) => {
      const { read } = options.permissions;
      return new ProjectWorker({
        ...options,
        permissions: {
          ...options.permissions,
          read: [...(Array.isArray(read) ? read : []), ...frameworkPaths],
          import: ["esm.sh:443"],
        },
      });
    },
  }),
);

const handler = createVeryfrontHandler(projectDir, adapter, {
  projectDir,
  allowHostProjectCodeExecution: false,
  config: { fs: { veryfront: { proxyMode: true } } },
});
const app = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, handler);

async function execute(runId: string, request: Record<string, unknown>): Promise<string> {
  const path = `/api/control-plane/runs/${runId}/execute`;
  const body = JSON.stringify({ runId, projectId: PROJECT, kind: "workflow", ...request });
  const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
    audience: PROJECT,
    requestId: runId,
    projectId: PROJECT,
    requestPath: path,
  });
  adapter.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", publicKeyPem);
  Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", publicKeyPem);
  const response = await fetch(`http://127.0.0.1:${app.addr.port}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-veryfront-control-plane-jws": jws,
      "x-project-slug": PROJECT,
      "x-project-id": PROJECT,
      "x-token": "token",
      "x-environment-id": "environment",
      "x-environment-name": "production",
      "x-environment": "production",
      "x-release-id": "release",
    },
    body,
  });
  return await response.text();
}

console.log("ready");
for await (const line of readLines(Deno.stdin.readable)) {
  const { runId, request } = JSON.parse(line);
  console.log(`answer ${await execute(runId, request)}`);
}
Deno.exit(0);
