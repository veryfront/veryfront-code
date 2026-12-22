import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDirWithOptions } from "#veryfront/testing/deno-compat.ts";
import {
  __resetOperatorVeryfrontApiOriginsForTests,
  __runWithOutboundFetchTransportForTests,
  createOriginBoundOutboundFetch,
  createVeryfrontApiOriginBoundOutboundFetch,
  OutboundRequestBlockedError,
} from "#veryfront/security/http/outbound-fetch.ts";
import { _resetEnvironmentConfig } from "#veryfront/config/environment-config.ts";
import { setQuietMode } from "../../../../../../cli/utils/index.ts";
import { handleKnowledgeCommand } from "../../../../../../cli/commands/knowledge/handler.ts";

// A Veryfront API whose DNS answer is private, as a staging or VPN API is.
const apiUrl = "https://api.staging.example";
const otherPrivateUrl = "https://internal.example";
const envNames = ["VERYFRONT_API_URL", "VERYFRONT_API_TOKEN", "VERYFRONT_PROJECT_SLUG"] as const;

function privateApiTransport() {
  const requests: string[] = [];
  const answer = (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    requests.push(url);
    return Promise.resolve(Response.json({}));
  };
  return {
    requests,
    transport: {
      fetch: answer,
      pinnedFetch: (url: URL) => answer(url),
      resolveHost: () => Promise.resolve(["10.255.128.3"]),
    },
  };
}

async function runKnowledgeIngestEntry(): Promise<void> {
  const projectDir = await makeTempDirWithOptions({ prefix: "vf-knowledge-private-api-" });
  try {
    // No sources: the command stops after its entry, before any request.
    await assertRejects(() =>
      handleKnowledgeCommand({ _: ["knowledge", "ingest"], "project-dir": projectDir })
    );
  } finally {
    await Deno.remove(projectDir, { recursive: true });
  }
}

describe("knowledge ingest trusts the operator-exported Veryfront API origin", () => {
  const previous = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const name of envNames) previous.set(name, Deno.env.get(name));
    Deno.env.set("VERYFRONT_API_URL", apiUrl);
    Deno.env.set("VERYFRONT_API_TOKEN", "synthetic-token");
    Deno.env.set("VERYFRONT_PROJECT_SLUG", "alpha");
    _resetEnvironmentConfig();
    __resetOperatorVeryfrontApiOriginsForTests();
    setQuietMode(true);
  });

  afterEach(() => {
    setQuietMode(false);
    __resetOperatorVeryfrontApiOriginsForTests();
    for (const name of envNames) {
      const value = previous.get(name);
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
    _resetEnvironmentConfig();
  });

  it("seals the origin at its entry, so indexing reaches a private API", async () => {
    await runKnowledgeIngestEntry();
    // Indexing calls the Veryfront API through this transport; it reaches the
    // private origin only if the command sealed the operator's origin.
    const { requests, transport } = privateApiTransport();
    await __runWithOutboundFetchTransportForTests(
      transport,
      () => createVeryfrontApiOriginBoundOutboundFetch(apiUrl)(`${apiUrl}/ai/models`),
    );
    assertEquals(requests, [`${apiUrl}/ai/models`]);
  });

  it("keeps the private-address block when no command sealed the origin", async () => {
    // Hosted runtimes never run the command entry, so nothing is sealed.
    const { requests, transport } = privateApiTransport();
    await __runWithOutboundFetchTransportForTests(
      transport,
      () =>
        assertRejects(
          () => createVeryfrontApiOriginBoundOutboundFetch(apiUrl)(`${apiUrl}/ai/models`),
          OutboundRequestBlockedError,
        ),
    );
    assertEquals(requests, []);
  });

  it("trusts only the exact sealed origin on the Veryfront API transport", async () => {
    await runKnowledgeIngestEntry();
    const { requests, transport } = privateApiTransport();
    await __runWithOutboundFetchTransportForTests(transport, async () => {
      await assertRejects(
        () =>
          createVeryfrontApiOriginBoundOutboundFetch(otherPrivateUrl)(
            `${otherPrivateUrl}/ai/models`,
          ),
        OutboundRequestBlockedError,
      );
      await assertRejects(
        () => createOriginBoundOutboundFetch(apiUrl)(`${apiUrl}/ai/models`),
        OutboundRequestBlockedError,
      );
    });
    assertEquals(requests, []);
  });
});
