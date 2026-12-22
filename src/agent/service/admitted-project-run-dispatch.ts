import { createProjectRunOwnershipMonitor } from "./project-run-ownership-monitor.ts";
import { prepareProjectRunBrokerIngress } from "./project-run-broker-ingress.ts";
import {
  claimProjectRunBrokerAdmission,
  observeProjectRunBrokerAdmission,
} from "./project-run-broker-admission.ts";
import { BrokerIngressError } from "./broker-ingress.ts";
import {
  INGRESS_API_TOKEN_HEADER,
  INGRESS_AUTHORIZATION_HEADER,
  INGRESS_RUN_EVENT_TOKEN_HEADER,
  readIngressCredential,
} from "#veryfront/security/http/ingress-credentials.ts";
import type { HandlerContext } from "#veryfront/types";

type Selection = Awaited<ReturnType<typeof prepareProjectRunBrokerIngress>>;
const now = Date.now;

/** Host-only dispatch ordering: verify, resolve fixed source, consume API admission, then allocate. */
export async function dispatchAdmittedProjectRun<TSource, TResult>(input: {
  request: Request;
  signal?: AbortSignal;
  context: Pick<HandlerContext, "adapter" | "projectSlug" | "projectId">;
  /** Fixed host configuration, never project request data. */
  apiUrl: string;
  fetch?: typeof globalThis.fetch;
  /** Read-only registry validation; must not allocate or evaluate project code. */
  resolveSource(selection: Selection, signal: AbortSignal): Promise<TSource>;
  /** Called after exact admission, bounded by execution expiry and a continuously observed ownership signal. */
  dispatch(
    source: TSource,
    selection: Selection,
    expiresAtMs: number,
    signal: AbortSignal,
  ): Promise<TResult>;
}): Promise<TResult> {
  const request = input.request, context = input.context;
  const signal = input.signal ? AbortSignal.any([request.signal, input.signal]) : request.signal;
  const resolveSource = input.resolveSource.bind(input), dispatch = input.dispatch.bind(input);
  const apiUrl = input.apiUrl, transport = input.fetch;
  const authorization = readIngressCredential(request, INGRESS_AUTHORIZATION_HEADER);
  const proxyToken = readIngressCredential(request, INGRESS_API_TOKEN_HEADER);
  const eventToken = readIngressCredential(request, INGRESS_RUN_EVENT_TOKEN_HEADER);
  if (!authorization?.startsWith("Bearer ") || !eventToken) {
    throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
  }
  const authToken = authorization.slice(7);
  if (!authToken || (proxyToken !== null && proxyToken !== authToken)) {
    throw new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
  }
  const selected = await prepareProjectRunBrokerIngress(request, context, { signal });
  const remaining = () => selected.signatureExpiresAtMs - now();
  signal.throwIfAborted();
  if (remaining() <= 0) throw new BrokerIngressError(409, "BROKER_RUN_NOT_ACTIVE");
  const source = await resolveSource(selected, signal);
  signal.throwIfAborted();
  const receipt = await claimProjectRunBrokerAdmission({
    apiUrl,
    authToken,
    eventToken,
    projectId: selected.projectId,
    canonicalRunId: selected.canonicalRunId,
    runId: selected.runId,
    kind: selected.kind,
    attemptId: selected.executionAttemptId,
    requestSha256: selected.requestSha256,
    runtimeConfiguration: selected.runtimeConfiguration,
    timeoutMs: Math.max(0, remaining()),
    signal,
    fetch: transport,
  });
  signal.throwIfAborted();
  const expiresAtMs = Math.min(selected.signatureExpiresAtMs, receipt.expiresAtMs);
  if (expiresAtMs <= now()) throw new BrokerIngressError(409, "BROKER_RUN_NOT_ACTIVE");
  const monitor = createProjectRunOwnershipMonitor({
    initialExpiresAtMs: receipt.expiresAtMs,
    executionDeadlineAtMs: receipt.executionExpiresAtMs,
    ownerSignal: signal,
    observe: (signal) =>
      observeProjectRunBrokerAdmission({
        apiUrl,
        authToken,
        eventToken,
        projectId: selected.projectId,
        canonicalRunId: selected.canonicalRunId,
        runId: selected.runId,
        kind: selected.kind,
        attemptId: selected.executionAttemptId,
        requestSha256: selected.requestSha256,
        runtimeConfiguration: selected.runtimeConfiguration,
        signal,
        fetch: transport,
      }),
  });
  try {
    return await dispatch(source, selected, receipt.executionExpiresAtMs, monitor.signal);
  } finally {
    await monitor.close();
  }
}
