import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  assertWorkerEgressAllowed,
  assertWorkerHostEgressAllowed,
  guardedEgressFetch,
  guardedWorkerConnect,
  guardedWorkerConnectTls,
  WorkerEgressBlockedError,
} from "./worker-egress-guard.ts";

describe("worker egress declared domains", () => {
  it("refuses an undeclared destination before DNS", async () => {
    let resolutions = 0;
    await assertRejects(
      () =>
        assertWorkerEgressAllowed("https://other.example.test", {
          allowedExternalHosts: ["api.example.test"],
          resolveHost: () => {
            resolutions++;
            return Promise.resolve(["93.184.216.34"]);
          },
        }),
      WorkerEgressBlockedError,
      "undeclared host",
    );
    assertEquals(resolutions, 0);
  });

  it("allows an exact declared hostname with normal DNS checks", async () => {
    let resolutions = 0;
    await assertWorkerHostEgressAllowed("API.EXAMPLE.TEST", {
      allowedExternalHosts: ["api.example.test"],
      resolveHost: () => {
        resolutions++;
        return Promise.resolve(["93.184.216.34"]);
      },
    });
    assertEquals(resolutions, 1);
  });

  it("refuses all destinations for an empty declaration", async () => {
    await assertRejects(
      () => assertWorkerHostEgressAllowed("api.example.test", { allowedExternalHosts: [] }),
      WorkerEgressBlockedError,
      "undeclared host",
    );
  });

  it("keeps internal-address checks for a declared hostname", async () => {
    await assertRejects(
      () =>
        assertWorkerHostEgressAllowed("api.example.test", {
          allowedExternalHosts: ["api.example.test"],
          resolveHost: () => Promise.resolve(["127.0.0.1"]),
        }),
      WorkerEgressBlockedError,
    );
  });

  it("does not grant subdomains or suffix matches", async () => {
    for (const host of ["sub.api.example.test", "api.example.test.other.test"]) {
      await assertRejects(
        () => assertWorkerHostEgressAllowed(host, { allowedExternalHosts: ["api.example.test"] }),
        WorkerEgressBlockedError,
        "undeclared host",
      );
    }
  });
  it("checks HTTP broker destinations before transport", async () => {
    let calls = 0;
    await assertRejects(
      () =>
        guardedEgressFetch("https://other.example.test", {}, {
          options: {
            allowedExternalHosts: [],
            httpBroker: { url: "http://127.0.0.1:1/fetch", token: "test" },
          },
          fetchImpl: () => {
            calls++;
            return Promise.resolve(new Response("unused"));
          },
        }),
      WorkerEgressBlockedError,
      "undeclared host",
    );
    assertEquals(calls, 0);
  });

  it("checks raw destinations before discovering runtime transports", async () => {
    for (const connect of [guardedWorkerConnect, guardedWorkerConnectTls]) {
      await assertRejects(
        () =>
          connect({ hostname: "other.example.test", port: 443 }, {
            allowedExternalHosts: [],
          }),
        WorkerEgressBlockedError,
        "undeclared host",
      );
    }
  });

  it("checks raw proxy destinations before opening sockets", async () => {
    const options = {
      allowedExternalHosts: [],
      socksProxy: { hostname: "127.0.0.1", port: 1, username: "test", password: "test" },
    };
    for (const connect of [guardedWorkerConnect, guardedWorkerConnectTls]) {
      await assertRejects(
        () => connect({ hostname: "other.example.test", port: 443 }, options),
        WorkerEgressBlockedError,
        "undeclared host",
      );
    }
  });
  it("rechecks the destination after an allowed host redirects", async () => {
    let transports = 0;
    await assertRejects(
      () =>
        guardedEgressFetch("https://api.example.test/start", {}, {
          options: {
            allowedExternalHosts: ["api.example.test"],
            resolveHost: () => Promise.resolve(["93.184.216.34"]),
          },
          pinnedFetch: () => {
            transports++;
            return Promise.resolve(
              new Response(null, {
                status: 302,
                headers: { location: "https://other.example.test/next" },
              }),
            );
          },
        }),
      WorkerEgressBlockedError,
      "undeclared host",
    );
    assertEquals(transports, 1);
  });
});
