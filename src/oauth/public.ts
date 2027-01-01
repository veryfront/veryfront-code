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
export {
  airtableConfig,
  asanaConfig,
  atlassianBitbucketConfig,
  atlassianConfluenceConfig,
  atlassianJiraConfig,
  boxConfig,
  clickupConfig,
  createOAuthCallbackDispatcher,
  createOAuthCallbackHandler,
  createOAuthDisconnectHandler,
  createOAuthInitHandler,
  createOAuthStatusHandler,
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
  isSupersededOAuthGrant,
  linearConfig,
  mailchimpConfig,
  MemoryTokenStore,
  microsoftOneDriveConfig,
  microsoftOutlookConfig,
  microsoftSharePointConfig,
  microsoftTeamsConfig,
  mondayConfig,
  notionConfig,
  OAuthProvider,
  OAuthService,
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
} from "./index.ts";
export type {
  AuthorizationUrlOptions,
  GetUserIdFn,
  MemoryTokenStoreOptions,
  OAuthCallbackDispatcherOptions,
  OAuthCallbackHandlerOptions,
  OAuthDisconnectHandlerOptions,
  OAuthInitHandlerOptions,
  OAuthProviderConfig,
  OAuthScopeSource,
  OAuthServiceConfig,
  OAuthState,
  OAuthStatusHandlerOptions,
  OAuthTokens,
  OAuthTokenSnapshot,
  RefreshCapableTokenStore,
  StoredOAuthState,
  TokenExchangeOptions,
  TokenExchangeResult,
  TokenStore,
} from "./index.ts";
