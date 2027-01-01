import { createOAuthCallbackHandler, microsoftOutlookConfig } from "veryfront/oauth";
import { tokenStore } from "../../../../../lib/token-store.ts";
import { requireUserIdFromRequest } from "../../../../../lib/user-id.ts";

export const GET = createOAuthCallbackHandler(microsoftOutlookConfig, {
  tokenStore,
  getUserId: requireUserIdFromRequest,
});
