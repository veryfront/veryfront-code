# Microsoft Outlook Integration for Veryfront

Complete Microsoft Outlook integration following the veryfront integration pattern.

## Features

- OAuth 2.0 authentication with Microsoft Graph API
- Read, send, and manage Outlook emails
- Search emails across all folders
- List and organize mail folders
- Full TypeScript type safety

## Draft replies and forwards

Pass an optional `comment` to `outlook__create_reply_draft`, `outlook__create_reply_all_draft`,
or `outlook__create_forward_draft`. Microsoft Graph inserts the comment as HTML above the
quoted message. Escape untrusted text before you replace newlines with `<br>` for line breaks.
Updating the draft body later replaces the entire thread.

Forward drafts now require `toRecipients`. If you previously passed only `messageId`,
include recipients when creating the draft, for example
`"toRecipients": [{"emailAddress":{"address":"review@example.com"}}]`.
Creating a draft does not send it.

## Folder trees and meeting cancellation

The packaged connector exposes these additional Microsoft Graph tools using the existing
`Mail.Read`, `Mail.ReadWrite`, and `Calendars.ReadWrite` permissions:

| Tool | Kind | Inputs | Result |
| --- | --- | --- | --- |
| `outlook__list_child_folders` | read | `folderId`, optional `includeHiddenFolders`, `$top`, `$skip` | `value` folder array and pagination metadata |
| `outlook__create_child_folder` | write | `folderId`, `displayName`, optional `isHidden` | Created folder |
| `outlook__copy_folder` | write | `folderId`, `destinationId` | Copied folder |
| `outlook__cancel_event` | destructive | `eventId`, optional `comment` | No content on success |

Use a folder ID or a well-known name such as `inbox`. Listing covers one level at a time;
use `$skip` and `$top` to page through larger collections. Creating a hidden folder sets
an immutable property. Copying includes the folder contents. Cancellation sends the
comment to attendees and moves the event to Deleted Items. Only the organizer can cancel;
use an occurrence ID to cancel one occurrence of a recurring meeting. The destructive
kind uses the existing tool policy controls.

Provider contracts: [list children](https://learn.microsoft.com/en-us/graph/api/mailfolder-list-childfolders?view=graph-rest-1.0),
[create child](https://learn.microsoft.com/en-us/graph/api/mailfolder-post-childfolders?view=graph-rest-1.0),
[copy folder](https://learn.microsoft.com/en-us/graph/api/mailfolder-copy?view=graph-rest-1.0),
[cancel meeting](https://learn.microsoft.com/en-us/graph/api/event-cancel?view=graph-rest-1.0).

## Setup Instructions

### 1. Create Azure App Registration

1. Go to [Azure Portal - App Registrations](https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade)
2. Click "New registration"
3. Enter application details:
   - Name: Your app name (e.g., "Veryfront Outlook Integration")
   - Supported account types: "Accounts in any organizational directory and personal Microsoft accounts"
   - Redirect URI: `http://localhost:3000/api/auth/outlook/callback` (adjust for your domain)
4. Click "Register"

### 2. Configure App Credentials

1. Note the "Application (client) ID" - this is your `MICROSOFT_CLIENT_ID`
2. Go to "Certificates & secrets"
3. Click "New client secret"
4. Add a description and expiration period
5. Copy the secret value - this is your `MICROSOFT_CLIENT_SECRET`

### 3. Set API Permissions

1. Go to "API permissions"
2. Click "Add a permission" → "Microsoft Graph" → "Delegated permissions"
3. Add these permissions:
   - `Mail.Read` - Read user mail
   - `Mail.Send` - Send mail as a user
   - `Mail.ReadWrite` - Read and write access to user mail
   - `Mail.Read.Shared` - Read mail in mailboxes shared with the user
   - `Mail.ReadWrite.Shared` - Move mail in mailboxes shared with the user
   - `Calendars.Read` - Read user calendars
   - `Calendars.ReadWrite` - Read and write user calendars
   - `offline_access` - Maintain access to data you have given it access to
4. Click "Grant admin consent" (if available)

### Shared mailbox permissions

The shared mailbox tools call `/users/{mailbox}/...` for the mailbox you name in the
`mailbox` argument. They never fall back to the signed-in user's mailbox.

| Tool | Delegated permission |
| --- | --- |
| List, search and get shared mailbox emails | `Mail.Read.Shared` |
| List shared mailbox folders and child folders | `Mail.Read.Shared` |
| List and get shared mailbox attachments | `Mail.Read.Shared` |
| Move shared mailbox email (write) | `Mail.ReadWrite.Shared` |

- This connector signs in with delegated OAuth only. The signed-in user also needs access to
  the mailbox in Exchange. Application (app-only) permissions have no effect on this connector.
- Existing connections must reconnect to grant `Mail.ReadWrite.Shared` before a move works.
- Move Shared Mailbox Email is a write. It sends `POST /users/{mailbox}/messages/{messageId}/move`
  with `destinationId` once and does not retry. The destination folder must already exist.
  List Shared Mailbox Folders returns top-level folders; use List Shared Mailbox Child Folders
  with a folder ID (or `inbox`) to find nested folders.
- List Shared Mailbox Attachments returns metadata only. Get Shared Mailbox Attachment returns
  file contents; pass `$expand: microsoft.graph.itemattachment/item` to read an attached
  message, event or contact.
- Pass `prefer: IdType="ImmutableId"` to the message and attachment tools to use immutable
  message IDs. An immutable ID stays the same when the message moves to another folder.

### Attachments versus original MIME

- `list_shared_mailbox_attachments` returns attachment metadata only. `get_shared_mailbox_attachment`
  returns one Graph attachment object; a file attachment carries its content as `contentBytes`.
  Graph does not list every part as an attachment: a signed message (`multipart/signed` or
  `application/pkcs7-mime`) can hold its files only inside the signed content.
- `get_shared_mailbox_email_mime` returns the original message as Graph stores it
  (`GET /users/{mailbox}/messages/{messageId}/$value`). It is read-only. The result is
  `{ encoding: "base64", content_base64, size, content_type }`, and `content_base64` decodes to
  the exact bytes, including signed and nested `message/rfc822` parts.
- Size limits. This connector uses delegated OAuth, so its tools run through Veryfront Cloud,
  which sets its own MIME limit: at most 774,144 bytes (756 KiB) on current releases, and
  128 KiB on releases that predate full MIME downloads. The framework's local endpoint executor
  accepts up to 786,432 bytes (768 KiB), the most that fits one bounded tool-result string. A
  larger message fails with an error.
- A response that is partial or shorter than its declared length also fails. The tool never
  returns truncated MIME.

### 4. Add Environment Variables

Add to your `.env` file:

```bash
MICROSOFT_CLIENT_ID=your_client_id_here
MICROSOFT_CLIENT_SECRET=your_client_secret_here
```

## File Structure

```
outlook/
├── connector.json                    # Integration configuration
├── files/
│   ├── _env.example                 # Example environment variables
│   ├── lib/
│   │   ├── oauth.ts                 # OAuth flow utilities
│   │   ├── outlook-client.ts        # Microsoft Graph API client
│   │   └── token-store.ts           # Token storage (in-memory)
│   ├── app/api/auth/outlook/
│   │   ├── route.ts                 # OAuth initiation
│   │   └── callback/route.ts        # OAuth callback handler
│   └── tools/
│       ├── list-emails.ts           # List recent emails
│       ├── get-email.ts             # Get email details
│       ├── send-email.ts            # Send email
│       ├── search-emails.ts         # Search emails
│       └── list-folders.ts          # List mail folders
```

## API Client (`outlook-client.ts`)

### Functions

#### `listEmails(options?)`
List emails from inbox or specific folder.
- `folderId?: string` - Folder ID (default: inbox)
- `top?: number` - Max results
- `skip?: number` - Pagination offset
- `filter?: string` - OData filter
- `orderBy?: string` - Sort order

#### `getEmail(messageId: string)`
Get detailed email information including full body.

#### `sendEmail(options: SendEmailOptions)`
Send a new email message.
- `to: string[]` - Recipients
- `subject: string` - Subject line
- `body: string` - Email body
- `cc?: string[]` - CC recipients
- `bcc?: string[]` - BCC recipients
- `importance?: 'low' | 'normal' | 'high'`
- `bodyType?: 'text' | 'html'`

#### `searchEmails(options)`
Search emails by query string.
- `query: string` - Search query
- `top?: number` - Max results
- `skip?: number` - Pagination offset

#### `listFolders()`
List all mail folders in the mailbox.

#### Helper Functions
- `markAsRead(messageId: string)`
- `markAsUnread(messageId: string)`
- `deleteEmail(messageId: string)`
- `moveEmail(messageId: string, destinationFolderId: string)`
- `formatEmail(message: OutlookMessage)` - Format for display

## AI Tools

### 1. `list-emails`
List recent emails from inbox or folder.

**Parameters:**
- `folderId?: string` - Folder ID
- `limit?: number` (1-50, default: 10) - Max emails
- `unreadOnly?: boolean` - Only unread emails
- `orderBy?: string` - Sort order

**Example:**
```typescript
{
  folderId: "inbox",
  limit: 20,
  unreadOnly: true,
  orderBy: "receivedDateTime desc"
}
```

### 2. `get-email`
Get detailed email information.

**Parameters:**
- `messageId: string` - Email ID
- `includeBody?: boolean` (default: true) - Include full body

**Example:**
```typescript
{
  messageId: "AAMkAGI2TG93AAA=",
  includeBody: true
}
```

### 3. `send-email`
Send a new email message.

**Parameters:**
- `to: string[]` - Recipient emails
- `subject: string` - Subject line
- `body: string` - Email body
- `cc?: string[]` - CC emails
- `bcc?: string[]` - BCC emails
- `importance?: 'low' | 'normal' | 'high'`
- `bodyType?: 'text' | 'html'`

**Example:**
```typescript
{
  to: ["user@example.com"],
  subject: "Meeting Follow-up",
  body: "Thank you for attending...",
  cc: ["manager@example.com"],
  importance: "high",
  bodyType: "text"
}
```

### 4. `search-emails`
Search emails across all fields.

**Parameters:**
- `query: string` - Search query
- `limit?: number` (1-50, default: 10) - Max results

**Example:**
```typescript
{
  query: "quarterly report",
  limit: 15
}
```

### 5. `list-folders`
List all mail folders.

**Parameters:** None

**Returns:** Array of folders with counts and metadata.

## OAuth configuration

The local Code connector uses these default endpoints for multi-tenant apps:

| Endpoint | Default URL |
| --- | --- |
| Authorization | `https://login.microsoftonline.com/common/oauth2/v2.0/authorize` |
| Token | `https://login.microsoftonline.com/common/oauth2/v2.0/token` |

For a single-tenant app, use tenant-specific endpoints. In a local Code project,
set `authorizationUrl` and `tokenUrl` on the OAuth configuration passed to the
init handler, callback handler and `OAuthService`. Use the same configuration
for all three so authorization, token exchange and refresh use the same tenant.

For a hosted Cloud project, set these **project environment variables** in the
environment where you connect Outlook. Replace `<TENANT_ID>`, `<CLIENT_ID>` and
`<CLIENT_SECRET>` with your app's values:

```env title="Project environment variables"
MICROSOFT_CLIENT_ID=<CLIENT_ID>
MICROSOFT_CLIENT_SECRET=<CLIENT_SECRET>
MICROSOFT_AUTHORIZATION_URL=https://login.microsoftonline.com/<TENANT_ID>/oauth2/v2.0/authorize
MICROSOFT_TOKEN_URL=https://login.microsoftonline.com/<TENANT_ID>/oauth2/v2.0/token
```

Cloud refresh uses the token URL pinned when you connect. Changing the project
override does not change an existing connection's pinned URL. Reconnect Outlook
to pin the new token URL.

These delegated OAuth settings are separate from Cloud application access through
`OUTLOOK_SERVICE_ACCOUNT_*`. See the [Cloud Outlook guide](https://veryfront.com/docs/cloud/integrations/outlook)
for hosted access modes. The local Code connector uses delegated OAuth only.

### Scopes
- `Mail.Read` - Read user mail
- `Mail.Send` - Send mail
- `Mail.ReadWrite` - Full mail access
- `Mail.Read.Shared` - Read shared mailboxes
- `Mail.ReadWrite.Shared` - Move mail in shared mailboxes
- `Calendars.Read` - Read calendars
- `Calendars.ReadWrite` - Read and write calendars
- `offline_access` - Refresh token

### Token Authentication
Uses `body` method (credentials sent in request body as form parameters).

## Usage Flow

1. User navigates to `/api/auth/outlook`
2. Redirected to Microsoft login
3. User authorizes application
4. Microsoft redirects to `/api/auth/outlook/callback` with code
5. Code exchanged for access token
6. Token stored (in-memory by default)
7. AI tools can now access Outlook data

## Production Considerations

### Token Storage
The default `token-store.ts` uses in-memory storage. For production:

1. Replace with database-backed storage
2. Implement token encryption
3. Support multiple users with session management
4. Implement token refresh logic

### Token Refresh
Access tokens expire after ~1 hour. Implement refresh logic:

```typescript
import { refreshAccessToken } from './oauth'
import { getRefreshToken, setTokens } from './token-store'

async function ensureValidToken() {
  const refreshToken = getRefreshToken()
  if (refreshToken) {
    const tokens = await refreshAccessToken(refreshToken)
    setTokens({
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: Date.now() + tokens.expires_in * 1000,
    })
  }
}
```

### Security
- Store secrets in environment variables
- Use HTTPS in production
- Implement CSRF protection (state parameter)
- Validate redirect URIs
- Rate limit API calls

## Microsoft Graph API Resources

- [Microsoft Graph Documentation](https://docs.microsoft.com/graph/)
- [Mail API Reference](https://docs.microsoft.com/graph/api/resources/mail-api-overview)
- [Authentication Guide](https://docs.microsoft.com/graph/auth/)
- [OAuth 2.0 Flow](https://docs.microsoft.com/azure/active-directory/develop/v2-oauth2-auth-code-flow)

## Troubleshooting

### Common Issues

**"Not authenticated" error**
- Verify OAuth flow completed successfully
- Check token storage is working
- Ensure tokens haven't expired

**"Insufficient permissions" error**
- Verify all required scopes are requested
- Check admin consent was granted
- Ensure API permissions are enabled in Azure

**"Invalid client" error**
- Verify `MICROSOFT_CLIENT_ID` is correct
- Check `MICROSOFT_CLIENT_SECRET` is valid
- Ensure redirect URI matches Azure configuration

## Testing

To test the integration:

1. Start your development server
2. Navigate to `/api/auth/outlook`
3. Complete Microsoft OAuth flow
4. Test AI tools via chat interface

Example prompts:
- "List my recent emails"
- "Search for emails about project alpha"
- "Send an email to john@example.com"

## License

Part of the Veryfront framework.
