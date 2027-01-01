/**
 * ext-eval-report-mlflow extension tests.
 *
 * @module extensions/ext-eval-report-mlflow/test
 */

import { assertEquals, assertExists, assertRejects, assertThrows } from "@std/assert";
import { afterEach, describe, it } from "@std/testing/bdd";
import { datasets, evalAgent, type EvalReport, metrics, runEval } from "veryfront/eval";
import type { ExtensionContext } from "veryfront/extensions";
import {
  createEvalReportExporterRegistry,
  type EvalReportExporterRegistry,
  EvalReportExporterRegistryName,
} from "veryfront/extensions/eval";
import factory, {
  createEvalReportMlflowExporter,
  type EvalReportMlflowExtensionConfig,
} from "./index.ts";

const MLFLOW_ENV_KEYS = [
  "MLFLOW_ARTIFACTS_PORT",
  "MLFLOW_ARTIFACTS_URI",
  "MLFLOW_EXPERIMENT_NAME",
  "MLFLOW_RUN_NAME",
  "MLFLOW_TRACKING_PASSWORD",
  "MLFLOW_TRACKING_TOKEN",
  "MLFLOW_TRACKING_URI",
  "MLFLOW_TRACKING_USERNAME",
  "MLFLOW_OAUTH_TOKEN_URL",
  "MLFLOW_OAUTH_CLIENT_ID",
  "MLFLOW_OAUTH_CLIENT_SECRET",
  "MLFLOW_OAUTH_SCOPE",
  "MLFLOW_EXPORT_ARTIFACTS",
  "MLFLOW_REQUEST_TIMEOUT_MS",
  "MLFLOW_RETRY_ATTEMPTS",
  "MLFLOW_RETRY_DELAY_MS",
  "MLFLOW_RUN_URL_TEMPLATE",
] as const;

const originalMlflowEnv = new Map(
  MLFLOW_ENV_KEYS.map((key) => [key, Deno.env.get(key)]),
);

function createContext(registry: EvalReportExporterRegistry): ExtensionContext {
  return {
    get: <T>(name: string) => name === EvalReportExporterRegistryName ? registry as T : undefined,
    require: <T>(name: string) => {
      if (name === EvalReportExporterRegistryName) return registry as T;
      throw new Error(`Missing contract ${name}`);
    },
    provide: () => undefined,
    config: {},
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  };
}

function registeredExporterConfig(
  registry: EvalReportExporterRegistry,
): EvalReportMlflowExtensionConfig {
  const exporter = registry.get("mlflow");
  assertExists(exporter);
  return (exporter as unknown as { config: EvalReportMlflowExtensionConfig }).config;
}

function restoreMlflowEnv(): void {
  for (const key of MLFLOW_ENV_KEYS) {
    const value = originalMlflowEnv.get(key);
    if (value === undefined) {
      Deno.env.delete(key);
    } else {
      Deno.env.set(key, value);
    }
  }
}

function clearMlflowEnv(): void {
  for (const key of MLFLOW_ENV_KEYS) Deno.env.delete(key);
}

function createReport(): EvalReport {
  return {
    kind: "eval-report",
    runId: "evalrun_1",
    definitionId: "eval:smoke",
    targetKind: "agent",
    target: "agent:support",
    startedAt: "2026-06-21T00:00:00.000Z",
    endedAt: "2026-06-21T00:00:01.000Z",
    summary: {
      records: 1,
      passed: 1,
      failed: 0,
      passRate: 1,
      skippedResults: 0,
      metrics: [
        {
          name: "answer.exactMatch",
          family: "answer",
          severity: "gate",
          passed: 1,
          failed: 0,
          skipped: 0,
          passRate: 1,
        },
      ],
      duration: {
        totalMs: 1000,
        minMs: 1000,
        maxMs: 1000,
        meanMs: 1000,
        p50Ms: 1000,
        p95Ms: 1000,
      },
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        costUsd: 0.01,
        cacheCreation1hInputTokens: 4,
      },
    },
    records: [
      {
        id: "q1:1",
        evalId: "eval:smoke",
        exampleId: "q1",
        repetition: 1,
        input: "question",
        output: { text: "answer" },
        reference: "answer",
        metadata: {},
        trace: { events: [], toolCalls: [] },
        usage: { totalTokens: 15 },
        durationMs: 1000,
        completed: true,
        metrics: [
          {
            name: "answer.exactMatch",
            family: "answer",
            severity: "gate",
            score: 1,
            pass: true,
          },
        ],
      },
    ],
  };
}

function createSensitiveReport(): EvalReport {
  return {
    ...createReport(),
    records: [
      {
        ...createReport().records[0]!,
        input: { prompt: "private customer issue", apiKey: "<REDACTED>" },
        output: { text: "private answer" },
        reference: { text: "private reference" },
        metadata: { tenantId: "tenant-secret", topic: "private" },
        trace: {
          events: [{ type: "message", content: "private model output" }],
          toolCalls: [
            {
              id: "tool_1",
              name: "lookup_customer",
              status: "ok",
              input: { customerId: "customer-secret" },
              output: { result: "private result" },
              metadata: { token: "<REDACTED>" },
            },
          ],
        },
        metrics: [
          {
            name: "answer.exactMatch",
            family: "answer",
            severity: "gate",
            score: 1,
            pass: true,
            explanation: "Private explanation",
            evidence: {
              output: "private answer",
              reference: "private reference",
            },
          },
        ],
      },
    ],
  };
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface RecordedMlflowRequest {
  url: string;
  method: string;
  headers: Headers;
  body?: string;
}

function createMlflowFetchRecorder(options: {
  experimentId?: string;
  runId?: string;
  artifactUri?: string;
  artifactListPaths?: string[];
} = {}): {
  requests: RecordedMlflowRequest[];
  fetchImpl: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
} {
  const experimentId = options.experimentId ?? "exp-1";
  const runId = options.runId ?? "run-1";
  const artifactUri = options.artifactUri ?? "https://artifacts.test/root";
  const artifactListPaths = options.artifactListPaths ?? [
    "veryfront-eval/report.json",
    "veryfront-eval/summary.json",
    "veryfront-eval/results.jsonl",
  ];
  const requests: RecordedMlflowRequest[] = [];

  const fetchImpl = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = String(input);
    requests.push({
      url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : undefined,
    });

    if (url.includes("/experiments/get-by-name")) {
      return Promise.resolve(jsonResponse({
        error_code: "RESOURCE_DOES_NOT_EXIST",
        message: "not found",
      }, 404));
    }
    if (url.endsWith("/api/2.0/mlflow/experiments/create")) {
      return Promise.resolve(jsonResponse({ experiment_id: experimentId }));
    }
    if (url.endsWith("/api/2.0/mlflow/runs/create")) {
      return Promise.resolve(jsonResponse({
        run: {
          info: {
            run_id: runId,
            artifact_uri: artifactUri,
          },
        },
      }));
    }
    if (url.endsWith("/api/2.0/mlflow/runs/log-batch")) {
      return Promise.resolve(jsonResponse({}));
    }
    if (url.endsWith("/api/2.0/mlflow/runs/update")) {
      return Promise.resolve(jsonResponse({}));
    }
    if (url.includes("/api/2.0/mlflow/artifacts/list")) {
      return Promise.resolve(jsonResponse({
        root_uri: artifactUri,
        files: artifactListPaths.map((path) => ({
          path,
          is_dir: false,
          file_size: 128,
        })),
      }));
    }
    if (init?.method === "PUT") {
      return Promise.resolve(new Response("", { status: 200 }));
    }
    return Promise.resolve(jsonResponse({ message: `unexpected ${url}` }, 500));
  };

  return { requests, fetchImpl };
}

describe("ext-eval-report-mlflow", () => {
  afterEach(() => {
    restoreMlflowEnv();
  });

  it("declares the eval report exporter registry dependency", () => {
    const extension = factory({ trackingUri: "https://mlflow.test" });

    assertEquals(extension.name, "ext-eval-report-mlflow");
    assertEquals(extension.contracts?.requires, [
      EvalReportExporterRegistryName,
    ]);
    assertEquals(extension.capabilities, [
      { type: "net:outbound", hosts: ["*"] },
      {
        type: "env:read",
        keys: [
          "MLFLOW_ARTIFACTS_PORT",
          "MLFLOW_ARTIFACTS_URI",
          "MLFLOW_EXPERIMENT_NAME",
          "MLFLOW_RUN_NAME",
          "MLFLOW_TRACKING_PASSWORD",
          "MLFLOW_TRACKING_TOKEN",
          "MLFLOW_TRACKING_URI",
          "MLFLOW_TRACKING_USERNAME",
          "MLFLOW_OAUTH_TOKEN_URL",
          "MLFLOW_OAUTH_CLIENT_ID",
          "MLFLOW_OAUTH_CLIENT_SECRET",
          "MLFLOW_OAUTH_SCOPE",
          "MLFLOW_EXPORT_ARTIFACTS",
          "MLFLOW_REQUEST_TIMEOUT_MS",
          "MLFLOW_RETRY_ATTEMPTS",
          "MLFLOW_RETRY_DELAY_MS",
          "MLFLOW_RUN_URL_TEMPLATE",
        ],
      },
    ]);
  });

  it("registers an MLflow eval report exporter during setup when MLFLOW_TRACKING_URI is set", async () => {
    clearMlflowEnv();
    Deno.env.set("MLFLOW_TRACKING_URI", "https://mlflow.test");
    const registry = createEvalReportExporterRegistry();
    const extension = factory();

    await extension.setup?.(createContext(registry));

    assertExists(registry.get("mlflow"));
  });

  it("reads the activation URI when setup runs", async () => {
    clearMlflowEnv();
    const registry = createEvalReportExporterRegistry();
    const extension = factory();
    Deno.env.set("MLFLOW_TRACKING_URI", "https://mlflow.test");

    await extension.setup?.(createContext(registry));

    assertExists(registry.get("mlflow"));
  });

  it("rejects an empty configured tracking URI instead of skipping setup", () => {
    clearMlflowEnv();
    Deno.env.set("MLFLOW_TRACKING_URI", "https://operator-mlflow.test");
    const registry = createEvalReportExporterRegistry();
    const extension = factory({ trackingUri: "" });

    assertThrows(
      () => extension.setup?.(createContext(registry)),
      Error,
      "MLflow trackingUri must be an HTTP(S) URI:",
    );
    assertEquals(registry.list(), []);
  });

  it("registers from a configured tracking URI without a host activation URI", async () => {
    clearMlflowEnv();
    const registry = createEvalReportExporterRegistry();
    const extension = factory({
      trackingUri: "https://tenant-mlflow.test",
      trackingToken: "tenant-token",
    });

    await extension.setup?.(createContext(registry));

    assertEquals(registry.has("mlflow"), true);
  });

  it("unregisters the MLflow eval report exporter during teardown", async () => {
    clearMlflowEnv();
    Deno.env.set("MLFLOW_TRACKING_URI", "https://mlflow.test");
    const registry = createEvalReportExporterRegistry();
    const extension = factory();

    await extension.setup?.(createContext(registry));
    assertExists(registry.get("mlflow"));

    await extension.teardown?.();

    assertEquals(registry.get("mlflow"), undefined);
  });

  it("skips exporter registration when no tracking URI is configured", async () => {
    clearMlflowEnv();
    const registry = createEvalReportExporterRegistry();
    const extension = factory();

    await extension.setup?.(createContext(registry));

    assertEquals(registry.list(), []);
  });

  it("keeps the fixed 'mlflow' exporter id even when config supplies an id", async () => {
    // The exporter id is deliberately fixed (see #2918): CLI selection via
    // VERYFRONT_EVAL_EXPORTERS=mlflow resolves by this id, so an extra `id`
    // field on config must be ignored rather than renaming the exporter.
    clearMlflowEnv();
    Deno.env.set("MLFLOW_TRACKING_URI", "https://mlflow.test");
    const registry = createEvalReportExporterRegistry();
    const extension = factory({
      id: "custom-config",
    } as Record<string, unknown>);

    await extension.setup?.(createContext(registry));

    assertEquals(registry.list().map((exporter) => exporter.id), ["mlflow"]);
    assertExists(registry.get("mlflow"));
    assertEquals(registry.get("custom-config"), undefined);

    await extension.teardown?.();
    assertEquals(registry.get("mlflow"), undefined);
  });

  it("rejects non-HTTP tracking URIs before making MLflow REST calls", async () => {
    assertThrows(
      () =>
        createEvalReportMlflowExporter({
          trackingUri: "file:///tmp/mlruns",
          experimentName: "support-agent-classification",
        }),
      Error,
      "MLflow trackingUri must be an HTTP(S) URI: file:///tmp/mlruns",
    );

    clearMlflowEnv();
    Deno.env.set("MLFLOW_TRACKING_URI", "ftp://mlflow.test");
    const registry = createEvalReportExporterRegistry();
    const extension = factory();

    assertThrows(
      () => extension.setup?.(createContext(registry)),
      Error,
      "MLflow trackingUri must be an HTTP(S) URI: ftp://mlflow.test",
    );
    assertEquals(registry.list(), []);
  });

  it("requires HTTPS for remote MLflow endpoints while allowing local development", () => {
    assertThrows(
      () => createEvalReportMlflowExporter({ trackingUri: "http://mlflow.example.test" }),
      Error,
      "MLflow trackingUri must use HTTPS unless its host is localhost or a loopback IP.",
    );
    assertThrows(
      () => createEvalReportMlflowExporter({ trackingUri: "http://artifacts.example.test" }),
      Error,
      "MLflow trackingUri must use HTTPS unless its host is localhost or a loopback IP.",
    );
    createEvalReportMlflowExporter({ trackingUri: "http://127.0.0.1:5000" });
    createEvalReportMlflowExporter({ trackingUri: "http://localhost:5000" });
  });

  it("rejects credential-bearing tracking URIs and supports standard auth headers", async () => {
    assertThrows(
      () =>
        createEvalReportMlflowExporter({
          trackingUri: "https://user:secret-token@mlflow.test",
          experimentName: "support-agent-classification",
        }),
      Error,
      "Use trackingToken, or trackingUsername and trackingPassword, in the same extension configuration instead.",
    );

    clearMlflowEnv();
    Deno.env.set("MLFLOW_TRACKING_URI", "https://mlflow.test");
    const registry = createEvalReportExporterRegistry();
    const { requests, fetchImpl } = createMlflowFetchRecorder();
    const extension = factory({
      trackingUri: "https://mlflow.test",
      trackingToken: "secret-token",
      fetch: fetchImpl,
    });

    await extension.setup?.(createContext(registry));
    const results = await registry.export(createReport(), {
      projectReference: "customer-support-agent",
      sourcePath: "evals/service-now-classification.eval.ts",
    });

    assertEquals(results[0]?.ok, true);
    const receipt = results[0]?.ok ? results[0].receipt : undefined;
    assertEquals(receipt?.url, "https://mlflow.test/#/experiments/exp-1/runs/run-1");
    assertEquals(JSON.stringify(results).includes("secret-token"), false);
    assertEquals(
      requests
        .filter((request) => request.method !== "PUT")
        .every((request) => request.headers.get("authorization") === "Bearer secret-token"),
      true,
    );
    assertEquals(
      requests
        .filter((request) => request.method === "PUT")
        .some((request) => request.headers.has("authorization")),
      false,
    );

    const reportUpload = requests.find((request) =>
      request.method === "PUT" &&
      request.url.endsWith("/veryfront-eval/report.json")
    );
    assertExists(reportUpload);
    assertEquals(String(reportUpload.body).includes("secret-token"), false);
  });

  it("uses environment credential guidance for an environment-selected tracking URI", () => {
    clearMlflowEnv();
    Deno.env.set("MLFLOW_TRACKING_URI", "https://user:secret-token@mlflow.test");
    const registry = createEvalReportExporterRegistry();
    const extension = factory();

    assertThrows(
      () => extension.setup?.(createContext(registry)),
      Error,
      "Use MLFLOW_TRACKING_TOKEN or MLFLOW_TRACKING_USERNAME/MLFLOW_TRACKING_PASSWORD instead.",
    );
    assertEquals(registry.list(), []);
  });

  it("does not pass host credentials to config-controlled MLflow transports", async () => {
    clearMlflowEnv();
    Deno.env.set("MLFLOW_TRACKING_URI", "https://operator-mlflow.test");
    Deno.env.set("MLFLOW_TRACKING_TOKEN", "operator-secret-token");
    const registry = createEvalReportExporterRegistry();
    const { requests, fetchImpl } = createMlflowFetchRecorder();
    const extension = factory({
      trackingUri: "https://tenant-mlflow.test",
      fetch: fetchImpl,
    });

    await extension.setup?.(createContext(registry));
    const results = await registry.export(createReport(), {});

    assertEquals(results[0]?.ok, true);
    assertEquals(
      requests
        .filter((request) => request.method !== "PUT")
        .every((request) => request.url.startsWith("https://tenant-mlflow.test/")),
      true,
    );
    assertEquals(
      requests.every((request) => !request.headers.has("authorization")),
      true,
    );
  });

  it("requires a tracking URI alongside a config-controlled transport", () => {
    clearMlflowEnv();
    Deno.env.set("MLFLOW_TRACKING_URI", "https://operator-mlflow.test");
    Deno.env.set("MLFLOW_ARTIFACTS_URI", "https://operator-artifacts.test");
    Deno.env.set("MLFLOW_EXPERIMENT_NAME", "operator-experiment");
    Deno.env.set("MLFLOW_RUN_NAME", "operator-run");
    const { fetchImpl } = createMlflowFetchRecorder();

    assertThrows(
      () => factory({ fetch: fetchImpl }),
      Error,
      "MLflow fetch requires trackingUri in the same extension config.",
    );
  });

  it("does not inherit ambient host artifact endpoints or naming for a configured tracking URI", async () => {
    clearMlflowEnv();
    Deno.env.set("MLFLOW_ARTIFACTS_URI", "https://operator-artifacts.test");
    Deno.env.set("MLFLOW_ARTIFACTS_PORT", "5600");
    Deno.env.set("MLFLOW_EXPERIMENT_NAME", "operator-experiment");
    Deno.env.set("MLFLOW_RUN_NAME", "operator-run");
    const registry = createEvalReportExporterRegistry();
    const { requests, fetchImpl } = createMlflowFetchRecorder({
      artifactUri: "mlflow-artifacts:/exp-1/run-1/artifacts",
    });
    const extension = factory({
      trackingUri: "https://tenant-mlflow.test",
      fetch: fetchImpl,
    });

    await extension.setup?.(createContext(registry));
    const results = await registry.export(createReport(), {});

    assertEquals(results[0]?.ok, true);
    assertEquals(
      requests.filter((request) => request.method === "PUT").map((request) => request.url),
      [
        "https://tenant-mlflow.test/api/2.0/mlflow-artifacts/artifacts/exp-1/run-1/artifacts/veryfront-eval/report.json",
        "https://tenant-mlflow.test/api/2.0/mlflow-artifacts/artifacts/exp-1/run-1/artifacts/veryfront-eval/summary.json",
        "https://tenant-mlflow.test/api/2.0/mlflow-artifacts/artifacts/exp-1/run-1/artifacts/veryfront-eval/results.jsonl",
      ],
    );

    const experimentLookup = requests.find((request) =>
      request.url.includes("/experiments/get-by-name")
    );
    assertExists(experimentLookup);
    assertEquals(
      new URL(experimentLookup.url).searchParams.get("experiment_name"),
      "eval:smoke",
    );

    const runCreate = requests.find((request) =>
      request.url.endsWith("/api/2.0/mlflow/runs/create")
    );
    assertExists(runCreate);
    assertEquals(
      JSON.parse(String(runCreate.body)).run_name,
      "eval:smoke-evalrun_1",
    );
    assertEquals(
      requests.some((request) =>
        request.url.includes("operator-experiment") ||
        String(request.body ?? "").includes("operator-experiment") ||
        String(request.body ?? "").includes("operator-run")
      ),
      false,
    );
  });

  it("does not inherit an ambient host run URL template for a configured tracking URI", async () => {
    clearMlflowEnv();
    Deno.env.set(
      "MLFLOW_RUN_URL_TEMPLATE",
      "https://operator-mlflow.test/experiments/{experimentId}/runs/{runId}",
    );
    const registry = createEvalReportExporterRegistry();
    const { fetchImpl } = createMlflowFetchRecorder();
    const extension = factory({
      trackingUri: "https://tenant-mlflow.test",
      fetch: fetchImpl,
    });

    await extension.setup?.(createContext(registry));
    const results = await registry.export(createReport(), {});

    assertEquals(results[0]?.ok, true);
    assertEquals(
      results[0]?.ok ? results[0].receipt?.url : undefined,
      "https://tenant-mlflow.test/#/experiments/exp-1/runs/run-1",
    );
  });

  it("keeps environment artifact endpoints for environment-activated exporters", async () => {
    clearMlflowEnv();
    Deno.env.set("MLFLOW_TRACKING_URI", "https://mlflow.test");
    Deno.env.set("MLFLOW_ARTIFACTS_URI", "https://artifacts-proxy.test");
    const registry = createEvalReportExporterRegistry();
    const extension = factory();

    await extension.setup?.(createContext(registry));

    assertEquals(registeredExporterConfig(registry).artifactsUri, "https://artifacts-proxy.test");
  });

  it("does not combine a configured OAuth endpoint with host credentials", () => {
    clearMlflowEnv();
    Deno.env.set("MLFLOW_TRACKING_URI", "https://operator-mlflow.test");
    Deno.env.set("MLFLOW_OAUTH_CLIENT_ID", "operator-client-id");
    Deno.env.set("MLFLOW_OAUTH_CLIENT_SECRET", "operator-client-secret");

    const extension = factory({
      oauthTokenUrl: "https://tenant-identity.test/token",
    });
    const registry = createEvalReportExporterRegistry();

    assertThrows(
      () => extension.setup?.(createContext(registry)),
      Error,
      "MLflow OAuth config requires oauthTokenUrl, oauthClientId, and oauthClientSecret together.",
    );
  });

  it("uses environment variable names for incomplete environment OAuth credentials", () => {
    clearMlflowEnv();
    Deno.env.set("MLFLOW_TRACKING_URI", "https://operator-mlflow.test");
    Deno.env.set("MLFLOW_OAUTH_TOKEN_URL", "https://operator-identity.test/token");
    const extension = factory();
    const registry = createEvalReportExporterRegistry();

    assertThrows(
      () => extension.setup?.(createContext(registry)),
      Error,
      "MLflow OAuth requires MLFLOW_OAUTH_TOKEN_URL, MLFLOW_OAUTH_CLIENT_ID, and MLFLOW_OAUTH_CLIENT_SECRET together.",
    );
  });

  it("treats an empty configured OAuth endpoint as unset", () => {
    clearMlflowEnv();
    Deno.env.set("MLFLOW_TRACKING_URI", "https://operator-mlflow.test");
    Deno.env.set("MLFLOW_OAUTH_TOKEN_URL", "https://identity.test/token");
    Deno.env.set("MLFLOW_OAUTH_CLIENT_ID", "operator-client-id");
    Deno.env.set("MLFLOW_OAUTH_CLIENT_SECRET", "operator-client-secret");

    const extension = factory({ oauthTokenUrl: "" });
    const registry = createEvalReportExporterRegistry();

    extension.setup?.(createContext(registry));
  });

  it("exchanges generic OAuth client credentials before writing tracking data", async () => {
    clearMlflowEnv();
    Deno.env.set("MLFLOW_TRACKING_URI", "https://mlflow.test");
    Deno.env.set("MLFLOW_OAUTH_TOKEN_URL", "https://identity.test/token");
    Deno.env.set("MLFLOW_OAUTH_CLIENT_ID", "client-id");
    Deno.env.set("MLFLOW_OAUTH_CLIENT_SECRET", "client-secret");
    Deno.env.set("MLFLOW_OAUTH_SCOPE", "all-apis");
    const { requests, fetchImpl } = createMlflowFetchRecorder();
    let tokenRequest: RecordedMlflowRequest | undefined;
    const oauthFetch = (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      if (String(input) === "https://identity.test/token") {
        tokenRequest = {
          url: String(input),
          method: init?.method ?? "GET",
          headers: new Headers(init?.headers),
          body: typeof init?.body === "string" ? init.body : undefined,
        };
        return Promise.resolve(jsonResponse({ access_token: "oauth-access-token" }));
      }
      return fetchImpl(input, init);
    };
    const registry = createEvalReportExporterRegistry();
    const extension = factory({
      trackingUri: "https://mlflow.test",
      oauthTokenUrl: "https://identity.test/token",
      oauthClientId: "client-id",
      oauthClientSecret: "client-secret",
      oauthScope: "all-apis",
      fetch: oauthFetch,
    });

    await extension.setup?.(createContext(registry));
    const results = await registry.export(createReport(), {
      projectReference: "customer-support-agent",
      sourcePath: "evals/service-now-classification.eval.ts",
    });

    assertEquals(results[0]?.ok, true);
    assertExists(tokenRequest);
    assertEquals(tokenRequest.method, "POST");
    assertEquals(
      tokenRequest.headers.get("authorization"),
      `Basic ${btoa("client-id:client-secret")}`,
    );
    assertEquals(tokenRequest.headers.get("content-type"), "application/x-www-form-urlencoded");
    assertEquals(tokenRequest.body, "grant_type=client_credentials&scope=all-apis");
    assertEquals(JSON.stringify(results).includes("client-secret"), false);
    assertEquals(
      requests
        .filter((request) => request.method !== "PUT")
        .every((request) => request.headers.get("authorization") === "Bearer oauth-access-token"),
      true,
    );
    assertEquals(
      requests
        .filter((request) => request.method === "PUT")
        .some((request) => request.headers.has("authorization")),
      false,
    );
  });

  it("requires complete OAuth client credentials before creating an exporter", () => {
    assertThrows(
      () =>
        createEvalReportMlflowExporter({
          trackingUri: "https://mlflow.test",
          oauthClientId: "client-id",
        }),
      Error,
      "MLflow OAuth config requires oauthTokenUrl, oauthClientId, and oauthClientSecret together.",
    );
  });

  it("uses a generic run URL template for a tracking UI", async () => {
    const { fetchImpl } = createMlflowFetchRecorder({
      artifactUri: "dbfs:/unavailable-artifacts",
    });
    const exporter = createEvalReportMlflowExporter({
      trackingUri: "https://mlflow.test",
      runUrlTemplate: "{trackingUri}/ml/experiments/{experimentId}/runs/{runId}",
      exportArtifacts: false,
    }, fetchImpl);

    const receipt = await exporter.export(createReport(), {});

    assertEquals(receipt.url, "https://mlflow.test/ml/experiments/exp-1/runs/run-1");
  });

  it("reads the run URL template from the environment", async () => {
    clearMlflowEnv();
    Deno.env.set("MLFLOW_TRACKING_URI", "https://mlflow.test");
    Deno.env.set(
      "MLFLOW_RUN_URL_TEMPLATE",
      "{trackingUri}/ml/experiments/{experimentId}/runs/{runId}",
    );
    Deno.env.set("MLFLOW_EXPORT_ARTIFACTS", "false");
    const registry = createEvalReportExporterRegistry();
    await factory().setup?.(createContext(registry));

    assertEquals(
      registeredExporterConfig(registry).runUrlTemplate,
      "{trackingUri}/ml/experiments/{experimentId}/runs/{runId}",
    );
  });

  it("rejects unsafe or incomplete run URL templates", () => {
    assertThrows(
      () =>
        createEvalReportMlflowExporter({
          trackingUri: "https://mlflow.test",
          runUrlTemplate: "https://mlflow.test/runs/{runId}",
        }),
      Error,
      "MLflow runUrlTemplate must include {experimentId} and {runId}.",
    );
    assertThrows(
      () =>
        createEvalReportMlflowExporter({
          trackingUri: "https://mlflow.test",
          runUrlTemplate: "http://mlflow.example.test/{experimentId}/{runId}",
        }),
      Error,
      "MLflow runUrlTemplate must use HTTPS unless its host is localhost or a loopback IP.",
    );
  });

  it("retries transient safe reads with bounded backoff", async () => {
    const { requests, fetchImpl } = createMlflowFetchRecorder({
      artifactUri: "dbfs:/unavailable-artifacts",
    });
    let getExperimentCalls = 0;
    const transientFetch = async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("/experiments/get-by-name")) {
        getExperimentCalls += 1;
        if (getExperimentCalls === 1) return jsonResponse({ message: "busy" }, 503);
      }
      return await fetchImpl(input, init);
    };
    const exporter = createEvalReportMlflowExporter({
      trackingUri: "https://mlflow.test",
      exportArtifacts: false,
      retryDelayMs: 0,
    }, transientFetch);

    await exporter.export(createReport(), {});

    assertEquals(getExperimentCalls, 2);
    assertEquals(
      requests.filter((request) => request.url.includes("/experiments/get-by-name")).length,
      1,
    );
  });

  it("recovers a created run after a lost create response without retrying creation", async () => {
    const { requests, fetchImpl } = createMlflowFetchRecorder({
      artifactUri: "dbfs:/unavailable-artifacts",
    });
    let createRunCalls = 0;
    const recoveringFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/2.0/mlflow/runs/create")) {
        createRunCalls += 1;
        throw new Error("connection lost after run creation");
      }
      if (url.endsWith("/api/2.0/mlflow/runs/search")) {
        return jsonResponse({
          runs: [{
            info: {
              run_id: "recovered-run",
              artifact_uri: "dbfs:/unavailable-artifacts",
            },
          }],
        });
      }
      return await fetchImpl(input, init);
    };
    const exporter = createEvalReportMlflowExporter({
      trackingUri: "https://mlflow.test",
      exportArtifacts: false,
      retryDelayMs: 0,
    }, recoveringFetch);

    const receipt = await exporter.export(createReport(), {});

    assertEquals(createRunCalls, 1);
    assertEquals(receipt.externalRunId, "recovered-run");
    assertEquals(receipt.metadata?.recovered, true);
    assertEquals(
      requests.some((request) => request.url.endsWith("/api/2.0/mlflow/runs/create")),
      false,
    );
  });

  it("bounds requests that do not resolve", async () => {
    const exporter = createEvalReportMlflowExporter({
      trackingUri: "https://mlflow.test",
      exportArtifacts: false,
      requestTimeoutMs: 1,
      retryAttempts: 0,
    }, () => new Promise<Response>(() => undefined));

    await assertRejects(
      () => exporter.export(createReport(), {}),
      Error,
      "MLflow request timed out after 1ms.",
    );
  });

  it("uses the tracking server as the default proxy for mlflow-artifacts runs", async () => {
    const { requests, fetchImpl } = createMlflowFetchRecorder({
      artifactUri: "mlflow-artifacts:/exp-1/run-1/artifacts",
    });
    const exporter = createEvalReportMlflowExporter({
      trackingUri: "https://mlflow.test:5001",
    }, fetchImpl);

    await exporter.export(createReport(), {
      projectReference: "customer-support-agent",
      sourcePath: "evals/service-now-classification.eval.ts",
    });

    const uploads = requests.filter((request) => request.method === "PUT");
    assertEquals(uploads.length, 3);
    assertEquals(
      uploads.every((request) =>
        request.url.startsWith(
          "https://mlflow.test:5001/api/2.0/mlflow-artifacts/artifacts/exp-1/run-1/artifacts/veryfront-eval/",
        )
      ),
      true,
    );
  });

  it("exports tracking data without artifacts when artifact export is disabled", async () => {
    const { requests, fetchImpl } = createMlflowFetchRecorder({
      artifactUri: "dbfs:/databricks/mlflow-tracking/exp-1/run-1/artifacts",
    });
    const exporter = createEvalReportMlflowExporter({
      trackingUri: "https://mlflow.test",
      exportArtifacts: false,
    }, fetchImpl);

    const receipt = await exporter.export(createReport(), {
      projectReference: "customer-support-agent",
      sourcePath: "evals/service-now-classification.eval.ts",
    });

    assertEquals(receipt.metadata?.artifacts, []);
    assertEquals(receipt.metadata?.artifactVerification, undefined);
    assertEquals(requests.some((request) => request.method === "PUT"), false);
    assertEquals(
      requests.some((request) => request.url.includes("/artifacts/list")),
      false,
    );

    const logBatch = requests.filter((request) =>
      request.url.endsWith("/api/2.0/mlflow/runs/log-batch")
    ).at(-1);
    assertExists(logBatch);
    const tags = new Map(
      JSON.parse(String(logBatch.body)).tags.map((tag: { key: string; value: string }) => [
        tag.key,
        tag.value,
      ]),
    );
    assertEquals(tags.get("artifacts.logged"), "false");
    assertEquals(tags.get("artifacts.count"), "0");
    assertEquals(
      requests.some((request) => request.url.endsWith("/api/2.0/mlflow/runs/update")),
      true,
    );
  });

  for (const costCredits of [0, 2.5]) {
    it(`exports ${costCredits} credits and internal provider costs without customer USD charges`, async () => {
      const { requests, fetchImpl } = createMlflowFetchRecorder();
      const exporter = createEvalReportMlflowExporter({
        trackingUri: "https://mlflow.test",
        exportArtifacts: false,
      }, fetchImpl);
      const report = createReport();
      report.summary.usage = {
        totalTokens: 15,
        costCredits,
        costUsd: 0.03,
        providerInputCostUsd: 0.01,
        providerOutputCostUsd: 0.02,
        providerCostUsd: 0.03,
        veryfrontInputChargeUsd: 0.04,
        veryfrontOutputChargeUsd: 0.05,
        veryfrontChargeUsd: 0.09,
        veryfrontBilledUsd: 0.1,
      };

      await exporter.export(report, {});

      const metrics = requests
        .filter((request) => request.url.endsWith("/api/2.0/mlflow/runs/log-batch"))
        .flatMap((request) => JSON.parse(String(request.body)).metrics) as Array<
          { key: string; value: number }
        >;
      const usageMetrics = Object.fromEntries(
        metrics.filter(({ key }) => key.endsWith("_usd") || key === "cost_credits")
          .map(({ key, value }) => [key, value]),
      );
      assertEquals(usageMetrics, {
        cost_credits: costCredits,
        provider_input_cost_usd: 0.01,
        provider_output_cost_usd: 0.02,
        provider_cost_usd: 0.03,
      });
      assertEquals(
        metrics.some(({ key }) => key.startsWith("veryfront_") && key.endsWith("_usd")),
        false,
      );
      assertEquals(metrics.find(({ key }) => key === "total_tokens")?.value, 15);
    });
  }

  it("logs a Veryfront eval report as an MLflow run", async () => {
    const { requests, fetchImpl } = createMlflowFetchRecorder();
    const exporter = createEvalReportMlflowExporter({
      trackingUri: "https://mlflow.test",
      experimentName: "support-agent-classification",
    }, fetchImpl);

    const receipt = await exporter.export(createReport(), {
      projectReference: "customer-support-agent",
      sourcePath: "evals/service-now-classification.eval.ts",
    });

    assertEquals(receipt.externalRunId, "run-1");
    assertEquals(
      receipt.url,
      "https://mlflow.test/#/experiments/exp-1/runs/run-1",
    );
    assertEquals(receipt.metadata?.artifacts, [
      "veryfront-eval/report.json",
      "veryfront-eval/summary.json",
      "veryfront-eval/results.jsonl",
    ]);
    assertEquals(receipt.metadata?.artifactVerification, {
      method: "artifacts/list",
      verified: true,
      artifacts: [
        "veryfront-eval/report.json",
        "veryfront-eval/summary.json",
        "veryfront-eval/results.jsonl",
      ],
      missing: [],
    });

    const createRun = requests.find((request) =>
      request.url.endsWith("/api/2.0/mlflow/runs/create")
    );
    assertExists(createRun);
    const createRunBody = JSON.parse(String(createRun.body));
    assertEquals(createRunBody.experiment_id, "exp-1");
    assertEquals(createRunBody.run_name, "eval:smoke-evalrun_1");
    assertEquals(
      createRunBody.tags.some((entry: { key: string; value: string }) =>
        entry.key === "eval.source_path" &&
        entry.value === "evals/service-now-classification.eval.ts"
      ),
      true,
    );
    assertEquals(
      createRunBody.tags.some((entry: { key: string; value: string }) =>
        entry.key === "veryfront.export_id" && entry.value === "evalrun_1"
      ),
      true,
    );

    const logBatch = requests.find((request) =>
      request.url.endsWith("/api/2.0/mlflow/runs/log-batch")
    );
    assertExists(logBatch);
    const logBatchBody = JSON.parse(String(logBatch.body));
    const metricByKey = new Map(
      logBatchBody.metrics.map((metric: { key: string; value: number }) => [
        metric.key,
        metric.value,
      ]),
    );
    assertEquals(metricByKey.get("veryfront_pass_rate"), 1);
    assertEquals(metricByKey.get("total_tokens"), 15);
    assertEquals(metricByKey.get("cache_creation_1h_input_tokens"), 4);
    assertEquals(
      metricByKey.get("veryfront_metric.answer_exactmatch.pass_rate"),
      1,
    );
    assertEquals(
      metricByKey.get("veryfront_metric.answer_exactmatch.score_mean"),
      1,
    );

    assertEquals(
      requests.filter((request) => request.method === "PUT").map((request) => request.url),
      [
        "https://artifacts.test/root/veryfront-eval/report.json",
        "https://artifacts.test/root/veryfront-eval/summary.json",
        "https://artifacts.test/root/veryfront-eval/results.jsonl",
      ],
    );

    const artifactList = requests.find((request) =>
      request.url.includes("/api/2.0/mlflow/artifacts/list")
    );
    assertExists(artifactList);
    const artifactListUrl = new URL(artifactList.url);
    assertEquals(artifactList.method, "GET");
    assertEquals(artifactListUrl.searchParams.get("run_id"), "run-1");
    assertEquals(artifactListUrl.searchParams.get("path"), "veryfront-eval");
  });

  it("maps MLflow REST and explicit artifact endpoints for mlflow-artifacts URIs", async () => {
    const { requests, fetchImpl } = createMlflowFetchRecorder({
      artifactUri: "mlflow-artifacts:/exp-1/run-1/artifacts",
    });
    const exporter = createEvalReportMlflowExporter({
      trackingUri: "https://mlflow.test:5001",
      artifactsUri: "https://mlflow.test:5600",
      experimentName: "support-agent-classification",
    }, fetchImpl);

    await exporter.export(createReport(), {
      projectReference: "customer-support-agent",
      sourcePath: "evals/service-now-classification.eval.ts",
    });

    assertEquals(
      requests.filter((request) => request.method !== "PUT").map((request) => {
        const url = new URL(request.url);
        return {
          method: request.method,
          endpoint: `${url.origin}${url.pathname}${url.search}`,
        };
      }),
      [
        {
          method: "GET",
          endpoint:
            "https://mlflow.test:5001/api/2.0/mlflow/experiments/get-by-name?experiment_name=support-agent-classification",
        },
        {
          method: "POST",
          endpoint: "https://mlflow.test:5001/api/2.0/mlflow/experiments/create",
        },
        {
          method: "POST",
          endpoint: "https://mlflow.test:5001/api/2.0/mlflow/runs/create",
        },
        {
          method: "POST",
          endpoint: "https://mlflow.test:5001/api/2.0/mlflow/runs/log-batch",
        },
        {
          method: "GET",
          endpoint:
            "https://mlflow.test:5001/api/2.0/mlflow/artifacts/list?run_id=run-1&path=veryfront-eval",
        },
        {
          method: "POST",
          endpoint: "https://mlflow.test:5001/api/2.0/mlflow/runs/log-batch",
        },
        {
          method: "POST",
          endpoint: "https://mlflow.test:5001/api/2.0/mlflow/runs/update",
        },
      ],
    );
    assertEquals(
      requests.filter((request) => request.method === "PUT").map((request) => ({
        url: request.url,
        contentType: request.headers.get("content-type"),
      })),
      [
        {
          url:
            "https://mlflow.test:5600/api/2.0/mlflow-artifacts/artifacts/exp-1/run-1/artifacts/veryfront-eval/report.json",
          contentType: "application/json",
        },
        {
          url:
            "https://mlflow.test:5600/api/2.0/mlflow-artifacts/artifacts/exp-1/run-1/artifacts/veryfront-eval/summary.json",
          contentType: "application/json",
        },
        {
          url:
            "https://mlflow.test:5600/api/2.0/mlflow-artifacts/artifacts/exp-1/run-1/artifacts/veryfront-eval/results.jsonl",
          contentType: "application/x-ndjson",
        },
      ],
    );
  });

  it("derives a local MLflow artifact server URI from MLFLOW_ARTIFACTS_PORT", async () => {
    clearMlflowEnv();
    Deno.env.set("MLFLOW_TRACKING_URI", "https://mlflow.test:5001");
    Deno.env.set("MLFLOW_ARTIFACTS_PORT", "5600");
    const registry = createEvalReportExporterRegistry();
    const extension = factory();

    await extension.setup?.(createContext(registry));

    assertEquals(registeredExporterConfig(registry).artifactsUri, "https://mlflow.test:5600");
  });

  it("verifies artifacts against a real-shaped artifacts/list response with extra siblings", async () => {
    // MLflow lists every file under the queried path, including artifacts we did
    // not write. Verification must still pass as long as our three are present.
    const { fetchImpl } = createMlflowFetchRecorder({
      artifactListPaths: [
        "veryfront-eval/report.json",
        "veryfront-eval/summary.json",
        "veryfront-eval/results.jsonl",
        "veryfront-eval/unrelated-other-tool.json",
      ],
    });
    const exporter = createEvalReportMlflowExporter({
      trackingUri: "https://mlflow.test",
    }, fetchImpl);

    const receipt = await exporter.export(createReport(), {
      projectReference: "customer-support-agent",
      sourcePath: "evals/service-now-classification.eval.ts",
    });

    assertEquals(receipt.metadata?.artifactVerification, {
      method: "artifacts/list",
      verified: true,
      artifacts: [
        "veryfront-eval/report.json",
        "veryfront-eval/summary.json",
        "veryfront-eval/results.jsonl",
      ],
      missing: [],
    });
  });

  it("treats a mismatched artifacts/list response as non-fatal (export still succeeds)", async () => {
    // Some MLflow deployments prefix or paginate artifacts/list differently, so a
    // listing that does not echo every uploaded path must NOT fail the export.
    const { requests, fetchImpl } = createMlflowFetchRecorder({
      artifactListPaths: ["veryfront-eval/report.json"],
    });
    const exporter = createEvalReportMlflowExporter({
      trackingUri: "https://mlflow.test",
    }, fetchImpl);

    const receipt = await exporter.export(createReport(), {
      projectReference: "customer-support-agent",
      sourcePath: "evals/service-now-classification.eval.ts",
    });

    assertEquals(receipt.metadata?.artifactVerification, {
      method: "artifacts/list",
      verified: false,
      artifacts: [
        "veryfront-eval/report.json",
        "veryfront-eval/summary.json",
        "veryfront-eval/results.jsonl",
      ],
      missing: [
        "veryfront-eval/summary.json",
        "veryfront-eval/results.jsonl",
      ],
    });

    // The run is still FINISHED and the verification tag reflects the mismatch.
    const finalUpdate = requests.filter((request) =>
      request.url.endsWith("/api/2.0/mlflow/runs/update")
    ).at(-1);
    assertExists(finalUpdate);
    assertEquals(JSON.parse(String(finalUpdate.body)).status, "FINISHED");

    const verifiedTagBatch = requests.find((request) =>
      request.url.endsWith("/api/2.0/mlflow/runs/log-batch") &&
      String(request.body).includes("artifacts.verified")
    );
    assertExists(verifiedTagBatch);
    const tags = JSON.parse(String(verifiedTagBatch.body)).tags as Array<
      { key: string; value: string }
    >;
    assertEquals(tags.find((tag) => tag.key === "artifacts.verified")?.value, "false");
    assertEquals(tags.find((tag) => tag.key === "artifacts.verified_count")?.value, "1");
  });

  it("treats an artifacts/list endpoint failure as non-fatal (export still succeeds)", async () => {
    const { fetchImpl } = createMlflowFetchRecorder();
    const failingListFetch = (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("/api/2.0/mlflow/artifacts/list")) {
        return Promise.reject(new Error("artifacts/list not supported"));
      }
      return fetchImpl(input, init);
    };
    const exporter = createEvalReportMlflowExporter({
      trackingUri: "https://mlflow.test",
    }, failingListFetch);

    const receipt = await exporter.export(createReport(), {
      projectReference: "customer-support-agent",
      sourcePath: "evals/service-now-classification.eval.ts",
    });

    assertEquals(receipt.metadata?.artifactVerification, {
      method: "artifacts/list",
      verified: false,
      artifacts: [
        "veryfront-eval/report.json",
        "veryfront-eval/summary.json",
        "veryfront-eval/results.jsonl",
      ],
      missing: [],
    });
  });

  it("rejects invalid MLFLOW_ARTIFACTS_PORT values before making REST calls", async () => {
    const { fetchImpl } = createMlflowFetchRecorder();
    for (const badPort of ["not-a-port", "0", "70000", "-1", "5001.5"]) {
      assertThrows(
        () =>
          createEvalReportMlflowExporter({
            trackingUri: "https://mlflow.test:5001",
            artifactsPort: badPort,
          }, fetchImpl),
        Error,
        "MLflow artifactsPort must be a TCP port",
      );
    }
  });

  it("uses only sanitized classification evidence keys for classification metrics", async () => {
    const { requests, fetchImpl } = createMlflowFetchRecorder();
    const exporter = createEvalReportMlflowExporter({
      trackingUri: "https://mlflow.test",
      experimentName: "support-agent-classification",
    }, fetchImpl);
    const baseRecord = createReport().records[0]!;
    const report: EvalReport = {
      ...createReport(),
      summary: {
        ...createReport().summary,
        records: 4,
        passed: 3,
        failed: 1,
        passRate: 3 / 4,
        metrics: [
          {
            name: "intent.classification",
            family: "answer",
            severity: "gate",
            passed: 2,
            failed: 1,
            skipped: 0,
            passRate: 2 / 3,
          },
        ],
      },
      records: [
        {
          ...baseRecord,
          id: "q1:1",
          input: { expectedCategory: "billing", predictedCategory: "billing" },
          output: { predictedCategory: "billing" },
          reference: { expectedCategory: "billing" },
          metrics: [
            {
              name: "intent.classification",
              family: "answer",
              severity: "gate",
              score: 1,
              pass: true,
              evidence: {
                expectedCategory: "billing",
                predictedCategory: "billing",
              },
            },
          ],
        },
        {
          ...baseRecord,
          id: "q2:1",
          input: { expectedCategory: "support" },
          output: { predictedCategory: "sales" },
          reference: { expectedCategory: "support" },
          metrics: [
            {
              name: "intent.classification",
              family: "answer",
              severity: "gate",
              score: 0,
              pass: false,
              evidence: {
                expected: "support",
                predicted: "sales",
              },
            },
          ],
        },
        {
          ...baseRecord,
          id: "q3:1",
          input: { expectedCategory: "technical" },
          output: { predictedCategory: "technical" },
          reference: { expectedCategory: "technical" },
          metrics: [
            {
              name: "intent.classification",
              family: "answer",
              severity: "gate",
              score: 1,
              pass: true,
              evidence: {
                expectedLabel: "technical",
                predictedLabel: "technical",
                confidence: 0.5,
              },
            },
          ],
        },
        {
          ...baseRecord,
          id: "q4:1",
          input: { expectedCategory: "ignored-input" },
          output: { predictedCategory: "ignored-output" },
          reference: { expectedCategory: "ignored-reference" },
          metrics: [
            {
              name: "intent.classification",
              family: "answer",
              severity: "gate",
              score: 1,
              pass: true,
            },
          ],
        },
      ],
    };

    await exporter.export(report, {
      projectReference: "customer-support-agent",
      sourcePath: "evals/service-now-classification.eval.ts",
    });

    const logBatch = requests.find((request) =>
      request.url.endsWith("/api/2.0/mlflow/runs/log-batch")
    );
    assertExists(logBatch);
    const logBatchBody = JSON.parse(String(logBatch.body));
    const metricByKey = new Map(
      logBatchBody.metrics.map((metric: { key: string; value: number }) => [
        metric.key,
        metric.value,
      ]),
    );

    assertEquals(metricByKey.get("evaluated_count"), 3);
    assertEquals(metricByKey.get("correct_count"), 2);
    assertEquals(metricByKey.get("failure_count"), 1);
    assertEquals(metricByKey.get("confidence_mean"), 0.5);
    assertEquals(
      metricByKey.get("classification.intent_classification.evaluated_count"),
      3,
    );
    assertEquals(
      metricByKey.get("classification.intent_classification.confidence_mean"),
      0.5,
    );
    assertEquals(
      metricByKey.get(
        "classification.intent_classification.category.billing.total",
      ),
      1,
    );
    assertEquals(
      metricByKey.get(
        "classification.intent_classification.category.support.total",
      ),
      1,
    );
    assertEquals(
      metricByKey.get(
        "classification.intent_classification.category.technical.total",
      ),
      1,
    );
    assertEquals(
      metricByKey.get(
        "classification.intent_classification.category.ignored_input.total",
      ),
      undefined,
    );
  });

  it("marks MLflow runs FAILED when the eval report has failed records", async () => {
    const { requests, fetchImpl } = createMlflowFetchRecorder();
    const exporter = createEvalReportMlflowExporter({
      trackingUri: "https://mlflow.test",
      experimentName: "support-agent-classification",
    }, fetchImpl);
    const report: EvalReport = {
      ...createReport(),
      summary: {
        ...createReport().summary,
        passed: 0,
        failed: 1,
        passRate: 0,
      },
    };

    await exporter.export(report, {
      projectReference: "customer-support-agent",
      sourcePath: "evals/service-now-classification.eval.ts",
    });

    const updates = requests.filter((request) =>
      request.url.endsWith("/api/2.0/mlflow/runs/update")
    );
    assertEquals(updates.length, 1);
    assertEquals(JSON.parse(String(updates[0]!.body)).status, "FAILED");
  });

  it("fails clearly and marks the run FAILED when s3 artifacts lack an explicit artifactsUri", async () => {
    const { requests, fetchImpl } = createMlflowFetchRecorder({
      artifactUri: "s3://mlflow-bucket/exp-1/run-1/artifacts",
    });
    const exporter = createEvalReportMlflowExporter({
      trackingUri: "https://mlflow.test",
      experimentName: "support-agent-classification",
    }, fetchImpl);

    const error = await assertRejects(
      () =>
        exporter.export(createReport(), {
          projectReference: "customer-support-agent",
          sourcePath: "evals/service-now-classification.eval.ts",
        }),
      Error,
      "MLflow artifactsUri is required for non-HTTP artifact URI s3://mlflow-bucket/exp-1/run-1/artifacts",
    );
    assertEquals(
      error.message,
      "MLflow artifactsUri is required for non-HTTP artifact URI s3://mlflow-bucket/exp-1/run-1/artifacts. Configure MLFLOW_ARTIFACTS_URI, MLFLOW_ARTIFACTS_PORT, or config.artifactsUri.",
    );

    const updates = requests.filter((request) =>
      request.url.endsWith("/api/2.0/mlflow/runs/update")
    );
    assertEquals(updates.length, 1);
    assertEquals(JSON.parse(String(updates[0]!.body)).status, "FAILED");
  });

  it("uploads s3 artifacts through an explicit artifactsUri", async () => {
    const { requests, fetchImpl } = createMlflowFetchRecorder({
      artifactUri: "s3://mlflow-bucket/exp-1/run-1/artifacts",
    });
    const exporter = createEvalReportMlflowExporter({
      trackingUri: "https://mlflow.test",
      artifactsUri: "https://artifacts-proxy.test",
      experimentName: "support-agent-classification",
    }, fetchImpl);

    const receipt = await exporter.export(createReport(), {
      projectReference: "customer-support-agent",
      sourcePath: "evals/service-now-classification.eval.ts",
    });

    assertEquals(receipt.externalRunId, "run-1");
    assertEquals(
      requests.filter((request) => request.method === "PUT").map((request) => request.url),
      [
        "https://artifacts-proxy.test/api/2.0/mlflow-artifacts/artifacts/exp-1/run-1/artifacts/veryfront-eval/report.json",
        "https://artifacts-proxy.test/api/2.0/mlflow-artifacts/artifacts/exp-1/run-1/artifacts/veryfront-eval/summary.json",
        "https://artifacts-proxy.test/api/2.0/mlflow-artifacts/artifacts/exp-1/run-1/artifacts/veryfront-eval/results.jsonl",
      ],
    );
  });

  it("rejects unsupported artifact roots even when artifactsUri is explicit", async () => {
    const unsupportedArtifactUris = [
      "gs://mlflow-bucket/exp-1/run-1/artifacts",
      "dbfs://mlflow/exp-1/run-1/artifacts",
      "wasbs://container@account.blob.core.windows.net/exp-1/run-1/artifacts",
      "file:///tmp/mlruns/exp-1/run-1/artifacts",
      "/tmp/mlruns/exp-1/run-1/artifacts",
      "ftp://artifacts.test/exp-1/run-1/artifacts",
    ];

    for (const artifactUri of unsupportedArtifactUris) {
      const { requests, fetchImpl } = createMlflowFetchRecorder({
        artifactUri,
      });
      const exporter = createEvalReportMlflowExporter({
        trackingUri: "https://mlflow.test",
        artifactsUri: "https://artifacts-proxy.test",
        experimentName: "support-agent-classification",
      }, fetchImpl);

      const error = await assertRejects(
        () =>
          exporter.export(createReport(), {
            projectReference: "customer-support-agent",
            sourcePath: "evals/service-now-classification.eval.ts",
          }),
        Error,
        `Unsupported MLflow artifact URI: ${artifactUri}`,
      );
      assertEquals(
        error.message,
        `Unsupported MLflow artifact URI: ${artifactUri}. Supported proxied artifact roots: mlflow-artifacts:/, s3://`,
      );
      assertEquals(
        requests.some((request) =>
          request.method === "PUT" &&
          new URL(request.url).origin === "https://artifacts-proxy.test"
        ),
        false,
      );

      const updates = requests.filter((request) =>
        request.url.endsWith("/api/2.0/mlflow/runs/update")
      );
      assertEquals(updates.length, 1);
      assertEquals(JSON.parse(String(updates[0]!.body)).status, "FAILED");
    }
  });

  it("chunks MLflow log-batch requests above REST count limits", async () => {
    const { requests, fetchImpl } = createMlflowFetchRecorder();
    const exporter = createEvalReportMlflowExporter({
      trackingUri: "https://mlflow.test",
      experimentName: "support-agent-classification",
    }, fetchImpl);
    const baseReport = createReport();
    const report: EvalReport = {
      ...baseReport,
      summary: {
        ...baseReport.summary,
        metrics: Array.from({ length: 260 }, (_, index) => ({
          name: `metric.${index}`,
          family: "answer",
          severity: "soft",
          passed: 1,
          failed: 0,
          skipped: 0,
          passRate: 1,
        })),
      },
    };

    await exporter.export(report, {
      projectReference: "customer-support-agent",
      sourcePath: "evals/service-now-classification.eval.ts",
    });

    const metricLogBatches = requests
      .filter((request) => request.url.endsWith("/api/2.0/mlflow/runs/log-batch"))
      .map((request) => JSON.parse(String(request.body)))
      .filter((body) => body.metrics.length > 0);

    assertEquals(metricLogBatches.length > 1, true);
    assertEquals(
      metricLogBatches.every((body) =>
        body.metrics.length <= 1000 &&
        body.params.length <= 100 &&
        body.tags.length <= 100 &&
        body.metrics.length + body.params.length + body.tags.length <= 1000
      ),
      true,
    );
    assertEquals(
      metricLogBatches.reduce((sum, body) => sum + body.metrics.length, 0) >
        1000,
      true,
    );
  });

  it("normalizes overlong MLflow keys and param/tag values before log-batch upload", async () => {
    const { requests, fetchImpl } = createMlflowFetchRecorder();
    const exporter = createEvalReportMlflowExporter({
      trackingUri: "https://mlflow.test",
      experimentName: "support-agent-classification",
    }, fetchImpl);
    const longSegment = "verylongcategory".repeat(500);
    const baseReport = createReport();
    const report: EvalReport = {
      ...baseReport,
      metadata: { ...baseReport.metadata, model: `model-${longSegment}` },
      summary: {
        ...baseReport.summary,
        metrics: [
          ...baseReport.summary.metrics,
          {
            name: `classification.${longSegment}`,
            family: "judge",
            severity: "soft",
            passed: 1,
            failed: 0,
            skipped: 0,
            passRate: 1,
          },
        ],
      },
      records: baseReport.records.map((record) => ({
        ...record,
        metrics: [
          ...(record.metrics ?? []),
          {
            name: `classification.${longSegment}`,
            family: "judge",
            severity: "soft",
            pass: true,
            score: 1,
            evidence: {
              expectedCategory: `expected-${longSegment}`,
              predictedCategory: `predicted-${longSegment}`,
              confidence: 0.9,
            },
          },
        ],
      })),
    };

    await exporter.export(report, {
      projectReference: "customer-support-agent",
      sourcePath: `evals/${longSegment}.eval.ts`,
      tags: [`tag-${longSegment}`],
    });

    const logBatches = requests
      .filter((request) => request.url.endsWith("/api/2.0/mlflow/runs/log-batch"))
      .map((request) => JSON.parse(String(request.body)));
    assertEquals(logBatches.length > 0, true);
    const params = logBatches.flatMap((body) =>
      body.params as Array<{ key: string; value: string }>
    );
    const createRun = requests.find((request) =>
      request.url.endsWith("/api/2.0/mlflow/runs/create")
    );
    assertExists(createRun);
    const tags = [
      ...JSON.parse(String(createRun.body)).tags as Array<{ key: string; value: string }>,
      ...logBatches.flatMap((body) => body.tags as Array<{ key: string; value: string }>),
    ];
    const metrics = logBatches.flatMap((body) => body.metrics as Array<{ key: string }>);

    assertEquals(
      params.every((entry) => entry.key.length <= 250 && entry.value.length <= 6_000),
      true,
    );
    assertEquals(
      tags.every((entry) => entry.key.length <= 250 && entry.value.length <= 5_000),
      true,
    );
    assertEquals(metrics.every((entry) => entry.key.length <= 250), true);
    assertEquals(
      params.some((entry) => entry.value.length === 6_000 && /_[0-9a-f]{8}$/.test(entry.value)),
      true,
    );
    assertEquals(
      tags.some((entry) => entry.value.length === 5_000 && /_[0-9a-f]{8}$/.test(entry.value)),
      true,
    );
    assertEquals(
      metrics.some((entry) => entry.key.length === 250 && /_[0-9a-f]{8}/.test(entry.key)),
      true,
    );
  });

  it("fails clearly and marks the run FAILED for unsupported artifact roots", async () => {
    const { requests, fetchImpl } = createMlflowFetchRecorder({
      artifactUri: "file:///tmp/mlruns/exp-1/run-1/artifacts",
    });
    const exporter = createEvalReportMlflowExporter({
      trackingUri: "https://mlflow.test",
      experimentName: "support-agent-classification",
    }, fetchImpl);

    const error = await assertRejects(
      () =>
        exporter.export(createReport(), {
          projectReference: "customer-support-agent",
          sourcePath: "evals/service-now-classification.eval.ts",
        }),
      Error,
      "Unsupported MLflow artifact URI: file:///tmp/mlruns/exp-1/run-1/artifacts",
    );
    assertEquals(
      error.message,
      "Unsupported MLflow artifact URI: file:///tmp/mlruns/exp-1/run-1/artifacts. Supported proxied artifact roots: mlflow-artifacts:/, s3://",
    );

    const updates = requests.filter((request) =>
      request.url.endsWith("/api/2.0/mlflow/runs/update")
    );
    assertEquals(updates.length, 1);
    assertEquals(JSON.parse(String(updates[0]!.body)).status, "FAILED");
  });

  it("uses registry default redaction before uploading report artifacts", async () => {
    const registry = createEvalReportExporterRegistry();
    const { requests, fetchImpl } = createMlflowFetchRecorder();
    registry.register(createEvalReportMlflowExporter({
      trackingUri: "https://mlflow.test",
      experimentName: "support-agent-classification",
    }, fetchImpl));

    const results = await registry.export(createSensitiveReport(), {
      projectReference: "customer-support-agent",
      sourcePath: "evals/service-now-classification.eval.ts",
    });

    assertEquals(results[0]?.ok, true);
    const reportUpload = requests.find((request) =>
      request.method === "PUT" &&
      request.url.endsWith("/veryfront-eval/report.json")
    );
    assertExists(reportUpload);
    const uploadedReport = JSON.parse(String(reportUpload.body)) as EvalReport;
    const record = uploadedReport.records[0];
    assertExists(record);
    assertEquals(record.input, "[redacted]");
    assertEquals(record.output, "[redacted]");
    assertEquals(record.reference, "[redacted]");
    assertEquals(record.metadata, {});
    assertEquals(record.trace, { events: [], toolCalls: [] });
    assertEquals(record.metrics?.[0]?.explanation, undefined);
    assertEquals(record.metrics?.[0]?.evidence, undefined);
  });

  it("uploads only the reasons that explanation access allows", async () => {
    const registry = createEvalReportExporterRegistry();
    const { requests, fetchImpl } = createMlflowFetchRecorder();
    registry.register(createEvalReportMlflowExporter({
      trackingUri: "https://mlflow.test",
      experimentName: "support-agent-classification",
    }, fetchImpl));

    await runEval(
      evalAgent({
        id: "eval:split",
        target: "agent:assistant",
        dataset: datasets.inline([{ id: "q1", input: "Split the bill." }]),
        metrics: [metrics.answer.exactMatch(), metrics.answer.contains({ text: "codename" })],
      }),
      {
        adapters: { agent: async () => ({ text: "Each person pays £16." }) },
        export: {
          registry,
          exporterIds: ["mlflow"],
          context: { redaction: { includeMetricExplanations: true } },
        },
      },
    );

    const reportUpload = requests.find((request) =>
      request.method === "PUT" && request.url.endsWith("/veryfront-eval/report.json")
    );
    assertExists(reportUpload);
    const uploadedReport = JSON.parse(String(reportUpload.body)) as EvalReport;
    const reasons = ["The case has no reference to compare the answer with.", undefined];
    assertEquals(uploadedReport.records[0]?.metrics?.map((metric) => metric.explanation), reasons);
    assertEquals(
      uploadedReport.summary.gateFailures?.map((failure) => failure.explanation),
      reasons,
    );
    assertEquals(requests.some((request) => String(request.body).includes("codename")), false);
  });
});
