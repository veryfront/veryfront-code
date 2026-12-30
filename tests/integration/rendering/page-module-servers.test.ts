import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { encodeBase64Bytes } from "#veryfront/utils/base64url.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";

const ROOT = new URL("../../../", import.meta.url).pathname;
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const TOP = `const top = process.env.GREETING;`;
const page = `import { helper } from "../../lib/helper.ts"; ${TOP}
export default function Page() { return <pre>{"value " + top + " " + helper}</pre>; }`;
const FILES: Record<string, string> = {
  "package.json": `{"name":"project-a","type":"module"}`,
  "lib/helper.ts": `export const helper = process.env.GREETING;`,
  "app/layout.tsx": `${TOP}
export default function Root({ children }) {
  return <html lang="en"><body data-layout={top}><main>{children}</main></body></html>;
}`,
  "app/tsx/page.tsx": page,
  "app/client/page.tsx": `"use client";\n${page}`,
  "app/content/page.mdx":
    `import { helper } from "../../lib/helper.ts"\n\n<pre>{"value " + process.env.GREETING + " " + helper}</pre>\n`,
};

/** An API with one project, whose cache all servers share. */
function serveApi(cache: Map<string, string>) {
  const dates = { created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" };
  const file = (path: string) => ({
    id: path,
    version_id: "v1",
    release_id: "release-1",
    release_version: "1",
    environment_id: "e",
    environment_name: "production",
    path,
    content: FILES[path],
    size: FILES[path]!.length,
    type: "file",
    ...dates,
  });
  const page_info = { next: null, self: null, prev: null, first: null };
  const entry = (key: string) => ({ key, value: cache.get(key) ?? null, found: cache.has(key) });
  return Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
    const url = new URL(request.url);
    const path = decodeURIComponent(url.pathname);
    const [, cacheKey] = /\/cache\/entries\/(.+)$/.exec(path) ?? [];
    if (cacheKey === "read") {
      const { keys } = await request.json() as { keys: string[] };
      return Response.json({ data: keys.map(entry) });
    }
    if (cacheKey === "write") {
      const { entries } = await request.json() as { entries: { key: string; value: string }[] };
      for (const { key, value } of entries) cache.set(key, value);
      return Response.json({ data: entries.map(({ key }) => ({ key, success: true })) });
    }
    if (cacheKey && request.method === "PUT") {
      cache.set(cacheKey, (await request.json() as { value: string }).value);
      return Response.json({ success: true });
    }
    if (cacheKey) return Response.json(entry(cacheKey));
    const environment = url.searchParams.get("environment_id") ??
      /environments\/([^/]+)\/variables/.exec(path)?.[1];
    if (environment && path.includes("variables")) {
      return Response.json({ data: [{ key: "GREETING", value: environment }], page_info });
    }
    const [, name] = /\/files\/(.+)$/.exec(path) ?? [];
    if (name && FILES[name] !== undefined) return Response.json(file(name));
    if (path.endsWith("/files")) {
      const pattern = url.searchParams.get("pattern") ?? "*";
      const matcher = new RegExp(
        `^${pattern.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`,
      );
      const data = Object.keys(FILES).filter((path) => matcher.test(path)).map(file);
      return Response.json({ release_id: "release-1", release_version: "1", data, page_info });
    }
    if (/\/projects\/[^/]+$/.test(path)) {
      return Response.json({
        id: PROJECT_ID,
        slug: "project-a",
        name: "Project A",
        provider: "veryfront",
        layout: "default",
        ...dates,
      });
    }
    return Response.json({ error: "Not Found", status: 404 }, { status: 404 });
  });
}

async function createPublicKey(): Promise<string> {
  const { publicKey } = await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ]) as CryptoKeyPair;
  const bytes = new Uint8Array(await crypto.subtle.exportKey("spki", publicKey));
  return `-----BEGIN PUBLIC KEY-----\n${encodeBase64Bytes(bytes)}\n-----END PUBLIC KEY-----`;
}

/** Opens each path in each environment, in order, on a server process of its own. */
async function visit(api: string, environments: string[], paths: string[]) {
  const cwd = await makeTempDir();
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const { port } = listener.addr as Deno.NetAddr;
  listener.close();
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      ..."run --no-check -A --unstable-worker-options --unstable-net --config".split(" "),
      `${ROOT}deno.json`,
      `${ROOT}cli/main.ts`,
      ..."serve --mode=production --hostname=127.0.0.1 -p".split(" "),
      String(port),
    ],
    cwd,
    clearEnv: true,
    env: {
      PATH: Deno.env.get("PATH") ?? "",
      HOME: Deno.env.get("HOME") ?? "",
      ...(Deno.env.has("DENO_DIR") ? { DENO_DIR: Deno.env.get("DENO_DIR")! } : {}),
      NODE_ENV: "production",
      LOG_FORMAT: "json",
      VERYFRONT_CACHE_DIR: `${cwd}/.cache`,
      PROXY_MODE: "1",
      PRODUCTION_MODE: "1",
      VERYFRONT_TRUST_FORWARDED_HEADERS: "1",
      VERYFRONT_API_BASE_URL: `${api}/api`,
      VERYFRONT_HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS: api,
      VERYFRONT_API_INTERNAL_USER: "test-internal-user",
      VERYFRONT_API_INTERNAL_PASS: "test-internal-pass",
      VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION: "1",
      CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY: await createPublicKey(),
    },
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  let log = "";
  const ready = Promise.withResolvers<void>();
  const read = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const bytes of stream) {
      log += decoder.decode(bytes, { stream: true });
      if (log.includes("Production server listening")) ready.resolve();
    }
  };
  const reading = Promise.all([read(child.stdout), read(child.stderr)]);
  const ended = reading.then(() => ready.reject(new Error(log.slice(-4000))));
  const shown = new Map<string, string>();
  try {
    await ready.promise;
    for (const environment of environments) {
      for (const path of paths) {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          headers: {
            "x-project-slug": "project-a",
            "x-project-id": PROJECT_ID,
            "x-token": "token-a",
            "x-forwarded-host": `${environment}.example.test`,
            "x-forwarded-proto": "https",
            "x-environment-id": environment,
            "x-environment-name": "production",
            "x-environment": "production",
            "x-release-id": "release-1",
          },
        });
        const html = await response.text();
        assertEquals(response.status, 200, log.slice(-4000));
        shown.set(`${environment} ${path}`, html);
      }
    }
  } finally {
    child.kill("SIGTERM");
    await child.status;
    await reading;
    await ended.catch(() => {});
    await Deno.remove(cwd, { recursive: true });
  }
  return shown;
}

describe("page modules on several servers", () => {
  it("shows the same pages when servers load the environments in another order", async () => {
    const cache = new Map<string, string>();
    const api = serveApi(cache);
    const origin = `http://127.0.0.1:${api.addr.port}`;
    const environments = ["first", "second", "third"];
    const paths = ["/tsx", "/client", "/content"];
    try {
      const one = await visit(origin, environments, paths);
      const other = await visit(origin, environments.toReversed(), paths);
      for (const shown of [one, other]) {
        for (const [name, html] of shown) {
          const [environment] = name.split(" ");
          assert(html.includes(`value ${environment} ${environment}`), name);
          assert(html.includes(`data-layout="${environment}"`), name);
          assert(!html.includes(".env-"), `${name} names a copy`);
        }
      }
      assert([...cache.keys()].some((key) => key.includes("ssr-module")), "no modules are shared");
      const named = [...cache].filter((entry) => entry.join().includes(".env-"));
      assertEquals(named.map(([key]) => key), []);
    } finally {
      await api.shutdown();
    }
  });
});
