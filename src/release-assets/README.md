# Release asset manifest reference

The release-assets module turns an immutable release file set into
content-addressed JavaScript and CSS assets plus a versioned manifest. Production
HTML, hydration, module serving, rendering caches, and the asset proxy consume
that manifest without changing the existing JIT authorization boundary.

```text
release files -> build + upload -> validated manifest -> HTML/module consumers
```

## Core contracts

### Manifest trust boundary

Treat every manifest body as untrusted input. `parseReleaseAssetManifest()`:

- accepts only the exact v2 object shape;
- validates canonical identifiers, paths, timestamps, hashes, content types,
  sizes, route references, and collection limits;
- does not execute accessors or propagate validation exceptions;
- returns a detached, deeply frozen snapshot with null-prototype records; and
- returns `null` for any invalid body.

Producers validate their assembled manifest through the same parser before the
PUT request. Consumers must use a parsed manifest or another trusted
`ReleaseAssetManifest`; they must not cast arbitrary API JSON to that type.

Manifest v2 makes every CSS entry provenance-complete: `styleProfileHash` is a
required lowercase SHA-256 digest and `cssPipelineIdentity` is the exact bounded
compiler/optimizer identity captured for that compilation. V1 manifests are
rejected rather than upgraded because those identities cannot be reconstructed
reliably from legacy output.

Every v2 manifest also declares `dependencyMode`. `"source"` means the built
module closure may retain HTTP imports, so its dependency map is not an
authoritative immutable closure and is never eligible for URL substitution.
`"immutable"` means every dependency entry names an uploaded,
content-addressed asset and the published module closure contains no source HTTP
imports. HTML import maps and module rewrites consume only immutable dependency
entries; fragment variants remain distinct and keep their original fragment on
the rewritten asset URL.

### Content identity

An uploaded asset is identified by both its lowercase SHA-256 hash and its
allowlisted content type. JavaScript and CSS with equal bytes are separate
content identities and are each acknowledged independently. Public URLs use:

```text
/_vf/assets/{64-lowercase-hex}.{js|css}
```

`releaseAssetUrl()` rejects malformed hashes and unsupported extensions.

A browser module can import a project JSON file with
`import data from "./data.json" with { type: "json" };`. The manifest keeps
the `.json` source path. The release builder emits a JavaScript module with
a default export and removes the JSON attribute from imports of that asset.
A file imported only by server code stays out of the browser manifest.

### Build acknowledgement

`runReleaseAssetBuild()` fails closed when:

- the build-start response is malformed or carries an unsafe manifest version;
- release paths, source sizes, graph sizes, or dependency identities violate a
  declared boundary;
- an upload is not acknowledged as stored or already present; or
- the final PUT does not acknowledge `ready` for the expected manifest version.

Transform, dependency, route-closure, and CSS coverage failures are bounded
diagnostics, but they never produce a manifest. The executor proves complete
coverage before its first upload, then accepts only a `ready` acknowledgement
for the exact manifest version. This prevents an incomplete build from leaving
unreferenced immutable assets or silently delegating selected entries to JIT.

The manifest lists every uploaded file. A dependency file that no import
specifier names, such as a framework module imported only by another one, is
listed under its `__dependencies__/` path. The API refuses files of a protected
release that its manifest doesn't list.

For a single-route chat release, the HTML shell preloads the dependency list
when the route has browser modules and the import map resolves `veryfront/chat`
to its immutable release asset. It skips these extra hints above 512 distinct
files or 4 MiB. Multi-route releases keep route-only hints because dependencies
are shared across routes. Preview and Studio embeds use the live module server.

Before uploading, the executor asks the optional `lookupReleaseAssets()` client
method which hashes the project's latest published release already includes, and
uploads only the others. The lookup only saves uploads: if it fails, every asset
is uploaded, and if the API refuses the manifest with a 400 after a skip, the skipped
assets are uploaded and the same manifest is put once more.

### JIT fallback is not an authorization fallback

When a manifest is unavailable, timed out, not ready, or invalid, readers return `null`. Callers then use the existing release-scoped JIT
module path. This availability fallback does not bypass authentication,
project scoping, or release scoping.

Manifest fetchers are registered per release ID. Cache entries and in-flight
requests are tied to the current fetcher owner, use collision-free tuple keys,
time out after 10 seconds, and are aborted when ownership or cache generation
changes. A release without its own registered fetcher returns `null` and uses
the existing release-scoped JIT path.

## Feature flags

Both flags are host deployment settings and default to off. Each is on only
when set to exactly `1`.

| Constant                                             | Environment variable                                  | Effect                                                                             |
| ---------------------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `RELEASE_ASSET_DEPENDENCY_IMPORT_MAP_ENV_FLAG`       | `VERYFRONT_RELEASE_ASSET_DEPENDENCY_IMPORT_MAP`       | Enables immutable dependency consumption and requests local dependency generation. |
| `RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_ENV_FLAG` | `VERYFRONT_RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING` | Makes hosted release asset builds use immutable dependency mode.                   |

Dependency rewrites require an available manifest body with
`dependencyMode: "immutable"`. Source-mode or missing dependency entries preserve
the verified source/JIT URL and prevent an unsafe immutable module response
cache entry.

The dependency import-map flag is a consumer and local-build setting; it does
not select a hosted build mode. Hosted builders pass `dependencyMode`
explicitly. Source mode
forbids a vendor argument. Immutable mode requires an explicitly composed,
policy-enforced `ReleaseAssetHttpDependencyVendor` implementation before the
build begins. That implementation belongs in an extension; the framework does
not silently select the legacy HTTP cache because it is not an adequate
network-policy boundary.

## Hosted dependency vendoring rollout

Hosted release builds run through `runHostedReleaseAssetBuild()` in
`hosted-dependency-vendoring.ts`, which picks the dependency mode from
`VERYFRONT_RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING`. This gate is independent
of `VERYFRONT_RELEASE_ASSET_DEPENDENCY_IMPORT_MAP` and of dependency pinning.

Two optional settings limit the gate to some projects while it is ramped:

- `VERYFRONT_RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_ROLLOUT_PERCENT`: share of
  projects, chosen by a stable hash of the project ID. Unset covers every
  project; a malformed value covers none.
- `VERYFRONT_RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_PROJECTS`: comma-separated
  project IDs that are covered at any percentage.

Neither has an effect while the gate is off.

- **Gate off (default), or project not covered:** source mode. No vendor is resolved or passed, and the
  build output is the same as a direct source-mode `runReleaseAssetBuild()`.
- **Gate on and project covered:** immutable mode. The vendor is the implementation registered
  under the `ReleaseAssetHttpDependencyVendor` extension contract
  (`RELEASE_ASSET_DEPENDENCY_VENDOR_CONTRACT`). If none is registered, the build
  fails with the typed `release-dependency-vendor-missing` error before it
  begins: nothing is uploaded and no manifest is written. If the immutable
  build fails before it publishes anything, for example because a library
  cannot be vendored, the same build runs again in source mode. A manifest is
  either fully immutable or fully source, so a partial dependency graph is
  never published.

The hosted server registers the `hosted-release-dependency-vendor` built-in
in `src/server/runtime-extensions.ts`. Local servers and local CLI proxies
omit it. Its provider, `vendorHostedHttpImports` in
`dependency-artifact-builder.ts`, uses the strict artifact graph builder.
Only HTTPS requests to `esm.sh` on the default port without credentials are
allowed, including redirects and nested imports. One build downloads each URL
once and reuses that source in every later call, so a different upstream answer
mid-build cannot give one library two versions. That source cache is limited in
size; a library that doesn't fit is downloaded again. Bare React imports resolve
to the release's React URLs. Each call shares the builder's byte, module,
depth and time limits across its roots, and downloads up to 16 modules at a
time. The trailing source map comment that `esm.sh` adds is dropped. A denied
request, incomplete graph, unsupported reference or limit violation stops the
immutable build. Known unsupported cases are import cycles and dynamic imports
of a computed path.

### Cycles and unsupported dependency graphs

Static JavaScript import cycles are bundled with the registered bundler into
shared ESM chunks before content addressing. The bundler reads only the fetched,
validated graph, with no network or filesystem resolution. Each strongly connected
component is bundled with every member as an entry. Imports leaving a component
retain their canonical assets, so shared state and module identities are stable
across separate vendor calls and different root sets. Root URLs retain their
manifest keys; generated chunks use their immutable asset URLs. Sorted input
identities make output independent of discovery order. Acyclic graphs retain
their existing output.

The original host, module, depth and input byte limits still apply. The deadline
also covers bundling, with cancellation passed to the bundler. Emitted assets
and their aggregate size must satisfy the byte limits. If bundling still emits
a cyclic chunk graph, publication fails with `graph_cycle`.

| Unsupported graph                                          | Reason                                                                                      | Examples from the package survey                                           |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Computed dynamic imports                                   | `non_literal_dynamic_import`: the closure cannot be enumerated without running library code | `react-router-dom`, `mapbox-gl`, `pdfjs-dist`, `react-pdf`, `react-player` |
| More than 1,024 fetched modules                            | `graph_module_limit`: the bounded module budget is unchanged                                | `antd`, `react-syntax-highlighter`                                         |
| Worker, module-relative file or auxiliary asset references | `unsupported_asset_reference`: those assets are outside the JavaScript/CSS module contract  | `@react-pdf/renderer`, `monaco-editor`                                     |
| Cycles involving CSS                                       | `unsupported_asset_reference`: cycle bundling accepts JavaScript only                       | CSS import cycles                                                          |

These are graph restrictions, not a package denylist. Package versions and
entry points can change which restriction applies.

Before turning the gate on, deploy the provider to hosted builders and set
`VERYFRONT_RELEASE_ASSET_DEPENDENCY_IMPORT_MAP=1` on serving renderers so
they read the immutable dependency entries.

Rollback: unset the gate. New releases build in source mode again. Manifests
already built in immutable mode stay valid; turning off the import-map flag
makes renderers keep source URLs for them too.

Metrics, labelled with `dependency_mode`, `outcome` and, on failure,
`failure_code` (`release-dependency-vendor-missing`,
`release-asset-build-failed` or `release-asset-build-error`):

| Instrument                                  | Records                                    |
| ------------------------------------------- | ------------------------------------------ |
| `<prefix>.release_asset.builds`             | One count per build attempt                |
| `<prefix>.release_asset.build.duration`     | Build duration in milliseconds             |
| `<prefix>.release_asset.build.dependencies` | Dependency entries in a published manifest |

A release that fell back to source mode counts twice: an `immutable` `fallback`
and then the `source` outcome. `failure` always means that the release build failed. The build server also logs the reason.

The staging and production ramp is tracked separately in
veryfront/veryfront-issue-inbox#5798.

## JSON module rollout

Manifest v2 readers accept `.json` source keys for JavaScript assets. This
reader support does not cause builders to publish additional files.

Deploy reader support to all serving runtimes before enabling builders to
emit JSON module entries. The API manifest schema already accepts these keys.
After a JSON-bearing release exists, keep reader support when rolling back:
reverting only builder emission is safe, but an older reader rejects the
entire manifest. Existing releases without JSON entries remain compatible.

## Manifest limits

`RELEASE_ASSET_MANIFEST_LIMITS` is the single producer-and-consumer source for
these v2 bounds.

| Field                     |            Limit |
| ------------------------- | ---------------: |
| Identifier length         |   256 characters |
| Builder version length    |   128 characters |
| Manifest key length       | 2,048 characters |
| Style profile hash length |    64 characters |
| CSS pipeline identity     | 2,048 characters |
| Coverage failure length   | 4,096 characters |
| Module entries            |           20,000 |
| Dependency entries        |           10,000 |
| Dependency specifiers     |           40,000 |
| CSS entries               |                1 |
| Route entries             |           20,000 |
| Modules per route         |           20,000 |
| CSS hashes per route      |                1 |
| Coverage failures         |           20,000 |
| Total route references    |          200,000 |
| Bytes per asset           |           10 MiB |
| Pending asset bytes       |          256 MiB |

The build executor also caps the release file list, total source bytes, pending
asset bytes, dependency traversal depth, CSS candidates, and upload
concurrency. Exceeding a structural build boundary produces an explicit failed
build rather than silent truncation. Diagnostic overflow uses a stable bounded
marker so failed-build diagnostics remain deterministic without unbounded
memory or error payloads.

## Public API

Import the supported surface from `veryfront/internal/release-assets`.

| Area        | Main exports                                                                               |
| ----------- | ------------------------------------------------------------------------------------------ |
| Schema      | strict manifest/ready-envelope parsers, immutable capability guard, and manifest types     |
| Cache       | release-scoped fetcher registration, sync and async ready-manifest readers, cache clearing |
| Consumption | module URL normalization and manifest route preload resolution                             |
| Constants   | schema version, limits, paths, flags, content types, size and version-query constants      |

The hosted build executor and CSS compiler are internal composition surfaces,
not exports of `veryfront/internal/release-assets`. Runtime code imports their exact
internal modules and supplies required extension capabilities explicitly. This
keeps the public release-assets dependency graph free of third-party packages.

The synchronous reader is non-blocking: a cold miss schedules a fetch and
returns `null`. Use `getReadyManifestForRenderAsync()` when one render must use a
single manifest snapshot across import maps, preload hints, CSS, and hydration.

## Internal map

| File                    | Responsibility                                                    |
| ----------------------- | ----------------------------------------------------------------- |
| `manifest-schema.ts`    | v2 schema, dependency-free parser, immutable snapshot             |
| `manifest-cache.ts`     | release/owner-scoped cache, in-flight deduplication, cancellation |
| `build-executor.ts`     | release materialization, transform graph, uploads, manifest PUT   |
| `css-compile.ts`        | bounded production CSS compilation                                |
| `html-consumption.ts`   | hashed module and route preload resolution                        |
| `module-consumption.ts` | cache-root-authorized, size-bounded dependency import rewrites    |
| `client-module-map.ts`  | safe hydration module map construction                            |
| `constants.ts`          | shared identity, flag, content, and limit contracts               |

## Verification

Run the module checks with:

```sh
deno fmt --check src/release-assets
deno lint src/release-assets
deno check src/release-assets/*.ts
deno test -A src/release-assets
```

Changes to manifest semantics also require the direct consumer suites under
`src/build`, `src/cache`, `src/html`, `src/modules/server`, `src/platform`,
`src/proxy`, `src/rendering`, and `src/server`.
