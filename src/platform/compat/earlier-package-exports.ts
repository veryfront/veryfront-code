/**
 * Framework imports that hosted projects made before the package exports shrank.
 *
 * A hosted project does not choose when its framework is updated, so its code
 * keeps loading. Deno and the compiled binary resolve these imports through the
 * import map in deno.json. The npm package on Node only has its exports, so a
 * Node host resolves them here, from the same import map.
 *
 * API routes of a project that installs `veryfront` itself get the exports of
 * its version.
 *
 * @module
 */
import denoConfig from "#deno-config" with { type: "json" };

/** Import paths that left the package exports. */
export const REMOVED_ENTRY_POINTS = [
  "veryfront/agent/pause-checkpoint",
  "veryfront/runtime/managed-recovery-snapshot",
  "veryfront/agent/executor-runtime",
  "veryfront/agent/managed-broker",
  "veryfront/agent/trusted-broker",
  "veryfront/agent/identity",
  "veryfront/channels/control-plane",
  "veryfront/channels/invoke",
  "veryfront/workflow/registry",
  "veryfront/workflow/claude-code/types",
  "veryfront/workflow/discovery",
  "veryfront/events/canonical-v1",
  "veryfront/observability/otlp-setup",
  "veryfront/errors/general",
  "veryfront/errors/module",
  "veryfront/utils",
  "veryfront/utils/logger",
  "veryfront/release-assets",
  "veryfront/provider/veryfront-cloud/cli-context",
  "veryfront/provider/shared",
  "veryfront/provider/openai-reasoning",
  "veryfront/provider/types",
  "veryfront/integrations/diagnostics",
  "veryfront/extensions/types",
  "veryfront/extensions/distributed",
  "veryfront/extensions/distributed/agent-memory-support",
  "veryfront/extensions/distributed/cache-support",
  "veryfront/extensions/distributed/rate-limit-support",
  "veryfront/extensions/distributed/routing-invalidation-support",
  "veryfront/extensions/dev-ui",
  "veryfront/extensions/dev-ui/protocol",
  "veryfront/extensions/rendering",
  "veryfront/extensions/compat",
  "veryfront/extensions/first-party-import",
  "veryfront/extensions/websocket",
  "veryfront/platform",
  "veryfront/platform/path",
  "veryfront/scaffold",
  "veryfront/chat/message-prep",
  "veryfront/server/http-broker",
  "veryfront/server/http-runtime",
  "veryfront/server/http-resolver",
  "veryfront/server/http-host",
] as const;

/** Entry points that stayed, but export fewer names than before. */
const REDUCED_ENTRY_POINTS = [
  "veryfront",
  "veryfront/agent",
  "veryfront/index.client",
  "veryfront/eval",
  "veryfront/integrations",
  "veryfront/mcp",
  "veryfront/provider",
  "veryfront/schedule",
  "veryfront/security",
  "veryfront/skill",
  "veryfront/task",
  "veryfront/testing",
  "veryfront/tool",
  "veryfront/webhook",
  "veryfront/workflow",
  // Last, because the secret scanner reads a path after "oauth" as a key.
  "veryfront/oauth",
] as const;

const EARLIER_SPECIFIERS: ReadonlySet<string> = new Set([
  ...REMOVED_ENTRY_POINTS,
  ...REDUCED_ENTRY_POINTS,
]);

/**
 * The module that an earlier framework import loaded, or `null` when the
 * package exports already give the same answer.
 */
export function resolveEarlierFrameworkImport(
  specifier: string,
  moduleUrl: string = import.meta.url,
): string | null {
  if (!EARLIER_SPECIFIERS.has(specifier)) return null;
  const target = (denoConfig.imports as Record<string, string>)[specifier];
  if (!target) return null;
  const path = moduleUrl.endsWith(".js") ? target.replace(/\.tsx?$/, ".js") : target;
  return new URL(path, new URL("../../../", moduleUrl)).href;
}
