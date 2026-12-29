import { createArgParser, parseArgsOrThrow } from "#cli/shared/args";
import {
  type ApiClient,
  createApiClient,
  NO_LINKED_PROJECT_MESSAGE,
  type ResolvedConfig,
  resolveLinkedProjectConfigWithAuth,
} from "#cli/shared/config";
import { projectApiReference } from "#cli/shared/project-resolution";
import type { ParsedArgs } from "#cli/shared/types";
import type { ApiResult } from "veryfront/api";
import { INVALID_ARGUMENT, VeryfrontError } from "veryfront/errors";
import { sanitizeLogText } from "veryfront/internal/utils/logger";
import { defineSchema, lazySchema } from "veryfront/schemas";
import { createSuccessEnvelope, isJsonMode, outputJson } from "../../shared/json-output.ts";

const parseListArgs = createArgParser(
  lazySchema(defineSchema((v) => v.object({}))),
  {},
  { rejectUnknown: true },
);

type KeyPage = ApiResult<"listApiKeys", false>;
type KeyMetadata = KeyPage["data"][number];

// Only expose fields from the list contract, even if a response includes a secret.
function metadata(key: KeyMetadata): KeyMetadata {
  return {
    id: key.id,
    project_id: key.project_id,
    user_id: key.user_id,
    account_id: key.account_id,
    name: key.name,
    key_prefix: key.key_prefix,
    last_used_at: key.last_used_at,
    expires_at: key.expires_at,
    created_at: key.created_at,
    updated_at: key.updated_at,
    status: key.status,
    revoked_at: key.revoked_at,
    scopes: key.scopes,
    scope: key.scope,
    inference_limits: key.inference_limits,
    requests_30d: key.requests_30d,
    budget: key.budget,
    budget_status: key.budget_status,
  };
}

async function listKeys(client: Pick<ApiClient, "get">, reference: string): Promise<KeyMetadata[]> {
  const query = { project_reference: reference, status: "all", limit: "100" };
  const keys: KeyMetadata[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: KeyPage = await client.get("/api-keys", cursor ? { ...query, cursor } : query);
    keys.push(...page.data.map(metadata));
    cursor = page.page_info.next;
    if (cursor && seen.has(cursor)) throw new Error("The API returned a repeated API key cursor.");
    if (cursor) seen.add(cursor);
  } while (cursor);
  return keys;
}

export async function handleApiKeysCommand(
  args: ParsedArgs,
  dependencies: {
    resolveConfig?: () => Promise<ResolvedConfig>;
    createClient?: (config: ResolvedConfig) => Pick<ApiClient, "get">;
  } = {},
): Promise<void> {
  if (args._[1] !== "list" || args._.length !== 2) {
    throw INVALID_ARGUMENT.create({ detail: "Usage: veryfront api-keys list [--json]" });
  }
  parseArgsOrThrow(parseListArgs, "api-keys list", args);
  const config = await (dependencies.resolveConfig ?? resolveLinkedProjectConfigWithAuth)().catch(
    (error: unknown) => {
      if (
        error instanceof VeryfrontError && error.slug === "invalid-argument" &&
        error.message.includes(NO_LINKED_PROJECT_MESSAGE)
      ) {
        throw INVALID_ARGUMENT.create({
          detail: "No project is linked to this folder. Run `veryfront pull <slug>` to link one.",
        });
      }
      throw error;
    },
  );
  const client = (dependencies.createClient ?? createApiClient)(config);
  const keys = await listKeys(client, projectApiReference(config));
  if (isJsonMode()) {
    if (JSON.stringify(keys).includes(config.apiToken)) {
      throw new Error("The API returned unsafe API key metadata.");
    }
    await outputJson(createSuccessEnvelope("api-keys", { keys }));
    return;
  }
  if (!keys.length) {
    console.log("No API keys.");
    return;
  }
  const headers = ["NAME", "KEY PREFIX", "SCOPES", "STATUS", "EXPIRES AT", "LAST USED AT"];
  const rows = keys.map((key) =>
    [
      key.name,
      key.key_prefix,
      key.scopes.join(", ") || "-",
      key.status,
      key.expires_at ?? "-",
      key.last_used_at ?? "-",
    ].map(sanitizeLogText)
  );
  const widths = headers.map((header) => header.length);
  for (const row of rows) {
    row.forEach((value, i) => {
      if (value.includes(config.apiToken)) {
        throw new Error("The API returned unsafe API key metadata.");
      }
      widths[i] = Math.max(widths[i]!, value.length);
    });
  }
  for (const row of [headers, ...rows]) {
    console.log(row.map((value, i) => value.padEnd(widths[i]!)).join("  ").trimEnd());
  }
}
