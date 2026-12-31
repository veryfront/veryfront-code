import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  apiKeyCreateRequest,
  apiKeyRevokeRequest,
  apiKeysListPath,
  apiKeysListResult,
  DELEGATED_API_KEY_MAX_DAYS,
  describeApiKeyCreate,
  describeApiKeyRevoke,
  getApiKeyCreateSchema,
  getApiKeysListSchema,
} from "./delegated-user-api-key-tools.ts";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const KEY = "22222222-2222-4222-8222-222222222222";
const NOW = Date.parse("2026-01-01T00:00:00Z");
const DAY = 24 * 60 * 60_000;
const SECRET = "vf_live_secret_value";

const createInput = (overrides: Partial<Parameters<typeof apiKeyCreateRequest>[0]> = {}) => ({
  account_id: ACCOUNT,
  name: "CI key",
  scopes: ["projects.read"],
  expires_at: new Date(NOW + 30 * DAY).toISOString(),
  ...overrides,
});

const row = {
  id: KEY,
  account_id: ACCOUNT,
  name: "CI key",
  key_prefix: "vf_live_",
  status: "active",
  scopes: ["projects.read", 7, "projects.write"],
  expires_at: null,
  key: SECRET,
  secret: SECRET,
  token: SECRET,
  budget: 100,
  last_used_at: 12,
};

describe("agent/hosted/delegated-user-api-key-tools", () => {
  describe("list", () => {
    it("builds the listing path with only the admitted query fields", () => {
      assertEquals(apiKeysListPath({ account_id: ACCOUNT }), `/accounts/${ACCOUNT}/api-keys`);
      assertEquals(
        apiKeysListPath({ account_id: ACCOUNT, status: "all", cursor: KEY, limit: 10 }),
        `/accounts/${ACCOUNT}/api-keys?status=all&cursor=${KEY}&limit=10`,
      );
      assertEquals(apiKeysListPath({ account_id: "a/b?c" }), "/accounts/a%2Fb%3Fc/api-keys");
    });

    it("validates list input", () => {
      const schema = getApiKeysListSchema();
      assertEquals(schema.safeParse({ account_id: ACCOUNT }).success, true);
      assertEquals(schema.safeParse({ account_id: "not-a-uuid" }).success, false);
      assertEquals(schema.safeParse({ account_id: ACCOUNT, limit: 101 }).success, false);
      assertEquals(schema.safeParse({ account_id: ACCOUNT, status: "deleted" }).success, false);
      assertEquals(schema.safeParse({ account_id: ACCOUNT, extra: 1 }).success, false);
    });

    it("projects each row to named fields and never carries a secret", () => {
      const result = apiKeysListResult({
        data: [row],
        page_info: { next: KEY, self: "s", token: SECRET, prev: 3 },
      });
      assertEquals(result, {
        data: [{
          id: KEY,
          account_id: ACCOUNT,
          name: "CI key",
          key_prefix: "vf_live_",
          status: "active",
          expires_at: null,
          scopes: ["projects.read", "projects.write"],
        }],
        page_info: { self: "s", next: KEY },
      });
      assertEquals(JSON.stringify(result).includes(SECRET), false);
    });

    it("caps a page at 100 rows", () => {
      const result = apiKeysListResult({ data: Array.from({ length: 150 }, () => row) });
      assertEquals((result.data as unknown[]).length, 100);
      assertEquals("page_info" in result, false);
    });

    it("never reads an unreadable page as an empty list", () => {
      for (const page of [undefined, {}, { data: {} }, [row], Object.create({ data: [] })]) {
        assertThrows(() => apiKeysListResult(page), Error, "Do not treat this as an empty list");
      }
    });

    it("ignores accessor fields on a row", () => {
      let invoked = false;
      const accessorRow = Object.defineProperty({ id: KEY }, "name", {
        enumerable: true,
        get() {
          invoked = true;
          return "from getter";
        },
      });
      assertEquals(apiKeysListResult({ data: [accessorRow] }), { data: [{ id: KEY }] });
      assertEquals(invoked, false);
    });
  });

  describe("create", () => {
    it("sends exactly name, scopes and expiry to the account path", () => {
      const input = createInput({ scopes: ["projects.read", "projects.write"] });
      assertEquals(apiKeyCreateRequest(input, NOW), {
        method: "POST",
        path: `/accounts/${ACCOUNT}/api-keys`,
        body: {
          name: "CI key",
          scopes: ["projects.read", "projects.write"],
          expires_at: input.expires_at,
        },
      });
    });

    it("accepts an expiry exactly at the limit and refuses one past it", () => {
      const limit = new Date(NOW + DELEGATED_API_KEY_MAX_DAYS * DAY).toISOString();
      apiKeyCreateRequest(createInput({ expires_at: limit }), NOW);
      assertThrows(
        () =>
          apiKeyCreateRequest(
            createInput({
              expires_at: new Date(NOW + DELEGATED_API_KEY_MAX_DAYS * DAY + 1).toISOString(),
            }),
            NOW,
          ),
        Error,
        "at most 90 days away",
      );
    });

    it("refuses an expiry that is not in the future", () => {
      for (
        const expires_at of [new Date(NOW).toISOString(), new Date(NOW - DAY).toISOString(), "soon"]
      ) {
        assertThrows(
          () => apiKeyCreateRequest(createInput({ expires_at }), NOW),
          Error,
          "expires_at must be in the future",
        );
      }
    });

    it("refuses a wildcard, blank, padded or missing scope list", () => {
      for (
        const scopes of [
          [],
          ["*"],
          [""],
          [" projects.read"],
          ["projects.read", 7 as unknown as string],
          Array.from({ length: 65 }, (_, i) => `scope.${i}`),
        ]
      ) {
        assertThrows(
          () => apiKeyCreateRequest(createInput({ scopes }), NOW),
          Error,
          "scopes must name each scope, never *",
        );
      }
    });

    it("refuses a blank name or wildcard scope in the input schema", () => {
      const schema = getApiKeyCreateSchema();
      assertEquals(schema.safeParse(createInput()).success, true);
      assertEquals(schema.safeParse(createInput({ name: "   " })).success, false);
      assertEquals(schema.safeParse(createInput({ scopes: ["*"] })).success, false);
      assertEquals(schema.safeParse(createInput({ scopes: [] })).success, false);
    });

    it("describes a created key without its secret", () => {
      const description = describeApiKeyCreate(createInput());
      assertEquals(description.done, "created");
      for (const approved of [true, false]) {
        const executed = description.executed(
          {
            id: KEY,
            name: "CI key",
            key_prefix: "vf_live_",
            key: SECRET,
            secret: SECRET,
            scopes: ["a"],
          },
          approved,
        );
        assertEquals(executed.api_key, {
          id: KEY,
          name: "CI key",
          key_prefix: "vf_live_",
          scopes: ["a"],
        });
        assertEquals(JSON.stringify(executed).includes(SECRET), false);
        assertStringIncludes(executed.note, "Never ask");
      }
    });
  });

  describe("revoke", () => {
    it("sends a bodyless DELETE to the key path", () => {
      assertEquals(apiKeyRevokeRequest({ account_id: ACCOUNT, api_key_id: KEY }), {
        method: "DELETE",
        path: `/accounts/${ACCOUNT}/api-keys/${KEY}`,
      });
    });

    it("describes the revoke with and without approval", () => {
      const description = describeApiKeyRevoke({ account_id: ACCOUNT, api_key_id: KEY });
      assertEquals(description.done, "revoked");
      assertStringIncludes(
        description.executed(undefined, true).changed,
        "After the person approved it",
      );
      assertStringIncludes(
        description.executed(undefined, false).changed,
        `Revoked the API key ${KEY}`,
      );
    });
  });
});
