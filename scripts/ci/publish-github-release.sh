#!/usr/bin/env bash

set -euo pipefail

usage() {
  echo "Usage: $0 --repo <owner/repo> --tag <tag> --title <title> --notes <notes> [--prerelease] [--latest] -- <asset>..." >&2
}

require_value() {
  local option="$1"
  local value="${2:-}"
  if [[ -z "$value" ]]; then
    echo "::error::${option} requires a value." >&2
    usage
    exit 2
  fi
}

repo=""
tag=""
title=""
notes=""
prerelease=false
latest=false

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --repo)
      require_value "$1" "${2:-}"
      repo="$2"
      shift 2
      ;;
    --tag)
      require_value "$1" "${2:-}"
      tag="$2"
      shift 2
      ;;
    --title)
      require_value "$1" "${2:-}"
      title="$2"
      shift 2
      ;;
    --notes)
      require_value "$1" "${2:-}"
      notes="$2"
      shift 2
      ;;
    --prerelease)
      prerelease=true
      shift
      ;;
    --latest)
      latest=true
      shift
      ;;
    --)
      shift
      break
      ;;
    *)
      echo "::error::Unknown option: $1" >&2
      usage
      exit 2
      ;;
  esac
done

require_value "--repo" "$repo"
require_value "--tag" "$tag"
require_value "--title" "$title"
require_value "--notes" "$notes"

if [[ "$prerelease" == true && "$latest" == true ]]; then
  echo "::error::A release cannot be both a prerelease and the latest release." >&2
  exit 2
fi

assets=("$@")
if [[ "${#assets[@]}" -eq 0 ]]; then
  echo "::error::At least one release asset is required." >&2
  exit 2
fi
for asset in "${assets[@]}"; do
  if [[ ! -f "$asset" ]]; then
    echo "::error::Release asset does not exist: $asset" >&2
    exit 2
  fi
done

retry_attempts="${GH_RELEASE_RETRY_ATTEMPTS:-3}"
retry_delay_seconds="${GH_RELEASE_RETRY_DELAY_SECONDS:-10}"
retry_fatal_status=64
if ! [[ "$retry_attempts" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::GH_RELEASE_RETRY_ATTEMPTS must be a positive integer." >&2
  exit 2
fi
if ! [[ "$retry_delay_seconds" =~ ^[0-9]+$ ]]; then
  echo "::error::GH_RELEASE_RETRY_DELAY_SECONDS must be a non-negative integer." >&2
  exit 2
fi

run_with_retry() {
  local description="$1" phase="$2"
  shift 2
  local attempt=1 status delay deadline
  local attempts="$retry_attempts"
  if [[ "$phase" == draft ]]; then
    attempts="${GH_RELEASE_RETRY_ATTEMPTS:-5}"
    if (( attempts > 5 )); then attempts=5; fi
  fi

  while true; do
    if "$@"; then
      return 0
    else
      status="$?"
    fi
    if [[ "$phase" == draft && "$status" -eq "$retry_fatal_status" ]]; then
      return 1
    fi
    if (( attempt >= attempts )); then
      echo "::error::${description} failed after ${attempts} attempts." >&2
      return 1
    fi

    if [[ "$phase" == draft ]]; then
      # Bound retries from the first 5xx without timing out a healthy transfer.
      if (( attempt == 1 )); then deadline=$((SECONDS + 180)); fi
      delay=$((retry_delay_seconds * 2 ** (attempt - 1)))
      if (( SECONDS + delay >= deadline )); then
        echo "::error::${description} would exceed the retry deadline." >&2
        return 1
      fi
    else
      delay=$((retry_delay_seconds * attempt))
    fi
    echo "::warning::${description} failed on attempt ${attempt}/${attempts}. Retrying in ${delay}s." >&2
    if (( delay > 0 )); then sleep "$delay"; fi
    if [[ "$phase" == draft ]] && (( SECONDS >= deadline )); then
      echo "::error::${description} reached the retry deadline." >&2
      return 1
    fi
    attempt=$((attempt + 1))
  done
}

# gh uses the same exit code for client and server errors. Only a reported
# HTTP 5xx can send a draft write back through the retry loop.
write_draft() {
  local output
  if output="$(gh "$@" 2>&1)"; then
    if [[ -n "$output" ]]; then printf '%s\n' "$output"; fi
    return 0
  fi
  printf '%s\n' "$output" >&2
  local http_status='(^|[[:space:](])HTTP[[:space:]]+'
  # A batch may report several errors. A refusal always wins.
  if [[ "$output" =~ ${http_status}[0-46-9][0-9]{2}([^0-9]|$) ]]; then
    return "$retry_fatal_status"
  elif [[ "$output" =~ ${http_status}5[0-9]{2}([^0-9]|$) ]]; then
    return 1
  elif [[ "$2" == create ]]; then
    # A lost response can hide a completed create. Confirm it without another POST.
    local is_draft
    if is_draft="$(gh release view "$tag" --repo "$repo" --json isDraft --jq '.isDraft' 2>/dev/null)" &&
      [[ "$is_draft" == true ]]; then
      echo "::warning::Reusing existing GitHub release draft ${tag}." >&2
      return 0
    fi
  fi
  return "$retry_fatal_status"
}

delete_release() {
  gh release delete "$tag" --repo "$repo" --yes --cleanup-tag >/dev/null 2>&1 || true
}

existing_public_release_verified=false
create_draft_release() {
  local existing_is_draft
  if existing_is_draft="$(
    gh release view "$tag" --repo "$repo" --json isDraft --jq '.isDraft' 2>/dev/null
  )"; then
    if [[ "$existing_is_draft" == true ]]; then
      echo "::warning::Reusing existing GitHub release draft ${tag}." >&2
      return 0
    fi

    # A rerun may only adopt the identical qualified publication; never mutate it.
    local verification_dir asset existing_prerelease expected_asset_names remote_asset_names
    expected_asset_names="$(printf '%s\n' "${assets[@]##*/}" | LC_ALL=C sort)"
    if ! remote_asset_names="$(
      gh release view "$tag" --repo "$repo" --json assets --jq '.assets[].name'
    )"; then
      return "$retry_fatal_status"
    fi
    remote_asset_names="$(printf '%s\n' "$remote_asset_names" | LC_ALL=C sort)"
    if [[ "$remote_asset_names" != "$expected_asset_names" ]]; then
      echo "::error::Existing public release asset-name set differs for ${tag}." >&2
      return "$retry_fatal_status"
    fi
    verification_dir="$(mktemp -d)" || return "$retry_fatal_status"
    for asset in "${assets[@]}"; do
      if ! gh release download "$tag" --repo "$repo" \
        --pattern "${asset##*/}" --output "$verification_dir/asset" || \
        ! cmp -s "$asset" "$verification_dir/asset"; then
        rm -rf "$verification_dir"
        echo "::error::Existing public release asset is missing or differs: ${asset##*/}." >&2
        return "$retry_fatal_status"
      fi
      rm -f "$verification_dir/asset"
    done
    rm -rf "$verification_dir"
    if ! existing_prerelease="$(
      gh release view "$tag" --repo "$repo" --json isPrerelease --jq '.isPrerelease'
    )" || [[ "$existing_prerelease" != "$prerelease" ]]; then
      echo "::error::Existing public release mode differs for ${tag}." >&2
      return "$retry_fatal_status"
    fi
    # Installers resolve the version through releases/latest, so adopt only the current one.
    local latest_tag
    if [[ "$latest" == true ]] && {
      ! latest_tag="$(gh api "repos/${repo}/releases/latest" --jq '.tag_name')" ||
        [[ "$latest_tag" != "$tag" ]]
    }; then
      echo "::error::Existing public release ${tag} is not the latest release." >&2
      return "$retry_fatal_status"
    fi
    existing_public_release_verified=true
    echo "Verified identical existing public release ${tag}." >&2
    return 0
  fi

  local create_args=(
    release create "$tag"
    --repo "$repo"
    --title "$title"
    --draft
    --notes "$notes"
  )
  if [[ "$prerelease" == true ]]; then
    create_args+=(--prerelease)
  fi

  write_draft "${create_args[@]}"
}

incomplete_draft_created=false
cleanup_failed_release() {
  local status="$?"
  trap - EXIT
  if [[ "$status" -ne 0 && "$incomplete_draft_created" == true ]]; then
    echo "::warning::Removing incomplete GitHub release ${tag}." >&2
    delete_release
  fi
  exit "$status"
}
trap cleanup_failed_release EXIT

run_with_retry \
  "GitHub release draft creation" \
  draft \
  create_draft_release
if [[ "$existing_public_release_verified" == true ]]; then
  trap - EXIT
  exit 0
fi
incomplete_draft_created=true

# Start long transfers first so metadata cannot delay their worker allocation.
asset_sizes=()
for asset in "${assets[@]}"; do
  asset_size=$(wc -c < "$asset")
  asset_sizes+=("$asset_size")
done
for ((asset_index = 1; asset_index < ${#assets[@]}; asset_index++)); do
  asset="${assets[$asset_index]}"
  asset_size="${asset_sizes[$asset_index]}"
  position="$asset_index"
  while ((position > 0)) && ((asset_size > asset_sizes[position - 1])); do
    assets[$position]="${assets[$((position - 1))]}"
    asset_sizes[$position]="${asset_sizes[$((position - 1))]}"
    position=$((position - 1))
  done
  assets[$position]="$asset"
  asset_sizes[$position]="$asset_size"
done

# GitHub CLI uploads the complete asset batch with five concurrent workers.
run_with_retry \
  "GitHub release assets upload" \
  draft \
  write_draft release upload "$tag" "${assets[@]}" --repo "$repo" --clobber
incomplete_draft_created=false

publish_args=(release edit "$tag" --repo "$repo" --draft=false)
if [[ "$prerelease" == true ]]; then
  publish_args+=(--prerelease --latest=false)
elif [[ "$latest" == true ]]; then
  publish_args+=(--prerelease=false --latest)
fi
run_with_retry "GitHub release publication" publish gh "${publish_args[@]}"

trap - EXIT
