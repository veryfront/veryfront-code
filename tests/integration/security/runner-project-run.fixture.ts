/**
 * Subprocess fixture for `runner-project-run.test.ts`.
 *
 * Runs a task and an eval of one project through the hosted proxy runtime,
 * without the host execution grant. Every code file of the project marks the
 * process that evaluates it. The scenario is the first argument.
 */
import "../../_helpers/contract-init.ts";
import { Buffer } from "node:buffer";
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { createVeryfrontHandler } from "#veryfront/server/runtime-handler/index.ts";
import { createControlPlaneSignature } from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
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

const control = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen() {} },
  () => Response.json({ data: [] }, { headers: { connection: "close" } }),
);
const origin = `http://127.0.0.1:${control.addr.port}`;
Deno.env.set("VERYFRONT_HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS", origin);
Deno.env.set("VERYFRONT_API_BASE_URL", `${origin}/api`);

const PROJECT = "project-a";
const MARKER = "__projectCodeEvaluated";
const mark = `globalThis.${MARKER} = true;\n`;
const projectDir = "/virtual/app";
const adapter = createMockAdapter();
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
adapter.env.set("VERYFRONT_API_BASE_URL", `${origin}/api`);
const files: Record<string, string> = {
  "tasks/where.ts": mark + "export default { run: () => ({ pid: Deno.pid }) };",
  "evals/where.eval.ts": mark + `
    import { datasets, evalDataset } from "veryfront/eval";
    export default evalDataset({
      id: "eval:where",
      dataset: datasets.inline([{ id: "one", input: "x" }]),
      check: () => {
        if (Deno.pid === ${Deno.pid}) throw new Error("ran in the server's process");
      },
    });`,
  "agents/writer.ts": mark + "throw new Error('evaluated');",
};
for (const [path, source] of Object.entries(files)) {
  adapter.fs.files.set(`${projectDir}/${path}`, source);
  // Discovery of hosted source uses paths relative to the project.
  adapter.fs.files.set(path, source);
}

// Observe the bytes the host writes to each runner, including bootstrap and binary
// data. A credential in an unused field still reaches the project process.
const streams: Buffer[][] = [];
const listen = Deno.listen;
Deno.listen = new Proxy(listen, {
  apply(target, receiver, args) {
    const listener: Deno.Listener = Reflect.apply(target, receiver, args);
    if (listener.addr.transport !== "unix" || !listener.addr.path.endsWith("/control.sock")) {
      return listener;
    }
    const accept = listener.accept.bind(listener);
    listener.accept = async () => {
      const connection = await accept();
      const chunks: Buffer[] = [];
      streams.push(chunks);
      const write = connection.write.bind(connection);
      connection.write = async (data) => {
        const written = await write(data);
        chunks.push(Buffer.from(data.subarray(0, written)));
        return written;
      };
      return connection;
    };
    return listener;
  },
});

const credentials = {
  bearer: crypto.randomUUID(),
  api: crypto.randomUUID(),
  inference: crypto.randomUUID(),
};
const taskId = `task-${crypto.randomUUID()}`;
const evalId = `eval-${crypto.randomUUID()}`;

const handler = createVeryfrontHandler(projectDir, adapter, {
  projectDir,
  allowHostProjectCodeExecution: false,
  config: { fs: { veryfront: { proxyMode: true } } },
});
const app = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, handler);

async function execute(
  runId: string,
  request: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const path = `/api/control-plane/runs/${runId}/execute`;
  const body = JSON.stringify({ runId, projectId: PROJECT, kind: "task", ...request });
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
      authorization: `Bearer ${credentials.bearer}`,
      "x-token": credentials.api,
      // Managed tasks with inference also require a live run event writer.
      ...(runId === evalId ? { "x-veryfront-inference-token": credentials.inference } : {}),
      "x-environment-id": "env-project-a",
      "x-environment-name": "production",
      "x-environment": "production",
      "x-release-id": "release-1",
    },
    body,
  });
  const text = await response.text();
  assert(text.startsWith("{"), `${response.status}: ${text}`);
  return JSON.parse(text);
}

try {
  const task = await execute(taskId, { target: "task:where" });
  const evaluation = await execute(evalId, {
    target: "task:eval",
    config: { eval_id: "eval:where" },
  });
  if (scenario === "runner") {
    const messages = streams.map((chunks) => Buffer.concat(chunks));
    for (const id of [taskId, evalId]) {
      assert(messages.some((bytes) => bytes.includes(id)), "Missing run from captured traffic");
    }
    for (const [name, value] of Object.entries(credentials)) {
      assert(!messages.some((bytes) => bytes.includes(value)), `${name} credential reached runner`);
    }
    assertEquals(task.success, true, JSON.stringify(task));
    assertNotEquals((task.result as { pid: number }).pid, Deno.pid);
    // The report goes to an HTTPS endpoint only, which this fixture has not.
    assertStringIncludes(String(evaluation.error), "Eval report upload failed");
    assertEquals((evaluation.result as { passed: number }).passed, 1);
  } else {
    for (const refused of [task, evaluation]) {
      assertEquals(refused.success, false, JSON.stringify(refused));
      assertStringIncludes(JSON.stringify(refused), Deno.args[1]!);
    }
    assertEquals(Object.keys(getWorkerPool().getStats().workers), []);
  }
  assertEquals(Reflect.get(globalThis, MARKER), undefined);
} finally {
  Deno.listen = listen;
  await getWorkerPool().shutdown();
  await app.shutdown();
  await control.shutdown();
}
// Runtime caches keep unrelated timers alive after the last request.
Deno.exit(0);
