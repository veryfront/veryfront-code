import { copyPrivateMap } from "#veryfront/security/private-map.ts";
import type {
  createExecutorRunEventTransport,
  RunStopTransport,
} from "#veryfront/agent/hosted/run-credential-egress-client.ts";
import {
  type ExecutorProjectRunCredentials,
  snapshotExecutorProjectRunCredentials,
} from "#veryfront/agent/hosted/executor-project-run-context.ts";
import {
  assertNativeRequestProcessing,
  createNativeRequest,
  createNativeRequestInit,
} from "#veryfront/platform/compat/http/native-request-init.ts";
import { sealIngressCredentials } from "#veryfront/security/http/ingress-credentials.ts";
import { createExecutorProjectRunRuntime } from "#veryfront/agent/hosted/executor-project-run-runtime.ts";
import {
  type ExecutorProjectRunInstall,
  getExecutorProjectRunInstallSchema,
  parseExecutorInstallation,
} from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import type { InstalledExecutorRuntime } from "#veryfront/agent/hosted/executor-runtime-install.ts";
import {
  chainPrivatePromise,
  createPrivateDeferred,
  resolvePrivatePromise,
} from "#veryfront/security/private-promise.ts";
import {
  type CapturedProjectConfiguration,
  snapshotCapturedProjectConfiguration,
} from "../project-env/captured-configuration.ts";
import { createInstalledProjectApplicationRuntime } from "./application-runtime.ts";

const CleanupFailure = AggregateError, apply = Reflect.apply, appendError = Array.prototype.push;
/** After authenticated artifact installation only. Execution credentials never enter the project environment; source-read credentials are not accepted. */
export async function createExecutorProjectRunApplicationRuntime(options: {
  installation: ExecutorProjectRunInstall;
  configuration: CapturedProjectConfiguration;
  credentials: ExecutorProjectRunCredentials;
  hostStop?: RunStopTransport;
  hostEvents?: ReturnType<typeof createExecutorRunEventTransport>;
  projectDir: string;
  signal: AbortSignal;
}): Promise<InstalledExecutorRuntime> {
  const input = parseExecutorInstallation(
    getExecutorProjectRunInstallSchema(),
    options.installation,
  );
  const configuration = snapshotCapturedProjectConfiguration(
    options.configuration,
    input.runtimeConfiguration,
  );
  const credentials = snapshotExecutorProjectRunCredentials(options.credentials);
  const hostStop = options.hostStop;
  const hostEvents = options.hostEvents;
  if (
    input.hostEvents === true
      ? typeof hostEvents?.append !== "function" || hostEvents.bodyOperation?.mode !== "stream" ||
        typeof hostEvents.bodyOperation.handle !== "function"
      : hostEvents !== undefined
  ) {
    throw new TypeError("Run event transport does not match installation");
  }
  if (
    (input.hostStopExpiresAt !== undefined) !== (hostStop !== undefined) ||
    hostStop?.expiresAt !== (input.hostStopExpiresAt ?? undefined)
  ) {
    throw new TypeError("Run stop transport does not match installation");
  }
  if (hostStop && credentials.stopToken !== undefined) {
    throw new TypeError("Ambiguous run stop capability");
  }
  const headers = new Headers({
    "content-type": "application/json",
    "x-veryfront-control-plane-jws": credentials.signature,
    authorization: `Bearer ${credentials.invocationToken}`,
    "x-token": credentials.invocationToken,
    "x-veryfront-run-event-token": credentials.eventToken,
    ...(credentials.inferenceToken
      ? { "x-veryfront-inference-token": credentials.inferenceToken }
      : {}),
    ...(credentials.stopToken ? { "x-veryfront-run-stop-token": credentials.stopToken } : {}),
  });
  const signal = options.signal;
  const application = await createInstalledProjectApplicationRuntime({
    installation: input,
    hostStop,
    hostAppend: hostEvents?.append,
    configuration,
    signal,
    projectDir: options.projectDir,
  });
  let runtime: InstalledExecutorRuntime;
  try {
    runtime = createExecutorProjectRunRuntime({
      input,
      configuration,
      signal,
      async execute(_request, _configuration, executionSignal, rawBody) {
        assertNativeRequestProcessing();
        const request = sealIngressCredentials(createNativeRequest(
          `https://project-runtime.invalid/api/control-plane/runs/${
            encodeURIComponent(input.runId)
          }/execute`,
          createNativeRequestInit(undefined, {
            method: "POST",
            headers,
            body: rawBody,
            signal: executionSignal,
          }),
        ));
        const response = await application.handle(request);
        const body = await response.json();
        const responseHeaders: string[][] = [];
        for (
          const name of [
            "content-type",
            "x-veryfront-runtime-id",
            "x-veryfront-runtime-name",
            "x-veryfront-runtime-mode",
          ]
        ) {
          const value = response.headers.get(name);
          if (value !== null) responseHeaders.push([name, value]);
        }
        return { status: response.status, headers: responseHeaders, body };
      },
    });
  } catch (error) {
    try {
      await application.close();
    } catch (error_) {
      throw new CleanupFailure([error, error_], "Project run startup and cleanup failed");
    }
    throw error;
  }
  const retired = createPrivateDeferred<void>();
  void chainPrivatePromise(retired.promise, () => {}, () => {});
  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    if (closing) return closing;
    closing = chainPrivatePromise(resolvePrivatePromise(), async () => {
      const failures: unknown[] = [];
      try {
        await runtime.close();
      } catch (error) {
        apply(appendError, failures, [error]);
      }
      try {
        await application.close();
      } catch (error) {
        apply(appendError, failures, [error]);
      }
      try {
        await application.settled;
      } catch (error) {
        apply(appendError, failures, [error]);
      }
      signal.removeEventListener("abort", abort);
      if (failures.length > 0) throw new CleanupFailure(failures, "Project run cleanup failed");
    });
    void chainPrivatePromise(closing, retired.resolve, retired.reject);
    return closing;
  }
  function abort() {
    void chainPrivatePromise(close(), () => {}, () => {});
  }
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  const operations = copyPrivateMap(runtime.operations);
  if (hostEvents) operations.set("project.run.event-body", hostEvents.bodyOperation);
  return { operations, close, settled: retired.promise };
}
