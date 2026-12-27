import "#veryfront/schemas/_test-setup.ts";
import { assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { ExecutorDiscoveryError } from "./executor-discovery-schema.ts";
import { verifyExecutorSdkImports } from "./executor-discovery-sdk.ts";

const base = "file:///runtime/node_modules/veryfront/esm/src/";
const backend = base + "agent/hosted/executor-discovery-node.js";
const resolveSdk = (id: string) => base + (id === "veryfront" ? "index.js" : "agent/index.js");
const canonical = (path: string) => Promise.resolve(path);

describe("selected executor SDK imports", () => {
  it("accepts the executor's own public exports", async () => {
    await verifyExecutorSdkImports(backend, resolveSdk, canonical);
  });

  it("binds a TypeScript executor to its source exports only", async () => {
    const source = backend.replace(/\.js$/, ".ts");
    const resolveSource = (name: string) => resolveSdk(name).replace(/\.js$/, ".ts");
    await verifyExecutorSdkImports(source, resolveSource, canonical);
    await assertRejects(
      () => verifyExecutorSdkImports(source, resolveSdk, canonical),
      ExecutorDiscoveryError,
    );
    await assertRejects(
      () => verifyExecutorSdkImports(backend, resolveSource, canonical),
      ExecutorDiscoveryError,
    );
  });

  for (const id of ["veryfront", "veryfront/agent"]) {
    for (
      const substitute of [
        "file:///project/node_modules/veryfront/esm/src/index.js",
        "file:///runtime/node_modules/veryfront/esm/src/other.js",
        resolveSdk(id) + "?copy",
        "",
      ]
    ) {
      it(`rejects ${id} resolved as ${substitute || "missing"}`, async () => {
        await assertRejects(
          () =>
            verifyExecutorSdkImports(
              backend,
              (name) => name === id ? substitute : resolveSdk(name),
              canonical,
            ),
          ExecutorDiscoveryError,
        );
      });
    }
    it(`rejects a failed ${id} resolution before project fallback`, async () => {
      await assertRejects(() =>
        verifyExecutorSdkImports(backend, (name) => {
          if (name === id) throw new Error("missing");
          return resolveSdk(name);
        }, canonical), ExecutorDiscoveryError);
    });
    it(`rejects a redirected ${id} export`, async () => {
      await assertRejects(
        () =>
          verifyExecutorSdkImports(backend, resolveSdk, (path) =>
            Promise.resolve(
              path === new URL(resolveSdk(id)).pathname ? "/project/other.js" : path,
            )),
        ExecutorDiscoveryError,
      );
    });
  }
});
