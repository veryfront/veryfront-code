import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ParsedHostedChatRequest } from "./chat-request-parser.ts";
import {
  createHostedDelegatedUserApiClient,
  registerHostedDelegatedUserCredential,
} from "./delegated-user-credential.ts";
import unattendedGrantContract from "../../../tests/fixtures/contracts/api-delegated-user-unattended-grant-claims.json" with {
  type: "json",
};

/**
 * The API's unattended delegated grant (step 4 of the delegated actions plan):
 * the attended claims without `sid`, plus `anchor` naming the person's standing
 * consent. The runtime reads only `exp`, `cnf.jkt` and
 * `authorization_details[0].actions`, so it holds and renews such a grant with
 * no session, and needs no code of its own for it.
 */
const API_URL = "https://api.veryfront.example";
const RUN_ID = unattendedGrantContract.unattended.payload.act.run_id;
const RENEWED_TOKEN = "vf-delegated-user-token-renewed-unattended";
const EXPECTED_PAYLOAD_DIGEST = "0e772b9e3c357e8bf1912e4f888b5417db58ce205f2e7ea0f9fc5fc94cbcac7d";

/** Canonical JSON with sorted keys, as the API digests the fixture's payload. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const record = value as Record<string, unknown>;
  return `{${
    Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")
  }}`;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  let hex = "";
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/** A grant shaped like the control plane's: a compact JWT carrying `claims`. */
function jwtGrant(claims: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `${encode({ alg: "ES256", typ: "JWT" })}.${encode(claims)}.c2lnbmF0dXJl`;
}

function registeredRequest(token: string): ParsedHostedChatRequest {
  const request = { authToken: "test-execution-authority" } as ParsedHostedChatRequest;
  registerHostedDelegatedUserCredential(request, token, RUN_ID);
  return request;
}

describe("the API's unattended delegated grant", () => {
  it("is pinned: the payload matches its recorded digest under an unchanged contract id", async () => {
    assertEquals(
      unattendedGrantContract.contractId,
      "veryfront.delegated-user-unattended-grant.claims.v1",
    );
    assertEquals(unattendedGrantContract.unattended.payloadSha256, EXPECTED_PAYLOAD_DIGEST);
    assertEquals(
      await sha256Hex(canonicalJson(unattendedGrantContract.unattended.payload)),
      EXPECTED_PAYLOAD_DIGEST,
    );
    const payload: Record<string, unknown> = unattendedGrantContract.unattended.payload;
    assertEquals(payload.tokenUse, "delegated_user_unattended");
    assertEquals("sid" in payload, false);
  });

  it("offers the capabilities the grant names, with no session claim to read", () => {
    const client = createHostedDelegatedUserApiClient(
      registeredRequest(jwtGrant(unattendedGrantContract.unattended.payload)),
      { apiBaseUrl: API_URL, fetch: () => Promise.reject(new Error("no call expected")) },
    )!;
    assertEquals(
      client.capabilities(),
      unattendedGrantContract.unattended.payload.authorization_details[0]!.actions,
    );
  });

  it("renews the grant ahead of its own exp through the run's renewal route", async () => {
    // An API that does not bind grants (DPoP binding off) signs the same claims without `cnf`.
    const { cnf: _cnf, ...unbound } = unattendedGrantContract.unattended.payload;
    const expiresAtMs = unbound.exp * 1000;
    let nowMs = expiresAtMs - 10 * 60_000;
    const calls: string[] = [];
    const client = createHostedDelegatedUserApiClient(registeredRequest(jwtGrant(unbound)), {
      apiBaseUrl: API_URL,
      now: () => nowMs,
      fetch: ((input: RequestInfo | URL) => {
        const path = new URL(String(input)).pathname;
        calls.push(path);
        return Promise.resolve(
          path.endsWith("/renew")
            ? Response.json({ token: RENEWED_TOKEN, expires_at: unbound.exp + 900 })
            : Response.json({}),
        );
      }) as typeof globalThis.fetch,
    })!;

    await client.request("/inbox");
    nowMs = expiresAtMs - 30_000;
    await client.request("/inbox");
    assertEquals(calls, ["/inbox", `/runs/${RUN_ID}/delegated-grant/renew`, "/inbox"]);
  });
});
