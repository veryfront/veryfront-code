import { createOAuthInitHandler, gmailConfig } from "veryfront/oauth";
import { getEnv } from "veryfront/platform/env";
import { tokenStore } from "../../../../lib/token-store.ts";
import { requireUserIdFromRequest } from "../../../../lib/user-id.ts";

export const GET = createOAuthInitHandler(gmailConfig, {
  authOptions: getEnv("GMAIL_FILTER_WRITES_ENABLED") === "true"
    ? { scopes: [...gmailConfig.defaultScopes, "https://www.googleapis.com/auth/gmail.settings.basic"] }
    : {},
  tokenStore,
  getUserId: requireUserIdFromRequest,
});
