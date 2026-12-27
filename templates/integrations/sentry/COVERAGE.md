# Sentry API coverage

The hosted catalog and scaffold tools cover issue assignment, priority, status,
archive and snooze controls, seen/bookmark/subscription flags, comments and
activity, issue events (including latest, oldest and recommended), suspect
commits, tag values, release list/detail and organization event search
(Discover). List tools accept pagination cursors where the provider supports
them. Search uses repeated `field`, `project` and `environment` parameters. Use
numeric project IDs for organization event search and release filters.

Reads have kind `read`. Issue updates, resolution and comments have kind `write`
and require write authority (`event:write`). Updates intentionally expose no
merge, discard, delete or public sharing fields. The existing OAuth scopes cover
this surface. The kind field records catalog intent; project approval
enforcement and the remaining risky kind vocabulary are tracked separately in
inbox #5528.

Assumed: ship all high-priority incident response gaps now and defer the
remaining gaps below, because they require broader scopes, irreversible
operations or a separate workflow rather than the current incident response
surface.

| Medium or low gap                                                                                                                                                     | Disposition and reason                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Release creation, updates, deploys and deletion; release health                                                                                                       | Not planned in this change: writes require additional scopes; health needs a separate query contract. Release list/detail are included. |
| Seer fix runs                                                                                                                                                         | Not planned: can hand off code changes and open PRs; needs its own approval and lifecycle design.                                       |
| Bulk updates, merge, discard and issue deletion                                                                                                                       | Not planned: bulk blast radius and irreversible actions need separate gated tools; deletion also needs event:admin.                     |
| User feedback and user reports                                                                                                                                        | Not planned: separate customer-content surface outside the high-priority gaps.                                                          |
| Short-ID/event-ID resolution                                                                                                                                          | Not planned: use the existing issue search to locate the issue; dedicated lookup can follow separately.                                 |
| Hashes, stats, shared issues, attachments and source map debug                                                                                                        | Not planned: separate grouping, download and diagnostic contracts.                                                                      |
| Alert workflows and monitor reads and writes                                                                                                                          | Not planned: alert configuration and monitor lifecycle require separate schemas and write scopes.                                       |
| Members, teams and their membership/projects                                                                                                                          | Not planned: member reads require member:read; assignees can be supplied as known user/team IDs or email.                               |
| Project detail, counts, ownership, users and project tag values                                                                                                       | Not planned: project administration and health queries are outside these high-priority issue tools.                                     |
| Replays and replay deletion                                                                                                                                           | Not planned: replay-specific permissions and large payload/download handling.                                                           |
| Cron and uptime monitors, check-ins and stats                                                                                                                         | Not planned: distinct monitoring workflows.                                                                                             |
| Project, key, team, member, token and permission administration                                                                                                       | Not planned: privileged setup operations need separate gated tools and scopes.                                                          |
| Dashboards, saved queries, notebooks, flags, profiling, investigations, mobile builds, snapshots, annotations, spike protection, integrations, code mappings and SCIM | Not planned: separate provider product areas outside incident response.                                                                 |

Provider references:

- https://docs.sentry.io/api/events/update-an-issue/
- https://docs.sentry.io/api/events/add-a-comment-to-an-issue/
- https://docs.sentry.io/api/events/list-an-issues-comments/
- https://docs.sentry.io/api/events/list-an-issues-activity/
- https://docs.sentry.io/api/events/list-an-issues-events/
- https://docs.sentry.io/api/events/retrieve-an-issue-event/
- https://docs.sentry.io/api/events/list-an-events-suspect-commits/
- https://docs.sentry.io/api/events/list-a-tags-values-for-an-issue/
- https://docs.sentry.io/api/releases/list-an-organizations-releases/
- https://docs.sentry.io/api/releases/retrieve-an-organizations-release/
- https://docs.sentry.io/api/discover/
