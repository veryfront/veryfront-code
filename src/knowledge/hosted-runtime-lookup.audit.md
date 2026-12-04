# Bounded ordinary native framework knowledge

This intermediate correction applies only to the framework-owned tool for an ordinary native project run whose resolved agent configuration is `knowledge: true`. Public knowledge helpers and local filesystem lookup retain their existing behavior. Framework-owned `knowledge: true` tools advertise one immutable query/cursor/limit/shard contract before tool construction or execution context; they do not advertise model-controlled project or document retargeting. Public tools and custom-selector tools retain their legacy model-facing schema. Custom selectors, shared source-release lookup, and unrelated Studio/hosted-chat/AG-UI ingress protocols retain their existing manifest implementation; their bounded hosted execution remains an open requirement.

The host authenticates the exact control-plane ingress body against its operator-pinned signing key. An adapter compatibility key alone cannot create the capability. The original verified claims object owns a private, single-consumption grant; cloning claims, tool context credentials, project references, API URLs and project environment variables do not create it. The ingress `x-token` takes precedence over legacy body credentials. Its RSA signature is checked through captured native WebCrypto operations against the operator boot RSA public PEM (SPKI or PKCS1, at least 2048 bits), and its actual native project/run/agent, service-account family, execution purpose and expiration must match the signed ingress. No issuer, audience or ancestry fact is inferred from this native JWT. Missing host prerequisites refuse the new path. The native stream handler establishes an explicit private context even when its native grant is invalid, so missing or malformed native credentials cannot fall back to a user credential or full manifest. An absent context belongs to preexisting unrelated protocols and retains their prior execution, rather than being confused with this explicit native refusal.

The stream handler activates the private async context only after resolving the actual agent configuration, and only for ordinary project invocations with `knowledge: true` and no signed `sourceProject`. Shared managed invocations without an exact entrypoint retain their consuming-project manifest fallback; shared authored invocations retain their pinned source-release binding. The callable retains the native bearer privately and posts to the operator boot API origin at `/projects/{signed-public-project-reference}/knowledge/search`. It omits `lookup_target`: the current API resolves the actual requested run's persisted native source and ROOT scope. It never substitutes caller-authored selector JSON for that authority. API PR 7922's merged implementation (dfb1b47e19e4d4c861a76cf340c7a1e5836d52ce) is a prerequisite; this change does not qualify older API source epochs.

The request contains only query, limit (default 8, maximum 12), opaque cursor, and bounded shard fields. The response preserves the current REST snake-case search shape, including required limit, counts, page_info and shard. Schema and pagination consistency are checked after reading at most 262144 decoded UTF-8 bytes, including unknown metadata. HTTP errors, malformed shapes, expiration, redirects, excess size and cancellation fail without a manifest fallback. The request has a 15-second deadline and consumes the runtime abort signal; an unfinished response reader is cancelled.

The source contract is `src/usecases/knowledge/lookup-knowledge-schemas.ts` and `lookup-knowledge.ts` in the merged API revision above. The producer's `src/usecases/agents/runtime-agent-run-client.ts` places invocation data in `run` and sends the native execution credential in `x-token`; `mint-project-scoped-service-token.ts` and `run-scoped-service-account-token.ts` define the two accepted native families. This SDK patch does not change those producers.

Custom selector association is explicitly unproven: a persisted ROOT may be broader than a source-authored selector. Sending that selector to the current endpoint is unsupported, and post-filtering response counts would manufacture semantics. Consequently neither signed custom selectors nor source-defined custom selectors enter the new path. Shared-source execution credentials likewise do not establish source-release read authority; existing signed source-release behavior is preserved pending a separate bounded source-authority endpoint.

JWT parsing uses captured string indexing/slicing and private byte decoding. It does not delegate secret segments through regex dispatch, string split symbols, array iterators, or Buffer codecs; native WebCrypto avoids Node verifier Buffer delegates. A combined hostile-prototype test keeps those hooks active through signature verification and bounded transport and asserts zero secret observations. This protects the reviewed credential flow and does not claim an arbitrary in-process sandbox.

Focused tests use locally generated RSA and Ed25519 signatures, the actual stream handler and framework tool, and mocked outbound HTTP. They cover nested producer envelopes and native header precedence, exact request mapping, root/child isolation, clone/replay refusal, unsupported families and targets, cursor/schema inconsistency, redirects, cancellation, exact decoded byte limits and custom selector preservation. RED evidence includes the real handler failing when its capability wiring is removed. No model calls, hosted requests, indexing admissions or credential exports are part of these tests.

This is source and local execution evidence only. It does not publish an SDK, replace installed SDK 26646, establish actual deployed ROOT/lease/current-invocation authority, close shared/custom retrieval, or prove staging acceptance and the full retrieval matrix.

## Unpublished custom-selector companion integration

The next uncommitted custom-selector batch expands only ordinary native framework
execution. Actual host-resolved `runtimeBaseAgent.config.knowledge` is validated
and snapshotted when the one-use verified native grant enters its private async
context, before agent execution or hooks can mutate configuration. Framework tool
selectors are separately snapshotted at tool creation; a different nested selector
(including `true` beneath a custom binding) refuses. Every request uses the host
snapshot as `caller_selector`, including bounded search continuations. It is an
intersection input to API7943, never persisted ROOT authority. True mode retains
its existing request contract. Public/local and unrelated hosted helpers retain
their behavior. Shared source variants still use the existing release binding and
remain open work for the separate dual-authority API endpoint.

Custom exact `lookup_target` retains the SDK relative document-path namespace and
existing normalizer/aliases. Safe targets outside the canonical Markdown catalog
retain an empty result with the actual scoped count; no body read is required.
Exact-document queries permit 4096 characters; search queries remain limited to500. It is mapped to a distinct proposed POST
`/projects/{signed-reference}/knowledge/document` with `path`, the framework
`caller_selector`, optional query and shard fields. The companion must authorize
native persisted source and selector intersection before reading any document or
computing counts. Its exact old SDK envelope has no required `limit`; its query is
the provided query or requested path, `matched_fields` is `["path"]`, content is
preserved when supplied, returned/total_matches are0 or1, page cursors are null,
and `shard.total_items` is independently computed over the complete effective
scoped Markdown catalog. Denied and nonexistent paths use the same empty envelope.
The SDK never substitutes file existence for that count or postfilters a broader
response. Wrong path/query/shards, malformed schemas, missing companion, body size,
expiry, abort and transport failures refuse without falling back to manifests.

API7943 alone does not provide this document companion. Paired API implementation,
contract review, deployment and immutable qualification are prerequisites before
publication/activation claims. Local mocked HTTP establishes only request mapping
and refusal behavior. Shared sources, internal API eligible-manifest work, installed
SDK delivery and hosted/staging acceptance remain unproven.
