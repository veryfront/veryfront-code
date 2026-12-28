import { getBaseLogger } from "#veryfront/utils";
import { REDACTED } from "#veryfront/utils/logger/redact.ts";
import { sanitizeBoundedDiagnosticText } from "#veryfront/errors/diagnostic-policy.ts";
import { PermitSemaphore } from "#veryfront/utils/permit-semaphore.ts";
import {
  createErrorResponseFromDefinition,
  PROJECT_EXECUTION_UNAVAILABLE,
} from "#veryfront/errors";
import {
  isChannelDispatchRoute,
  isControlPlaneSurfaceRoute,
} from "#veryfront/channels/control-plane.ts";
import { isWebSocketUpgrade } from "#veryfront/platform/compat/http/websocket.ts";
import { inheritRequestPeerProvenance } from "#veryfront/platform/adapters/runtime/shared/request-peer.ts";
import { isMonitoringPath } from "../runtime-handler/request-utils.ts";
import {
  type InstalledProjectHttpBinding,
  snapshotInstalledProjectHttpBinding,
} from "../runtime-handler/installed-project.ts";
import { getEffectiveRequestOrigin } from "../utils/request-host.ts";
import type { createHostedHttpBroker, HostedHttpInput } from "./hosted-http-broker.ts";
import type { ExecutorHttpApplicationConfiguration } from "./application-configuration.ts";

const logger = getBaseLogger("SERVER").component("hosted-http-ingress");

/** Trusted edge selection. The resolver must authorize these values against the source API. */
export interface HostedHttpRequestAuthority extends InstalledProjectHttpBinding {
  /** Source-read credential. It remains on the host and is never added to the application environment. */
  readonly sourceToken: string;
}

/**
 * Host-owned ingress composition, absent by default and never read from project configuration.
 * Proxy mode must have host project execution disabled. Complete project, immutable release,
 * and named environment identities are required; preview branches and failed resolution return
 * a non-cacheable project-execution-unavailable response without host execution fallback.
 * Control-plane routes retain their existing handlers. Preview mode (including Markdown
 * preview), component snippets (GET) and WebSocket upgrades (including preview HMR) are
 * unsupported under isolation and refused. A refused WebSocket upgrade receives a 503 without
 * a body and no 101; on Node.js the upgrade transport then closes the connection.
 * The installed application handles its own authentication, CORS and middleware.
 * Source publication, resolver authorization and executor deployment remain caller prerequisites.
 */
export interface HostedHttpIngressOptions {
  /** Maximum source resolutions and executor startup calls in flight. Default 16, maximum 256; excess requests are refused without queuing. */
  maxPreparing?: number;
  /** Existing executor pool. The caller owns its shutdown and settlement. */
  broker: Pick<ReturnType<typeof createHostedHttpBroker>, "fetch">;
  /** Authorize the exact identity and resolve its immutable image and application configuration without evaluating project code. */
  resolve(authority: HostedHttpRequestAuthority, signal: AbortSignal): Promise<
    HostedHttpInput & { configuration: ExecutorHttpApplicationConfiguration }
  >;
}

interface IngressSelection extends Partial<InstalledProjectHttpBinding> {
  sourceToken: string;
  /** Mode named by the trusted `x-environment` header. */
  mode: "preview" | "production" | undefined;
  /** Canonical mode derived from the effective request host. */
  hostMode: "preview" | "production" | undefined;
  proxyTrusted: boolean | undefined;
}

type IngressRefusalReason =
  | "unsupported-surface"
  | "untrusted-proxy"
  | "invalid-mode"
  | "missing-source-token"
  | "source-token-too-long"
  | "no-origin"
  | "preparing-saturated"
  | "invalid-identity"
  | "resolve-failed"
  | "identity-mismatch"
  | "installation-mismatch"
  | "dispatch-failed";

function refuseHostedHttpRequest(
  request: Request,
  selection: IngressSelection,
  reason: IngressRefusalReason,
  detail?: string,
): Response {
  // Use only selected diagnostic fields. A malformed request could repeat its
  // source credential in a path or identity field, so scrub that value too.
  const sourceToken = typeof selection.sourceToken === "string" ? selection.sourceToken : "";
  const safe = (value: string) => {
    if (sourceToken && value.includes("%")) {
      // Check encoded copies without putting decoded text into the log.
      try {
        if (decodeURIComponent(value).includes(sourceToken)) return REDACTED;
      } catch {
        return REDACTED;
      }
    }
    return sanitizeBoundedDiagnosticText(
      sourceToken ? value.replaceAll(sourceToken, REDACTED) : value,
    );
  };
  logger.warn("Hosted HTTP ingress refused request", {
    reason,
    method: safe(request.method),
    pathname: safe(new URL(request.url).pathname),
    ...(typeof selection.projectId === "string" && selection.projectId
      ? { project_id: safe(selection.projectId) }
      : {}),
    ...(typeof selection.releaseId === "string" && selection.releaseId
      ? { release_id: safe(selection.releaseId) }
      : {}),
    ...(typeof selection.environmentId === "string" && selection.environmentId
      ? { environment_id: safe(selection.environmentId) }
      : {}),
  });
  return createHostedHttpUnavailableResponse(request, detail);
}

/** Keep framework-owned signed dispatch on its existing handlers. */
export function isHostedHttpApplicationRequest(request: Request): boolean {
  const pathname = new URL(request.url).pathname;
  return !isMonitoringPath(pathname) &&
    !isControlPlaneSurfaceRoute(request.method, pathname) &&
    !isChannelDispatchRoute(request.method, pathname);
}

/** Preview surfaces with no isolated route. Refused, never served by the host. */
export function isUnsupportedHostedHttpSurface(request: Request): boolean {
  const pathname = new URL(request.url).pathname;
  // The snippet handler owns these prefixes only for GET; other methods reach the application.
  return isWebSocketUpgrade(request) ||
    (request.method === "GET" &&
      (pathname.startsWith("/@/") || pathname.startsWith("/@components/")));
}

export function createHostedHttpUnavailableResponse(
  request: Request,
  detail = "An authorized isolated application release is unavailable",
): Response {
  // An upgrade transport may close the socket without reading a body, so a refused
  // upgrade carries none and its request tracking completes immediately.
  if (isWebSocketUpgrade(request)) {
    return new Response(null, { status: 503, headers: { "cache-control": "no-store" } });
  }
  const response = createErrorResponseFromDefinition(PROJECT_EXECUTION_UNAVAILABLE, {
    detail,
    instance: new URL(request.url).pathname,
  });
  response.headers.set("cache-control", "no-store");
  return response;
}

/** Snapshot host callbacks once; a refused resolution never falls back to project execution on the host. */
export function createHostedHttpIngress(options: HostedHttpIngressOptions) {
  if (typeof options.resolve !== "function" || typeof options.broker?.fetch !== "function") {
    throw new TypeError("Hosted HTTP ingress requires an authorized resolver and broker");
  }
  const maxPreparing = options.maxPreparing ?? 16;
  if (!Number.isSafeInteger(maxPreparing) || maxPreparing < 1 || maxPreparing > 256) {
    throw new TypeError("Hosted HTTP ingress requires a bounded preparation limit");
  }
  const preparations = new PermitSemaphore(maxPreparing, { maxQueueSize: 0 });
  const resolve = options.resolve.bind(options);
  const fetch = options.broker.fetch.bind(options.broker);
  return async (request: Request, selection: IngressSelection): Promise<Response> => {
    request.signal.throwIfAborted();
    // Either signal naming preview refuses: a preview host cannot be relabelled
    // production by a header, and the reverse is refused too.
    if (
      isUnsupportedHostedHttpSurface(request) || selection.mode === "preview" ||
      selection.hostMode !== "production"
    ) {
      return refuseHostedHttpRequest(
        request,
        selection,
        "unsupported-surface",
        "This surface is unsupported under isolation",
      );
    }
    if (selection.proxyTrusted !== true) {
      return refuseHostedHttpRequest(request, selection, "untrusted-proxy");
    }
    if (selection.mode !== "production") {
      return refuseHostedHttpRequest(request, selection, "invalid-mode");
    }
    if (!selection.sourceToken) {
      return refuseHostedHttpRequest(request, selection, "missing-source-token");
    }
    if (selection.sourceToken.length > 8192) {
      return refuseHostedHttpRequest(request, selection, "source-token-too-long");
    }
    const origin = getEffectiveRequestOrigin(request, undefined, true);
    if (!origin) return refuseHostedHttpRequest(request, selection, "no-origin");
    if (!await preparations.tryAcquire(0, { signal: request.signal })) {
      request.signal.throwIfAborted();
      return refuseHostedHttpRequest(request, selection, "preparing-saturated");
    }
    let identity: InstalledProjectHttpBinding | undefined;
    let input: HostedHttpInput | undefined;
    try {
      request.signal.throwIfAborted();
      identity = snapshotInstalledProjectHttpBinding({
        projectId: selection.projectId,
        projectSlug: selection.projectSlug,
        releaseId: selection.releaseId,
        environmentId: selection.environmentId,
        environmentName: selection.environmentName,
      });
      input = await resolve(
        Object.freeze({ ...identity, sourceToken: selection.sourceToken }),
        request.signal,
      );
      request.signal.throwIfAborted();
      for (
        const key of [
          "projectId",
          "projectSlug",
          "releaseId",
          "environmentId",
          "environmentName",
        ] as const
      ) {
        if (input.configuration?.[key] !== identity[key]) {
          return refuseHostedHttpRequest(request, selection, "identity-mismatch");
        }
      }
      if (
        input.installation?.owner?.scopeKind !== "project" ||
        input.installation.owner.projectId !== identity.projectId ||
        input.installation.source?.releaseId !== identity.releaseId ||
        input.installation.environmentId !== identity.environmentId
      ) return refuseHostedHttpRequest(request, selection, "installation-mismatch");
      const url = new URL(request.url);
      const publicOrigin = new URL(origin);
      url.protocol = publicOrigin.protocol;
      url.host = publicOrigin.host;
      url.port = publicOrigin.port;
      const headers = new Headers(request.headers);
      headers.set("host", url.host);
      const applicationRequest = inheritRequestPeerProvenance(
        request,
        new Request(url, {
          method: request.method,
          headers,
          body: request.body,
          signal: request.signal,
          ...(request.body ? { duplex: "half" as const } : {}),
        }),
      );
      return await fetch(applicationRequest, input);
    } catch {
      request.signal.throwIfAborted();
      if (!identity) return refuseHostedHttpRequest(request, selection, "invalid-identity");
      if (!input) return refuseHostedHttpRequest(request, selection, "resolve-failed");
      return refuseHostedHttpRequest(request, selection, "dispatch-failed");
    } finally {
      // Cancellation notification does not release work still owned by resolve.
      preparations.release();
    }
  };
}
