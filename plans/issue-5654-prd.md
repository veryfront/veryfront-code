# Phase 2 dependency artifacts: specification

Specification for veryfront/veryfront-issue-inbox#5654. It defines the smallest
first-party npm-to-ESM build contract that lets the browser and the server
renderer consume correct immutable artifacts. Evidence and verified current
state are in `issue-5654-research.md`.

Everything below is a design contract, not shipped behavior. Do not cite it as
current behavior in guides, command help, or architecture pages.

## Problem

One artifact key serves both the browser and the server renderer, and no
component of that key records the export conditions the artifact was built for.
A browser-conditioned artifact is therefore served to the server renderer, which
crashes for any package whose browser entry is invalid on the server.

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
| `externals`       | Sorted, deduplicated package names left unbundled.          | Existing |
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
  resolver policy: legacy `mainFields`, output format, bundler plugins and all
  other byte-affecting defaults. These settings are fixed for one identity; a
  change requires a new identity.
- Keep `externals` and `conditions` separate. Externalization is a singleton
  policy and conditions are an entry-selection input. Collapsing them into one
  enum is what produced the current defect.
- Retire the three-value `profile` enum in `veryfront-code` and pass the
  registry's explicit `externals` and `conditions` instead, so exactly one
  identity contract exists across the renderer and the registry.

Migration: every row published before `conditions` exists was built from the
browser-conditioned upstream. Treat those rows as `browser-v1` by bumping the
builder identity, not by rewriting them, so no published asset URL moves.
Server-condition artifacts are then `missing` rather than wrong, and the
existing `missing` lookup status already routes a miss to the source path.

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
`module` fallbacks. The build contract is therefore a mapping from the artifact
key onto options the contract already accepts, not new resolution code.

| Key component | Bundler option                                      |
| ------------- | --------------------------------------------------- |
| `conditions`  | Explicit `conditions` list                          |
| `platform`    | Explicit `platform` of `browser` or `node`          |
| `externals`   | External package list                               |
| `target`      | Output target                                       |
| `subpath`     | Entry point resolved from the package `exports` map |

Legacy `mainFields` are fixed by the versioned resolver policy: browser builds
use `["browser", "module", "main"]` and server builds use `["main", "module"]`.
Do not inherit implicit bundler defaults or ambient build-machine settings.

Because the mapping is total, the key records every input that can change the
output bytes. That is what makes the key sufficient for a content-addressed
store: two builds that agree on the key must agree on the bundler options.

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
  typed failure in `require` mode, because the artifact cannot claim a complete
  closure it did not resolve.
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
  members, which is what the current `externals` values already express. Keep
  the set per project rather than hardcoded, so a future singleton needs no new
  enum value.
- **React identity.** Externalizing React is what keeps browser and server
  artifacts interchangeable for the singleton while their own bytes differ. The
  import map entry for React must stay byte-identical across both artifacts,
  which the existing React URL resolution already guarantees.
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

1. **Condition set in the key.** Add `conditions`, `platform` and `builderIdentity` to the
   artifact key, with a migration and a builder identity bump. Additive: every
   caller still passes the browser set, so no artifact changes. Rollback is a
   revert, because no row is rewritten.
2. **Server-condition lookup.** The server renderer requests the `server-v1`
   key. Ship it in `shadow` mode first, so a miss records the coverage gap
   without changing a render. Rollback is the existing mode setting.
3. **npm origin fetch.** Metadata reuse, tarball fetch, integrity verification,
   and bounded extraction behind a new origin key, with `esm.sh` still the
   default upstream. No user-visible behavior. Rollback is the origin key.
4. **First-party build.** Resolve the entry for the condition set, build with
   the existing bundler extension, and publish the graph. One target, one
   externalization convention. Add release lock closure bindings and scoped
   module URLs for cross-package imports. Rollback is the hosted vendoring gate.
5. **Pre-warm.** Build the closure of the install registries and the most
   requested packages, so a common dependency's first import is a store hit.
   Rollback is stopping the warm job.
6. **Serving-path removal.** Promote the first-party path ahead of `esm.sh`,
   then drop `esm.sh` from the content security policy after the measurement
   window. Rollback restores the policy entry.

Stages 1 and 3 carry no user-visible behavior. Stages 2, 4 and 6 ride the
existing default-off gates and the deterministic project cohort, so each
rollback is a configuration change rather than a revert.

## Mapping to existing contracts

| Required change                                       | Owner                                                           | Already complete                        |
| ----------------------------------------------------- | --------------------------------------------------------------- | --------------------------------------- |
| Condition set, platform and builder identity in a key | `veryfront-api` artifact key schema, `veryfront-code` contracts | Key hashing, unique index, migrations   |
| Server-condition request                              | `veryfront-code` server renderer rewrite path                   | Deterministic cohort and modes          |
| npm metadata                                          | `veryfront-api` dependency resolution                           | Fetch, cache, bound, preimage           |
| Tarball fetch and integrity                           | Artifact builder                                                | Single-host admission shape             |
| Entry resolution per condition                        | Artifact builder plus bundler extension                         | Bundler extension contract              |
| Graph closure and publication                         | Artifact graph builder and release import-map publisher         | Bounded graph traversal and publication |
| Policy gates                                          | Registry policy decision                                        | `allow`, `deny`, `too_young`            |
| Storage                                               | Content-addressed store                                         | Complete, unchanged                     |

## Decisions taken

- **Two artifacts per isomorphic package, never one.** One artifact for both
  condition sets is the current defect. The cost is one extra build per package
  subpath; the benefit is that neither runtime imports a module resolved for the
  other.
- **Configure the existing bundler instead of writing a resolver.** A
  first-party `exports` resolver is a large surface with a long tail of package
  shapes. The bundler already ships in the repository and already implements the
  resolution rules, so the first-party part of Phase 2 is the key, the fetch,
  the integrity check, and the publication, not the resolution algorithm.
- **Build-time integrity instead of a trusted upstream.** Verifying
  `dist.integrity` at ingest is what makes a later upstream compromise unable to
  reach an existing project.

## Verification criteria

- A browser key and a server key for the same package, version and subpath hash
  differently, and each is claimable and publishable independently.
- Each fixture package resolves to its documented entry under each condition set,
  the server artifact of `axios` retains its HTTP adapter, and the browser build
  of `node-fetch` fails on unsupported Node builtins.
- A tarball whose bytes do not match `dist.integrity` fails the build with a
  typed code and publishes nothing.
- A `node:` builtin or native reference in a browser-condition closure fails the
  build with a typed code.
- A publication whose builder identity does not match its claim is rejected.
- With every gate off, release-asset output is unchanged.
