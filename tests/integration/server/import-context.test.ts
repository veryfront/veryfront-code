import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import { withTempDir, writeTextFile } from "#veryfront/testing/deno-compat";
import net from "node:net";
import {
  getImportContextResetCount,
  withImportContextReset,
} from "#veryfront/platform/compat/import-context.ts";
import { loadMDXModule } from "#veryfront/rendering/ssr/mdx-module-loader.ts";
import { getProjectEnv, runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";

const SEEN_KEY = "__veryfrontImportContextTestSeen";
let moduleCount = 0;

/** A module that has not been evaluated in this process yet. */
function freshModule(body = ""): string {
  moduleCount++;
  const source = `${body}\n//${moduleCount}`;
  return `data:text/javascript,${encodeURIComponent(source)}`;
}

function scopeName(): string | undefined {
  return getProjectEnv("SCOPE");
}

/** Register runtime-started callbacks while `scope` is active. */
async function watchCallbacks(scope: string): Promise<() => Promise<Record<string, unknown>>> {
  const release = Promise.withResolvers<void>();
  const connected = Promise.withResolvers<void>();
  const server = net.createServer((socket) => {
    connected.resolve();
    void release.promise.then(() => socket.end("x"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  const seen: Record<string, unknown> = {};
  const pending: Promise<void>[] = [];

  runWithProjectEnv({ SCOPE: scope }, () => {
    const client = net.connect(port, "127.0.0.1");
    pending.push(
      new Promise((resolve) => {
        client.once("data", () => {
          seen.socket = scopeName() ?? null;
          client.destroy();
          resolve();
        });
      }),
    );
  });
  await connected.promise;

  return async () => {
    // Collection starts only after the caller has awaited every import and reset.
    runWithProjectEnv({ SCOPE: scope }, () => {
      const signal = AbortSignal.timeout(0);
      pending.push(
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            seen.abort = scopeName() ?? null;
            resolve();
          });
        }),
      );
    });
    release.resolve();
    await Promise.all(pending);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return seen;
  };
}

function assertOwnOrNone(seen: Record<string, unknown>, scope: string): void {
  const foreign = ["abort", "socket"].filter((callback) =>
    seen[callback] !== scope && seen[callback] !== null
  );
  assert(foreign.length === 0, `callbacks ran in another scope: ${JSON.stringify(seen)}`);
}

describe("withImportContextReset", () => {
  it("keeps another scope's import out of callbacks the runtime starts", async () => {
    const collect = await watchCallbacks("a");

    await runWithProjectEnv({ SCOPE: "b" }, async () => {
      await withImportContextReset(freshModule(), (address) => import(address));
      assertEquals(scopeName(), "b");
    });

    assertOwnOrNone(await collect(), "a");
  });

  it("evaluates the module in the importer's scope", async () => {
    const globals = globalThis as Record<string, unknown>;
    globals[SEEN_KEY] = scopeName;
    try {
      const module = await runWithProjectEnv(
        { SCOPE: "b" },
        () =>
          withImportContextReset(
            freshModule(`export const seen = globalThis.${SEEN_KEY}();`),
            (address) => import(address),
          ),
      );
      assertEquals(module.seen, "b");
    } finally {
      delete globals[SEEN_KEY];
    }
  });

  it("resets after concurrent imports from two scopes", async () => {
    const collect = await watchCallbacks("a");

    await Promise.all(["b", "c"].map((scope) =>
      runWithProjectEnv({ SCOPE: scope }, async () => {
        await withImportContextReset(freshModule("await Promise.resolve();"), (address) =>
          import(address));
        assertEquals(scopeName(), scope);
      })
    ));

    assertOwnOrNone(await collect(), "a");
  });

  it("resets after an import that throws", async () => {
    const collect = await watchCallbacks("a");

    await runWithProjectEnv({ SCOPE: "b" }, async () => {
      await assertRejects(
        () =>
          withImportContextReset(
            freshModule('throw new Error("load failed");'),
            (address) => import(address),
          ),
        Error,
        "load failed",
      );
    });

    assertOwnOrNone(await collect(), "a");
  });

  it("imports no empty module when the runtime answers from its module cache", async () => {
    const specifier = freshModule();
    await withImportContextReset(specifier, (address) => import(address));
    const resets = getImportContextResetCount();

    await withImportContextReset(specifier, (address) => import(address));
    await withImportContextReset(specifier, (address) => import(address));

    assertEquals(getImportContextResetCount(), resets);
  });

  it("resets once for a module that cannot be found", async () => {
    const resets = getImportContextResetCount();
    const missing = new URL(`./missing-${crypto.randomUUID()}.js`, import.meta.url).href;

    for (let attempt = 0; attempt < 3; attempt++) {
      await assertRejects(() => withImportContextReset(missing, (address) => import(address)));
    }

    assertEquals(getImportContextResetCount(), resets + 1);
  });

  it("resets once for a module whose evaluation keeps failing from the cache", async () => {
    const failing = freshModule('throw "evaluation failed";');
    const resets = getImportContextResetCount();

    for (let attempt = 0; attempt < 3; attempt++) {
      await assertRejects(() => withImportContextReset(failing, (address) => import(address)));
    }

    assertEquals(getImportContextResetCount(), resets + 1);
  });

  it("resets when a dependency fails to load during evaluation", async () => {
    const missing = new URL(`./missing-${crypto.randomUUID()}.js`, import.meta.url).href;
    const collect = await watchCallbacks("a");

    await runWithProjectEnv({ SCOPE: "b" }, async () => {
      await assertRejects(() =>
        withImportContextReset(
          freshModule(`await import(${JSON.stringify(missing)});`),
          (address) => import(address),
        )
      );
    });

    assertOwnOrNone(await collect(), "a");
  });

  it("resets after the MDX loader imports a compiled page", async () => {
    await withTempDir(async (dir) => {
      const modulePath = `${dir}/page.mjs`;
      await writeTextFile(modulePath, "export default function Page() { return null; }\n");
      const collect = await watchCallbacks("a");

      await runWithProjectEnv({ SCOPE: "b" }, async () => {
        const module = await loadMDXModule(modulePath);
        assertEquals(typeof module.default, "function");
      });

      assertOwnOrNone(await collect(), "a");
    });
  });
});
