import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { MAX_BUNDLE_CHUNK_SIZE_BYTES } from "#veryfront/utils/constants/buffers.ts";
import { createEsmShDependencySource } from "#veryfront/transforms/dependency-store/esm-sh-source.ts";

const EXACT = { name: "left-pad", version: "1.3.0", subpath: "", query: "" };
const JAVASCRIPT = { "content-type": "application/javascript; charset=utf-8" };

/** The registry as the network answers it, one response per request. */
function network(respond: (url: URL) => Response): { fetch: typeof fetch; hosts: string[] } {
  const hosts: string[] = [];
  const fetch = ((input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    hosts.push(url.host);
    return Promise.resolve(respond(url));
  }) as typeof globalThis.fetch;
  return { fetch, hosts };
}

function build(fetch: typeof globalThis.fetch): Promise<string> {
  return withMockFetch(fetch, () => createEsmShDependencySource().build(EXACT));
}

describe("esm.sh dependency source over the network", () => {
  it("does not follow a redirect to another host", async () => {
    const { fetch, hosts } = network((url) =>
      url.host === "esm.sh"
        ? new Response(null, {
          status: 302,
          headers: { location: "https://elsewhere.example.test/left-pad.mjs" },
        })
        : new Response(`export default "from elsewhere";`, { headers: JAVASCRIPT })
    );

    await assertRejects(() => build(fetch), Error, "redirected to another host");
    assertEquals(hosts.includes("elsewhere.example.test"), false);
  });

  it("refuses a module larger than one dependency may be", async () => {
    const { fetch, hosts } = network(() =>
      new Response(`export default "${"x".repeat(MAX_BUNDLE_CHUNK_SIZE_BYTES)}";`, {
        headers: JAVASCRIPT,
      })
    );

    await assertRejects(() => build(fetch), Error, "byte limit for one dependency");
    // The same answer would come back, so it is asked for once.
    assertEquals(hosts.length, 1);
  });

  it("refuses a module that is not valid UTF-8", async () => {
    const { fetch } = network(() =>
      new Response(new Uint8Array([0x65, 0x78, 0xff, 0xfe, 0x70]), { headers: JAVASCRIPT })
    );

    await assertRejects(() => build(fetch), Error, "not valid UTF-8");
  });
});
