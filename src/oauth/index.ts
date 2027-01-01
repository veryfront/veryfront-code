/**
 * OAuth 2.0 with pre-configured providers.
 *
 * Default supported integrations are visible in the CLI/MCP/runtime connector
 * surface. Additional provider configs are retained for feature-gated
 * integrations enabled with VERYFRONT_EXPERIMENTAL_INTEGRATIONS.
 *
 * @example
 * ```typescript
 * // Create OAuth routes with pre-configured providers
 * import { createOAuthInitHandler, createOAuthCallbackHandler, googleGmailConfig } from "veryfront/oauth";
 * import { tokenStore } from "./persistent-token-store.ts";
 *
 * // app/api/auth/gmail/route.ts
 * export const GET = createOAuthInitHandler(googleGmailConfig, {
 *   tokenStore,
 *   getUserId: (request) => getSessionUserId(request),
 * });
 *
 * // app/api/auth/gmail/callback/route.ts
 * export const GET = createOAuthCallbackHandler(googleGmailConfig, { tokenStore });
 * ```
 *
 * @module oauth
 */

export type {
  AuthorizationUrlOptions,
  OAuthProviderConfig,
  OAuthScopeSource,
  OAuthServiceConfig,
  OAuthState,
  OAuthTokens,
  OAuthTokenSnapshot,
  RefreshCapableTokenStore,
  StoredOAuthState,
  TokenExchangeOptions,
  TokenExchangeResult,
  TokenStore,
} from "./types.ts";

export { OAuthProvider, OAuthService } from "./providers/base.ts";
export { isSupersededOAuthGrant } from "./grant-policy.ts";

export {
  AuthorizationUrlOptionsSchema,
  getAuthorizationUrlOptionsSchema,
  getOAuthProviderConfigSchema,
  getOAuthServiceConfigSchema,
  getOAuthStateSchema,
  getOAuthTokensSchema,
  getTokenExchangeOptionsSchema,
  getTokenExchangeResultSchema,
  OAuthProviderConfigSchema,
  OAuthServiceConfigSchema,
  OAuthStateSchema,
  OAuthTokensSchema,
  TokenExchangeOptionsSchema,
  TokenExchangeResultSchema,
} from "./schemas/index.ts";

export {
  airtableConfig,
  asanaConfig,
  atlassianBitbucketConfig,
  atlassianConfluenceConfig,
  atlassianJiraConfig,
  boxConfig,
  clickupConfig,
  figmaConfig,
  freshdeskConfig,
  githubConfig,
  gitlabConfig,
  googleCalendarConfig,
  googleDocsConfig,
  googleDriveConfig,
  googleGmailConfig,
  googleSheetsConfig,
  hubspotConfig,
  intercomConfig,
  linearConfig,
  mailchimpConfig,
  microsoftOneDriveConfig,
  microsoftOutlookConfig,
  microsoftSharePointConfig,
  microsoftTeamsConfig,
  mondayConfig,
  notionConfig,
  pipedriveConfig,
  quickbooksConfig,
  salesforceConfig,
  shopifyConfig,
  slackConfig,
  trelloConfig,
  twitterConfig,
  webexConfig,
  xeroConfig,
  zoomConfig,
} from "./providers/index.ts";

export { MemoryTokenStore } from "./token-store/index.ts";
export type { MemoryTokenStoreOptions } from "./token-store/index.ts";

export {
  createOAuthCallbackDispatcher,
  createOAuthCallbackHandler,
  createOAuthDisconnectHandler,
  createOAuthInitHandler,
  createOAuthStatusHandler,
  type GetUserIdFn,
  type OAuthCallbackDispatcherOptions,
  type OAuthCallbackHandlerOptions,
  type OAuthDisconnectHandlerOptions,
  type OAuthInitHandlerOptions,
  type OAuthStatusHandlerOptions,
} from "./handlers/index.ts";
