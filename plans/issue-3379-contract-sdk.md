# Contract-generated REST SDK

Refs: veryfront/veryfront-issue-inbox#3379.

## Current evidence

The API main branch publishes a format-2 SDK kit in
`src/api/contracts/generated/openapi.sdk.json`. Its 638 public operations include
28 documented exclusions (browser redirects and standard protocol clients).
Four existing component-internal callers have a separate contract namespace.
The framework has a hand-maintained API client and a separate pinned Runs SDK,
but no generator consumes the complete SDK kit.

## Decision

Assumed: add a low-level typed method named by operation ID in each domain,
because this covers contracts without replacing existing public APIs or requiring
an SDK breaking change. Keep the existing higher-level clients and Runs facade.
The resource/receiver names in the kit remain metadata for a future facade.

Use the API main commit and exact kit bytes as the reproducible input. Generate
request/response types with openapi-typescript and domain factories from operation
metadata. Account for every public operation exactly once as a method or an explicit
contract exclusion. Emit the four internal operations into an unexported module.
No generated module embeds credentials, base URLs, retries, or auth logic: the host
supplies the existing canonical API transport. JSON uses its bounded decoder;
binary and stream calls expose Response through a caller-supplied response transport.

## Acceptance

- A new eligible operation produces a method in its domain without a handwritten edit.
- Duplicate IDs, missing metadata, unknown kit versions, missing route parameters
  and generated-file drift fail rather than silently dropping coverage.
- CI checks generation and runs generator and transport regression tests.
- Per-domain imports, copyable examples and pin-update commands are documented.
- Tests cover encoded path/query parameters, headers, JSON and binary bodies,
  cancellation, no-body responses and caller-owned response decoding.
