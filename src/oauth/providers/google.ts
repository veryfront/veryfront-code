import type { OAuthServiceConfig } from "../types.ts";

const googleBase = {
  providerId: "google",
  displayName: "Google",
  authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  userInfoUrl: "https://www.googleapis.com/oauth2/v2/userinfo",
  revocationUrl: "https://oauth2.googleapis.com/revoke",
  clientIdEnvVar: "GOOGLE_CLIENT_ID",
  clientSecretEnvVar: "GOOGLE_CLIENT_SECRET",
  additionalAuthParams: {
    access_type: "offline",
    prompt: "consent",
  },
  pkceMode: "supported",
} satisfies Partial<OAuthServiceConfig>;

/** Configuration used by gmail. */
export const googleGmailConfig: OAuthServiceConfig = {
  ...googleBase,
  additionalAuthParams: { ...googleBase.additionalAuthParams },
  serviceId: "gmail",
  displayName: "Gmail",
  apiBaseUrl: "https://gmail.googleapis.com/gmail/v1",
  defaultScopes: ["https://www.googleapis.com/auth/gmail.modify"],
};

/** Configuration used by calendar. */
export const googleCalendarConfig: OAuthServiceConfig = {
  ...googleBase,
  additionalAuthParams: { ...googleBase.additionalAuthParams },
  serviceId: "calendar",
  displayName: "Google Calendar",
  apiBaseUrl: "https://www.googleapis.com/calendar/v3",
  defaultScopes: [
    "https://www.googleapis.com/auth/calendar.readonly",
    "https://www.googleapis.com/auth/calendar.events",
  ],
};

/** Configuration used by sheets. */
export const googleSheetsConfig: OAuthServiceConfig = {
  ...googleBase,
  additionalAuthParams: { ...googleBase.additionalAuthParams },
  serviceId: "sheets",
  displayName: "Google Sheets",
  apiBaseUrl: "https://sheets.googleapis.com/v4",
  defaultScopes: [
    "https://www.googleapis.com/auth/spreadsheets",
    "https://www.googleapis.com/auth/drive.readonly",
    "https://www.googleapis.com/auth/drive.file",
  ],
};

/** Configuration used by drive. */
export const googleDriveConfig: OAuthServiceConfig = {
  ...googleBase,
  additionalAuthParams: { ...googleBase.additionalAuthParams },
  serviceId: "drive",
  displayName: "Google Drive",
  apiBaseUrl: "https://www.googleapis.com/drive/v3",
  defaultScopes: [
    "https://www.googleapis.com/auth/drive.readonly",
    "https://www.googleapis.com/auth/drive.file",
  ],
};

/** Configuration used by Google Docs. */
export const googleDocsConfig: OAuthServiceConfig = {
  ...googleBase,
  additionalAuthParams: { ...googleBase.additionalAuthParams },
  serviceId: "docs-google",
  displayName: "Google Docs",
  apiBaseUrl: "https://docs.googleapis.com/v1",
  defaultScopes: [
    "https://www.googleapis.com/auth/documents",
    "https://www.googleapis.com/auth/drive.readonly",
    "https://www.googleapis.com/auth/drive.file",
  ],
};

export const googleServices = {
  gmail: googleGmailConfig,
  calendar: googleCalendarConfig,
  sheets: googleSheetsConfig,
  drive: googleDriveConfig,
  "docs-google": googleDocsConfig,
} as const;
