/**
 * Subprocess fixture for `runner-api-route.test.ts`.
 *
 * Serves one project through the hosted proxy runtime, in all but the control
 * scenario without the host execution grant. Every code file of the project marks the process that
 * evaluates it. The scenario is the first argument.
 */
import "../../_helpers/contract-init.ts";
import "#veryfront/transforms/mdx/compiler/__tests__/content-processor-setup.ts";
import { assert, assertEquals, assertNotEquals } from "#veryfront/testing/assert.ts";
import {
  getCurrentRequestContext,
  runWithRequestContext,
} from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { createVeryfrontHandler } from "#veryfront/server/runtime-handler/index.ts";
import { resetApiHandler } from "#veryfront/server/handlers/request/api/pages-api-handler.ts";
import { skillRegistry } from "#veryfront/skill/registry.ts";
import { __setCompiledServerForTests } from "#veryfront/security/project-execution.ts";
import { getWorkerPool } from "#veryfront/security/sandbox/worker-pool.ts";

const scenario = Deno.args[0];
// The route of this scenario reads a variable key, which a compiled server accepts.
if (scenario === "runner-text") __setCompiledServerForTests(true);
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

const MARKER = "__projectCodeEvaluated";
const mark = (file: string) => `(globalThis.${MARKER} ??= []).push(${JSON.stringify(file)});\n`;

const projectDir = "/virtual/app";
const outsideDir = await Deno.makeTempDir({ prefix: "vf-outside-" });
const outsideFile = `${outsideDir}/outside.txt`;
await Deno.writeTextFile(outsideFile, "outside");
let internalRequests = 0;
const internal = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, () => {
  internalRequests += 1;
  return new Response("export default 'internal';", {
    headers: { "content-type": "text/javascript", connection: "close" },
  });
});
const internalOrigin = `http://127.0.0.1:${internal.addr.port}`;
if (scenario === "runner-text") {
  // Count any npm lookup without contacting a public registry.
  Deno.env.set("HOME", outsideDir);
  await Deno.writeTextFile(`${outsideDir}/.npmrc`, `@vf-runner-test:registry=${internalOrigin}/\n`);
}
const siblingSocket = `${outsideDir}/control.sock`;
let siblingConnections = 0;
const sibling = Deno.listen({ transport: "unix", path: siblingSocket });
void (async () => {
  for await (const connection of sibling) {
    siblingConnections += 1;
    connection.close();
  }
})();

// What each text answers when a route runs it, as part of its error.
const TEXT_ANSWERS: Record<string, { text: string; error: string }> = {
  "download an uncached npm package": {
    text: `return import("npm:@vf-runner-test/absent@1.0.0")`,
    error: "cached-only",
  },
  "import from another host": {
    text: `return import("https://modules.example.com/value.js")`,
    error: "Requires import access",
  },
  "import from an internal address": {
    text: `return import("${internalOrigin}/value.js")`,
    error: "Requires import access",
  },
  "import another host inside a data module": {
    text:
      `return import("data:text/javascript," + encodeURIComponent('import "${internalOrigin}/value.js"'))`,
    error: "Requires import access",
  },
  "read a file outside the project": {
    text: `return Deno.readTextFile("${outsideFile}")`,
    error: "Requires read access",
  },
  "read a file outside the project through node": {
    text: `return import("node:fs").then((fs) => fs.readFileSync("${outsideFile}", "utf8"))`,
    error: "Requires read access",
  },
  "write a file": {
    text: `return Deno.writeTextFile("${outsideDir}/written.txt", "x")`,
    error: "Requires write access",
  },
  "start a program": {
    text: `return new Deno.Command("/usr/bin/env").output()`,
    error: "Requires run access",
  },
  "signal another process": {
    text: `return Deno.kill(${Deno.pid}, "SIGCONT")`,
    error: "Requires run access",
  },
  "connect to another process": {
    text: `return Deno.connect({ transport: "unix", path: "${siblingSocket}" })`,
    error: "WorkerEgressBlockedError",
  },
  "connect to another process through node": {
    text: `return import("node:net").then((net) => new Promise((resolve, reject) => {
      const socket = net.connect("${siblingSocket}", () => resolve("connected"));
      socket.on("error", reject);
    }))`,
    error: "Requires read access",
  },
  "connect to an internal address": {
    text: `return Deno.connect({ hostname: "127.0.0.1", port: ${internal.addr.port} })`,
    error: "WorkerEgressBlockedError",
  },
  "connect to an internal address through node": {
    text: `return import("node:net").then((net) => new Promise((resolve, reject) => {
      const socket = net.connect(${internal.addr.port}, "127.0.0.1", () => resolve("connected"));
      socket.on("error", reject);
    }))`,
    error: "Requires net access",
  },
  "fetch an internal address": {
    text: `return fetch("${internalOrigin}/value.js").then((response) => {
      if (!response.ok) throw new Error("status " + response.status);
      return response.text();
    })`,
    error: "WorkerEgressBlockedError",
  },
  "open a web cache": {
    text: `return caches.open("pages")`,
    error: "The Cache API is not available here",
  },
  "look in every web cache": {
    text: `return CacheStorage.prototype.match.call(caches, "https://example.com/")`,
    error: "The Cache API is not available here",
  },
  "start a worker with more rights": {
    text: `return new Promise((resolve, reject) => {
      const url = "data:text/javascript," + encodeURIComponent(
        'try { postMessage({ env: Deno.env.toObject() }) } catch (e) { postMessage({ error: String(e) }) }');
      const worker = new Worker(url, { type: "module", deno: { permissions: "inherit" } });
      worker.onmessage = (event) =>
        event.data.error ? reject(new Error(event.data.error)) : resolve(event.data.env);
      worker.onerror = (event) => { event.preventDefault(); reject(new Error(event.message)); };
    })`,
    error: "Requires env access",
  },
};
const adapter = createMockAdapter();
// The hosted source adapter enters one project per request.
Object.assign(adapter.fs, {
  isMultiProjectMode: () => true,
  runWithContext: (
    projectSlug: string,
    token: string,
    operation: () => Promise<unknown>,
    projectId: string,
    options: { productionMode?: boolean; releaseId?: string | null; branch?: string | null },
  ) =>
    runWithCacheKeyContext(
      options.productionMode
        ? { projectId, mode: "production", versionId: options.releaseId ?? "release-1" }
        : { projectId, mode: "preview", versionId: options.branch ?? "main" },
      scenario === "runner-files"
        ? () => runWithRequestContext({ projectSlug, token, projectId, ...options }, operation)
        : operation,
    ),
});
adapter.env.set("VERYFRONT_API_BASE_URL", `${origin}/api`);
const articleFiles = {
  ...Object.fromEntries(Array.from({ length: 101 }, (_, i) => [
    "pages/blog/articles/" + i + ".mdx",
    "# Article " + i,
  ])),
  "pages/api/articles.ts": mark("articles") + `
    export async function GET(ctx) {
      const dir = "pages/blog/articles";
      const data = [];
      if (await ctx.fs.exists(dir)) {
        const info = await ctx.fs.stat(dir);
        if (!info.isDirectory || !(info.mtime instanceof Date)) throw new Error("Invalid directory metadata");
        for await (const entry of ctx.fs.readDir(dir)) {
          if (entry.isFile && entry.name.endsWith(".mdx")) {
            data.push(ctx.fs.readFile(dir + "/" + entry.name));
          }
        }
      }
      return ctx.json({ data: await Promise.all(data), pid: Deno.pid });
    }`,
};
const files: Record<string, string> = {
  "app/api/where/route.ts": mark("route") + `
    export function GET() {
      return Response.json({ pid: Deno.pid, evaluated: globalThis.${MARKER} });
    }
    export function OPTIONS() {
      return new Response(null, { status: 204, headers: { "x-authored": String(Deno.pid) } });
    }`,
  "app/about/page.tsx": mark("page") + "export default function About() { return null; }",
  "app/notes.md/page.tsx": mark("dotted page") + "export default function Notes() { return null; }",
  "README.md": "# Read me\n",
  "agents/writer.ts": mark("agent") + "throw new Error('evaluated');",
  "tools/send.ts": mark("tool") + "throw new Error('evaluated');",
  "skills/triage/SKILL.md": "---\nname: triage\ndescription: Sort requests\n---\nText.\n",
  ...(scenario === "runner-middleware"
    ? {
      "lib/policy.ts": `export const BLOCKED = "blocked";`,
      "middleware.ts": mark("middleware") + `
    import { BLOCKED } from "./lib/policy.ts";
    export default async (c, next) => {
      const mode = new URL(c.req.url).searchParams.get("mode");
      if (mode === BLOCKED) return c.json({ token: c.req.headers.get("x-token") }, { status: 401 });
      if (mode === "throws") throw new Error("middleware failed");
      if (mode === "exits") Deno.exit(1);
      if (mode === "exits-after") { await next(); Deno.exit(1); }
      const input = mode === "reads" ? await c.req.text() : "";
      const response = await next();
      if (mode === "rewrites") return new Response((await response.text()).toUpperCase());
      response.headers.set("x-middleware-pid", String(Deno.pid));
      response.headers.set("x-middleware-input", input);
      return response;
    };`,
      "app/api/echo/route.ts": `
    export async function POST(request) { return new Response(await request.text()); }`,
      "app/api/stream/route.ts": `
    export function GET() {
      const encoder = new TextEncoder();
      let sent = 0;
      return new Response(new ReadableStream({
        async pull(controller) {
          if (sent === 3) return controller.close();
          await new Promise((resolve) => setTimeout(resolve, 50));
          controller.enqueue(encoder.encode("part" + sent++ + ";"));
        },
      }));
    }`,
    }
    : {}),
  ...(scenario === "runner-text"
    ? {
      "app/api/text/route.ts": `
    const read = (table, key) => table[key];
    export async function POST(request) {
      const text = await request.text();
      try {
        const run = read(async () => {}, "constructor")(text);
        return Response.json({ pid: Deno.pid, value: String(await run()) });
      } catch (error) {
        return Response.json({ pid: Deno.pid, refused: String(error) });
      }
    }`,
    }
    : {}),
  ...(scenario === "middleware"
    ? { "middleware.ts": mark("middleware") + "export default (_ctx, next) => next();" }
    : {}),
};
for (const [path, source] of Object.entries(scenario === "runner-files" ? articleFiles : files)) {
  adapter.fs.files.set(`${projectDir}/${path}`, source);
  // Discovery of hosted source uses paths relative to the project.
  adapter.fs.files.set(path, source);
}

if (scenario === "runner-files") {
  const readFile = adapter.fs.readFile;
  Object.assign(adapter.fs, {
    isVeryfrontAdapter: () => true,
    getUnderlyingAdapter: () => adapter.fs,
    readFile: async (path: string) => {
      const content = await readFile(path);
      return path.endsWith(".mdx")
        ? content + " in " + getCurrentRequestContext()?.releaseId
        : content;
    },
  });
}

const handler = createVeryfrontHandler(projectDir, adapter, {
  projectDir,
  allowHostProjectCodeExecution: scenario === "granted",
  config: { fs: { veryfront: { proxyMode: true } } },
});
const app = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, handler);

let release = "release-1";
function request(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`http://127.0.0.1:${app.addr.port}${path}`, {
    ...init,
    headers: {
      authorization: "Bearer caller",
      "x-project-slug": "project-a",
      "x-project-id": "project-a",
      "x-token": "token-project-a",
      "x-environment-id": "env-project-a",
      "x-environment-name": "production",
      "x-environment": "production",
      "x-release-id": release,
      ...init.headers,
    },
  });
}

async function assertUnavailable(
  path: string,
  init?: RequestInit,
  detail = "project-execution-unavailable",
): Promise<void> {
  const response = await request(path, init);
  const body = await response.text();
  assertEquals(response.status, 503, `${path}: ${body}`);
  assert(body.includes("project-execution-unavailable") && body.includes(detail), body);
}

function assertHostLoadedNothing(): void {
  assertEquals(Reflect.get(globalThis, MARKER), undefined);
}

try {
  switch (scenario) {
    case "runner-files": {
      for (release of ["release-1", "release-2"]) {
        const response = await request("/api/articles");
        const body = await response.text();
        assertEquals(response.status, 200, body);
        const { data, pid } = JSON.parse(body);
        assertNotEquals(pid, Deno.pid);
        assertEquals(data.length, 101);
        assert(data.includes("# Article 0 in " + release));
        assert(data.includes("# Article 100 in " + release));
      }
      assertHostLoadedNothing();
      break;
    }
    case "runner": {
      const stat = adapter.fs.stat;
      let failed = false;
      adapter.fs.stat = (path) => {
        if (path === `${projectDir}/app` && !failed) {
          failed = true;
          return Promise.reject(new Error("lookup unavailable"));
        }
        return stat(path);
      };
      const unavailable = await request("/api/where");
      assertEquals(unavailable.status, 503);
      assertEquals(await unavailable.text(), "API route source is temporarily unavailable");
      assertEquals(unavailable.headers.get("retry-after"), "1");
      assertEquals(unavailable.headers.get("cache-control"), "no-store");
      assertHostLoadedNothing();

      const response = await request("/api/where");
      const body = await response.text();
      assertEquals(response.status, 200, body);
      const { pid, evaluated } = JSON.parse(body);
      assertNotEquals(pid, Deno.pid);
      assertEquals(evaluated, ["route"]);

      const skills = runWithCacheKeyContext(
        { projectId: "project-a", mode: "production", versionId: "release-1" },
        () => [...skillRegistry.getAll().keys()],
      );
      assertEquals(skills, ["triage"]);

      const options = await request("/api/where", { method: "OPTIONS" });
      await options.body?.cancel();
      assertEquals(options.status, 204);
      assertEquals(options.headers.get("x-authored"), String(pid));

      // Without a known environment, the route doesn't run.
      const noEnvironment = { headers: { "x-environment-id": "", "x-environment-name": "" } };
      await assertUnavailable("/api/where", noEnvironment);

      const missing = await request("/api/missing");
      await missing.body?.cancel();
      assertEquals(missing.status, 404);

      await assertUnavailable("/about", {}, "runs only a project's API routes");

      // A Markdown file is previewed without running code; a page is refused.
      const preview = { headers: { "x-environment": "preview", "x-environment-name": "preview" } };
      const readme = await request("/README.md", preview);
      const readmeBody = await readme.text();
      assertEquals(readme.status, 200, readmeBody);
      assert(readmeBody.includes("Read me</h1>"), readmeBody);
      await assertUnavailable("/notes.md", preview);
      await assertUnavailable("/README.md", {}, "runs only a project's API routes");
      assertHostLoadedNothing();
      break;
    }
    case "granted": {
      // The control: the same project leaves marks in a server that may run it.
      const response = await request("/api/where");
      assertEquals((await response.json()).pid, Deno.pid);
      assertEquals(
        [...new Set(Reflect.get(globalThis, MARKER) as string[])].sort(),
        ["agent", "route", "tool"],
      );
      break;
    }
    case "off": {
      await assertUnavailable("/api/where");
      await assertUnavailable("/about");
      assertEquals(Object.keys(getWorkerPool().getStats().workers), []);
      assertHostLoadedNothing();
      break;
    }
    case "runner-middleware": {
      const read = async (path: string, init?: RequestInit) => {
        const response = await request(path, init);
        return { status: response.status, headers: response.headers, body: await response.text() };
      };
      const allowed = await read("/api/where");
      assertEquals(allowed.status, 200, allowed.body);
      const middlewarePid = Number(allowed.headers.get("x-middleware-pid"));
      assert(middlewarePid > 0);
      for (const pid of [middlewarePid, JSON.parse(allowed.body).pid]) {
        assertNotEquals(pid, Deno.pid);
      }

      const blocked = await read("/api/where?mode=blocked");
      assertEquals([blocked.status, blocked.body], [401, `{"token":null}`]);
      assertEquals((await read("/about?mode=blocked")).status, 401);
      const rewritten = await read("/api/where?mode=rewrites");
      assert(rewritten.body.startsWith(`{"PID":`), rewritten.body);

      const echoed = await read("/api/echo?mode=reads", { method: "POST", body: "hello" });
      assertEquals([echoed.headers.get("x-middleware-input"), echoed.body], ["hello", "hello"]);
      assertEquals((await read("/api/stream")).body, "part0;part1;part2;");

      const options = await read("/api/where", { method: "OPTIONS" });
      assertEquals(options.status, 204);
      assert(options.headers.get("x-authored") && options.headers.get("x-middleware-pid"));

      // Middleware that fails decides nothing, so the request ends there.
      assertEquals((await read("/api/where?mode=throws")).status, 500);
      for (const mode of ["exits", "exits-after"]) {
        await assertUnavailable(`/api/where?mode=${mode}`, {}, "Project middleware gave no answer");
      }
      assertEquals((await read("/api/where")).status, 200);

      // Without a known environment, middleware doesn't run.
      const noEnvironment = { headers: { "x-environment-id": "", "x-environment-name": "" } };
      await assertUnavailable("/api/where?mode=blocked", noEnvironment);

      const { stat } = adapter.fs;
      adapter.fs.stat = (path) =>
        path.includes("middleware.")
          ? Promise.reject(new Error("source unavailable"))
          : stat.call(adapter.fs, path);
      release = "release-2";
      await assertUnavailable("/api/where", {}, "Project middleware gave no answer");
      adapter.fs.stat = stat;
      assertEquals((await read("/api/where")).status, 200);

      adapter.fs.files.delete(`${projectDir}/middleware.ts`);
      adapter.fs.files.delete("middleware.ts");
      release = "release-3";
      const without = await read("/api/where");
      assertEquals([without.status, without.headers.has("x-middleware-pid")], [200, false]);
      assertHostLoadedNothing();
      break;
    }
    case "runner-text": {
      const run = async (text: string) => {
        const response = await request("/api/text", { method: "POST", body: text });
        const body = await response.text();
        assertEquals(response.status, 200, body);
        return JSON.parse(body) as { pid: number; value?: string; refused?: string };
      };
      // The control: the text does run, in a process of the project's own.
      const control = await run("return 6 * 7");
      assertEquals(control.value, "42", JSON.stringify(control));
      assertNotEquals(control.pid, Deno.pid);
      // This project has no variables of its own.
      const environment = await run(
        `return JSON.stringify([Deno.env.toObject(), {...process.env}, Deno.env.has("VERYFRONT_API_INTERNAL_PASS")])`,
      );
      assertEquals(environment.value, "[{},{},false]", JSON.stringify(environment));

      const check = await run(`return [typeof caches, "caches" in globalThis].join()`);
      assertEquals(check.value, "object,true", JSON.stringify(check));

      const others: string[] = [];
      for (const [name, { text, error }] of Object.entries(TEXT_ANSWERS)) {
        const { refused, value } = await run(text);
        if (!refused?.includes(error)) others.push(`${name}: ${refused ?? value}`);
      }
      assertEquals(others, []);
      assertEquals([internalRequests, siblingConnections], [0, 0]);
      assertHostLoadedNothing();
      break;
    }
    case "middleware": {
      await assertUnavailable("/api/where");
      await assertUnavailable("/api/where", { method: "OPTIONS" });

      // A failed hosted search must propagate through stat even if exists returns false.
      const { exists, stat } = adapter.fs;
      const isMiddleware = (path: string) => path.includes("/middleware.");
      adapter.fs.exists = (path) =>
        isMiddleware(path) ? Promise.resolve(false) : exists.call(adapter.fs, path);
      adapter.fs.stat = (path) =>
        isMiddleware(path)
          ? Promise.reject(new Error("source unavailable"))
          : stat.call(adapter.fs, path);
      await assertUnavailable("/api/where");
      Object.assign(adapter.fs, { exists, stat });
      await assertUnavailable("/api/where");

      // The control: only the middleware kept the route from the runner.
      adapter.fs.files.delete(`${projectDir}/middleware.ts`);
      adapter.fs.files.delete("middleware.ts");
      const response = await request("/api/where");
      const body = await response.text();
      assertEquals(response.status, 200, body);
      assertNotEquals(JSON.parse(body).pid, Deno.pid);
      assertHostLoadedNothing();
      break;
    }
    default:
      throw new Error(`Unknown scenario: ${scenario}`);
  }
} finally {
  await resetApiHandler();
  await getWorkerPool().shutdown();
  await app.shutdown();
  await control.shutdown();
  await internal.shutdown();
  sibling.close();
  await Deno.remove(outsideDir, { recursive: true });
}
// Runtime caches keep unrelated timers alive after the last request.
Deno.exit(0);
