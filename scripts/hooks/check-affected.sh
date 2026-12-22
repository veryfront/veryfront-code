#!/usr/bin/env bash
# Git supplies one update per line, including on the first push of a branch.
set -eo pipefail

# Each diff emits a path at most once. Keep paths in both the push and the topic
# when merging or rebasing onto newer main would otherwise pull in upstream work.
topic_updates() {
  local base=$1 fork=$2 tip=$3 file previous=
  {
    git diff --name-only --no-renames -z "$base" "$tip" -- &&
      git diff --name-only --no-renames -z "$fork" "$tip" --
  } | LC_ALL=C sort -z | while IFS= read -r -d '' file; do
    if [[ $file == "$previous" ]]; then printf '%s\0' "$file"; fi
    previous=$file
  done
}

changed_paths() {
  local tip base fork
  while read -r _ tip _ base; do
    [[ $tip =~ ^0+$ ]] && continue
    if [[ $base =~ ^0+$ ]] || ! git cat-file -e "$base^{commit}" 2>/dev/null; then
      if ! base=$(git merge-base refs/remotes/origin/main "$tip"); then
        echo "Cannot determine pushed changes. Fetch origin/main and its history." >&2
        return 1
      fi
    elif fork=$(git merge-base refs/remotes/origin/main "$tip" 2>/dev/null) &&
      ! git merge-base --is-ancestor "$fork" "$base"; then
      topic_updates "$base" "$fork" "$tip"
      continue
    fi
    git diff --name-only --no-renames -z "$base" "$tip" --
  done
}

check_files() {
  local file sibling
  local -a fmt=() lint=() tests=() candidates=()
  while IFS= read -r -d '' file; do
    if [[ -f $file ]]; then
      if [[ $file =~ ^(src|cli|react|templates)/.*\.(tsx?|jsx?|jsonc?|md)$ ]]; then
        fmt+=("$file")
      fi
      if [[ $file =~ ^(src|cli|react|templates|extensions)/.*\.tsx?$ || $file == src/*.js ]]; then
        lint+=("$file")
      fi
    fi
    case "$file" in
      *.test.ts|*.test.tsx) candidates=("$file") ;;
      *.ts|*.tsx) candidates=("${file%.*}.test.ts" "${file%.*}.test.tsx") ;;
      *) continue ;;
    esac
    for sibling in "${candidates[@]}"; do
      [[ -f $sibling ]] || continue
      [[ $sibling == -* ]] && sibling="./$sibling"
      tests+=("$sibling")
    done
  done

  # Deno applies deno.json exclusions after receiving the affected paths.
  if (( ${#fmt[@]} )); then deno fmt --check --permit-no-files "${fmt[@]}"; fi
  if (( ${#lint[@]} )); then DENO_NO_PACKAGE_JSON=1 deno lint --permit-no-files "${lint[@]}"; fi
  if (( ${#tests[@]} )); then
    printf '%s\0' "${tests[@]}" | LC_ALL=C sort -zu | xargs -0 deno task test:file
  fi
}

# CI owns the full format, lint, typecheck and unit suites.
changed_paths | LC_ALL=C sort -zu | check_files
