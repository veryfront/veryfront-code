import { assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { claimPlatformRemoteMCPToolSourceFactory } from "../../../src/tool/remote-mcp.ts";

const root = new URL("../../../", import.meta.url);

describe("the platform source factory", () => {
  it("is available to a deployed service from veryfront/internal/agent", async () => {
    const { exports } = JSON.parse(await Deno.readTextFile(new URL("deno.json", root)));
    const internal = await import(new URL(exports["./internal/agent"], root).href);
    // The same function keeps the one claim per process.
    assertStrictEquals(
      internal.claimPlatformRemoteMCPToolSourceFactory,
      claimPlatformRemoteMCPToolSourceFactory,
    );
  });
});
