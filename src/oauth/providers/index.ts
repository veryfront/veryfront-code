/**
 * OAuth Providers
 *
 * @module oauth/providers
 */

export { type EnvReader, OAuthProvider, OAuthService } from "./base.ts";

export {
  googleCalendarConfig,
  googleDocsConfig,
  googleDriveConfig,
  googleGmailConfig,
  googleServices,
  googleSheetsConfig,
} from "./google.ts";

export {
  microsoftOneDriveConfig,
  microsoftOutlookConfig,
  microsoftServices,
  microsoftSharePointConfig,
  microsoftTeamsConfig,
} from "./microsoft.ts";

export {
  atlassianBitbucketConfig,
  atlassianConfluenceConfig,
  atlassianJiraConfig,
  atlassianServices,
} from "./atlassian.ts";

export {
  airtableConfig,
  asanaConfig,
  boxConfig,
  clickupConfig,
  commonServices,
  figmaConfig,
  freshdeskConfig,
  githubConfig,
  gitlabConfig,
  hubspotConfig,
  intercomConfig,
  linearConfig,
  mailchimpConfig,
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
} from "./common.ts";

export type {
  AuthorizationUrlOptions,
  OAuthProviderConfig,
  OAuthServiceConfig,
  OAuthState,
  OAuthTokens,
  OAuthTokenSnapshot,
  RefreshCapableTokenStore,
  TokenExchangeOptions,
  TokenExchangeResult,
  TokenStore,
} from "../types.ts";
