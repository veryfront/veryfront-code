import { requireHostPrivateApiHttps } from "#veryfront/config/host-api-base.ts";
import { createInstrumentedFetch } from "#veryfront/observability/auto-instrument/http-instrumentation.ts";
import { isGlobalTracerProviderInstalled } from "#veryfront/observability/tracing/api-shim.ts";
import { privateJsonParse } from "#veryfront/security/private-json.ts";
import { readResponseBytesPrefix } from "#veryfront/utils/response-body.ts";
import { BrokerIngressError } from "./broker-ingress.ts";

const admissionSlice = String.prototype.slice,
  admissionApply = Reflect.apply,
  admissionEncode = encodeURIComponent;

/** Construct only the fixed runtime endpoints, with linear trailing-slash normalization. */
export function runtimeAdmissionEndpoint(
  apiUrl: string,
  runId: string,
  operation: "admission" | "project-admission" | "project-admission/observe",
): string {
  let end = apiUrl.length;
  while (end > 0 && apiUrl[end - 1] === "/") end--;
  return `${admissionApply(admissionSlice, apiUrl, [0, end])}/runs/${
    admissionEncode(runId)
  }/runtime/${operation}`;
}

function runtimeAdmissionFailure(status: number): BrokerIngressError {
  if (status === 409) return new BrokerIngressError(409, "BROKER_RUN_NOT_ACTIVE");
  if (status === 401 || status === 403) {
    return new BrokerIngressError(403, "BROKER_INGRESS_SCOPE_DENIED");
  }
  return new BrokerIngressError(503, "BROKER_UNAVAILABLE");
}

/** One bounded claim. An ambiguous response never authorizes a retry or allocation. */
export async function postRuntimeAdmission<T>(input: {
  url: string;
  headers: Readonly<Record<string, string>>;
  body: string;
  signal: AbortSignal;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  validate(value: unknown): T;
}): Promise<T> {
  requireHostPrivateApiHttps(input.url);
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    throw new TypeError("Invalid host-owned admission endpoint");
  }
  if (
    !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search ||
    url.hash
  ) {
    throw new TypeError("Invalid host-owned admission endpoint");
  }
  const timeoutMs = Math.min(input.timeoutMs ?? 5_000, 5_000);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new TypeError("Invalid admission budget");
  if (timeoutMs === 0) throw new BrokerIngressError(409, "BROKER_RUN_NOT_ACTIVE");
  const validate = input.validate;
  const headers = { ...input.headers };
  const body = input.body;
  const deadline = new AbortController();
  const signal = AbortSignal.any([input.signal, deadline.signal]);
  const timer = setTimeout(
    () => deadline.abort(new DOMException("Runtime admission timed out", "TimeoutError")),
    timeoutMs,
  );
  let response: Response | undefined;
  try {
    signal.throwIfAborted();
    const transport = input.fetch ??
      (isGlobalTracerProviderInstalled()
        ? createInstrumentedFetch(globalThis.fetch)
        : globalThis.fetch);
    response = await transport(url.href, {
      method: "POST",
      redirect: "error",
      signal,
      headers,
      body,
    });
    if (response.status !== 200) throw runtimeAdmissionFailure(response.status);
    const content = await readResponseBytesPrefix(response, 16 * 1024, signal);
    if (content.truncated) throw new BrokerIngressError(503, "BROKER_UNAVAILABLE");
    const result = validate(
      privateJsonParse(new TextDecoder("utf-8", { fatal: true }).decode(content.bytes)),
    );
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (response?.body && !response.bodyUsed) {
      void Promise.resolve().then(() => response!.body?.cancel()).catch(() => {});
    }
    if (error instanceof BrokerIngressError) throw error;
    const failure = new BrokerIngressError(503, "BROKER_UNAVAILABLE");
    Object.defineProperty(failure, "cause", { value: error });
    throw failure;
  } finally {
    clearTimeout(timer);
  }
}
