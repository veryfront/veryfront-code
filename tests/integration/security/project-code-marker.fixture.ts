/**
 * Subprocess fixture for `project-code-marker.test.ts`.
 *
 * Serves one project through the shared runtime, reaches each of its files the
 * way a client or the control plane does, and prints one report line per
 * request. The environment decides where project code may run.
 */
import "../../_helpers/contract-init.ts";
import { MdxContentProcessor } from "@veryfront/ext-content-mdx";
import { TailwindCSSProcessor } from "@veryfront/ext-css-tailwind";
import { register } from "#veryfront/extensions/contracts.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { createVeryfrontHandler } from "#veryfront/server/runtime-handler/index.ts";
import { isHostProjectExecutionOverrideEnabled } from "#veryfront/security/host-execution-policy.ts";
import {
  __setWorkerPoolForTests,
  getWorkerPool,
  WorkerPool,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { ProjectWorker } from "#veryfront/security/sandbox/project-worker.ts";
import { fromFileUrl } from "#veryfront/compat/path";
import { createControlPlaneSignature } from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import { createAgentStreamRequestBody } from "#veryfront/server/handlers/request/agent-stream.handler.test-helpers.ts";
import { PROJECTS } from "../../_helpers/project-code-marker.ts";

/** Longer than any request here takes, and shorter than the parent waits. */
const REQUEST_TIMEOUT_MS = 40_000;
const SETTLE_MS = 2_000;
const PROJECT_ID = "10000000-1000-4000-8000-100000000005";
const PROJECT_SLUG = "test-project";
const RELEASE_ID = "10000000-1000-4000-8000-100000000007";

const project = Deno.args[0]!;
const files = PROJECTS[project];
if (!files) throw new Error(`Unknown project: ${project}`);

let modelCalls = 0;
/** Answers the first model call with a tool call and later ones with text. */
function modelReply(): Response {
  const first = modelCalls++ === 0;
  const delta = first
    ? {
      tool_calls: [{
        index: 0,
        id: "call_1",
        type: "function",
        function: { name: "marker", arguments: "{}" },
      }],
    }
    : { content: "agent output" };
  const chunks = [
    { choices: [{ index: 0, delta }] },
    { choices: [{ index: 0, delta: {}, finish_reason: first ? "tool_calls" : "stop" }] },
  ];
  const events = [...chunks.map((chunk) => JSON.stringify(chunk)), "[DONE]"];
  return new Response(
    events.map((event) => `data: ${event}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

const control = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen() {} },
  (request) =>
    new URL(request.url).pathname.endsWith("/chat/completions")
      ? modelReply()
      : Response.json({ data: [] }),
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

register("ContentProcessor", new MdxContentProcessor());
register("CSSProcessor", new TailwindCSSProcessor());

const projectDir = "/virtual/app";
const adapter = createMockAdapter();
// Hosted source releases have no built hydration files. Their adapter returns
// an empty listing here so rendering uses the serving runtime's fallback.
adapter.fs.directories.add(`${projectDir}/dist/_veryfront`);
adapter.env.set("VERYFRONT_API_BASE_URL", `${origin}/api`);
for (const [path, source] of Object.entries(files)) {
  adapter.fs.files.set(`${projectDir}/${path}`, source);
}
// The hosted filesystem lists missing release build output as empty.
// The mock throws for a missing directory during hydration lookup.
adapter.fs.directories.add(`${projectDir}/dist/_veryfront`);
// A shared runtime also reads project files by their path inside the project.
for (const method of ["readFile", "exists", "stat", "readDir"] as const) {
  const original = adapter.fs[method].bind(adapter.fs) as (path: string) => never;
  adapter.fs[method] = (path: string) =>
    original(path.startsWith("/") ? path : `${projectDir}/${path}`);
}
// The filesystem of a shared runtime: it serves many projects and enters one per request.
Object.assign(adapter.fs, {
  getUnderlyingAdapter: () => adapter.fs,
  isVeryfrontAdapter: () => true,
  isMultiProjectMode: () => true,
  isContextualMode: () => false,
  isFixedProjectMode: () => false,
  sourceSnapshotFreshnessOptionsVersion: 1,
  ensureSourceSnapshotFresh: () => Promise.resolve(),
  getSourceSnapshotFingerprint: () => "marker-source",
  runWithContext: (
    projectSlug: string,
    token: string,
    operation: () => Promise<unknown>,
    projectId?: string,
    options?: Record<string, unknown>,
  ) => runWithRequestContext({ projectSlug, projectId, token, ...options }, operation),
});

// Run from source, project code also reads the framework from disk. A compiled
// server embeds it. The process a worker runs in stays the pool's decision.
// These projects import only framework sources. Auditing node_modules for
// every worker also races deno cache replacing its .bin symlinks.
const frameworkPaths = ["src", "react", "extensions"]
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
          // The framework imports React from here, also for its workflow module.
          import: ["esm.sh:443"],
        },
      });
    },
  }),
);

const handler = createVeryfrontHandler(projectDir, adapter, {
  projectDir,
  allowHostProjectCodeExecution: isHostProjectExecutionOverrideEnabled(),
  config: { fs: { veryfront: { proxyMode: true } } },
});
const app = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, handler);

async function request(kind: string, path: string, init: RequestInit = {}): Promise<void> {
  const report: Record<string, unknown> = { kind };
  try {
    const response = await fetch(`http://127.0.0.1:${app.addr.port}${path}`, {
      ...init,
      headers: {
        "x-project-slug": PROJECT_SLUG,
        "x-project-id": PROJECT_ID,
        "x-token": "fixture-token",
        "x-environment-id": "fixture-environment",
        "x-environment-name": "production",
        "x-environment": "production",
        "x-release-id": RELEASE_ID,
        ...init.headers as Record<string, string>,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    report.status = response.status;
    report.body = await response.text();
  } catch (error) {
    report.body = `no response: ${error}`;
  }
  console.log(`report ${JSON.stringify(report)}`);
}

function signed(kind: string, runId: string, action: string, body: string): Promise<void> {
  return signedPost(kind, `/api/control-plane/runs/${runId}/${action}`, runId, body);
}

async function signedPost(
  kind: string,
  path: string,
  requestId: string,
  body: string,
): Promise<void> {
  const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
    audience: PROJECT_SLUG,
    projectId: PROJECT_ID,
    requestId,
    requestPath: path,
  });
  Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", publicKeyPem);
  await request(kind, path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-veryfront-control-plane-jws": jws },
    body,
  });
}

function execute(kind: string, runKind: string, target: string, config?: Record<string, unknown>) {
  const runId = `run_${kind}`;
  return signed(
    kind,
    runId,
    "execute",
    JSON.stringify({ runId, kind: runKind, target, projectId: PROJECT_ID, input: {}, config }),
  );
}

/** A control-plane request about the project itself. No run belongs to it. */
function describeProject(kind: string, path: string, fields: Record<string, unknown> = {}) {
  const body = { requestId: kind, projectId: PROJECT_ID, surface: "studio", ...fields };
  return signedPost(kind, `/api/control-plane/${path}`, kind, JSON.stringify(body));
}

/** Requests that need to know a project's routes, and do not run them. */
async function requestRouteDescriptions(): Promise<void> {
  await request("openapi", "/_openapi.json");
  await request("options", "/api/marker", { method: "OPTIONS" });
}

console.log(`server ${Deno.pid}`);
if (project === "app-router") {
  await request("agent-list", "/api/agents");
  await request("agent-metadata", "/api/agents/marker");
  await request("api-route", "/api/marker");
  await request("page", "/");
  await request("mdx-page", "/notes");
  await request("not-found-page", "/missing");
  await request("error-page", "/broken");
  await describeProject("control-plane-list", "agents/list");
  await describeProject("direct-tool", "tools/run", {
    toolId: "marker",
    arguments: {},
    userId: "viewer",
  });
  await execute("tool", "tool", "tool:marker");
  await execute("task", "task", "task:marker");
  await execute("workflow", "workflow", "workflow:marker");
  await execute("eval", "task", "task:eval", { eval_id: "eval:marker" });
  await signed(
    "agent",
    "run_agent",
    "stream",
    createAgentStreamRequestBody({
      agentId: "marker",
      runId: "run_agent",
      project: { projectId: PROJECT_ID, projectSlug: PROJECT_SLUG },
      agentSource: { type: "release", releaseId: RELEASE_ID },
      tools: [],
      context: [],
    }),
  );
  await requestRouteDescriptions();
} else if (project === "pages-router") {
  await request("pages-api-route", "/api/marker");
  await request("pages-page", "/");
  await request("page-data", "/data");
  await requestRouteDescriptions();
} else {
  await request("middleware", "/api/marker");
  await request("middleware-options", "/api/marker", { method: "OPTIONS" });
}

// Work that continues after its answer reports here.
await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
await getWorkerPool().shutdown();
// Runtime caches keep unrelated timers alive after the last request.
Deno.exit(0);
