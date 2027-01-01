# Proxy sign-in configuration

Set `VERYFRONT_PROXY_SIGN_IN_ORIGIN` to the HTTPS origin of your Studio when you
operate Veryfront on your own domain. For example, use
`https://platform.example.test`. The value must contain no credentials, path,
query or fragment. Configure it in the operator process environment before startup;
project dotenv values are ignored. Invalid values fail initialization. Restart
the proxy after changing this setting.

The proxy sends unauthenticated protected-environment requests to `/sign-in` on
this configured origin. The `from` parameter contains an absolute project URL
only when the routed Host is the configured hostname or its subdomain.
The return URL uses HTTPS and the configured port. Other request hostnames use a
sanitized relative return path. Request credentials and ports do not determine
the redirect destination. Trusted project hosts must also serve HTTPS on the
configured port. If Studio and project hosts use different ports, the return URL
can point to a project port that does not serve the project.

Configure API and Studio cookie domains and redirect validation for the same
customer domain. Verify sign-in and the return to a protected project in a browser.
This setting does not configure those services or authorize custom domains outside
the configured domain.

If you omit the setting, the proxy retains its hosted sign-in behavior for
`veryfront.com` and `veryfront.org`.

## Environment addresses

`vfe---{project}-{environment}.production.<root>` serves the active release of one
environment. Each ID is a UUID written as 25 lowercase base36 digits, padded with
zeros. The address does not change when you rename the project or the environment.

The proxy looks up the project by its ID and selects the environment by its ID.
The environment must belong to that project. A malformed label, an unknown ID and
an environment of another project get the response for an unknown project. Access
protection and sign-in work as on the project's other addresses.

The `vfe---` prefix is reserved on every platform root. The proxy never uses such a
label as a project slug. The renderer accepts an environment address only when the
identity headers from the trusted proxy carry the same IDs. A server without a proxy
cannot check access to the environment, so it answers 404. A server with an installed
project ignores the host and serves that project.

## Hosted framework pools in split mode

The split proxy can route active releases to separate shared renderer pools.
Set `VERYFRONT_FRAMEWORK_POOLS` in the host process environment to a JSON array
of pairs. Each pair contains the immutable execution profile digest from the
qualified build and its HTTP or HTTPS origin. Use a distinct origin per profile.
For example, a test deployment with two synthetic profiles could use

```json
[
  [
    "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "https://previous.example.test"
  ],
  [
    "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "https://current.example.test"
  ]
]
```

Set `VERYFRONT_REQUIRE_DEDICATED_ROUTING=true` to check the assignment on each
request. The proxy rejects pool configuration with cached or optional assignment
checks or with in-process HTTP isolation. Configure only pools that already
enforce the required execution isolation. The proxy does not build, qualify or
deploy their images.

Install the pool list on all proxy replicas before activating a versioned release.
Keep old origins serving their original builds while rollback is supported.
Activating a previous release restores its pool on the next routing invalidation.
New HTTP requests and WebSocket upgrades use the same routing policy. Existing
connections stay on their original renderer.

A versioned release requires a configured pool for its profile. Only an explicit
unassigned result sends traffic to that shared pool. For an ordinary running
dedicated server, the proxy checks that its hostname matches its short ID and
routes to the Operator's Service for the exact profile in that server's namespace.
The Service name starts with `fw-` and contains the full digest as a lowercase
base-36 number padded to 50 digits. The Operator adds replicas only after it
verifies the rollout.

Missing pools, mismatched assignments and reserved installations return 503.
If the profile endpoint is unreachable, retries stay on that endpoint. The
proxy never falls back to the ordinary Service or a shared pool. With pools
configured, the legacy project lookup alone cannot establish the profile of
an active release. Unversioned routing responses and branch previews retain
their existing paths.

## Routed assets

`VERYFRONT_PROXY_ROUTED_ASSETS` enables routed asset handling. It accepts exactly
`true` or `false` and defaults to `false`.

Deploy a paired API that supports `X-Veryfront-Asset-Protocol: 1` before enabling
this switch. Enable the paired API response mode first, then the proxy mode.
Successful upstream responses without that protocol marker fail with 502. Restore the proxy switch
to `false` before disabling the API mode.

Each routed request resolves its context. Concurrent reads with the same project
URL and credential share one upstream load; completed reads are not retained.
The handler preserves the paired API's public immutable policy for requests that
resolve to an explicitly public environment. Unknown environment policy stays
private. Other responses
use `private, no-store`; validators do not bypass context resolution. HEAD has
the same checks as GET and returns no body. Page rendering retains its own
redirect and error-page handling.

The handler admits four upstream loads and queues up to 256 distinct pending
loads per process. Overflow returns 503 with `Retry-After: 1`. Coalescing requires
an identical project URL and credential. Each caller has a ten-second deadline;
a shared load has a thirty-second ceiling, matching the legacy producer ceiling.
Qualify deployment capacity against the expected distinct-load rate before
enabling routed mode. Do not treat the legacy byte cache as a capacity baseline
for this mode.
