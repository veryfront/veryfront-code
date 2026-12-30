import { createOAuthCallbackHandler, driveConfig } from "veryfront/oauth";
import { tokenStore } from "../../../../../lib/token-store.ts";
import { requireUserIdFromRequest } from "../../../../../lib/user-id.ts";

export const GET = createOAuthCallbackHandler(driveConfig, {
  tokenStore,
  getUserId: requireUserIdFromRequest,
});
