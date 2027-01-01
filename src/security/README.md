# Security module reference

`src/security` owns Veryfront's request-security primitives, application
authentication, and the internal worker boundary used to run project code. Its
server-facing package entrypoint is `veryfront/security`, mapped to
[`index.ts`](./index.ts). Browser code imports the CSRF mutation helper from
`veryfront/index.client`.

This module does not provide password hashing, SQL escaping, direct LDAP
binding, or a public sandbox API. Application authentication supports the
runtime's Basic and bearer-token request gate, OIDC login, and self-hosted
trusted-proxy identity. Public rate limiting belongs to
[`veryfront/middleware`](../middleware/README.md).

## Published surface

[`public.ts`](./public.ts) exports the following groups:

| Area             | Runtime exports                                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| HTTP handlers    | `BaseHandler`, `AuthHandler`, `CsrfHandler`, `SecurityConfigLoader`                                                             |
| Input boundaries | `validateRequestLimits`, `readBodyWithLimit`, `parseJsonBody`, `parseFormData`, `parseQueryParams`, `createValidatedHandler`    |
| CORS             | `cors`, `corsSimple`, `validateOrigin`, `validateOriginSync`, `applyCORSHeaders`, `applyCORSHeadersSync`, `handleCORSPreflight` |
| CSRF             | `generateCsrfToken`, `validateCsrf`, `applyCsrfCookie`                                                                          |
| Responses        | `ResponseBuilder`, `createResponseBuilder`, `applySecurityHeaders`, `buildCacheControl`, `generateNonce`                        |
| Paths and files  | `validatePath`, `validateLexicalPath`, `createValidator`, `createSecureFs`, `SecureFs`, `wrapAdapterWithSecurity`               |
| Deno permissions | `BUILD_HELPER_PERMISSIONS`, `SERVER_PERMISSIONS`, `WORKFLOW_RUN_PERMISSIONS`                                                    |

Types are exported beside their owning runtime contracts. The exact runtime
inventory is regression-pinned in [`index.test.ts`](./index.test.ts); adding or
removing a root export is an intentional package-surface change.

## Policy ownership

### Configuration

Project security configuration is validated by the canonical configuration
schema before `SecurityConfigLoader` derives a request-owned, frozen security
context. Derivation enables the default CSRF policy when the project does not
specify one, in every environment, so local development and production resolve
the same value. A failed configuration load fails the current request and
remains retryable for a later request.

`SecurityConfigLoader` is the canonical runtime configuration loader. Call
`ensureLoaded()` before reading its derived values. The package
no longer exports the deprecated `loadSecurityConfig()` and
`isValidSecurityConfig()`; projects on the hosted platform can still import them. They delegate to the canonical loader/schema behavior;
`loadSecurityConfig()` propagates load and validation failures and returns
`null` only when no security policy is configured.

### CORS

CORS policy owns every `Access-Control-*` response header. Runtime helpers
snapshot and validate their configuration, reject wildcard origins combined
with credentials, bound all reflected lists, and fail closed when an origin
validator throws or returns an invalid value.

Use the asynchronous helpers when an origin validator can return a promise.
The synchronous helpers deliberately deny promise-returning validators.

### CSRF

CSRF uses a double-submit cookie and header comparison. HTTPS and loopback
origins use `__Host-vf_csrf`, which is host-only, path-scoped to `/`, and always
secure. Plain-HTTP LAN development uses an origin-scoped
`vf_csrf_http_<encoded-origin-and-config>` physical cookie, because browsers
discard `Secure` `__Host-` cookies there and an HTTP sibling must not collide
with an HTTPS token.

Its companion `vf_csrf_names_<encoded-origin>` cookie lets
`csrfMutationHeaders` discover that physical name; application code should not
read or construct it directly. During migration, if an HTTP sibling still
advertises a legacy shared token, HTTPS uses an origin-scoped
`vf_csrf_https_<encoded-origin-and-config>` token instead of making that legacy
cookie unreadable to the already-open HTTP app. The default header is
`x-csrf-token`.

Cookie/header names and token lifetimes are
bounded both in configuration and at the public helper boundary.
State-changing requests are checked unless an exact, schema-validated exclusion
applies, or the request is a cookieless bearer request: it sends
`Authorization: Bearer`, no `Cookie` header, and no `Sec-Fetch-Site` or
`Origin` that marks it as cross-site or cross-origin. That request carries no
ambient credential, so the route's own auth decides it.

Use `csrfMutationHeaders` for a browser mutation that does not use a Veryfront
client hook. The helper adds the default CSRF header for same-origin requests
and preserves any headers you provide.

```ts
import { csrfMutationHeaders } from "veryfront/index.client";

const response = await fetch("/api/cases", {
  method: "POST",
  headers: csrfMutationHeaders("/api/cases", {
    headers: { "content-type": "application/json" },
  }),
  body: JSON.stringify({ title: "Example case" }),
});

if (!response.ok) {
  throw new Error(`Request failed with status ${response.status}`);
}
```

Custom names need no options either. When `security.csrf` sets `cookieName` or
`headerName`, the server publishes both in an origin-specific
`vf_csrf_names_<encoded-origin>` cookie and the helper discovers them, so the
call above is unchanged and the names stay defined in one place.

Pass them explicitly only to override that discovery:

```ts
const headers = csrfMutationHeaders("/api/cases", {
  headers: { "content-type": "application/json" },
  cookieName: "my_csrf",
  headerName: "x-my-csrf",
});
```

The advertisement carries no secret. The header name is visible on every request
the browser makes and the cookie name is visible in `document.cookie`, and the
server always validates against its own configuration, so a tampered value only
makes the browser send a header the server is not reading, which fails closed
with `403`.

`security.csrf` defaults to on, and `deriveSecurityContext` resolves that
default identically in every environment. Local development therefore issues
the same token cookie and runs the same validation as a deployed build, so a
mutation that omits the header fails on the developer's machine rather than on
the first deploy. `security.csrf: false` is the one opt-out; it suppresses both
the check and the cookie, everywhere.

A rejection answers with a body naming the cookie and header that project has
in effect and pointing at `csrfMutationHeaders` only when the project is an
explicitly local one _and_ the request satisfies `isTrustedLocalControlRequest`.
`ctx.isLocalProject` on its own is filesystem topology, not environment: a
deployed multi-project runtime that resolves a project directory on disk sets
it too, and would otherwise describe that project's policy and its opt-out to
anyone who could reach the origin. Requiring the loopback evidence as well
keeps the diagnostic on the developer's own machine, and every other caller
keeps the unchanged, opaque rejection.

Two framework-owned local development mutations are exempt: the client log
endpoint and the dashboard API. Neither is project code, neither holds the
token cookie, and both re-apply `isTrustedLocalControlRequest` themselves. That
gate rejects `sec-fetch-site: cross-site`, any proxy hop, and any host but a
canonical local-development one, so it is a stricter cross-site defence than
the double-submit pair rather than a hole beside it.

### Authentication

`AuthHandler` accepts one Basic credential pair, one bearer token, one OIDC
application login config, or one trusted-proxy config. Ambiguous environment
configuration fails closed. Unauthorized responses are non-cacheable and receive
the resolved CORS and security policy. Credential verification uses
constant-time comparison.

OIDC application auth runs before project middleware, uses authorization code
flow with PKCE, verifies ID tokens through bounded discovery and JWKS caches,
and stores transaction and session state in encrypted cookies. These cookies
make horizontally scaled runtimes correctness-independent as long as every
instance receives the same session secret. Trusted-proxy auth is self-hosted
only and trusts exact native peer provenance, not caller-controlled forwarding
headers.

### Local development control surfaces

The `/_dev` dashboard, development file bundling, debug context, process
metrics, memory controls, and client-log ingestion form privileged local-only
surfaces. A request is admitted only from a transport-authenticated loopback
peer with no forwarding headers and an untrusted proxy topology, addressed by
literal loopback or a canonical local-development hostname (see
[`http/local-control-request.ts`](./http/local-control-request.ts)). Dashboard
mutations additionally require a port-scoped double-submit session issued to
the trusted shell.

When Fetch Metadata is present, only `sec-fetch-site: none` (address bar or
bookmark navigation) and `same-origin` requests pass. A link from a rendered
project site such as `project.localhost:3000` to `localhost:3000/_dev` is same-site
but cross-origin and is rejected with `403` by design: sibling local origins
execute untrusted project code and must not be able to drive any privileged
local control. Open the dashboard directly instead; this is intended behavior,
not a lockout bug.

### Shared proxy identity and project environments

Production shared-proxy mode requires an operator-owned, private edge and
`VERYFRONT_TRUST_FORWARDED_HEADERS=1`. That edge must remove client-supplied
forwarding, project, environment, release, branch, path, and token headers
before setting the canonical values. The runtime origin must not be reachable
directly. Every tenant-bearing route, including module and WebSocket routes,
requires the edge-supplied project slug and request credential; a process-level
API token is never substituted for a missing shared-request credential.

Project and environment IDs become cache or secret-fetch authority only after
that same proxy trust check succeeds. The proxy forwards an environment ID only
with the canonical environment name selected from project metadata; the runtime
rejects partial pairs and ignores both headers outside the trusted topology.
Environment cache identity includes the canonical project slug, project ID,
environment ID, and a digest of the request credential. Fetch failure, timeout,
credential rejection, or explicit invalidation never returns stale or empty
secret data.

Hosted proxy mode requires both `VERYFRONT_API_INTERNAL_USER` and
`VERYFRONT_API_INTERNAL_PASS`. Both environment requests go to one origin:
`VERYFRONT_API_INTERNAL_URL` when it is set to a non-blank value, otherwise
`VERYFRONT_API_BASE_URL`. That origin must provide the canonical
`/internal/project-environment-variables` endpoint and the project-scoped
management endpoint. `VERYFRONT_API_INTERNAL_URL` is read from the host
environment only; project overlays and project env files cannot set it.
Hosted filesystem metadata, file reads and project event WebSockets also use
that internal origin when configured. Private shared-source bearers may reach
only this captured origin (HTTP or HTTPS), in addition to the existing host source
API origin. Later project environment writes cannot authorize another origin.
Stored-login credentials retain their separate host API origin policy.
Before using those host credentials, the runtime verifies the request bearer
token against the project-scoped management endpoint. A missing credential, redirected
endpoint, or failed internal request is an error. There is no compatibility
fallback to masked management values. Local CLI proxy mode and non-proxy
runtimes do not require these host credentials.

#### Trust boundary and residual risk

With `VERYFRONT_TRUST_FORWARDED_HEADERS=1` set, identity headers are trusted
purely on network topology: any peer that can reach the runtime origin can
assert project, environment, and branch identity on routes outside the signed
control-plane path. There is no per-request cryptographic binding on the
proxy-to-runtime hop, so the design has no defence in depth if pod network
privacy fails. Operators must keep the runtime origin unreachable except from
the proxy (private service plus network policy).

Planned follow-up: an
authenticated proxy-to-runtime hop (mTLS or a per-hop shared secret) so
identity headers are honoured only on an authenticated channel. Agent-run
dispatch is already independent of this hop; its branch and environment
binding comes from the signed control-plane request body.

#### Rollout ordering for hosted identity changes

The hosted runtime fails closed at boot without
`VERYFRONT_TRUST_FORWARDED_HEADERS=1`,
`VERYFRONT_API_INTERNAL_USER`, and `VERYFRONT_API_INTERNAL_PASS`. Hosted agent
runs also fail closed without the branch identity that only the current proxy
derives from the signed control-plane body. Upgrading an existing deployment
is safe in this order:

1. Deploy and verify the canonical
   `/internal/project-environment-variables` endpoint on the origin the
   runtime will use: `VERYFRONT_API_INTERNAL_URL` if you set it, otherwise
   `VERYFRONT_API_BASE_URL`. Provision the credential pair that the endpoint
   accepts. If you add `VERYFRONT_API_INTERNAL_URL` to a running deployment,
   verify the endpoint on that origin before setting the variable.
2. Set `VERYFRONT_API_INTERNAL_USER`, `VERYFRONT_API_INTERNAL_PASS`, and
   `VERYFRONT_TRUST_FORWARDED_HEADERS=1` (and ensure
   `CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY` is set) on the runtime environment
   while it still runs the previous version. Earlier runtimes already accept
   the trust variable and internal credentials. Step 1 ensures that their
   privileged environment reads succeed before the new boot requirement takes
   effect.
3. Deploy the proxy tier. Earlier runtimes ignore the added
   `x-default-branch-name` header, and the `vf-utf8:` branch-name encoding is
   applied only to values an earlier proxy could not forward at all.
4. Deploy the runtime tier. A new runtime booted without steps 1 and 2
   crash-loops intentionally. A new runtime behind an old proxy rejects hosted
   preview-branch and non-default-branch agent runs with `PERMISSION_DENIED`
   because branch identity must come from the verified control-plane binding.

Roll back the runtime first, then the proxy. Keep the internal endpoint,
credentials, and trust variable in place throughout rollback. After the older
runtime is active, operators can unset the internal credentials before removing
the internal endpoint. There is deliberately no warn-only compatibility mode
for a missing trust declaration, missing hosted credential, or missing branch
binding. Any of these gaps can expose or select incorrect tenant data.

### Input validation

Each standalone body, form, and query parser applies the same snapshotted
request limits as `createValidatedHandler`. Query parsing measures the complete
URL in UTF-8 bytes before allocating parameter collections. JSON parsing also
captures the decoded value through the framework's bounded, iterative JSON
snapshot before invoking a schema, so excessive depth, node count, or string
size cannot be delegated to a recursive validator. Composite handlers reuse
their already-validated request boundary rather than silently skipping or
repeating those checks.

### Response headers

`ResponseBuilder` centralizes CSP, HSTS, framing, cross-origin, referrer, cache,
and CORS response headers. Server integrations remove project-provided
policy-owned headers before applying the host policy. Project configuration can
override supported security headers, but `Access-Control-*` values must be
configured through CORS. The production default CSP admits only same-origin
resources plus narrowly required nonce, data, and blob sources; CDN, font,
media-provider, analytics, and API origins must be declared by the owning
extension or explicit project CSP. The obsolete browser XSS auditor is disabled
with `X-XSS-Protection: 0`.

The response nonce is applied to framework-generated inline tags, validated
structured `Head` script/style declarations, and explicitly source-authored
static HTML documents. Veryfront does not add the nonce to raw SSR output,
because doing so would authorize arbitrary application or user-controlled
markup under CSP. Use structured `Head` declarations, external same-origin
assets, or explicit CSP hashes for application-owned inline code. Structured
`Head` authorization is registered in request-scoped render state; serialized
DOM attributes alone never establish trusted provenance.

### Paths and filesystem access

Path validation canonicalizes existing ancestors, rejects traversal and
symlink escapes, and applies context-specific rules. `SecureFs` validates a
path before delegating to the configured runtime adapter. Its trust root and
policy are immutable after construction; it exposes no raw-adapter escape
hatch. Policy records and directory allowlists are copied from own data
properties, so inherited settings, accessors, and later caller mutations cannot
change the active policy.

Directory iteration and watcher installation use
asynchronous physical canonicalization. Filesystem adapters must provide
`lstat`/`realPath` for the requested symlink policy or explicitly guarantee that
their API cannot traverse symbolic links; unknown semantics fail closed.
An omitted module-import allowlist is explicitly unrestricted within the
project root, while an empty allowlist denies every project subdirectory; the
two states are never collapsed.

Callers that create a watcher must await `watcher.ready` before assuming it is
active. Binary reads require a native binary-safe adapter capability and never
fall back to text transcoding. Temporary directories are created beneath the
configured trust root.

`validateLexicalPath` performs only string-level containment checks. It does
not accept adapter, existence, or symlink-policy options and must not be used as
filesystem admission for a local or otherwise symlink-capable backing store.
The deprecated `validatePathSync` compatibility wrapper applies the same
lexical-only behavior while accepting historical policy fields; those fields
cannot enable filesystem checks or weaken containment.
Conversely, `validatePath` always requires the runtime adapter whose filesystem
will perform the admitted operation. `ValidationPresets` are immutable policy
fragments, not standalone physical validators; combine a preset with that
adapter or use `SecureFs`, which does so at construction.

This is a path-admission boundary, not an operating-system capability sandbox.
A hostile actor that can concurrently replace filesystem entries can still
create time-of-check/time-of-use races on adapters without descriptor-relative
filesystem operations. Production deployments must not grant project code
independent write access to the host paths being served.

## Host outbound HTTP policy

Framework-owned fetches of tenant-selected remote modules, OpenAPI and remote
MCP endpoints, OAuth provider endpoints, and project-configured model and
embedding provider base URLs pass through a DNS-pinned HTTP boundary. It admits only public
`http:` and `https:` destinations, rejects URL credentials, blocks loopback,
private, link-local, metadata, and other non-global addresses, and repeats both
the network and caller-specific allowlist checks before every redirect hop.
Cross-origin redirects do not retain authorization or cookie headers.

`VERYFRONT_HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS` is the narrow exception for
model and embedding providers on internal networks. Its value is a
comma-separated list of exact HTTP origins, including scheme, host, and port
without a path. The exception applies only to an origin-bound provider
transport configured for the same origin. Redirects remain rejected, and all
other internal destinations remain blocked. Project environment overlays
cannot add origins to this host-owned list.

`VERYFRONT_WORKER_ALLOWED_INTERNAL_HOSTS` is the broader, host-wide exception.
Its value is a comma-separated list of exact DNS hostnames. A listed hostname
may resolve to a private address for every guarded host fetch, not only an
origin-bound one, and for project-worker fetches and raw socket connections on
any port. IP literals and `localhost` names are ignored. Subdomains, parent
domains, and the trailing-dot form are not covered. Prefer the origin list above
when one origin is enough. When the guard blocks a hostname because its DNS
answer is private, the error names the variable to set: the origin list for an
origin-bound transport, and this host list for any other fetch.

Hosted servers can set `VERYFRONT_API_GATEWAY_DNS_NAME` to the gateway Service
DNS name at startup. Set `VERYFRONT_API_BASE_URL` to the HTTPS API origin.
If you also set `VERYFRONT_PUBLIC_API_BASE_URL`, use the same origin. Inference
prefers the public URL and a different origin keeps its own DNS route.

For a private Service address, allow the original HTTPS API origin in
`VERYFRONT_HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS` unless the API hostname
is already in `VERYFRONT_WORKER_ALLOWED_INTERNAL_HOSTS`. The Veryfront API
transport uses the Service addresses for requests and authenticated downloads
to that exact origin. It keeps the API hostname for TLS, HTTP and address
checks. A failed gateway lookup stops the request.

The API transport permits exact operator-configured origins. CLI commands seal
`VERYFRONT_API_URL` and `VERYFRONT_API_BASE_URL` before loading project config,
excluding values copied from project `.env` files. Hosted runtimes and
`veryfront serve` also permit the exact HTTP API origin captured at process boot.
Only `createVeryfrontApiOriginBoundOutboundFetch()` uses these exceptions;
project environment files and later writes cannot authorize HTTP origins.
These origin-bound transports reject redirects; other transports keep their
existing policies.

`VERYFRONT_HOST_ALLOW_INTERNAL_EGRESS=1` is an operator-owned compatibility
override. It disables the private-network destination check for these host
fetches and must remain unset in a shared runtime. Project environment overlays
cannot enable it, and a value copied from a project `.env` file is ignored; set
it in the host process environment. Bootstrap validation of run-scoped
inference base URLs reads the same gate. URL scheme, URL-credential, redirect, and caller allowlist
checks remain active when the override is enabled.

Cloud credentials are bound to their endpoint provenance: a request-scoped
Cloud base URL must carry a request-scoped token, and gateway fetches admit only
their configured origin with redirects rejected. A caller-selected endpoint
cannot inherit a host or request credential.

## Internal worker isolation

[`sandbox/`](./sandbox/) is an internal runtime implementation used by Routing,
Data, and Rendering. It is not exported from `veryfront/security`.

The worker pool provides:

- bounded worker count and exactly one active admission per serialized worker;
- per-request deadlines and generation retirement;
- project-root reads plus immutable framework-source reads in compiled builds,
  with shared caches and `DENO_DIR` excluded;
- denied Deno environment permission, with a frozen request-owned `env` record
  passed through App and Pages handler contexts instead;
- denied remote module imports, including for renderer dependencies;
- prepared-module size and retained-module limits;
- bounded, normalized data-loader results before worker-to-host transfer;
- a private control port protected from project-code message forgery;
- DNS-pinned outbound networking that blocks loopback, private, link-local,
  metadata, and other non-global destinations by default; and
- deterministic cleanup of workers, streams, timers, and egress brokers.

When you run a project in a separate process from source, Veryfront caches the
framework worker and the declared npm packages it links into project modules.
The runner then uses Deno's `--cached-only` mode. Runtime imports cannot download
new packages. Packages already in the cache can still resolve. Compiled servers
use their embedded module graph.

The `WORKER_ISOLATION_ENABLED` and surface-specific
`WORKER_ISOLATION_API`, `WORKER_ISOLATION_DATA`, and `WORKER_ISOLATION_SSR`
flags opt trusted local projects into worker execution. They cannot disable the
shared-runtime boundary: in a shared runtime without the host-execution
capability, only a separate runner process may run an API route, as described
below.

`WORKER_ISOLATION_ENABLED` is a gate, not a surface. All three surface flags
require it, and on its own it enables none of them.

A configuration can therefore read as enabled and still resolve to no active
isolation surface, which looks safe to anyone auditing the environment. Flag
resolution reports itself once to close that gap. It logs the effective
per-surface state at `info`. It logs a `warn` when the master switch is set with
no surface in force, and when surface flags are set without the master switch.

`security/sandbox/worker-pool.ts` exposes the same resolution as a typed
`getIsolationPosture()` snapshot: requested versus effective per surface, plus
`apiPreparationSupported`. The production server resolves the posture at
startup, so it lands in the startup log rather than on the first request.

The posture is not published on the unauthenticated `/_health` response, where
it would tell an anonymous caller which realm tenant code runs in.

A dedicated single-project runtime may execute
prepared API source in its local worker pool. A shared multi-project/proxy
runtime never executes tenant API source in the host process or a same-process
Worker: API ownership returns the typed
`project-execution-unavailable` 503 response until the request is routed to a
genuinely external or dedicated isolated project runtime, or a runner process
serves it.

`resolveProjectExecution` (`security/project-execution.ts`) makes that decision
for every gate on the path of an API request. It answers `host` where the
runtime has the host-execution capability, `runner` where a runner process may
serve the route, and `refuse` otherwise. `runner` needs all of
`WORKER_ISOLATION_ENABLED`, `WORKER_ISOLATION_API`, `WORKER_ISOLATION_PROCESS`
and an absolute path in `WORKER_ISOLATION_PROCESS_LAUNCHER`, a build that can
prepare isolated routes and start processes, and a resolved project config.
Project middleware asks the same function and needs
`WORKER_ISOLATION_MIDDLEWARE` where a route needs `WORKER_ISOLATION_API`.

In `runner` mode the server evaluates no project module. It discovers only the
skills the project declares in markdown, builds the route without evaluating
it, and forwards the runner's answer. Pages and a route
that hands its request to an agent of the project answer 503. Surfaces that no
runner serves keep calling `requiresIsolatedProjectRuntime`.

Root project middleware decides in the runner whether a request continues. The
server keeps the request and runs the handlers behind `next()` itself. When the
runner gives no answer (it cannot start, stops, or exceeds the time limit) the
request ends with 503, and the handlers run only if the middleware had called
`next()`. A project without a middleware file starts no runner for it, and a
failed lookup of the file answers 503. Bodies stay in the server unless the
middleware reads or replaces them.

Raw-path server-data
modules are local-only; remote data and renderer-backed module endpoints return
503 before resolving project modules.

With `WORKER_ISOLATION_DATA=1`, page and layout data modules never load in the
host realm. The host builds each module without evaluating it, using the
builder and import policy of isolated API routes, with one difference: React
resolves to an inert stub, because the worker calls data functions and never
renders a component. The project worker imports the module and picks
`getServerData` or `getStaticData` exactly as the host would. One
`DATA_FETCH_TIMEOUT_MS` deadline covers every data module of a request; when it
passes, the worker running the fetch is terminated rather than left to the
pool's longer request timeout. A module the worker cannot build or run fails
the request; there is no host fallback. The data circuit breaker is keyed by
the host-owned project scope, so one project's failing data functions cannot
open it for another project.

Shared-runtime CORS preflights never import route modules to discover methods.
Without a host execution grant, snippet requests fail before source reads or
compilation unless the project has an enforced render process for that environment.
Defined invalid flags and pool limits are startup errors; they are not silently
replaced with defaults.

`WORKER_ISOLATION_API` is consulted only by API route execution
(`routing/api/handler.ts` and `routing/api/route-executor.ts`), which resolve it
through the single `isHostRealmApiExecution` accessor. Data fetchers and SSR
have their own flags. Agent streams are gated by `allowHostProjectCodeExecution`
alone.

A runtime that cannot honour a configured isolation flag never fakes it. A
compiled binary prepares isolated API route source with its `veryfront` imports
linked to the embedded framework modules
(`security/sandbox/worker-framework-linkage.ts`), not to the `./_vf_*.mjs`
sidecars its host realm uses, which a worker `data:` URL cannot resolve. Each
link must stay inside the worker's compiled framework read scope. A compiled
binary whose framework imports do not resolve there cannot prepare isolated API
route source (`security/sandbox/isolation-capability.ts`), so
`WORKER_ISOLATION_API=1` keeps the requested isolation posture and API ownership
returns the typed `project-execution-unavailable` 503 naming it. The broad
`VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION` grant does not override the
API-specific isolation flag.

OpenAPI metadata is currently attached to handler functions. Because reading
it requires route evaluation, runtime OpenAPI generation is available only for
explicitly trusted local projects; remote requests fail closed before route
discovery or import.

Executable primitive discovery, API ownership, app-router execution, and root
project middleware use the same explicit host-execution capability, expressed
as the single `requiresIsolatedProjectRuntime` predicate, which
`resolveProjectExecution` asks first. Local development and
dedicated single-project runtimes grant the capability at their host-owned
entrypoints. Shared proxy runtimes reject these operations before reading or
evaluating tenant modules.

## Operator-granted shared execution

`VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION=1` grants the host-execution capability
to a shared runtime whose deployment intends that runtime to _be_ the project
executor. Absent and unrecognized values fail closed, matching
`VERYFRONT_HOST_ALLOW_INTERNAL_EGRESS`.

The override is read exactly once, at server startup in
`server/production-server.ts`, and the resulting capability is fixed into the
handler for the process lifetime. It is read through `getHostEnv`, which
bypasses the project env overlay, so a project environment variable of the
same name cannot grant execution. Reading once at startup keeps a deployment's
posture fixed and declared in a single place.

This is a deliberate posture, not a bypass. With the override set, tenant
project code is evaluated in the shared host process. Per-request separation is
the `runWithContext` source scope and the project-scoped registry transaction,
not a process, memory, or CPU boundary between tenants. Deno Workers do not
change that; they share the host process.

Operators who need a genuine tenant boundary must leave the override unset and
route execution to an external or dedicated isolated project runtime. Unsetting
it re-arms every surface above with no code change.

### Tenant-pinned runtimes

`VERYFRONT_HOST_DEDICATED_PROJECT_ID=<project uuid>` declares that a
multi-project runtime serves one tenant project. Together with the execution
override, it lets that runtime report account-agent publication protocol
version 2 for that project and claim each published-agent dispatch's
single-use admission before running it. Both decisions use the project the
control-plane request was authenticated for. For a shared account agent that is
the publishing project, whose environment the API probes and dispatches to; the
run itself belongs to the consuming project. The multi-project filesystem can
load the agent's pinned release. Other projects keep version 1. The setting is read from the host environment once at startup
and logged; absent and malformed values fail closed. On its own it does not
restrict which projects the runtime accepts requests for.

`VERYFRONT_HOST_ASSIGNED_PROJECTS_ONLY=1` adds that restriction. The runtime
then answers `project-execution-unavailable` (503) to a request for a project
that is not assigned to it, before it enters that project's source. Assigned are the pinned project and every
environment listed in `ENVIRONMENT_IDS` (comma-separated ids), which may belong
to another project linked to the same server. Both request identities come from
the trusted proxy. A request without a project id is refused; health checks are
not. A changed list applies after a restart, so route a newly linked environment
to the runtime only then. The setting is off by default and read once at startup from the host
environment, not from a project env file. The server does not start when the
setting has another value, when the pin is missing or malformed, or outside
proxy mode, and the setting cannot be combined with a managed broker. `createHandler`
has no trusted proxy, so in production mode it refuses to start with the setting on. Malformed entries in `ENVIRONMENT_IDS` are ignored, with a warning in the log.

`VERYFRONT_HOST_SHARED_ACCOUNT_AGENTS=1` lets an unpinned multi-project
runtime that holds the execution override report version 2 for every project
it serves and claim each published-agent dispatch the same way. It is off by
default, read from the host environment once at startup and logged as a
warning; values copied from a project env file are ignored. A runtime with any
tenant pin setting, even a malformed one, or without the execution override
ignores it and logs why, as does a single-project runtime, so it never widens a tenant-pinned runtime. It adds no
isolation:
published agents run in the shared process, as project agents already do there
under the execution override.

`WORKER_ISOLATION_SSR_PROJECTS` accepts a comma-separated list of
`<project id>:check` entries. It defaults to empty. On a visit to a listed
project's production release, the server checks its pages in the background
and logs readiness without changing how visitors receive pages. The check and the
builds for later visits (`rendering/spare-build.ts`) take turns and never run at
the same time. The pages of up to three releases take turns too, and the release
of a project visited last replaces one that still waits. The check starts a page only with processor time and memory to spare, and waits before each file
while a visitor waits for a render or a build. The log line "Isolated render check
is late" names a release that is not done after 15 minutes. An incomplete
check can run again on a later visit, up to three attempts per release per process.

With `<project id>:trial` the pages that passed this check also render in a
worker of the project (`rendering/project-render-trial.ts`), if workers run in
processes of their own. The server decides whether the result counts. Until then
code of the page can only send requests that can be repeated (GET and HEAD). If
the render fails, sends anything else or takes longer than
`WORKER_ISOLATION_SSR_TRIAL_TIMEOUT_MS` (default 3000, from 500 to 10000), the
server renders the page itself with the data already loaded, and keeps doing so
for the rest of the release in that process. A page whose render did not get to
its code, for example because no worker was free, is tried again on a later
visit. Nobody waits for the worker to start: until it answers, also when it is
replaced, the server renders the page (`not-started` in the log, with the reason
`starting`). Nobody waits for the build of a page. The builds of the check are kept for
an hour; without a finished one the server renders the page (`not-built` in the
log, with the reason `not-checked` before the release is checked) and builds it for later visits (`rendering/spare-build.ts`): one page at a
time per process, each page at most once an hour, only with processor time and
memory to spare, and behind the builds and renders that visitors wait for. A
trial neither replaces another project's worker nor waits for a place, and its
worker ends when another request needs the place or the memory. If a check
refuses to start the worker, the server renders the page, and the log says
`start-refused`. Redirects, not-found results and refusals are answers and are not
repeated. Requests with GET or HEAD can be sent twice. The log line "Render
trial" has each page's outcome, how long the worker had the page (`renderMs`, with any wait for
a place in it) and how long its slowest build in this process took (`buildMs`), both in
milliseconds. The build time covers the page with its layouts and data functions. It leaves out
the time in which the build gave way to visitors and the separate compile of Markdown layouts.
"Isolated render check" names the 100 ready pages with the slowest builds (`builds`). The server still runs the project's code, so a
trial separates nothing.

With `<project id>:enforced` every page of the project's releases renders only in
a process of the project's own. Nothing is rendered in the server instead, nor in
a worker inside its process. This setting leaves previews to the server. The builds of the
check and of visits are kept for an hour. If a page isn't built in the time that a render has, the
visitor gets a 503 with `Retry-After` and the build goes on for the next visit; once the same
source failed to build, the visitor gets that error instead. Kept builds share the limits of
all page builds (`routing/api/module-loader/page-build-store.ts`): they are dropped
first when room is needed, and one that no visitor waits for takes no room from other projects.

`WORKER_ISOLATION_SSR_PREVIEW_PROJECTS` takes the same entries for the previews
of a project and also defaults to empty. Neither setting affects the other.
With `<project id>:enforced`, previews and releases each render component snippets
(`GET /@/` and `GET /@components/`) in their own project process. The server
compiles the browser module from the same MDX. A missing process, a change to
the snippet during the build or a failed render returns 503 without host
execution. An edited page is tried again on the next visit. Under `check` and `trial` only a visited page is
checked, once the preview has not been edited for 5 seconds
(`rendering/preview-page-checks.ts`). The result belongs to that version of the
branch's source, so a visit after an edit asks for another check. Under `trial` a page
that failed in the worker, or whose worker a check refused to start, stays in
the server for 10 minutes on that branch, also after edits. If the source changes
while the worker renders, the result is thrown away and the server renders
(`interrupted`, with the reason `source-changed`, or
`source-version-unreadable` when the server could not tell). Studio's embedded view is
tried too; its log lines say `embedded`. For previews "Render trial" logs every
render, not only the first of each page, and names the `preview` instead of a
release. A page not tried because edits keep coming before its check is done has
the reason `edited-before-check`. Pages answered from the page cache are not
logged. The startup log line "Project render
stage" shows where releases and previews render. A project is `separated` from
the server only if both are `enforced`, its process can start and the server may
not run project code itself (`serverRunsProjectCode`).

`trial` and `enforced` need `WORKER_ISOLATION_ENABLED=1`,
`WORKER_ISOLATION_PROCESS=1` and a `WORKER_ISOLATION_PROCESS_LAUNCHER` that can be run.
Without one of them, a trial tries no page (`not-tried`) and the server renders as
before, while enforced releases or previews are refused with a 503. The startup log
line then is an error and names the setting to fix. Other projects and the start
of the server are not affected.

`WORKER_ISOLATION_SSR=1` renders pages in the project's own worker
(`rendering/orchestrator/isolated-page-render.ts`). The host keeps routing, page
and layout resolution, the hydration bundle (a source transform), document
assembly and caching; it never imports the page or layout module. The host
prepares each page and layout as a content-addressed worker module whose `react`
and `react/jsx-runtime` imports resolve to the worker renderer's React and whose
imports of the framework's React components are bundled from framework source.
Markdown and MDX files compile to such modules without being evaluated. The
worker composes the tree with the router, page and server-render context
providers, renders it with the extension's offline renderer and returns the HTML
with the head payloads the page registered. The host validates those payloads
(token format, uniqueness, count and size) before committing any of them. In
renders and data functions, `process.env`, `Deno.env` and `getEnv` read the
project's environment, and what the code prints goes to the project's log. Page
data still runs in the project worker as with `WORKER_ISOLATION_DATA=1`. Renders
are admitted and time-limited by the same worker pool budget; a render that
overruns `SSR_RENDER_TIMEOUT_MS`, or whose request is aborted, terminates its
worker when no other render runs there. Otherwise the other renders finish first,
and a worker with only such renders left stops after a grace period.

Features the worker cannot render yet (MDX metadata values other than plain data,
dates and URLs, project components used in MDX without an import, a custom App
component, some dependency pins,
installed npm packages that use React, `getEnv` without a project environment,
`react-dom/client`, `react-dom/server` and server-side `veryfront` imports) fail
closed with the typed `project-execution-unavailable` 503 naming the feature.
Custom 404 and error pages render in the worker too; one that uses such a
feature is replaced by the framework's own page. No path falls back to rendering
on the host. The renderer comes from an `IsolatedSsrRendererProvider`, which
supplies a local, offline renderer bundle through the isolated-SSR contract;
when none is registered the first-party React provider is registered on first
use. Core does not import React, and there is no remote-import fallback. API and
data workers do not resolve or receive the renderer contract.

Deno Workers share the host process. Worker retirement is lifecycle hygiene,
not a hard per-worker memory or CPU boundary. They are therefore limited to
local development and dedicated single-project execution, where one project
cannot deny service to unrelated tenants. Shared multi-project execution must
use a separately limited external process or container; there is no operator
flag that reclassifies same-process Workers as a safe tenant boundary.

Before application-controlled API handlers, project middleware, SSR/data
rendering, or RSC action authorization receives a request, the runtime creates
a detached application request. Public application credentials such as
`Authorization` and `Cookie` are retained. Infrastructure-only credentials,
project/source identity, trusted-proxy metadata, and `x-veryfront-*` control
headers are withheld. The original request remains available only to the
host-owned admission and routing pipeline.

## Execution surface inventory

`tests/integration/security/execution-surface-inventory.test.ts` lists every source file that decides
whether tenant project code may run on the host. A new guard, a removed guard,
or a new literal grant fails the test until this section and the inventory are
updated.

`tests/integration/security/code-loading-inventory.test.ts` lists every source file that loads
code chosen at run time, such as `import(url)` or `new Worker(url)`, and what it
loads. A new or removed call fails the test until the list is updated.

### Host execution gates

| Gate                                                   | Consumer                                             | Contract                                                                                                                               |
| ------------------------------------------------------ | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION`               | Operator-granted shared execution                    | See [Operator-granted shared execution](#operator-granted-shared-execution)                                                            |
| `VERYFRONT_HOSTED_HTTP_ISOLATION`                      | `veryfront serve` production renderers in proxy mode | Off by default. Node.js 22 or newer only. Refuses to start while `VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION` is set or on another runtime |
| `security/sandbox/worker-pool.ts` host-realm admission | Worker pool when the operator grant is set           | Follows the operator grant                                                                                                             |

### Surfaces refused under hosted HTTP isolation

The hosted ingress refuses these surfaces with a non-cacheable
`project-execution-unavailable` 503. They never fall back to host execution. A
refused WebSocket upgrade never receives a 101 response. On Node.js, the only
runtime that supports this feature, the upgrade transport does not send the 503:
it closes the connection, so the client observes a dropped connection.

| Surface                                             | Status                                                   |
| --------------------------------------------------- | -------------------------------------------------------- |
| Preview mode, including Markdown preview            | Unsupported when `VERYFRONT_HOSTED_HTTP_ISOLATION` is on |
| Component snippets (`GET /@/`, `GET /@components/`) | Unsupported when `VERYFRONT_HOSTED_HTTP_ISOLATION` is on |
| WebSocket upgrades, including preview HMR           | Unsupported when `VERYFRONT_HOSTED_HTTP_ISOLATION` is on |

### Host execution grant register

Each file below passes the literal `allowHostProjectCodeExecution: true` the listed
number of times. The
grant is valid only where its consumer is trusted local execution, an isolated
executor, a single-project process, or code that a capability check has
already admitted.

| File                                                   | Consumer                                                                | Grant basis                         | Grants |
| ------------------------------------------------------ | ----------------------------------------------------------------------- | ----------------------------------- | ------ |
| `src/agent/hosted/cloud-agent-config.ts`               | Node Cloud agent service discovery for its own project                  | Single-project process              | 1      |
| `src/agent/hosted/executor-discovery-node.ts`          | Discovery inside the isolated agent executor                            | Isolated executor                   | 1      |
| `src/discovery/discovery-engine.ts`                    | `discoverAll`, after its explicit capability check                      | Propagates an already checked grant | 1      |
| `src/routing/api/handler.ts`                           | Host-realm API route loading, selected only when execution is allowed   | Propagates an already checked grant | 1      |
| `src/routing/api/module-loader/types.ts`               | Type contract that requires a literal grant for host loading            | Type-level requirement              | 1      |
| `src/routing/api/openapi/spec-generator.ts`            | OpenAPI generation, reached only from the local-project OpenAPI handler | Trusted local execution             | 1      |
| `src/server/dev-server/server.ts`                      | Local development server discovery                                      | Trusted local execution             | 1      |
| `src/server/handlers/request/api/project-discovery.ts` | Project discovery, after `requiresIsolatedProjectRuntime`               | Propagates an already checked grant | 1      |
| `src/server/handlers/request/openapi.handler.ts`       | OpenAPI handler, after its local-project check                          | Trusted local execution             | 1      |
| `src/server/isolated-http/application-runtime.ts`      | Application handler inside the isolated HTTP executor                   | Isolated executor                   | 1      |
| `src/trigger/local-runner.ts`                          | Local trigger runner for a developer's own project                      | Trusted local execution             | 1      |
| `src/workflow/worker/dynamic-run-entrypoint.ts`        | Workflow run process for one tenant                                     | Single-project process              | 1      |
| `cli/commands/chat/command.ts`                         | `veryfront chat` on a local project                                     | Trusted local execution             | 1      |
| `cli/commands/eval/command.ts`                         | `veryfront eval` on a local project                                     | Trusted local execution             | 1      |
| `cli/commands/schedule/handler.ts`                     | `veryfront schedule` on a local project                                 | Trusted local execution             | 1      |
| `cli/commands/schedules/handler.ts`                    | `veryfront schedules` on a local project                                | Trusted local execution             | 1      |
| `cli/commands/task/command.ts`                         | `veryfront task` on a local project                                     | Trusted local execution             | 1      |
| `cli/commands/webhook/handler.ts`                      | `veryfront webhook` on a local project                                  | Trusted local execution             | 2      |
| `cli/commands/webhooks/handler.ts`                     | `veryfront webhooks` on a local project                                 | Trusted local execution             | 1      |
| `cli/commands/workflow/command.ts`                     | `veryfront workflow run` on a local project                             | Trusted local execution             | 1      |

## Internal-only files

- [`client/`](./client/) validates trusted HTML and serializes values for inline
  scripts.
- [`http/`](./http/) contains handler, CORS, and response-policy
  implementations.
- [`input-validation/`](./input-validation/) contains bounded body readers and
  request parsers.
- [`path-validation/`](./path-validation/) contains canonicalization and
  validation rules.
- [`sandbox/`](./sandbox/) contains the project-worker protocol and pool.
- [`rate-limit/client-key.ts`](./rate-limit/client-key.ts) is the shared client
  identity helper used by public middleware rate limiting.

The maintained rate limiter is in `src/middleware/builtin/security`; Security
contains no second implementation.

## Verification

Run the complete module portfolio with:

```sh
DENO_TESTING=1 VF_DISABLE_LRU_INTERVAL=1 NODE_ENV=test \
  deno test --preload=src/schemas/_test-setup.ts --no-check --allow-all \
  --unstable-worker-options --unstable-net src/security
```

Use `--trace-leaks` for the closure gate. Worker, Routing, Data, Rendering, and
Server consumer suites are also required after changes to the sandbox protocol,
permissions, CORS, response headers, or request parsing.
