import { captureInheritedGetter } from "#veryfront/platform/compat/primordials/accessor.ts";
import { requireHostPrivateApiHttps } from "#veryfront/config/host-api-base.ts";
import {
  createInstalledConfigurationRegistry,
  type InstalledConfigurationReferences,
} from "./installed-configuration-registry.ts";
import type { CapturedProjectConfiguration } from "../project-env/captured-configuration.ts";
import { dispatchAdmittedProjectRun } from "#veryfront/agent/service/admitted-project-run-dispatch.ts";
import { BrokerIngressError } from "#veryfront/agent/service/broker-ingress.ts";
import { executeInstalledProjectRun } from "#veryfront/agent/hosted/installed-project-run-session.ts";
import type { HostedExecutorSessionOptions } from "#veryfront/agent/hosted/executor-session.ts";
import type { HostedExecutorSessionPool } from "#veryfront/agent/hosted/executor-session-pool.ts";
import { snapshotExecutorProjectRunCredentials } from "#veryfront/agent/hosted/executor-project-run-context.ts";
import {
  INGRESS_AUTHORIZATION_HEADER,
  INGRESS_INFERENCE_TOKEN_HEADER,
  INGRESS_RUN_EVENT_TOKEN_HEADER,
  INGRESS_RUN_STOP_TOKEN_HEADER,
  readIngressCredential,
} from "#veryfront/security/http/ingress-credentials.ts";
import type { HandlerContext } from "#veryfront/types";

// Resolved along the prototype chain, not read as own properties: a host
// that installs `class extends Request {}` as the global (what
// @hono/node-server's serve() does) leaves the native accessors one hop up.
const readRequestHeaders = captureInheritedGetter<Headers>(
  Request.prototype,
  "headers",
  "Request",
);
const getHeader = Headers.prototype.get, apply = Reflect.apply, now = Date.now;
const newId = crypto.randomUUID.bind(crypto);

/** Host-installed composition only. No project configuration or request can register an image. */
export function createInstalledProjectRunDispatcher(options: {
  installations: readonly { image: string; configuration: CapturedProjectConfiguration }[];
  configurationReferences: InstalledConfigurationReferences;
  apiUrl: string;
  expectedBrokerInstanceId: string;
  sessions: Pick<HostedExecutorSessionPool, "start">;
  allocator: HostedExecutorSessionOptions["allocator"];
  connectTransport: HostedExecutorSessionOptions["connectTransport"];
  ownerSignal: AbortSignal;
  observeAttachment?: HostedExecutorSessionOptions["observeAttachment"];
  fetch?: typeof globalThis.fetch;
}) {
  const apiUrl = requireHostPrivateApiHttps(options.apiUrl).replace(/\/+$/, "");
  const api = new URL(apiUrl);
  if (api.username || api.password || api.search || api.hash) {
    throw new TypeError("Run credential egress requires an unambiguous API base");
  }
  const registry = createInstalledConfigurationRegistry(
    options.installations,
    options.configurationReferences,
  );
  const { expectedBrokerInstanceId, sessions, allocator, ownerSignal, observeAttachment } = options;
  const connectTransport = options.connectTransport.bind(options), transport = options.fetch;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(expectedBrokerInstanceId)) {
    throw new TypeError("Invalid broker identity");
  }
  const dispatch = async (
    request: Request,
    context: Pick<HandlerContext, "adapter" | "projectSlug" | "projectId">,
  ) => {
    ownerSignal.throwIfAborted();
    const authorization = readIngressCredential(request, INGRESS_AUTHORIZATION_HEADER);
    const eventToken = readIngressCredential(request, INGRESS_RUN_EVENT_TOKEN_HEADER);
    const inferenceToken = readIngressCredential(request, INGRESS_INFERENCE_TOKEN_HEADER);
    const stopToken = readIngressCredential(request, INGRESS_RUN_STOP_TOKEN_HEADER);
    const signature = apply(getHeader, readRequestHeaders(request), [
      "x-veryfront-control-plane-jws",
    ]);
    const credentials = snapshotExecutorProjectRunCredentials({
      signature,
      invocationToken: authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined,
      eventToken,
      ...(inferenceToken === null ? {} : { inferenceToken }),
      ...(stopToken === null ? {} : { stopToken }),
    });
    return dispatchAdmittedProjectRun({
      request,
      signal: ownerSignal,
      context,
      apiUrl,
      fetch: transport,
      resolveSource(selection) {
        ownerSignal.throwIfAborted();
        // Match the API admission receipt's PublicRunIdSchema before building stop routes.
        if (
          api.protocol === "https:" && stopToken !== null &&
          !/^[a-zA-Z0-9_-]{1,128}$/.test(selection.runId)
        ) {
          throw new BrokerIngressError(400, "BROKER_INGRESS_INVALID_BODY");
        }
        const source = registry.select(selection.runtimeConfiguration);
        if (source.configuration.projectSlug !== selection.projectSlug) {
          throw new TypeError("Installed source slug mismatch");
        }
        return Promise.resolve(source);
      },
      async dispatch(source, selection, expiresAtMs, signal) {
        ownerSignal.throwIfAborted();
        signal.throwIfAborted();
        const requestedAt = now(), hardDeadlineAt = expiresAtMs;
        if (hardDeadlineAt - requestedAt < 2) {
          throw new Error("Project run admission expired before allocation");
        }
        return executeInstalledProjectRun({
          sessions,
          session: {
            request: {
              allocationId: newId(),
              invocationId: newId(),
              owner: { scopeKind: "project", projectId: selection.projectId },
              source: { type: "release", releaseId: source.reference.releaseId },
              executionProfile: "project-runs",
              requestedAt,
              prepareDeadlineAt: Math.min(requestedAt + 30000, hardDeadlineAt),
              hardDeadlineAt,
            },
            expectedBrokerInstanceId,
            expectedImage: source.image,
            allocator,
            connectTransport,
            preparationSignal: signal,
            ownerSignal: AbortSignal.any([signal, ownerSignal]),
            ...(observeAttachment ? { observeAttachment } : {}),
          },
          installation: {
            version: 1,
            mode: "project-runs",
            owner: { scopeKind: "project", projectId: selection.projectId },
            source: { type: "release", releaseId: source.reference.releaseId },
            root: "project",
            runId: selection.runId,
            canonicalRunId: selection.canonicalRunId,
            attemptId: selection.executionAttemptId,
            requestSha256: selection.requestSha256,
            kind: selection.kind,
            target: selection.target,
            runtimeConfiguration: source.reference,
          },
          configuration: source.configuration,
          credentials,
          // Operator-approved HTTP retains legacy dispatch until the HTTPS-only hop is enabled.
          credentialEgress: api.protocol === "https:"
            ? {
              allowedOrigins: [api.origin],
              routes: [
                ...(selection.kind === "task"
                  ? [{
                    id: "run.task-child",
                    url: `${apiUrl}/runs`,
                    credential: "invocationToken" as const,
                  }]
                  : []),
                {
                  id: "run.events",
                  url: `${apiUrl}/runs/${encodeURIComponent(selection.canonicalRunId)}/events`,
                  credential: "eventToken",
                },
                {
                  id: "run.embedding-contexts",
                  url: `${apiUrl}/runs/${
                    encodeURIComponent(selection.canonicalRunId)
                  }/embedding-contexts`,
                  credential: "eventToken",
                },
                {
                  id: "run.cancellation-status",
                  method: "GET",
                  url: `${apiUrl}/runs/${encodeURIComponent(selection.runId)}/cancellation-status`,
                  credential: "stopToken",
                },
                {
                  id: "run.cancellation-ack",
                  url: `${apiUrl}/runs/${encodeURIComponent(selection.runId)}/cancellation-ack`,
                  credential: "stopToken",
                },
                {
                  id: "run.pause-ack",
                  url: `${apiUrl}/runs/${encodeURIComponent(selection.runId)}/pause-ack`,
                  credential: "stopToken",
                },
              ],
              fetch: transport,
            }
            : undefined,
          rawBody: selection.rawBody,
        });
      },
    });
  };
  return Object.assign(dispatch, {
    confirmProjectRunExecution(kind: "task" | "workflow", reference: unknown) {
      ownerSignal.throwIfAborted();
      if (kind !== "task" && kind !== "workflow") throw new TypeError("Invalid project run kind");
      return registry.select(reference).reference;
    },
  });
}
