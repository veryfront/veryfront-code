import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";

const root = new URL("../../../", import.meta.url);
const { exports, imports } = JSON.parse(Deno.readTextFileSync(new URL("deno.json", root)));
const { entries } = JSON.parse(
  Deno.readTextFileSync(new URL("scripts/api/public-api.json", root)),
);

/** Helpers that the package does not promise, and that hosted projects can still import. */
const UNPROMISED: Record<string, readonly string[]> = {
  eval: [
    "EVAL_REPORT_SCHEMA_VERSION",
    "createEvalDatasetMetadata",
    "createEvalModelComparisonMarkdown",
    "createEvalRunId",
    "createEvalRunProvenance",
    "createEvalSourceDocument",
    "deriveEvalId",
    "discoverEvals",
    "findEvalById",
    "getEvalEditableFieldSchema",
    "getEvalRunSchema",
    "getEvalSourceDocumentSchema",
    "getEvalSourcePatchSchema",
    "getEvalSourceReferenceSchema",
    "getEvalStudioCapabilitySchema",
    "getEvalTargetKindSchema",
    "resolveEvalRunProvenance",
  ],
  integrations: [
    "createIntegrationErrorContext",
    "EnvVarSchema",
    "getRemoteIntegrationToolDefinitions",
    "getRemoteIntegrationToolDiscovery",
    "IntegrationConfigSchema",
    "IntegrationEndpointHistoricalSummarySchema",
    "IntegrationNameSchema",
    "IntegrationPromptSchema",
    "IntegrationToolSchema",
    "isIntegrationErrorContext",
    "isRemoteIntegrationTool",
    "MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH",
    "OAuthConfigSchema",
    "OAuthFieldSchema",
    "parseIntegrationToolIdentity",
    "readIntegrationErrorContext",
    "readIntegrationThrowableContext",
    "runRemoteIntegrationTool",
  ],
  mcp: [
    "clearMCPRegistry",
    "formatSSEEvent",
    "formatSSEPrimingEvent",
    "formatSSERetry",
    "getMCPRegistry",
    "getMCPStats",
    "SessionManager",
    "TaskStore",
  ],
  oauth: [
    "AuthorizationUrlOptionsSchema",
    "getAuthorizationUrlOptionsSchema",
    "getOAuthProviderConfigSchema",
    "getOAuthServiceConfigSchema",
    "getOAuthStateSchema",
    "getOAuthTokensSchema",
    "getTokenExchangeOptionsSchema",
    "getTokenExchangeResultSchema",
    "OAuthProviderConfigSchema",
    "OAuthServiceConfigSchema",
    "OAuthStateSchema",
    "OAuthTokensSchema",
    "TokenExchangeOptionsSchema",
    "TokenExchangeResultSchema",
  ],
  provider: [
    "DEFAULT_VERYFRONT_CLOUD_MODEL_ID",
    "ensureModelReady",
    "getVeryfrontCloudProviderFromModelId",
    "loadVeryfrontCloudModelCatalog",
    "normalizeVeryfrontCloudModelId",
    "resolveHostedVeryfrontCloudModelId",
    "resolveVeryfrontCloudDefaultModelId",
    "resolveVeryfrontCloudGatewayModelId",
    "resolveVeryfrontCloudModelId",
    "resolveVeryfrontCloudModelThinking",
    "resolveVeryfrontCloudReasoningOption",
    "resolveVeryfrontCloudThinkingProviderOptions",
    "tryGetVeryfrontCloudProviderFromModelId",
    "VERYFRONT_CLOUD_MODEL_PREFIX",
  ],
  schedule: ["discoverSchedules", "legacyScheduleTargetDiagnostic"],
  task: [
    "discoverProjectTaskRuntime",
    "findProjectRuntimeTask",
    "formatProjectRuntimeDiscoveryErrors",
    "listProjectRuntimeTasks",
    "runTask",
  ],
  testing: [
    "chmod",
    "createFileSystem",
    "cwd",
    "deepEquals",
    "delay",
    "deleteEnv",
    "env",
    "exists",
    "exit",
    "getArgs",
    "getEnv",
    "getTestTimeScale",
    "isAlreadyExistsError",
    "isBun",
    "isDeno",
    "isNode",
    "isNotFoundError",
    "makeTempDir",
    "makeTempDirWithOptions",
    "makeTempFile",
    "mkdir",
    "readDir",
    "readFile",
    "readTextFile",
    "registerTestCleanup",
    "remove",
    "resetAllTestState",
    "safeStringify",
    "scaleMs",
    "setEnv",
    "stat",
    "testDelay",
    "writeFile",
    "writeTextFile",
  ],
  webhook: ["discoverWebhooks", "prepareWebhookInvocation"],
};

describe("entry points that export only promised names", () => {
  it("veryfront/eval supports checking definitions and summarizing saved records", async () => {
    const { datasets, evalDataset, isEvalDefinition, metrics, runEval, summarizeEvalRecords } =
      await import(
        new URL(exports["./eval"], root).href
      );
    const definition = evalDataset({
      id: "eval:answers",
      dataset: datasets.inline([{ id: "a", input: "yes" }, { id: "b", input: "no" }]),
      metrics: [metrics.answer.contains({ text: "yes" }).gate()],
    });
    assertEquals(isEvalDefinition(definition), true);
    assertEquals(isEvalDefinition(null), false);
    const report = await runEval(definition, { adapters: {} });
    const summary = summarizeEvalRecords(report.records);
    assertEquals(summary.passed, 1);
    assertEquals(summary.failed, 1);
    assertEquals(summarizeEvalRecords([]).records, 0);
  });

  for (const [name, unpromised] of Object.entries(UNPROMISED)) {
    it(`veryfront/${name} keeps its helpers out of the package`, async () => {
      assertEquals(entries[`./${name}`], { status: "stable" });
      const published = await import(new URL(exports[`./${name}`], root).href);
      assertEquals(unpromised.filter((helper) => helper in published), []);
    });

    it(`veryfront/${name} still gives hosted projects every earlier name`, async () => {
      const published = await import(new URL(exports[`./${name}`], root).href);
      const hosted = await import(new URL(imports[`veryfront/${name}`], root).href);
      assertEquals(unpromised.filter((helper) => !(helper in hosted)), []);
      assertEquals(
        Object.keys(published).filter((key) => published[key] !== hosted[key]),
        [],
      );
    });
  }
});
