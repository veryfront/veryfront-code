import { createOAuthInitHandler, googleGmailConfig } from "veryfront/oauth";
import { getEnv } from "veryfront/platform/env";
import { tokenStore } from "../../../../lib/token-store.ts";
import { requireUserIdFromRequest } from "../../../../lib/user-id.ts";

export const GET = createOAuthInitHandler(googleGmailConfig, {
  authOptions: getEnv("GMAIL_FILTER_WRITES_ENABLED") === "true"
    ? { scopes: [...googleGmailConfig.defaultScopes, "https://www.googleapis.com/auth/gmail.settings.basic"] }
    : {},
  tokenStore,
  getUserId: requireUserIdFromRequest,
});
