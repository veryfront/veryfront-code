# Bounded native framework knowledge

The private native stream capability supports framework-owned `knowledge: true`
and authored selectors. Public/local helpers and unrelated hosted protocols retain
their existing paths. This source candidate requires paired scoped-search,
exact-document and dual-authority shared-source API deployment; local mocks do not
prove installed package delivery or hosted acceptance.

## Admission and credential custody

Only the original control-plane claims object verified with the operator boot key
owns the single-use grant. Adapter compatibility signatures, cloned claims,
caller context credentials, URLs and project environment variables do not mint it.
`x-token` takes precedence for execution. Shared source credentials come only from
the sealed `x-veryfront-source-token` ingress; a body `credentials.sourceAuthToken`
refuses. Both original JWT signatures are verified using
captured private parsing, text, bytes and native RSA primitives against the boot
public key (SPKI/PKCS1, >=2048 bits). No tokens or decoded secret claims are returned.
When the source token carries `iss`, it must match the origin of the API URL
captured from the host. Older deployments omit the claim. The API enforces the
cutoff for issuerless tokens and rechecks the grant and source association.

Ordinary execution preserves its project/run/agent/purpose/family checks. Shared
execution additionally requires the exact signed six-field worker generation,
including canonical run UUID, matching execution project/public run. An available
signed event cursor must match that canonical UUID. Shared control-plane project
claims name the source; execution identity instead matches signed run.project and
executionProject. The source JWT independently matches sourceProject and immutable
agentSource release. Its strict managed/published claim shapes, platform server
identity, distinct projects:read/files:read scopes and <=3600-second iat/exp span
mirror the API source-token contract. Published credentials also match public run
and agent; managed tokens deliberately carry neither and acquire that association
only at the API from the persisted registered-service snapshot.

The original execution JWT is sent only as Authorization. The original source JWT
is sent only as x-veryfront-source-authorization, never promoted into execution
authentication. They remain inside the host-created closure. Calls and completed
responses are bounded by both expirations; abort and timeout cancel response
consumption. This does not claim token-string zeroization or transferable lease
authority. The API revalidates native generation, ROOT, source registration or
publication, source contents, and both expirations before publishing each page.

## Requests and response checks

The host snapshots actual resolved agent knowledge before execution hooks; a
nested tool with a different selector refuses. The selected capability takes
precedence over the legacy shared lister, including when that capability is null.
Authentication, missing API, source denial, cursor/schema/size/transport failures
never retry a manifest or another credential. Unsupported opaque source selectors,
generationless shared invocations, and stale managed registrations fail closed.
Published retained releases remain subject to the API's publication authority.

Ordinary requests use projects/{signed-public-reference}/knowledge/search or
/document. Shared requests use runs/{signed-generation-canonical-id}/knowledge/search
or /document. Shared bodies always include the bound caller_selector; source,
project and release locators never enter the body. Search keeps default limit8,
maximum12, query<=500 and bounded opaque cursors/shards. Cursor continuations omit
unspecified limit and shard defaults so the API restores their sealed scope. A private
bounded cache of validated issued cursors checks native query and paging echoes;
sealed paging values take precedence over repeated input, matching the API. Unknown
cursors remain opaque and receive no inferred authority; their paging echoes are
not inferred from ignored repeated fields, including after cache eviction. Exact requests
carry the original safe relative path and optional <=4096-character display query;
the API normalizes once. The SDK independently checks the once-normalized response
association, preserves genuine empty noncanonical targets and actual scoped counts,
and never fabricates shard totals or postfilters a broader result.

Only the boot-owned API origin receives credentials. Redirects fail closed through
the origin-bound transport. Responses require JSON, exact success schemas and
pagination association, with <=262144 decoded bytes and cancellation-aware reads.
No response/error body is logged on refusal. The bound selector and both credential
expiries remain subordinate to the private run lifetime: settlement revokes inherited
callbacks and aborts in-flight lookups. Native response bodies retain their legitimate
callback scope until completion/cancellation; native run-stream terminal paths retire it.

## Evidence and remaining work

Focused tests use real locally generated RSA signatures and the actual control-plane
verifier, framework tools and managed/published stream handlers, with dedicated
mock origin and exact request counts. They cover separate headers, strict source
claims, both families, generation/source mismatches, header conflicts, one-use
consumption, selector mutation, no legacy fallback, sealed cursor passthrough,
raw exact-path normalization parity, either credential expiring during delivery,
combined shared cursor precedence and callback retirement.
Current-source CI coverage includes this genuine integration suite.

The API still builds eligible manifests internally. This change bounds SDK transfer;
it does not solve internal full-manifest work, opaque code selector authority,
retained managed-grant lifecycle support, other hosted protocols, public/local
helper transfer, runtime performance, installed artifact qualification or staging
acceptance. Final fixtures construct capabilities inside withMockFetch and
use a dedicated test origin.
