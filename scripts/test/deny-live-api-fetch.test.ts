import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  denyLiveApiDns,
  denyLiveApiFetch,
  LIVE_API_HOSTS,
} from "../../tests/shared/deny-live-api-fetch.mjs";
import { PROVIDER_EGRESS_HOSTS } from "./suites.ts";

function fakeTarget() {
  const calls: unknown[] = [];
  const target = {
    fetch: (input: unknown) => {
      calls.push(input);
      return Promise.resolve(new Response("ok"));
    },
  };
  denyLiveApiFetch(target);
  return { target, calls };
}

describe("denyLiveApiFetch", () => {
  it("fails every Veryfront live API request like a network error", async () => {
    const { target, calls } = fakeTarget();
    for (const host of LIVE_API_HOSTS) {
      await assertRejects(
        () => target.fetch(`https://${host}/ai/models`),
        TypeError,
        host,
      );
      await assertRejects(
        () => target.fetch(new URL(`https://${host.toUpperCase()}/x`)),
        TypeError,
      );
      await assertRejects(
        () => target.fetch(new Request(`https://${host}/x`)),
        TypeError,
      );
    }
    assertEquals(calls, []);
  });

  it("passes every other request through unchanged", async () => {
    const { target, calls } = fakeTarget();
    await target.fetch("http://127.0.0.1:8080/ai/models");
    await target.fetch("https://api.veryfront.com.example.test/x");
    assertEquals(calls.length, 2);
  });

  it("wraps fetch only once", () => {
    const { target } = fakeTarget();
    const guarded = target.fetch;
    denyLiveApiFetch(target);
    assertEquals(target.fetch, guarded);
  });

  it("answers not found for the live API hosts in node:dns and passes other names through", async () => {
    const asked: string[] = [];
    const promises = {
      resolve4: (host: string) => {
        asked.push(host);
        return Promise.resolve(["192.0.2.1"]);
      },
    };
    const callbacks = {
      lookup: (host: string, cb: (e: unknown, a?: string) => void) => {
        asked.push(host);
        cb(null, "192.0.2.1");
      },
    };
    denyLiveApiDns(callbacks, promises);
    for (const host of LIVE_API_HOSTS) {
      const error = await promises.resolve4(`${host.toUpperCase()}.`).then(
        () => null,
        (e) => e,
      );
      assertEquals(error?.code, "ENOTFOUND");
      const callbackError = await new Promise((done) =>
        callbacks.lookup(host, (e) => done(e))
      );
      assertEquals((callbackError as { code?: string })?.code, "ENOTFOUND");
    }
    assertEquals(await promises.resolve4("example.test"), ["192.0.2.1"]);
    assertEquals(asked, ["example.test"]);
  });

  it("denies the same Veryfront hosts as the Deno lanes", () => {
    for (const host of LIVE_API_HOSTS) {
      assertEquals(PROVIDER_EGRESS_HOSTS.includes(host), true, host);
    }
  });
});
