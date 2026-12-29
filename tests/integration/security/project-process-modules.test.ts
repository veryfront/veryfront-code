// @veryfront-test runtime-guarded-deno
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withEnv, withTempDir } from "#veryfront/testing/deno-compat.ts";
import { join } from "#veryfront/compat/path";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { WorkerPool } from "#veryfront/security/sandbox/worker-pool.ts";
import type {
  InspectApiRouteMethodsRequest,
  PreparedWorkerModule,
} from "#veryfront/security/sandbox/worker-types.ts";

const PROCESS = {
  WORKER_ISOLATION_PROCESS: "1",
  WORKER_ISOLATION_PROCESS_LAUNCHER: "/usr/bin/env",
};
const IN_SERVER = { ...PROCESS, WORKER_ISOLATION_PROCESS: "0" };
const REFUSED = "runs only in a process of its project";

const source = `export function GET() { return new Response("ok"); }`;
const plain: PreparedWorkerModule = { source, sha256: await computeHash(source) };
const marked: PreparedWorkerModule = Object.freeze({ ...plain, runsIn: "project-process" });

/** A pool, and what one of its workers answers for `module`. */
async function withPool(
  run: (inspect: (module: PreparedWorkerModule) => Promise<string>) => Promise<void>,
): Promise<void> {
  await withTempDir(async (projectDir) => {
    const pool = new WorkerPool();
    try {
      await run(async (module) => {
        const request: InspectApiRouteMethodsRequest = {
          type: "inspect-api-route-methods",
          id: crypto.randomUUID(),
          module,
          modulePath: join(projectDir, "app/api/value/route.ts"),
          projectDir,
          sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
        };
        return (await pool.execute("project", [projectDir], request)).type;
      });
    } finally {
      await pool.shutdown();
    }
  });
}

describe("integration/security modules for a process of their project", () => {
  it("run in that process, like every other module", () =>
    withEnv(PROCESS, () =>
      withPool(async (inspect) => {
        assertEquals(await inspect(marked), "api-route-methods");
        assertEquals(await inspect(plain), "api-route-methods");
      })));

  it("are refused by a worker inside the server, which runs other modules", () =>
    withEnv(IN_SERVER, () =>
      withPool(async (inspect) => {
        await assertRejects(() => inspect(marked), Error, REFUSED);
        assertEquals(await inspect(plain), "api-route-methods");
        await assertRejects(() => inspect(marked), Error, REFUSED);
      })));

  it("are refused by a worker that was started before the setting changed", () =>
    withPool(async (inspect) => {
      await withEnv(IN_SERVER, () => inspect(plain));
      await withEnv(PROCESS, () => assertRejects(() => inspect(marked), Error, REFUSED));
    }));

  it("are refused with a mark that is not known", () =>
    withEnv(PROCESS, () =>
      withPool(async (inspect) => {
        const unknown = { ...plain, runsIn: "elsewhere" } as unknown as PreparedWorkerModule;
        await assertRejects(() => inspect(unknown), Error, REFUSED);
      })));
});
