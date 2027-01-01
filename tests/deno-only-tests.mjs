/**
 * Test files that only make sense under `deno test`, shared by the Node and Bun
 * runners.
 *
 * Both runners already drop a file whose own source mentions `Deno.`, which
 * covers almost everything. It does not cover a file whose Deno usage lives in
 * a helper it imports -- the heuristic reads one file, not the module graph --
 * and it says nothing about files that are Deno-only by *subject* rather than
 * by which API they happen to call.
 *
 * The working-directory pair below is both. It asserts a property of
 * `deno test --parallel` itself: that test files sharing one process do not
 * share a working directory. Node and Bun give each file its own process, so
 * there is no property there to assert even if the APIs existed. The dev-server
 * integration imports Deno-only extension discovery through its module graph,
 * which the source-file heuristic cannot see. The offline React transport test
 * exercises a Deno unit-preload fixture that resolves pinned `npm:` specifiers,
 * and the React runtime prefetch test imports that same fixture; Bun and Node
 * test the published runtime artifacts instead.
 *
 * The upstream WebSocket client test drives the native `WebSocketStream`, which
 * only Deno exposes (the proxy binary is compiled with `--unstable-net`); its
 * loopback renderer lives in a Node-API fixture, so the file mentions no `Deno.`.
 *
 * The release artifact build and knowledge ingest tests drive executors
 * that allocate their working directories with `Deno.makeTempDir` inside
 * the modules under test.
 *
 * Kept here rather than duplicated in each runner so the two cannot drift, and
 * so it can be tested -- see ./runtime-test-filters.test.ts.
 *
 * @module tests/deno-only-tests
 */

/** Glob patterns for tests that must not run outside Deno. */
export const DENO_ONLY_TESTS = [
  "src/proxy/websocket-client.test.ts",
  "src/server/dev-server/handler-only.integration.test.ts",
  "src/server/handlers/request/project-run/knowledge-ingest.test.ts",
  "src/server/handlers/request/project-run/release-artifact-builds.test.ts",
  "src/testing/cwd-exclusion-*.test.ts",
  "src/testing/offline-react-transport.test.ts",
  "tests/integration/rendering/react-runtime-prefetch.test.ts",
  "tests/integration/workflow/context-serialization-edge-host.test.ts",
];
