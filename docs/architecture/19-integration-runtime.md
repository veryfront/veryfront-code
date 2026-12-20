# Integration runtime

This page describes the connector catalog, integration metadata schemas, and
the remote and local integration tool execution paths. It does not cover OAuth
route handlers or project-authored tools.

## Responsibility

Integration code exposes connector metadata, icons, per-request remote tools
fetched from the configured API layer, and exact-grant local tools backed by
project-owned credentials.

Primary source areas:

- [`src/integrations/`](../../src/integrations/)
- [`src/integrations/index.ts`](../../src/integrations/index.ts)
- [`src/integrations/schema.ts`](../../src/integrations/schema.ts)
- [`src/integrations/_data.ts`](../../src/integrations/_data.ts)
- [`src/integrations/remote-tools.ts`](../../src/integrations/remote-tools.ts)
- [`src/integrations/local-tool-source.ts`](../../src/integrations/local-tool-source.ts)
- [`src/integrations/local-endpoint-executor.ts`](../../src/integrations/local-endpoint-executor.ts)
- [`src/integrations/types.ts`](../../src/integrations/types.ts)

## Runtime flow

```mermaid
flowchart TD
  catalog[Connector catalog] --> schema[Integration schemas]
  source[Agent source tool list] --> capabilities[Resolve agent capabilities]
  sourceConfig[Optional exact-source allowlist] --> narrowing[Intersect capability policies]
  connections[Connection inventory] --> readiness[Select a ready project or user credential]

  request[Agent request context] --> list[Fetch remote tool definitions]
  list --> capabilities
  capabilities --> call[Model requests integration tool]
  call --> execute[Authorize and execute requested tool]
  narrowing --> execute
  readiness --> execute
  execute --> api[Integrations tools API]
  api --> result[Structured tool result or sanitized error]

  localGrant[Exact local tool grant] --> localTool[Build local tool definitions]
  localTool --> localCall[Model requests local integration tool]
  localCall --> credential[Resolve named project credential]
  credential --> provider[Call supported provider REST endpoint]
  provider --> localResult[Structured tool result or sanitized error]
```

1. Connector metadata defines supported providers, auth requirements, tools,
   prompts, icons, and environment requirements.
2. Schema helpers validate connector metadata.
3. Agent source declares which integration tools belong to the agent.
4. Optional `veryfront.config.ts` source configuration narrows integrations and
   tools for the exact branch, release, or environment without enabling
   capabilities, selecting credentials, or creating a connection.
5. Connection inventory is the control-plane record of authenticated provider
   accounts and determines credential readiness independently of agent source.
6. Remote tool helpers resolve request-scoped or environment API credentials.
7. Tool definitions are fetched per request so source-declared integration
   requests remain project-scoped.
8. Remote tool execution is delegated to the configured API layer and normalized
   for the agent runtime.
9. A local source can instead grant exact catalog tool IDs, resolve catalog-
    named credentials immediately before each call, and execute supported HTTPS
    REST endpoints without a Veryfront account or project token.

## Boundaries

- Integration runtime owns connector metadata, the remote tool bridge, and the
  bounded local endpoint executor.
- Agent source owns the agent's integration tool declaration.
- Exact-source `veryfront.config.ts` owns an optional monotonic allowlist. Its
  absence is unrestricted; it never enables an integration or grants credentials.
- The control plane owns connection inventory. It does not require a project
  integration policy to discover or call a connected tool.
- OAuth runtime owns provider redirects, callbacks, and token storage.
- Project-authored tools belong in [agent runtime](./05-agent-runtime.md) and the
  public [Tools](../guides/tools.md) guide.
- The backing API owns provider token access and third-party API calls for remote
  integration tools.
- A local integration source owns only its exact tool grant. The runtime resolves
  catalog-named credentials from the project boundary and makes supported direct
  provider calls without exposing credentials to tool arguments or the model.

Effective integration capability is the intersection of agent selection,
connector catalog, and source configuration. Source configuration can only
narrow the tools already selected by the agent and catalog; it cannot add a
capability or grant provider access.

The framework normalizes source configuration once at the project request
boundary and carries it in request-local runtime context. Direct agents, AG-UI
handlers, and in-process delegates consume the same effective restriction.
Only an actual process boundary serializes the manifest for a hosted or durable
child; handler-local tool-list rewriting is not an authorization boundary.

## Change checks

- Add schema tests when changing connector, auth, endpoint, tool, or prompt
  metadata.
- Add remote-tool tests when changing request-scoped token resolution, tool
  listing, call payloads, or result normalization.
- Add local-source and endpoint-executor tests when changing exact-grant
  admission, credential resolution, request construction, or response handling.
- Keep per-project tool visibility scoped to the active request or environment
  token.
- Keep config caches qualified by the exact branch, release, or environment;
  never reuse one source target's capability configuration for another.
- Update [Integrations](../guides/integrations.md) when catalog, connection, or
  connection behavior changes.

## Related guides

- [Integrations](../guides/integrations.md)

## Related reference

- [`veryfront/integrations`](../api-reference/veryfront/integrations.md)

## Link-header pagination

A list endpoint can declare `response.linkCursor: "cursor"`. The executors
extract that query parameter from a bounded `rel="next"` Link targeting the
same endpoint and return `{ data: [...], cursor: "..." }`. They expose the
opaque token, never follow the provider URL, and keep the bare array on the
last page. Undeclared, foreign, ambiguous and oversized links are ignored.

Greenhouse Harvest v3 list tools use this contract. Send the returned `cursor`
alone for subsequent pages; filters and `per_page` belong on the first request.
