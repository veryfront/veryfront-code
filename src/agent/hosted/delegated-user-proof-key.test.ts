import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ParsedHostedChatRequest } from "./chat-request-parser.ts";

const API_URL = "https://api.veryfront.example";
const TOKEN = "vf-delegated-user-token-j1k2l3";
const RUN_ID = "run_root_1";
const RUN_TOKEN = "vf-run-invocation-token-p7q8r9";

describe("agent/hosted/delegated-user-credential proof key", () => {
  it("makes the run's key when the first request needs a proof, not at registration", async () => {
    // The DPoP module captures WebCrypto when it loads, so the spy goes in
    // first and the module loads after it. Nothing else in this file loads it.
    const subtle = SubtleCrypto.prototype;
    const original = subtle.generateKey;
    let generated = 0;
    subtle.generateKey = function (
      this: SubtleCrypto,
      ...args: Parameters<SubtleCrypto["generateKey"]>
    ) {
      generated++;
      return Reflect.apply(original, this, args);
    } as SubtleCrypto["generateKey"];
    let credential: typeof import("./delegated-user-credential.ts");
    try {
      credential = await import("./delegated-user-credential.ts");
    } finally {
      subtle.generateKey = original;
    }

    // A run that never sends a proof starts no WebCrypto work, so none is
    // left pending when the run (or a test) ends.
    const request = { authToken: RUN_TOKEN } as ParsedHostedChatRequest;
    credential.registerHostedDelegatedUserCredential(request, TOKEN, RUN_ID, RUN_TOKEN);
    const client = credential.createHostedDelegatedUserApiClient(request, {
      apiBaseUrl: API_URL,
      fetch: (() => Promise.resolve(Response.json({}))) as typeof globalThis.fetch,
    })!;
    assertEquals(generated, 0);

    // A renewal carries a proof: the key is made then, once per run.
    await client.renew();
    await client.renew();
    assertEquals(generated, 1);
  });
});
