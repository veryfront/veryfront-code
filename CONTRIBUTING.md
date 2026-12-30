# Contributing to Veryfront

Thank you for your interest in contributing to Veryfront! This document provides guidelines for contributing to the project.

## Table of Contents

- [Contributor License Agreement](#contributor-license-agreement)
- [Code Organization](#code-organization)
- [Sync the Veryfront skill](#sync-the-veryfront-skill)
- [Development Setup](#development-setup)
- [Code Style](#code-style)
- [Testing](#testing)
- [Pull Request Process](#pull-request-process)
- [Release Process](#release-process)
- [Module Guidelines](#module-guidelines)

## Contributor License Agreement

Before we can accept your contributions, you must sign our Contributor License Agreement (CLA). This is a one-time requirement that protects both you and the project.

- **Individual contributors**: When you open your first pull request, the CLA Assistant bot will prompt you to sign the [Individual CLA](./CLA.md) by posting a comment on the PR.
- **Corporate contributors**: If you are contributing on behalf of your employer, your organization must sign the [Corporate CLA](./CLA-CORPORATE.md). Please contact cla@veryfront.com to arrange this.

The CLA grants Veryfront GmbH the ability to distribute your contributions under the project's Apache 2.0 license as well as other licenses if needed for the long-term sustainability of the project. You retain full ownership of your contributions.

## Code Organization

### Module Structure

Veryfront is organized into focused modules with clear boundaries. See [src/README.md](./src/README.md) for detailed module descriptions and [architecture docs](./docs/architecture/README.md) for design philosophy and system architecture.

### Utils Pattern Guidelines

#### When to use `src/utils/`

Place utilities in `src/utils/` when they:

- Are used by **3 or more modules**
- Provide framework-level abstractions (logging, caching, hashing)
- Are platform-agnostic helpers
- Could be useful across the entire codebase

**Examples:**

```typescript
// src/utils/logger/  - Logging used everywhere
// src/utils/cache/   - Caching abstractions
// src/utils/hash-utils.ts - Hash functions used by multiple modules
```

#### When to use module-level `utils/`

Place utilities in `src/{module}/utils/` when they:

- Are **specific to that module's domain**
- Are only used within that module
- Provide module-specific transformations
- Would be confusing if placed in core

**Examples:**

```typescript
// build/utils/       - Build-specific (asset utils, file types)
// rendering/utils/   - Rendering helpers (React, streams)
// server/handlers/utils/ - Handler utilities (content-types, etag)
```

#### Guidelines

1. **Default to src/utils/** if unsure (can be moved later)
2. **Never duplicate** - if a utility exists in core, use it
3. **Document** - add JSDoc comments explaining purpose and usage
4. **Test** - add unit tests for all utilities
5. **Export properly** - use barrel exports (`index.ts`)

### Import Strategy

**ALWAYS use import map aliases** for internal imports:

```typescript
// GOOD - Using import map alias
import { createRenderer } from "#veryfront/rendering";
import type { VeryfrontConfig } from "#veryfront/config";
import { computeHash } from "#veryfront/utils";

// BAD - Deep relative import
import { createRenderer } from "../../../../rendering/index.ts";
```

**Available aliases** (defined in `deno.json`):

- `#veryfront/types` - Core types
- `#veryfront/config` - Configuration
- `#veryfront/utils` - Shared utilities
- `#veryfront/errors` - Error handling
- `#veryfront/platform` - Platform adapters
- `#veryfront/security` - Security primitives
- `#veryfront/routing` - Routing system
- `#veryfront/middleware` - Middleware
- `#veryfront/modules` - Module system
- `#veryfront/data` - Data fetching
- `#veryfront/html` - HTML generation
- `#veryfront/react` - React integration
- `#veryfront/components` - React components
- `#veryfront/rendering` - SSR/RSC
- `#veryfront/build` - Build system
- `#veryfront/transforms` - Code transformations
- `#veryfront/server` - Servers
- `#veryfront/agent` - AI agent runtime
- `#veryfront/tool` - Tool definitions and registry
- `#veryfront/workflow` - Durable workflow engine
- `#veryfront/prompt` - Prompt templates
- `#veryfront/resource` - Resource definitions
- `#veryfront/mcp` - MCP protocol server
- `#veryfront/provider` - AI model providers
- `#veryfront/observability` - Metrics/tracing

### File Naming Conventions

- **Source files**: `kebab-case.ts`
- **Test files**: `kebab-case.test.ts` or `kebab-case_test.ts`
- **Type definition files**: `types.ts` or `{module}.d.ts`
- **Index files**: `index.ts` (barrel exports)

### Directory Structure

```
src/{module}/
├── subdirectory/
│   ├── feature.ts
│   ├── feature.test.ts
│   └── index.ts
├── README.md          ← Module documentation
├── index.ts           ← Public API (barrel export)
└── types.ts           ← Module-specific types
```

## Sync the Veryfront skill

The [published router](https://github.com/veryfront/skills/blob/main/skills/veryfront/SKILL.md) lives in `veryfront/skills`.
Its maintainers own the text and version. After each change on `main`, the publisher coordinates a sync with the Code and Agent maintainers, even when the version stays the same.
The Veryfront skill drift workflow compares SHA-256 daily, on demand, and on pull requests that change the router or the workflow.

1. Copy the published file byte for byte to `cli/mcp/skills/veryfront/SKILL.md`. Deno leaves this file untouched to preserve upstream table formatting.
2. Run `deno run -A scripts/build/generate-core-skills.ts` with the Deno version in `.tool-versions`.
3. Run `deno task test:file cli/skills/loader.test.ts`.
4. Commit the router and `cli/skills/core-skills.generated.ts` together.

Keep `templates/ai-rules/skill.md` independently versioned. It documents the CLI in a project for `veryfront install --target skill`.
Keep its name `veryfront` and version `1.0` for compatibility with existing installs.

## Development Setup

### Prerequisites

- **Deno 2.6+** (required)
- For the npm distribution, see the [runtime requirements](docs/getting-started/installation.md#requirements).

### Installation

```bash
# Clone repository
git clone https://github.com/veryfront/veryfront.git
cd veryfront

# Install dependencies (Deno)
deno cache --reload src/index.ts

# Run tests
deno task test

# Type check
deno task typecheck
```

### Development Workflow

1. **Create a feature branch**
   ```bash
   git checkout -b feature/your-feature-name
   ```

2. **Make changes**
   - Follow code style guidelines
   - Add tests for new features
   - Update documentation
   - For public API reference changes, update source JSDoc and run `deno task docs`

3. **Run tests**
   ```bash
   deno task test
   deno task typecheck
   deno task lint      # deno lint only
   deno task lint:ci   # everything the ci (lint) job runs, including the
                       # generated API reference staleness check
   ```

4. **Commit changes**
   ```bash
   git add .
   git commit -m "feat: add your feature description"
   ```

5. **Push and create PR**
   ```bash
   git push origin feature/your-feature-name
   ```

### Public API reference docs

Public API reference pages in `docs/api-reference/veryfront/` are generated from
source JSDoc comments. Do not hand-edit generated reference pages for API
copy changes.

When a public import, export, option, type, or example changes, update the
source JSDoc first, then run:

```bash
deno task docs
deno task docs:validate
deno task docs:verify-npm
```

Commit the source changes and regenerated reference files together. If
validation reports missing declarations or placeholder wording, improve the
source JSDoc and rerun the generator.

## Code Style

### TypeScript Guidelines

1. **Use strict mode** - All code must pass strict TypeScript checks
2. **Explicit types** - Prefer explicit type annotations for public APIs
3. **No `any`** - Avoid `any` type unless absolutely necessary
4. **Const assertions** - Use `as const` for literal types
5. **Function signatures** - Document complex function signatures

Example:

```typescript
/**
 * Renders a page component to HTML
 * @param component - React component to render
 * @param props - Component props
 * @returns Rendered HTML string
 */
export async function renderPage(
  component: React.ComponentType<Props>,
  props: Props,
): Promise<string> {
  // Implementation
}
```

### Import Order

Organize imports in this order:

1. External dependencies (Node.js, Deno, npm packages)
2. Framework internal imports (`#veryfront/*`)
3. Relative imports from same module

```typescript
// 1. External
import { join } from "node:path";
import * as React from "react";

// 2. Framework
import { createRenderer } from "#veryfront/rendering";
import type { VeryfrontConfig } from "#veryfront/config";

// 3. Relative
import { helperFunction } from "./helpers.ts";
import type { LocalType } from "./types.ts";
```

### Formatting

- **Line width**: 100 characters
- **Indent**: 2 spaces
- **Semicolons**: Yes
- **Quotes**: Double quotes
- **Trailing commas**: Yes (multi-line)

Run formatter:

```bash
deno fmt
```

### Naming Conventions

- **Variables**: `camelCase`
- **Functions**: `camelCase`
- **Classes**: `PascalCase`
- **Interfaces**: `PascalCase`
- **Types**: `PascalCase`
- **Constants**: `UPPER_SNAKE_CASE` (for true constants)
- **Private fields**: prefix with `_` (e.g., `_privateField`)

## Testing

### Test Structure

- **Unit tests**: Test individual functions/classes
- **Integration tests**: Test module interactions
- **E2E tests**: Test full application scenarios

### Writing Tests

```typescript
import { describe, it } from "std/testing/bdd.ts";
import { assertEquals } from "std/assert/mod.ts";

describe("MyModule", () => {
  describe("myFunction", () => {
    it("should handle basic case", () => {
      const result = myFunction("input");
      assertEquals(result, "expected output");
    });

    it("should handle edge case", () => {
      const result = myFunction("");
      assertEquals(result, "");
    });
  });
});
```

### Test Coverage

- **Minimum coverage**: 80% (enforced by CI)
- **Critical paths**: 100% coverage for security and core modules
- **Edge cases**: Always test error conditions and edge cases

Run tests with coverage:

```bash
deno task test:coverage
deno task coverage:report
```

### Static analysis (`qlty check`)

The `qlty check` CI job runs the linters pinned in `.qlty/qlty.toml` on every
pull request and merge queue run, and `quality gate (merge)` requires it. It
fails only on findings in lines your change adds or edits. Findings that were
already on `main` do not block a merge; `.qlty/baseline.json` records how many
there were when the gate started.

| Tool         | Checks                                              |
| ------------ | --------------------------------------------------- |
| oxlint       | TypeScript and JavaScript correctness               |
| radarlint-js | TypeScript and JavaScript bugs, smells and security |
| actionlint   | GitHub Actions workflow syntax and expressions      |
| zizmor       | GitHub Actions security                             |
| shellcheck   | Shell scripts                                       |
| gitleaks     | Credentials in new lines                            |

Before you request review, commit your changes and run the separate qlty
check from a clean working tree. Use macOS arm64 or Linux x86_64 or arm64
with Bash, curl, and tar with xz support.

```bash
git fetch origin main
deno task lint:qlty
```

The task checks lines changed since your branch diverged from `origin/main`.
It downloads the same CLI version as CI, verifies the archive checksum,
and caches the executable. To install it separately, run
`bash scripts/ci/install-qlty.sh --local`. The first check also downloads
the pinned tools and can take a few minutes.

Fix a finding when you can. Suppress it only when the rule cannot see what
makes the code safe, and say what that is in the comment: `// NOSONAR: reason`
for radarlint-js, `// oxlint-disable-next-line rule-name -- reason` for oxlint,
or a `[[triage]]` block with `match.rules`, `match.file_patterns` and
`set.ignored = true` in `.qlty/qlty.toml` for one rule in one file.

## Pull Request Process

### Before Submitting

1. All tests pass
2. Type checking passes
3. Linting passes
4. Code is formatted
5. Documentation is updated
6. CHANGELOG is updated (for features/fixes)

### PR Title Format

Use [Conventional Commits](https://www.conventionalcommits.org/):

```
feat: add new feature
fix: resolve bug in module
docs: update README
refactor: reorganize utils directory
test: add tests for rendering
chore: update dependencies
```

### PR Description Template

```markdown
## Description

Brief description of changes

## Type of Change

- [ ] Bug fix
- [ ] New feature
- [ ] Breaking change
- [ ] Documentation update

## Testing

- [ ] Unit tests added/updated
- [ ] Integration tests added/updated
- [ ] Manual testing performed

## Checklist

- [ ] Code follows style guidelines
- [ ] Self-review completed
- [ ] Tests pass locally
- [ ] Documentation updated
```

### Code Review Process

1. **Automated checks** must pass (CI/CD)
2. **At least 1 approval** required from maintainers
3. **Address feedback** - respond to all review comments
4. **Squash commits** - maintainers will squash when merging

## Release Process

### Write an upgrade note

Add an entry under `## Unreleased` in [CHANGELOG.md](CHANGELOG.md). Use one
of `Breaking`, `Deprecated`, `Added`, `Changed` or `Fixed` and explain what a
caller should do when upgrading.

```markdown
### Breaking: Rename the message type

Replace imports of `OldMessage` with `Message`.

Affected exports

- `./chat#OldMessage export-removed`
```

Include each new break key from `scripts/api/approved-breaks.json` in backticks
in the relevant entry. The check ignores approvals already present in the
previous stable tag with the same reason and migration.

Run `deno task lint:changelog` to check that every entry has a category. CI runs
it on every pull request.

### Prepare a stable release

RC builds leave the pending entries in place. From a clean release branch,
preview the next stable patch with `deno task release patch --dry-run`.
Use `deno task release patch` to prepare the release commit. You can also
specify `minor`, `major` or an explicit version such as `1.2.3`.

Only 0.x versions can be released without approval. The release task, lint and
the release workflow refuse version 1.0 or higher, prereleases included, until
`@kwakayama` approves that exact release. The release pull request then adds the
version to `APPROVED_VERSIONS` in `scripts/release-policy.mjs` and links the
approval.

The stable release task runs
`deno task release:changelog` after updating the version. If you prepare the
version bump directly in a release PR, run the same step after setting the
stable version in `deno.json`.

```bash
git fetch origin --tags
deno task release:changelog
```

Commit the generated changelog with the version bump. The task groups entries
under the new version and UTC date and leaves an empty `Unreleased` section.
CI replays the transformation from the parent of the version bump. If an entry
lands before the bump, refresh the branch, restore the base changelog and run
the task again. Later commits can add entries to `Unreleased` without changing
the notes for this version. CI checks the dated notes again before publication.

On merge, CI tags the tested commit and puts the version section above the
generated GitHub release notes. Leave tag creation to CI.

### Version Numbering

We follow [Semantic Versioning](https://semver.org/):

- **Patch** (0.0.x): Bug fixes, documentation updates
- **Minor** (0.x.0): New features, backward-compatible changes
- **Major** (x.0.0): Breaking changes

### Change the public API

Every entry point in `deno.json` has a status in `scripts/api/public-api.json`:

| Status     | Promise                                                               |
| ---------- | --------------------------------------------------------------------- |
| `stable`   | Follows semantic versioning.                                          |
| `beta`     | Documented and usable, but can change in a minor release.             |
| `internal` | For Veryfront's own packages and hosts. It can change in any release. |
| `remove`   | Repeats another entry point and is planned for removal.               |

CI compares the built package with the last npm release. It refuses every change
to the type declaration of a stable export, including the private types that the
declaration refers to. It also refuses a change to a released line in
`tests/integration/public-api/`.

The check does not judge whether a changed type is compatible. A new optional
property needs an approval too, with `--compatible`. New exports, new entry points
and new tests need none. The check reads types only: it cannot see a change in
behavior that no contract test covers.

Keep the old export working where you can: add the new one, mark the old one
`@deprecated` with its replacement, and remove it in the next major version. If a
break is needed, record why and what a project has to change:

```bash
deno task build:npm
deno task public-api:check --approve --reason "<why>" --migration "<what to change>"
```

This approves every reported change. For unrelated changes, add
`--only <entry>#<export>` and approve each one with its own reason.

Commit `scripts/api/approved-breaks.json`, add the `sdk-breaking` label, and
[write an upgrade note](#write-an-upgrade-note) that lists each break key. A maintainer reviews the approval with the pull
request. An approval covers the declaration or test file as it was approved: change it again and
it needs another one. It counts until the next release contains it. After 1.0,
an approved break without `--compatible` also needs a new major version.

Add `--compatible` only when no project has to change its application code:

- **Compatible:** a new optional property, or a new field in a REST API response,
  even when its type is required. Only typed response fixtures in tests may need
  the field. Say so in `--migration` and in the upgrade note: the release check
  doesn't ask for a note on compatible approvals.
- **Not compatible:** a removed or renamed response field, a changed type or
  meaning, a field that can now be `null` or missing, a new enum value or union
  member in an existing field, or a new required request field.

One approval covers every change to the export. If the same change also contains
an incompatible part, approve it without `--compatible`.

### CI/CD Pipeline

| Trigger                     | Workflow   | Action                                                                 |
| --------------------------- | ---------- | ---------------------------------------------------------------------- |
| PR to main                  | `cicd.yml` | Runs format, lint, typecheck, unit, integration, binary e2e tests      |
| RC push to main             | `cicd.yml` | Runs tests and publishes a numbered RC                                 |
| Stable version bump on main | `cicd.yml` | Checks the changelog, publishes to npm and creates the tag and release |

### Troubleshooting

**npm publish fails:**

- Check that `NPM_TOKEN` secret is set in GitHub repository settings
- Verify the token has publish permissions

## Module Guidelines

### Adding a New Module

1. **Create directory structure**
   ```bash
   mkdir -p src/new-module
   touch src/new-module/index.ts
   touch src/new-module/README.md
   ```

2. **Add import map alias** in `deno.json`
   ```json
   {
     "#veryfront/new-module": "./src/new-module/index.ts",
     "#veryfront/new-module/": "./src/new-module/"
   }
   ```

3. **Create barrel export** (`index.ts`)
   ```typescript
   // Public API
   export { publicFunction } from "./feature.ts";
   export type { PublicType } from "./types.ts";
   ```

4. **Document module** in `README.md`
   ```markdown
   # New Module

   ## Purpose

   Brief description

   ## Usage

   Code examples

   ## API

   Reference documentation
   ```

5. **Update src/README.md** with module description in the Quick Module Overview table

### Module Dependencies

- **Avoid circular dependencies** - the module architecture enforces unidirectional dependencies
- **Minimize coupling** - modules should have clear, minimal dependencies
- **Document dependencies** - explain why each dependency is needed

### Barrel Exports

Always define a clear public API through `index.ts`:

```typescript
// GOOD - Explicit public API
export { renderPage } from "./renderer.ts";
export type { RenderOptions } from "./types.ts";

// BAD - Exposing everything
export * from "./renderer.ts";
export * from "./internal-helper.ts";
```

## Security

- **No secrets** in code or commits
- **Validate all input** at system boundaries
- **Sanitize output** to prevent XSS
- **Use CSP** and security headers
- **Review dependencies** for vulnerabilities

Report security issues to: security@veryfront.com

## Questions?

- **Documentation**: See [veryfront.com/docs](https://veryfront.com/docs/framework)
- **Architecture**: See [docs/architecture/README.md](./docs/architecture/README.md)
- **Issues**: https://github.com/veryfront/veryfront/issues
- **Discussions**: https://github.com/veryfront/veryfront/discussions

Thank you for contributing to Veryfront!
