import { HMR_MAX_MESSAGES_PER_MINUTE, serverLogger } from "#veryfront/utils";
import { RateLimiter } from "#veryfront/modules/server/index.ts";
import { VeryfrontError } from "#veryfront/errors";
import { BaseHandler } from "../response/base.ts";
import {
  type HandlerContext,
  type HandlerMetadata,
  HandlerPriority,
  type HandlerResult,
} from "../types.ts";
import { ReloadNotifier } from "../../reload-notifier.ts";
import { invalidateProjectCaches } from "../../context/cache-invalidation.ts";
import { isExtendedFSAdapter } from "#veryfront/platform/adapters/fs/wrapper.ts";
import {
  addClient,
  clearAll,
  getClient,
  getClientCount,
  getClientDetails,
  removeClient,
} from "./hmr-client-manager.ts";
import { handleHmrClientMessage } from "./hmr-client-message.ts";
import { getPingIntervalMs, startPingInterval, stopPingInterval } from "./hmr-ping-keepalive.ts";
import { broadcastUpdate, getMetrics } from "./hmr-message-router.ts";
import { getEffectiveRequestOrigin } from "../../utils/request-host.ts";
import { isTrustedLocalControlRequest } from "#veryfront/security/http/local-control-request.ts";
import { acceptsPreviewOrigin } from "#veryfront/security/http/preview-origin.ts";
import { requestForWebSocketUpgrade } from "#veryfront/security/http/ingress-credentials.ts";

const logger = serverLogger.component("hmr-handler");
const HMR_WEBSOCKET_UPGRADE_OPTIONS = { idleTimeout: 0 } as const;

// Re-export the interface so external consumers can still access it from this module
export type { HMRClientInfo } from "./hmr-client-manager.ts";

// Priority between auth (0) and high (100)
const PRIORITY_HMR: HandlerPriority = HandlerPriority.EARLY;

function getMessageEventData(event: Event): unknown {
  return "data" in event ? (event as { data: unknown }).data : undefined;
}

export class HMRHandler extends BaseHandler {
  private static rateLimiter = new RateLimiter(HMR_MAX_MESSAGES_PER_MINUTE);
  private static reloadUnsubscribe: (() => void) | null = null;
  private static externalBroadcastSourceCount = 0;
  private static initialized = false;

  metadata: HandlerMetadata = {
    name: "HMRHandler",
    priority: PRIORITY_HMR,
    patterns: [{ pattern: "/_ws", exact: true }],
    enabled: () => true,
  };

  private static initialize(): void {
    if (HMRHandler.initialized) return;
    HMRHandler.initialized = true;

    logger.debug("Subscribing to ReloadNotifier");

    HMRHandler.reloadUnsubscribe = ReloadNotifier.subscribe((changedPaths, project) => {
      logger.debug("ReloadNotifier callback triggered", {
        changedPaths,
        projectSlug: project?.projectSlug,
        clientCount: getClientCount(),
      });

      const projectSlug = project?.projectSlug ?? "preview";
      void invalidateProjectCaches(projectSlug, changedPaths, {
        projectId: project?.projectId,
        environment: project?.environment,
        branchId: project?.branch ?? undefined,
      });

      if (HMRHandler.externalBroadcastSourceCount > 0) {
        logger.debug("Skipping handler broadcast - external source active", {
          projectSlug: project?.projectSlug,
          externalBroadcastSourceCount: HMRHandler.externalBroadcastSourceCount,
        });
        return;
      }

      broadcastUpdate(changedPaths, project);
    });

    startPingInterval();

    logger.debug("Initialized - listening for reload events", {
      pingIntervalMs: getPingIntervalMs(),
    });
  }

  async handle(req: Request, ctx: HandlerContext): Promise<HandlerResult> {
    if (!this.shouldHandle(req, ctx)) return this.continue();

    const isPreviewMode = ctx.requestContext?.mode === "preview";
    const isLocal = !!ctx.isLocalProject;

    if (!isPreviewMode && !isLocal) {
      logger.warn("Skipping /_ws - not a resolved preview or local project", {
        mode: ctx.requestContext?.mode,
        isLocalProject: ctx.isLocalProject,
        isPreviewMode,
        isLocal,
      });
      return this.continue();
    }

    const upgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket";
    if (upgrade) {
      const site = ctx.requestOrigin === undefined
        ? getEffectiveRequestOrigin(req)
        : ctx.requestOrigin;
      if (!acceptsPreviewOrigin(req.headers.get("origin"), site)) {
        return this.respond(new Response("Forbidden", { status: 403 }));
      }
    }

    HMRHandler.initialize();

    // In proxy mode, ensure the adapter is initialized so WebSocketManager connects
    // to receive poke notifications. Without this, pokes from API are never received
    // because adapters are lazily created only when page requests come in.
    if (ctx.projectSlug && ctx.proxyToken && ctx.adapter?.fs) {
      this.ensureAdapterInitialized(ctx).catch((error) => {
        logger.warn("Failed to ensure adapter initialization", {
          projectSlug: ctx.projectSlug,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }

    if (!upgrade) {
      const status = {
        status: "ok",
        message: "HMR WebSocket endpoint - connect via WebSocket",
      };
      const body = isLocal && isTrustedLocalControlRequest(req)
        ? {
          ...status,
          clients: getClientCount(),
          clientDetails: getClientDetails(),
          metrics: { ...getMetrics(), reloadNotifierMetrics: ReloadNotifier.getMetrics() },
        }
        : status;
      return this.respond(Response.json(body, { headers: { "cache-control": "no-store" } }));
    }

    if (!ctx.adapter?.server) {
      return this.respond(new Response("WebSocket not supported", { status: 501 }));
    }

    try {
      const { socket, response } = ctx.adapter.server.upgradeWebSocket(
        requestForWebSocketUpgrade(req),
        HMR_WEBSOCKET_UPGRADE_OPTIONS,
      );

      const now = Date.now();
      const clientId = crypto.randomUUID().slice(0, 8);

      addClient({
        id: clientId,
        socket,
        connectedAt: now,
        projectSlug: ctx.projectSlug,
        userAgent: req.headers.get("user-agent") ?? undefined,
        lastActivity: now,
      });

      // Send connected message when socket opens
      const sendConnected = () => {
        try {
          socket.send(JSON.stringify({ type: "connected" }));
        } catch (_) {
          /* expected: socket may have closed immediately */
        }
      };

      if (socket.readyState === WebSocket.OPEN) {
        sendConnected();
      } else {
        socket.addEventListener("open", sendConnected, { once: true });
      }

      // Handle incoming messages (size/rate guard, ping/pong, activity tracking)
      socket.addEventListener("message", (event) => {
        handleHmrClientMessage({
          socket,
          data: getMessageEventData(event),
          rateLimiter: HMRHandler.rateLimiter,
          onActivity: () => {
            const client = getClient(clientId);
            if (client) {
              client.lastActivity = Date.now();
            }
          },
        });
      });

      // Clean up on close or error
      const cleanup = () => {
        HMRHandler.rateLimiter.cleanup(socket);
        removeClient(clientId);
      };
      socket.addEventListener("close", cleanup);
      socket.addEventListener("error", cleanup);

      logger.debug("Client connected", {
        clientId,
        projectSlug: ctx.projectSlug,
        totalClients: getClientCount(),
      });

      return this.respond(response);
    } catch (error) {
      if (error instanceof VeryfrontError && error.status === 501) {
        logger.warn("WebSocket upgrade not supported by runtime", { error });
        return this.respond(new Response("WebSocket not supported", { status: 501 }));
      }

      logger.error("WebSocket upgrade failed", { error });
      return this.respond(new Response("WebSocket upgrade failed", { status: 500 }));
    }
  }

  /**
   * Ensure the adapter is initialized so WebSocketManager connects to receive pokes.
   * In proxy mode, adapters are lazily created per-project. If no page request has been
   * made for the project yet, the WebSocketManager won't be connected and pokes from
   * the API will never be received.
   */
  private async ensureAdapterInitialized(ctx: HandlerContext): Promise<void> {
    const { projectSlug, proxyToken, adapter, resolvedEnvironment } = ctx;
    if (!projectSlug || !proxyToken || !adapter?.fs) return;

    const fs = adapter.fs;
    if (!isExtendedFSAdapter(fs) || !fs.runWithContext) return;

    const isPreview = resolvedEnvironment === "preview";
    if (!isPreview) return;

    logger.debug("Ensuring adapter initialized for preview HMR", {
      projectSlug,
      resolvedEnvironment,
    });

    try {
      await fs.runWithContext(
        projectSlug,
        proxyToken,
        async () => {
          await fs.exists("veryfront.config.ts");
          logger.debug("Adapter initialized for poke reception", {
            projectSlug,
          });
        },
        ctx.projectId,
        {
          productionMode: false,
          branch: ctx.requestContext?.branch ?? "main",
          // The named environment, not the mode in `resolvedEnvironment`. Must
          // match what renders resolve, or HMR warms a different adapter and
          // its WebSocketManager never receives pokes.
          environmentName: ctx.environmentName ?? null,
        },
      );
    } catch (error) {
      logger.warn("Adapter initialization failed (pokes may not be received)", {
        projectSlug,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  static getClientCount(): number {
    return getClientCount();
  }

  static getMetrics(): {
    clients: number;
    broadcastsSent: number;
    messagesForwarded: number;
    lastBroadcastTime: number;
  } {
    return getMetrics();
  }

  static registerExternalBroadcastSource(): () => void {
    HMRHandler.externalBroadcastSourceCount++;

    return () => {
      HMRHandler.externalBroadcastSourceCount = Math.max(
        0,
        HMRHandler.externalBroadcastSourceCount - 1,
      );
    };
  }

  static shutdown(): void {
    HMRHandler.reloadUnsubscribe?.();
    HMRHandler.reloadUnsubscribe = null;

    stopPingInterval();
    clearAll();
    HMRHandler.rateLimiter = new RateLimiter(HMR_MAX_MESSAGES_PER_MINUTE);
    HMRHandler.externalBroadcastSourceCount = 0;

    HMRHandler.initialized = false;

    logger.debug("Shutdown complete");
  }
}
