# Rendering runtime

This page describes page resolution, layout composition, SSR, RSC, and HTML
assembly. It does not cover server startup or build-time static generation.

## Responsibility

Rendering runtime code resolves page modules, applies layouts and error
boundaries, renders React output, handles RSC paths, and assembles HTML.

Primary source areas:

- [`src/rendering/`](../../src/rendering/)
- [`src/server/services/rendering/`](../../src/server/services/rendering/)
- [`src/server/services/rsc/`](../../src/server/services/rsc/)
- [`src/react/`](../../src/react/)
- [`src/html/`](../../src/html/)

## Runtime flow

1. Page resolution maps the incoming URL to an app-router or pages-router module.
2. Layout helpers compose matching layouts and error boundaries.
3. Data and render context builders prepare request-scoped inputs.
4. SSR or RSC service code renders the page response.
5. HTML helpers attach metadata, styles, scripts, hydration data, and error
   fallback output.

## Boundaries

- Server runtime decides which request reaches rendering.
- Build pipeline prepares production assets and manifests.
- React public APIs and components are documented in reference and guide pages.

## Snippets and prepared adapters

Prepared adapters retain authority over their admitted module graph. When calling
`renderSnippet` with an adapter that provides `moduleLoader`, supply `filePath`
with the original source identifier admitted to that graph. Inline content without
an admitted identifier is rejected before compilation; prepared adapters do not
fall back to host evaluation or fetch unknown source. Ordinary local adapters
continue to support inline snippets without `filePath`.

## Prepared generation grant admission

The internal `renderWithGenerationGrant` helper verifies an API-signed renderer
grant before entering the existing `RenderGenerationPool`. It derives the pool
identity with `resolveRenderGenerationIdentity` from the host-captured binding.
It requires the renderer purpose, audience and token type, the exact project,
environment and generation digests, and an unexpired lifetime of at most five
minutes. Invalid grants cannot construct an owner or reserve pool capacity.
The executor factory receives the pool identity, without the grant or issuer key.

This opt-in helper belongs in a trusted supervisor outside project execution.
The host must capture and verify the actual immutable source, configuration,
dependencies and runtime policy before calling it. It must install trusted auth
and schema providers before evaluating project code. The helper adds no HTTP
issuance client, workload credential provisioning, sandbox launcher or default
renderer selection. Live supervisor composition, native rendering and replica
lifecycle qualification remain prerequisites for activation.

A prepared import capability is revocable. `revoke()` refuses every further
prepared import and settles only once no prepared callback this capability
started is still running, including one that failed. An executor must await it
before its owner releases the generation's artifacts, because a callback that is
still running can read them; stopping request admission alone does not confirm
that. An import nested inside a running one is refused as well, so a forced stop
fails closed instead of loading more of the module graph. A revoked import is
refused exactly like an unprepared one, so project code learns nothing about the
generation's lifecycle. Revocation cannot be undone; the owner replaces the
generation instead.

Each call verifies the grant before admission. A host that uses this helper for
every request must obtain a current grant; an expired bootstrap grant cannot
authorize later requests through this helper. Existing pool owners retain their
normal drain, confirmed shutdown and artifact release behavior.

## Change checks

- Add tests for page resolution, layout ordering, RSC route behavior, and SSR
  response shape when changing rendering code.
- Keep app-router and pages-router behavior explicit.

## Related guides

- [Pages and routing](../guides/pages-and-routing.md)
- [Head and SEO](../guides/head-and-seo.md)
- [Chat UI](../guides/chat-ui.md)

## Related reference

- [`veryfront/head`](../api-reference/veryfront/head.md)
- [`veryfront/root`](../api-reference/veryfront/index.md)
- [`veryfront/chat`](../api-reference/veryfront/chat.md)
