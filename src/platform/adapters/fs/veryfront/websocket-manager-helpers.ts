import { logger as baseLogger } from "#veryfront/utils/logger/logger.ts";
import type { ContentSource, PreviewStyleArtifactInfo, ResolvedContentContext } from "./types.ts";
import { buildFileCacheKeyPrefix } from "./cache-keys.ts";

const logger = baseLogger.component("ws-helpers");

export const INVALIDATION_DEBOUNCE_MS = 100;
export const WS_RECONNECT_DELAY_MS = 5000;
export const WS_RECONNECT_MAX_DELAY_MS = 120000;
export const WS_RECONNECT_MAX_FAILURES = 10;
export const WS_HEARTBEAT_INTERVAL_MS = 60000;
export const WS_HEARTBEAT_TIMEOUT_MS = 300000;

export function getConnectionLogContext(
  projectSlug: string | undefined,
  context: Record<string, unknown> = {},
): Record<string, unknown> {
  if (!projectSlug) return context;
  return { projectSlug, ...context };
}

export function getPreviewInvalidationPrefixes(
  contentContext: ResolvedContentContext | null,
): string[] {
  if (contentContext?.sourceType !== "branch") return [];
  return [buildFileCacheKeyPrefix(contentContext)];
}

export function getReconnectDelay(consecutiveFailures: number): number {
  const delay = WS_RECONNECT_DELAY_MS * Math.pow(2, consecutiveFailures - 1);
  return Math.min(delay, WS_RECONNECT_MAX_DELAY_MS);
}

/**
 * The close codes the API answers a connection it refuses for good with: the credential was not
 * accepted (4401), it may not see this project (4403), or the channel does not exist (4404).
 * Reconnecting changes none of them, so the ladder stops instead of retrying the same token
 * forever. Nothing else is terminal: 1006, 1011, a heartbeat timeout and every network drop stay
 * on the ladder, because they are the outages reconnecting exists for.
 */
const TERMINAL_CLOSE_CODES = new Set<number>([4401, 4403, 4404]);

export function isTerminalWebSocketCloseCode(code: number): boolean {
  return TERMINAL_CLOSE_CODES.has(code);
}

export function buildReloadProjectContext(
  contentContext: ResolvedContentContext | null,
  projectSlug: string,
  projectId: string,
  preparedStyleArtifact?: PreviewStyleArtifactInfo,
): {
  projectSlug: string;
  projectId: string;
  environment: "preview" | "production";
  branch: string | null;
  releaseId: string | null;
  styleArtifactHash: string | undefined;
  styleAssetPath: string | undefined;
} {
  const environment: "preview" | "production" = contentContext?.sourceType === "branch"
    ? "preview"
    : "production";

  return {
    projectSlug,
    projectId,
    environment,
    branch: contentContext?.branch ?? null,
    releaseId: contentContext?.releaseId ?? null,
    styleArtifactHash: preparedStyleArtifact?.hash,
    styleAssetPath: preparedStyleArtifact?.assetPath,
  };
}

export function buildContentSourceLabel(
  getContentSource: () => ContentSource,
  getContentContext: () => ResolvedContentContext | null,
): { contentSource: ContentSource; branch: string | null } {
  return {
    contentSource: getContentSource(),
    branch: getContentContext()?.branch ?? null,
  };
}

export type PokeWebSocketMessage = {
  type: "poke" | "entity_updated";
  payload: Record<string, unknown>;
};

export function parsePokeWebSocketMessage(data: string): PokeWebSocketMessage | null {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    logger.warn("parsePokeWebSocketMessage: malformed JSON in WebSocket message", {
      payloadLength: data.length,
    });
    return null;
  }
  if (!raw || typeof raw !== "object") return null;

  const message = raw as Record<string, unknown>;
  const type = message.type;
  if (type !== "poke" && type !== "entity_updated") return null;

  return {
    type,
    payload: message.data && typeof message.data === "object"
      ? message.data as Record<string, unknown>
      : {},
  };
}
