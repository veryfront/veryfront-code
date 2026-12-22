# Phase 2 dependency artifacts: verified current state

Research for veryfront/veryfront-issue-inbox#5654, a Phase 2 child of #240. It
restarts #616 without its bot-triage thread. Verified against `veryfront-code`
at commit `9dbd41c0a` and the `veryfront-api` artifact registry on 2026-12-22.

The companion specification is `issue-5654-prd.md`.

## What is already built

The delivery half of the vendoring pipeline exists and is documented in
[src/release-assets/README.md](../src/release-assets/README.md).

- A content-addressed asset store with public `/_vf/assets/{sha256}.{js|css}`
  URLs and a strict manifest parser.
- A release manifest `dependencyMode` of `source` or `immutable`. Only
  `immutable` entries are eligible for import-map substitution.
- A hosted dependency vendoring gate,
  `VERYFRONT_RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING`, default off. Gate on
  selects immutable mode and requires a registered
  `ReleaseAssetHttpDependencyVendor`, or the build fails with
  `release-dependency-vendor-missing` before it starts. This is the work of
  #614, already merged.
- A strict artifact graph builder,
  [dependency-artifact-builder.ts](../src/release-assets/dependency-artifact-builder.ts)
  and
  [dependency-artifact-graph.ts](../src/release-assets/dependency-artifact-graph.ts),
  with shared byte, module, depth and time limits. An incomplete graph, an
  unsupported reference, or a limit violation stops publication, so a partial
  graph is never published.
- A deterministic project cohort and mode parser intended for artifact consumption in
  [dependency-artifact-mode.ts](../src/release-assets/dependency-artifact-mode.ts),
  with modes `off`, `shadow`, `prefer` and `require`. This is not a wired
  consumption path: `getDependencyArtifactModeForProject()` has no caller in
  `src/` or `cli/` outside its module and tests. Neither tree contains a
  lookup/ensure endpoint client. Consumer wiring and rollback behavior are new
  Phase 2 work.
- An artifact registry in `veryfront-api` with a build lease, an attempt count,
  a policy decision, a published graph, and refcounted assets. Its REST surface
  is `POST /dependency-artifacts/lookup`, `POST /dependency-artifacts/ensure`,
  a per-attempt asset `PUT`, and a per-attempt result `POST`. Lookup is
  deliberately read-only: queue and claim orchestration is not linked in yet.
- npm version metadata retrieval with a Redis cache, a response size bound, and
  a published declaration preimage, used by the Phase 0 exact-pinning path.

What does not exist is the build itself. `esm.sh` still chooses and transforms
the upstream module.

## Artifact identity today

Two shapes describe the same artifact.

The renderer shape is `DependencyArtifactIdentity` in
[dependency-artifact-contracts.ts](../src/release-assets/dependency-artifact-contracts.ts):
`origin_key`, `package_name`, `exact_version`, `subpath`, `target`, and a
`profile` enum of `standard-v1`, `react-v1` or `react-dom-v1`.

The registry shape hashes `originKey`, `packageName`, `exactVersion`, `subpath`,
`target`, a sorted `externals` array, and an `ingestProfileRevision` integer,
under the prefix `dependency-artifact-key:v1`. The key hash carries a unique
index, so the key is the artifact.

The `profile` enum is an externalization policy, not an export condition.
`profileExternals()` maps `react-v1` to no externals, `react-dom-v1` to
`react`, and `standard-v1` to `react` and `react-dom`. It encodes the React
singleton rule and nothing else. The registry's `externals` array is the same
information, generalized.

No component of either shape names the export conditions the artifact was built
for.

## Both rewrite paths use the same upstream URL shape

`dependencyArtifactUpstreamUrl()` composes an `esm.sh` URL through
`buildEsmShUrl()` in
[url-builder.ts](../src/transforms/import-rewriter/url-builder.ts). The builder
admits only `https` requests to the `esm.sh` host on the default port without
credentials, for the first request, every redirect, and every nested import. A
denied host fails with `upstream_host_denied`.

[ssr-adapter.ts](../src/transforms/import-rewriter/ssr-adapter.ts) rewrites bare
specifiers for the server renderer to the same
`https://esm.sh/{pkg}?external=react&target=es2022` form the browser path emits.
The url builder states that identical URLs across SSR and browser are required
for hydration parity. The revised design requires singleton identity within each
runtime, rather than identical browser and server URLs. The URL shape does not
express a runtime-specific condition set. It does not
prove that registry artifacts are currently served to the renderer; that
consumption path has not been wired.

## The identity defect

A single key for both runtimes is correct only when the package resolves to the
same module under browser and server conditions. Registry metadata shows that
common packages do not.

Reproduced against `registry.npmjs.org` on 2026-12-22, reading the version
document for each package:

| Package            | Evidence                                                                                                                                                                                              |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `uuid@14.0.3`      | `exports["."]` is `{ "node": { "default": "./dist-node/index.js" }, "default": "./dist/index.js" }`. The `node` condition selects a different file.                                                   |
| `axios@1.22.0`     | Declares a `browser` condition, and a legacy `browser` field that remaps `./lib/adapters/http.js` to `./lib/helpers/null.js` and `./lib/platform/node/index.js` to `./lib/platform/browser/index.js`. |
| `node-fetch@3.3.2` | Declares no `exports` map, so legacy field resolution still applies.                                                                                                                                  |

Each package publishes an `sha512` subresource integrity value in `dist`.

Reproduce with:

```sh
curl -s https://registry.npmjs.org/axios/1.22.0 \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const m=JSON.parse(s);console.log(JSON.stringify({exports:m.exports["."],browser:m.browser,integrity:m.dist.integrity},null,1))})'
```

For all three packages the current key
`(originKey, packageName, exactVersion, subpath, target, externals, ingestProfileRevision)`
is byte-identical for the browser and the server. If both consumers use this
key, the first build to claim it wins and the other
runtime can receive an artifact resolved for the wrong conditions. For `axios`,
a browser-resolved closure replaces the HTTP adapter with a null module; using
that closure on the server would lose the HTTP adapter. This is the failure
class to prevent before registry consumption is enabled, not a verified live
staging failure.

The defect is in identity, not in the graph walker or the store. An artifact
that is correct for one condition set is a correct artifact. The key must record
which condition set that was.

Source reproduction of the wiring gap:

```sh
rg -n 'getDependencyArtifactModeForProject|dependency-artifacts/(lookup|ensure)' src cli
```

Only the mode module and its tests match. The existing graph validator also
rejects computed dynamic imports as `non_literal_dynamic_import` regardless of
mode; the specification preserves this behavior.

The review of the initial specification additionally reproduced two gaps with
esbuild 0.25.0: an ESM bundle of `react@19.1.0` exposed only a default export,
and `react-dom@19.1.0` with React external failed on dynamic require. Those
results demonstrate why resolution options alone are insufficient. The revised
specification requires a CommonJS facade and external-require conversion, with
runtime fixtures under both presets; this research ships no adapter.

## Secondary gaps

- **No tarball path.** `origin_key` is already `npm:public`, but the fetch goes
  to `esm.sh`. Nothing retrieves `dist.tarball`.
- **No integrity binding.** The content hash is self-consistent: it proves the
  store returns the bytes the builder uploaded. Nothing binds those bytes to a
  registry-published integrity value, so an upstream compromise at build time is
  not detectable after the fact.
- **No builder identity.** `ingestProfileRevision` is the right hook, but
  nothing derives it from the builder, so a builder behavior change can silently
  reuse an existing key.
- **No resolution code.** Veryfront implements no `exports` resolution at all.
  `esm.sh` does it.

## What the gate was waiting for

The issue gates the research on #614 and #615. The 20 December decision record
kept that gate and named its reversal cost as none.

- #614 is implemented and merged. The hosted vendoring gate, its typed
  missing-capability failure, its metrics, and its rollout documentation are in
  `src/release-assets/README.md`. Its staging and production ramp is tracked in
  #5798.
- #615 is a production rollout owned by a maintainer, with no scheduled date.

Neither outcome changes the four questions this research answers. A rollout
percentage does not change how a package entry is resolved per condition, how a
tarball's integrity is verified, or where a singleton is externalized. Holding a
design document behind a production ramp is what left #616 with 110 comments and
no deliverable.

## References

- https://github.com/veryfront/veryfront-issue-inbox/issues/5654
- https://github.com/veryfront/veryfront-issue-inbox/issues/240
- https://github.com/veryfront/veryfront-issue-inbox/issues/616
- https://github.com/veryfront/veryfront-issue-inbox/issues/614
- https://github.com/veryfront/veryfront-issue-inbox/issues/615
