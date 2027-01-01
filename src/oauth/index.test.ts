import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import * as handlerModule from "./handlers/index.ts";
import * as oauthModule from "./index.ts";
import * as providerModule from "./providers/index.ts";
import * as publicOAuthModule from "./public.ts";
import * as tokenStoreModule from "./token-store/index.ts";

const expectedRuntimeExports = [
  "AuthorizationUrlOptionsSchema",
  "MemoryTokenStore",
  "OAuthProvider",
  "OAuthProviderConfigSchema",
  "OAuthService",
  "OAuthServiceConfigSchema",
  "OAuthStateSchema",
  "OAuthTokensSchema",
  "TokenExchangeOptionsSchema",
  "TokenExchangeResultSchema",
  "airtableConfig",
  "asanaConfig",
  "atlassianBitbucketConfig",
  "boxConfig",
  "googleCalendarConfig",
  "clickupConfig",
  "atlassianConfluenceConfig",
  "createOAuthCallbackDispatcher",
  "createOAuthCallbackHandler",
  "createOAuthDisconnectHandler",
  "createOAuthInitHandler",
  "createOAuthStatusHandler",
  "googleDocsConfig",
  "googleDriveConfig",
  "figmaConfig",
  "freshdeskConfig",
  "getAuthorizationUrlOptionsSchema",
  "getOAuthProviderConfigSchema",
  "getOAuthServiceConfigSchema",
  "getOAuthStateSchema",
  "getOAuthTokensSchema",
  "getTokenExchangeOptionsSchema",
  "getTokenExchangeResultSchema",
  "githubConfig",
  "gitlabConfig",
  "googleGmailConfig",
  "hubspotConfig",
  "intercomConfig",
  "isSupersededOAuthGrant",
  "atlassianJiraConfig",
  "linearConfig",
  "mailchimpConfig",
  "mondayConfig",
  "notionConfig",
  "microsoftOneDriveConfig",
  "microsoftOutlookConfig",
  "pipedriveConfig",
  "quickbooksConfig",
  "salesforceConfig",
  "microsoftSharePointConfig",
  "googleSheetsConfig",
  "shopifyConfig",
  "slackConfig",
  "microsoftTeamsConfig",
  "trelloConfig",
  "twitterConfig",
  "webexConfig",
  "xeroConfig",
  "zoomConfig",
].sort();

describe("oauth/index.ts exports", () => {
  it("preserves the exact runtime surface for veryfront/oauth", () => {
    assertEquals(Object.keys(oauthModule).sort(), expectedRuntimeExports);
    assertEquals(
      Object.keys(publicOAuthModule).sort(),
      expectedRuntimeExports.filter((name) => !name.endsWith("Schema")),
    );
  });

  it("wires every provider-qualified config to its owning service", () => {
    const providers = [
      ["googleCalendarConfig", providerModule.googleServices.calendar],
      ["googleDocsConfig", providerModule.googleServices["docs-google"]],
      ["googleDriveConfig", providerModule.googleServices.drive],
      ["googleGmailConfig", providerModule.googleServices.gmail],
      ["googleSheetsConfig", providerModule.googleServices.sheets],
      ["microsoftOneDriveConfig", providerModule.microsoftServices.onedrive],
      ["microsoftOutlookConfig", providerModule.microsoftServices.outlook],
      ["microsoftSharePointConfig", providerModule.microsoftServices.sharepoint],
      ["microsoftTeamsConfig", providerModule.microsoftServices.teams],
      ["atlassianBitbucketConfig", providerModule.atlassianServices.bitbucket],
      ["atlassianConfluenceConfig", providerModule.atlassianServices.confluence],
      ["atlassianJiraConfig", providerModule.atlassianServices.jira],
    ] as const;
    for (const [name, config] of providers) {
      assertStrictEquals(oauthModule[name], config);
      assertStrictEquals(publicOAuthModule[name], config);
    }
  });

  it("keeps representative public exports wired to their owning modules", () => {
    assertStrictEquals(oauthModule.githubConfig, providerModule.githubConfig);
    assertStrictEquals(oauthModule.slackConfig, providerModule.slackConfig);
    assertStrictEquals(oauthModule.MemoryTokenStore, tokenStoreModule.MemoryTokenStore);
    assertStrictEquals(
      oauthModule.createOAuthCallbackDispatcher,
      handlerModule.createOAuthCallbackDispatcher,
    );
    assertStrictEquals(
      publicOAuthModule.createOAuthInitHandler,
      oauthModule.createOAuthInitHandler,
    );
    assertStrictEquals(publicOAuthModule.OAuthService, oauthModule.OAuthService);
  });
});
