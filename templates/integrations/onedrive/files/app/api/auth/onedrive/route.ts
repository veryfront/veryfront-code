import { createOAuthInitHandler, microsoftOneDriveConfig } from "veryfront/oauth";
import { tokenStore } from "../../../../lib/token-store.ts";
import { requireUserIdFromRequest } from "../../../../lib/user-id.ts";

export const GET = createOAuthInitHandler(microsoftOneDriveConfig, {
  tokenStore,
  getUserId: requireUserIdFromRequest,
});
