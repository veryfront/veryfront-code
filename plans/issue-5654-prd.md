# Phase 2 dependency artifacts: specification

Specification for veryfront/veryfront-issue-inbox#5654. It defines the smallest
first-party npm-to-ESM build contract that lets the browser and the server
renderer consume correct immutable artifacts. Evidence and verified current
state are in `issue-5654-research.md`.

Everything below is a design contract, not shipped behavior. Do not cite it as
current behavior in guides, command help, or architecture pages.

## Problem

The proposed registry consumption path cannot distinguish browser and server
exports: no component of its current key records export conditions. Wiring that
path without changing identity would let either runtime consume an artifact
resolved for the other. Today both rewrite paths already emit the same upstream
URL shape; registry consumption is not yet wired. Phase 2 must address both gaps.

## 1. Artifact identity

Extend the registry key with a canonical condition set and bind it to an
explicit builder identity.

| Component         | Meaning                                                     | State    |
| ----------------- | ----------------------------------------------------------- | -------- |
| `originKey`       | Package origin. `npm:public` today.                         | Existing |
| `packageName`     | npm package name.                                           | Existing |
| `exactVersion`    | Exact semantic version. Never a range or a tag.             | Existing |
| `subpath`         | Package-relative export subpath, empty for the root.        | Existing |
| `target`          | Output language target. `es2022` today.                     | Existing |
| `externals`       | Sorted singleton-policy package names (see section 4).      | Existing |
| `conditions`      | Sorted, deduplicated export condition set.                  | New      |
| `platform`        | Explicit bundler platform, `browser` or `node`.             | New      |
| `builderIdentity` | Exact builder and bundler revision that produced the bytes. | New      |

Rules:

- `conditions` is a set, not an ordered list. Precedence comes from the key
  order of the package's own `exports` object, so the resolver needs membership
  only. Canonicalize it by sorting with the same code-unit comparison the
  registry already applies to `externals`.
- Two named presets cover every current caller. `browser-v1` expands to
  `["browser", "default", "import", "module"]`. `server-v1` expands to
  `["default", "import", "module", "node"]`. A preset is a caller convenience.
  The key stores the expanded set, so changing a preset cannot collide with an
  existing row. Each preset also supplies its matching `platform`; the key
  stores that value explicitly. Reject combinations that enable both `browser`
  and `node`, or contradict the platform, rather than choosing implicitly.
- `builderIdentity` replaces `ingestProfileRevision`. Derive it from the builder
  package version and the bundler version, and reject a publication whose
  builder identity does not match its claim. The identity also versions the
  resolver policy: legacy `mainFields`, output format, CommonJS adapters,
  `process.env.NODE_ENV` fixed to `"production"`, bundler plugins and all
  other byte-affecting defaults. These settings are fixed for one identity; a
  change requires a new identity.
- Keep `externals` and `conditions` separate. Externalization is a singleton
  policy and conditions are an entry-selection input. Collapsing them into one
  enum is what produced the current defect.
- Retire the three-value `profile` enum in `veryfront-code` and pass the
  registry's explicit `externals` and `conditions` instead, so exactly one
  identity contract exists across the renderer and the registry.

Migration: introduce a versioned v2 key namespace. Keep all v1 rows and asset
URLs immutable; do not relabel or backfill them as v2. Rebuild browser artifacts
under v2 as well as building server artifacts. There is no v1 fallback for a v2
lookup: a miss remains `missing`. Until the new consumer is enabled, callers
continue to use v1 unchanged. New shadow lookups record misses without changing
rendering; `prefer` falls back to the existing source path, and `require` fails
closed. Implement those mode behaviors in the consumer before enabling it.

## 2. Tarball retrieval and integrity

Replace the `esm.sh` fetch with a two-step npm retrieval.

1. **Metadata.** Read the version document from the origin's registry. Reuse the
   cached npm metadata the exact-pinning resolver already fetches rather than
   adding a second client. Record the metadata preimage the resolver already
   publishes, so the integrity value the build trusted is itself pinned and
   auditable.
2. **Tarball.** Fetch `dist.tarball` and verify the bytes against
   `dist.integrity` before reading any byte as a package. A missing, malformed,
   or unsupported integrity value is a typed failure. It is never a downgrade to
   an unverified fetch.

Boundaries:

- Keep the single-host admission shape the builder already has and change which
  host it names, rather than widening it. Admit only `https` requests to the
  origin's registry host and its tarball host, on the default port, without
  credentials, for the first request and for every redirect. Reuse the existing
  `upstream_host_denied` and `upstream_redirect_invalid` failure codes.
- Verify integrity before extraction. Read a tar entry only after the whole
  archive matches.
- During extraction reject absolute paths, parent segments, symlinks, hard
  links, and device entries, and bound entry count and total extracted bytes
  with the limits the builder already shares across one call.
- Keep policy where it is. The registry decision is already `allow`, `deny`, or
  `too_young` with a retry time, and the builder already fails a non-allowed
  decision without fetching. Publish-age quarantine and deny-list checks belong
  in that decision, not in the fetch.

## 3. Per-condition `exports` resolution

Do not reimplement module resolution. The artifact builder already loads the
bundler through the `Bundler` extension contract, whose options already include
`platform`, `conditions` and `mainFields`
([bundler.ts](../src/extensions/bundler/bundler.ts)), and whose default
implementation is `@veryfront/ext-bundler-esbuild`. That implementation already
resolves `exports` conditions, the legacy `browser` field, and the `main` and
`module` fallbacks. Entry selection can therefore use the existing resolver.
The full build also
needs the CommonJS adapter and package-boundary plugin specified below; passing
these options alone is insufficient.

| Key component | Bundler option                                          |
| ------------- | ------------------------------------------------------- |
| `conditions`  | Explicit `conditions` list                              |
| `platform`    | Explicit `platform` of `browser` or `node`              |
| `externals`   | Singleton binding policy, not the bundler external list |
| `target`      | Output target                                           |
| `subpath`     | Entry point resolved from the package `exports` map     |

Legacy `mainFields` are fixed by the versioned resolver policy: browser builds
use `["browser", "module", "main"]` and server builds use `["main", "module"]`.
Do not inherit implicit bundler defaults or ambient build-machine settings.

A package-boundary plugin must externalize every cross-package edge, including
subpaths, regardless of singleton membership. Its external set is derived from
verified package contents and the versioned policy, not just `externals`. Reject
undeclared edges instead of reading ambient node_modules. Keep dependency names
symbolic in output and bind exact versions in the release closure. Pin plugin,
resolver and CommonJS-adapter revisions in `builderIdentity`; the key and verified
tarball determine the build inputs, while content hashes identify output bytes.

### CommonJS conversion

ESM output alone is insufficient: bundling a CommonJS entry can expose only a
default export, and an external `require("react")` can survive as an unusable
runtime require. The builder must provide a versioned CommonJS-to-ESM adapter:

- Statically discover named exports and CommonJS re-exports from the selected
  package closure and emit an ESM facade with a default export bound to
  `module.exports` and explicit named bindings. Pin the analysis policy; reject
  a requested export the policy cannot establish with a typed diagnostic.
- Convert literal cross-package `require()` edges into static ESM imports of
  the external artifact's CommonJS-compatible default facade. Preserve default
  interop for ESM dependencies according to a fixed adapter policy. Do not leave
  a dynamic-require shim in either preset. Computed or conditional requires that
  cannot preserve synchronous semantics fail with a typed diagnostic; no host
  `require`, ambient resolution, or empty-module substitution is permitted.
- Replace `process.env.NODE_ENV` with `"production"` before branch analysis for
  both presets. This is a fixed property of `builderIdentity`, not an ambient
  environment input. A development variant requires a new identity.
- Validate imports by executing built fixtures in both target runtimes, not only
  inspecting export metadata. Require `react@19.1.0` named imports (`useState`,
  `createElement`) and default imports to work; require `react-dom@19.1.0` to
  import successfully with React external and no runtime require. Include an
  ESM dependency reached from CommonJS to prove default interop. Fixtures must
  share the same React instance within each runtime.

Implementing this adapter is explicit Phase 2 work. The existing bundler
extension supplies resolution hooks, not evidence that these semantics already
hold.

Resolution rules the builder must hold:

- When the package declares `exports`, `exports` selects the entry for the
  requested subpath. A subpath that `exports` does not declare is a typed
  failure, not a path guess.
- When the package declares no `exports`, apply the legacy fields. With
  `browser` in the condition set the legacy `browser` field also remaps
  package-internal paths, which is why `axios` produces a different closure
  under each set even when both sets select the same entry file.
- A condition set that selects no entry fails the build with a code naming the
  package, the subpath, and the condition set. It never falls back to the other
  condition set.
- The server condition set keeps `node` and omits `browser`. A package that
  resolves only under `browser` is a browser-only package, and its server
  artifact is a typed failure rather than a browser artifact reused.

Fixtures for this section, each pinned and each publishing an `sha512`
integrity value:

| Package            | What it proves                                                  |
| ------------------ | --------------------------------------------------------------- |
| `uuid@14.0.3`      | The `node` condition selects a different entry file.            |
| `axios@1.22.0`     | The legacy `browser` field removes the server HTTP adapter.     |
| `node-fetch@3.3.2` | Legacy field resolution still applies without an `exports` map. |

A fixture test must assert that the browser key and the server key differ,
that resolution follows the selected platform, and that the server artifact of
`axios` retains its HTTP adapter. `node-fetch` proves legacy entry selection;
its browser build then fails on unsupported Node builtins as specified below.
It is not a browser-success fixture.

## 4. Dependency graph and singleton rules

- **Artifact boundary.** One artifact covers one package, version, subpath,
  condition set and externals list, and its own intra-package files. It never
  inlines another npm package. Every cross-package import becomes an import-map
  reference to that package's own artifact, resolved against the project
  lockfile. This is the boundary the current graph builder already draws between
  `module` and `external` resolutions. Phase 2 must additionally classify every
  cross-package edge as external; the current graph walker alone does not
  enforce that package boundary. Keeping the boundary makes a package shared
  rather than duplicated per dependent.
- **Closure.** Resolve the full static import closure of the selected entry
  inside that boundary, under the same condition set, and build it into the
  artifact graph the store already publishes. The closure is resolved once per
  key, so an isomorphic package produces two closures.
- **Literal dynamic imports.** A dynamic import with a literal specifier is part
  of the closure and resolves like a static import. A computed specifier is a
  typed `non_literal_dynamic_import` failure in every mode, matching the
  current graph validator. No artifact can claim an unresolved closure.
- **Transitive diamonds.** Two dependents of the same package and version
  resolve to the same key, so the content-addressed store deduplicates them by
  construction. Two dependents that need different versions resolve to different
  keys and both versions ship, which is npm's own semantics. Keep package
  references symbolic in artifact bytes and bind them through release import-map
  scopes for each release-qualified artifact URL. The URL namespace includes
  the release closure identity, so identical stored bytes can have different
  dependency bindings in different releases without a scope collision. The
  release lock closure pins every transitive
  edge; one global bare-specifier map cannot represent a version diamond.
  Project-specific dependency bindings belong to that release closure, not to
  shared artifact bytes.
- **Peer dependencies and singletons.** A package in the project's singleton set
  is external in every artifact and resolves through the import map, so exactly
  one instance exists per page. `react` and `react-dom` are the only default
  members. In v2, `externals` means this singleton policy only; every other
  cross-package edge is also external under the package-boundary rule. Keep
  the set per project rather than hardcoded, so a future singleton needs no new
  enum value.
- **React identity.** React has one selected version and one artifact per subpath
  within each runtime closure. Browser and server maps may reference distinct
  condition-specific React URLs; hydration requires compatible versions and
  behavior, not identical cross-runtime URLs. Every consumer in one runtime
  must resolve React to that runtime's same singleton artifact. The current
  identical-URL rewrite convention must change with the new consumer.
- **Consumer-wins cross-project imports.** When one project imports another
  project's module, the consumer's singleton set and condition set select the
  artifacts, and the producer's pins select versions. A producer cannot force a
  second React instance into a consumer's page. Resolve singleton versions from
  the consumer, validate every producer peer range against them, and reject an
  incompatible range with a typed diagnostic rather than installing a second
  singleton or silently violating the peer contract.

## 5. Server-only and native packages

A package configured as a server external keeps host-runtime resolution and is
never built into a browser-shaped artifact. The server external package list is
already canonicalized per transform graph and already contributes to the
transform cache identity, so it is the correct exclusion point.

Under a browser condition set, a `node:` builtin import or a native `.node`
reference in the resolved closure is a hard build failure with a diagnosable
code. Do not shim and do not substitute an empty module: a silent shim turns a
build-time error into a runtime defect in a user's page.

## 6. Storage neutrality

The publication contract is already backend-neutral. A build writes assets by
content hash and publishes a graph naming a root content hash, a storage key,
and an asset list. Nothing in that contract names a cloud provider.

- **Hosted.** The object store behind the public asset route.
- **Local.** The local release-asset path writes the same graph to the local
  asset directory.
- **Self-hosted and air-gapped.** A filesystem store satisfies the same
  contract. Air-gapped use additionally needs the closure pre-built and
  imported, because the build-time registry fetch has no route. Keep the
  registry host configurable per origin key so a mirror can serve it.

## 7. Removing `esm.sh` from the serving path

`esm.sh` leaves the product in three steps.

1. It stops being a runtime fetch once immutable dependency consumption is on
   and the artifact exists. The store already serves the bytes.
2. It stops being a build upstream once the npm origin builder covers the
   requested key. Keep it as a cold-start fallback while the pre-warmed closure
   is incomplete.
3. It leaves the content security policy only after a measurement window in
   which no release emits an `esm.sh` URL and no renderer requests one.

Evidence for the final step is the absence of `esm.sh` in emitted import maps
and in renderer egress for a full window. The presence of a working first-party
path is not sufficient.

## Staged implementation tickets

Each stage is independently releasable and independently reversible. No stage
depends on a later stage being started. None is a multi-week unsliced epic.

1. **Versioned key.** Add v2 `conditions`, `platform` and `builderIdentity`
   contracts. Retain v1 reads and writes for current callers, with no row rewrite
   or URL change. v2 keys start missing, including browser keys. Rollback keeps
   callers on v1; do not drop the v2 schema while rows reference it.
2. **npm origin fetch.** Metadata reuse, tarball integrity and bounded extraction
   behind a new builder/origin configuration, with the current upstream still
   default. No consumer change. Rollback selects the old builder.
3. **First-party builder.** Implement condition resolution, CommonJS conversion,
   package-boundary externalization and graph publication for both presets.
   Include release closure bindings and scoped module URLs. Prove the fixtures
   before a consumer uses the output. Rollback selects the old builder; v1
   publications remain usable.
4. **Consumer and mode wiring.** Add the lookup/ensure client, renderer and
   release-publisher integration, and calls to `getDependencyArtifactModeForProject`.
   Implement `off` (no registry requests), `shadow` (lookup and record coverage
   without changing output), `prefer` (use a complete closure or the source path),
   and `require` (fail on a missing or invalid closure). The server requests
   `server-v1`, the browser `browser-v1`. Start in shadow only after stage 3 can
   publish both. Rollback is mode `off`, once this wiring exists.
5. **Pre-warm and promote.** Build common closures, including rebuilt v2 browser
   artifacts, measure misses and validate scoped singleton bindings. Enable
   `prefer`, then `require`, only for covered cohorts. Rollback is mode `off`;
   stopping warm jobs alone does not roll back serving.
6. **Serving-path removal.** Remove upstream fallback and then its CSP entry
   after the measurement window. Roll back by restoring the prior consumer
   mode and policy together. Preserve already published immutable assets.

These are proposed implementation slices, not claims that the gates are wired.
The existing hosted vendoring gate protects release-asset consumption; the
artifact mode helper is currently unused. Each slice must ship with its own
focused tests; stage 4 must demonstrate gate-off equivalence before promotion.

## Mapping to existing contracts

| Required change                                       | Owner                                                           | Already complete                           |
| ----------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------ |
| Condition set, platform and builder identity in a key | `veryfront-api` artifact key schema, `veryfront-code` contracts | Key hashing, unique index, migrations      |
| Server-condition request                              | `veryfront-code` server renderer rewrite path                   | Cohort/mode parser only; no runtime wiring |
| npm metadata                                          | `veryfront-api` dependency resolution                           | Fetch, cache, bound, preimage              |
| Tarball fetch and integrity                           | Artifact builder                                                | Single-host admission shape                |
| Entry resolution per condition                        | Artifact builder plus bundler extension                         | Bundler extension contract                 |
| Graph closure and publication                         | Artifact graph builder and release import-map publisher         | Bounded graph traversal and publication    |
| Policy gates                                          | Registry policy decision                                        | `allow`, `deny`, `too_young`               |
| Storage                                               | Content-addressed store                                         | Complete, unchanged                        |

## Decisions taken

- **Two artifacts per isomorphic package, never one.** One artifact for both
  condition sets is the current defect. The cost is one extra build per package
  subpath; the benefit is that neither runtime imports a module resolved for the
  other.
- **Configure the existing bundler instead of writing a resolver.** A
  first-party `exports` resolver is a large surface with a long tail of package
  shapes. The bundler already ships in the repository and already implements the
  resolution rules, so the first-party part of Phase 2 is the key, the fetch,
  the integrity check, CommonJS adaptation, boundary enforcement and publication.
  Entry selection reuses the resolver; conversion and consumer wiring are new work.
- **Build-time integrity instead of a trusted upstream.** Verifying
  `dist.integrity` at ingest is what makes a later upstream compromise unable to
  reach an existing project.

## Verification criteria

- A browser key and a server key for the same package, version and subpath hash
  differently, and each is claimable and publishable independently.
- Each fixture package resolves to its documented entry under each condition set,
  the server artifact of `axios` retains its HTTP adapter, and the browser build
  of `node-fetch` fails on unsupported Node builtins.
- React named and default imports execute under both presets, React-DOM imports
  without a runtime require shim, and singleton identity holds within each runtime.
- v1 URLs remain unchanged; v2 browser and server misses never reuse v1 rows.
- The new consumer has mode-specific tests, including no requests in `off`,
  unchanged output in `shadow`, and missing-closure failure in `require`.
- A tarball whose bytes do not match `dist.integrity` fails the build with a
  typed code and publishes nothing.
- A `node:` builtin or native reference in a browser-condition closure fails the
  build with a typed code.
- A publication whose builder identity does not match its claim is rejected.
- With every gate off, release-asset output is unchanged.
