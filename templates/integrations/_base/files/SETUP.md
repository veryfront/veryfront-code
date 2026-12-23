# Integration Setup Guide

This guide helps you set up credentials for all 50+ service integrations available in Veryfront.

## Quick Start

```bash
# Create a new project with integrations
veryfront init my-app --integrations slack,github,notion

# Start development
cd my-app
veryfront dev
```

Visit `http://localhost:3000/api/auth/{service}` to connect each service.

---

## Table of Contents

- [Google Services](#google-services) (Gmail, Calendar, Drive, Docs, Sheets)
- [Microsoft Services](#microsoft-services) (Outlook, Teams, SharePoint, OneDrive)
- [Atlassian Services](#atlassian-services) (Jira, Confluence)
- [Communication](#communication) (Slack, Twilio, Zoom, Webex)
- [Project Management](#project-management) (Asana, Monday, Trello, ClickUp, Linear, Notion)
- [Developer Tools](#developer-tools) (GitHub, GitLab, Bitbucket, Figma, Sentry, PostHog)
- [CRM & Sales](#crm--sales) (Salesforce, Pipedrive, Intercom, Zendesk, Freshdesk)
- [Databases](#databases) (Supabase, Neon, Airtable, Snowflake)
- [Cloud & Storage](#cloud--storage) (AWS, Box)
- [Finance](#finance) (Stripe, QuickBooks, Xero)
- [Marketing](#marketing) (Mailchimp, Twitter)
- [E-commerce](#e-commerce) (Shopify)
- [AI & Analytics](#ai--analytics) (Anthropic, Mixpanel)

---

## Google Services

**Gmail, Calendar, Drive, Docs, Sheets** all use the same Google OAuth credentials.

### Setup Steps

1. Go to [Google Cloud Console](https://console.cloud.google.com/apis/credentials)
2. Create a new project or select existing
3. Enable required APIs:
   - Gmail API
   - Google Calendar API
   - Google Drive API
   - Google Docs API
   - Google Sheets API
4. Go to **OAuth consent screen**:
   - User Type: External (or Internal for Workspace)
   - Add scopes for each API you need
5. Go to **Credentials** > **Create Credentials** > **OAuth client ID**:
   - Application type: Web application
   - Authorized redirect URIs:
     ```
     http://localhost:3000/api/auth/gmail/callback
     http://localhost:3000/api/auth/calendar/callback
     http://localhost:3000/api/auth/drive/callback
     http://localhost:3000/api/auth/docs-google/callback
     http://localhost:3000/api/auth/sheets/callback
     ```

### Environment Variables

```env
GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=your-client-secret
```

### Required Scopes by Service

| Service  | Scopes                                                                                                                           |
| -------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Gmail    | `gmail.modify` (read, drafts, send, labels, and reversible Trash) |
| Calendar | `calendar.readonly`, `calendar.events`                                                                                           |
| Drive    | `drive.readonly`, `drive.file`                                                                                                   |
| Docs     | `documents`, `drive.readonly`, `drive.file`                                                                                      |
| Sheets   | `spreadsheets`, `drive.readonly`, `drive.file` |

---

## Microsoft Services

**Outlook, Teams, SharePoint, OneDrive** use Microsoft OAuth (Azure AD).

### Setup Steps

1. Go to [Azure Portal](https://portal.azure.com/#blade/Microsoft_AAD_RegisteredApps/ApplicationsListBlade)
2. Click **New registration**:
   - Name: Your app name
   - Supported account types: Accounts in any organizational directory
   - Redirect URI: Web, `http://localhost:3000/api/auth/outlook/callback`
3. After creation, go to **Certificates & secrets**:
   - Create a new client secret
4. Go to **API permissions**:
   - Add Microsoft Graph permissions

### Environment Variables

```env
MICROSOFT_CLIENT_ID=your-application-client-id
MICROSOFT_CLIENT_SECRET=your-client-secret
```

### Required Scopes by Service

| Service    | Scopes                                                                                                                                         |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Outlook    | `Mail.Read`, `Mail.Send`, `Calendars.ReadWrite`                                                                                                |
| Teams      | `Chat.Read`, `Chat.ReadWrite`, `ChannelMessage.Send`, `ChannelMessage.Read.All`, `Channel.ReadBasic.All`, `Team.ReadBasic.All`, `User.ReadBasic.All` |
| SharePoint | `Sites.Read.All`, `Files.ReadWrite.All`                                                                                                        |
| OneDrive   | `Files.Read`, `Files.ReadWrite`                                                                                                                |

Microsoft Teams needs an administrator to grant `ChannelMessage.Read.All` for the
organization; without it the channel read tools fail even though chat still works.

---

## Atlassian Services

**Jira and Confluence** use Atlassian OAuth 2.0 (3LO).

### Setup Steps

1. Go to [Atlassian Developer Console](https://developer.atlassian.com/console/myapps/)
2. Click **Create** > **OAuth 2.0 integration**
3. Configure:
   - Name: Your app name
   - Callback URL: `http://localhost:3000/api/auth/jira/callback`
4. Add required scopes in **Permissions**
5. (Optional) To pick a site other than the first one your token can access, get its Cloud ID from `https://your-domain.atlassian.net/_edge/tenant_info`

### Environment Variables

```env
ATLASSIAN_CLIENT_ID=your-client-id
ATLASSIAN_CLIENT_SECRET=your-client-secret
# Optional; defaults to the first accessible site
JIRA_CLOUD_ID=your-cloud-id
CONFLUENCE_CLOUD_ID=your-cloud-id
```

### Required Scopes

| Service    | Scopes                                                    |
| ---------- | --------------------------------------------------------- |
| Jira       | `read:jira-work`, `write:jira-work`, `read:jira-user`     |
| Confluence | `read:confluence-content.all`, `write:confluence-content` |

---

## Communication

### Slack

1. Go to [Slack API Apps](https://api.slack.com/apps)
2. Click **Create New App** > **From scratch**
3. Go to **OAuth & Permissions**:
   - Add redirect URL: `http://localhost:3000/api/auth/slack/callback`
   - Add scopes: `channels:history`, `channels:read`, `chat:write`, `groups:history`, `groups:read`, `im:history`, `im:read`, `mpim:history`, `mpim:read`, `users:read`
4. **Install to Workspace**

```env
SLACK_CLIENT_ID=your-client-id
SLACK_CLIENT_SECRET=your-client-secret
```

### Twilio (SMS/WhatsApp)

1. Go to [Twilio Console](https://console.twilio.com/)
2. Get Account SID and Auth Token from dashboard
3. Get or buy a phone number for sending

```env
TWILIO_ACCOUNT_SID=your-account-sid
TWILIO_AUTH_TOKEN=your-auth-token
TWILIO_PHONE_NUMBER=+1234567890
```

### Zoom

1. Go to [Zoom App Marketplace](https://marketplace.zoom.us/develop/create)
2. Create **OAuth App**
3. Configure redirect: `http://localhost:3000/api/auth/zoom/callback`
4. Add scopes: `meeting:read`, `meeting:write`, `user:read`

```env
ZOOM_CLIENT_ID=your-client-id
ZOOM_CLIENT_SECRET=your-client-secret
```

### Webex

1. Go to [Webex for Developers](https://developer.webex.com/my-apps)
2. Create new integration
3. Redirect URI: `http://localhost:3000/api/auth/webex/callback`
4. Scopes: `spark:messages_read`, `spark:messages_write`, `spark:rooms_read`

```env
WEBEX_CLIENT_ID=your-client-id
WEBEX_CLIENT_SECRET=your-client-secret
```

---

## Project Management

### Asana

1. Go to [Asana Developer Console](https://app.asana.com/0/developer-console)
2. Create new app
3. Set redirect URL: `http://localhost:3000/api/auth/asana/callback`

```env
ASANA_CLIENT_ID=your-client-id
ASANA_CLIENT_SECRET=your-client-secret
```

### Monday.com

1. Go to [Monday Apps](https://auth.monday.com/oauth2/authorize)
2. Create new app in your account's Developer section
3. Configure OAuth with redirect: `http://localhost:3000/api/auth/monday/callback`

```env
MONDAY_CLIENT_ID=your-client-id
MONDAY_CLIENT_SECRET=your-client-secret
```

### Trello

The CLI does not scaffold this integration because its OAuth provider adapter is not implemented.
Experimental integration flags do not enable it. The settings below apply to a custom provider adapter.

1. Go to [Trello Power-Ups Admin](https://trello.com/power-ups/admin)
2. Create new Power-Up
3. Configure OAuth redirect: `http://localhost:3000/api/auth/trello/callback`

```env
TRELLO_API_KEY=your-api-key
TRELLO_API_SECRET=your-api-secret
```

### ClickUp

1. Go to [ClickUp API Settings](https://app.clickup.com/settings/apps)
2. Create new app
3. Redirect URL: `http://localhost:3000/api/auth/clickup/callback`

```env
CLICKUP_CLIENT_ID=your-client-id
CLICKUP_CLIENT_SECRET=your-client-secret
```

### Linear

1. Go to [Linear Settings > API](https://linear.app/settings/api)
2. Create OAuth application
3. Callback URL: `http://localhost:3000/api/auth/linear/callback`

```env
LINEAR_CLIENT_ID=your-client-id
LINEAR_CLIENT_SECRET=your-client-secret
```

### Notion

1. Go to [Notion Integrations](https://www.notion.so/my-integrations)
2. Create new **public** integration (for OAuth)
3. Set redirect URI: `http://localhost:3000/api/auth/notion/callback`
4. **Important**: Share pages with your integration

```env
NOTION_CLIENT_ID=your-oauth-client-id
NOTION_CLIENT_SECRET=your-oauth-client-secret
```

---

## Developer Tools

### GitHub

1. Go to [GitHub Developer Settings](https://github.com/settings/developers)
2. Create **New OAuth App**
3. Authorization callback: `http://localhost:3000/api/auth/github/callback`

```env
GITHUB_CLIENT_ID=your-client-id
GITHUB_CLIENT_SECRET=your-client-secret
```

### GitLab

1. Go to [GitLab Applications](https://gitlab.com/-/profile/applications)
2. Create new application
3. Redirect URI: `http://localhost:3000/api/auth/gitlab/callback`
4. Scopes: `read_user`, `read_api`, `read_repository`

```env
GITLAB_CLIENT_ID=your-application-id
GITLAB_CLIENT_SECRET=your-secret
```

### Bitbucket

1. Go to [Bitbucket App Passwords](https://bitbucket.org/account/settings/app-passwords/) or create OAuth consumer
2. For OAuth: Workspace settings > OAuth consumers
3. Callback URL: `http://localhost:3000/api/auth/bitbucket/callback`

```env
BITBUCKET_CLIENT_ID=your-client-id
BITBUCKET_CLIENT_SECRET=your-client-secret
```

### Figma

1. Go to [Figma Developers](https://www.figma.com/developers/apps)
2. Create new app
3. Callback URL: `http://localhost:3000/api/auth/figma/callback`

```env
FIGMA_CLIENT_ID=your-client-id
FIGMA_CLIENT_SECRET=your-client-secret
```

### Sentry

Uses an auth token (no OAuth).

1. Go to [Sentry Auth Tokens](https://sentry.io/settings/account/api/auth-tokens/)
2. Create a token with `org:read`, `project:read`, `event:read` and `event:write`

```env
SENTRY_AUTH_TOKEN=your-auth-token
SENTRY_ORG=your-organization-slug
```

### PostHog

Uses API key authentication (no OAuth).

1. Create a personal API key in your PostHog account settings
2. Copy the project API key from your project settings; the capture-event tool sends it

```env
POSTHOG_API_KEY=phx_your-api-key
POSTHOG_PROJECT_API_KEY=phc_your-project-api-key
POSTHOG_HOST=https://app.posthog.com
```

---

## CRM & Sales

### Salesforce

The CLI does not scaffold this integration because its OAuth provider adapter is not implemented.
Experimental integration flags do not enable it. The settings below apply to a custom provider adapter.

1. Go to [Salesforce Setup](https://login.salesforce.com/) > App Manager
2. Create **New Connected App**
3. Enable OAuth, add callback: `http://localhost:3000/api/auth/salesforce/callback`
4. Required scopes: `api`, `refresh_token`

```env
SALESFORCE_CLIENT_ID=your-consumer-key
SALESFORCE_CLIENT_SECRET=your-consumer-secret
SALESFORCE_INSTANCE_URL=https://your-domain.my.salesforce.com
```

### Pipedrive

1. Go to [Pipedrive Marketplace Manager](https://developers.pipedrive.com/)
2. Create new app
3. OAuth redirect: `http://localhost:3000/api/auth/pipedrive/callback`

```env
PIPEDRIVE_CLIENT_ID=your-client-id
PIPEDRIVE_CLIENT_SECRET=your-client-secret
```

### Intercom

1. Go to [Intercom Developer Hub](https://developers.intercom.com/)
2. Create new app
3. Configure OAuth: `http://localhost:3000/api/auth/intercom/callback`

```env
INTERCOM_CLIENT_ID=your-client-id
INTERCOM_CLIENT_SECRET=your-client-secret
```

### Zendesk

1. Go to Admin Center > Apps and integrations > APIs > Zendesk API
2. Create OAuth client
3. Redirect URL: `http://localhost:3000/api/auth/zendesk/callback`

```env
ZENDESK_CLIENT_ID=your-client-id
ZENDESK_CLIENT_SECRET=your-client-secret
ZENDESK_SUBDOMAIN=your-subdomain
```

### Freshdesk

Uses API key authentication.

1. Go to Profile Settings in Freshdesk
2. Find your API Key

```env
FRESHDESK_API_KEY=your-api-key
FRESHDESK_DOMAIN=your-domain.freshdesk.com
```

---

## Databases

### Supabase

Uses API key (no OAuth needed).

1. Go to your Supabase project dashboard
2. Go to Settings > API
3. Copy the `anon` or `service_role` key

```env
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_ANON_KEY=your-anon-key
SUPABASE_SERVICE_KEY=your-service-role-key
```

### Neon

Uses API key authentication.

1. Go to [Neon Console](https://console.neon.tech/)
2. Create API key in Account Settings

```env
NEON_API_KEY=your-api-key
DATABASE_URL=postgres://user:password@your-endpoint.neon.tech/dbname?sslmode=require
```

### Airtable

1. Go to [Airtable Account](https://airtable.com/account)
2. Create personal access token or OAuth app
3. For OAuth: [Airtable OAuth](https://airtable.com/create/oauth)

```env
AIRTABLE_API_KEY=your-api-key
# Or for OAuth:
AIRTABLE_CLIENT_ID=your-client-id
AIRTABLE_CLIENT_SECRET=your-client-secret
```

### Snowflake

Uses a programmatic access token (PAT) with the SQL API.

1. Get your Snowflake account identifier
2. Create a programmatic access token for a user with appropriate permissions

```env
SNOWFLAKE_PAT=your-programmatic-access-token
SNOWFLAKE_ACCOUNT=your-account-identifier
SNOWFLAKE_WAREHOUSE=your-warehouse
SNOWFLAKE_DATABASE=your-database
```

---

## Cloud & Storage

### AWS

Uses IAM credentials.

1. Go to [AWS IAM Console](https://console.aws.amazon.com/iam/)
2. Create a new IAM user with programmatic access
3. Attach policies for services you need (S3, EC2, Lambda, etc.)

```env
AWS_ACCESS_KEY_ID=your-access-key
AWS_SECRET_ACCESS_KEY=your-secret-key
AWS_REGION=us-east-1
```

### Box

1. Go to [Box Developer Console](https://app.box.com/developers/console)
2. Create new app with OAuth 2.0
3. Redirect URI: `http://localhost:3000/api/auth/box/callback`

```env
BOX_CLIENT_ID=your-client-id
BOX_CLIENT_SECRET=your-client-secret
```

---

## Finance

### Stripe

Uses API key (no OAuth for basic usage).

1. Go to [Stripe Dashboard](https://dashboard.stripe.com/apikeys)
2. Get your secret key (use test key for development)

```env
STRIPE_SECRET_KEY=sk_test_your-secret-key
STRIPE_PUBLISHABLE_KEY=pk_test_your-publishable-key
```

### QuickBooks

1. Go to [Intuit Developer](https://developer.intuit.com/)
2. Create app and get OAuth credentials
3. Redirect URI: `http://localhost:3000/api/auth/quickbooks/callback`
4. For a sandbox company, set the API host to `sandbox-quickbooks.api.intuit.com`

```env
QUICKBOOKS_CLIENT_ID=your-client-id
QUICKBOOKS_CLIENT_SECRET=your-client-secret
QUICKBOOKS_API_HOST=sandbox-quickbooks.api.intuit.com
```

### Xero

1. Go to [Xero Developer](https://developer.xero.com/app/manage)
2. Create app
3. Redirect URI: `http://localhost:3000/api/auth/xero/callback`

```env
XERO_CLIENT_ID=your-client-id
XERO_CLIENT_SECRET=your-client-secret
```

---

## Marketing

### Mailchimp

1. Go to [Mailchimp Account API Keys](https://us1.admin.mailchimp.com/account/api/)
2. For OAuth: Register app at [Mailchimp OAuth](https://admin.mailchimp.com/account/oauth2/)
3. Redirect: `http://localhost:3000/api/auth/mailchimp/callback`

```env
MAILCHIMP_CLIENT_ID=your-client-id
MAILCHIMP_CLIENT_SECRET=your-client-secret
# Or API key:
MAILCHIMP_API_KEY=your-api-key-us1
```

### Twitter/X

1. Go to [Twitter Developer Portal](https://developer.twitter.com/en/portal/dashboard)
2. Create project and app
3. Enable OAuth 2.0
4. Callback URL: `http://localhost:3000/api/auth/twitter/callback`

```env
TWITTER_CLIENT_ID=your-client-id
TWITTER_CLIENT_SECRET=your-client-secret
```

---

## E-commerce

### Shopify

The CLI does not scaffold this integration because its OAuth provider adapter is not implemented.
Experimental integration flags do not enable it. The settings below apply to a custom provider adapter.

1. Go to [Shopify Partners](https://partners.shopify.com/)
2. Create new app
3. App URL and redirect: `http://localhost:3000/api/auth/shopify/callback`

```env
SHOPIFY_CLIENT_ID=your-api-key
SHOPIFY_CLIENT_SECRET=your-api-secret
SHOPIFY_SHOP_NAME=your-store.myshopify.com
```

---

## AI & Analytics

### Anthropic (Admin API)

For organization management and usage tracking.

1. Go to [Anthropic Console](https://console.anthropic.com/)
2. Create Admin API key (requires admin access)

```env
ANTHROPIC_ADMIN_API_KEY=your-admin-api-key
```

### Mixpanel

Use a service account for query and export APIs. If your local scaffold uses a legacy
project API secret, set `MIXPANEL_API_SECRET` instead of the service-account username
and secret. Both credential paths require `MIXPANEL_PROJECT_ID` and
`MIXPANEL_PROJECT_TOKEN` for the complete scaffold. Regional projects must use
their matching API and export hosts.

1. Go to [Mixpanel Project Settings](https://mixpanel.com/settings/project)
2. Create a service account for query and export access
3. Note the project ID and select the US, EU, or India hosts

```env
MIXPANEL_SERVICE_ACCOUNT_USERNAME=your-service-account-username
MIXPANEL_SERVICE_ACCOUNT_SECRET=your-service-account-secret
MIXPANEL_PROJECT_ID=your-project-id
MIXPANEL_PROJECT_TOKEN=your-project-token
MIXPANEL_API_SECRET=your-api-secret
MIXPANEL_HOST=eu.mixpanel.com
MIXPANEL_EXPORT_HOST=data-eu.mixpanel.com
```

---

## Testing Your Setup

After configuring credentials:

```bash
# Start the dev server
veryfront dev

# Test each integration by visiting:
# http://localhost:3000/api/auth/{service}

# Check connection status
curl http://localhost:3000/api/connections
```

## Troubleshooting

### Common Issues

| Error                  | Solution                                                       |
| ---------------------- | -------------------------------------------------------------- |
| "Invalid redirect URI" | Ensure callback URL matches exactly (including trailing slash) |
| "Invalid client"       | Check CLIENT_ID is correct and app is published                |
| "Access denied"        | Verify all required scopes are added                           |
| "Token expired"        | Implement refresh token flow or re-authenticate                |

### Debug Mode

Enable debug logging:

```bash
DEBUG=veryfront:oauth veryfront dev
```

### Token storage

The generated token-store proxy uses in-memory storage only in an explicit
development or test environment. For production:

1. Select a storage extension that provides a durable
   `RefreshCapableTokenStore`.
2. Configure it with `configureTokenStore()` before the first OAuth request.
3. Ensure the extension encrypts tokens, atomically consumes OAuth state,
   implements compare-and-set, and uses a bounded, crash-recoverable
   distributed lease for refresh locking.

```typescript
// lib/configure-oauth-storage.ts (import once during application startup)
import type { RefreshCapableTokenStore } from "veryfront/oauth";
import { configureTokenStore } from "./token-store.ts";
import { createApplicationOAuthTokenStore } from "./storage/oauth.ts";

const oauthStore: RefreshCapableTokenStore = createApplicationOAuthTokenStore();
configureTokenStore(oauthStore);
```

`createApplicationOAuthTokenStore` is the factory exported by your selected
storage extension. Veryfront core does not select or import the backend.

### Authenticated OAuth routes

Generated OAuth routes call `requireUserIdFromRequest` in `lib/user-id.ts`.
The generated `resolveAuthenticatedUserId` seam deliberately throws in every
runtime mode until you replace it with a resolver backed by your server-side
session or verified JWT. The surrounding request boundary validates the
returned id. There is no development escape hatch because an ambient default
identity makes all visitors share one token owner.

```ts
// lib/user-id.ts
export async function resolveAuthenticatedUserId(request: Request) {
  const session = await verifySession(request); // your session/JWT check
  return session?.userId ?? null; // null => anonymous => routes answer 401
}
```

Raw request headers are not an authentication boundary. Never return a value
copied from an untrusted header such as `x-user-id`.

### Authenticated tool context

Generated integration tools resolve the token owner from `context.userId`.
Pass the authenticated user through `ToolExecutionContext` whenever an agent or
workflow invokes a tool. Execution fails closed when the context has no
authenticated user id.

## Production Checklist

- [ ] Update all redirect URIs to production domain
- [ ] Configure an extension-owned `RefreshCapableTokenStore`
- [ ] Implement `resolveAuthenticatedUserId` using a verified session or JWT
- [ ] Verify token encryption and distributed refresh locking
- [ ] Pass authenticated user ids through every tool execution context
- [ ] Configure rate limiting
- [ ] Add error monitoring (Sentry)
- [ ] Test OAuth flows end-to-end
- [ ] Review and minimize required scopes

## Need Help?

- Run `veryfront doctor` to diagnose issues
- Check the [Veryfront Documentation](https://veryfront.com/docs)
- Join our [Discord community](https://discord.gg/xWuRjafrtV)
