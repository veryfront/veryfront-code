import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv } from "#veryfront/platform/compat/process/env.ts";
import { installDevApprovalGate } from "#veryfront/tool/approval-dev-gate.ts";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { store } from "../../../templates/files/docs-agent/store.ts";
import * as uploads from "../../../templates/files/docs-agent/app/api/uploads/route.ts";
import * as ingest from "../../../templates/files/docs-agent/app/api/ingest/route.ts";

async function withStoreFixture(fn: (calls: string[]) => Promise<void>) {
  const calls: string[] = [];
  const methods = {
    listDocuments: () => {
      calls.push("list");
      return Promise.resolve([{
        id: "document-1",
        title: "sample.txt",
        source: "upload:sample.txt",
        type: "txt",
        createdAt: 1,
      }]);
    },
    indexContentDir: () => {
      calls.push("index");
      return Promise.resolve();
    },
    ingest: () => {
      calls.push("ingest");
      return Promise.resolve("document-1");
    },
    removeDocument: () => {
      calls.push("remove");
      return Promise.resolve();
    },
  };
  const original = Object.getOwnPropertyDescriptors(store);
  for (const [name, value] of Object.entries(methods)) {
    Object.defineProperty(store, name, { value, configurable: true, writable: true });
  }
  try {
    await fn(calls);
  } finally {
    for (const name of Object.keys(methods)) {
      if (original[name]) Object.defineProperty(store, name, original[name]!);
      else Reflect.deleteProperty(store, name);
    }
  }
}

function request(path: string, method: string) {
  return new Request(`http://localhost:3000/api/${path}`, { method });
}

async function assertDenied(calls: string[]) {
  const responses = [
    await uploads.GET(request("uploads", "GET")),
    await uploads.POST(request("uploads", "POST")),
    await uploads.DELETE(request("uploads?id=document-1", "DELETE")),
    await ingest.POST(),
  ];
  assertEquals(responses.map((response) => response.status), [403, 403, 403, 403]);
  assertEquals(calls, []);
}

describe("starter document routes", () => {
  it("uses the same default policy for every management handler", async () => {
    await withStoreFixture(assertDenied);
  });

  it("keeps local document operations available during development", async () => {
    for (
      const key of [
        "PROXY_MODE",
        "VERYFRONT_HOST_DEDICATED_PROJECT_ID",
        "VERYFRONT_EXECUTOR_ALLOCATION_ID",
      ]
    ) deleteEnv(key);
    {
      const dispose = installDevApprovalGate();
      try {
        await withStoreFixture(async (calls) => {
          assertEquals((await uploads.GET(request("uploads", "GET"))).status, 200);
          assertEquals((await ingest.POST()).status, 200);
          const form = new FormData();
          form.set("file", new File(["sample text"], "sample.txt", { type: "text/plain" }));
          assertEquals(
            (await uploads.POST(
              new Request("http://localhost:3000/api/uploads", {
                method: "POST",
                body: form,
              }),
            )).status,
            200,
          );
          assertEquals(
            (await uploads.DELETE(request("uploads?id=document-1", "DELETE"))).status,
            200,
          );
          assertEquals(calls, ["list", "index", "ingest", "list", "remove"]);
        });
        await runWithProjectEnv({ NODE_ENV: "development" }, () => withStoreFixture(assertDenied));
      } finally {
        dispose();
      }
      await withStoreFixture(assertDenied);
    }
  });
});
