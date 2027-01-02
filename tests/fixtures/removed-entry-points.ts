import { REMOVED_ENTRY_POINTS } from "#veryfront/platform/compat/earlier-package-exports.ts";

export { REMOVED_ENTRY_POINTS };

/** Names that left an entry point whose path stayed, with one example each. */
export const REMOVED_NAMES = {
  "veryfront": "sanitizeData",
  "veryfront/index.client": "sanitizeData",
  "veryfront/agent": "bootstrapConversationAgentRun",
  "veryfront/eval": "discoverEvals",
  "veryfront/integrations": "executeRemoteIntegrationTool",
  "veryfront/mcp": "getMCPRegistry",
  "veryfront/oauth": "OAuthTokensSchema",
  "veryfront/provider": "resolveVeryfrontCloudModelId",
  "veryfront/schedule": "discoverSchedules",
  "veryfront/security": "validatePathSync",
  "veryfront/skill": "parseSkillFrontmatter",
  "veryfront/task": "deriveTaskId",
  "veryfront/testing": "getTestTimeScale",
  "veryfront/tool": "isToolVisibleTo",
  "veryfront/webhook": "discoverWebhooks",
  "veryfront/workflow": "getWorkflowTenant",
} as const;

/** The removed paths that API routes could load before the removal. */
export const REMOVED_BUT_LOADED_IN_API_ROUTES = [
  "veryfront/agent/identity",
  "veryfront/workflow/discovery",
  "veryfront/errors/general",
  "veryfront/utils",
  "veryfront/errors/module",
  "veryfront/channels/invoke",
  "veryfront/utils/logger",
  "veryfront/provider/shared",
  "veryfront/integrations/diagnostics",
  "veryfront/extensions/distributed",
  "veryfront/extensions/rendering",
  "veryfront/extensions/websocket",
  "veryfront/platform/path",
  "veryfront/platform",
] as const;

/** The removed paths that pages could load before the removal. */
export const REMOVED_BUT_LOADED_IN_PAGES = [
  "veryfront/workflow/registry",
  "veryfront/workflow/claude-code/types",
  "veryfront/workflow/discovery",
  "veryfront/events/canonical-v1",
  "veryfront/observability/otlp-setup",
  "veryfront/errors/general",
  "veryfront/utils",
  "veryfront/errors/module",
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
  "veryfront/extensions/distributed/rate-limit-support",
  "veryfront/extensions/distributed/routing-invalidation-support",
  "veryfront/extensions/distributed/cache-support",
  "veryfront/extensions/dev-ui",
  "veryfront/extensions/dev-ui/protocol",
  "veryfront/extensions/rendering",
  "veryfront/extensions/compat",
  "veryfront/extensions/first-party-import",
  "veryfront/extensions/websocket",
  "veryfront/platform/path",
  "veryfront/chat/message-prep",
  "veryfront/server/http-resolver",
] as const;
