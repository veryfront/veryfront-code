# SharePoint coverage

Refs: veryfront/veryfront-issue-inbox#5538, #5528, #5888.

The hosted catalog uses `connector.json`. Template client helpers alone do not
publish hosted tools. The catalog now covers the high-priority list, library,
file organization, sharing permission and Excel workbook operations from #5538.
Existing site search and default-library tools retain their inputs. Use
`list_drives`, `list_library_root` and `list_folder_children` for other libraries.
List responses retain the Graph envelope, including `@odata.nextLink`. Where
supported, pass its `$skiptoken` to the same list tool; table rows use `$skip`.

Each SharePoint tool declares a `kind` and `requiresWrite`. The kind is catalog
metadata, not approval enforcement. **Hold this change from merging until #5888
provides default-off and per-call approval for the new destructive tools.** That
includes list item deletion and all permission mutations, including invitations.
Invitations can send email; they use the destructive permission-change policy
specified by #5538. Do not treat metadata alone as an approval gate.

Workbook tools require delegated `Files.ReadWrite` and a supported Excel workbook
in a work or school account. Existing connections must reconnect to consent to
that scope. A copy returns acceptance, not proof the asynchronous copy completed;
check the destination before using it. Graph errors and 204 responses are handled
by the shared endpoint executor.

## Medium and low gaps

Assumed: defer the following operations because the high-priority workflows are
the acceptance target and these need separate provider lifecycle or scope work.
No broader admin scopes are added for schema or site permissions.

| Gap | Decision and reason |
| --- | --- |
| File deletion and permanent deletion | Not planned here; separate destructive cleanup workflow, including irreversible deletion, needs its own approval proof. |
| Site, file and list-item search | Site search and default-library file search already exist. Cross-library and list-item search are deferred because Graph search has a separate request and pagination model. |
| File/list-item versions and restore | Deferred; version enumeration and restore approval need a recovery workflow. |
| Large upload sessions | Deferred; requires resumable byte upload, expiration and cancellation support, beyond a single JSON request. |
| Check-out/check-in | Deferred; requires document-lock lifecycle handling. |
| Create lists, create/update columns | Not planned with current scopes; requires Sites.Manage.All and new consent. |
| List content types/site columns | Deferred; list schema and list columns cover the immediate discovery workflow. |
| Site pages list/get/create | Deferred; page canvas payloads and publication workflow need separate fixtures. |
| Get site by path | Deferred; site search already resolves a site without adding URL input semantics. |
| Followed sites and subsites | Deferred; site discovery already exists and these are low priority. |
| List-item delta and analytics | Deferred; sync cursors and analytics response contracts need dedicated tooling. |
| Site permissions | Not planned with current scopes; requires Sites.FullControl.All. |
| Change notifications | Deferred; needs webhook validation, renewal and delivery handling. |
| Site creation/getAllSites | Not planned; beta-only creation or application-only permissions do not fit the delegated v1.0 connector. |

## Validation

`deno task test:file src/integrations/sharepoint.test.ts` exercises the real local
endpoint executor with an isolated transport: field expansion/filtering, flat
field updates, nested creates, folder/range routing, asynchronous and empty
responses, required inputs, kinds and delegated workbook consent.

Live verification remains separate: inspect `/integrations/sharepoint` after
delivery, then exercise a connected work or school account with disposable rows,
folders and workbooks and verify the host approval gate for permission changes.
