# Mandatory quality gates

Veryfront uses exactly three mandatory quality gates. Each gate has a stable
check name, fails closed when an expected dependency does not succeed, and
protects a distinct delivery boundary.

## 1. Merge correctness

`quality gate (merge)` requires source checks, unit tests, the existing
eight-shard coverage dependency with its 80 percent floor, integration tests,
the full Node and Bun runtime suites, binary end-to-end tests, and RSC browser
end-to-end tests to succeed for pull requests, merge queue runs, and main
pushes. It also requires two further checks:

- `qlty check` runs the linters pinned in [.qlty/qlty.toml](../.qlty/qlty.toml)
  on pull requests and merge queue runs. It fails only on issues in lines the
  change adds or edits, compared with the `main` commit the pull request was
  merged into for the run or the queue's base commit, so findings already on
  `main` never block a merge. The job is read-only and needs no secrets.
  Manually dispatched runs have no base commit, so the gate ignores its skipped
  result there.
- `merged coverage gate` requires the merged coverage report: the unit coverage
  shards, native executor coverage, integration client coverage and the
  current-source coverage producers, merged into one LCOV file after each
  current-source receipt is checked against this run and attempt. It is
  mandatory for merge queue runs, main pushes, manually dispatched runs, and
  trusted pull requests. The current-source producers skip fork and Dependabot
  pull requests, so the gate ignores the skipped report there.

A failed, skipped, or cancelled dependency fails the aggregate check, except for
the two skips above. Fork pull requests still skip other protected dependency
jobs and therefore fail this aggregate gate closed. Codecov reporting remains
advisory.

A main push whose exact commit already passed a green merge queue run of this
workflow, with that run's artifacts still available, inherits the test results
from that run instead of re-running them. Both gates accept a skipped test
dependency only in that case. The merged coverage report is rebuilt from the
merge queue run's coverage and blocks staging dispatch. RC publication runs
alongside it and publishes the tested npm artifact. Without such a run, main
runs the full pipeline. Evidence:
[tested merge-queue run contract](../tests/integration/ci/tested-merge-queue-run-workflow.test.ts).

The active merge queue ruleset gives required checks at least 70 minutes to
report a conclusion. This covers the longest configured dependency path: 60
minutes for binary end-to-end tests and 2 minutes for the aggregate merge gate,
plus 8 minutes of runner scheduling headroom. The sequential coverage path has
a 34-minute maximum.

Evidence: [CI workflow](workflows/cicd.yml) and
[merge gate contract](../tests/integration/ci/merge-quality-gate-workflow.test.ts).

## 2. Same-build artifact compatibility

`quality gate (artifact)` builds and packs one SHA-addressed npm artifact. Its
manifest records package versions and SHA-256 digests. Clean-room npm install
smoke tests and the Deno, Node, and Bun critical-flow lanes consume that same
artifact, and release jobs publish its verified tarballs directly. Veryfront
retains the canonical artifact for 30 days so production approval can publish
the exact tested package set.

For pull requests and merge queue runs, `quality gate (artifact)` is a separate
stable required check from `quality gate (merge)`. Runtime compatibility lanes
are aggregated only by the artifact gate, so `quality-gate-merge` does not
duplicate them. The workflow exposes both stable check names for repository
rules to require.

Evidence: [artifact implementation](../scripts/ci/npm-compatibility-artifact.ts),
[artifact contract](../tests/integration/ci/npm-compatibility-artifact.test.ts),
and [workflow contract](../tests/integration/ci/npm-compatibility-artifact-workflow.test.ts).

## 3. Registry release integrity

`quality gate (registry)` verifies the exact published package versions,
commit identity, npm provenance, configured registry, and clean-room package
behavior. Retries are bounded to registry propagation. Release dispatches run
only after this gate succeeds, so a failed registry check prevents every
downstream deployment dispatch. Validation runs as Linux AMD64 in a fresh,
read-only container built from a digest-pinned Node image and a
checksum-verified Deno archive. The image build uses an empty temporary context.
Runtime access is limited to a read-only source checkout, excluding `.git` and
`node_modules`, an anonymous `/registry` volume, a bounded `/tmp` tmpfs, npm
access through isolated bridge egress, and the exact release metadata
environment. Docker's default private PID namespace remains in effect. The
host does not execute repository scripts or local actions, and the container
is removed before the final registry-job steps create the scoped
release token. Validation is independent of whether the release published a
reused merge-queue artifact or a full-pipeline artifact: it reads only the
public registry and the checked-out source.

RC validation also binds a restored npm cache at `/registry/npm-cache`. Before
`main` saves it, a network-less container prunes it to third-party registry
tarballs (see [the prune](../scripts/ci/prune-npm-cache.ts)). Packuments,
first-party packages and everything else are dropped, so npm always fetches
packuments fresh and checks every cached tarball against them; a corrupted
tarball is downloaded again. The key is exactly the OS and `deno.lock`. Stable
validation does not use the cache.

Release-asset validation pins first-party dependencies to the exact release
URLs. During both installs a loopback registry returns 404 for every
`@veryfront` lookup. This rejects registry fallback while letting npm finish
speculative metadata requests without DNS failure backoff.

Evidence: [registry verification](../scripts/ci/registry-release-integrity.ts),
[registry smoke](../scripts/ci/registry-release-smoke.sh), and
[release ordering contract](../tests/integration/ci/registry-release-workflow.test.ts).

## Supporting signals

CodeQL and issue or pull request metrics remain useful supporting signals. They
help maintainers find risk, security findings, and process trends, but they are
not additional mandatory quality gates.

- CodeQL continues to report security and quality findings in its dedicated
  workflow.
- Issue and pull request metrics inform maintenance and process improvements.

CodeQL can analyze on the public pool with a read-only token while its existing
hosted `Analyze` check uploads the SARIF results. The pool workflow is pinned to
`main`; results are transferred only within the same workflow run, using the
artifact identity from the successful producer attempt even when only the
upload job is retried.
Failed analysis, missing artifacts and failed uploads fail the check, subject
to the existing exception for a provably obsolete merge-queue ref.

Keep `CI_CODEQL_PUBLIC` unset until the workflow change has merged. With
`CI_RUNNER_PUBLIC=veryfront-public`, run a main-only canary using
`gh workflow run codeql.yml --ref main -f public_pool=true`. Confirm the scan
uses the public runner and the hosted upload succeeds, then enable the route
with `gh variable set CI_CODEQL_PUBLIC --body enabled`. Removing that variable
restores hosted analysis. Fork and Dependabot runner restrictions remain in
place, and other pool jobs retain their existing routing.

## Observed baseline and estimated savings

The successful baseline pull request run
[`32780918864`](https://github.com/veryfront/veryfront-code/actions/runs/32780918864)
had 12 minutes 17 seconds of active CI wall time. Its 29 non-skipped jobs used
74.9 observed runner-minutes, and `tests (node)` used 12 minutes 2 seconds.

npm-build reuse: the [npm-compatibility-artifact job](workflows/cicd.yml)
builds the npm output once per commit, and every consumer job downloads the
built artifact instead of rebuilding it. The
[workflow contract test](../tests/integration/ci/npm-compatibility-artifact-workflow.test.ts)
pins the single-build invariant and the download ordering in each consumer.

## Main release runner budget

Main pushes reuse the authoritative tested merge-queue run only for the same
commit and available artifacts. On RC reuse, npm publication accepts the skipped
local correctness jobs and starts alongside the fresh merged coverage report.
Separate reuse coverage jobs keep that report outside the publisher's
dependency path. The parallel path requires both reuse and an RC version.
Stable reuse keeps the original merged coverage job, with coverage from the
tested queue run. Both coverage paths share the same steps. Fallback runs still
wait for every correctness dependency and the merged coverage report before
publishing.

The `merged coverage gate` job checks the selected merged coverage report on
every trusted run, including main pushes. Stable publication still waits for
the original merged coverage job. The canonical registry gate requires it
before any downstream dispatch step can run. An RC published before a failed
main gate remains published but never dispatches to staging.

npm publication does not consume binary assets. Binary builds gate GitHub asset
preparation and public upload, so they still block staging dispatch without
delaying npm publication. The actual public RC upload has no dependency on the
parallel merged coverage report through the skipped stable publisher.

Stable registry validation and downstream dispatch share one runner. RC registry
validation starts after npm publication on a read-only runner, in parallel with
GitHub asset preparation and upload. The canonical `quality gate (registry)`
joins both RC paths and fails unless npm publication, asset preparation, public
upload, and registry validation all succeed. Stable validation remains inline.
Every dispatch step requires successful validation, the selected publication
job, and public release upload, retains a five-minute timeout, and stays inside
the existing `production` approval environment. The validation container
terminates before token creation; no repository script or local action runs on
the host after validation. The standalone main merge gate runner
remains folded without removing any gate.
