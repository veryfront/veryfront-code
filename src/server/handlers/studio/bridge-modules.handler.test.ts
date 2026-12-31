import {
  assertEquals,
  assertExists,
  assertMatch,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createCtx } from "../request/internal-agent-run.test-helpers.ts";
import { StudioBridgeModulesHandler } from "./bridge-modules.handler.ts";

describe("studio bridge", () => {
  it("returns JavaScript for a stale validator and a bodyless 304 on a match", async () => {
    const handler = new StudioBridgeModulesHandler();
    const get = (etag: string) =>
      handler.handle(
        new Request("https://example.com/_veryfront/studio-bridge.js", {
          headers: { "if-none-match": etag },
        }),
        createCtx(),
      );
    const first = (await get('"old"')).response;
    assertExists(first);
    assertEquals(first.status, 200);
    assertStringIncludes(first.headers.get("content-type") ?? "", "javascript");
    const etag = first.headers.get("etag");
    assertExists(etag);
    assertMatch(etag, /^".+"$/);
    assertEquals((await first.text()).length > 0, true);
    const match = (await get(etag)).response;
    assertExists(match);
    assertEquals(match.status, 304);
    assertEquals(match.body, null);
    assertEquals(match.headers.get("etag"), etag);
    assertEquals(match.headers.get("cache-control"), "no-cache");
  });
});
