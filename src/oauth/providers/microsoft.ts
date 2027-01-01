import type { OAuthServiceConfig } from "../types.ts";

const graphApiBaseUrl = "https://graph.microsoft.com/v1.0";

const microsoftBase = {
  providerId: "microsoft",
  displayName: "Microsoft",
  authorizationUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
  tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
  userInfoUrl: "https://graph.microsoft.com/v1.0/me",
  clientIdEnvVar: "MICROSOFT_CLIENT_ID",
  clientSecretEnvVar: "MICROSOFT_CLIENT_SECRET",
  additionalAuthParams: {
    response_mode: "query",
  },
  pkceMode: "supported",
} satisfies Omit<OAuthServiceConfig, "serviceId" | "apiBaseUrl" | "defaultScopes">;

/** Configuration used by outlook. */
export const microsoftOutlookConfig: OAuthServiceConfig = {
  ...microsoftBase,
  additionalAuthParams: { ...microsoftBase.additionalAuthParams },
  serviceId: "outlook",
  displayName: "Outlook",
  apiBaseUrl: graphApiBaseUrl,
  defaultScopes: [
    "Mail.Read",
    "Mail.Send",
    "Mail.ReadWrite",
    "Mail.Read.Shared",
    "Mail.ReadWrite.Shared",
    "Calendars.Read",
    "Calendars.ReadWrite",
    "offline_access",
  ],
};

/** Configuration used by teams. */
export const microsoftTeamsConfig: OAuthServiceConfig = {
  ...microsoftBase,
  additionalAuthParams: { ...microsoftBase.additionalAuthParams },
  serviceId: "teams",
  displayName: "Microsoft Teams",
  apiBaseUrl: graphApiBaseUrl,
  defaultScopes: [
    "Chat.Read",
    "Chat.ReadWrite",
    "ChannelMessage.Send",
    "ChannelMessage.Read.All",
    "Channel.ReadBasic.All",
    "Team.ReadBasic.All",
    "User.ReadBasic.All",
    "offline_access",
  ],
};

/** Configuration used by share point. */
export const microsoftSharePointConfig: OAuthServiceConfig = {
  ...microsoftBase,
  additionalAuthParams: { ...microsoftBase.additionalAuthParams },
  serviceId: "sharepoint",
  displayName: "SharePoint",
  apiBaseUrl: graphApiBaseUrl,
  defaultScopes: [
    "Sites.Read.All",
    "Sites.ReadWrite.All",
    "Files.ReadWrite",
    "Files.Read.All",
    "Files.ReadWrite.All",
    "offline_access",
  ],
};

/** Configuration used by one drive. */
export const microsoftOneDriveConfig: OAuthServiceConfig = {
  ...microsoftBase,
  additionalAuthParams: { ...microsoftBase.additionalAuthParams },
  serviceId: "onedrive",
  displayName: "OneDrive",
  apiBaseUrl: graphApiBaseUrl,
  defaultScopes: [
    "Files.Read",
    "Files.ReadWrite",
    "Files.Read.All",
    "Files.ReadWrite.All",
    "offline_access",
  ],
};

export const microsoftServices = {
  outlook: microsoftOutlookConfig,
  teams: microsoftTeamsConfig,
  sharepoint: microsoftSharePointConfig,
  onedrive: microsoftOneDriveConfig,
} as const;
