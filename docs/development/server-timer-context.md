# Server timer context

A timer inherits the logger context active when it is scheduled. A shared timer
started by a request can therefore attribute later work to that request's project.
Choose an owner when adding `setInterval` or `setTimeout` in `src/` or `extensions/`.

Use `runOutsideRequests(() => setInterval(...))` for shared maintenance. This
includes worker pool maintenance and aggregate lifecycle messages, JSX artifact
maintenance, process metrics, cache eviction, routing refresh, retention sweeps,
and backend maintenance and polling loops. Their log lines belong to no request.

Use `captureRequestContext()` when a request or project callback will be invoked
later by shared scheduling code. Capture at the point that owns the operation,
before handing the callback to that code. Worker callbacks use this boundary.

Timers scheduled immediately inside their owning request already inherit its
context. Slow-request diagnostics, project connections, stream heartbeats, SSR
batches, command capture drains and run retries retain native inheritance with
exact reasoned exceptions. Adding an ambient lookup at these scheduling sites
adds a failure point when project code replaces logger context methods. The
transformed-module coordinator also preserves native scheduling for its
project-owned filesystem lease renewal.

The check parses server source, including bound timer aliases. Browser entrypoints,
React components, generated bundles, test files and testing helpers are excluded.
Timer text embedded in a browser script string is not a server timer.

`scripts/lint/timer-context-exceptions.json` lists existing bounded waits explicitly.
Each entry includes its file, exact call and reason: an awaited yield, deadline,
cancellation or bounded retry belongs to its caller and does not start shared
maintenance. Dedicated child process liveness timers have no host request context.
Exceptions match call text and multiplicity, so a changed callback or another copy
requires a new choice. Capability-backed mirrors, stop observation, recovery and detached execution
lifetimes, ownership observations, direct metric export dispatch and deadlines,
artifact retention and filesystem lease heartbeats, trace exporter retirement,
authority renewal, generation retirement, read-batch flushes and stale-entry cleanup
keep native timer context inheritance.
JSX prune, promotion and persistence pumps also retain native scheduling. Their
shared diagnostics use a base logger without request or trace attribution, so
maintenance neither borrows a project nor depends on mutable context methods.

Their listed exceptions avoid calling mutable AsyncLocalStorage methods after
project execution starts, so project mutations cannot stop renewal or cancellation.
Prefer an explicit context boundary for new timers.

Run `deno task lint:timer-context`. CI's lint task runs both the repository audit
and its negative fixtures. Keep the exception inventory narrow when retiring or
changing a timer.
