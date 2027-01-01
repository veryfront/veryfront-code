import { createOAuthCallbackHandler, googleDocsConfig } from "veryfront/oauth";
import { tokenStore } from "../../../../../lib/token-store.ts";
import { requireUserIdFromRequest } from "../../../../../lib/user-id.ts";

export const GET = createOAuthCallbackHandler(googleDocsConfig, {
  tokenStore,
  getUserId: requireUserIdFromRequest,
});
