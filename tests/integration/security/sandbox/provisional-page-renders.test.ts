/**
 * What a page may send while its render is provisional, on real workers.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import {
  ProvisionalRender,
  ProvisionalWriteError,
} from "#veryfront/security/sandbox/provisional-render.ts";
import { WorkerPool, WorkerPoolLimitError } from "#veryfront/security/sandbox/worker-pool.ts";
import type { RenderSSRRequest } from "#veryfront/security/sandbox/worker-types.ts";
import { join } from "#veryfront/compat/path";
import { computeHash } from "#veryfront/utils";

const testSuite = isDeno ? describe : describe.skip;
const RENDERER = new URL("../../../../extensions/ext-react-ssr/src/", import.meta.url);

/** Waits for `/wait/<name>` until the test opens it, and records everything else. */
function startTarget() {
  const seen: string[] = [];
  const headers: Headers[] = [];
  const doors = new Map<string, PromiseWithResolvers<void>>();
  const arrivals = new Map<string, PromiseWithResolvers<void>>();
  const of = (map: typeof doors, name: string) => {
    const existing = map.get(name) ?? Promise.withResolvers<void>();
    map.set(name, existing);
    return existing;
  };
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
    const { pathname } = new URL(request.url);
    headers.push(request.headers);
    if (pathname.startsWith("/wait/")) {
      const name = pathname.slice("/wait/".length);
      of(arrivals, name).resolve();
      await of(doors, name).promise;
      return new Response("open");
    }
    seen.push(`${request.method} ${pathname}`);
    of(arrivals, pathname).resolve();
    return new Response("ok");
  });
  return {
    seen,
    headers,
    port: server.addr.port,
    open: (name: string) => of(doors, name).resolve(),
    arrived: (name: string) => of(arrivals, name).promise,
    [Symbol.asyncDispose]: async () => {
      for (const door of doors.values()) door.resolve();
      await server.shutdown();
    },
  };
}

async function pageRequest(dir: string, source: string): Promise<RenderSSRRequest> {
  return {
    type: "render-ssr",
    id: crypto.randomUUID(),
    pageModulePath: join(dir, "page.mjs"),
    pageModule: { source, sha256: await computeHash(source) },
    layoutModulePaths: [],
    layoutModules: [],
    layoutProps: [],
    pageProps: {},
    pageRender: {
      router: {
        domain: "http://localhost",
        path: "/",
        pathname: "/",
        params: {},
        query: {},
        isPreview: false,
      },
      pageContext: {},
    },
    delivery: "string",
    sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
  };
}

testSuite("provisional page renders", () => {
  let pool: WorkerPool | undefined;

  beforeEach(() => Deno.env.set("WORKER_ISOLATION_PROCESS", "1"));

  afterEach(async () => {
    Deno.env.delete("WORKER_ISOLATION_PROCESS");
    await pool?.shutdown();
    pool = undefined;
  });

  function start(config: ConstructorParameters<typeof WorkerPool>[0] = {}): WorkerPool {
    pool = new WorkerPool({ allowInternalEgress: true, ...config }, {
      resolveIsolatedSsrRendererProvider: () => ({
        moduleUrl: new URL("worker-renderer.ts", RENDERER).href,
        readRootUrls: [RENDERER.href],
      }),
    });
    return pool;
  }

  it("sends what an accepted page left behind, also from a timer", () =>
    withTempDir(async (dir) => {
      await using target = startTarget();
      const url = `http://127.0.0.1:${target.port}`;
      const page = await pageRequest(
        dir,
        `export default function Page() {
  fetch("${url}/wait/accepted").then(() => {
    setTimeout(() => fetch("${url}/late", { method: "POST", body: "1" }), 20);
  });
  return "page";
}`,
      );
      const render = new ProvisionalRender();
      const result = await start().execute("site", [dir], page, { provisional: render });
      assertEquals(result.type, "ssr-result");
      assert(render.begun);
      assert(render.accept());
      // Another page that is still undecided does not hold the request back.
      const other = new ProvisionalRender();
      const waiting = pool!.execute(
        "site",
        [dir],
        await pageRequest(
          dir,
          `export default async function Page() {
  await fetch("${url}/wait/other");
  return "other";
}`,
        ),
        { provisional: other },
      );
      await target.arrived("other");
      target.open("accepted");
      await target.arrived("/late");
      target.open("other");
      assertEquals((await waiting).type, "ssr-result");
      assert(other.accept());
      assertEquals(target.seen, ["POST /late"]);
      for (const headers of target.headers) {
        assertEquals([...headers.keys()].filter((name) => name.startsWith("x-veryfront")), []);
      }
    }));

  it("runs only in a worker with a process of its own", () =>
    withTempDir(async (dir) => {
      Deno.env.delete("WORKER_ISOLATION_PROCESS");
      const page = await pageRequest(dir, 'export default () => "page";');
      const render = new ProvisionalRender();
      await assertRejects(
        () => start().execute("site", [dir], page, { provisional: render }),
        Error,
        "takes no provisional render",
      );
      assertEquals(render.begun, false);
    }));

  it("does not take a worker that never started for a page that began", () =>
    withTempDir(async (dir) => {
      const page = await pageRequest(dir, 'export default () => "page";');
      const render = new ProvisionalRender();
      const running = start().execute("site", [dir], page, { provisional: render });
      running.catch(() => {});
      // The worker has the page, but its process has only just been asked for.
      while (!render.dispatched) await new Promise((resolve) => setTimeout(resolve));
      await pool!.shutdown();
      await assertRejects(() => running);
      assertEquals([render.dispatched, render.begun], [true, false]);
    }));

  it("still knows that a page had begun after its process ended", () =>
    withTempDir(async (dir) => {
      await using target = startTarget();
      const page = await pageRequest(
        dir,
        `export default async function Page() {
  await fetch("http://127.0.0.1:${target.port}/wait/begun");
  return "page";
}`,
      );
      const render = new ProvisionalRender();
      const running = start().execute("site", [dir], page, { provisional: render });
      running.catch(() => {});
      await target.arrived("begun");
      await pool!.shutdown();
      await assertRejects(() => running);
      assert(render.begun);
    }));

  it("refuses a request that can't be repeated and ends undecided pages", () =>
    withTempDir(async (dir) => {
      await using target = startTarget();
      const url = `http://127.0.0.1:${target.port}`;
      const reader = new ProvisionalRender();
      const pages = start();
      const reading = pages.execute(
        "site",
        [dir],
        await pageRequest(
          dir,
          `export default async function Page() {
  await fetch("${url}/wait/reader");
  return "reader";
}`,
        ),
        { provisional: reader },
      );
      const read = assertRejects(() => reading, ProvisionalWriteError);
      await target.arrived("reader");
      const writer = new ProvisionalRender();
      const page = await pageRequest(
        dir,
        `export default async function Page() {
  await fetch("${url}/get");
  try { await fetch("${url}/write", { method: "POST", body: "1" }); } catch {}
  return "written";
}`,
      );
      await assertRejects(
        () =>
          pages.execute("site", [dir], page, {
            provisional: writer,
          }),
        ProvisionalWriteError,
      );
      await read;
      assertEquals(writer.accept(), false);
      assertEquals(reader.accept(), false);
      assertEquals(target.seen, ["GET /get"]);
    }));

  it("refuses raw connections of an undecided page", async () => {
    await withTempDir(async (dir) => {
      await using target = startTarget();
      const page = await pageRequest(
        dir,
        `export default async function Page() {
  try {
    const conn = await Deno.connect({ hostname: "127.0.0.1", port: ${target.port} });
    await conn.write(new TextEncoder().encode("GET /raw HTTP/1.1\\r\\nhost: x\\r\\n\\r\\n"));
    await conn.read(new Uint8Array(1));
    conn.close();
  } catch {}
  return "raw";
}`,
      );
      const render = new ProvisionalRender();
      await assertRejects(
        () => start().execute("site", [dir], page, { provisional: render }),
        ProvisionalWriteError,
      );
      assertEquals(target.seen, []);
      assertEquals(
        (await pool!.execute("site", [dir], { ...page, id: "plain" })).type,
        "ssr-result",
      );
      assertEquals(target.seen, ["GET /raw"]);
    });
  });

  it("changes nothing for a page render that is not provisional", async () => {
    await withTempDir(async (dir) => {
      await using target = startTarget();
      const page = await pageRequest(
        dir,
        `export default async function Page() {
  await fetch("http://127.0.0.1:${target.port}/write", { method: "POST", body: "1" });
  return "written";
}`,
      );
      assertEquals((await start().execute("site", [dir], page)).type, "ssr-result");
      assertEquals(target.seen, ["POST /write"]);
    });
  });

  it("starts another worker for the next page and never waits for one", async () => {
    await withTempDir(async (dir) => {
      await using target = startTarget();
      const pages = start({ maxConcurrentRequestsPerWorker: 1 } as never);
      const page = await pageRequest(
        dir,
        `globalThis.count = 0;
export default async function Page() {
  if (++globalThis.count === 1) await fetch("http://127.0.0.1:${target.port}/wait/first");
  return "count " + globalThis.count;
}`,
      );
      const first = new ProvisionalRender();
      const running = pages.execute("site", [dir], page, { provisional: first });
      await target.arrived("first");
      const refused = new ProvisionalRender();
      await assertRejects(
        () => pages.execute("site", [dir], { ...page, id: "second" }, { provisional: refused }),
        WorkerPoolLimitError,
      );
      assertEquals(refused.begun, false);
      target.open("first");
      await running;
      first.discard();
      const next = await pages.execute("site", [dir], { ...page, id: "third" }, {
        provisional: new ProvisionalRender(),
      });
      assert(next.type === "ssr-result");
      assertEquals(next.html, "count 1");
    });
  });
});
