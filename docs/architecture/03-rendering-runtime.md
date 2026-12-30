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

For prepared pages, the trusted supervisor calls
`renderPreparedGenerationWithGrant` with a pool dedicated to this path.
On the first admitted render, the owner publishes its replica-local graph.
It compares the publication ID with the artifact ID captured during grant
verification before handing any entrypoint to the executor factory. Concurrent
requests share that startup. Every prepared executor implements
`start(onExit)`, finishes all startup there and resolves it only when the
process can receive requests. The executor must be ready before `render()`.
A request whose grant expires during shared publication or readiness frees
its slot at expiry. The launch continues for other waiters.

After dispatch, a disconnected caller stops waiting for response headers.
The pool still counts the render until execution fails, the response settles
or the executor confirms shutdown. If headers arrive late, the renderer
cancels the response body and waits for cancellation to finish.

The supervisor supplies separate budgets for `prepare()` (`publicationTimeoutMs`)
and `start()` (`launchTimeoutMs`). Each is a positive integer within the portable
timer range. Each deadline starts once, even if all waiters leave. Later
requests cannot extend it. A timeout retires the owner. Late publication
cannot create an executor. The artifact owner's `release()` must stop further
writes and wait for pending writes before deleting files. The pool retains
capacity until shutdown and cleanup succeed. A permanently blocked write
therefore keeps its generation reserved.

The supervisor reports unexpected process exit through that launch's
`onExit()` callback. This retires the failed owner even when idle. An exit
before readiness interrupts the shared launch so waiting requests can drain
immediately. The owner still waits for `stop()` to confirm shutdown before
releasing artifacts. A delayed report cannot retire a replacement for the
same generation. Observe the returned retirement promise independently of
`start()` and `stop()`, since retirement itself waits for requests to drain
and the executor to stop.

A failed publication, mismatched graph or failed launch also retires the
owner. An individual request error leaves the ready executor available.
During startup cleanup, a caller can disconnect or reach grant expiry
without interrupting retirement. The renderer logs startup timeouts and
cleanup failures even when all callers have left. If startup and cleanup
both fail, remaining callers receive an `AggregateError` with the startup
failure as its cause.

The pool retains the reservation until cleanup succeeds. After a failed
stop, a later `onExit()` report retries retirement. Concurrent reports
share one attempt. The supervisor can also retry retirement explicitly.

The host supplies a fresh artifact owner, a lazy executor and an application
request safe for project execution. The executor must confirm process exit
before its `stop()` resolves, including during startup. It must be able to
interrupt a pending launch without waiting for readiness. The native page test
uses a fixture issuer and a dedicated child process to exercise this contract.
Cloud isolation, request filtering and supervisor credentials remain host
responsibilities. Default request routing is unchanged.

A prepared import capability is revocable. `revoke()` refuses every further
prepared import and settles only once no prepared callback this capability
started is still running, including one that failed.

Awaiting it is necessary before an owner releases the generation's artifacts,
and it is not sufficient. A prepared callback that is still running reads those
artifacts and stopping request admission never reaches it, so the owner must
wait here too. An already loaded module can also read them through a native
static or dynamic import that this capability never sees, so the owner must
confirm that renders and loaded modules have stopped as well, for example by
executor process exit. For the same reason, the refusal of a prepared import
nested inside a running one bounds the prepared graph only, not native imports.

`revoke()` has no timeout: a prepared callback that never settles leaves it
pending, so the executor must bound its own wait and reject its `stop()` or
terminate its process when that bound expires. A revoked import is refused
exactly like an unprepared one, so project code learns nothing about the
generation's lifecycle. Revocation cannot be undone; the owner replaces the
generation instead.

`revokePreparedRenderImports(loader, timeoutMs)` is that bound. One prepared
callback that never settles would otherwise leave an owner's shutdown pending
for the life of the process, so its artifacts are never released and the
admission slot the generation holds is never returned. The bound turns the stall
into the rejection the executor contract already defines, so unconfirmed
quiescence keeps the artifacts owned and the owner can retry, replace the
generation or terminate its executor. Imports stay refused whether or not the
bound expires, and expiry abandons nothing: a later call awaits the same
quiescence and settles as soon as the import does, so a retried shutdown still
releases the artifacts. A bound of zero accepts only an already quiesced
capability. The bound uses the timers captured when the module loaded, so
project code that replaces them cannot keep a stall from being reported.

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
