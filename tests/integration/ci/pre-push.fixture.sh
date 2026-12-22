#!/usr/bin/env bash
# Exercise Git's pre-push input without starting a full Deno suite.
set -eu
root=$PWD
repo=$(mktemp -d)
trap 'rm -rf "$repo"' EXIT
while read -r name; do unset "$name"; done < <(git rev-parse --local-env-vars)
cd "$repo"
export GIT_CONFIG_GLOBAL=/dev/null
git init -q
git config user.name "Hook Test"
git config user.email "hook@example.invalid"
mkdir -p src bin
cat > bin/deno <<'RUNNER'
#!/bin/sh
printf '%s' "$1" >> calls
shift
printf ' <%s>' "$@" >> calls
printf '\n' >> calls
if [ "$1" = test:file ]; then exit "${TEST_EXIT:-0}"; fi
RUNNER
chmod +x bin/deno
original_path=$PATH
export PATH="$repo/bin:$PATH"

touch 'src/a file.ts' 'src/a file.test.ts' src/other.test.ts
touch src/view.tsx src/view.test.ts src/model.ts src/model.test.tsx
git add src
git commit -qm base
base=$(git rev-parse HEAD)
git update-ref refs/remotes/origin/main "$base"
echo changed > 'src/a file.ts'
git commit -qam change
head=$(git rev-parse HEAD)
zero=0000000000000000000000000000000000000000

# Match the tracked files available in a checkout, without touching the parent repo.
mkdir .husky scripts
cp "$root/.husky/pre-push" .husky/
cp -R "$root/scripts/hooks" scripts/
sh .husky/pre-push origin unused <<< "refs/heads/topic $head refs/heads/topic $zero"
diff -u - calls <<'EXPECTED'
fmt <--check> <--permit-no-files> <src/a file.ts>
lint <--permit-no-files> <src/a file.ts>
task <test:file> <src/a file.test.ts>
EXPECTED

# A subsequent push must not retest earlier commits on the branch.
echo docs > README.md
git add README.md
git commit -qm docs
docs=$(git rev-parse HEAD)
: > calls
sh .husky/pre-push origin unused <<UPDATES
refs/heads/topic $docs refs/heads/topic $head
(delete) $zero refs/heads/old $base
UPDATES
diff -u /dev/null calls

# Multiple updates and a changed sibling still run each affected test once.
echo test > 'src/a file.test.ts'
git commit -qam tests
tip=$(git rev-parse HEAD)
sh .husky/pre-push origin unused <<UPDATES
refs/heads/topic $tip refs/heads/topic $docs
refs/heads/other $tip refs/heads/other $base
UPDATES
diff -u - calls <<'EXPECTED'
fmt <--check> <--permit-no-files> <src/a file.test.ts> <src/a file.ts>
lint <--permit-no-files> <src/a file.test.ts> <src/a file.ts>
task <test:file> <src/a file.test.ts>
EXPECTED

if TEST_EXIT=1 sh .husky/pre-push origin unused <<< "refs/heads/topic $tip refs/heads/topic $docs"; then
  echo "A failed test must reject the push" >&2
  exit 1
fi

# The test extension is independent of the source extension.
echo changed > src/view.tsx
echo changed > src/model.ts
git commit -qam mixed
mixed=$(git rev-parse HEAD)

# Incorporating main should check only the new topic edits, even after a rebase.
git checkout -q -b upstream "$base"
echo upstream > src/other.test.ts
git commit -qam upstream
git update-ref refs/remotes/origin/main HEAD
git checkout -q -b merged "$mixed"
git merge -q --no-edit upstream
merged=$(git rev-parse HEAD)
git checkout -q -b rebased "$mixed"
git rebase -q upstream
rebased=$(git rev-parse HEAD)
for updated in "$mixed" "$merged" "$rebased"; do
  : > calls
  sh .husky/pre-push origin unused <<< "refs/heads/topic $updated refs/heads/topic $tip"
  diff -u - calls <<'EXPECTED'
fmt <--check> <--permit-no-files> <src/model.ts> <src/view.tsx>
lint <--permit-no-files> <src/model.ts> <src/view.tsx>
task <test:file> <src/model.test.tsx> <src/view.test.ts>
EXPECTED
done

git update-ref -d refs/remotes/origin/main
if sh .husky/pre-push origin unused 2>error <<< "refs/heads/new $tip refs/heads/new $zero"; then
  echo "Missing history must not be mistaken for an empty push" >&2
  exit 1
fi
grep -q 'Fetch origin/main' error

# Exercise Deno's actual configuration handling, including failures on included files.
export PATH=$original_path
echo '{"exclude":["src/generated.ts"]}' > deno.json
echo 'const invalid = ;' > src/generated.ts
git add src/generated.ts
git commit -qm generated
generated=$(git rev-parse HEAD)
sh .husky/pre-push origin unused <<< "refs/heads/topic $generated refs/heads/topic $rebased"

for source in 'export const value=1' 'debugger;'; do
  echo "$source" > src/included.ts
  git add src/included.ts
  git commit -qm included
  if sh .husky/pre-push origin unused >error 2>&1 <<< "refs/heads/topic $(git rev-parse HEAD) refs/heads/topic $rebased"; then
    echo "Formatting and lint failures on included files must reject the push" >&2
    exit 1
  fi
  grep -q 'included.ts' error
done
