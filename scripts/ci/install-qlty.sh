#!/usr/bin/env bash
# Install the pinned qlty CLI on a linux x86_64 runner.
#
# The checksum is pinned here, not read from the release: a replaced release
# asset cannot also replace the hash it is checked against. To upgrade, change
# both values together from the release's qlty-x86_64-unknown-linux-gnu.tar.xz
# asset digest.
set -euo pipefail

QLTY_VERSION=0.678.0
QLTY_SHA256=13fb27a1364c450268f63c393ab2af3b4706fc56ff59c6d5a0843e91b7e942fa
asset=qlty-x86_64-unknown-linux-gnu

: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${GITHUB_PATH:?GITHUB_PATH is required}"
workdir="$(mktemp -d "$RUNNER_TEMP/qlty.XXXXXX")"
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
  --retry 3 --retry-all-errors --connect-timeout 10 --max-time 120 \
  --output "$workdir/$asset.tar.xz" \
  "https://github.com/qltysh/qlty/releases/download/v$QLTY_VERSION/$asset.tar.xz"
printf '%s  %s\n' "$QLTY_SHA256" "$workdir/$asset.tar.xz" | sha256sum --check --strict -
tar --extract --xz --file "$workdir/$asset.tar.xz" --directory "$workdir"
install -D -m 0755 "$workdir/$asset/qlty" "$workdir/bin/qlty"
"$workdir/bin/qlty" --version
echo "$workdir/bin" >> "$GITHUB_PATH"
