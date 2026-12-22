#!/usr/bin/env bash
# Git supplies one update per line, including on the first push of a branch.
set -eo pipefail

changed_paths() {
  local tip base
  while read -r _ tip _ base; do
    [[ $tip =~ ^0+$ ]] && continue
    if [[ $base =~ ^0+$ ]] || ! git cat-file -e "$base^{commit}" 2>/dev/null; then
      if ! base=$(git merge-base refs/remotes/origin/main "$tip"); then
        echo "Cannot determine pushed changes. Fetch origin/main and its history." >&2
        return 1
      fi
    fi
    git diff --name-only --no-renames -z "$base" "$tip" --
  done
}

check_files() {
  local file sibling
  local -a fmt=() lint=() tests=()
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
      *.test.ts|*.test.tsx) sibling=$file ;;
      *.ts|*.tsx) sibling=${file%.*}.test.${file##*.} ;;
      *) continue ;;
    esac
    if [[ -f $sibling ]]; then
      [[ $sibling == -* ]] && sibling="./$sibling"
      tests+=("$sibling")
    fi
  done

  if (( ${#fmt[@]} )); then deno fmt --check "${fmt[@]}"; fi
  if (( ${#lint[@]} )); then DENO_NO_PACKAGE_JSON=1 deno lint "${lint[@]}"; fi
  if (( ${#tests[@]} )); then
    export DENO_JOBS=${VF_SLOT_CPUS:-2}
    printf '%s\0' "${tests[@]}" | LC_ALL=C sort -zu | xargs -0 deno task test:file
  fi
}

# CI owns the full format, lint, typecheck and unit suites.
changed_paths | LC_ALL=C sort -zu | check_files
