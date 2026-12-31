#!/usr/bin/env bash
# CI installs into a fresh runner directory. Local checks share a versioned cache.
set -euo pipefail

# Update the version and all archive digests together from the release. Never
# fetch a checksum alongside the archive it authenticates.
QLTY_VERSION=0.678.0
platform="$(uname -sm)"
case "$platform" in
  "Linux x86_64")
    asset=qlty-x86_64-unknown-linux-gnu
    QLTY_SHA256=13fb27a1364c450268f63c393ab2af3b4706fc56ff59c6d5a0843e91b7e942fa
    ;;
  "Linux aarch64"|"Linux arm64")
    asset=qlty-aarch64-unknown-linux-gnu
    QLTY_SHA256=251759d754b626f5a9f7808668140f6e1023ee940af5693115d493fc94285675
    ;;
  "Darwin arm64")
    asset=qlty-aarch64-apple-darwin
    QLTY_SHA256=a66de481302fde8ecc8bab85957f71cd1ae4f8b24c0699ad2d0a605c6722259d
    ;;
  *)
    echo "Unsupported qlty platform: $platform. Use macOS arm64 or Linux x86_64 or arm64." >&2
    exit 1
    ;;
esac

mode="${1:-ci}"
case "$#:$mode" in
  0:ci|1:ci)
    : "${RUNNER_TEMP:?RUNNER_TEMP is required}"
    : "${GITHUB_PATH:?GITHUB_PATH is required}"
    bin="$(mktemp -d "$RUNNER_TEMP/qlty.XXXXXX")"
    ;;
  1:--local|1:--check)
    bin="${XDG_CACHE_HOME:-$HOME/.cache}/veryfront/qlty/$QLTY_VERSION/$asset"
    ;;
  *)
    echo "Usage: scripts/ci/install-qlty.sh [--local|--check]" >&2
    exit 2
    ;;
esac

if [[ "$mode" == --check ]]; then
  if ! upstream="$(git merge-base refs/remotes/origin/main HEAD)"; then
    echo "Fetch the base and its history with git fetch origin main." >&2
    exit 1
  fi
  changes="$(git status --porcelain --untracked-files=normal)"
  if [[ -n "$changes" ]]; then
    echo "Commit your changes before running deno task lint:qlty." >&2
    exit 1
  fi
fi

download_archive() {
  curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
    --connect-timeout 10 --max-time 120 "$@" \
    --output "$asset.tar.xz" \
    "https://github.com/qltysh/qlty/releases/download/v$QLTY_VERSION/$asset.tar.xz"
}

install_qlty() (
  mkdir -p "$bin"
  workdir="$(mktemp -d "$bin/install.XXXXXX")"
  trap 'rm -rf "$workdir"' EXIT
  cd "$workdir"
  download_archive --retry 3 --retry-max-time 120 || {
    status=$?
    # curl's built-in retries omit dropped connections. Retry only the
    # empty-reply and send/receive errors once, within the transfer timeout.
    case "$status" in
      52|55|56) download_archive --retry 0 ;;
      *) exit "$status" ;;
    esac
  }
  if [[ "$platform" == "Darwin arm64" ]]; then
    printf '%s  %s\n' "$QLTY_SHA256" "$asset.tar.xz" | shasum -a 256 --check -
  else
    printf '%s  %s\n' "$QLTY_SHA256" "$asset.tar.xz" | sha256sum --check --strict -
  fi
  tar -xJf "$asset.tar.xz"
  chmod 0755 "$asset/qlty"
  mv "$asset/qlty" ../qlty
)

if [[ ! -x "$bin/qlty" || "$("$bin/qlty" --version)" != "qlty $QLTY_VERSION "* ]]; then
  if [[ "$mode" == --check ]]; then
    echo "Installing qlty $QLTY_VERSION. To install separately, run bash scripts/ci/install-qlty.sh --local." >&2
  fi
  install_qlty
fi

if [[ "$mode" == --check ]]; then
  # qlty links these entries to its cache in the home directory. The worker
  # sandbox refuses a repository root with links that leave it.
  qlty_dir="$(git rev-parse --show-toplevel)/.qlty"
  trap 'find "$qlty_dir" -maxdepth 1 -type l \
    \( -name logs -o -name out -o -name plugin_cachedir -o -name results \) -delete' EXIT
  "$bin/qlty" check --upstream "$upstream" --no-progress --no-upgrade-check
  exit
fi
"$bin/qlty" --version
if [[ "$mode" == ci ]]; then
  echo "$bin" >> "$GITHUB_PATH"
fi
