#!/usr/bin/env bash
# Publish the veryfront npm packages (root `veryfront` plus every
# @veryfront/ext-* extension package) from CI.
#
# Usage:
#   scripts/ci/publish-npm-packages.sh <mode>
#
# Modes:
#   rc-publish       Publish every verified tarball from $NPM_PACK_DIR with
#                    `--tag rc`, skipping packages already published at
#                    $VERSION. Requires: VERSION, GITHUB_SHA, NPM_PACK_DIR.
#                    NPM_MAINTENANCE_RELEASE=true requires an older RC for every
#                    package before publishing; only rc-history can move.
#   rc-tag-settle [own|prior]
#                    own: wait until npm shows $VERSION with rc at or above it.
#                    prior: refuse while an earlier RC's rc write is landing.
#   rc-unsettled-check
#                    Refuse while a version named by an earlier run's
#                    rc-publication-intent artifact, without a matching
#                    rc-publication-settled artifact, has not landed. An
#                    intent older than NPM_RC_INTENT_ABANDON_AFTER_SECONDS
#                    (default 48 hours) whose version npm still does not show
#                    is treated as abandoned, with a warning.
#                    Requires: VERSION, GITHUB_REPOSITORY, GITHUB_RUN_ID, GH_TOKEN.
#   rc-hold-report   Print one JSON line per RC publication that npm acknowledged
#                    NPM_RC_HOLD_ALERT_AFTER_SECONDS (default 2 hours) ago and
#                    still does not show, naming the missing packages.
#                    Requires: GITHUB_REPOSITORY, GH_TOKEN.
#   rc-publication-marker <dir>
#                    Write <dir>/version and <dir>/packages for that artifact,
#                    keeping an earlier attempt's packages of the same run.
#                    Requires: VERSION, GITHUB_REPOSITORY, GITHUB_RUN_ID, GH_TOKEN.
#   preflight        Runs BEFORE the build: enumerate package names from the
#                    deno.json workspace and fail if any name@$VERSION already
#                    exists on npm. Requires: VERSION.
#   release-publish  Publish every verified tarball from $NPM_PACK_DIR to the
#                    latest tag with provenance and verify each published
#                    package's gitHead matches $GITHUB_SHA. Conflict retries
#                    fail closed: a name@version that already exists on npm is
#                    never accepted as this workflow's publish. Requires:
#                    VERSION, GITHUB_SHA, NPM_PACK_DIR.
#   release-assets <dir>
#                    Copy the verified canonical tarball of the core and of every
#                    npm package to <dir>, each with its provenance record and an
#                    index of the packages, for publication as GitHub release
#                    assets of every release, whatever npm does. Requires:
#                    VERSION, GITHUB_SHA, NPM_PACK_DIR.
#
# NPM_CORE_PUBLISH_SUSPENDED=true removes the root `veryfront` package from npm
# publication while every @veryfront/ext-* package still publishes. The release
# workflow sets it from an owner-controlled repository variable when npm refuses
# the core package. Stable publication fails closed in that state.
set -euo pipefail

CORE_RELEASE_REPOSITORY="https://github.com/veryfront/veryfront-code"

usage() {
  echo "Usage: $0 <rc-publish|rc-tag-settle [own|prior]|rc-unsettled-check|rc-hold-report|rc-publication-marker <dir>|preflight|release-publish|release-assets <dir>>" >&2
  exit 2
}

# Accept only the two values the workflow writes. Anything else is a
# configuration error, never a silent default.
validate_npm_core_publish_suspended() {
  case "${NPM_CORE_PUBLISH_SUSPENDED:-false}" in
    true|false) ;;
    *)
      echo "::error::NPM_CORE_PUBLISH_SUSPENDED must be true or false." >&2
      return 1
      ;;
  esac
}

npm_core_publish_suspended() {
  [[ "${NPM_CORE_PUBLISH_SUSPENDED:-false}" == "true" ]]
}

require_env() {
  for NAME in "$@"; do
    if [[ -z "${!NAME:-}" ]]; then
      echo "::error::${NAME} must be set for this mode." >&2
      exit 1
    fi
  done
}

# Package directories in dependency order for publish modes. The root package
# pins auto-loaded extensions to the same version, so publish it last.
package_dirs() {
  find npm/extensions -mindepth 1 -maxdepth 1 -type d | sort | while read -r PACKAGE_DIR; do
    if [[ "$(jq -r '.veryfront.npm.publish == false' "${PACKAGE_DIR}/package.json")" = "true" ]]; then
      PACKAGE_NAME="$(jq -r '.name' "${PACKAGE_DIR}/package.json")"
      echo "::notice::${PACKAGE_NAME} is marked veryfront.npm.publish=false; skipping npm publish" >&2
      continue
    fi
    printf '%s\n' "${PACKAGE_DIR}"
  done
  if npm_core_publish_suspended; then
    echo "::notice::npm publication of veryfront is suspended; publishing extensions only" >&2
    return 0
  fi
  printf '%s\n' npm
}

# Package names derived from the deno.json workspace (preflight runs before
# the build, so the npm output does not exist yet).
package_names_from_workspace() {
  printf '%s\n' veryfront
  jq -r '.workspace[] | select(startswith("./extensions/")) | .[2:] + "/deno.json"' deno.json \
    | while read -r MANIFEST_PATH; do
      if [[ "$(jq -r '.veryfront.npm.publish == false' "${MANIFEST_PATH}")" = "true" ]]; then
        continue
      fi
      jq -r '.name' "${MANIFEST_PATH}"
      jq -r '.veryfront.npm.runtimePackages[]?.name' "${MANIFEST_PATH}"
    done \
    | sort
}

update_package_version() {
  PACKAGE_DIR="$1"
  local peer
  peer="$(deno eval --no-config '
    import { firstPartyVersions } from "./src/extensions/first-party-versions.ts";
    console.log(firstPartyVersions(Deno.args[0]).peer);
  ' "$VERSION")" || return 1
  jq --arg v "$VERSION" --arg peer "$peer" '
    def update_first_party_extension_deps(section; range_value):
      if .[section] then
        .[section] |= with_entries(
          if (.key | startswith("@veryfront/ext-")) then .value = range_value else . end
        )
      else . end;

    .version = $v
    | if .peerDependencies?.veryfront then .peerDependencies.veryfront = $peer else . end
    | if .dependencies?.veryfront then .dependencies.veryfront = $peer else . end
    | update_first_party_extension_deps("dependencies"; $v)
    | update_first_party_extension_deps("optionalDependencies"; $v)
    | update_first_party_extension_deps("peerDependencies"; $peer)
  ' "${PACKAGE_DIR}/package.json" > "${PACKAGE_DIR}/package.json.tmp"
  mv "${PACKAGE_DIR}/package.json.tmp" "${PACKAGE_DIR}/package.json"
}

canonical_tarball_for_package_dir() {
  PACKAGE_DIR="$1"
  canonical_tarball_for_package_name "$(jq -r '.name' "${PACKAGE_DIR}/package.json")"
}

canonical_tarball_for_package_name() {
  PACKAGE_NAME="$1"
  PACKAGE_FILE="$(
    jq -er --arg name "${PACKAGE_NAME}" --arg version "${VERSION}" '
      [.packages[] | select(.name == $name and .version == $version) | .file]
      | if length == 1 then .[0] else error("canonical package entry must be unique") end
    ' "${NPM_PACK_DIR}/manifest.json" 2>/dev/null
  )"
  case "${PACKAGE_FILE}" in
    ""|*/*|*\\*)
      echo "::error::Canonical artifact file for ${PACKAGE_NAME} is invalid." >&2
      return 1
      ;;
    *)
      ;;
  esac
  printf '%s/%s\n' "${NPM_PACK_DIR}" "${PACKAGE_FILE}"
}

verify_npm_compatibility_artifact() {
  if ! VERIFY_OUTPUT="$(deno run --config=scripts/test.deno.json --no-lock --allow-read --allow-run=tar \
    scripts/ci/npm-compatibility-artifact.ts verify "${NPM_PACK_DIR}" "${GITHUB_SHA}" \
    2>&1)"; then
    if [[ -n "${VERIFY_OUTPUT}" ]]; then
      printf '%s\n' "${VERIFY_OUTPUT}" >&2
    fi
    echo "::error::Canonical npm compatibility artifact verification failed." >&2
    return 1
  fi
}

# npm answers a burst of publishes with `409 Conflict - Failed to save
# packument`; the conflicting write sometimes still lands. The GitHub Actions
# OIDC endpoint that `--provenance` calls for each publish separately fails a
# single request under the same back-to-back loop (IDENTITY_TOKEN_READ_ERROR)
# without ever reaching the registry, so retrying it through this same loop is
# safe: the registry recheck below just reports the version still absent, and
# the publish is retried as if it were a fresh attempt.
#
# Sigstore's transparency log answers a retried entry write whose first attempt
# already landed server-side with `TLOG_CREATE_ENTRY_ERROR` and Rekor `(409) an
# equivalent entry already exists`. npm signs provenance before it uploads the
# tarball, so that failure also never reaches the registry, and a new attempt
# signs with a fresh ephemeral certificate. A Rekor 5xx on entry creation fails
# at the same pre-registry point and is transient (code main run 48753024221:
# a 500 hit a different package on each rerun), so it is retried the same way.
# Other TLOG codes and Rekor 4xx statuses other than 409 still fail at once.
NPM_PUBLISH_CONFLICT_ATTEMPTS="${NPM_PUBLISH_CONFLICT_ATTEMPTS:-5}"
NPM_PUBLISH_CONFLICT_DELAY_SECONDS="${NPM_PUBLISH_CONFLICT_DELAY_SECONDS:-15}"
# Stable publishes have landed close to an hour after `npm publish` started, and
# the gitHead metadata can trail the version further. Poll one package for up to
# 30 minutes by default so a publish that did land is not reported as a failed
# release.
NPM_GIT_HEAD_WAIT_ATTEMPTS="${NPM_GIT_HEAD_WAIT_ATTEMPTS:-180}"
NPM_GIT_HEAD_WAIT_DELAY_SECONDS="${NPM_GIT_HEAD_WAIT_DELAY_SECONDS:-10}"
# Bound for the stable root check that every pinned extension is installable.
NPM_INSTALL_INDEX_WAIT_ATTEMPTS="${NPM_INSTALL_INDEX_WAIT_ATTEMPTS:-360}"
NPM_INSTALL_INDEX_WAIT_DELAY_SECONDS="${NPM_INSTALL_INDEX_WAIT_DELAY_SECONDS:-10}"
# One budget for the whole release, on top of the per-package limit: a registry
# incident that delays metadata for many of the ~30 packages must not multiply
# the wait past the job limit (GitHub's 6-hour default) and strand a partial
# publish. Only time spent in metadata lookups and waits counts, so slow
# publishes of later packages do not eat into their metadata checks. Normal
# propagation already takes 1-3 minutes per package, and 0.1.1261 spent 30
# minutes across its first 21 packages, so the budget must cover every package
# at that pace: 3 hours.
NPM_GIT_HEAD_WAIT_TOTAL_SECONDS="${NPM_GIT_HEAD_WAIT_TOTAL_SECONDS:-10800}"
NPM_GIT_HEAD_WAIT_SPENT_SECONDS=0
# Bound each metadata lookup: npm's defaults (5-minute fetch timeout, 2
# retries) would let a single `npm view` run ~15 minutes, and every package
# needs at least one confirming lookup.
NPM_GIT_HEAD_LOOKUP_TIMEOUT_MS="${NPM_GIT_HEAD_LOOKUP_TIMEOUT_MS:-60000}"

metadata_budget() {
  deno run --config=scripts/test.deno.json --frozen --allow-read --allow-write \
    scripts/ci/npm-metadata-budget.ts "$1" "$NPM_GIT_HEAD_SHARED_BUDGET_FILE" "${2:-0}" "${3:-0}"
}

refresh_metadata_budget() {
  if [[ -n "${NPM_GIT_HEAD_SHARED_BUDGET_FILE:-}" ]]; then
    NPM_GIT_HEAD_WAIT_SPENT_SECONDS="$(metadata_budget read)" || return 1
  fi
}

charge_metadata_budget() {
  if [[ -n "${NPM_GIT_HEAD_SHARED_BUDGET_FILE:-}" ]]; then
    NPM_GIT_HEAD_WAIT_SPENT_SECONDS="$(metadata_budget charge "$1")" || return 1
  else
    NPM_GIT_HEAD_WAIT_SPENT_SECONDS=$((NPM_GIT_HEAD_WAIT_SPENT_SECONDS + $1))
  fi
}

is_transient_publish_failure() {
  CONFLICT_OUTPUT_CANDIDATE="$1"
  if printf '%s\n' "${CONFLICT_OUTPUT_CANDIDATE}" \
    | grep -E 'npm error code E409|409 Conflict|Failed to save packument|IDENTITY_TOKEN_READ_ERROR' >/dev/null; then
    return 0
  fi
  is_sigstore_tlog_transient_failure "${CONFLICT_OUTPUT_CANDIDATE}" \
    || is_oidc_token_exchange_server_failure "${CONFLICT_OUTPUT_CANDIDATE}"
}

# A trusted-publishing write whose OIDC token exchange got an HTTP 5xx from npm.
# npm reports the rejected publish as a bare E404, the same answer it gives for
# a missing package or trusted publisher, and only its debug log shows that the
# exchange itself failed. The exchange runs before any registry write, so the
# publish never landed and is safe to retry. A 404 without a 5xx exchange line
# in the log (missing package, missing trusted publisher, no log) is not
# classified here and still fails at once.
is_oidc_token_exchange_server_failure() {
  local publish_output="$1" debug_log
  printf '%s\n' "${publish_output}" \
    | grep -E 'npm (error|ERR!) code E404|404 Not Found' >/dev/null || return 1
  debug_log="$(printf '%s\n' "${publish_output}" \
    | sed -nE 's/^npm (error|ERR!) A complete log of this run can be found in: (.+)$/\2/p' \
    | tail -n 1)"
  [[ -n "${debug_log}" && -r "${debug_log}" ]] || return 1
  grep -E 'http fetch POST 5[0-9]{2} [^[:space:]]*oidc/token/exchange' "${debug_log}" >/dev/null
}

is_identity_token_read_failure() {
  IDENTITY_OUTPUT_CANDIDATE="$1"
  printf '%s\n' "${IDENTITY_OUTPUT_CANDIDATE}" | grep -F 'IDENTITY_TOKEN_READ_ERROR' >/dev/null
}

# Only Rekor's 409 and 5xx on entry creation are transient; any other TLOG
# code or Rekor status is not classified here and fails the publish at once.
is_sigstore_tlog_transient_failure() {
  TLOG_OUTPUT_CANDIDATE="$1"
  printf '%s\n' "${TLOG_OUTPUT_CANDIDATE}" | grep -F 'TLOG_CREATE_ENTRY_ERROR' >/dev/null \
    && printf '%s\n' "${TLOG_OUTPUT_CANDIDATE}" \
      | grep -E 'error creating tlog entry - \((409|5[0-9]{2})\)' >/dev/null
}

# Failures raised while npm prepares provenance, before any registry write.
is_pre_registry_publish_failure() {
  is_identity_token_read_failure "$1" \
    || is_sigstore_tlog_transient_failure "$1" \
    || is_oidc_token_exchange_server_failure "$1"
}

# npm rejects a reused name/version with "You cannot publish over the
# previously published versions". That answer comes from the registry's write
# side, so it is authoritative that the version exists even while the read
# replica still reports it absent.
is_npm_version_already_published() {
  ALREADY_PUBLISHED_OUTPUT_CANDIDATE="$1"
  printf '%s\n' "${ALREADY_PUBLISHED_OUTPUT_CANDIDATE}" \
    | grep -F "previously published versions: ${VERSION}" >/dev/null
}

note_conflict_publish_landed() {
  echo "::notice::$1@${VERSION} landed despite an npm registry conflict; continuing."
}

# 0: landed for GITHUB_SHA. 1: exists but cannot match. 2: still absent.
inspect_publish_conflict_result() {
  CONFLICT_PACKAGE_NAME="$1"
  PUBLISHED_GIT_HEAD="$(npm view "${CONFLICT_PACKAGE_NAME}@${VERSION}" gitHead 2>/dev/null || true)"
  if [[ "${PUBLISHED_GIT_HEAD}" == "${GITHUB_SHA}" ]]; then
    note_conflict_publish_landed "${CONFLICT_PACKAGE_NAME}"
    return 0
  fi
  if [[ -n "${PUBLISHED_GIT_HEAD}" ]]; then
    echo "::error::${CONFLICT_PACKAGE_NAME}@${VERSION} exists with a different commit after a registry conflict." >&2
    return 1
  fi

  # npm can expose the immutable name@version before its gitHead metadata. A
  # visible version is pending, not absent: wait for its identity instead of
  # issuing a publish that npm must reject.
  if npm view "${CONFLICT_PACKAGE_NAME}@${VERSION}" version >/dev/null 2>&1; then
    if wait_for_npm_git_head "${CONFLICT_PACKAGE_NAME}"; then
      note_conflict_publish_landed "${CONFLICT_PACKAGE_NAME}"
      return 0
    fi
    if [[ -n "${PUBLISHED_GIT_HEAD}" ]]; then
      echo "::error::${CONFLICT_PACKAGE_NAME}@${VERSION} exists with a different commit after a registry conflict." >&2
    else
      echo "::error::${CONFLICT_PACKAGE_NAME}@${VERSION} exists after a registry conflict, but its gitHead metadata did not converge." >&2
    fi
    return 1
  fi
  return 2
}

# Fail-closed conflict inspection for stable releases. Registry metadata such
# as gitHead is attacker-controllable, so it can never prove that this
# workflow's write is what landed. Any evidence that name@VERSION exists after
# a conflict therefore fails the release instead of being recovered.
# 1: exists — fail closed. 2: still absent, retrying the publish is safe.
fail_closed_publish_conflict_result() {
  CONFLICT_PACKAGE_NAME="$1"
  if npm view "${CONFLICT_PACKAGE_NAME}@${VERSION}" version >/dev/null 2>&1; then
    echo "::error::${CONFLICT_PACKAGE_NAME}@${VERSION} exists on npm after a registry conflict. Stable releases fail closed: registry metadata cannot prove this workflow published it. Bump deno.json before releasing." >&2
    return 1
  fi
  return 2
}

# Dispatch conflict inspection for the retry loop by publish mode.
# 0: landed for GITHUB_SHA (recover mode only). 1: fail. 2: still absent.
resolve_publish_conflict() {
  case "${PUBLISH_RETRY_MODE}" in
    recover) inspect_publish_conflict_result "$1" ;;
    fail-closed) fail_closed_publish_conflict_result "$1" ;;
    *)
      echo "::error::Unknown npm publish retry mode \"${PUBLISH_RETRY_MODE}\"." >&2
      return 1
      ;;
  esac
}

# A conflicting write can land between the pre-retry registry check and the
# retry publish, which npm then rejects as an ordinary already-published error
# rather than a conflict. Only the registry can say whether the earlier
# conflict published this commit; the read replica can also lag behind the
# write, so an authoritative already-exists answer falls back to the bounded
# gitHead poll instead of trusting one absent lookup.
# 0: recovered for GITHUB_SHA. 1: not recovered.
recover_publish_rejection_after_conflict() {
  REJECTED_PACKAGE_NAME="$1"
  REJECTED_PUBLISH_OUTPUT="$2"
  if inspect_publish_conflict_result "${REJECTED_PACKAGE_NAME}"; then
    return 0
  fi
  if ! is_npm_version_already_published "${REJECTED_PUBLISH_OUTPUT}"; then
    return 1
  fi
  if wait_for_npm_git_head "${REJECTED_PACKAGE_NAME}"; then
    note_conflict_publish_landed "${REJECTED_PACKAGE_NAME}"
    return 0
  fi
  echo "::error::${REJECTED_PACKAGE_NAME}@${VERSION} already exists after a registry conflict, but its gitHead is \"${PUBLISHED_GIT_HEAD}\" instead of ${GITHUB_SHA}." >&2
  return 1
}

# npm reports a rejected trusted-publishing write as a bare E404, the same
# answer it gives for a missing package. The reason (a failed OIDC token
# exchange, or an exchanged token the registry refused) is only in npm's debug
# log, which the runner discards, so a rejected publish prints those lines.
# Diagnostics only: never changes the publish status.
print_npm_trusted_publishing_diagnostics() {
  local package_name="$1"
  local publish_output="$2"
  local debug_log oidc_lines grep_status
  debug_log="$(printf '%s\n' "${publish_output}" \
    | sed -nE 's/^npm (error|ERR!) A complete log of this run can be found in: (.+)$/\2/p' \
    | tail -n 1)"
  if [[ -z "${debug_log}" || ! -r "${debug_log}" ]]; then
    echo "No npm debug log is available for the rejected ${package_name}@${VERSION} publish; trusted publishing diagnostics are skipped."
    return 0
  fi
  oidc_lines="$(grep -iE '(^|[[:space:]])oidc([[:space:]]|$)|oidc/token/exchange|http fetch PUT' "${debug_log}")" \
    && grep_status=0 || grep_status=$?
  if [[ "${grep_status}" -gt 1 ]]; then
    echo "The npm debug log for the rejected ${package_name}@${VERSION} publish could not be read (grep status ${grep_status})."
    return 0
  fi
  if [[ -z "${oidc_lines}" ]]; then
    echo "The npm debug log for the rejected ${package_name}@${VERSION} publish has no trusted publishing (OIDC) lines: npm did not attempt a token exchange."
    return 0
  fi
  echo "npm trusted publishing (OIDC) log lines for the rejected ${package_name}@${VERSION} publish:"
  sanitize_npm_lookup_output "${oidc_lines}" \
    | sed -E 's#eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+#<REDACTED>#g' \
    | tail -n 20
}

# Never toggles errexit: `set -e` is process-global, so flipping it here would
# clobber a caller that disabled it to capture this helper's status.
#
# The first argument selects the retry mode: "recover" (RC builds) may accept
# a conflicted publish once the registry attributes name@VERSION to
# GITHUB_SHA, while "fail-closed" (stable releases) never treats registry
# metadata as proof that this workflow published the package.
publish_npm_package_with_retry() {
  PUBLISH_RETRY_MODE="$1"
  PUBLISH_PACKAGE_NAME="$2"
  PUBLISH_SPEC="$3"
  shift 3
  PUBLISH_SAW_REGISTRY_CONFLICT=0
  for PUBLISH_ATTEMPT in $(seq 1 "${NPM_PUBLISH_CONFLICT_ATTEMPTS}"); do
    if [[ "${PUBLISH_ATTEMPT}" -gt 1 ]]; then
      # npm refuses to reuse a published name/version, so a write that landed
      # during the delay must be caught before republishing.
      resolve_publish_conflict "${PUBLISH_PACKAGE_NAME}" \
        && PUBLISH_CONFLICT_STATE=0 || PUBLISH_CONFLICT_STATE=$?
      if [[ "${PUBLISH_CONFLICT_STATE}" -ne 2 ]]; then
        return "${PUBLISH_CONFLICT_STATE}"
      fi
    fi

    PUBLISH_OUTPUT="$(npm publish "${PUBLISH_SPEC}" "$@" 2>&1)" \
      && PUBLISH_STATUS=0 || PUBLISH_STATUS=$?
    SANITIZED_PUBLISH_OUTPUT="$(sanitize_npm_lookup_output "${PUBLISH_OUTPUT}")"
    if [[ -n "${SANITIZED_PUBLISH_OUTPUT}" ]]; then
      printf '%s\n' "${SANITIZED_PUBLISH_OUTPUT}"
    fi
    if [[ "${PUBLISH_STATUS}" -eq 0 ]]; then
      return 0
    fi
    if ! is_transient_publish_failure "${PUBLISH_OUTPUT}"; then
      # Only the recover mode may reinterpret an already-published rejection
      # that races an earlier conflict; the fail-closed mode reports npm's
      # rejection as-is so an existing version always fails the release.
      if [[ "${PUBLISH_SAW_REGISTRY_CONFLICT}" -eq 1 && "${PUBLISH_RETRY_MODE}" == "recover" ]] \
        && recover_publish_rejection_after_conflict "${PUBLISH_PACKAGE_NAME}" "${PUBLISH_OUTPUT}"; then
        return 0
      fi
      print_npm_trusted_publishing_diagnostics "${PUBLISH_PACKAGE_NAME}" "${PUBLISH_OUTPUT}"
      return "${PUBLISH_STATUS}"
    fi
    if ! is_pre_registry_publish_failure "${PUBLISH_OUTPUT}"; then
      PUBLISH_SAW_REGISTRY_CONFLICT=1
    fi

    resolve_publish_conflict "${PUBLISH_PACKAGE_NAME}" \
      && PUBLISH_CONFLICT_STATE=0 || PUBLISH_CONFLICT_STATE=$?
    if [[ "${PUBLISH_CONFLICT_STATE}" -ne 2 ]]; then
      return "${PUBLISH_CONFLICT_STATE}"
    fi
    if [[ "${PUBLISH_ATTEMPT}" -lt "${NPM_PUBLISH_CONFLICT_ATTEMPTS}" ]]; then
      echo "Transient npm publish failure for ${PUBLISH_PACKAGE_NAME}@${VERSION}; retrying in ${NPM_PUBLISH_CONFLICT_DELAY_SECONDS}s (attempt ${PUBLISH_ATTEMPT}/${NPM_PUBLISH_CONFLICT_ATTEMPTS})."
      sleep "${NPM_PUBLISH_CONFLICT_DELAY_SECONDS}"
    elif [[ "${PUBLISH_RETRY_MODE}" == "recover" && "${PUBLISH_SAW_REGISTRY_CONFLICT}" -eq 1 ]] \
      && wait_for_npm_git_head "${PUBLISH_PACKAGE_NAME}"; then
      echo "::notice::${PUBLISH_PACKAGE_NAME}@${VERSION} landed after the final transient publish failure; continuing."
      return 0
    elif [[ "${PUBLISH_RETRY_MODE}" == "recover" && -n "${PUBLISHED_GIT_HEAD}" ]]; then
      echo "::error::${PUBLISH_PACKAGE_NAME}@${VERSION} exists with a different commit after the final registry conflict." >&2
      return 1
    fi
  done
  echo "::error::npm registry conflict persisted for ${PUBLISH_PACKAGE_NAME}@${VERSION} after ${NPM_PUBLISH_CONFLICT_ATTEMPTS} attempts." >&2
  return 1
}

# Read one immutable version. Status 2 means the endpoint is unavailable;
# malformed or wrong-identity metadata fails closed with status 1. Status 3 means
# the version document is not published yet (404) and status 4 means it is
# published but carries no gitHead yet; both print nothing and keep polling.
lookup_npm_version_git_head() {
  local package_name="$1" registry path response status document
  registry="$(npm config get registry 2>/dev/null)" || return 2
  [[ -n "${registry}" ]] || return 2
  path="$(jq -nr --arg name "${package_name}" --arg version "${VERSION}" \
    '($name | @uri) + "/" + ($version | @uri)')" || return 1
  # A package document may remain cached for five minutes after publication.
  # Read the immutable version endpoint instead of that pre-publication doc.
  response="$(curl --silent --max-time "$(( (NPM_GIT_HEAD_LOOKUP_TIMEOUT_MS + 999) / 1000 ))" \
    --header 'Cache-Control: no-cache' --write-out $'\n%{http_code}' \
    "${registry%/}/${path}" 2>/dev/null)" || return 2
  status="${response##*$'\n'}"
  if [[ "${status}" == 404 ]]; then return 3; fi
  if [[ "${status}" != 200 ]]; then return 2; fi
  document="$(printf '%s' "${response%$'\n'*}" | jq -er \
    --arg name "${package_name}" --arg version "${VERSION}" \
    'if .name != $name or .version != $version then error("npm metadata identity mismatch")
     elif .gitHead == null then "null:"
     elif (.gitHead | type) == "string" then "head:" + .gitHead
     else error("Invalid npm gitHead metadata") end')" || return 1
  if [[ "${document}" == "null:" ]]; then return 4; fi
  printf '%s' "${document#head:}"
}

lookup_npm_git_head() {
  LOOKUP_STARTED_AT="$(date +%s)"
  PUBLISHED_GIT_HEAD=""
  # What the last read saw: version-missing (404), git-head-missing (200 without
  # gitHead), or empty when the read did not reach the version endpoint.
  NPM_LOOKUP_STATE=""
  local lookup_status=0
  PUBLISHED_GIT_HEAD="$(lookup_npm_version_git_head "$1")" || lookup_status=$?
  case "${lookup_status}" in
    3) NPM_LOOKUP_STATE="version-missing"; lookup_status=0 ;;
    4) NPM_LOOKUP_STATE="git-head-missing"; lookup_status=0 ;;
  esac
  # Stable publication can fall back when the endpoint cannot be read. A 404
  # or missing gitHead keeps polling the version endpoint, never the packument.
  if [[ "${2:-}" != rc && "${lookup_status}" == 2 ]]; then
    PUBLISHED_GIT_HEAD="$(npm view "$1@${VERSION}" gitHead --fetch-timeout="${NPM_GIT_HEAD_LOOKUP_TIMEOUT_MS}" --fetch-retries=1 2>/dev/null || true)"
    lookup_status=0
  fi
  if [[ "${2:-}" == rc && "${PUBLISHED_GIT_HEAD}" == "${GITHUB_SHA}" ]]; then
    local current_rc
    current_rc="$(lookup_npm_rc_tag "$1")" || return 1
    # Keep the existing metadata budget while the dedicated tag endpoint
    # catches up. Do not release the publisher lock on version metadata alone.
    if [[ "${current_rc}" != "${VERSION}" ]]; then
      PUBLISHED_GIT_HEAD=""
    fi
  fi
  LOOKUP_SECONDS=$(( $(date +%s) - LOOKUP_STARTED_AT ))
  if [[ "${LOOKUP_SECONDS}" -gt 0 ]]; then
    charge_metadata_budget "$LOOKUP_SECONDS" || return 1
  fi
  return "${lookup_status}"
}

# Poll the npm registry until PACKAGE_NAME@VERSION reports a gitHead. Succeeds
# only when that gitHead matches GITHUB_SHA. Leaves the last observed value in
# the global PUBLISHED_GIT_HEAD for callers' error messages.
wait_for_npm_git_head() {
  PACKAGE_NAME="$1"
  # npm can expose a published version before its gitHead metadata converges.
  # Allow NPM_GIT_HEAD_WAIT_ATTEMPTS empty reads while preserving hash
  # mismatches as immediate failures.
  for attempt in $(seq 1 "${NPM_GIT_HEAD_WAIT_ATTEMPTS}"); do
    lookup_npm_git_head "${PACKAGE_NAME}" "${2:-}" || return 1
    if [[ "${PUBLISHED_GIT_HEAD}" = "${GITHUB_SHA}" ]]; then
      return 0
    fi
    if [[ -n "${PUBLISHED_GIT_HEAD}" ]]; then
      return 1
    fi
    refresh_metadata_budget || return 1
    if [[ "${NPM_GIT_HEAD_WAIT_SPENT_SECONDS}" -ge "${NPM_GIT_HEAD_WAIT_TOTAL_SECONDS}" ]]; then
      echo "Shared npm metadata wait of ${NPM_GIT_HEAD_WAIT_TOTAL_SECONDS}s is spent; checking ${PACKAGE_NAME}@${VERSION} once more." >&2
      break
    fi
    echo "Waiting for npm registry metadata for ${PACKAGE_NAME}@${VERSION} (attempt ${attempt}/${NPM_GIT_HEAD_WAIT_ATTEMPTS})."
    if [[ -n "${NPM_GIT_HEAD_SHARED_BUDGET_FILE:-}" ]]; then
      reserve_status=0
      NPM_GIT_HEAD_WAIT_SPENT_SECONDS="$(metadata_budget reserve "$NPM_GIT_HEAD_WAIT_DELAY_SECONDS" "$NPM_GIT_HEAD_WAIT_TOTAL_SECONDS")" || reserve_status=$?
      if [[ "$reserve_status" == 2 ]]; then break; fi
      if [[ "$reserve_status" != 0 ]]; then return 1; fi
      sleep "${NPM_GIT_HEAD_WAIT_DELAY_SECONDS}"
    else
      sleep "${NPM_GIT_HEAD_WAIT_DELAY_SECONDS}"
      charge_metadata_budget "$NPM_GIT_HEAD_WAIT_DELAY_SECONDS" || return 1
    fi
  done

  lookup_npm_git_head "${PACKAGE_NAME}" "${2:-}" || return 1
  [[ "${PUBLISHED_GIT_HEAD}" = "${GITHUB_SHA}" ]]
}

# Stable packages propagate independently. Poll unresolved packages in rounds,
# charging lookup time and one sleep per round to the existing shared budget.
wait_for_stable_npm_git_heads() {
  local pending=("$@") remaining=() package_name attempt final_read=0
  local pending_states=() remaining_states=() index
  for attempt in $(seq 1 "$((NPM_GIT_HEAD_WAIT_ATTEMPTS + 1))"); do
    remaining=()
    remaining_states=()
    for package_name in "${pending[@]}"; do
      if ! lookup_npm_git_head "${package_name}"; then
        echo "::error::Published ${package_name}@${VERSION} gitHead is ${PUBLISHED_GIT_HEAD}, expected ${GITHUB_SHA}."
        return 1
      fi
      if [[ "${PUBLISHED_GIT_HEAD}" == "${GITHUB_SHA}" ]]; then
        continue
      fi
      if [[ -n "${PUBLISHED_GIT_HEAD}" || "${final_read}" == 1 || "${attempt}" -gt "${NPM_GIT_HEAD_WAIT_ATTEMPTS}" ]]; then
        echo "::error::Published ${package_name}@${VERSION} gitHead is ${PUBLISHED_GIT_HEAD}, expected ${GITHUB_SHA}."
        return 1
      fi
      remaining+=("${package_name}")
      remaining_states+=("${NPM_LOOKUP_STATE:-unknown}")
    done
    if [[ "${#remaining[@]}" == 0 ]]; then
      return 0
    fi
    pending=("${remaining[@]}")
    pending_states=("${remaining_states[@]}")
    if [[ "${NPM_GIT_HEAD_WAIT_SPENT_SECONDS}" -ge "${NPM_GIT_HEAD_WAIT_TOTAL_SECONDS}" ]]; then
      echo "Shared npm metadata wait of ${NPM_GIT_HEAD_WAIT_TOTAL_SECONDS}s is spent; checking unresolved packages once more." >&2
      final_read=1
      continue
    fi
    for index in "${!pending[@]}"; do
      echo "Waiting for npm registry metadata for ${pending[index]}@${VERSION} (attempt ${attempt}/${NPM_GIT_HEAD_WAIT_ATTEMPTS}, ${pending_states[index]:-unknown})."
    done
    sleep "${NPM_GIT_HEAD_WAIT_DELAY_SECONDS}"
    NPM_GIT_HEAD_WAIT_SPENT_SECONDS=$((NPM_GIT_HEAD_WAIT_SPENT_SECONDS + NPM_GIT_HEAD_WAIT_DELAY_SECONDS))
  done
}

ensure_rc_version_absent_or_matches_commit() {
  local package_name="$1"
  local version_lookup_mode="${2:-recover}"
  PUBLISHED_GIT_HEAD=""
  set +e
  NPM_VERSION_LOOKUP_OUTPUT="$(npm view "${package_name}@${VERSION}" version 2>&1)"
  NPM_VERSION_LOOKUP_STATUS=$?
  set -e
  if [[ "${NPM_VERSION_LOOKUP_STATUS}" -ne 0 ]]; then
    if is_npm_package_not_found "${NPM_VERSION_LOOKUP_OUTPUT}"; then
      return 0
    fi
    if [[ "${version_lookup_mode}" != "fail-closed" ]]; then
      return 0
    fi
    echo "::error::npm registry version lookup failed for ${package_name}@${VERSION} (status ${NPM_VERSION_LOOKUP_STATUS})." >&2
    SANITIZED_NPM_LOOKUP_OUTPUT="$(sanitize_npm_lookup_output "${NPM_VERSION_LOOKUP_OUTPUT}")"
    if [[ -n "${SANITIZED_NPM_LOOKUP_OUTPUT}" ]]; then
      printf '%s\n' "${SANITIZED_NPM_LOOKUP_OUTPUT}" >&2
    fi
    return "${NPM_VERSION_LOOKUP_STATUS}"
  fi

  set +e
  PUBLISHED_GIT_HEAD="$(npm view "${package_name}@${VERSION}" gitHead 2>&1)"
  PUBLISHED_GIT_HEAD_STATUS=$?
  set -e
  if [[ "${PUBLISHED_GIT_HEAD_STATUS}" -ne 0 ]]; then
    echo "::error::npm registry gitHead lookup failed for ${package_name}@${VERSION} (status ${PUBLISHED_GIT_HEAD_STATUS})." >&2
    SANITIZED_NPM_LOOKUP_OUTPUT="$(sanitize_npm_lookup_output "${PUBLISHED_GIT_HEAD}")"
    if [[ -n "${SANITIZED_NPM_LOOKUP_OUTPUT}" ]]; then
      printf '%s\n' "${SANITIZED_NPM_LOOKUP_OUTPUT}" >&2
    fi
    return "${PUBLISHED_GIT_HEAD_STATUS}"
  fi
  if [[ -z "${PUBLISHED_GIT_HEAD}" ]] && ! wait_for_npm_git_head "${package_name}"; then
    if [[ -n "${PUBLISHED_GIT_HEAD}" ]]; then
      echo "::error::${package_name}@${VERSION} already exists, but its gitHead does not match this commit." >&2
    else
      echo "::error::${package_name}@${VERSION} already exists, but its gitHead metadata did not converge." >&2
    fi
    return 1
  fi
  if [[ "${PUBLISHED_GIT_HEAD}" == "${GITHUB_SHA}" ]]; then
    return 0
  fi
  echo "::error::${package_name}@${VERSION} already exists, but its gitHead does not match this commit." >&2
  return 1
}

rc_publish_package_dir() {
  PACKAGE_DIR="$1"
  PUBLISH_SPEC="${2:-${PACKAGE_DIR}}"
  PACKAGE_NAME="$(jq -r '.name' "${PACKAGE_DIR}/package.json")"
  local version_lookup_mode=recover
  if [[ "${NPM_MAINTENANCE_RELEASE:-false}" == "true" ]]; then
    version_lookup_mode=fail-closed
  fi
  ensure_rc_version_absent_or_matches_commit "${PACKAGE_NAME}" "${version_lookup_mode}" || return $?
  if [[ "${PUBLISHED_GIT_HEAD}" == "${GITHUB_SHA}" ]]; then
    echo "::notice::${PACKAGE_NAME}@${VERSION} already published for this commit; skipping npm publish"
    return 0
  fi

  local publish_tag="${3:-rc}"
  echo "Publishing ${PACKAGE_NAME}@${VERSION} with ${publish_tag} tag"
  publish_npm_package_with_retry recover "${PACKAGE_NAME}" "${PUBLISH_SPEC}" \
    --provenance --access public --tag "${publish_tag}"
}

release_publish_package_dir() {
  PACKAGE_DIR="$1"
  PUBLISH_SPEC="${2:-${PACKAGE_DIR}}"
  PACKAGE_NAME="$(jq -r '.name' "${PACKAGE_DIR}/package.json")"
  echo "Publishing ${PACKAGE_NAME}@${VERSION}"
  # Stable releases fail closed: a name@version that already exists on npm can
  # never be attributed to this workflow, so conflict retries must not accept
  # it via registry metadata such as gitHead.
  publish_npm_package_with_retry fail-closed "${PACKAGE_NAME}" "${PUBLISH_SPEC}" \
    --provenance --access public \
    && PUBLISH_STATUS=0 || PUBLISH_STATUS=$?

  if [[ "${PUBLISH_STATUS}" -ne 0 ]]; then
    exit "${PUBLISH_STATUS}"
  fi

}

# Call only while holding the workflow's shared RC publication concurrency
# group. Prefer-online revalidates registry state instead of a cached tag.
# Older immutable versions remain publishable without moving the public rc tag.
lookup_npm_rc_tag() {
  local package_name="$1" tags
  if ! tags="$(npm dist-tag ls "${package_name}" --prefer-online --fetch-timeout="${NPM_GIT_HEAD_LOOKUP_TIMEOUT_MS}" --fetch-retries=0 2>&1)"; then
    if is_npm_package_not_found "${tags}"; then
      tags=''
    else
      echo "::error::npm rc tag lookup failed for ${package_name}." >&2
      sanitize_npm_lookup_output "${tags}" >&2
      return 1
    fi
  fi
  # npm dist-tag ls prints "tag: version" even with --json.
  printf '%s\n' "${tags}" | sed -n 's/^rc: //p'
}

# The same rc_key as rc_tag_for_package and the dispatch guard; a test keeps
# the three copies identical.
# shellcheck disable=SC2016 # jq program, not shell expansion
RC_KEY_JQ='
  def rc_key:
    capture("^(?<major>0|[1-9][0-9]*)\\.(?<minor>0|[1-9][0-9]*)\\.(?<patch>0|[1-9][0-9]*)-(?<pre>[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)$") as $version
    | ([$version.major, $version.minor, $version.patch] | map([length, .]))
      + [($version.pre | split(".") | map(
          if test("^[0-9]+$") then
            if test("^(0|[1-9][0-9]*)$") then [0, length, .]
            else error("Numeric prerelease identifiers cannot have leading zeroes") end
          else [1, .] end
        ))];
'

rc_tag_for_package() {
  local current_rc
  current_rc="$(lookup_npm_rc_tag "$1")" || return 1
  jq -ner --arg candidate "$VERSION" --arg current "${current_rc}" --arg mode "${2:-publish}" '
    # Compare integer components by digit count then digits, without losing
    # precision or sorting 10 before 9. Reject unexpected tag formats.
    def rc_key:
      capture("^(?<major>0|[1-9][0-9]*)\\.(?<minor>0|[1-9][0-9]*)\\.(?<patch>0|[1-9][0-9]*)-(?<pre>[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)$") as $version
      | ([$version.major, $version.minor, $version.patch] | map([length, .]))
        + [($version.pre | split(".") | map(
            if test("^[0-9]+$") then
              if test("^(0|[1-9][0-9]*)$") then [0, length, .]
              else error("Numeric prerelease identifiers cannot have leading zeroes") end
            else [1, .] end
          ))];
    ($candidate | rc_key) as $next
    | if $mode == "dispatch" then
        if $current == $candidate then "true"
        elif $current != "" and ($current | rc_key) > $next then "false"
        else error("Published RC tag does not match the dispatch candidate") end
      elif $current == "" then "rc"
      elif ($current | rc_key) > $next then "rc-history"
      else "rc" end
  '
}

run_rc_publish() {
  require_env VERSION GITHUB_SHA NPM_PACK_DIR
  validate_npm_core_publish_suspended
  verify_npm_compatibility_artifact

  if [[ "${NPM_MAINTENANCE_RELEASE:-false}" == "true" ]]; then
    # Check the entire batch before publishing any immutable package.
    for PACKAGE_DIR in $(package_dirs); do
      PACKAGE_NAME="$(jq -r '.name' "${PACKAGE_DIR}/package.json")"
      if [[ "$(rc_tag_for_package "${PACKAGE_NAME}")" != "rc-history" ]]; then
        echo "::error::Maintenance versions must be older than every current rc tag." >&2
        return 1
      fi
      ensure_rc_version_absent_or_matches_commit "${PACKAGE_NAME}" fail-closed || return $?
    done
  fi

  NPM_GIT_HEAD_WAIT_INITIAL_SPENT_SECONDS="$NPM_GIT_HEAD_WAIT_SPENT_SECONDS" \
  deno run --config=scripts/test.deno.json --frozen --allow-read --allow-write --allow-run=bash --allow-env \
    scripts/ci/publish-rc-packages.ts $(package_dirs)
  # The required read-only registry validator checks immutable identities and
  # RC tags after propagation, before the locked dispatch gate can deploy.
}

# The publisher lock serializes RC runs, but npm can acknowledge a publish
# minutes before the version and its rc tag become visible. A run that
# released the lock on the acknowledgement let the next run read a stale rc
# tag, publish an older version with --tag rc, and move rc backwards when that
# write landed last (veryfront-issue-inbox#4564). Hold the lock until every
# package of this run is visible in its uncached abbreviated packument with rc
# at or above the package's highest prerelease, for two consecutive rounds in
# which the whole batch is settled.
# Trusted publishing cannot write dist-tags, so this only waits; it never
# moves a tag, and validation stays read-only.
NPM_RC_TAG_SETTLE_ROUNDS="${NPM_RC_TAG_SETTLE_ROUNDS:-72}"
NPM_RC_TAG_SETTLE_DELAY_SECONDS="${NPM_RC_TAG_SETTLE_DELAY_SECONDS:-10}"

# Prints "wait", "settled" or "lagging <version>" for one packument document.
# With "prior", this run has not published yet: only require rc at the highest
# visible prerelease, so an earlier run whose write is still landing blocks it.
# With "abandon", an earlier run's version that npm does not show prints
# "absent" instead of "wait"; a visible one must settle as with "own".
rc_tag_settle_decision() {
  jq -er --arg candidate "${VERSION}" --arg scope "${1:-own}" "${RC_KEY_JQ}"'
    # Any prerelease CI published can carry a delayed --tag rc write, whatever
    # its family. CI always publishes with provenance, so versions without
    # npm attestations, such as the manual bootstrap publish, are ignored, as
    # are versions rc_key cannot order.
    # The candidate of this run always counts. If npm stops exposing
    # attestations in this document, nothing is trusted: fail closed.
    (."dist-tags".rc // "") as $rc
    | ([(.versions // {})[] | select(.dist.attestations != null)] | length) as $attested
    | [(.versions // {} | to_entries[])
        | select(.value.dist.attestations != null or .key == $candidate) | .key
        | select(test("-"))
        | select((try rc_key catch null) != null)] as $line
    # Before its first trusted RC, a bootstrapped package may carry its
    # prerelease under another tag; with no rc there is nothing to lag.
    | if $scope == "prior" and $rc == "" then "settled"
      elif $attested == 0
        and ([(.versions // {} | keys[]) | select(test("-") and . != $candidate)] | length) > 0
      then "unknown"
      elif $scope == "own" and ($line | index($candidate)) == null then "wait"
      elif $scope == "abandon" and ($line | index($candidate)) == null then "absent"
      elif ($line | length) == 0 then "settled"
      else ($line | max_by(rc_key)) as $highest
      | if $rc != "" and ($rc | rc_key) >= ($highest | rc_key) then "settled"
        else "lagging \($highest)" end
      end
  '
}

fetch_npm_abbreviated_packument() {
  local package_name="$1" registry path response status
  registry="${2-$(npm config get registry 2>/dev/null)}" || return 1
  [[ -n "${registry}" ]] || return 1
  path="$(jq -nr --arg name "${package_name}" '$name | @uri')" || return 1
  response="$(curl --silent --max-time "$(( (NPM_GIT_HEAD_LOOKUP_TIMEOUT_MS + 999) / 1000 ))" \
    --header 'Cache-Control: no-cache' \
    --header 'Accept: application/vnd.npm.install-v1+json' \
    --write-out $'\n%{http_code}' "${registry%/}/${path}" 2>/dev/null)" || return 1
  status="${response##*$'\n'}"
  # 2 means npm confirmed the package has never been published.
  if [[ "${status}" == 404 ]]; then return 2; fi
  if [[ "${status}" != 200 ]]; then return 1; fi
  printf '%s' "${response%$'\n'*}"
}

# Shadow reads only: record visibility without affecting the settlement gate.
measure_rc_endpoint_visibility() {
  local package_name="$1" round="$2" workdir="$3" registry path response endpoint
  registry="$(npm config get registry 2>/dev/null)" || return 0
  [[ -n "${registry}" ]] || return 0
  path="$(jq -nr --arg name "${package_name}" '$name | @uri')" || return 0
  for endpoint in version-attested dist-tags-rc; do
    (
      local url
      if [[ "${endpoint}" == version-attested ]]; then
        url="${registry%/}/${path}/${VERSION}"
      else
        url="${registry%/}/-/package/${path}/dist-tags"
      fi
      response="$(curl --silent --max-time 2 \
        --header 'Cache-Control: no-cache' --write-out $'\n%{http_code}' "${url}" 2>/dev/null)" || return 0
      [[ "${response##*$'\n'}" == 200 ]] || return 0
      if [[ "${endpoint}" == version-attested ]]; then
        jq -e --arg name "${package_name}" --arg candidate "${VERSION}" \
          '.name == $name and .version == $candidate and .dist.attestations != null' \
          <<< "${response%$'\n'*}" >/dev/null 2>&1 || return 0
      else
        jq -e --arg candidate "${VERSION}" "${RC_KEY_JQ}"'(.rc | rc_key) >= ($candidate | rc_key)' \
          <<< "${response%$'\n'*}" >/dev/null 2>&1 || return 0
      fi
      record_rc_visibility "${package_name}" "${endpoint}" "${round}" "${workdir}"
    ) &
  done
  wait
}

record_rc_visibility() {
  local package_name="$1" endpoint="$2" round="$3" workdir="$4" key
  key="$(jq -nr --arg name "${package_name}" '$name | @uri')" || return 0
  if [[ ! -e "${workdir}/visibility.${VERSION}.${key}.${endpoint}" ]]; then
    touch "${workdir}/visibility.${VERSION}.${key}.${endpoint}" || return 0
    echo "${package_name}@${VERSION} ${endpoint} first-visible round=${round}"
  fi
}

# Read the union of the recorded package sets once per round. Each child
# writes its own document and HTTP outcome. A missing result is never a 404.
fetch_rc_packuments() {
  local workdir="$1" entry package_name index=0 pid failed=false registry
  local -a pids=()
  shift
  for entry in "$@"; do
    cat "${workdir}/${entry%% *}.packages" || exit 1
  done | sed '/^$/d' | LC_ALL=C sort -u > "${workdir}/names" || return 1
  # Avoid starting a copy of npm for every package at once.
  registry="$(npm config get registry 2>/dev/null)" || registry=""
  while IFS= read -r package_name; do
    index=$((index + 1))
    (
      fetch_status=0
      fetch_npm_abbreviated_packument "${package_name}" "${registry}" > "${workdir}/packument.${index}" || fetch_status=$?
      echo "${fetch_status}" > "${workdir}/packument.${index}.status"
    ) &
    pids+=("$!")
  done < "${workdir}/names"
  [[ "${#pids[@]}" -gt 0 ]] || return 1
  for pid in "${pids[@]}"; do
    wait "${pid}" || failed=true
  done
  [[ "${failed}" == false ]]
}

# own: after publishing, wait for this run's versions and rc tags.
# prior: before choosing any tag, refuse to publish while an earlier run's rc
# write is still landing. A publisher that timed out in its own settle wait
# releases the lock, so this check must not trust that it held (#4564).
run_rc_tag_settle() (
  local scope="${1:-own}" deferred="${2:-false}" package_dir
  require_env VERSION
  validate_npm_core_publish_suspended || return 1
  case "${scope}" in
    own | prior | abandon) ;;
    *)
      echo "::error::Unknown rc tag settle scope \"${scope}\"." >&2
      return 1
      ;;
  esac
  if [[ "${NPM_MAINTENANCE_RELEASE:-false}" == "true" && "${scope}" == own ]]; then
    echo "Maintenance releases never move the rc tag; skipping the rc tag settle wait."
    return 0
  fi
  # Keep workdir in the subshell. Bash 3.2 can clear locals before EXIT.
  workdir="$(mktemp -d)" || return 1
  trap 'rm -rf -- "${workdir}"' EXIT
  if [[ -n "${RC_SETTLE_PACKAGES:-}" ]]; then
    printf '%s\n' "${RC_SETTLE_PACKAGES}" > "${workdir}/current.packages" || return 1
  else
    package_dirs | while IFS= read -r package_dir; do
      jq -er '.name' "${package_dir}/package.json" || exit 1
    done > "${workdir}/current.packages" || return 1
  fi
  settle_rc_batch "${scope}" "${deferred}" "${workdir}" "current - ${VERSION}"
)

# Each entry is "<artifact id> <run id> <version>". Evaluate every pending
# intent against the same fresh snapshot. Keep the consecutive-round count
# per intent, since a delayed tag write can reset one without affecting others.
settle_rc_batch() {
  local scope="$1" deferred="$2" workdir="$3"
  shift 3
  local -a entries=("$@") clean=() pids=()
  local round i artifact_id run_id candidate status failed
  for round in $(seq 1 "${NPM_RC_TAG_SETTLE_ROUNDS}"); do
    if [[ "${scope}" != own ]]; then
      fetch_rc_packuments "${workdir}" "${entries[@]}" || return 1
    fi
    for i in "${!entries[@]}"; do
      read -r artifact_id run_id candidate <<< "${entries[i]}"
      VERSION="${candidate}" check_rc_tag_round "${scope}" "${deferred}" "${workdir}" \
        "${artifact_id}" "${round}" "${clean[i]:-false}" "${run_id}" &
      pids[i]=$!
    done
    # Always reap the whole round. A hard error takes precedence over a hold.
    failed=0
    for i in "${!entries[@]}"; do
      status=0
      wait "${pids[i]}" || status=$?
      if [[ "${status}" -eq 0 ]]; then
        if [[ "${clean[i]:-false}" == true ]]; then
          unset 'entries[i]'
        else
          clean[i]=true
        fi
        continue
      fi
      clean[i]=false
      if [[ "${status}" -ne "${RC_NOT_SETTLED_STATUS}" ]]; then
        failed=1
      elif [[ "${deferred}" != true && "${round}" -lt "${NPM_RC_TAG_SETTLE_ROUNDS}" ]]; then
        continue
      elif [[ "${failed}" -eq 0 ]]; then
        failed="${RC_NOT_SETTLED_STATUS}"
      fi
      if [[ "${scope}" == abandon && "${entries[i]%% *}" != current ]]; then
        read -r artifact_id run_id candidate <<< "${entries[i]}"
        refuse_rc_intent "${artifact_id}" "${run_id}" "${candidate}"
      fi
    done
    [[ "${failed}" -eq 0 ]] || return "${failed}"
    [[ "${#entries[@]}" -gt 0 ]] || return 0
    sleep "${NPM_RC_TAG_SETTLE_DELAY_SECONDS}"
  done
  return "${RC_NOT_SETTLED_STATUS}"
}

# A previously deferred intent can stop at the first blocker. A clean round
# only settles the intent if the previous round was also clean.
check_rc_tag_round() {
  local scope="$1" deferred="$2" workdir="$3" artifact_id="$4" round="$5" was_clean="$6" run_id="$7"
  local -a unsettled=() absent=()
  local package_name index document decision target fetch_status
  while IFS= read -r package_name; do
    [[ -n "${package_name}" ]] || continue
    if [[ "${deferred}" == true && "${#unsettled[@]}" -gt 0 ]]; then
      break
    fi
    if [[ "${scope}" == own ]]; then
      fetch_status=0
      if [[ "${package_name}" == veryfront ]]; then
        measure_rc_endpoint_visibility "${package_name}" "${round}" "${workdir}" &
        local measurement_pid=$!
        document="$(fetch_npm_abbreviated_packument "${package_name}")" || fetch_status=$?
        wait "${measurement_pid}" || true
      else
        document="$(fetch_npm_abbreviated_packument "${package_name}")" || fetch_status=$?
      fi
    else
      index="$(grep -nxF -- "${package_name}" "${workdir}/names" | cut -d: -f1)" || return 1
      read -r fetch_status < "${workdir}/packument.${index}.status" || return 1
      document="$(<"${workdir}/packument.${index}")" || return 1
    fi
    if [[ "${fetch_status}" -eq 2 && "${scope}" == prior ]]; then
      # A package npm has never seen has no earlier rc write to wait for.
      continue
    fi
    if [[ "${fetch_status}" -eq 2 && "${scope}" == abandon ]]; then
      absent+=("${package_name}")
      continue
    fi
    if [[ "${fetch_status}" -eq 2 ]]; then
      echo "${package_name} is not on npm yet (round ${round}/${NPM_RC_TAG_SETTLE_ROUNDS})."
      unsettled+=("${package_name}")
      continue
    fi
    if [[ "${fetch_status}" -ne 0 ]]; then
      echo "::warning::Could not read the npm packument for ${package_name}; retrying."
      unsettled+=("${package_name}")
      continue
    fi
    if ! decision="$(printf '%s' "${document}" | rc_tag_settle_decision "${scope}")"; then
      echo "::error::Could not evaluate the rc tag for ${package_name}@${VERSION}." >&2
      return 1
    fi
    case "${decision}" in
      settled)
        if [[ "${scope}" == own && "${package_name}" == veryfront ]]; then
          record_rc_visibility "${package_name}" packument-settled "${round}" "${workdir}"
        fi
        ;;
      absent)
        if [[ "${scope}" != abandon ]]; then
          echo "::error::Unexpected rc tag decision \"${decision}\" for ${package_name}." >&2
          return 1
        fi
        absent+=("${package_name}")
        ;;
      unknown)
        echo "::warning::npm shows no attestations for ${package_name}, so its CI-published RCs cannot be told apart; retrying (round ${round}/${NPM_RC_TAG_SETTLE_ROUNDS})."
        unsettled+=("${package_name}")
        ;;
      wait)
        echo "${package_name}@${VERSION} is not visible on npm yet (round ${round}/${NPM_RC_TAG_SETTLE_ROUNDS})."
        unsettled+=("${package_name}")
        ;;
      lagging\ *)
        target="${decision#lagging }"
        echo "${package_name} rc is behind ${target}; waiting for npm to apply the rc tag (round ${round}/${NPM_RC_TAG_SETTLE_ROUNDS})."
        unsettled+=("${package_name}")
        ;;
      *)
        echo "::error::Unexpected rc tag decision \"${decision}\" for ${package_name}." >&2
        return 1
        ;;
    esac
  done < "${workdir}/${artifact_id}.packages" || return 1
  if [[ "${#unsettled[@]}" -eq 0 ]]; then
    if [[ "${was_clean}" == true ]]; then
      echo "rc tags are settled for every published package (${scope})."
      if [[ "${scope}" == abandon && "${artifact_id}" == current && -n "${RC_ABANDONED_PACKAGES_FILE:-}" ]]; then
        : > "${RC_ABANDONED_PACKAGES_FILE}" || return 1
        if [[ "${#absent[@]}" -gt 0 ]]; then
          printf '%s\n' "${absent[@]}" > "${RC_ABANDONED_PACKAGES_FILE}" || return 1
        fi
      elif [[ "${scope}" == abandon && "${run_id}" != - && "${#absent[@]}" -gt 0 ]]; then
        echo "::warning::Run ${run_id} recorded ${VERSION} more than $((NPM_RC_INTENT_ABANDON_AFTER_SECONDS / 3600)) hours ago and npm still does not show it for: ${absent[*]}. Treating that publication as abandoned. If it lands later, rc falls behind and publishing stops until rc is corrected."
      fi
      return 0
    fi
    [[ "${round}" -lt "${NPM_RC_TAG_SETTLE_ROUNDS}" ]] && return 0
    unsettled=("(settled only in the final round)")
  elif [[ "${deferred}" == true ]]; then
    echo "Previously deferred intent is still blocked by ${unsettled[*]}."
    return "${RC_NOT_SETTLED_STATUS}"
  elif [[ "${round}" -lt "${NPM_RC_TAG_SETTLE_ROUNDS}" ]]; then
    return "${RC_NOT_SETTLED_STATUS}"
  fi
  if [[ "${scope}" == prior ]]; then
    echo "::error::An earlier RC's rc tag has not settled after ${NPM_RC_TAG_SETTLE_ROUNDS} rounds: ${unsettled[*]}. Refusing to publish ${VERSION}, because a stale rc would let it move rc backwards." >&2
  else
    echo "::error::rc tags did not settle at or above ${VERSION} after ${NPM_RC_TAG_SETTLE_ROUNDS} rounds: ${unsettled[*]}" >&2
  fi
  return "${RC_NOT_SETTLED_STATUS}"
}

# Before its first npm write, every RC publisher uploads an
# rc-publication-intent artifact naming its version and packages, and after its
# own settle wait succeeds an rc-publication-settled artifact. An intent without
# a settled artifact belongs to a run that failed, was cancelled or lost its
# runner, whose write can still land and move rc backwards (issue-inbox#4564).
# Refuse to publish until every such version is visible with rc at or above it.
# To clear one, re-run that run's prerelease job, or delete its intent artifact
# once you have checked that its version will never land.
#
# npm's publish-time scanning can hold an acknowledged version for hours before
# showing it, and asks publishers to contact support only once 24 hours have
# passed. An intent whose version never appears would block every later run
# until the artifact expires. Once an intent is older than
# NPM_RC_INTENT_ABANDON_AFTER_SECONDS, twice that 24-hour window, a package
# whose version npm still does not show is treated as abandoned and no longer
# blocks. Waiting out the window is deliberate: a held version that is
# released lands with the rc tag, so abandoning it early would let rc move
# backwards. Every
# version of the intent that npm does show must still settle. If an abandoned
# version lands later with the rc tag, rc is then behind the highest RC and the
# prior check refuses to publish until rc is corrected, so a late write can
# never pass unnoticed.
RC_INTENT_ARTIFACT="rc-publication-intent"
# Exit status when npm has not yet shown what was asked for within the rounds:
# a publication npm may still land, as opposed to an error.
RC_NOT_SETTLED_STATUS=75
RC_SETTLED_ARTIFACT="rc-publication-settled"
NPM_RC_INTENT_ABANDON_AFTER_SECONDS="${NPM_RC_INTENT_ABANDON_AFTER_SECONDS:-172800}"
NPM_RC_HOLD_ALERT_AFTER_SECONDS="${NPM_RC_HOLD_ALERT_AFTER_SECONDS:-7200}"

# Record the version and exact package set this run is about to publish, and
# say through GITHUB_OUTPUT (record-intent) whether to upload it. A re-run
# attempt keeps the run id. Its earlier attempt's intent stays as it is,
# because replacing it deletes it before the new upload is durable, and a lost
# runner in between would hide writes that can still land.
run_rc_publication_marker() {
  require_env VERSION
  local marker_dir="${1:-}" package_dir run_id
  if [[ -z "${marker_dir}" ]]; then
    echo "::error::rc-publication-marker needs a directory." >&2
    return 1
  fi
  require_env GITHUB_REPOSITORY GITHUB_RUN_ID
  local earlier artifact_id earlier_version earlier_packages="" earlier_found=false
  mkdir -p "${marker_dir}"
  printf '%s\n' "${VERSION}" > "${marker_dir}/version"
  while IFS= read -r package_dir; do
    jq -r '.name' "${package_dir}/package.json"
  done < <(package_dirs) | grep -v '^$' | sort -u > "${marker_dir}/packages"
  if ! earlier="$(gh api --paginate \
    "repos/${GITHUB_REPOSITORY}/actions/artifacts?name=${RC_INTENT_ARTIFACT}&per_page=100" \
    --jq '.artifacts[] | select(.expired | not) | "\(.id) \(.workflow_run.id)"')"; then
    echo "::error::Could not list ${RC_INTENT_ARTIFACT} artifacts; refusing to publish ${VERSION}." >&2
    return 1
  fi
  while read -r artifact_id run_id; do
    if [[ -z "${artifact_id}" || "${run_id}" != "${GITHUB_RUN_ID}" ]]; then
      continue
    fi
    if ! [[ "${artifact_id}" =~ ^[0-9]+$ ]] ||
      ! gh api "repos/${GITHUB_REPOSITORY}/actions/artifacts/${artifact_id}/zip" > "${marker_dir}.earlier.zip" ||
      ! earlier_version="$(unzip -p "${marker_dir}.earlier.zip" version)" ||
      [[ "${earlier_version%$'\n'}" != "${VERSION}" ]] ||
      ! earlier_packages+="$(unzip -p "${marker_dir}.earlier.zip" packages)"$'\n'; then
      echo "::error::Could not read the earlier attempt's ${RC_INTENT_ARTIFACT} artifact ${artifact_id} for ${VERSION}; refusing to publish." >&2
      return 1
    fi
    earlier_found=true
  done <<< "${earlier}"
  if [[ "${earlier_found}" == true ]]; then
    # Settle every package the earlier attempt may have written, even if this
    # attempt publishes fewer.
    earlier_packages="$(grep -v '^$' <<< "${earlier_packages}" | sort -u)"
    if [[ -n "$(comm -13 <(printf '%s\n' "${earlier_packages}") "${marker_dir}/packages")" ]]; then
      echo "::error::This attempt would publish packages that the earlier attempt's ${RC_INTENT_ARTIFACT} for ${VERSION} does not name, and replacing that intent is not safe. Start a new run instead." >&2
      return 1
    fi
    printf '%s\n' "${earlier_packages}" > "${marker_dir}/packages"
    echo "An earlier attempt of this run already recorded this intent; keeping it."
  fi
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    if [[ "${earlier_found}" == true ]]; then
      echo "record-intent=false" >> "${GITHUB_OUTPUT}"
    else
      echo "record-intent=true" >> "${GITHUB_OUTPUT}"
    fi
  fi
}

# Writes one line "<artifact id> <run id> <intent epoch> <version>" per
# rc-publication-intent artifact of another run without a later settled
# artifact, and that intent's packages to <workdir>/<artifact id>.packages.
# Fails on anything it cannot read, so callers fail closed.
read_unsettled_rc_intents() {
  local workdir="$1" intents settled artifact_id run_id intent_at pending_version pending_packages intent_epoch
  if ! intents="$(gh api --paginate \
    "repos/${GITHUB_REPOSITORY}/actions/artifacts?name=${RC_INTENT_ARTIFACT}&per_page=100" \
    --jq '.artifacts[] | select(.expired | not) | "\(.id) \(.workflow_run.id) \(.created_at)"')" ||
    ! settled="$(gh api --paginate \
      "repos/${GITHUB_REPOSITORY}/actions/artifacts?name=${RC_SETTLED_ARTIFACT}&per_page=100" \
      --jq '.artifacts[] | "\(.workflow_run.id) \(.created_at)"')"; then
    echo "::error::Could not list RC publication artifacts." >&2
    return 1
  fi
  while read -r artifact_id run_id intent_at; do
    if [[ -z "${artifact_id}" || "${run_id}" == "${GITHUB_RUN_ID:-}" ]]; then
      continue
    fi
    # A re-run attempt keeps the run id and its earlier attempt's intent, so
    # only a settled artifact uploaded after this intent settles it.
    if awk -v run="${run_id}" -v at="${intent_at}" \
      '$1 == run && $2 >= at { found = 1 } END { exit !found }' <<< "${settled}"; then
      continue
    fi
    if ! [[ "${artifact_id}" =~ ^[0-9]+$ ]] ||
      ! gh api "repos/${GITHUB_REPOSITORY}/actions/artifacts/${artifact_id}/zip" > "${workdir}/${artifact_id}.zip" ||
      ! pending_version="$(unzip -p "${workdir}/${artifact_id}.zip" version)" ||
      ! pending_packages="$(unzip -p "${workdir}/${artifact_id}.zip" packages)"; then
      echo "::error::Could not read ${RC_INTENT_ARTIFACT} artifact ${artifact_id} from run ${run_id}." >&2
      return 1
    fi
    pending_version="${pending_version%$'\n'}"
    if ! [[ "${pending_version}" =~ ^[0-9]+\.[0-9]+\.[0-9]+-[0-9A-Za-z.-]+$ ]]; then
      echo "::error::${RC_INTENT_ARTIFACT} artifact ${artifact_id} from run ${run_id} names an invalid version." >&2
      return 1
    fi
    if [[ -z "${pending_packages//[[:space:]]/}" ]] ||
      grep -qvE '^(@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*$' <<< "${pending_packages}"; then
      echo "::error::${RC_INTENT_ARTIFACT} artifact ${artifact_id} from run ${run_id} names invalid packages." >&2
      return 1
    fi
    # An unreadable creation time never makes an intent old enough to abandon.
    if ! intent_epoch="$(jq -nr --arg at "${intent_at}" '$at | fromdateiso8601' 2>/dev/null)" ||
      ! [[ "${intent_epoch}" =~ ^[0-9]+$ ]]; then
      echo "::error::${RC_INTENT_ARTIFACT} artifact ${artifact_id} from run ${run_id} has no readable creation time." >&2
      return 1
    fi
    printf '%s\n' "${pending_packages}" > "${workdir}/${artifact_id}.packages"
    printf '%s %s %s %s\n' "${artifact_id}" "${run_id}" "${intent_epoch}" "${pending_version}"
  done <<< "${intents}"
}

read_current_epoch() {
  local now="${NPM_RC_NOW_EPOCH_SECONDS:-$(date -u +%s)}"
  if ! [[ "${now}" =~ ^[0-9]+$ ]]; then
    echo "::error::Could not read the current time." >&2
    return 1
  fi
  printf '%s\n' "${now}"
}

refuse_rc_intent() {
  local artifact_id="$1" run_id="$2" pending_version="$3"
  echo "::error::Run ${run_id} may still land ${pending_version} on npm. Refusing to publish ${VERSION}. Re-run that run's prerelease job, or delete intent artifact ${artifact_id} once ${pending_version} can no longer land." >&2
}

run_rc_unsettled_check() (
  require_env VERSION GITHUB_REPOSITORY GITHUB_RUN_ID
  local unsettled artifact_id run_id intent_epoch pending_version pending_packages settle_status
  local now deferred markers entry
  local -a abandoned=() recent=()
  if ! [[ "${NPM_RC_INTENT_ABANDON_AFTER_SECONDS}" =~ ^[1-9][0-9]*$ ]]; then
    echo "::error::NPM_RC_INTENT_ABANDON_AFTER_SECONDS must be a positive whole number of seconds." >&2
    return 1
  fi
  if ! now="$(read_current_epoch)"; then
    echo "::error::Refusing to publish ${VERSION}." >&2
    return 1
  fi
  # Keep workdir in the subshell. Bash 3.2 can clear locals before EXIT.
  workdir="$(mktemp -d)" || return 1
  trap 'rm -rf -- "${workdir}"' EXIT
  if ! unsettled="$(read_unsettled_rc_intents "${workdir}")"; then
    echo "::error::Refusing to publish ${VERSION}." >&2
    return 1
  fi
  local active="${RC_PUBLICATION_MARKER:-${workdir}/rc-publication}.deferred"
  while read -r artifact_id run_id intent_epoch pending_version; do
    [[ -n "${artifact_id}" ]] || continue
    if (( now - intent_epoch >= NPM_RC_INTENT_ABANDON_AFTER_SECONDS )); then
      echo "Run ${run_id} did not confirm ${pending_version} on npm; checking that it has landed."
      abandoned+=("${artifact_id} ${run_id} ${pending_version}")
    else
      recent+=("${artifact_id} ${run_id} ${pending_version}")
    fi
  done <<< "${unsettled}"
  if [[ "${#abandoned[@]}" -gt 0 ]]; then
    validate_npm_core_publish_suspended || return 1
    settle_rc_batch abandon false "${workdir}" "${abandoned[@]}" || return $?
  fi
  # Only one recent intent at a time can own the deferral marker.
  for entry in "${recent[@]:-}"; do
    [[ -n "${entry}" ]] || continue
    read -r artifact_id run_id pending_version <<< "${entry}"
    pending_packages="$(cat "${workdir}/${artifact_id}.packages")" || return 1
    deferred=false
    if ! markers="$(gh api --paginate \
      "repos/${GITHUB_REPOSITORY}/actions/artifacts?name=rc-publication-deferred-${artifact_id}&per_page=100" \
      --jq '.artifacts[] | select(.expired | not) | .id')"; then
      echo "::error::Could not list deferrals for intent ${artifact_id}." >&2
      return 1
    elif [[ -n "${markers}" ]]; then
      deferred=true
    else
      # The workflow deadline can interrupt the wait before it returns 75.
      # Leave the active ID for the caller, clearing it on settlement.
      printf '%s\n' "${artifact_id}" > "${active}"
    fi
    echo "Run ${run_id} did not confirm ${pending_version} on npm; checking that it has landed."
    settle_status=0
    VERSION="${pending_version}" RC_SETTLE_PACKAGES="${pending_packages}" NPM_MAINTENANCE_RELEASE=false \
      run_rc_tag_settle own "${deferred}" || settle_status=$?
    if [[ "${settle_status}" -ne 0 ]]; then
      refuse_rc_intent "${artifact_id}" "${run_id}" "${pending_version}"
      if [[ "${settle_status}" -eq "${RC_NOT_SETTLED_STATUS}" ]]; then
        return "${RC_NOT_SETTLED_STATUS}"
      fi
      return 1
    fi
    : > "${active}"
  done
  echo "Every earlier RC publication has settled."
)

# Succeeds when the `npm RC publication` job of a run concluded as a failure,
# which is a publication that stopped partway, not a version npm holds. Reading
# the jobs is best effort: when they cannot be read the publication is reported
# as acknowledged, as before.
rc_publication_job_failed() {
  local failed
  failed="$(gh api "repos/${GITHUB_REPOSITORY}/actions/runs/$1/jobs?per_page=100" \
    --jq '[.jobs[] | select((.name | startswith("npm RC publication")) and .conclusion == "failure")] | length' \
    2>/dev/null)" || return 1
  [[ "${failed}" =~ ^[0-9]+$ && "${failed}" -gt 0 ]]
}

# Report every RC publication npm acknowledged at least
# NPM_RC_HOLD_ALERT_AFTER_SECONDS ago and has not settled, as one JSON line
# {version, run_id, recorded_at, publication_failed, missing: [package names],
# details: [reasons]} per publication. publication_failed is true when the
# publishing job itself failed, so the packages need that run re-run, not a wait. A package is unsettled while npm does not show the version,
# while its rc tag is behind (which also keeps later RCs off npm), or while its
# packument cannot be read, so an outage is reported rather than hidden.
# Prints nothing when every publication has settled. Each package is read once,
# all in parallel, so the report fits the watch deadline during an npm outage.
run_rc_hold_report() {
  require_env GITHUB_REPOSITORY
  local now unsettled workdir artifact_id run_id intent_epoch pending_version package_name index decision publication_failed
  local -a missing=() details=()
  if ! [[ "${NPM_RC_HOLD_ALERT_AFTER_SECONDS}" =~ ^[1-9][0-9]*$ ]]; then
    echo "::error::NPM_RC_HOLD_ALERT_AFTER_SECONDS must be a positive whole number of seconds." >&2
    return 1
  fi
  now="$(read_current_epoch)" || return 1
  workdir="$(mktemp -d)"
  unsettled="$(read_unsettled_rc_intents "${workdir}")" || return 1
  local -a due=()
  while read -r artifact_id run_id intent_epoch pending_version; do
    [[ -n "${artifact_id}" ]] || continue
    if (( now - intent_epoch >= NPM_RC_HOLD_ALERT_AFTER_SECONDS )); then
      due+=("${artifact_id} ${run_id} ${intent_epoch} ${pending_version}")
    fi
  done <<< "${unsettled}"
  [[ "${#due[@]}" -gt 0 ]] || return 0
  local entry
  fetch_rc_packuments "${workdir}" "${due[@]}" || return 1
  for entry in "${due[@]}"; do
    read -r artifact_id run_id intent_epoch pending_version <<< "${entry}"
    missing=()
    details=()
    while IFS= read -r package_name; do
      [[ -n "${package_name}" ]] || continue
      index="$(grep -nxF -- "${package_name}" "${workdir}/names" | cut -d: -f1)"
      decision=unreadable
      if [[ "$(cat "${workdir}/packument.${index}.status" 2>/dev/null)" == 0 ]]; then
        decision="$(VERSION="${pending_version}" rc_tag_settle_decision own < "${workdir}/packument.${index}" 2>/dev/null)" ||
          decision=unreadable
      fi
      case "${decision}" in
        settled) continue ;;
        wait) details+=("${package_name}: npm does not show ${pending_version}") ;;
        lagging\ *) details+=("${package_name}: rc is behind ${decision#lagging }") ;;
        unknown) details+=("${package_name}: npm shows no attestations to order its RCs") ;;
        *) details+=("${package_name}: the npm packument could not be read") ;;
      esac
      missing+=("${package_name}")
    done < "${workdir}/${artifact_id}.packages"
    if [[ "${#missing[@]}" -gt 0 ]]; then
      publication_failed=false
      if rc_publication_job_failed "${run_id}"; then publication_failed=true; fi
      jq -cn \
        --arg version "${pending_version}" --arg run_id "${run_id}" \
        --argjson publication_failed "${publication_failed}" \
        --arg recorded_at "$(jq -nr --argjson epoch "${intent_epoch}" '$epoch | todateiso8601')" \
        --argjson missing "$(printf '%s\n' "${missing[@]}" | jq -R . | jq -cs .)" \
        --argjson details "$(printf '%s\n' "${details[@]}" | jq -R . | jq -cs .)" \
        '{version: $version, run_id: $run_id, recorded_at: $recorded_at, publication_failed: $publication_failed, missing: $missing, details: $details}'
    fi
  done
}

# Each child uses its own shell state and the parent's verified canonical artifact.
run_rc_publish_package() {
  require_env VERSION GITHUB_SHA NPM_PACK_DIR
  validate_npm_core_publish_suspended
  PACKAGE_DIR="$1"
  if [[ "${PACKAGE_DIR}" == "npm" ]] && npm_core_publish_suspended; then
    echo "::error::npm publication of veryfront is suspended; refusing to publish the root package." >&2
    return 1
  fi
  PUBLISH_SPEC="$(canonical_tarball_for_package_dir "${PACKAGE_DIR}")" || PUBLISH_SPEC=""
  if [[ -z "${PUBLISH_SPEC}" ]]; then
    PACKAGE_NAME="$(jq -r '.name' "${PACKAGE_DIR}/package.json")"
    echo "::error::Canonical npm publish spec for ${PACKAGE_NAME} is empty. Ensure manifest.json contains exactly one matching package entry." >&2
    return 1
  fi
  PACKAGE_NAME="$(jq -r '.name' "${PACKAGE_DIR}/package.json")"
  RC_PUBLISH_TAG="$(rc_tag_for_package "${PACKAGE_NAME}")"
  if [[ "${NPM_MAINTENANCE_RELEASE:-false}" == "true" && "${RC_PUBLISH_TAG}" != "rc-history" ]]; then
    echo "::error::Maintenance rc selector changed during publication." >&2
    return 1
  fi
  rc_publish_package_dir "${PACKAGE_DIR}" "${PUBLISH_SPEC}" "${RC_PUBLISH_TAG}"
}

is_npm_package_not_found() {
  local lookup_output="$1"
  local error_codes
  error_codes="$(printf '%s\n' "${lookup_output}" | sed -nE \
    -e 's/^npm (error|ERR!)[[:space:]]+code[[:space:]]+([^[:space:]]+).*$/\2/p' \
    -e 's/^npm (error|ERR!)[[:space:]]+([0-9]{3})([[:space:]].*)?$/E\2/p' \
    | sort -u)"
  # Only an unambiguous npm not-found code establishes absence. A diagnostic
  # mentioning E404 must not override an outage, permission error or mixed codes.
  [[ "${error_codes}" == "E404" ]]
}

sanitize_npm_lookup_output() {
  printf '%s\n' "$1" \
    | sed -E \
      -e '/^npm error A complete log of this run can be found in:/d' \
      -e "s#Bearer [^][[:space:]\"'),]+#Bearer <REDACTED>#g" \
      -e "s#([?&]token=)[^][[:space:]\"'),&]+#\1<REDACTED>#g" \
      -e "s#(_authToken=)[^][[:space:]\"'),]+#\1<REDACTED>#g" \
      -e 's#"(file://)/[^"]*"#"\1<path>"#g' \
      -e "s#'(file://)/[^']*'#'\1<path>'#g" \
      -e 's#\[(file://)/[^]]*\]#[\1<path>]#g' \
      -e 's#(file://)/[^][[:space:]"),]+#\1<path>#g' \
      -e 's#(^|[[:space:]=(])"((/|[A-Za-z]:[\\/]|\\\\)[^"]*)"#\1"<path>"#g' \
      -e "s#(^|[[:space:]=(])'((/|[A-Za-z]:[\\\\/]|\\\\\\\\)[^']*)'#\1'<path>'#g" \
      -e 's#\[(/|[A-Za-z]:[\\/]|\\\\)[^]]*\]#[<path>]#g' \
      -e 's#(^|[[:space:]"=(])/[^][[:space:]"),]+#\1<path>#g' \
      -e 's#(^|[[:space:]"=(])[A-Za-z]:[\\/][^][[:space:]"),]+#\1<path>#g' \
      -e 's#(^|[[:space:]"=(])\\\\[^][[:space:]"),]+#\1<path>#g'
}

ensure_package_names_registered() {
  MISSING_PACKAGE_NAMES=0
  PACKAGE_NAME_LOOKUP_FAILURES=0

  for PACKAGE_NAME in $(package_names_from_workspace); do
    set +e
    NPM_LOOKUP_OUTPUT="$(npm view "${PACKAGE_NAME}@*" name 2>&1)"
    NPM_LOOKUP_STATUS=$?
    set -e

    if [[ "${NPM_LOOKUP_STATUS}" -eq 0 ]]; then
      continue
    fi

    if is_npm_package_not_found "${NPM_LOOKUP_OUTPUT}"; then
      echo "::error::${PACKAGE_NAME} is not registered on npm." >&2
      MISSING_PACKAGE_NAMES=1
      continue
    fi

    echo "::error::npm registry lookup failed for ${PACKAGE_NAME} (status ${NPM_LOOKUP_STATUS})." >&2
    SANITIZED_NPM_LOOKUP_OUTPUT="$(sanitize_npm_lookup_output "${NPM_LOOKUP_OUTPUT}")"
    if [[ -n "${SANITIZED_NPM_LOOKUP_OUTPUT}" ]]; then
      printf '%s\n' "${SANITIZED_NPM_LOOKUP_OUTPUT}" >&2
    fi
    PACKAGE_NAME_LOOKUP_FAILURES=1
  done

  if [[ "${PACKAGE_NAME_LOOKUP_FAILURES}" -ne 0 ]]; then
    echo "::error::Resolve the npm registry lookup failures above, then rerun the stable release preflight." >&2
    return 1
  fi

  if [[ "${MISSING_PACKAGE_NAMES}" -ne 0 ]]; then
    echo "::error::The unregistered package names are listed above. Publish each package once with a prerelease version and a non-latest dist-tag, then configure trusted publishing. Do not publish ${VERSION} manually; keep that stable version available for this CI provenance release." >&2
    return 1
  fi
}

run_preflight() {
  require_env VERSION
  ensure_package_names_registered

  for PACKAGE_NAME in $(package_names_from_workspace); do
    set +e
    NPM_VERSION_LOOKUP_OUTPUT="$(npm view "${PACKAGE_NAME}@${VERSION}" version 2>&1)"
    NPM_VERSION_LOOKUP_STATUS=$?
    set -e
    if [[ "${NPM_VERSION_LOOKUP_STATUS}" -eq 0 ]]; then
      printf '%s\n' "${NPM_VERSION_LOOKUP_OUTPUT}"
      echo "::error::${PACKAGE_NAME}@${VERSION} already exists on npm. Bump deno.json before releasing."
      exit 1
    fi
    if is_npm_package_not_found "${NPM_VERSION_LOOKUP_OUTPUT}"; then
      continue
    fi
    echo "::error::npm registry version lookup failed for ${PACKAGE_NAME}@${VERSION} (status ${NPM_VERSION_LOOKUP_STATUS})." >&2
    SANITIZED_NPM_LOOKUP_OUTPUT="$(sanitize_npm_lookup_output "${NPM_VERSION_LOOKUP_OUTPUT}")"
    if [[ -n "${SANITIZED_NPM_LOOKUP_OUTPUT}" ]]; then
      printf '%s\n' "${SANITIZED_NPM_LOOKUP_OUTPUT}" >&2
    fi
    return 1
  done
}

# npm acknowledges publishes before its install index exposes them. Never move
# the root latest tag while its exact extension dependencies are unavailable.
verify_stable_root_extensions() {
  local package_dir="$1" pins package_name pinned_version packument
  pins="$(jq -r --arg version "$VERSION" '
    [(.dependencies // {}), (.optionalDependencies // {})][]
    | to_entries[] | select(.key | startswith("@veryfront/ext-"))
    | if .value == $version then [.key, .value] | @tsv
      else error("root extension must pin the release version") end
  ' "${package_dir}/package.json")" || {
    echo "::error::Stable root extensions must pin the release version." >&2
    return 1
  }
  while IFS=$'\t' read -r package_name pinned_version; do
    [[ -n "$package_name" ]] || continue
    wait_for_npm_install_index_version "$package_name" "$pinned_version" || return 1
  done <<< "$pins"
}

# npm can accept a package and list it in the install index much later. Read the
# index again for up to NPM_INSTALL_INDEX_WAIT_ATTEMPTS reads, then fail closed.
wait_for_npm_install_index_version() {
  local package_name="$1" pinned_version="$2" attempt packument fetch_status
  for attempt in $(seq 1 "${NPM_INSTALL_INDEX_WAIT_ATTEMPTS}"); do
    fetch_status=0
    packument="$(fetch_npm_abbreviated_packument "$package_name")" || fetch_status=$?
    if [[ "${fetch_status}" == 0 ]] && jq -e --arg name "$package_name" --arg version "$pinned_version" '
      .versions[$version] | .name == $name and .version == $version
    ' <<< "$packument" >/dev/null 2>&1; then
      return 0
    fi
    if [[ "${attempt}" -lt "${NPM_INSTALL_INDEX_WAIT_ATTEMPTS}" ]]; then
      echo "Waiting for ${package_name}@${pinned_version} in the npm install index (attempt ${attempt}/${NPM_INSTALL_INDEX_WAIT_ATTEMPTS})." >&2
      sleep "${NPM_INSTALL_INDEX_WAIT_DELAY_SECONDS}"
    fi
  done
  if [[ "${fetch_status}" != 0 ]]; then
    echo "::error::Cannot verify ${package_name}@${pinned_version} in the npm install index; root latest is unchanged." >&2
  else
    echo "::error::${package_name}@${pinned_version} is unavailable in the npm install index; root latest is unchanged." >&2
  fi
  return 1
}

run_release_publish() {
  local published_packages=()
  require_env VERSION GITHUB_SHA NPM_PACK_DIR
  validate_npm_core_publish_suspended
  if npm_core_publish_suspended; then
    echo "::error::Stable releases are not supported while npm publication of veryfront is suspended. Restore npm publication of the core package or clear NPM_CORE_PUBLISH_SUSPENDED first." >&2
    return 1
  fi
  verify_npm_compatibility_artifact

  for PACKAGE_DIR in $(package_dirs); do
    PUBLISH_SPEC="$(canonical_tarball_for_package_dir "${PACKAGE_DIR}")" || PUBLISH_SPEC=""
    if [[ -z "${PUBLISH_SPEC}" ]]; then
      PACKAGE_NAME="$(jq -r '.name' "${PACKAGE_DIR}/package.json")"
      echo "::error::Canonical npm publish spec for ${PACKAGE_NAME} is empty. Ensure manifest.json contains exactly one matching package entry." >&2
      return 1
    fi
    if [[ "$(jq -r '.name' "${PACKAGE_DIR}/package.json")" == "veryfront" ]]; then
      verify_stable_root_extensions "${PACKAGE_DIR}" || return 1
    fi
    release_publish_package_dir "${PACKAGE_DIR}" "${PUBLISH_SPEC}"
    published_packages+=("${PACKAGE_NAME}")
  done
  wait_for_stable_npm_git_heads "${published_packages[@]}"
}

# Release asset file names follow `npm pack`: `veryfront-<version>` for the
# core and `veryfront-<extension>-<version>` for @veryfront/<extension>.
release_asset_base() {
  local package_name="$1"
  case "${package_name}" in
    veryfront) printf 'veryfront-%s\n' "${VERSION}" ;;
    @veryfront/ext-*)
      if [[ ! "${package_name#@veryfront/}" =~ ^ext-[a-z0-9][a-z0-9-]*$ ]]; then
        echo "::error::Package name ${package_name} cannot name a release asset." >&2
        return 1
      fi
      printf 'veryfront-%s-%s\n' "${package_name#@veryfront/}" "${VERSION}"
      ;;
    *)
      echo "::error::Package name ${package_name} cannot name a release asset." >&2
      return 1
      ;;
  esac
}

# Publish the canonical tarball of the core and of every npm package as
# release assets of every release. Framework pins install first-party packages
# from these assets, so they must not depend on npm. Each provenance record
# carries the identity the npm registry would: exact name, exact version,
# SHA-512 integrity of the bytes, source commit and source repository.
# Consumers verify each tarball against it before installing. The index
# `veryfront-$VERSION.release-packages.json` lists every package attached and
# whether npm publication of the core was suspended for this release, so
# consumers know which packages npm should show. Nothing is written to <dir> unless every package is ready.
run_release_assets() {
  local output_dir="${1:-}" staging package_name base tarball manifest integrity
  local -a names=()
  require_env VERSION GITHUB_SHA NPM_PACK_DIR
  validate_npm_core_publish_suspended
  if [[ -z "${output_dir}" || ! -d "${output_dir}" ]]; then
    echo "::error::release-assets requires an existing output directory." >&2
    return 1
  fi
  if [[ ! "${GITHUB_SHA}" =~ ^[0-9a-f]{40}$ ]]; then
    echo "::error::GITHUB_SHA must be a full lowercase commit SHA." >&2
    return 1
  fi
  verify_npm_compatibility_artifact
  # The core always ships here, even while npm publication of it is suspended.
  local listed
  if ! listed="$(package_names_from_workspace)" || ! grep -qx veryfront <<<"${listed}"; then
    echo "::error::Could not list the release packages." >&2
    return 1
  fi
  while IFS= read -r package_name; do
    [[ -n "${package_name}" ]] && names+=("${package_name}")
  done <<<"${listed}"
  staging="$(mktemp -d)"
  for package_name in "${names[@]}"; do
    base="$(release_asset_base "${package_name}")" || return 1
    tarball="$(canonical_tarball_for_package_name "${package_name}")" || return 1
    if [[ ! -f "${tarball}" ]]; then
      echo "::error::Canonical ${package_name} tarball is missing." >&2
      return 1
    fi
    manifest="$(tar -xzOf "${tarball}" package/package.json)"
    if ! jq -e --arg name "${package_name}" --arg version "${VERSION}" --arg git_head "${GITHUB_SHA}" \
      '.name == $name and .version == $version and .gitHead == $git_head' <<<"${manifest}" >/dev/null; then
      echo "::error::Canonical ${package_name} tarball does not contain ${package_name}@${VERSION} from ${GITHUB_SHA}." >&2
      return 1
    fi
    integrity="sha512-$(openssl dgst -sha512 -binary "${tarball}" | base64 | tr -d '\n')"
    if [[ ! "${integrity}" =~ ^sha512-[A-Za-z0-9+/]{86}==$ ]]; then
      echo "::error::Computed ${package_name} tarball integrity is malformed." >&2
      return 1
    fi
    cp -- "${tarball}" "${staging}/${base}.tgz"
    jq -n \
      --arg name "${package_name}" \
      --arg version "${VERSION}" \
      --arg integrity "${integrity}" \
      --arg git_head "${GITHUB_SHA}" \
      --arg repository "${CORE_RELEASE_REPOSITORY}" \
      '{
        schema_version: 1,
        package: {name: $name, version: $version, integrity: $integrity},
        git_head: $git_head,
        repository: $repository
      }' > "${staging}/${base}.npm-provenance.json"
    echo "Prepared ${package_name}@${VERSION} release assets (${integrity})."
  done
  printf '%s\n' "${names[@]}" | jq -R . | jq -s \
    --arg version "${VERSION}" \
    --arg git_head "${GITHUB_SHA}" \
    --arg repository "${CORE_RELEASE_REPOSITORY}" \
    --argjson npm_core_suspended "${NPM_CORE_PUBLISH_SUSPENDED:-false}" \
    '{schema_version: 1, version: $version, git_head: $git_head, repository: $repository,
      npm_core_suspended: $npm_core_suspended, packages: .}' \
    > "${staging}/veryfront-${VERSION}.release-packages.json"
  mv -- "${staging}"/* "${output_dir}/"
  rmdir -- "${staging}"
}

if [[ "${BASH_SOURCE[0]}" = "$0" ]]; then
  MODE="${1:-}"
  case "${MODE}" in
    rc-publish) run_rc_publish ;;
    rc-tag-settle) run_rc_tag_settle "${2:-own}" ;;
    rc-unsettled-check) run_rc_unsettled_check ;;
    rc-hold-report) run_rc_hold_report ;;
    rc-publication-marker) run_rc_publication_marker "${2:-}" ;;
    preflight) run_preflight ;;
    release-publish) run_release_publish ;;
    release-assets) run_release_assets "${2:-}" ;;
    *) usage ;;
  esac
fi
