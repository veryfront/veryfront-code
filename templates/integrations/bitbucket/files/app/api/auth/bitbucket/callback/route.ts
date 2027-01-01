import { createOAuthCallbackHandler, atlassianBitbucketConfig } from "veryfront/oauth";
import { tokenStore } from "../../../../../lib/token-store.ts";
import { requireUserIdFromRequest } from "../../../../../lib/user-id.ts";

export const GET = createOAuthCallbackHandler(atlassianBitbucketConfig, {
  tokenStore,
  getUserId: requireUserIdFromRequest,
});
