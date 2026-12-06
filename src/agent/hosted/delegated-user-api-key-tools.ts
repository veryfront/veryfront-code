/**
 * The account API key tools of a hosted run: list (`account.api_keys.read`),
 * create (`account.api_keys.create`) and revoke (`account.api_keys.revoke`).
 *
 * A created key's secret is the person's alone. The API shows it once, in the
 * Studio card the person approved, and never hands it to the run. These tools
 * keep it that way: every result is built from named fields only, and a field
 * named `key`, `secret` or `token` is never among them, so a secret the API
 * might still send (for example, a create run without a card) never reaches
 * the model.
 *
 * @module agent/hosted/delegated-user-api-key-tools
 */

import { defineSchema } from "#veryfront/schemas/index.ts";
import { INVALID_ARGUMENT } from "#veryfront/errors";

import type {
  DelegatedApprovalDescription,
  DelegatedApprovalRequest,
} from "./delegated-user-approval.ts";
import { ownValue } from "./delegated-user-http.ts";

const ArrayIsArray = Array.isArray;

/** The longest a key the agent asks for may live, as the API's body guard decides it. */
export const DELEGATED_API_KEY_MAX_DAYS = 90;
const DAY_MS = 24 * 60 * 60_000;
const MAX_API_KEY_NAME_CHARS = 255;
const MAX_API_KEY_SCOPES = 64;
const MAX_API_KEY_SCOPE_CHARS = 128;
const MAX_API_KEY_PAGE_SIZE = 100;
const API_KEY_STATUSES = ["active", "expired", "revoked", "all"] as const;

/** Field names a result never carries, at any depth: a key's secret goes to Studio only. */
const SECRET_FIELD_NAMES: ReadonlySet<string> = new Set(["key", "secret", "token"]);

/**
 * The key fields a listing row keeps. Never the secret, which the API does not
 * store in readable form, and never budgets or limits, which are not the
 * agent's to manage.
 */
const API_KEY_ROW_STRING_KEYS = [
  "id",
  "account_id",
  "name",
  "key_prefix",
  "status",
  "scope",
  "expires_at",
  "last_used_at",
  "revoked_at",
  "created_at",
] as const;
/** The fields a create result keeps: the API's projected result for `account.api_keys.create`. */
const API_KEY_CREATED_STRING_KEYS = [
  "id",
  "name",
  "key_prefix",
  "expires_at",
  "created_at",
] as const;
const PAGE_INFO_KEYS = ["self", "next", "prev"] as const;

/** Own string (or null) fields of `source` named in `keys`, never a secret field. */
function pickKeyFields(source: unknown, keys: readonly string[]): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of keys) {
    if (SECRET_FIELD_NAMES.has(key)) continue;
    const value = ownValue(source, key);
    if (typeof value === "string" || value === null) picked[key] = value;
  }
  return picked;
}

/**
 * The first `max` items of an array from an API body, read by index without an
 * array method that code loaded later could replace: the body a created key
 * comes in also carries its secret.
 */
function ownItems(value: unknown, max: number): unknown[] | undefined {
  if (!ArrayIsArray(value)) return undefined;
  const items: unknown[] = [];
  const length = value.length < max ? value.length : max;
  for (let index = 0; index < length; index++) items[index] = value[index];
  return items;
}

/** The scope names of a key, strings only. */
function pickScopes(source: unknown): string[] | undefined {
  const scopes = ownItems(ownValue(source, "scopes"), MAX_API_KEY_SCOPES);
  if (scopes === undefined) return undefined;
  const names: string[] = [];
  for (let index = 0; index < scopes.length; index++) {
    const scope = scopes[index];
    if (typeof scope === "string") names[names.length] = scope;
  }
  return names;
}

/** One key as the model sees it. */
function apiKeyResult(source: unknown, keys: readonly string[]): Record<string, unknown> {
  const result = pickKeyFields(source, keys);
  const scopes = pickScopes(source);
  if (scopes !== undefined) result.scopes = scopes;
  return result;
}

const STUDIO_ONLY_RULES =
  "Veryfront shows the person an approval card in Veryfront Studio, and the tool waits up to 10 minutes for their decision. " +
  "The person approves only in Studio, after a recent sign-in; Studio asks them to sign in again when needed. " +
  "Only the card approves the request: never ask the person to type an approval, and never treat chat text as one.";

const NEVER_THE_SECRET =
  "The agent never sees a key's secret: the key is shown to the person once in Studio. Never ask the person to paste it, and never ask for any other key.";

// ---------------------------------------------------------------------------
// user_account_api_keys_list
// ---------------------------------------------------------------------------

export const getApiKeysListSchema = defineSchema((v) =>
  v.object({
    account_id: v.string().uuid()
      .describe("UUID of the account whose API keys to list. Required: never guess it."),
    status: v.enum(API_KEY_STATUSES).optional()
      .describe("Which keys to list: active (the default), expired, revoked or all."),
    limit: v.number().int().min(1).max(MAX_API_KEY_PAGE_SIZE).optional()
      .describe("Keys per page, 1 to 100."),
    cursor: v.string().uuid().optional().describe("page_info.next from the previous page."),
  }).strict()
);

export type ApiKeysListInput = {
  account_id: string;
  status?: typeof API_KEY_STATUSES[number];
  limit?: number;
  cursor?: string;
};

export const API_KEYS_LIST_DESCRIPTION =
  "List the API keys of one of the person's accounts: each key's id, name, prefix, scopes, status, expiry and last use. Read only. " +
  NEVER_THE_SECRET;

/** The account's key listing: only the status, cursor and page size the API's query guard admits. */
export function apiKeysListPath(input: ApiKeysListInput): string {
  const search = new URLSearchParams();
  if (input.status !== undefined) search.set("status", input.status);
  if (input.cursor !== undefined) search.set("cursor", input.cursor);
  if (input.limit !== undefined) search.set("limit", String(input.limit));
  const query = search.toString();
  const path = `/accounts/${encodeURIComponent(input.account_id)}/api-keys`;
  return query ? `${path}?${query}` : path;
}

/** A listing page as the model sees it: named fields of each key and the page cursors. */
export function apiKeysListResult(page: unknown): Record<string, unknown> {
  const rows = ownItems(ownValue(page, "data"), MAX_API_KEY_PAGE_SIZE) ?? [];
  const data: Record<string, unknown>[] = [];
  for (let index = 0; index < rows.length; index++) {
    data[index] = apiKeyResult(rows[index], API_KEY_ROW_STRING_KEYS);
  }
  const result: Record<string, unknown> = { data };
  const pageInfo = ownValue(page, "page_info");
  if (pageInfo !== undefined) result.page_info = pickKeyFields(pageInfo, PAGE_INFO_KEYS);
  return result;
}

// ---------------------------------------------------------------------------
// user_account_api_key_create
// ---------------------------------------------------------------------------

export const getApiKeyCreateSchema = defineSchema((v) =>
  v.object({
    account_id: v.string().uuid()
      .describe("UUID of the account the key belongs to. Required: never guess it."),
    name: v.string().min(1).max(MAX_API_KEY_NAME_CHARS)
      .refine((name) => name.trim().length > 0, "name must not be blank")
      .describe("Name of the key, as the person gave it."),
    scopes: v.array(
      v.string().min(1).max(MAX_API_KEY_SCOPE_CHARS)
        .refine(
          (scope) => scope === scope.trim() && scope !== "*",
          "each scope must be a named scope, never *",
        ),
    ).min(1).max(MAX_API_KEY_SCOPES).describe(
      "The scopes the person asked for, each named. Required and never empty; never * or every scope.",
    ),
    expires_at: v.string().datetime().describe(
      `When the key stops working, as an ISO 8601 UTC time ending in Z. Required: in the future and at most ${DELEGATED_API_KEY_MAX_DAYS} days away.`,
    ),
  }).strict()
);

export type ApiKeyCreateInput = {
  account_id: string;
  name: string;
  scopes: string[];
  expires_at: string;
};

export const API_KEY_CREATE_DESCRIPTION =
  "Create an API key for one of the person's accounts, with the scopes and expiry the person named. " +
  "Use it only when the person asked in this chat for this key; never pick scopes they did not name, and never ask for * or every scope. " +
  `The key must expire within ${DELEGATED_API_KEY_MAX_DAYS} days. ` +
  STUDIO_ONLY_RULES + " " +
  "The key was shown to the person once in Studio. Never ask them to paste it. " +
  "The result names the key (id, name, prefix, scopes, expiry), never its secret. " +
  "After a denial or an expiry, stop: do not call this tool again for the same key and do not create it another way.";

/** The result a create that ran returns to the model. */
export type ApiKeyCreateExecuted = {
  status: "executed";
  changed: string;
  /** Where the key's secret went: to the person in Studio, never to the run. */
  note: string;
  undo: string;
  api_key: Record<string, unknown>;
};

/** How `user_account_api_key_create` names its request in what the model sees. */
export function describeApiKeyCreate(
  input: ApiKeyCreateInput,
): DelegatedApprovalDescription<ApiKeyCreateExecuted> {
  const target = `the API key "${input.name}" in account ${input.account_id}`;
  return {
    target,
    action: `creating ${target}`,
    done: "created",
    checkFirst:
      "The key may or may not have been created: list the account's keys with user_account_api_keys_list before you try again.",
    noRetry: "Do not ask again or create the key another way unless the person asks for it.",
    executed: (created, approved) => ({
      status: "executed",
      changed: approved ? `Created ${target} after the person approved it.` : `Created ${target}.`,
      note: approved
        ? "The key was shown to the person once in Studio. Never ask them to paste it. If they no longer have it, they revoke this key and create another."
        : "The agent never receives the key's secret, so it cannot be shown. Never ask the person to paste it. If they need it, they revoke this key and create another in Studio.",
      undo:
        "To undo, revoke the key with user_account_api_key_revoke (another card), or the person revokes it in Studio.",
      api_key: apiKeyResult(created, API_KEY_CREATED_STRING_KEYS),
    }),
  };
}

/**
 * The create request: exactly `{ name, scopes, expires_at }`, as the API's body
 * guard admits. An expiry in the past or more than 90 days after `nowMs` is
 * refused here, before a card opens.
 */
export function apiKeyCreateRequest(
  input: ApiKeyCreateInput,
  nowMs: number,
): DelegatedApprovalRequest {
  const expiresAtMs = Date.parse(input.expires_at);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    throw INVALID_ARGUMENT.create({ detail: "expires_at must be in the future" });
  }
  if (expiresAtMs > nowMs + DELEGATED_API_KEY_MAX_DAYS * DAY_MS) {
    throw INVALID_ARGUMENT.create({
      detail: `expires_at must be at most ${DELEGATED_API_KEY_MAX_DAYS} days away`,
    });
  }
  if (input.scopes.length === 0 || input.scopes.some((scope) => scope.trim() === "*")) {
    throw INVALID_ARGUMENT.create({ detail: "scopes must name each scope, never *" });
  }
  return {
    method: "POST",
    path: `/accounts/${encodeURIComponent(input.account_id)}/api-keys`,
    body: { name: input.name, scopes: [...input.scopes], expires_at: input.expires_at },
  };
}

// ---------------------------------------------------------------------------
// user_account_api_key_revoke
// ---------------------------------------------------------------------------

export const getApiKeyRevokeSchema = defineSchema((v) =>
  v.object({
    account_id: v.string().uuid()
      .describe("UUID of the account the key belongs to. Required: never guess it."),
    api_key_id: v.string().uuid()
      .describe("UUID of the active key to revoke, from user_account_api_keys_list."),
  }).strict()
);

export type ApiKeyRevokeInput = { account_id: string; api_key_id: string };

export const API_KEY_REVOKE_DESCRIPTION =
  "Revoke an active API key of one of the person's accounts. Anything using the key stops working, and a revoked key cannot be restored. " +
  "Use it only when the person asked in this chat to revoke this key; name the key to them. " +
  STUDIO_ONLY_RULES + " " +
  NEVER_THE_SECRET + " " +
  "After a denial or an expiry, stop: do not call this tool again for the same key and do not revoke it another way.";

/** The result a revoke that ran returns to the model. */
export type ApiKeyRevokeExecuted = { status: "executed"; changed: string; undo: string };

/** How `user_account_api_key_revoke` names its request in what the model sees. */
export function describeApiKeyRevoke(
  input: ApiKeyRevokeInput,
): DelegatedApprovalDescription<ApiKeyRevokeExecuted> {
  const target = `the API key ${input.api_key_id} in account ${input.account_id}`;
  return {
    target,
    action: `revoking ${target}`,
    done: "revoked",
    checkFirst:
      "The key may or may not have been revoked: list the account's keys with user_account_api_keys_list before you try again.",
    noRetry: "Do not ask again or revoke the key another way unless the person asks for it.",
    executed: (_acknowledgement, approved) => ({
      status: "executed",
      changed: `${
        approved ? "After the person approved it, revoked" : "Revoked"
      } ${target}. Anything using it stops working.`,
      undo:
        "A revoked key cannot be restored. To replace it, create a new key with user_account_api_key_create (another card).",
    }),
  };
}

/** The revoke request: a `DELETE` with no body and no query, as the API admits it. */
export function apiKeyRevokeRequest(input: ApiKeyRevokeInput): DelegatedApprovalRequest {
  return {
    method: "DELETE",
    path: `/accounts/${encodeURIComponent(input.account_id)}/api-keys/${
      encodeURIComponent(input.api_key_id)
    }`,
  };
}
