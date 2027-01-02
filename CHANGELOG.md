# Changelog

Behavior changes that need a decision from you before you upgrade. Released
versions are listed at
[github.com/veryfront/veryfront-code/releases](https://github.com/veryfront/veryfront-code/releases).

## Unreleased

### Fixed: Server and proxy spans group build files by directory

Files under `/_vf/css/` and `/_vf/assets/` now share one span name per directory.
The exact path remains on `http.target`.

### Added: Keep memory slots in Redis

Pass a connected ioredis or node-redis client to `RedisSlotProvider` from
`veryfront/agent` to keep `memory.slots` values after a restart and share them
between instances. Values do not expire unless you set `ttl`, so delete them
when you no longer need them. Existing providers need no changes.

### Changed: Hosted agent run spans use one name for every agent

The span of a hosted agent run is now named `invoke_agent`. It was
`invoke_agent <agent name>`, which gives each agent its own series when you
derive metrics from span names. Read the agent from the `gen_ai.agent.name` and
`gen_ai.agent.id` attributes, which earlier versions also set. If you filter on
the old span name, filter on `gen_ai.agent.name` instead. A `spanName` that you
pass is still used as is.

### Added: Share named memory slots across agent conversations

Set `memory.slots` with a provider and scope to recall selected values across
conversations. Use `capture` to choose what to save after each completed turn.
Existing agents and workflows need no changes.

Affected exports

- `./agent#AgentConfig changed`
- `./agent#MemoryConfig changed`
- `./workflow#StepOptions changed`
- `./workflow#toolStep changed`
- `src/workflow/executor/step-executor#StepExecutorConfig changed`
- `src/workflow/types#StepNodeConfig changed`

### Changed: Every export of a stable entry point is promised

Public API checks reject partial stability lists.

### Breaking: `veryfront/skill` and `veryfront/tool` export only promised names

Framework helpers that carried a beta mark leave these two entry points.
Replace the ones you use:

| Removed | Use |
| --- | --- |
| `createLoadSkillTool`, `createLoadSkillReferenceTool`, `createExecuteSkillScriptTool` | `agent({ skills })`, which adds the three tools itself |
| `createToolsFromRemoteDefinitions` | `loadRemoteToolsFromSource` |
| `createToolsFromHostDefinitions` | `dynamicTool` for each tool |
| `hasToolExecutionErrorMarker` | `isErroredToolExecutionResult`, which also checks the `output` of a result |
| `DEFAULT_SLEEP_TOOL_MAX_SECONDS` | `createSleepTool({ maxSeconds })` with your own limit; the default stays 60 seconds |

Check these differences before you switch:

- `loadRemoteToolsFromSource` is asynchronous and loads every tool of the
  source. If you passed a filtered list of definitions, remove the other tools
  from the result before you give it to an agent.
- `dynamicTool` needs an `id` and throws on an invalid definition instead of
  skipping it. It doesn't create a `toolCallId`, and it has no `sourceApproval`
  option.
- `agent({ skills })` runs skill scripts with the default executor. There is no
  public way to set another one.

`parseSkillFrontmatter`, `validateSkillMetadata` and the other skill parsers
have no replacement that returns the parsed file. To check a skill, run
`veryfront skills validate <directory>`. It applies the strict naming rules, so
it can refuse a name that `validateSkillMetadata` accepted.

`isErroredToolExecutionResult`, `createRemoteMCPToolSourceFactoryWithTransport`
and `RemoteMCPToolSourceTransportOptions` are now stable.

The skill constants, path and visibility helpers, the host tool tracing helpers,
the project-scoped remote tool helpers, `DELEGATED_REQUEST_HEADERS`,
`DELEGATED_REQUEST_METHODS` and `PERSON_ACTION_METHODS` have no public
replacement. `claimPlatformRemoteMCPToolSourceFactory`, which only Veryfront's
own services use, moves to `veryfront/internal/agent`. Projects that run on
Veryfront Cloud can still import the earlier names.

Affected exports

- `./skill#ActiveSkillContext export-removed`
- `./skill#AgentCapabilityScope export-removed`
- `./skill#createExecuteSkillScriptTool export-removed`
- `./skill#createLoadSkillReferenceTool export-removed`
- `./skill#createLoadSkillTool export-removed`
- `./skill#filterToolNamesForSkill export-removed`
- `./skill#filterToolsForSkill export-removed`
- `./skill#getSkillScriptExecutor export-removed`
- `./skill#isSkillInfrastructureToolId export-removed`
- `./skill#isSkillToolAvailable export-removed`
- `./skill#isSkillVisibleTo export-removed`
- `./skill#isValidProviderSafeSkillId export-removed`
- `./skill#isValidSkillName export-removed`
- `./skill#isValidStrictSkillName export-removed`
- `./skill#listSkillSubdir export-removed`
- `./skill#parseBoundedSkillDocument export-removed`
- `./skill#ParsedSkillContent export-removed`
- `./skill#parseSkillFileFrontmatter export-removed`
- `./skill#parseSkillFrontmatter export-removed`
- `./skill#SKILL_ALLOWED_TOOL_PATTERN_REGEX export-removed`
- `./skill#SKILL_ASSETS_DIR export-removed`
- `./skill#SKILL_DESCRIPTION_MAX_LENGTH export-removed`
- `./skill#SKILL_MD_FILENAME export-removed`
- `./skill#SKILL_METADATA_KEY_MAX_LENGTH export-removed`
- `./skill#SKILL_METADATA_MAX_ENTRIES export-removed`
- `./skill#SKILL_METADATA_VALUE_MAX_LENGTH export-removed`
- `./skill#SKILL_NAME_REGEX export-removed`
- `./skill#SKILL_READABLE_DIRS export-removed`
- `./skill#SKILL_REFERENCES_DIR export-removed`
- `./skill#SKILL_RESOURCES_DIR export-removed`
- `./skill#SKILL_SCRIPTS_DIR export-removed`
- `./skill#SKILL_TOOL_IDS export-removed`
- `./skill#SkillScriptExecutor export-removed`
- `./skill#SkillScriptExecutorInput export-removed`
- `./skill#SkillScriptResult export-removed`
- `./skill#SkillScriptSnapshot export-removed`
- `./skill#SkillScriptSnapshotFile export-removed`
- `./skill#validateSkillFileMetadata export-removed`
- `./skill#validateSkillMetadata export-removed`
- `./skill#validateSkillPath export-removed`
- `./tool#claimPlatformRemoteMCPToolSourceFactory export-removed`
- `./tool#createProjectScopedRemoteToolCatalog export-removed`
- `./tool#createToolsFromHostDefinitions export-removed`
- `./tool#createToolsFromRemoteDefinitions export-removed`
- `./tool#DEFAULT_SLEEP_TOOL_MAX_SECONDS export-removed`
- `./tool#DELEGATED_REQUEST_HEADERS export-removed`
- `./tool#DELEGATED_REQUEST_METHODS export-removed`
- `./tool#filterProjectScopedRemoteToolDefinitions export-removed`
- `./tool#getRemoteMCPSharedDiscoveryScope export-removed`
- `./tool#hasToolExecutionErrorMarker export-removed`
- `./tool#HostToolDefinition export-removed`
- `./tool#HostToolMaterializationOptions export-removed`
- `./tool#HostToolSet export-removed`
- `./tool#HostToolTraceAttributeInput export-removed`
- `./tool#HostToolTraceAttributes export-removed`
- `./tool#HostToolTraceRunner export-removed`
- `./tool#hydrateProjectScopedRemoteToolInput export-removed`
- `./tool#isProjectNavigationRemoteTool export-removed`
- `./tool#isRemoteToolNameAllowed export-removed`
- `./tool#isToolVisibleTo export-removed`
- `./tool#ListProjectScopedRemoteToolNameOptions export-removed`
- `./tool#listProjectScopedRemoteToolNames export-removed`
- `./tool#PERSON_ACTION_METHODS export-removed`
- `./tool#ProjectScopedRemoteToolCatalog export-removed`
- `./tool#ProjectScopedRemoteToolCatalogOptions export-removed`
- `./tool#ProjectScopedRemoteToolDefaultProjectId export-removed`
- `./tool#ProjectScopedRemoteToolDefinitions export-removed`
- `./tool#ProjectScopedRemoteToolExecution export-removed`
- `./tool#ProjectScopedRemoteToolExecutionInput export-removed`
- `./tool#ProjectScopedRemoteToolOptions export-removed`
- `./tool#resolveProjectScopedRemoteToolProjectId export-removed`
- `./tool#traceHostTools export-removed`
- `./tool#TraceHostToolsOptions export-removed`

### Breaking: `veryfront/workflow` exports only promised names

Framework helpers that carried a beta mark leave this entry point. Two groups
move to beta entry points, which can change in a minor release:

- The contract for a custom workflow backend moves to the new
  `veryfront/workflow/backend`: `WorkflowBackend`, the `has...Support` checks and
  the run, event and retention types that the contract uses.
- `WorkflowExecutor` and `WorkflowExecutorConfig` move to
  `veryfront/workflow/worker`.

Replace the others that you use:

| Removed | Use |
| --- | --- |
| `workflowRegistry` | `getWorkflow`, `getAllWorkflowIds` and `registerWorkflow` |
| `deriveRunEvents`, `snapshotRun`, `RunEventSnapshot` | `observeRunEvents()` of the workflow client |
| `generateId` | `crypto.randomUUID()` |
| `RedisAdapter`, `BackendConfig` | `RedisBackendConfig["client"]` and `RedisBackendConfig` |
| `api` | `createProjectsApi` from `veryfront/api/projects` |

`createProjectsApi` needs an explicit API URL, token and project. It doesn't
take them from the current request or run as `api` did. `parseDuration`,
`isTerminalRunStatus`, `getWorkflowTenant` and `CapturedTenantContext` have no
public replacement. Projects that run on Veryfront Cloud can still import the
earlier names.

Affected exports

- `./workflow#api export-removed`
- `./workflow#BackendConfig export-removed`
- `./workflow#CapturedTenantContext export-removed`
- `./workflow#deriveRunEvents export-removed`
- `./workflow#generateId export-removed`
- `./workflow#getWorkflowTenant export-removed`
- `./workflow#hasChildRunWaitBoundaryUpdateSupport export-removed`
- `./workflow#hasEventWaitSupport export-removed`
- `./workflow#hasRunObservationSupport export-removed`
- `./workflow#hasTerminalRunRetentionSupport export-removed`
- `./workflow#hasWorkerSupport export-removed`
- `./workflow#isTerminalRunStatus export-removed`
- `./workflow#parseDuration export-removed`
- `./workflow#RedisAdapter export-removed`
- `./workflow#RunEventEnvelope export-removed`
- `./workflow#RunEventSnapshot export-removed`
- `./workflow#snapshotRun export-removed`
- `./workflow#TerminalRunRetentionBatch export-removed`
- `./workflow#TerminalRunRetentionCandidate export-removed`
- `./workflow#WithChildRunWaitBoundaryUpdateSupport export-removed`
- `./workflow#WithTerminalRunRetentionSupport export-removed`
- `./workflow#WorkflowBackend export-removed`
- `./workflow#WorkflowChildRunWaitBoundary export-removed`
- `./workflow#WorkflowExecutor export-removed`
- `./workflow#WorkflowExecutorConfig export-removed`
- `./workflow#WorkflowQueueDelivery export-removed`
- `./workflow#workflowRegistry export-removed`
- `./workflow#WorkflowRunObservation export-removed`
- `./workflow#WorkflowRunObservedState export-removed`
- `./workflow#WorkflowRunUpdate export-removed`

### Breaking: `veryfront/provider` exports only the model registry and runtime types

Replace imports of the 18 names below before you upgrade. Hosted projects
can still import them.

- Pass a full `provider/model` ID to `resolveModel`. To select the AI Gateway,
  use `veryfront-cloud/provider/model`. Use a string for the model ID.
- To find available models and the default deployment, use the
  [AI Gateway model list](docs/guides/providers.md#call-the-ai-gateway-from-other-clients).
  Omit the agent's model to use its default.
- To prepare a runtime before streaming, replace `await ensureModelReady(model, signal)`
  with `await model.prepare?.(signal)`.
- The internal routing and thinking option helpers have no public replacement.

Affected exports

- `./provider#DEFAULT_VERYFRONT_CLOUD_MODEL_ID export-removed`
- `./provider#ensureModelReady export-removed`
- `./provider#getVeryfrontCloudProviderFromModelId export-removed`
- `./provider#loadVeryfrontCloudModelCatalog export-removed`
- `./provider#normalizeVeryfrontCloudModelId export-removed`
- `./provider#resolveHostedVeryfrontCloudModelId export-removed`
- `./provider#resolveVeryfrontCloudDefaultModelId export-removed`
- `./provider#resolveVeryfrontCloudGatewayModelId export-removed`
- `./provider#resolveVeryfrontCloudModelId export-removed`
- `./provider#resolveVeryfrontCloudModelThinking export-removed`
- `./provider#resolveVeryfrontCloudReasoningOption export-removed`
- `./provider#resolveVeryfrontCloudThinkingProviderOptions export-removed`
- `./provider#tryGetVeryfrontCloudProviderFromModelId export-removed`
- `./provider#VERYFRONT_CLOUD_MODEL_PREFIX export-removed`
- `./provider#VeryfrontCloudModelId export-removed`
- `./provider#VeryfrontCloudModelThinkingConfig export-removed`
- `./provider#VeryfrontCloudProviderId export-removed`
- `./provider#VeryfrontCloudRuntimeModelId export-removed`

### Added: Sandbox command results report workspace warnings

`CommandResult`, `CommandStreamEvent` and `BackgroundCommandOutput` carry the
optional `workspaceWarning` field when the sandbox reports high disk usage.
Existing code and typed test fixtures need no changes.

Affected exports

- `./sandbox#BackgroundCommandOutput changed`
- `./sandbox#CommandResult changed`
- `./sandbox#CommandStreamEvent changed`

### Breaking: `veryfront/eval` exports only supported eval APIs

Replace imports of the 27 names below before you upgrade. Hosted projects
can still import them. You can now rely on `isEvalDefinition` to check a
loaded definition and `summarizeEvalRecords` to recalculate report totals.

- Run `veryfront eval --list` to find eval IDs. In application code, import
  your definition directly and pass it to `runEval`.
- Use `runEval` to generate the run ID and dataset metadata. If you call
  `createEvalReport` directly, supply a unique string for `runId`. You can
  omit `dataset`. Read the schema version from the report.
  Read provenance from `report.metadata?.provenance` when available.
  Use `compareEvalModelReports` for comparison data and format it yourself.
- Edit definitions in Studio or in the source file. The Studio document
  types, patch types and schema builders have no public replacement.

Affected exports

- `./eval#createEvalDatasetMetadata export-removed`
- `./eval#createEvalModelComparisonMarkdown export-removed`
- `./eval#createEvalRunId export-removed`
- `./eval#createEvalRunProvenance export-removed`
- `./eval#createEvalSourceDocument export-removed`
- `./eval#CreateEvalSourceDocumentOptions export-removed`
- `./eval#deriveEvalId export-removed`
- `./eval#DiscoveredEval export-removed`
- `./eval#discoverEvals export-removed`
- `./eval#EVAL_REPORT_SCHEMA_VERSION export-removed`
- `./eval#EvalDiscoveryOptions export-removed`
- `./eval#EvalDiscoveryResult export-removed`
- `./eval#EvalEditableField export-removed`
- `./eval#EvalRun export-removed`
- `./eval#EvalSourceDocument export-removed`
- `./eval#EvalSourcePatch export-removed`
- `./eval#EvalSourceReference export-removed`
- `./eval#EvalStudioCapability export-removed`
- `./eval#findEvalById export-removed`
- `./eval#getEvalEditableFieldSchema export-removed`
- `./eval#getEvalRunSchema export-removed`
- `./eval#getEvalSourceDocumentSchema export-removed`
- `./eval#getEvalSourcePatchSchema export-removed`
- `./eval#getEvalSourceReferenceSchema export-removed`
- `./eval#getEvalStudioCapabilitySchema export-removed`
- `./eval#getEvalTargetKindSchema export-removed`
- `./eval#resolveEvalRunProvenance export-removed`

### Added: Agents can limit output per model call

Set `maxStepOutputTokens` in TypeScript or `max-step-output-tokens` in Markdown
to cap each model call, including any thinking tokens the provider adds.
Existing agents keep their current limits without any changes.

Affected exports

- `./agent#AgentConfig changed` (new optional property)

### Added: Workflow agent steps accept an `outputSchema`

`step()` and `agentStep()` accept an optional `outputSchema`. A reply that does
not match fails that step, and the next step does not run. Existing workflows
need no changes. See
[Check an agent's reply](docs/guides/workflows.md#check-an-agents-reply).

Affected exports

- `./workflow#StepOptions changed` (new optional property)
- `./workflow#toolStep changed` (the option is left out for tool steps)
- `src/workflow/types#StepNodeConfig changed` (new optional property)

### Breaking: `veryfront/testing` exports only promised test helpers

Replace imports of the 34 helpers below before you upgrade. Hosted projects
can still import them. The assertion and BDD subpaths stay the same.

- Use `withTempDir`, `withTempFile` and `withEnv` to scope temporary resources
  to a callback. They clean up when the callback finishes. Use your runtime's
  file, process and environment APIs for direct access.
- Use `assertEquals` to check equality. It throws on a mismatch. If you need
  a boolean or custom formatting, use your own comparison or serializer.
- Use `waitFor` to wait for a condition and `afterEach` to release resources
  your test owns. For fixed durations and runtime detection, use your runtime's
  timers and feature checks. There is no public replacement for the framework's
  time scale or global test state reset.

Affected exports

- `./testing#chmod export-removed`
- `./testing#createFileSystem export-removed`
- `./testing#cwd export-removed`
- `./testing#deepEquals export-removed`
- `./testing#delay export-removed`
- `./testing#deleteEnv export-removed`
- `./testing#env export-removed`
- `./testing#exists export-removed`
- `./testing#exit export-removed`
- `./testing#getArgs export-removed`
- `./testing#getEnv export-removed`
- `./testing#getTestTimeScale export-removed`
- `./testing#isAlreadyExistsError export-removed`
- `./testing#isBun export-removed`
- `./testing#isDeno export-removed`
- `./testing#isNode export-removed`
- `./testing#isNotFoundError export-removed`
- `./testing#makeTempDir export-removed`
- `./testing#makeTempDirWithOptions export-removed`
- `./testing#makeTempFile export-removed`
- `./testing#mkdir export-removed`
- `./testing#readDir export-removed`
- `./testing#readFile export-removed`
- `./testing#readTextFile export-removed`
- `./testing#registerTestCleanup export-removed`
- `./testing#remove export-removed`
- `./testing#resetAllTestState export-removed`
- `./testing#safeStringify export-removed`
- `./testing#scaleMs export-removed`
- `./testing#setEnv export-removed`
- `./testing#stat export-removed`
- `./testing#testDelay export-removed`
- `./testing#writeFile export-removed`
- `./testing#writeTextFile export-removed`

## 0.1.1302 - 2027-01-02

### Breaking

#### Seven entry points export only promised names

`veryfront/chat`, `veryfront/integrations`, `veryfront/mcp`, `veryfront/oauth`,
`veryfront/schedule`, `veryfront/task` and `veryfront/webhook` no longer export
framework helpers that carried a beta mark. Replace the ones you use:

| Removed                                                                                                | Use                                                                                                                       |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `runRemoteIntegrationTool`, `getRemoteIntegrationToolDefinitions`, `getRemoteIntegrationToolDiscovery` | `createIntegrationClient()` with `runTool()`, `listTools()` and `listIntegrations()`                                      |
| `discoverSchedules`, `discoverWebhooks`                                                                | `discoverSourceTriggers` from `veryfront/trigger`                                                                         |
| `runTask` and the project task discovery functions                                                     | `veryfront task <name>`                                                                                                   |
| `getMCPRegistry`, `getMCPStats`                                                                        | `getAllTools` from `veryfront/tool`, `getAllPrompts` from `veryfront/prompt`, `getAllResources` from `veryfront/resource` |

Check two differences before you switch:

- `createIntegrationClient()` needs an explicit `apiUrl`, `authToken` and
  `projectReference`. It does not record the call on the current run or apply
  the source integration policy of the current run. `listTools()` lists one
  integration at a time.
- `discoverSourceTriggers` does not read the schedule and webhook folders from
  your configuration. Pass them as `triggerDirs`.

The Zod schemas of `veryfront/oauth` and `veryfront/integrations`, the MCP
session, task and SSE helpers, `clearMCPRegistry`, the integration error context
helpers, `prepareWebhookInvocation`, `legacyScheduleTargetDiagnostic` and
`mapHostedStreamPartToChatUiChunks` have no public replacement. The option and
result types of the removed functions go with them. Projects that run on
Veryfront Cloud can still import the earlier names, except the three from
`veryfront/chat`.

Affected exports

- `./chat#HostedStreamPartForUiChunkMapping export-removed`
- `./chat#HostedUiChunkMappingOptions export-removed`
- `./chat#mapHostedStreamPartToChatUiChunks export-removed`
- `./integrations#createIntegrationErrorContext export-removed`
- `./integrations#EnvVarSchema export-removed`
- `./integrations#getRemoteIntegrationToolDefinitions export-removed`
- `./integrations#getRemoteIntegrationToolDiscovery export-removed`
- `./integrations#IntegrationConfigSchema export-removed`
- `./integrations#IntegrationEndpointHistoricalSummarySchema export-removed`
- `./integrations#IntegrationNameSchema export-removed`
- `./integrations#IntegrationPromptSchema export-removed`
- `./integrations#IntegrationToolSchema export-removed`
- `./integrations#isIntegrationErrorContext export-removed`
- `./integrations#isRemoteIntegrationTool export-removed`
- `./integrations#MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH export-removed`
- `./integrations#OAuthConfigSchema export-removed`
- `./integrations#OAuthFieldSchema export-removed`
- `./integrations#parseIntegrationToolIdentity export-removed`
- `./integrations#readIntegrationErrorContext export-removed`
- `./integrations#readIntegrationThrowableContext export-removed`
- `./integrations#RemoteIntegrationToolDiscoveryResult export-removed`
- `./integrations#runRemoteIntegrationTool export-removed`
- `./mcp#clearMCPRegistry export-removed`
- `./mcp#formatSSEEvent export-removed`
- `./mcp#formatSSEPrimingEvent export-removed`
- `./mcp#formatSSERetry export-removed`
- `./mcp#getMCPRegistry export-removed`
- `./mcp#getMCPStats export-removed`
- `./mcp#MCPStats export-removed`
- `./mcp#SessionManager export-removed`
- `./mcp#Task export-removed`
- `./mcp#TaskStore export-removed`
- `./mcp#ToolListEntry export-removed`
- `./oauth#AuthorizationUrlOptionsSchema export-removed`
- `./oauth#getAuthorizationUrlOptionsSchema export-removed`
- `./oauth#getOAuthProviderConfigSchema export-removed`
- `./oauth#getOAuthServiceConfigSchema export-removed`
- `./oauth#getOAuthStateSchema export-removed`
- `./oauth#getOAuthTokensSchema export-removed`
- `./oauth#getTokenExchangeOptionsSchema export-removed`
- `./oauth#getTokenExchangeResultSchema export-removed`
- `./oauth#OAuthProviderConfigSchema export-removed`
- `./oauth#OAuthServiceConfigSchema export-removed`
- `./oauth#OAuthStateSchema export-removed`
- `./oauth#OAuthTokensSchema export-removed`
- `./oauth#TokenExchangeOptionsSchema export-removed`
- `./oauth#TokenExchangeResultSchema export-removed`
- `./schedule#discoverSchedules export-removed`
- `./schedule#legacyScheduleTargetDiagnostic export-removed`
- `./schedule#ScheduleDiscoveryOptions export-removed`
- `./schedule#ScheduleDiscoveryResult export-removed`
- `./task#discoverProjectTaskRuntime export-removed`
- `./task#findProjectRuntimeTask export-removed`
- `./task#formatProjectRuntimeDiscoveryErrors export-removed`
- `./task#listProjectRuntimeTasks export-removed`
- `./task#ProjectTaskRuntimeDiscovery export-removed`
- `./task#ProjectTaskRuntimeOptions export-removed`
- `./task#RunnableTask export-removed`
- `./task#runTask export-removed`
- `./task#RunTaskOptions export-removed`
- `./task#TaskRunResult export-removed`
- `./webhook#discoverWebhooks export-removed`
- `./webhook#PreparedWebhookInvocation export-removed`
- `./webhook#prepareWebhookInvocation export-removed`
- `./webhook#WebhookDiscoveryOptions export-removed`
- `./webhook#WebhookDiscoveryResult export-removed`

### Changed

#### Six partial updates use PATCH

`updateAgent`, `updateTool`, `updatePrompt`, `updateSkill`,
`updateProjectResource` and `updateUploadGrant` now send PATCH. Their arguments
and return types stay the same. `updateUploadGrants` still uses PUT to replace
the full list.

If you use a custom transport or proxy, allow PATCH for these routes and check
your retry policy. With retries enabled, the default transport retries PATCH
only on 429 unless the request has an idempotency key or is marked safe to
replay. `createApiConfig` keeps automatic retries disabled.

Affected exports

- `src/api/contract/api.generated#operations changed` (declaration order only)

#### `createAgUiHandler` streams frames that AG-UI clients can read

Each frame now carries the AG-UI `type` and the fields the protocol requires.
SSE `event:` names stay the same, and Veryfront chat hooks need no change. Check
code that parses the raw stream: in `ToolCallResult`, `content` is now always a
string, with JSON for a structured result. `RuntimeEventRecorded` now has the
`type` value `CUSTOM` and its earlier type as `name`.

## 0.1.1301 - 2027-01-01

### Breaking

#### Security exports only promised APIs

`veryfront/security` keeps its promised APIs and the documented
`applySecurityHeaders`, `generateNonce`, `validateLexicalPath` and
`LexicalPathValidationOptions` helpers. Implementation helpers, including
`BaseHandler`, `ResponseBuilder`, `SecureFs`, low-level CORS utilities and Deno
permission presets, move to `veryfront/internal/security`. That entry point is
internal and can change between minor releases. Use `cors` or `corsSimple` for
CORS and `createValidator` for path validation in application code.

Affected exports

- `./security#applyCORSHeaders export-removed`
- `./security#applyCORSHeadersSync export-removed`
- `./security#AuthHandler export-removed`
- `./security#BaseHandler export-removed`
- `./security#BUILD_HELPER_PERMISSIONS export-removed`
- `./security#buildCacheControl export-removed`
- `./security#CACHE_DURATIONS export-removed`
- `./security#CacheStrategy export-removed`
- `./security#CommonSchemas export-removed`
- `./security#CORS_MAX_AGE export-removed`
- `./security#CORSHeaderOptions export-removed`
- `./security#CORSPreflightOptions export-removed`
- `./security#CORSValidationResult export-removed`
- `./security#createResponseBuilder export-removed`
- `./security#createSecureFs export-removed`
- `./security#CsrfHandler export-removed`
- `./security#DEFAULT_CORS_HEADERS export-removed`
- `./security#DEFAULT_CORS_METHODS export-removed`
- `./security#DEFAULT_LIMITS export-removed`
- `./security#getSecurityHeader export-removed`
- `./security#handleCORSPreflight export-removed`
- `./security#HandlerHelpers export-removed`
- `./security#isPreflightRequest export-removed`
- `./security#PathValidationError export-removed`
- `./security#ResponseBuilder export-removed`
- `./security#ResponseBuilderConfig export-removed`
- `./security#sanitizePathForDisplay export-removed`
- `./security#SecureFs export-removed`
- `./security#SecureFsConfig export-removed`
- `./security#SECURITY_VIOLATION export-removed`
- `./security#SecurityConfigLoader export-removed`
- `./security#SecurityContext export-removed`
- `./security#SecurityEvent export-removed`
- `./security#SERVER_PERMISSIONS export-removed`
- `./security#setCors export-removed`
- `./security#shouldApplyCORS export-removed`
- `./security#SyncCORSConfig export-removed`
- `./security#SyncCORSHeaderOptions export-removed`
- `./security#SyncOriginValidator export-removed`
- `./security#validateCORSConfig export-removed`
- `./security#validateOrigin export-removed`
- `./security#validateOriginSync export-removed`
- `./security#validatePath export-removed`
- `./security#validateRequestLimits export-removed`
- `./security#ValidationPresets export-removed`
- `./security#WORKFLOW_RUN_PERMISSIONS export-removed`
- `./security#wrapAdapterWithSecurity export-removed`

#### OAuth handoff results use camelCase

`IntegrationOAuthHandoff` in `veryfront/integrations` renames `project_id` to
`projectId`, `connect_url` to `connectUrl` and `expires_at` to `expiresAt`.
Update code that reads these fields from `client.connect()`. The one-time
`connectUrl` remains excluded from default serialization. REST responses and
explicit CLI headless JSON output keep their existing field names.

Affected exports

- `./integrations#IntegrationOAuthHandoff changed`

#### REST SDK methods use the API reference areas

Import each operation from its area in the API reference. Method names,
arguments, responses and request behavior stay the same. Replace the removed
factories and import paths below:

| Removed `veryfront/api/` path and factory    | New areas                                                  |
| -------------------------------------------- | ---------------------------------------------------------- |
| `identity-access`, `createIdentityAccessApi` | `accounts-access`, `billing-usage`, `runs-automation`      |
| `deployments`, `createDeploymentsApi`        | `deploy`                                                   |
| `execution`, `createExecutionApi`            | `runs-automation`, `chat`, `integrations`, `observability` |
| `runtime`, `createRuntimeApi`                | `projects`, `deploy`, `runs-automation`                    |
| `platform`, `createPlatformApi`              | `observability`                                            |
| `evaluations`, `createEvaluationsApi`        | `agents`                                                   |
| `knowledge`, `createKnowledgeApi`            | `agents`, `projects`                                       |
| `mcp`, `createMcpApi`                        | `integrations`                                             |

The new factories are `createAccountsAccessApi`, `createChatApi`,
`createDeployApi` and `createRunsAutomationApi`. The retained `createAgentsApi`,
`createAiGatewayApi`, `createBillingUsageApi`, `createIntegrationsApi`,
`createObservabilityApi` and `createProjectsApi` factories also follow the
reference areas. In particular, environment and embedding operations are in
`projects`, conversations in `chat`, and run, worker and schedule operations in
`runs-automation`. Import the area's factory to call a moved operation. The
higher-level `veryfront/runs` client is unchanged.

Affected exports

- `./api/agents#createAgentsApi changed`
- `./api/ai-gateway#createAiGatewayApi changed`
- `./api/billing-usage#createBillingUsageApi changed`
- `./api/deployments entry-removed`
- `./api/deployments no-longer-stable`
- `./api/evaluations entry-removed`
- `./api/evaluations no-longer-stable`
- `./api/execution entry-removed`
- `./api/execution no-longer-stable`
- `./api/identity-access entry-removed`
- `./api/identity-access no-longer-stable`
- `./api/integrations#createIntegrationsApi changed`
- `./api/knowledge entry-removed`
- `./api/knowledge no-longer-stable`
- `./api/mcp entry-removed`
- `./api/mcp no-longer-stable`
- `./api/observability#createObservabilityApi changed`
- `./api/platform entry-removed`
- `./api/platform no-longer-stable`
- `./api/projects#createProjectsApi changed`
- `./api/runtime entry-removed`
- `./api/runtime no-longer-stable`

## 0.1.1300 - 2027-01-01

### Breaking

#### Errors exports contain only promised names

`veryfront/errors` exports the names listed as stable in its API reference.
Framework registry entries, CLI boundaries, catalogs and diagnostic helpers move
to `veryfront/internal/errors` for first-party packages. Application code can
use `defineError` for its own errors, `VeryfrontError` and `isVeryfrontError`
to inspect failures, and `getErrorMessage` to read their messages. The promised
error definitions and response helpers keep their behavior, codes and messages.

### Added

#### Search results report documents that need a rebuild

Results from `ragStore().search()`, `knowledge().search()` and
`knowledge().retrieve()` carry an optional `documentsNeedingRebuild`. Veryfront
Cloud can send this count when a search left out documents that another embedding
model indexed. Index those documents again to include them. Application code,
typed fixtures and your own `RagStore` implementations need no changes.

Affected exports

- `./embedding#RagStore changed`
- `./knowledge#Knowledge changed`
- `./knowledge#KnowledgeResult changed`

### Changed

#### Bound the names of inbound server spans

Names of inbound HTTP server spans no longer contain ids or unmatched paths. An
id in a path becomes `:id`, framework assets share `/_vf_modules/*` and
`/_veryfront/*`, and every 404 response is named `<METHOD> (not found)`. If a
trace query or dashboard selects such a request by span name, select it by the
`http.target` attribute instead. The proxy now sets that attribute too.

### Fixed

#### The docs-agent starter uses the default embedding model

New projects from the `docs-agent` template no longer name an embedding model in
`store.ts`. They use `VERYFRONT_DEFAULT_EMBEDDING_MODEL` when it is set and the
built-in default otherwise. Existing projects keep their own `store.ts`. To use
the configured default there, remove `cloudModel` and index your documents again
if the model changes.

#### MCP resources use their declared addresses

MCP lists resources and resource templates at the `pattern` you declare in
`resource()`. A resource with no declared pattern keeps its file path address.
Clients can still read resources at their previous file path addresses unless
another resource declares a matching pattern. Nested resource names now include
the folder path, such as `menus::list` instead of `list`. Update clients that
use the names or addresses from resource and template listings.

## 0.1.1299 - 2027-01-01

### Breaking

#### Rename the filesystem dependency history capability

Custom filesystem adapters that implement `readDependencyMetadataHistory` must
rename that optional method to `getDependencyMetadataHistory`. Its arguments,
return value and request behavior are unchanged. The internal API client uses
`dependencies.getHistory({ branch, signal })` for the same operation.

Affected exports

- `src/platform/adapters/base#FileSystemAdapter changed`

The optional `APIRoute.maxBodySize` setting remains compatible. Its declaration
also references the renamed filesystem capability.

- `.#APIRoute changed`

#### `veryfront/knowledge` no longer repeats "Project" in its names

Rename `projectKnowledge()` to `knowledge()`. It takes the same options and
returns the same helper. Give the result another name, because a variable called
`knowledge` would hide the function:

```ts
import { knowledge } from "veryfront/knowledge";

const docs = knowledge();
await docs.retrieve("SSO login failure");
```

Every type drops the same prefix: `ProjectKnowledge` is now `Knowledge`,
`ProjectKnowledgeConfig` is `KnowledgeConfig`, and the `Lookup`, `Result`,
`RetrieveOptions` and `ScopeSelector` types follow. The fields of a lookup, such
as `page_info`, do not change, because they match the `search_knowledge` tool.

These helpers, which the framework uses itself, are no longer exported:
`OKF_SPEC_REVISION`, `OKF_SPEC_VERSION`, `HostKnowledgeSearch`,
`enableHostKnowledgeSearch`, `findUnmatchedProjectKnowledgeScopeIncludes`,
`formatKnowledgeContext`, `normalizeKnowledgeQuery`,
`NormalizedProjectKnowledgeScopeSelector`,
`normalizedProjectKnowledgeScopeGrantsAnyPath`,
`normalizeProjectKnowledgeScopeSelector`,
`projectKnowledgeScopeSelectorGrantsAnyPath`, `searchProjectKnowledge` and
`searchRunProjectKnowledge`. Use `knowledge().lookup()` instead of
`searchProjectKnowledge()`, and the `context` that `retrieve()` returns instead
of `formatKnowledgeContext()`.

Affected exports

- `./knowledge#createSearchKnowledgeTool changed`
- `./knowledge#CreateSearchKnowledgeToolOptions changed`
- `./knowledge#enableHostKnowledgeSearch export-removed`
- `./knowledge#findUnmatchedProjectKnowledgeScopeIncludes export-removed`
- `./knowledge#formatKnowledgeContext export-removed`
- `./knowledge#HostKnowledgeSearch export-removed`
- `./knowledge#normalizedProjectKnowledgeScopeGrantsAnyPath export-removed`
- `./knowledge#NormalizedProjectKnowledgeScopeSelector export-removed`
- `./knowledge#normalizeKnowledgeQuery export-removed`
- `./knowledge#normalizeProjectKnowledgeScopeSelector export-removed`
- `./knowledge#OKF_SPEC_REVISION export-removed`
- `./knowledge#OKF_SPEC_VERSION export-removed`
- `./knowledge#projectKnowledge export-removed`
- `./knowledge#ProjectKnowledge export-removed`
- `./knowledge#ProjectKnowledgeConfig export-removed`
- `./knowledge#ProjectKnowledgeLookupFrontmatterField export-removed`
- `./knowledge#ProjectKnowledgeLookupInput export-removed`
- `./knowledge#ProjectKnowledgeLookupItem export-removed`
- `./knowledge#ProjectKnowledgeLookupOutput export-removed`
- `./knowledge#ProjectKnowledgeLookupPageInfo export-removed`
- `./knowledge#ProjectKnowledgeLookupShard export-removed`
- `./knowledge#ProjectKnowledgeResult export-removed`
- `./knowledge#ProjectKnowledgeRetrieveOptions export-removed`
- `./knowledge#ProjectKnowledgeScopeSelector export-removed`
- `./knowledge#projectKnowledgeScopeSelectorGrantsAnyPath export-removed`
- `./knowledge#SearchKnowledgeTool changed`
- `./knowledge#searchProjectKnowledge export-removed`
- `./knowledge#searchRunProjectKnowledge export-removed`

#### `veryfront/sandbox` exports only the sandbox and its shell tools

The names that start with `AgentServiceSandbox`, `createAgentServiceSandbox`,
`HostedSandbox` and `createHostedSandbox` are gone. The two sets were the same
code under two names, and only the framework's own agent service used them. Use
`LazySandbox` for a sandbox that starts on first use, and
`createSandboxShellTools()` for its tools. For the type of a `createBashTool`
option, use `CreateSandboxBashTool`.

`normalizeBashToolSet`, `renameSandboxFileTools`,
`resolveDefaultSandboxRuntimeEndpoint` and
`unwrapSandboxWorkingDirectoryCommand` are internal now and have no
replacement.

Affected exports

- `./sandbox#AgentServiceSandboxBackgroundCommandClient export-removed`
- `./sandbox#AgentServiceSandboxClient export-removed`
- `./sandbox#AgentServiceSandboxClientOptions export-removed`
- `./sandbox#AgentServiceSandboxToolsOptions export-removed`
- `./sandbox#AgentServiceSandboxToolsResult export-removed`
- `./sandbox#createAgentServiceSandboxClient export-removed`
- `./sandbox#createAgentServiceSandboxTools export-removed`
- `./sandbox#createHostedSandboxClient export-removed`
- `./sandbox#createHostedSandboxTools export-removed`
- `./sandbox#HostedSandboxBackgroundCommandClient export-removed`
- `./sandbox#HostedSandboxClient export-removed`
- `./sandbox#HostedSandboxClientOptions export-removed`
- `./sandbox#HostedSandboxToolsOptions export-removed`
- `./sandbox#HostedSandboxToolsResult export-removed`
- `./sandbox#normalizeBashToolSet export-removed`
- `./sandbox#renameSandboxFileTools export-removed`
- `./sandbox#resolveDefaultSandboxRuntimeEndpoint export-removed`
- `./sandbox#unwrapSandboxWorkingDirectoryCommand export-removed`

#### Use credits for customer charges

Agent response usage, eval records and summaries, and chat metadata no longer
declare the deprecated input, output, total and billed USD charges. Chat
metadata also drops `costUsd`. Read `costCredits` for the customer charge.

Replace those metrics and `costUsd` in model comparison constraints and
objectives with `costCredits`. Recalculate thresholds in credits. The CLI
and `compareEvalModelReports` reject the old keys. Saved reports, baselines
and messages remain readable. Eval adapters can still supply `costUsd`,
and internal provider costs remain in USD.

Affected exports

- `./agent#Agent changed`
- `./agent#AgentConfig changed`
- `./chat#ChatMessageMetadata changed`
- `./eval#EvalModelComparisonMetricName changed`
- `./eval#EvalModelReportSummary changed`
- `./eval#EvalUsage changed`
- `./eval#EvalUsageSummary changed`
- `src/agent/schemas/agent.schema#getAgentResponseSchema changed`

#### Replace deprecated beta worker client methods

If you use the beta worker client from `veryfront/agent/service`, replace
`registerWorker` with `createWorker`, `heartbeatWorker` with `heartbeat`,
`recordSession` with `updateRunSession` and `renewLease` with `renewRunLease`.
The arguments and results are unchanged.

#### Consistent registry functions

Use `getAgent`, `getAllAgents`, and `registerAgent` for agents. Skills,
tools, prompts, and resources follow the same `getX`, `getAllX`, and
`registerX` pattern. The `skillRegistry`, `toolRegistry`, `promptRegistry`,
and `resourceRegistry` objects are no longer public exports. Replace
`toolRegistry.get(id)` with `getTool(id)` and pass `{ get: getTool }` when
an executor needs a tool registry. Enumeration returns an ID-keyed `Map`.

Approved breaks:

- `./prompt#promptRegistry export-removed`
- `./resource#resourceRegistry export-removed`
- `./skill#skillRegistry export-removed`
- `./skill#skillRegistry no-longer-stable`
- `./tool#toolRegistry export-removed`
- `./tool#toolRegistry no-longer-stable`

#### OAuth configuration names identify their provider

Update imports from `veryfront/oauth` to use these names. The old names have
no aliases. Service IDs, scopes, routes and token storage are unchanged.

| Old name           | New name                    |
| ------------------ | --------------------------- |
| `calendarConfig`   | `googleCalendarConfig`      |
| `driveConfig`      | `googleDriveConfig`         |
| `sheetsConfig`     | `googleSheetsConfig`        |
| `docsGoogleConfig` | `googleDocsConfig`          |
| `gmailConfig`      | `googleGmailConfig`         |
| `outlookConfig`    | `microsoftOutlookConfig`    |
| `teamsConfig`      | `microsoftTeamsConfig`      |
| `oneDriveConfig`   | `microsoftOneDriveConfig`   |
| `sharePointConfig` | `microsoftSharePointConfig` |
| `jiraConfig`       | `atlassianJiraConfig`       |
| `confluenceConfig` | `atlassianConfluenceConfig` |
| `bitbucketConfig`  | `atlassianBitbucketConfig`  |

`veryfront/index.client` remains available for browser and SSR consumers.

Approved breaks:

- `./oauth#bitbucketConfig export-removed`
- `./oauth#calendarConfig export-removed`
- `./oauth#confluenceConfig export-removed`
- `./oauth#docsGoogleConfig export-removed`
- `./oauth#driveConfig export-removed`
- `./oauth#gmailConfig export-removed`
- `./oauth#jiraConfig export-removed`
- `./oauth#oneDriveConfig export-removed`
- `./oauth#outlookConfig export-removed`
- `./oauth#sharePointConfig export-removed`
- `./oauth#sheetsConfig export-removed`
- `./oauth#teamsConfig export-removed`

#### Inspect OKF 0.3 diagnostics

Knowledge inspection now includes OKF 0.3 lifecycle warnings and log-heading
errors. Handle unknown diagnostic codes in exhaustive switches, and use
`severity === "error"` or `envelopeConforms` to decide whether to reject a
document. Warnings alone do not reject imports with `--okf-bundle`.

When constructing typed diagnostic fixtures, include `severity` and `rule`.
When constructing inspection fixtures, include `companionPaths` (use `[]` for
documents without local assets). Existing calls to `inspectOkfDocument` remain
valid; bundle version, available paths and the comparison time are optional.

Affected exports

- `./knowledge#inspectOkfDocument changed`
- `./knowledge#OkfDocumentDiagnostic changed`
- `./knowledge#OkfDocumentInspection changed`

#### Complete OAuth connections in the same browser

Complete an account connection in the browser that started it, within ten
minutes. If you wrap the start or callback handlers in your own routes, forward
their response headers, including `Set-Cookie`. Finish any in-progress
connections by starting them again after upgrading. If you implement your own
`TokenStore`, treat the transaction state key as opaque. The integration templates
also validate the current signed-in user when the connection finishes.

Start the connection on the same address as `APP_URL`. For example, a connection
that starts on `www.example.com` can't finish on `example.com`. In local
development, use either `127.0.0.1` or `localhost` throughout the connection.

Affected exports

- `./oauth#OAuthCallbackHandlerOptions changed`

#### Update agent route inputs

Pass route context with `agent.respond(request, { context })`. The one-argument
form still works and ignores the body's `context` field. Keep system instructions
on the agent. HTTP routes leave system messages out of conversation history.
Send at least one other message with them. `useChat` keeps system messages in
local history and leaves them out of the request.

When `allowedModels` is nonempty, use a listed override for `generate()`,
`stream()`, and HTTP requests. Omit the override to use the configured default.

Knowledge search uses `context.apiUrl` only when `context.authToken` is set too.
Otherwise it uses `VERYFRONT_API_URL`. Pass both, or neither.

Affected exports

- `./agent#Agent changed`

#### Agent memory lasts for one request, tool call or workflow step

If you set `memory` on an agent, send the full conversation with each request to
`createAgUiHandler`, `createAgUiRuntimeHandler` or `agent.respond()`. Each request
starts with fresh memory. The same applies to channel invocations.

Each agent tool call, workflow step and loop iteration also starts fresh. Pass
earlier output in the tool's input or the step's input or context. Supply the
full input for each eval example, repetition and local agent trigger run.

Direct calls to `agent.generate()` and `agent.stream()` keep their history
on the instance as before.

#### Skill scripts take arguments, not environment variables

`veryfront__execute_skill_script` no longer has an `env` input. This affects only
skills whose instructions tell the agent to set a variable for a script. Pass the
value in `args` and read it as an argument in the script. A custom
`SkillScriptExecutor` no longer gets `env` from this tool.

A server in proxy mode, or one that is pinned to a single project, no longer runs
skill scripts itself. Without a sandbox credential, the tool now returns an error.
Set `SANDBOX_AUTH_TOKEN` or `VERYFRONT_API_TOKEN` there. `veryfront dev`,
`veryfront start` and a self-hosted `veryfront serve` run scripts as before.

#### Set the request size for large API uploads

This affects only apps that you host yourself. Sites that Veryfront hosts accept
the same requests as before.

Self-hosted API routes that run in the server process now default to 1 MiB per
body, and workflow HTTP handlers to 10 MiB. Larger bodies receive HTTP 413.
Before upgrading, [set `maxBodySize` in bytes](docs/guides/api-routes.md#set-a-request-body-limit)
on routes that accept larger requests, including the route that mounts
`createWorkflowHandler`. For workflow requests over 10 MiB, set it in the options
of `createWorkflowHandler` too.

This also applies to routes that mount `createChatUploadHandler` or
`createUploadHandler`. Match the route export to the factory's complete
multipart budget. The chat and RAG guides and the docs-agent template include
the required export. Factory options alone do not change the route limit.

Self-hosted in-process routes now buffer the full body before invoking the handler.
Request-body streams become available after the upload finishes.

Affected exports

- `.#APIRoute changed`
- `./workflow#WorkflowHandlerOptions changed`

### Added

#### Select a release environment in a schedule file

Set `runtimeTargetEnvironmentId` to a project environment UUID to select the
release that runs your schedule. Existing schedule files need no changes.

Affected exports

- `./schedule#ScheduleDefinition changed`

#### Branch a workflow on an agent's answer

Give an agent `answers`, and a workflow step that runs it gets one of them as
`object.answer`. A later step or condition can compare it. Only workflow steps
ask for an answer; chat and API callers still get the agent's own words. No
change is needed to existing agents.

```ts
export default agent({
  system: "Rate how urgent the ticket is.",
  answers: ["Urgent", "Normal", "Low"],
});
```

Affected exports

- `./agent#AgentConfig changed`
- `./agent#Agent changed`

#### Optional configuration from the RAG guide

You can keep your existing configuration. See the [RAG guide](docs/guides/build-a-rag-app.md)
for the optional settings.

Affected exports

- `./embedding#UploadHandlerConfig changed`

### Changed

#### A threshold on an eval check decides pass or fail

`.gate()`, `.soft()` and `.budget()` with a `min` or `max` now decide the result
by the check's score alone. Before, a check that set its own `pass` (`contains`,
`regex`, `exactMatch`, `jsonMatch`, `agent.*`, the judge metrics, and
`ctx.expect` checks, which ignored thresholds) also had to pass on its own, so
`metrics.answer.contains({ text: "x" }).gate({ max: 0 })` could never pass.
That call now passes when "x" is absent. A check with no threshold behaves as
before. If you gave one of these checks a threshold that its own verdict used
to override, review it: a judge that returns `pass: false` with a score of 0.9
now passes `.gate({ min: 0.8 })`.

#### Isolated tool tests and evals run without network access

If your server isolates agents and tools in project workers, use local fixtures
for direct tool tests and tool evals. Move remote test data into an inline
dataset or a project file. The test workers cannot contact external services
or use the project sandbox or knowledge APIs. Ordinary agent calls keep their
existing network settings.

#### Choose whether streamed answers are masked

Streamed answers are not masked by default. This covers `stream()`, AG-UI, run
events, `onChunk` and the saved conversation. Complete answers from `generate()`
and the final `text` that `agent()` passes to `onFinish` are still masked by
default. With the option on, reasoning text is masked too.

To mask email addresses, phone numbers, US Social Security numbers and card
numbers in streamed answers, set this on the agent:

```ts
export default agent({
  system: "You are a support agent.",
  security: { output: { filterStreamedPII: true } },
});
```

With the option on, sub-agents that run inside the agent are masked too, unless
they turn it off themselves. The agents guide lists where that has no effect. A sub-agent that runs as its own project
run needs its own setting. The run logs a warning that names it.

`security: false` still disables all default protections. A `security` setting
that has no effect, such as a misspelled name, now logs a warning.

Existing configurations stay valid. If you read `agent.config.security`, handle
an object as well as `false`.

Affected exports

- `./agent#Agent changed`
- `./agent#AgentConfig changed`

#### Eval reports say why a check failed

Labels of built-in metrics name the check instead of an outcome, such as
`Answer contains "15.21"` in place of `Answer contained "15.21"`. If you match
on label text, match on the metric `name` instead. Names stay the same.

A failed built-in metric or `ctx.expect` check has a one-line `explanation`,
such as `Expected "15.21" in the answer.` Entries in `summary.gateFailures`
include the `label`, and `report.md` lists failed checks. In JUnit reports, the
explanation replaces the evidence JSON as the failure text. The evidence stays
in `results.jsonl`.

A check that fails because its threshold negates it says what it found. For
example, `metrics.answer.contains({ text: "TODO" }).gate({ max: 0 })` gives
`Found "TODO" in the answer, but it must be absent.`

To export explanations, set `includeMetricExplanations`. That is enough for
judge and custom metric explanations, and for built-in explanations that quote
nothing, such as `Score 1 is below the minimum of 2.` or
`Metric evaluation failed: ...`. Built-in explanations that quote expected
text, tool names, or source names also need `includeMetricEvidence`. Those from
`answer.exactMatch` and `answer.jsonMatch` also need `includeReferences`.

The new `label` on gate failures is optional, so application code needs no change.

Affected exports

- `./eval#EvalGateFailureSummary changed`

#### Set eval budgets in credits

Use `costCredits` for model comparison policies and recalculate your limits
in credits. Legacy customer USD constraints fail as unmeasured, and USD
charge objectives cannot score a candidate. If either run reports costs,
the default comparison requires complete credits for both runs before
it recommends promotion.

Eval summaries omit customer USD totals. Baseline usage budgets compare
`costCredits` and `totalTokens`. Update MLflow dashboards to use
`cost_credits` in place of `cost_usd` and the Veryfront charge and billed
USD metrics. The remaining provider USD metrics show internal costs.

#### Host labels that start with `vfe---` name an environment by ID

`vfe---{project}-{environment}.production.<root>` serves the release of one
project environment. Both IDs are 25 lowercase base36 digits. A project slug
that starts with `vfe---` no longer resolves from a host: rename that project,
or open it on a custom domain. Other hosts resolve as before.

`parseProjectDomain` returns `slug: null` and `environmentAddress` for these
hosts. Check the IDs against the API before you serve the environment.

Affected exports

- `./server#parseProjectDomain changed`

### Fixed

#### Prompt starters require an explicit choice to send content

A prompt with a null description keeps sending its `suggestion`, including
when its id matches that text. Set `suggestionSource: "content"` to send
non-empty static content instead. Unmarked prompts and published snapshots
keep their starter messages. The button label comes from `mcp.title`,
`description`, or the prompt id.

#### Pages can use packages that look up `import.meta.env`

Pages and API routes that run in a project worker failed to build when a
package read `import.meta.env`, as `jotai` and `zustand/middleware` do. They
now build. `import.meta.env` is `undefined` there, as it is in the browser, so
it never holds server variables. `typeof import.meta` and a test for
`import.meta` work too. This also applies to your own modules in those builds.
Use `getEnv()` to read a server variable.

A package that uses `import.meta` in a way that cannot be bundled still fails
to build. The error now names the package and what it does.

#### Show task, workflow and direct tool console output in project logs

What your tasks, workflow functions and directly called tools print with `console`
now appears in project logs. Lines carry the run ID when the call belongs to a run,
and tool calls carry the tool name. MCP tool calls use the same capture. Worker task
output also carries its run ID. The existing redaction, message size and project
rate limits apply.

#### Show what an agent's tools print in project logs

What your tools print with `console` during an agent run now appears in the
project's logs, with the run and the tool's name. This includes project tools
that run in a dedicated executor. Output of the agent's own
callbacks, such as `system`, `middleware` and `onToolResult`, appears with the
run. The redaction, size and rate limits of captured console output apply.
Remove any output from your tools that you do not want in the project's logs.

#### Phone masking leaves plain numbers unchanged

Masked answers no longer show `[PHONE]` in place of 10 digits without a leading
`+` or separators, such as a timestamp or an ID in a URL, or in place of a decimal
such as `555.1234567`. SSH remotes such as `git@example.com:org/repo.git` and
`ssh://git@example.com/org/repo.git` also stay unchanged. Numbers
such as `(555) 123-4567` and `+1 5551234567` are now masked in full. Do not
rely on this rule to mask phone numbers written as 10 digits without formatting,
or with a leading `+` and no separator, such as `+15551234567`.

#### Masking keeps structured output valid

With an `outputSchema`, masked answers stay valid JSON. Strings and object keys are
masked, and everything else stays as the model wrote it, including large numbers.
Keys that get the same label are numbered, such as `[EMAIL]` and `[EMAIL_2]`. An
answer fails with an error if a number is a valid card number.

#### MDX providers apply to runtime pages

`MDXProvider` from `veryfront/mdx` now supplies component overrides to pages
rendered by the server and hydrated in the browser, in both routers. Existing
providers whose overrides had no effect now apply them. Pages without a
provider keep the same markup. Explicit page `components` still take precedence.
Releases built before this version apply the provider in the browser too, without
a new deployment.

## 0.1.1298 - 2026-12-30

### Breaking

#### Use one middleware address for a static `index.html`

This affects only projects that set `middleware.normalizeUrl`. For a static
`public/docs/index.html`, root middleware now gets `/docs` at both addresses that
open the file, `/docs` and `/docs/index.html`. The file is served as before.

- A middleware rule that names only `/docs/index.html` no longer matches. Write
  it for `/docs`.
- A redirect from `/docs` to `/docs/index.html` repeats without end if it looks at
  the normal address. Remove it, or look at the requested address.
- On macOS and Windows, a static HTML file opens only at its name as written,
  letter case included. `/Docs` answers `404` for `public/docs/index.html`.
- The address that the visitor requested is still in `c.get("originalUrl")`.

#### Page data requests use the address of the page

When a visitor clicks a link, the browser can request the page's data instead
of its HTML. In a project with root middleware, that request now uses the
address of the page, so middleware runs on the click and gets, for example,
`/guide`.

Check these points before you upgrade:

- Counters and rate limits in middleware count these requests.
- Middleware rules written for the earlier `/_veryfront/...` page data
  addresses no longer match. Write them for the address of the page. The
  earlier addresses answer `403`.
- Page data is sent with `private, no-store` and is loaded on the click, not
  before it.

The query parameter `__vf_page_data` is reserved in every project. Rename it if
your project uses it. Projects without root middleware need no other changes.
See the page data section of the middleware guide.

#### Handle proxy tool loading in exhaustive mode checks

`AgentConfig.toolLoading` accepts `"proxy"` alongside `"eager"` and `"deferred"`.
If you exhaustively match the loading mode, add a `"proxy"` case. Existing eager
and deferred configurations keep their behavior.

Select `toolLoading: "proxy"` to discover ordinary functions by compact signature
and call them through `veryfront__tool_call` without adding their full schemas to
later model requests. Bootstrap tools, provider-native tools, framework form and
skill controls, and agent delegates retain direct schemas.

Affected exports

- `./agent#AgentConfig changed`

#### Reject uncompilable agent output schemas

Agents now reject a raw `outputSchema` before calling the model when the registered
validator has no JSON Schema compiler or compilation throws. The error code is
`OUTPUT_VALIDATION_FAILED` with `detail.reason: "schema_uncompilable"`. Install a
validator with JSON Schema compilation support or use a materialized schema.
Direct `generate()` and `stream()` calls expose this code and reason. Workflow
worker transport preserves them, but stored workflow step errors and hosted agent
responses can normalize setup errors. Compilable schemas keep their existing behavior.

The API terminal writer enforces `OUTPUT_SCHEMA_IDENTITY_MISMATCH` when a
successful task or workflow response omits or changes its pinned output schema
identity. Such runs fail with no stored output. Deploy the corresponding API
enforcement change with this runtime contract.

## 0.1.1297 - 2026-12-29

### Breaking

#### Task and direct tool schemas fail invalid runs

A task with invalid legacy config input now fails before `run()` with
`INPUT_VALIDATION_FAILED`. Invalid task and direct tool output fails with
`OUTPUT_VALIDATION_FAILED` and no returned output. A declared schema that no
validator can compile fails closed with `error.detail.reason` set to
`schema_uncompilable`. Validation errors are returned in `error.detail` instead
of `metadata.schema_violation`. Schema-less tasks keep their existing behavior.

Handle `OUTPUT_VALIDATION_FAILED` when matching `TaskRunResult.errorCode`,
including in exhaustive switches. Correct invalid task output and legacy config
before upgrading.

Affected exports

- `./task#TaskRunResult changed`

#### Include the total in environment list fixtures

Set `page_info.total` on a typed `listEnvironments` response fixture to the
number of environments that match the filters across every page.

`listEnvironments` now also accepts `search`, a case-insensitive substring of
the environment name or an attached domain, and `protected`, `"true"` for
private and `"false"` for public environments. Existing calls need no changes.

Affected exports

- `src/api/contract/api.generated#components changed`
- `src/api/contract/api.generated#operations changed`
- `./api/agents#createAgentsApi changed`
- `./api/execution#createExecutionApi changed`
- `./api/identity-access#createIdentityAccessApi changed`
- `./api/runtime#createRuntimeApi changed`

#### Include request counts in API key list fixtures

Set `requests_30d` on each item in a typed `listApiKeys` response fixture.
Use the number of requests in the past 30 days, including `0` for an unused
key, or `null` when the caller cannot see usage. Fixtures for
`listAccountApiKeys` stay the same.

Both listings now accept `search`, `permission` and `expires` filters and
`sort_by: "expires_at"`. Existing calls need no changes.

Affected exports

- `src/api/contract/api.generated#operations changed`
- `./api/agents#createAgentsApi changed`
- `./api/execution#createExecutionApi changed`
- `./api/identity-access#createIdentityAccessApi changed`
- `./api/runtime#createRuntimeApi changed`

#### Type exact worker claim and lease outcomes

Exact worker claim and lease renewal responses now require `outcome`, matching
the API and the numeric operations. When constructing typed response fixtures,
set claim outcomes to `idle` or `claimed`, and lease renewal outcomes to `renewed`,
`lease_lost` or `run_terminal`. Continue execution only after `renewed`.

Affected exports

- `src/api/contract/api.generated#operations changed`
- `./api/agents#createAgentsApi changed`
- `./api/execution#createExecutionApi changed`
- `./api/identity-access#createIdentityAccessApi changed`
- `./api/runtime#createRuntimeApi changed`

#### Environment variable response fixtures require `secret: true`

Set `secret: true` on typed variable fixtures for create, get, update, write
and list responses. Keep `value` masked as `"********"`. Older variables can
omit `created_at` and `updated_at`.

If you mock the full client returned by `createRuntimeApi`, add
`lookupEnvironmentVariables`. Pass up to 100 comma-separated keys in
`query.keys` and read masked matches from `data` and absent keys from `missing`.

Affected exports

- `./api/runtime#createRuntimeApi changed`
- `src/api/contract/api.generated#operations changed`
- `./api/identity-access#createIdentityAccessApi changed` (follow the API key migration below)
- `./api/agents#createAgentsApi changed` (follow the removed-name migration below)
- `./api/execution#createExecutionApi changed` (follow the removed-name migration below)

#### One name for each setting

Some settings had two names, and some modules named the same thing differently.
The types now declare one name for each. **Deployed projects keep working**: the
runtime still reads the earlier names. You see the change as type errors when you
upgrade, and the table says what to write instead.

| Where                                                                                           | Earlier name                                                   | Use                                                                            |
| ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Tool context, `agent.generate()`, `agent.stream()`, `generate()`, prompt and approval functions | `abortSignal`                                                  | `signal`                                                                       |
| `createIntegrationClient()`                                                                     | `apiBaseUrl`, `abortSignal`                                    | `apiUrl`, `signal`                                                             |
| `createApiConfig()`, `createConversationsApiTransport()`, `createRunsApiTransport()`            | `baseUrl`, `getToken`                                          | `apiUrl`, `authToken` (a string or a function)                                 |
| `Sandbox`, `LazySandbox`                                                                        | `getAuthToken`                                                 | `authToken` with a function                                                    |
| Integration client                                                                              | `status()`, `discover()`, `readiness()`, `call()`              | `getConnectionStatus()`, `listIntegrations()`, `checkReadiness()`, `runTool()` |
| Integration client                                                                              | type `IntegrationConnectionStatus`                             | `ConnectionStatus`, with `connectionId` and `connectionGenerationId`           |
| `agent()`                                                                                       | `avatar_url`                                                   | `avatarUrl`                                                                    |
| `agent()`                                                                                       | `bootstrapSkill`, `bootstrapTools`, `optionalBootstrapTools`   | `eagerSkills`, `eagerTools`, `optionalEagerTools`                              |
| `agent()`                                                                                       | `visibility`                                                   | Remove it. Publish an agent through the account publication API.               |
| Runs client                                                                                     | `get()`                                                        | `getRun()`, which groups execution details under `execution`                   |
| Runs client                                                                                     | `events({ afterEventId })`                                     | `events({ cursor })` with `page_info.next`                                     |
| Runs client                                                                                     | `createEvalRun({ startMode })`                                 | Remove it. It had no effect.                                                   |
| `webhook()`                                                                                     | `agentMessage.conversationMode`, `agentMessage.conversationId` | The same fields on `target`                                                    |
| API route, page data and middleware context                                                     | `req`, `applicationIdentity`                                   | `request`, `identity`                                                          |
| CSRF options                                                                                    | `ttlSec`                                                       | `ttlSeconds`                                                                   |
| OAuth callback handlers                                                                         | `skipStateValidation`, `getUserId`                             | Remove them. State is always validated.                                        |
| `parseJsonBody()`                                                                               | `sanitize`                                                     | Escape when you render                                                         |
| Workflow backends                                                                               | `defaultTtl`, `runTtl`                                         | Remove them. They had no effect.                                               |
| Custom workflow backends                                                                        | `publishEvent()`, `subscribeEvents()`                          | Remove them. The runtime does not call them.                                   |
| Tool context                                                                                    | `authToken`                                                    | `delegatedPlatformTools` with `context.executePlatformTool()`                  |

When you test a tool, pass `signal` in its context. If the tool also runs on an
earlier release, read `context?.signal ?? context?.abortSignal`.

Don't use `signal` for application data in an agent's context: the run's
cancellation signal replaces it before tools run. If you put an `AbortSignal`
there, it cancels the tools together with the run's own.

Affected exports

- `./agent#AgentConfig changed`
- `./agent#AgentGenerateInput changed`
- `./agent#AgentStreamInput changed`
- `./api#createApiConfig changed`
- `./conversations#ConversationsApiTransportOptions changed`
- `./integrations#ConnectionRequestOptions changed`
- `./integrations#CreateConnectSessionOptions changed`
- `./integrations#IntegrationClient changed`
- `./integrations#IntegrationClientContext changed`
- `./integrations#IntegrationConnectionStatus export-removed`
- `./integrations#IntegrationConnectionWaitOptions changed`
- `./integrations#IntegrationConnectionWaitOutcome changed`
- `./integrations#IntegrationConnectOptions changed`
- `./integrations#IntegrationSelectionOptions changed`
- `./llm#GenerateInput changed`
- `./middleware#Context changed`
- `./oauth#OAuthCallbackHandlerOptions changed`
- `./prompt#PromptRenderContext changed`
- `./runs#CreateEvalRunInput changed`
- `./runs#ListRunEventsOptions changed`
- `./runs#VeryfrontRunsClient changed`
- `./sandbox#LazySandboxOptions changed`
- `./sandbox#SandboxClientOptions changed`
- `./sandbox#SandboxOptions changed`
- `./security#CsrfConfig changed`
- `./security#CsrfTokenOptions changed`
- `./security#ParseJsonOptions changed`
- `./tool#ToolApprovalContext changed`
- `./tool#ToolExecutionContext changed`
- `./webhook#WebhookAgentMessageMapping changed`
- `./workflow#BackendConfig changed`
- `./workflow#RedisBackendConfig changed`
- `./workflow#WorkflowBackend changed`
- `.#APIContext changed`
- `src/config/schemas/config.schema#getVeryfrontConfigSchema changed`
- `src/data/schemas/data.schema#getDataContextSchema changed`

#### ChatContextProvider is a typed component

`ChatContextProvider` from `veryfront/chat` is now a component that takes
`value` (a `ChatContextValue`) and `children`. Before, it was typed `any`. It
also hides an outer `Chat.Root`'s transcript row context, so messages under a
nested provider read the nearest chat. Pass a complete `ChatContextValue`;
other props are no longer accepted.

Affected exports

- `./chat#ChatContextProvider changed`

#### Environment response types require deployment and domain fields

If you construct environment responses in tests or adapters, add
`active_deployment`, `hostname` and `domain_metadata`. For an environment
with no active deployment, hostname or domains, use `null`, `null` and `[]`,
respectively. Existing code that only reads responses needs no changes.

Affected exports

- `src/api/contract/api.generated#components changed`
- `src/api/contract/api.generated#operations changed`
- `./api/agents#createAgentsApi changed`
- `./api/execution#createExecutionApi changed`
- `./api/identity-access#createIdentityAccessApi changed`
- `./api/runtime#createRuntimeApi changed`

These declarations share the Environment type graph with contract changes already
on main. This update adds no request or response behavior outside Environment.

#### The REST SDK drops the names the API removed

The Veryfront API no longer accepts or returns its old second names, so
`veryfront/api` no longer describes them. Each value keeps one name.

| Operation                                                          | Removed                                          | Use                                                   |
| ------------------------------------------------------------------ | ------------------------------------------------ | ----------------------------------------------------- |
| `listMarketplaceAgents`                                            | operation                                        | `listAgentTemplates` with `kind: "installable_agent"` |
| `listAccountAgentLabels`                                           | operation                                        | `listAgentLabels`                                     |
| `listAgentCards`                                                   | operation                                        | `listAgents`                                          |
| `listAgentToolReferences`                                          | operation                                        | `listAssignableTools`                                 |
| `listConnectedAgents`                                              | operation                                        | `listAgentRuntimes`                                   |
| `createEnvironmentServer`                                          | operation                                        | `createServer` with `environment_id`                  |
| `createProject`                                                    | `templateSlug`, `templateProjectId`, `accountId` | `template_slug`, `template_project_id`, `account_id`  |
| label lists, `listProjectTraces`                                   | `labels`, `traces` in the response               | `data`                                                |
| agent, member and inbox searches                                   | `q`                                              | `search`                                              |
| `searchBranchFiles`, `searchFileText`                              | `max_results`, `maxResults`                      | `limit`                                               |
| `createUpload`                                                     | `file_path`, `size`                              | `path`, `size_bytes`                                  |
| `createUploadFolder`, `moveUpload`                                 | `path`, `new_path`                               | `folder_path`, `destination_path`                     |
| upload download URLs                                               | `ttl`                                            | `ttl_seconds`                                         |
| conversations                                                      | `project_id`, `type` in requests                 | `project_reference`                                   |
| schedules                                                          | `health.maxStalenessSeconds`                     | `health.max_staleness_seconds`                        |
| `listPublicModelCatalog`, `listPublicMcpTools`, `getPublicMcpTool` | camelCase response names                         | the same names in snake_case                          |
| agents                                                             | `visibility`                                     | no replacement                                        |
| `commit`                                                           | `file_ids`                                       | `file_references`                                     |
| `writeFile`                                                        | `file_id` in the response                        | `id`                                                  |
| `installAgentForProjects`                                          | `selected_project_ids`                           | `selected_project_references`                         |
| `listSharedAccountAgents`                                          | `sort`                                           | `sort_by` with `sort_order`                           |
| `listEvals`                                                        | `errors` in the response                         | `diagnostics`                                         |
| project `config`                                                   | camelCase names such as `disableMetaRobots`      | the same names in snake_case                          |

Affected exports

- `./api/agents#createAgentsApi changed`
- `./api/execution#createExecutionApi changed`
- `./api/identity-access#createIdentityAccessApi changed`
- `./api/runtime#createRuntimeApi changed`
- `src/api/contract/api.generated#components changed`
- `src/api/contract/api.generated#operations changed`

#### API key creation can return metadata without a secret

`createApiKey` now describes both the HTTP 201 first issuance and the HTTP 200
idempotent replay. Narrow the result with `"key" in result` before reading the
secret. A replay returns metadata only. Pass
`headers: { "idempotency-key": "<REQUEST_ID>" }` to identify a creation request.
A 409 can mean different input reused the same request ID or the first request
is still in progress. `getApiKeySelf` returns the calling key's metadata.

Affected exports

- `./api/identity-access#createIdentityAccessApi changed`
- `src/api/contract/api.generated#operations changed`

#### Shared servers with worker isolation need the project process

A server in proxy mode that does not run project code itself and has a
`WORKER_ISOLATION_*` surface on now needs `WORKER_ISOLATION_PROCESS=1`, and does
not start without it. Set it on the Deno or compiled server, or turn worker
isolation off. Dedicated servers and servers without worker isolation are not
affected.

#### Source schedule response fixtures require cron

When constructing a typed `listSourceSchedules` response, set `cron` to the same
expression as `schedule`. The optional `materialized_schedule_id` is the stored
schedule ID or null if no schedule exists. Older responses can omit this field
and `health.max_staleness_seconds`.

`createSchedule` returns the schedule for both HTTP 200 (reused) and HTTP 201
(created).

Affected exports

- `src/api/contract/api.generated#operations changed`

#### Worker claim and lease renewal timestamps

The run returned by `claimAgentWorkerRun`, `claimExactAgentWorkerRun`,
`renewAgentWorkerRunLease` and `renewExactAgentWorkerRunLease` now includes the
stored timestamps returned by the API. When constructing typed response fixtures,
include `created_at`, `claimed_at`, `last_heartbeat_at` and `finished_at` on each
run. `created_at` is a string; the other three fields accept a string or null.

Affected exports

- `src/api/contract/api.generated#operations changed`

### Added

#### Look up stored release assets

`VeryfrontApiClient` has a `lookupReleaseAssets()` method that returns which
content hashes the project's latest published release already uses. Release
builds use it to upload only changed files. Existing code needs no changes.

Affected exports

- `src/platform/adapters/veryfront-api-client/client#VeryfrontApiClient changed`
- `src/platform/adapters/veryfront-api-client/operations#VeryfrontAPIOperations changed`

#### Search integration connections

Run `veryfront integration connections github --search "Platform team"` to find
matching connections. You can combine the search with `--status` and `--scope`.

Affected exports

- `./integrations#IntegrationClient changed` accepts an optional `search` string
  on `listConnections`. Existing calls need no changes.

#### Filter integration connections by status

Use `veryfront integration connections github --status expired,disconnected` to
list connections in those states. The client also accepts an optional `status`
string on `listConnections`. Existing calls need no changes.

Affected exports

- `./integrations#IntegrationClient changed`: `listConnections` accepts an optional
  status filter. Existing parameters and return types are unchanged.

#### Filter the integration catalog by category

Run `veryfront integration list --category communication` or call
`client.listIntegrations({ category: "communication" })` to list integrations
in one category. You can combine the category with a name search.

Affected exports

- `./integrations#IntegrationClient changed` accepts an optional `category`
  field on `listIntegrations`. Existing calls need no changes.

#### Worker execution fences and rate limit responses

Worker lease renewals and session updates accept an optional `execution_id`.
Worker claims, renewals and keep-alive declare typed `429` problem responses.
Existing requests remain valid and require no migration.

Affected exports

- `./api/agents#createAgentsApi changed`
- `./api/execution#createExecutionApi changed`
- `./api/identity-access#createIdentityAccessApi changed`
- `./api/runtime#createRuntimeApi changed`
- `src/api/contract/api.generated#operations changed`

#### One address for each page in root middleware

Set `middleware.normalizeUrl` to `true` in `veryfront.config.ts` to give root
middleware the normal form of an address. `/docs/guide/`, `/docs//guide` and
`/docs/%67uide` are then all `/docs/guide` in `c.request.url`, and the requested
address is in `c.get("originalUrl")`. The setting is off by default, and
middleware then gets the address as before. Don't turn it on if your middleware
adds a slash to addresses: the redirect would repeat without end. The middleware
guide lists what else to check.

Affected exports

- `src/config/schemas/config.schema#getVeryfrontConfigSchema changed`: the
  project config accepts one more optional field. Existing config needs no change.

#### Schedule health and next-run fields in REST responses

Schedule list, get, update and create responses expose `health_status`,
`next_run_at`, `cron`, `runtime_target` and `concurrency`. Read the evaluated
health separately from the configured `health.max_staleness_seconds` budget.
Existing flat schedule, runtime target and concurrency fields remain available.
When constructing typed schedule response fixtures, include the new fields.

Affected exports

- `./api/agents#createAgentsApi changed`
- `./api/execution#createExecutionApi changed`
- `./api/identity-access#createIdentityAccessApi changed`
- `./api/runtime#createRuntimeApi changed`
- `src/api/contract/api.generated#operations changed`

#### Module load guard for the compiled server

`VERYFRONT_MODULE_LOAD_GUARD` reports (`report`) or refuses (`block`) modules
that are not part of the compiled server. It is off by default and applies only
to a server that does not run project code itself.

#### Worker request snapshot aliases

Numeric and exact worker claims and lease renewals now type the optional
snake_case fields in `request_snapshot`. Existing code can keep using camelCase.
When reading older leases, use `snapshot.agent_source ?? snapshot.agentSource`.
Keys inside messages, tools and context keep their original spelling.
Read approval rules from `snapshot.agent_config?.toolApproval`. The older
`agentConfig` type does not declare this field.

Four clients reference the shared operations type. The guidance above for
removed REST names and API key replay still applies. No additional migration
is needed.

Affected exports

- `./api/agents#createAgentsApi changed`
- `./api/execution#createExecutionApi changed`
- `./api/identity-access#createIdentityAccessApi changed`
- `./api/runtime#createRuntimeApi changed`
- `src/api/contract/api.generated#operations changed`

#### Schedule activation reports whether a schedule already existed

Each result from `activateSourceSchedules` can now include `created`. It is
`true` if the source list showed no stored schedule and `false` if it showed
one. Older APIs may omit that information, in which case the result omits
`created`. Existing callers need no changes.

Affected exports

- `./runs#ActivatedSourceSchedule changed`

#### Conditional branch source checks

Branch agent startup revalidates unchanged source snapshots instead of listing
all files at every setup boundary. Each credential still obtains its own listing,
and source changes still trigger the existing consistency checks.

`ListFilesOptions.sourceRevision` is optional. Existing callers need no changes.

Affected exports

- `src/platform/adapters/veryfront-api-client/operations#ListFilesOptions changed`

### Changed

#### Chat matches Veryfront Studio

`<Chat>` now looks like the chat in Veryfront Studio: smaller headers and
actions, a tan bubble around your own messages, the time on hover, a white
source preview, and the + button opening a menu with "Attach files". An agent
without a picture shows its dot face instead of an initial.

Affected exports

- `./chat#MessageProps changed`, `./chat#Message changed` and
  `src/react/components/chat/chat/composition/message#MessageComponent changed`
  accept an optional `status` node, shown under the reply's header while it
  streams. Existing calls need no changes.
- `./chat#MessageTokensProps changed` and `./chat#TokenRowProps changed` moved
  to their own module unchanged. Existing imports need no changes.

#### Standalone production servers use their startup settings

When you run `veryfront serve` in standalone mode, HTTP requests and WebSocket
upgrades stay in production mode. The server ignores the `x-environment` header
and query parameter. It also ignores routing headers such as `x-project-id`,
`x-branch-id`, `x-environment-id`, `x-release-id` and `x-content-source-id`,
even when you set `VERYFRONT_TRUST_FORWARDED_HEADERS=1`.
The Veryfront proxy still selects the environment for hosted requests.

Run `veryfront serve` from the directory of the project you want to serve.
For local Preview with live reload, run `veryfront dev` separately. If you call
`startProductionServer` for production, set `projectDir` and
`defaultEnvironment: "production"` at startup. Set `defaultProjectId`,
`defaultProjectSlug` and `defaultReleaseId` if you need explicit identifiers.

#### Child runs and release manifests no longer need a setting

Remove `VERYFRONT_ENABLE_DURABLE_INVOKE_AGENT`, `VERYFRONT_ENABLE_DURABLE_TASK`
and `VERYFRONT_RELEASE_ASSET_MANIFEST` from your environment. They have no
effect any more.

- `invoke_agent` records a child run through the API when the parent run has a
  conversation. Without a conversation it runs the child locally, as before. If
  you run your own agent service and send it conversation runs, child runs are
  now stored through the API. A child that the API refuses fails, it does not
  run locally.
- A server uses a release's asset manifest whenever there is one. If you had
  `VERYFRONT_RELEASE_ASSET_MANIFEST` off, a production page can now wait up to
  10 seconds for the manifest when your API is slow or unreachable. The server
  then renders without it and asks again after a short time.
- A page of a release without a manifest now loads its modules with
  `vf_release` and `vf_runtime` in the URL. This includes a standalone
  production server. Pages without a release keep their normal module URLs.
- `VERYFRONT_ENABLE_DURABLE_TASK` never changed any behaviour.

If you call `createDefaultHostedInvokeAgentTool` yourself, remove
`enableDurableInvokeAgent` from its config.

#### Runs responses expose runtime timing and approval authority

The shared Runs contract now follows the maintained API source. Runs expose
runtime completion time, runtime instance details, redaction metadata, and the
server's input-request approval authority. Include the public `run_id` in typed
Run fixtures. Handle string arrays alongside scalar input response values and
choice-field defaults for multiple selections. History can contain type-only
redacted events and events with omitted payload fields. Existing native SDK
methods and canonical-v1 parsers continue to work. Use `RunsContractOperations`
for the complete API declaration.

Affected exports

- `./runs#VeryfrontRunsClient changed`
- `src/runs/contract/runs-api.generated#components changed`
- `src/runs/contract/runs-api.generated#operations changed`
- `src/runs/target/client#RunsOperationId changed`
- `src/runs/target/client#RunsOutput changed`

#### Fewer exports are covered by the stability promise

Your imports keep working. These entry points now list the exports that follow
semantic versioning. Every other name on them can change or move in a minor
release:

- `veryfront/errors`, `veryfront/security`, `veryfront/tool`, `veryfront/skill`
- `veryfront/workflow`, `veryfront/eval`, `veryfront/provider`
- `veryfront/knowledge`, `veryfront/testing`

A few names on `veryfront/integrations`, `veryfront/mcp`, `veryfront/oauth`,
`veryfront/sandbox`, `veryfront/schedule`, `veryfront/task` and
`veryfront/webhook` are no longer stable either. They serve hosts and Veryfront's
own tools.

The API reference marks the status of each name. If you import a name that is not
stable, pin the framework version or move to a stable one.

Affected exports

- `./errors no-longer-stable`
- `./eval no-longer-stable`
- `./integrations#EnvVarSchema no-longer-stable`
- `./integrations#IntegrationConfigSchema no-longer-stable`
- `./integrations#IntegrationEndpointHistoricalSummarySchema no-longer-stable`
- `./integrations#IntegrationNameSchema no-longer-stable`
- `./integrations#IntegrationPromptSchema no-longer-stable`
- `./integrations#IntegrationToolSchema no-longer-stable`
- `./integrations#MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH no-longer-stable`
- `./integrations#OAuthConfigSchema no-longer-stable`
- `./integrations#OAuthFieldSchema no-longer-stable`
- `./integrations#RemoteIntegrationToolDiscoveryResult no-longer-stable`
- `./integrations#createIntegrationErrorContext no-longer-stable`
- `./integrations#getRemoteIntegrationToolDefinitions no-longer-stable`
- `./integrations#getRemoteIntegrationToolDiscovery no-longer-stable`
- `./integrations#isIntegrationErrorContext no-longer-stable`
- `./integrations#isRemoteIntegrationTool no-longer-stable`
- `./integrations#parseIntegrationToolIdentity no-longer-stable`
- `./integrations#readIntegrationErrorContext no-longer-stable`
- `./integrations#readIntegrationThrowableContext no-longer-stable`
- `./integrations#runRemoteIntegrationTool no-longer-stable`
- `./knowledge no-longer-stable`
- `./mcp#MCPStats no-longer-stable`
- `./mcp#SessionManager no-longer-stable`
- `./mcp#Task no-longer-stable`
- `./mcp#TaskStore no-longer-stable`
- `./mcp#ToolListEntry no-longer-stable`
- `./mcp#clearMCPRegistry no-longer-stable`
- `./mcp#formatSSEEvent no-longer-stable`
- `./mcp#formatSSEPrimingEvent no-longer-stable`
- `./mcp#formatSSERetry no-longer-stable`
- `./mcp#getMCPRegistry no-longer-stable`
- `./mcp#getMCPStats no-longer-stable`
- `./oauth#AuthorizationUrlOptionsSchema no-longer-stable`
- `./oauth#OAuthProviderConfigSchema no-longer-stable`
- `./oauth#OAuthServiceConfigSchema no-longer-stable`
- `./oauth#OAuthStateSchema no-longer-stable`
- `./oauth#OAuthTokensSchema no-longer-stable`
- `./oauth#TokenExchangeOptionsSchema no-longer-stable`
- `./oauth#TokenExchangeResultSchema no-longer-stable`
- `./oauth#getAuthorizationUrlOptionsSchema no-longer-stable`
- `./oauth#getOAuthProviderConfigSchema no-longer-stable`
- `./oauth#getOAuthServiceConfigSchema no-longer-stable`
- `./oauth#getOAuthStateSchema no-longer-stable`
- `./oauth#getOAuthTokensSchema no-longer-stable`
- `./oauth#getTokenExchangeOptionsSchema no-longer-stable`
- `./oauth#getTokenExchangeResultSchema no-longer-stable`
- `./provider no-longer-stable`
- `./sandbox#normalizeBashToolSet no-longer-stable`
- `./sandbox#renameSandboxFileTools no-longer-stable`
- `./sandbox#resolveDefaultSandboxRuntimeEndpoint no-longer-stable`
- `./sandbox#unwrapSandboxWorkingDirectoryCommand no-longer-stable`
- `./schedule#ScheduleDiscoveryOptions no-longer-stable`
- `./schedule#ScheduleDiscoveryResult no-longer-stable`
- `./schedule#discoverSchedules no-longer-stable`
- `./schedule#legacyScheduleTargetDiagnostic no-longer-stable`
- `./security no-longer-stable`
- `./skill no-longer-stable`
- `./task#ProjectTaskRuntimeDiscovery no-longer-stable`
- `./task#ProjectTaskRuntimeOptions no-longer-stable`
- `./task#RunTaskOptions no-longer-stable`
- `./task#RunnableTask no-longer-stable`
- `./task#TaskRunResult no-longer-stable`
- `./task#discoverProjectTaskRuntime no-longer-stable`
- `./task#findProjectRuntimeTask no-longer-stable`
- `./task#formatProjectRuntimeDiscoveryErrors no-longer-stable`
- `./task#listProjectRuntimeTasks no-longer-stable`
- `./task#runTask no-longer-stable`
- `./testing no-longer-stable`
- `./tool no-longer-stable`
- `./webhook#PreparedWebhookInvocation no-longer-stable`
- `./webhook#WebhookDiscoveryOptions no-longer-stable`
- `./webhook#WebhookDiscoveryResult no-longer-stable`
- `./webhook#discoverWebhooks no-longer-stable`
- `./webhook#prepareWebhookInvocation no-longer-stable`
- `./workflow no-longer-stable`

### Fixed

#### Use 0.1.1297 instead of 0.1.1296

Version 0.1.1296 is incomplete: its `@veryfront/ext-*` packages are on npm, but
the matching `veryfront` package is not. If you installed an extension package
at 0.1.1296, install `veryfront` and the extension at 0.1.1297.

#### Integration flag guidance

When you use an integration flag on an unsupported subcommand, the error now names
the subcommands that accept it. For example, `integration tools github --status
connected` points you to `connections`.

## 0.1.1295 - 2026-12-27

### Breaking

#### Internal import paths and names left the package

The package now exports only what we support for your code. If TypeScript or your
bundler reports a missing path or name after the upgrade, find it here.

Projects that run on Veryfront Cloud keep loading every old path and name that
worked for them. Change
them when you next edit the project.

Change these import paths. The names stay the same.

| Removed path                           | Import from                      |
| -------------------------------------- | -------------------------------- |
| `veryfront/errors/general`             | `veryfront/errors`               |
| `veryfront/errors/module`              | `veryfront/errors`               |
| `veryfront/extensions/types`           | `veryfront/extensions`           |
| `veryfront/workflow/claude-code/types` | `veryfront/workflow/claude-code` |
| `veryfront/workflow/registry`          | `veryfront/workflow`             |

Four helpers of those paths have no replacement: `GENERAL_REGISTRY`,
`MODULE_REGISTRY`, `ClientCommandBase` and `CommandAckEventBase`. Import the
individual errors, or the exported event and command types.

Replace these names.

| Removed name                                                                            | Use                                                                      |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `sanitizeData` from `veryfront`, `veryfront/index.client` and `veryfront/security`      | Validate input with a schema and encode output where you render it       |
| `executeRemoteIntegrationTool` from `veryfront/integrations`                            | `runRemoteIntegrationTool`                                               |
| `loadSecurityConfig` and `isValidSecurityConfig` from `veryfront/security`              | `SecurityConfigLoader`                                                   |
| `validatePathSync` from `veryfront/security`                                            | `validateLexicalPath`                                                    |
| `discoverTasks`, `TaskDiscoveryOptions` and `TaskDiscoveryResult` from `veryfront/task` | `discoverProjectTaskRuntime`                                             |
| `findTaskById`, `deriveTaskId` and `DiscoveredTask` from `veryfront/task`               | `findProjectRuntimeTask` with the result of `discoverProjectTaskRuntime` |
| `createConversationRecord` from `veryfront/agent`                                       | `Conversation.create` from `veryfront/conversations`                     |
| `fetchConversationRecord` from `veryfront/agent`                                        | `Conversation.get` from `veryfront/conversations`                        |
| `createConversationMessage` from `veryfront/agent`                                      | `conversation.createMessage` from `veryfront/conversations`              |

Change the import path of these names from `veryfront/agent`.

| Import from               | Names                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `veryfront/agent/service` | `ConversationRunEventEncoder`, `ConversationRunEventEncoderOptions`, `createExternalAgentWorkerClient`, `createHostedFormInputTool`, `ExternalAgentWorkerClient`, `ExternalAgentWorkerClientOptions`, `HostedFormInputToolContext`, `NodeVeryfrontCloudAgentServiceOptions`, `NodeVeryfrontCloudAgentServicePreparedExecution`, `StartNodeAgentServiceResult`, `startNodeVeryfrontCloudAgentService`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `veryfront/chat`          | `buildChatStreamChunkMessageMetadata`, `BuildChatStreamChunkMessageMetadataInput`, `ChatMessageMetadata`, `ChatMessageMetadataUsage`, `ChatUiMessageChunk`, `ChildRunAudit`, `ChildRunAuditToolCall`, `ChildRunAuditToolResult`, `dedupeChatUiMessageChunks`, `extractChatMessageMetadata`, `HostedStreamPartForUiChunkMapping`, `HostedUiChunkMappingOptions`, `mapHostedStreamPartToChatUiChunks`, `normalizeChatMessageMetadata`, `normalizeChatUiMessageChunk`, `normalizeChatUiMessageStream`, `Suggestion`, `Suggestions`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `veryfront/chat/ag-ui`    | `AgUiRunFinishedMetadata`, `AgUiRuntimeMessage`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `veryfront/conversations` | `ConversationBranchSelection`, `ConversationCallOptions`, `ConversationClientOptions`, `ConversationDetails`, `ConversationMessage`, `ConversationMessagePage`, `ConversationMessagePart`, `ConversationMessageRole`, `ConversationMessageSenderType`, `ConversationMessageStatus`, `ConversationMetadata`, `ConversationPage`, `ConversationPageInfo`, `ConversationPageOf`, `ConversationParticipant`, `ConversationParticipantPage`, `ConversationParticipantRole`, `ConversationParticipantSummary`, `ConversationParticipantType`, `ConversationReadState`, `ConversationSortBy`, `ConversationSortOrder`, `ConversationsProblem`, `ConversationStatus`, `CreateConversationInitialMessageInput`, `CreateConversationInput`, `CreateConversationMessageBranchInput`, `CreateConversationMessageInput`, `CreateConversationParticipantInput`, `ListConversationMessageBranchesParams`, `ListConversationMessagesParams`, `ListConversationsParams`, `UpdateConversationInput`, `UpdateConversationMessageInput`, `UpdateConversationReadStateInput` |
| `veryfront/extensions`    | `composeAbortSignals`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `veryfront/tool`          | `ActsForPeopleAudienceDeclaration`, `ActsForPeopleDeclaration`, `ActsForPeopleReadCapability`, `ActsForPeopleSensitiveCapability`, `ActsForPeopleWriteCapability`, `ActsForPersonCapability`, `ActsForPersonName`, `AudienceScopeReference`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

`veryfront/agent` keeps the names in its
[API reference](docs/api-reference/veryfront/agent.md). Every other name that it
exported served the Veryfront runtime and has no public replacement.

These paths also served the Veryfront runtime and have no public replacement:

- `veryfront/agent/executor-runtime`
- `veryfront/agent/identity`
- `veryfront/agent/managed-broker`
- `veryfront/agent/pause-checkpoint`
- `veryfront/agent/trusted-broker`
- `veryfront/channels/control-plane`
- `veryfront/channels/invoke`
- `veryfront/chat/message-prep`
- `veryfront/events/canonical-v1`
- `veryfront/extensions/compat`
- `veryfront/extensions/dev-ui`
- `veryfront/extensions/dev-ui/protocol`
- `veryfront/extensions/distributed`
- `veryfront/extensions/distributed/agent-memory-support`
- `veryfront/extensions/distributed/cache-support`
- `veryfront/extensions/distributed/rate-limit-support`
- `veryfront/extensions/distributed/routing-invalidation-support`
- `veryfront/extensions/first-party-import`
- `veryfront/extensions/rendering`
- `veryfront/extensions/websocket`
- `veryfront/integrations/diagnostics`
- `veryfront/observability/otlp-setup`
- `veryfront/platform`
- `veryfront/platform/path`
- `veryfront/provider/openai-reasoning`
- `veryfront/provider/shared`
- `veryfront/provider/types`
- `veryfront/provider/veryfront-cloud/cli-context`
- `veryfront/release-assets`
- `veryfront/runtime/managed-recovery-snapshot`
- `veryfront/scaffold`
- `veryfront/server/http-broker`
- `veryfront/server/http-host`
- `veryfront/server/http-resolver`
- `veryfront/server/http-runtime`
- `veryfront/utils`
- `veryfront/utils/logger`
- `veryfront/workflow/discovery`

The same modules exist under `veryfront/internal`, for packages that Veryfront
publishes. That path has no compatibility promise and can change in any release, so
do not import it. If you need something from it, open an issue.

Affected exports

- `.#sanitizeData export-removed`
- `./index.client#sanitizeData export-removed`
- `./integrations#executeRemoteIntegrationTool export-removed`
- `./security#isValidSecurityConfig export-removed`
- `./security#loadSecurityConfig export-removed`
- `./security#sanitizeData export-removed`
- `./security#validatePathSync export-removed`
- `./task#DiscoveredTask export-removed`
- `./task#TaskDiscoveryOptions export-removed`
- `./task#TaskDiscoveryResult export-removed`
- `./task#deriveTaskId export-removed`
- `./task#discoverTasks export-removed`
- `./task#findTaskById export-removed`

#### Conversation categories and the responding agent field removed

Remove `type` from calls to `Conversation.create` and `Conversation.list`.
For a list, use `agentId` or `participantIds` to find conversations by participant.
A supplied category filter now raises a `TypeError` before the request.
For JavaScript callers, create omits the former default `chat` and rejects other
categories to prevent accidental creation of an ordinary chat.

Remove imports of `ConversationType` from `veryfront/conversations` and
`veryfront/agent`. Conversation details no longer include `type` or
`respondingAgentId`. Use `participants` for membership and the message's
`senderType` and `senderId` to identify its author.

If you use `veryfront/api/execution`, stop reading `type` and
`responding_agent_id` on records from `createConversation`, `listConversations`,
`getConversation` and `updateConversation`. Use `conversation.agent?.id` to
identify the displayed agent.

The `veryfront/agent` export `buildHostedChildConversationBody` is removed. It
served the Veryfront runtime and has no public replacement.

Affected exports

- `./conversations#ConversationDetails changed`
- `./conversations#ConversationType export-removed`
- `./conversations#CreateConversationInput changed`
- `./conversations#ListConversationsParams changed`
- `src/api/contract/api.generated#operations changed`

### Added

#### Filter environments by exact name

Pass `query.name` to `listEnvironments` for a case-sensitive match. Existing
calls without a name work as before. Keep the name on each page because several
environments can match.

`veryfront deploy` and connected `veryfront dev` now stop if multiple
environments have the requested name. Rename duplicates before retrying.

Affected exports

- `src/api/contract/api.generated#operations changed`

### Changed

#### a runner process is checked against its memory budget every 50 ms

With workers in runner processes (`WORKER_ISOLATION_PROCESS`), the pool now
compares each runner with `WORKER_MEMORY_BUDGET_BYTES` every 50 ms instead of
every 250 ms. On Linux it reads the runner's resident memory from the system
instead of waiting for the runner's report, which comes once a second. A runner
that allocates quickly is stopped closer to its budget. A runner that is over
the budget only for a moment, which could go unnoticed before, is now stopped
too. The budget itself, its default and the error a request gets are unchanged.

Where the memory cannot be read directly, the runner's reports stay the
measure, and a runner that stops reporting is still replaced. Set
`WORKER_RUNNER_MEMORY_SAMPLE_INTERVAL_MS` to use another interval.

#### Worker claim and lease results include an outcome

When you construct typed SDK responses for `claimAgentWorkerRun`, include
`outcome: "idle"` or `outcome: "claimed"`. For `renewAgentWorkerRunLease`, include
`outcome: "renewed"`, `outcome: "lease_lost"` or `outcome: "run_terminal"`.
The generated types now match the API response contract.

The external worker client returns `null` and clears its stored claim when a
renewal reports lease loss or a terminal run, even if a run is returned. An idle
claim returns `null`. Its public method return types stay unchanged, and responses
from older APIs without `outcome` keep their existing behavior.

Affected exports

- `src/api/contract/api.generated#operations changed`

#### An agent run summary can have no requesting user

`requested_by_user_id` can be `null` for runs started by a schedule or
another agent. Handle this case when reading a run summary.

Affected exports

- `src/api/contract/api.generated#components changed`

#### Recover oversized uploads in the same turn

OpenAI and OpenAI-compatible providers refuse one request that alone is over
their per-minute token limit with a 429, the same status as a rate limit. A
large attachment is the usual cause, and waiting never clears it. Veryfront
reported it as `RATE_LIMITED` and kept sending the attachment inline on every
turn. When the request contains uploaded files, the agent can now make one
smaller request in the same turn using their `<uploaded_files>` references.
It does this before any answer, tool call or usage is committed. Later calls
in the same runtime process use those references too. A measured upload over
half the served model context goes by reference from the first call. The
prompt tells the model to read omitted content with a tool or tell the user
if it cannot access the file. A stream that already retried a transient
failure reports the size refusal and uses references on the next turn.
Inline `data:` and URL-only attachments keep their native parts.

If the refusal persists, the agent reports `REQUEST_TOO_LARGE` (status 413)
and names an attached file as the likely cause. If you match on
`RATE_LIMITED` to retry or to show a wait message, handle `REQUEST_TOO_LARGE`
separately.

## 0.1.1294 - 2026-12-25

### Breaking

#### Removed: `push --no-adopt-pins` and `push --adopt-new-deps`

Both flags selected how a push treated a `package.json` the API had rewritten
with its resolved dependency versions. The API no longer makes that write: it
resolves pins into `veryfront.dependencies.lock` beside the manifest, so there
is no server-authored manifest edit left for a push to adopt or decline. The
flags are gone rather than accepted as no-ops, so a script that still passes one
fails with `Unknown option` instead of silently selecting nothing; drop them
from the invocation. They were also forwarded by `up`, `deploy` and `dev`, and
are removed there too.

A project whose `package.json` the old API already pinned keeps working — an
exact declaration is still honoured and nothing is migrated — but its first push
from this release reports `push-conflict`, because the remote manifest no longer
matches the bytes the last push recorded. Run `veryfront pull` once to take the
pinned manifest, then push.

### Changed

#### the total over runner processes counts a runner's start up to 128 MiB

`WORKER_RUNNER_MEMORY_TOTAL_BYTES` still counts the figure each runner process
reports, but the part of it from before the runner connected now counts up to
128 MiB. A sandboxed runtime reports more there than the host has handed out:
under gVisor's runsc one fresh runner reports 675 MiB while the host counts
386 MiB for its whole container, so about three fresh runners reached a 2 GiB total
and the pool retired idle runners. What a runner takes on after it connected
counts in full. Nothing changes under a runtime that accounts memory as the
host does: a runner's first report there is about 49 MiB, which is under the
limit.

#### a runner process's memory budget bounds what it took on

`WORKER_MEMORY_BUDGET_BYTES` now bounds how far a runner process's resident
memory has grown since the runner connected, instead of the figure it reports.
A runtime decides how it accounts a process's resident memory, and a sandboxed
one charges the runner for its own start-up cost: serving one trivial route,
the same runner image reports 123 MiB under runc and 677 MiB under gVisor's
runsc, and under runsc a runner was over the 512 MiB budget on its very first
report, so every runner was replaced on its first request. The budget is
unchanged for a worker that runs in the host process.
`WORKER_RUNNER_MEMORY_TOTAL_BYTES` has its own entry above.

A runner may now report up to its first report plus the budget, so to keep the
ceiling the reported figure used to have, lower the budget by what a runner
reports when it connects — its first report, which is well below what it
reports at rest.

#### a prompt registers under its declared id

A prompt in `prompts/` that declares an `id` now registers under that id.
Before, discovery ignored it and used the file name in camelCase, so
`prompts/triage-ticket.ts` with `id: "triage-ticket"` registered as
`triageTicket`. Agent starters (`{ type: "prompt", id }`) and MCP
`prompts/list` and `prompts/get` now use the declared id. Update references
that use the old file-name id, or remove the declared `id` to keep the old
name. Prompts scaffolded before this release declare a `snake_case` id
(`triage_ticket`) and now register under it; newly scaffolded prompts declare
the camelCase id their file name derives.

#### the API transport no longer resends an unprotected mutation

The default retry policy of the Veryfront API transport, used by
`VeryfrontApiClient` and the Runs and conversations SDKs, now checks the request
method. A `POST` or `PATCH` without
an `Idempotency-Key` header is sent once after a 5xx, a timeout or a network
failure, because the server may already have applied it. It is still retried
after a 429. `GET`, `HEAD`, `OPTIONS`, `PUT`, `DELETE` and any request with an
`Idempotency-Key` keep their configured retries. To retry a mutation, send an
`Idempotency-Key`, or set `replaySafe: true` on the request when the API
dedupes the replay by design. `VeryfrontApiClient` sets it on its release asset,
asset manifest, dependency resolution, dependency build result and style build
calls (style builds only without `force`), so those keep their retries. A host
`shouldRetry` replaces the default policy and decides for every method.

#### PurgeCSS uses selector parser 7.1.8

The CSS purging extension now uses PurgeCSS 8's in-memory algorithm with exact
selector-parser 7.1.8. Upstream 8's file-glob dependency would reintroduce the
unpatched braces High advisory, so a verified source distribution removes file
and glob handling while preserving the existing raw-input contract. Unsupported
file/config inputs fail explicitly. The MIT license, pinned upstream source and
reversible edits are retained and verified; SBOMs identify the modified source
and its upstream origin.

The extension keeps four color environment keys and removes the obsolete
minimatch key. CPU-information permission is no longer needed. The distribution
version, source digest and selector parser pin determine the CSS cache identity.

#### Typography uses selector parser 7.1.8

The Tailwind extension retains Typography 0.5.19's styles and selector algorithm
in a verified source distribution bound to selector-parser 7.1.8. The upstream npm
package still requires affected 6.0.10, so it is removed from the runtime graph.
All three original module hashes, reversible module-binding edits and MIT license
are retained; SBOMs and cache identity bind the modified source. Eight captured
upstream CSS output hashes remain unchanged. Plugin/config admission and runtime
capabilities are unchanged. Typography's configuration merge also rejects prototype-affecting
keys and copies only own properties, fixing the upstream helper's prototype-pollution
behavior. Invalid configuration throws before producing components.

### Fixed

#### a declared id wins in multi-export files

A tool, agent, eval, workflow, schedule or webhook that declares an `id` now
registers under that id when its file has several exports. Before, discovery
used the export name when the declared id equalled the file name, so
`export const triage = tool({ id: "support", ... })` in `tools/support.ts`
registered as `triage`.

## 0.1.1293 - 2026-12-23

### Changed

#### an app can resolve its agent instead of naming an id

`createAgUiHandler()` without an agent id now resolves the agent the project
exposes: the only agent in `agents/`, the one the request names, or — for a
project that grew a second agent — the first in `agents/` order. An id the app
no longer defines falls back the same way, so a stored conversation started
before a rename keeps answering. An id the app deliberately hides
(`listed: false`) is refused with 404, on the host and through an isolated
project worker alike.

`<Chat>` without an `agentId` now shows the identity of the agent the app
exposes — its name, avatar and prompt suggestions — where before it showed
none. It resolves that identity only when the app exposes exactly one agent,
and the configured chat route confirms that identity through a bodiless agent
check. It sends no resolved id with its requests. A custom route bound to a
different agent, or a legacy route with no identity response, leaves implicit
metadata unset. A chat in a project that
exposes no agent now says so instead of offering a composer whose every
submission answers 404.

The new `useAppAgent()` hook returns the same resolved agent for everything
around the chat, such as the tab title. The `ai-agent` starter uses it: its
page, AG-UI route and title no longer repeat `"assistant"`, so an agent built
with another id keeps a working published chat. An explicit `agentId`, or
`createAgUiHandler("assistant")`, behaves as before.

AG-UI requests may now carry an `agentId`. It is validated as an agent id —
bounded in length, any non-blank value — rather than as a run-id token, so an
agent such as `support.v2` is no longer refused with 400.

## 0.1.1292 - 2026-12-21

### Changed

#### a request too large for the model is `REQUEST_TOO_LARGE`, not `RATE_LIMITED`

OpenAI and OpenAI-compatible providers refuse one request that alone is over
their per-minute token limit with a 429, the same status as a rate limit. A
large attachment is the usual cause, and waiting never clears it. Veryfront
reported it as `RATE_LIMITED` and kept sending the attachment inline on every
turn. It is now the non-retryable `REQUEST_TOO_LARGE` error (status 413), whose
message names the attachment as the likely cause. Uploaded attachments (those
with an upload id) in the refused request are then sent only as their
`<uploaded_files>` reference on later requests. Inline `data:` and URL-only
attachments are still sent inline. If you match on
`RATE_LIMITED` to retry or to show a wait message, handle `REQUEST_TOO_LARGE`
separately.

### Fixed

#### `up` and `deploy` name an environment URL they cannot route to

Run from a sandbox, a container or a CI runner, `veryfront up` and
`veryfront deploy` waited the full readiness timeout and then reported
`network error: connection refused` or `host unreachable`, followed by advice
to check the project in Studio. The usual cause is the opposite: the
environment host resolves to a reserved address (RFC 1918, carrier-grade NAT,
link-local or IPv6 unique-local) that the network running the CLI has no route
to, and sandbox egress commonly blocks those ranges outright. When the probe's
connect attempt reports such a peer address, the failure now names it. A code
that reports no route (`EHOSTUNREACH`, `ENETUNREACH`, a connect timeout) says
to run from a network that can reach that address instead of sending you to
Studio; a refusal or a reset, which a host with nothing listening produces just
as well, adds the range as a possibility after the usual advice. A public peer
address, a loopback address and any host name are left out of the message.

This reads the peer address off the connect error, which the Node runtime
provides: an `npm`- or `npx`-installed CLI. The compiled binary runs on Deno,
whose `fetch` exposes no peer address, and there the message is unchanged.

#### a chat whose agent does not exist says so

`<Chat agentId="…">` rendered an empty thread with a working composer when no
agent could answer it, so a visitor could type into a chat that could not
reply. When agent metadata and the chat route both answer `404` with
`{ "error": "Agent not found" }`, the chat now shows "This chat isn't
available right now." with a disabled composer, offers no attach, edit or
regenerate, and names the agent id in a console warning.

To ask the chat route, `<Chat>` sends it one `POST` with the `x-agent-check`
header and no body. `createAgUiHandler` answers that request before it reads a
body or runs anything: `204` when the route has an agent, `404` when it has
none. A route built from an inline `agent()` therefore keeps working without
metadata. If you wrap the handler, pass this request through.
`useAgentMetadata` reports the runtime's `404` as the `agent-not-found` error
instead of the generic `network-error`.

#### remote MCP tools whose annotations carry a title

A remote MCP server may send a `title` inside a tool's `annotations`, as the
MCP specification allows. Veryfront rejected the server's whole tool list for
it, so an agent run with `veryfront dev` or `veryfront workflow run` could not
call any Veryfront integration tool. The title is now accepted and annotation
keys Veryfront does not know are ignored. A tool whose hints have the wrong
type is left out of the list, and the server's other tools stay available.

## 0.1.1289 - 2026-12-10

### Breaking

#### prompt-reference starters resolve to the prompt

An agent starter that names a project prompt, `{ type: "prompt", id }`, now
shows in `<Chat>` and `GET /api/agents`. The runtime serves it as
`{ type: "prompt", id, title, prompt }`: `title` is the prompt's `mcp.title`,
else its `description`, else the id, and `prompt` is the prompt's
`suggestion`. The runtime never renders the prompt for a starter. A reference
to a missing prompt, to a prompt with a required argument, or to a prompt
without a `suggestion` is left out with a warning that names the agent and the
prompt id. Before, the runtime served the bare reference and `<Chat>` did not
show it.

One malformed suggestion entry no longer drops every suggestion the agent has.
The runtime leaves out only that entry.

A configured starter that sets both an `id` and inline `title` and `prompt`,
`{ type: "prompt", id, title, prompt }`, is malformed and left out. That shape
is only what the runtime serves for a resolved reference. Configure either the
reference or the inline text. The warning for a left-out reference is logged
once per agent, and again only if the reason changes.

`getRuntimeAgentPublicMetadata` from `veryfront/channels/control-plane` now
returns a `Promise`. Await it, and call it inside the request's project context
after project discovery, so the reference resolves against that project's
prompts.

#### refused integration calls in workflow tool steps throw

`runRemoteIntegrationTool` called with a workflow tool step's context now
throws when the call does not return a result: the API refuses it, the
integration answers with a tool error, the call fails after it was sent, or no
Veryfront API token is available. The message names the integration, the tool,
and a reason built only from the HTTP status or a validated error slug, for
example `Salesforce refused list_cases for this workflow run: the API answered
403`, so the step and the run fail. The slug comes from the API's own error
response or a tool error's validated `_meta.condition`, never from the
provider's tool error content. Provider and API error text is never put in
the message, because it is stored in run state. When the integration is not connected, the message says to
connect it in Veryfront Studio; the single-use connect URL is never put in the
error. A refused call is never retried by the step retry policy, because the
request was already sent and the tool may have run. The error's `status` is the
API's HTTP status, or a tool error's validated `_meta.condition` status, when
that status is not transient (408, 425, 429, 500, 502, 503, 504); otherwise it
is 401 for a connect refusal and 422 for any other, and the message of a
transient HTTP failure names the status. A call that fails after it was sent
(for example a reset connection or a broken response, or the step timing out
while it waits) gets status 422. A call
that fails before it is sent (for example a DNS failure) throws its original
error, so the step retry policy may retry it. When the token is missing, the
message names the credential that owns the call: the run's project credential,
the request that started the run, or `VERYFRONT_API_KEY` and `veryfront login`
for a local run. To retry
such a call, set the step's
`retry.retryIf`. Before, the call returned
an error object and the run completed with nothing done. Agent tool calls still
return the error object. A local
`veryfront workflow run` now authenticates these calls with
`VERYFRONT_API_KEY` or the `veryfront login` token.

### Changed

#### API route builds run in workers with a per-project budget

Veryfront now validates an API route's modules in a worker, so a large route no
longer pauses other requests on the same server. Each project runs at most two
route builds at a time, and each build has a 60-second budget. A build that
exceeds its budget, or arrives when 32 builds of the same project are already
queued, gets a `503` with `Retry-After`. A route that loaded before still loads
the same way.

#### agents that omit a model use openai/gpt-5.4-mini

An agent that sets no `model` now runs `openai/gpt-5.4-mini`. `"auto"` does the
same when you use your own OpenAI key. Before, that default was
`openai/gpt-5-nano`. OpenAI shuts `gpt-5-nano` down on December 11, 2026. Cost,
latency, and output can differ from `gpt-5-nano`.

To keep a specific model, set `model` on the agent. `model: "gpt-5-nano"` and
`model: "openai/gpt-5-nano"` still name `openai/gpt-5-nano`. After the shutdown,
OpenAI rejects that id.

#### the agent service refuses the run cancellation bearer outside the cancel route

`createAgentServiceAuth` no longer authenticates a token whose `tokenUse` is
`projectless_run_cancellation` in `verifyJwt` or `authenticateRequest`. Both
answer `UNAUTHENTICATED`. The run cancellation route still admits it, and
`verifyRunCancellationToken` decides for the exact run. Session tokens and
service-account tokens are unaffected.

If you build your own route set, pass the route's request to
`authenticateRequest` unchanged. A wrapper that builds a new `Request`, or that
calls `verifyJwt` on the extracted token, answers 401 to this bearer on
`DELETE /api/runs/:runId`.

### Fixed

#### isolated API routes serve agents by id

With `WORKER_ISOLATION_API=1`, a route such as `createAgUiHandler("assistant")`
answered `404` because the project worker has no agent registry. The worker now
hands the request to the host, which runs the project's agent and streams the
response. Before you enable API isolation, check routes that pass
`beforeStream`, `onComplete` or `runtimeRestrictions`, accept injected tools
with a `sessionManager`, or build a `context` that is not plain data. An
isolated route answers `501` (or `500` for such a `context`) for those.

## 0.1.1282 - 2026-10-19

### Breaking

#### unsupported file parts fail before inference

File parts that a provider transport cannot send now throw a `TypeError` that
names the file and MIME type, before any provider request. Before, they were
dropped silently and the model answered without the file. This affects
non-image files on Chat Completions transports, non-image and non-PDF files on
Anthropic, remote non-image URLs on Google, document URLs that are not
`http` or `https` on OpenAI Responses and Anthropic, and image URLs that are not
`data:`, `http`, or `https` on every provider. Audio and video files on
OpenAI Responses fail the same way. An inline `data:` part must be
`data:<mime>[;<param>=<value>];base64,<payload>` with the part's MIME type, or
it fails before inference on every provider. MIME types compare
case-insensitively, and `image/jpg` matches `image/jpeg`. Errors show an invalid
MIME type as `invalid media type`. Inline files on OpenAI Responses must be a
PDF, text, code, JSON, XML, or office document, and inline files on Google must
be an image, audio, video, PDF, text, code, JSON, or XML file. Other inline
types, such as `application/zip`, fail before inference.

OpenAI Responses requests carry only the base name of a file part's filename,
so a stored or hand-built part with a local path does not send that path. A
filename without an extension gets one from the MIME type.

Chat and agent message preparation keeps inline `data:` file parts in user
messages for the provider instead of rewriting unsupported types into
`<uploaded_files>` text that carried the whole data URL. It normalizes their MIME
type as before, for example a `.ts` file to `text/plain`, and rewrites a base64
data URL to match. Inline files in other roles, which runtimes do not send, are
annotated without their data URL. Uploaded `https` files are annotated as before.

OpenAI and Veryfront Cloud OpenAI models on the default `auto` transport now
send a request that carries a non-image file to the Responses API, as they
already did for hosted tools, so those requests keep working. Mistral and
custom OpenAI-compatible base URLs do not move a request to Responses for a
file, so Chat Completions rejects it. This includes an `OpenAIProvider` model
created directly with a `baseURL` that is not on `api.openai.com`, such as a
proxy or gateway. Reasoning models and hosted tools still use Responses there.
OpenAI Responses sends inline `data:` files as `file_data`, Anthropic sends PDFs as `document` blocks, and Google sends inline
files as `inlineData`. Use `fileFromBytes` from `veryfront/llm` to build inline
file parts from local bytes.

The check applies to every message in the prompt, including stored chat
history. A conversation that already holds a document attachment now fails on a
transport that cannot read it, instead of continuing without the file. To
recover, set `openAITransport: "responses"` for an OpenAI model pinned to Chat
Completions or served by a compatible server that implements Responses, switch to a document-capable provider, or remove the file parts
from the history before the next turn.

### Added

#### attachment budgets with explicit omissions

`planFileParts` from `veryfront/llm` applies per-file, total, and count byte
budgets to local files in input order without throwing for file data. It returns
the file parts to send, each omitted file with a reason (`invalid_metadata`,
`invalid_content`, `over_file_limit`, `over_count_limit`, or
`over_total_budget`), and `complete`. A PDF (by `application/pdf` MIME type or
`.pdf` filename) without a `%PDF-` header is omitted as `invalid_content`. A path or padded filename
is omitted as `invalid_metadata`, and omitted entries report only a base name. Budgets count raw bytes and do
not infer page or context limits.

## 0.1.1277 - 2026-10-16

### Changed

#### managed knowledge embeddings use the registered Gemini model

Managed knowledge indexing defaults to `google/gemini-embedding-001` with 3072
dimensions. Retrieval carries the query model identity so compatible API ranking
keeps embeddings from different models separate. Deploy with the matching API
model policy and query isolation changes.

### Fixed

#### native push preserves referenced OKF assets

`veryfront push` includes text assets explicitly referenced by OKF frontmatter,
including SQL, Python, CSV, notebooks and extensionless executors. Push and pull
share bundle-root reference rules. Ignore rules and path safety still apply;
unreferenced files with unsupported extensions remain outside sync.

## 0.1.1272 - 2026-10-11

### Breaking

#### bare UUID run ids are reserved for control-plane runs

`WorkflowClient.start()` and `WorkflowExecutor.start()` now also throw
`INVALID_ARGUMENT` when you pass a caller-chosen `runId` that is a bare UUID.
The control plane identifies a run by its UUID, so that shape is reserved the
same way as `run_<uuid>`.

- If you choose your own run ids as bare UUIDs, add a prefix before you
  upgrade. Generated run ids are unaffected.

## 0.1.1271 - 2026-10-11

### Breaking

#### sandbox callers use the canonical workspace API

The `veryfront/sandbox` SDK requires the canonical `/sandboxes` API deployment.
Upgrade veryfront-api before publishing this SDK, then migrate veryfront-studio
and other consumers. See the [sandbox migration guide](docs/guides/sandbox.md#migrate-from-the-previous-sandbox-sdk)
for removed methods and types, option changes and workspace cleanup semantics.
The removed names have no compatibility aliases. Keep API transition routes
until all consumers and runtime images have migrated.

### Changed

#### PurgeCSS uses a verified in-memory distribution and patched parser

The CSS purging extension now uses PurgeCSS 8's in-memory algorithm with exact
selector-parser 7.1.6. Upstream 8's file-glob dependency would reintroduce the
unpatched braces High advisory, so a verified source distribution removes file
and glob handling while preserving the existing raw-input contract. Unsupported
file/config inputs fail explicitly. The MIT license, pinned upstream source and
reversible edits are retained and verified; SBOMs identify the modified source
and its upstream origin.

The extension keeps four color environment keys and removes the obsolete
minimatch key. CPU-information permission is no longer needed. The distribution
version and source digest change the CSS cache identity.

#### Typography uses the patched selector parser

The Tailwind extension retains Typography 0.5.19's styles and selector algorithm
in a verified source distribution bound to selector-parser 7.1.6. The upstream npm
package still requires affected 6.0.10, so it is removed from the runtime graph.
All three original module hashes, reversible module-binding edits and MIT license
are retained; SBOMs and cache identity bind the modified source. Eight captured
upstream CSS output hashes remain unchanged. Plugin/config admission and runtime
capabilities are unchanged. Typography's configuration merge also rejects prototype-affecting
keys and copies only own properties, fixing the upstream helper's prototype-pollution
behavior. Invalid configuration throws before producing components.

#### a malformed provider stream reports `PROVIDER_STREAM_PROTOCOL_ERROR`

When a provider answers with a successful status but its response stream breaks
the provider's event protocol, the run now fails with the curated code
`PROVIDER_STREAM_PROTOCOL_ERROR` and the message "The model provider returned a
response stream that does not follow its protocol." It previously surfaced as
the generic "Provider stream failed" with no code. This applies to the OpenAI
Responses, OpenAI-compatible Chat Completions, Anthropic, and Google stream
parsers. Custom provider extensions can throw the new exported
`ProviderStreamProtocolError` (a `ProviderRequestError` subclass) for the same
case.

The failure stays terminal and not retryable. As a known terminal error,
hosted child runs, including durable child forks, no longer retry it the way
they retry an unknown provider stream failure. Run the agent again, or choose a
different model.

## 0.1.1270 - 2026-10-08

### Breaking

#### run creation can return a compact receipt

`CreateRunResponse.run` is now a full `Run` or a compact `{ run_id, status }`
receipt. The API can accept a run without returning its complete resource.
Use `result.run.run_id` and `result.run.status` in either variant. Narrow with
`"output" in result.run` before accessing full-run fields such as `output`,
or use `runs.get(result.run.run_id)` to read the current resource. Do not
assume every creation response includes those fields.

#### init project names and options are validated

Project names passed to `veryfront init`, provided by its wizard, or set in its
config must use lowercase letters, numbers, dots, and hyphens. Names such as
`MyApp` and `my_app` now fail with `INVALID_ARGUMENT`. Rename affected projects
before you upgrade.

The `init`, `dev`, `doctor`, `routes`, and `schema` commands now reject unknown
options. Remove misspelled or unsupported flags from your scripts.

#### `run_<uuid>` run ids are reserved for control-plane runs

`WorkflowClient.start()` and `WorkflowExecutor.start()` now throw
`INVALID_ARGUMENT` when you pass a caller-chosen `runId` shaped like
`run_<uuid>`. That shape is reserved for runs the control plane owns, whose
approvals and cancellation go through `POST /runs/{run_id}/resume` and
`POST /runs/{run_id}/cancel`. The runtime approval route answers 409 for these
runs and the runtime cancel route points to the canonical cancel.

- If you choose your own run ids in the `run_<uuid>` shape, switch to another
  prefix before you upgrade. Generated run ids are unaffected.

### Added

#### workflows can wait on independently durable child runs

`waitForRuns(nodeId, { runIds })` pauses a workflow until every listed run is
terminal. The runtime reports each child through `waiting_on` with
`correlation.kind: "workflow_node"` and the wait node ID, then continues the
same workflow run when the control plane dispatches its child-run resume.
Resolved run IDs are checkpointed once, and one node accepts 1 to 1000 IDs.

### Changed

#### init and routes JSON use a single result envelope

`veryfront init --json` runs without prompts and returns one JSON envelope,
including when you combine it with `--deploy`. A deployment failure exits with
code 1 and retains the created project in `error.context.localProject`.
`veryfront routes --json` returns pages and APIs under `data`. Update scripts
that read these commands' previous output.

#### a run waiting on a delegated child reads `waiting_reason: "child_run"`

A run parked on `invoke_agent` now reports `waiting_reason: "child_run"` instead
of `"tool"`, and the new `waiting_on` field lists the run it waits on with the
tool call that started it:
`[{ kind: "run", run_id, correlation: { kind: "tool_call", id } }]`. Several
entries mean the run waits for all of them. `Run.waiting_on` is null for every
other wait and absent from APIs that predate it.

- The reason is an additive value. If your code matches `waiting_reason`
  exhaustively, handle `"child_run"` before you upgrade the API you talk to.
- Runs that waited before this change keep their stored reason and read
  `waiting_on: null`; they are not backfilled.
- A child adopted through `task_id` is not listed: only the parent that spawned
  a child waits on it, and only that parent's cancel cancels it.

## 0.1.1269 - 2026-09-29

### Breaking

#### the bundled Veryfront Cloud model list is removed

The Veryfront Cloud catalog facts this package bundled now come only from the
served model catalog (`GET <api>/ai/models`): the model list, the short aliases
`resolveVeryfrontCloudModelId()` resolves, default thinking budgets, per-model
transports and Chat Completions capability flags, adaptive thinking, and which
providers the platform serves. Protocol rules stay in this package, as do the
retired-model guard, the fixed agent model aliases and the per-model output
token limits.

- `VERYFRONT_CLOUD_CHAT_MODELS`, `findVeryfrontCloudModel`,
  `findVeryfrontCloudModelByModelId`, `groupVeryfrontCloudModelsByProvider` and
  the `VeryfrontCloudChatModel` type are removed from `veryfront/provider`. To
  list models, call `GET <api>/ai/models` with your Veryfront Cloud
  credentials. To resolve a short alias, call
  `loadVeryfrontCloudModelCatalog()` and then `resolveVeryfrontCloudModelId()`.
- Until a catalog has loaded for the credentials in use, including while every
  load so far has failed, models use protocol defaults:
  - `resolveVeryfrontCloudModelId()` resolves no short alias such as `opus`,
    `sonnet` or `haiku` and throws `Unknown model alias`. A provider-qualified
    ID such as `anthropic/claude-sonnet-4-6` works. An agent's `model` keeps
    resolving the fixed agent aliases, such as `sonnet` or `gpt-5.5`.
  - No model has a default thinking budget or a transport declared by the
    catalog. `openai`, `anthropic` and `google` (also spelled
    `google-ai-studio`) speak their own protocol natively, and every other
    provider uses Chat Completions on the OpenAI protocol.
  - An `openai` model whose ID names an OpenAI reasoning family (`o1`, `o3`,
    `o4`, `gpt-5` and `gpt-5.2` or later GPT-5 versions, but not `gpt-5-chat`
    or `gpt-5.1`) uses the Responses operation. Any other `openai` model,
    including `gpt-6-*`, uses Chat Completions until a request carries a hosted
    tool, which moves that request to Responses.
  - An agent model `<provider>/<model>` with any well-formed provider routes
    through Veryfront Cloud when Veryfront Cloud credentials are present and no
    credential of your own applies.
  - No model is refused for being unlisted, including Mistral models.
- Once a catalog has loaded:
  - An agent model whose provider this package cannot call directly (anything
    but `openai`, `anthropic`, `google`, `google-ai-studio` and `mistral`)
    routes through Veryfront Cloud only if the catalog serves that provider or
    lists the model.
  - A Mistral model is refused only while the catalog is less than five minutes
    old and does not list it. If a later refresh fails, the last loaded catalog
    stays in use, and it refuses nothing once it is older than that.
- A provider your application registered with `registerModelProvider()` keeps
  your runtime, before and after a catalog loads, whatever credentials are
  present. This includes `openai`, `anthropic`, `google` and `mistral`, which
  previously routed through Veryfront Cloud when Veryfront Cloud credentials
  were present and no vendor key was set. A `google-ai-studio/*` ID uses a
  `google-ai-studio` registration, or else a `google` one. An omitted or
  `auto` model and an explicit `veryfront-cloud/*` ID still use Veryfront
  Cloud.
- `openai/gpt-5.4-nano`, `google/gemini-3.1-pro-preview` (under either Google
  spelling) and `mistral/mistral-large-2512` are always refused through
  Veryfront Cloud, with or without a catalog, because the gateway has retired
  them. They stay available with the vendor's own API key.
- Adaptive Anthropic thinking applies only to a model the catalog serves with
  adaptive reasoning. `anthropic/claude-opus-4-7`, which the catalog no longer
  lists, already received the budget-based `thinking` option for a
  `budgetTokens` value once a catalog had loaded, and now receives it before
  one loads too. Use `anthropic/claude-opus-4-8` for adaptive thinking.
- `deno task generate:model-catalog` and `generate:model-catalog:check` are
  removed.

Ensure `loadVeryfrontCloudModelCatalog()` succeeds with the credentials your
deployment uses before you upgrade if you rely on catalog short aliases,
thinking defaults or per-model transports.

### Changed

#### Catalog fallback after removing the bundled model list

`veryfront-cloud/*` models now read their facts from the model catalog your
Veryfront API serves at `<api>/ai/models`, instead of from a table shipped in
this package. The facts are the wire protocol, whether the Responses operation
is served, the default thinking budget, the two chat completions capability
flags, short model aliases such as `opus`, and the default model. For the
models this package listed, the served facts are the same, so requests are
unchanged.

- Model construction stays synchronous and makes no network call. The catalog
  loads on the first async step of a model (`prepare`, `doGenerate` or
  `doStream`), with the same credentials and project as inference, and is
  cached for five minutes per API, project and credential.
- Until the catalog has loaded for the credentials in use, and whenever it
  cannot be loaded, models use protocol defaults (see "the bundled Veryfront
  Cloud model list is removed" above). A model whose first load failed tries
  again on a later call.
- A model keeps the facts it settled with for its lifetime. A catalog refreshed
  later applies to models constructed after the refresh.
- Agents resolve a short alias or a provider the platform added after this
  release through Veryfront Cloud once the catalog has loaded, after the
  built-in aliases, so a bare vendor model name keeps its meaning for your own
  provider key.
- A model the catalog does not list is refused only against a catalog loaded
  within the last five minutes. A model enabled since the catalog was cached
  is not refused; the catalog is refreshed first.
- `loadVeryfrontCloudModelCatalog()` loads the catalog for the Veryfront Cloud
  credentials in effect, so synchronous helpers such as
  `resolveVeryfrontCloudModelId("opus")` and
  `resolveVeryfrontCloudModelThinking()` read served facts, including models
  the platform added after this release.
- `resolveVeryfrontCloudDefaultModelId()` returns the default model the
  catalog names, or the built-in default before it loads.
  `VeryfrontCloudModelId` types a model ID as `<provider>/<model>`.
- `VERYFRONT_CLOUD_CHAT_MODELS`, `findVeryfrontCloudModel`,
  `findVeryfrontCloudModelByModelId` and `groupVeryfrontCloudModelsByProvider`
  were deprecated here and are now removed (see "the bundled Veryfront Cloud
  model list is removed" above).

## 0.1.1267 - 2026-09-29

### Breaking

#### `VERYFRONT_CLOUD_GATEWAY_ROUTES` is removed

`veryfront-cloud/*` models always call the vendor-neutral endpoints:
`<api>/ai/v1` for the OpenAI and Anthropic protocols and `<api>/ai/v1beta` for
Google. `VERYFRONT_CLOUD_GATEWAY_ROUTES=vendor` no longer restores the
per-provider routes, and the variable is ignored. The API announced those
routes with a `Sunset: 2026-12-31` deprecation contract. API deployments that
have removed the vendor-scoped inference paths return `410 Gone` and name the
neutral replacement. This SDK no longer selects them even while an API
deployment is still serving the deprecation window. A provider other than
Google served on the Google surface now fails with `NOT_SUPPORTED` instead of
calling a per-provider route. Remove the variable from your environment.

### Changed

#### Anthropic messages use the shared API path

`veryfront-cloud/*` models now send requests under `<api>/ai/v1`: models that
speak the OpenAI protocol use `/chat/completions` or `/responses`, and models
that speak the Anthropic protocol use `/messages`. The request body names the model as
`<provider>/<model>`. Google models keep their existing route. Authentication,
project and billing headers are unchanged, and platform refusals such as
insufficient credits or a missing project are reported as before.

### Fixed

#### preview rendering recovers from a source snapshot change

When your preview source changes during rendering, eligible document requests
now reach the runtime's existing one-replay recovery rule. Repeated source
changes still return `503`, and requests that have started project middleware
are not replayed.

## 0.1.1266 - 2026-09-28

### Breaking

#### eval cost budgets and gateway usage are measured in credits

`metrics.ops.cost` takes `maxCredits` and reads the gateway `costCredits` of a
record; its evidence carries `costCredits` and `maxCredits`, and the Markdown
eval report's examples table drops its `Billed USD` column. `maxUsd` is
removed: `metrics.ops.cost({ maxUsd })` throws at construction and names
`maxCredits`. Gateway usage envelopes and AG-UI run metadata contribute
`costCredits` only: `cost_usd`, `provider_*_cost_usd`, `veryfront_*_charge_usd`
and `veryfront_billed_usd` are no longer copied into runtime or eval usage, and
eval billing finalization parses `charged_credits`, `target_credits` and
`adjustment_credits` without requiring the USD keys the API stops sending.

## 0.1.1265 - 2026-09-28

### Changed

#### API handlers that cannot be parsed are rejected

Veryfront validates every API handler module with its parser
(`@veryfront/ext-parser-babel`, a dependency of the `veryfront` package). A
module that parses under neither the TypeScript nor the TSX grammar is now
rejected with "Veryfront could not parse this module as TypeScript or
JavaScript", and a missing parser extension is reported as a broken install.
Previously such a module was validated by a textual scan of its source, which
could accept a handler that later failed to build or run. Handlers written in
the syntax the parser supports are unaffected.

#### Veryfront Cloud model facts come from the served model catalog

`veryfront-cloud/*` models now read their facts from the model catalog your
Veryfront API serves at `<api>/ai/models`, instead of from a table shipped in
this package. The facts are the wire protocol, whether the Responses operation
is served, the default thinking budget, the two chat completions capability
flags, short model aliases such as `opus`, and the default model. For the
models this package listed, the served facts are the same, so requests are
unchanged.

- Model construction stays synchronous and makes no network call. The catalog
  loads on the first async step of a model (`prepare`, `doGenerate` or
  `doStream`), with the same credentials and project as inference, and is
  cached for five minutes per API, project and credential.
- Until the catalog has loaded for the credentials in use, and whenever it
  cannot be loaded, the facts shipped with this package apply, as in the
  previous release. A model whose first load failed tries again on a later
  call.
- A model keeps the facts it settled with for its lifetime. A catalog refreshed
  later applies to models constructed after the refresh.
- Agents resolve a short alias or a provider the platform added after this
  release through Veryfront Cloud once the catalog has loaded, after the
  built-in aliases, so a bare vendor model name keeps its meaning for your own
  provider key.
- A model the catalog does not list is refused only against a catalog loaded
  within the last five minutes, or the shipped list before any has loaded. A
  model enabled since the catalog was cached is not refused; the catalog is
  refreshed first.
- `loadVeryfrontCloudModelCatalog()` loads the catalog for the Veryfront Cloud
  credentials in effect, so synchronous helpers such as
  `resolveVeryfrontCloudModelId("opus")` and
  `resolveVeryfrontCloudModelThinking()` read served facts, including models
  the platform added after this release.
- `resolveVeryfrontCloudDefaultModelId()` returns the default model the
  catalog names, or the built-in default before it loads.
  `VeryfrontCloudModelId` types a model ID as `<provider>/<model>`.
- `VERYFRONT_CLOUD_CHAT_MODELS`, `findVeryfrontCloudModel`,
  `findVeryfrontCloudModelByModelId` and `groupVeryfrontCloudModelsByProvider`
  are deprecated. They still return the list shipped with this package, and a
  later release removes them.

## 0.1.1264 - 2026-09-27

### Changed

#### Veryfront Cloud models call the vendor-neutral endpoints

`veryfront-cloud/*` models that speak the OpenAI protocol now send requests to
`<api>/ai/v1`, and models that speak the Anthropic protocol send them to
`<api>/ai/anthropic/v1`. The request body names the model as
`<provider>/<model>`. Google models keep their existing route. Authentication,
project and billing headers are unchanged, and platform refusals such as
insufficient credits or a missing project are reported as before.

To keep the previous per-provider routes and request bodies for one release,
set `VERYFRONT_CLOUD_GATEWAY_ROUTES=vendor` in the environment. The opt-out is
temporary and a later release removes it.

### Fixed

#### streamed Gemini tool continuations retain thought signatures

Google tool turns now wait for the provider's final stream metadata under the
normal idle deadline. They no longer end after the short local tool handoff
grace period, which could discard signatures and fail the next model request.
A committed tool whose required provider finish never arrives fails as a
provider stream error instead of continuing with incomplete replay data.
Normal Google completion (`STOP` or `[DONE]` without a finish reason) now
preserves local tool handoff, including when text precedes the function call.
Explicit provider limit and filter reasons remain unchanged.
For finish-required streams in the active lifecycle, a completed turn containing
only unavailable tool calls now permits the same recovery turn as the legacy lifecycle. Rejected tools are
not executed, and malformed or empty handoff requests still fail.

## 0.1.1262 - 2026-09-22

### Breaking

#### push, up, deploy, and pull respect Git ignore rules

`veryfront push`, `up`, `deploy`, and `pull` now skip untracked files that Git
ignores, whether the rule comes from a `.gitignore` at any level,
`.git/info/exclude`, or `core.excludesFile`. Previously only the built-in
defaults and `.vfignore` applied, so local-only files such as tooling scratch
directories were uploaded. Remote paths Git ignores are treated like paths
`.vfignore` ignores even when no local copy exists: pull does not write them and
`push --prune` does not delete them. Pull into a directory that does not exist
yet applies the enclosing repository's rules, and files inside a checked-out
submodule or another nested Git repository follow that repository's own rules.
Tracked files are never skipped by a Git ignore rule, and a directory outside
Git behaves as before.

A supported file that Git ignores and earlier versions uploaded, such as
generated source, is now skipped. To keep uploading it, re-include it in
`.vfignore` with a `!` rule, for example `!dist` or `!generated/data.json`; the
rule also reaches a file inside a directory Git ignores as a whole. The first
`veryfront up` or `deploy` after upgrading re-pushes a project whose uploaded
file set changes. Remote copies of newly ignored paths are preserved, not
pruned; delete them in Studio if they should go.

Git ignore rules are read when a command scans the project, so a rule changed
during a push or pull applies from the next run. Nested Git repositories other
than checked-out submodules and repositories created inside the project are a
known limitation: a nested repository inside a directory the enclosing
repository ignores stays ignored, and other layouts may not follow the nested
repository's rules. Use `.vfignore` for exact control there. See
[Git ignore limitations](./docs/guides/deploy-from-ci.md#git-ignore-limitations).

If the enclosing repository ignores the project directory itself, Git ignore
rules are not applied for that project and the CLI prints a warning; with
`--json` it emits a `warning` line with code `git-ignore-rules-not-applied`. The
defaults and `.vfignore` still apply.

`.context` is now ignored by default, and a `.vfignore` negation can re-include
it.

If Git fails while reading ignore rules inside a repository, push (and so `up`
and `deploy`) stops with an error instead of uploading files the checkout
ignores. Pull stops the same way. Fix the Git error, then run the command
again.

### Added

#### `veryfront eval` progress and `--record-timeout`

`veryfront eval` now shows which eval and case is running, finished cases, and
elapsed time while cases run, and prints a notice when a model request is
retried. `--record-timeout <seconds>` fails a case that runs too long,
including its metrics and checks, with the `eval-record-timeout` error (default
600). While the limit is active, a stalled model stream can no longer hold the
run open; `--record-timeout 0` disables it and restores the previous unbounded
wait. The failed case keeps its target output, trace, and usage.

`runEval()` from `veryfront/eval` accepts matching `recordTimeoutMs` and
`onProgress` options. Target adapters, `evalTool` input mappers, mock tool
resolvers, metric `evaluate()` contexts, check contexts, and LLM judge inputs
receive a `signal` that aborts at the record deadline, and the built-in LLM
judges pass it to the model request. With `LOG_LEVEL=DEBUG`, provider requests log their start,
status, duration, and retries.

### Changed

#### model IDs naming a provider this package does not list now route through Veryfront Cloud

`resolveVeryfrontCloudGatewayModelId` and its alias
`resolveHostedVeryfrontCloudModelId` now add the `veryfront-cloud/` prefix to
any model ID whose provider segment is well formed, not only to the provider
names this package lists. Every ID that routed before routes the same way. A
well-formed ID that previously came back unchanged, and so resolved through the
local provider registry, now resolves through Veryfront Cloud. One exception is
unchanged: a `mistral/` ID this package does not support still comes back
without the prefix.

This needs your decision if you call either function on IDs that are not meant
for Veryfront Cloud. Both are prefix helpers for a run that has already chosen
this backend, not a test for whether an ID belongs to it. Call them only after
that choice is made. A provider segment with a typo is also accepted and fails
at the gateway rather than locally, because nothing in this package knows which
providers the platform serves.

A provider that speaks only the OpenAI chat completions wire format now keeps
to that surface on every path. A request that carries a hosted tool fails
before it is sent, with a message naming the provider's surface as the reason.
Such a request previously went to the responses endpoint on that provider's
gateway path, which a chat-only surface does not serve, so it failed at the
gateway instead. Reasoning-style model IDs on those providers stay on chat
completions for the same reason.

#### a stalled provider stream now fails after 120 seconds instead of hanging

Once response headers arrived, a provider response body had no deadline at
all. A model stream that went silent mid-response blocked its caller until the
caller cancelled.

Streamed callers were already covered by a watchdog above this layer:
`veryfront dev` chat and everything else that streams through the agent
runtime stop at 60 seconds before the first output part and 15 seconds after
it, hosted child forks stop at 45 seconds, and hosted chat runs carry their
own idle and 300-second tool-running windows. `veryfront eval` gained
`--record-timeout` in #4508.

What had no bound was the non-streaming drain. `agent.generate` collects a
result by looping over a stream with no timer of its own, and every Veryfront
Cloud gateway model routes generate through `doStream`, so a stalled gateway
response hung `agent.generate` and any library embedder on that path
indefinitely.

`requestStream` now arms a deadline around each wait for the next body chunk.
If nothing arrives for `DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT_MS` (120 seconds)
the request is aborted, the connection is released, and the stream rejects with
a retryable `ProviderRequestError` reading "request timed out after Nms waiting
for the next stream chunk". The deadline is re-armed on every chunk, so it
bounds provider silence rather than total response length. It counts bytes on
the wire, not semantic parts, and it disarms on any bytes the body yields, so
a keepalive, an SSE comment line or a progress event re-arms it whether or not
the extension decodes that event. That is what keeps it from firing while a
provider-executed tool (web search, web fetch, code execution, the MCP
connector) runs with the response held open. Two transports make this
explicit: Anthropic sends SSE `ping` frames, and the Veryfront Cloud gateway
sends a keepalive every 15 seconds. A directly-configured OpenAI or Google
model publishes no keepalive interval that Veryfront relies on, so if you run
one that can hold a response open silently for longer than the default, raise
the setting below.

This needs your decision if you depend on the old behaviour: a caller that
previously blocked indefinitely on a dead stream now sees a rejection. That is
the point -- `agent.generate` had no watchdog of its own, so a stalled gateway
response was indistinguishable from a slow one.

Set `VERYFRONT_PROVIDER_STREAM_IDLE_TIMEOUT_MS` to widen the window, or to `0`
to disable it and restore an unbounded body, which only a deployment running
its own idle watchdog should do. It is read from the host environment for every
provider stream request, so it covers `veryfront dev` chat, hosted agent runs
and library use of `agent.generate` / `agent.stream` without code changes; a
value that is not an integer in range is ignored with a warning and the default
applies. The warning names the variable and the accepted range but never the
rejected value, because `.env` expansion can substitute a host secret into it.
Set it in the host environment, not in a project `.env` file: this is an
operator safety bound, so a value that `loadEnv` copied out of a project `.env`
is ignored and the host's own setting stands. Custom provider extensions can also pass `idleTimeoutMs` per request
to `requestStream`, which takes precedence over the environment.

#### a response cut at the output token limit reports `PROVIDER_OUTPUT_TRUNCATED`

An Anthropic response that stops at the output token limit part way through a
tool call now fails with the new curated code `PROVIDER_OUTPUT_TRUNCATED` and
the message "The model stopped at its output token limit before it finished
the response." It previously surfaced as a malformed provider stream, and on
agents that use provider replay checkpoints it surfaced as "Provider replay
turn failed before its boundary", neither of which named the real cause.

The failure is terminal, not retryable: the same request and the same output
token budget truncate again. Raise the model output token limit, or ask for a
shorter response. This is a deliberate retry-semantics change and needs your
decision if you depend on the old behaviour: `PROVIDER_OUTPUT_TRUNCATED` joins
the curated provider failure codes, so it is classified as a known terminal
error and hosted child runs -- including durable child forks -- stop retrying
it, where a truncation previously landed in the unknown, retryable
`PROVIDER_STREAM_ERROR` bucket. A retry above temperature 0 could occasionally have produced a shorter
tool input and succeeded; that accidental recovery is gone, in exchange for a
named failure instead of a retry loop against a budget that cannot fit the
response. The incomplete tool call is also dropped rather than replayed, so no
partial tool input reaches a tool, and no later tool call from the same
truncated turn is dispatched.

A replay checkpoint boundary that fails now reports the provider failure the
stream reports instead of a fixed message. Anything that matched on the literal
string "Provider replay turn failed before its boundary" must match on the run
error code instead. That string remains only as the neutral fallback for a turn
that ends with no reported cause, such as a client cancellation, and a failure
to persist a durable run event now reports
`DURABLE_RUN_EVENT_PERSISTENCE_FAILED` rather than a provider failure.

#### `veryfront up` pushes committed work again

`veryfront up` now pushes the local source to main whenever the checkout no
longer matches the last push to the same project and branch on the same
control plane, including commits made after that push. It previously refused
with "The latest push came from a different commit. Run veryfront push again."
and left the preview on the older upload until you ran `veryfront push`
yourself. A push receipt for another project, branch, or control plane is
still refused, and so is a receipt written by a CLI older than 0.1.1258, which
did not record the pushed paths. Run `veryfront push` once to replace such a
receipt.

`veryfront deploy` is unchanged. It still refuses a stale push receipt instead
of uploading committed work, so run `veryfront push` before promoting new
commits.

#### `runEval()` handles authorization and egress refusals

It also rejects with `eval-model-unauthorized` when the Veryfront Cloud gateway
returns HTTP 401 for the credential, and with `eval-model-project-access-denied`
when it returns HTTP 403 for the linked project. A 401 or 403 from a
third-party provider, or from an agent service used through
`createAgentServiceEvalAdapter`, still fails only the affected record.

It rejects with `eval-model-egress-blocked` when the host egress policy blocks a
model gateway request to the configured Veryfront API because its host resolves
to a private network address. The error points to the
`VERYFRONT_HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS` setting that allows a trusted
private API, without naming the private host. A block of any other request, such as a local provider or a tool or
custom metric endpoint, still fails only the affected record. A refusal thrown by an
eval `check` now stops the eval too.

## 0.1.1259 - 2026-09-16

### Deprecated

#### the `event` key on conversation-scoped run event rows

The Veryfront API now serves every run event row keyed `payload`, on the
conversation-scoped events route, GraphQL `agentRunEvents`, and the MCP
`get_agent_run_events` tool as well as the run-scoped route and the SSE
streams. `getConversationTypedRunEventRowSchema` from `veryfront/run-events`
previously required the pre-cutover `event` key and rejected every row those
surfaces serve now.

The schema reads `payload` as canonical and accepts `event` as a transitional
alias: at least one must be present, and a row with both parses as `payload`
without looking at the alias.
The parsed `ConversationTypedRunEventRow` exposes the payload as `payload` and,
until Phase F removes the alias, as the deprecated `event`. Move reads from
`row.event` to `row.payload` before Phase F.

`ConversationTypedRunEventRow` now describes the parsed row, so `payload` is
required on it. A row you build by hand keyed only by `event` no longer type
checks as `ConversationTypedRunEventRow`; annotate it with the new
`ConversationTypedRunEventRowInput` and parse it instead.

Stop sending `format=typed` to any run event surface. The API accepts and
ignores it, and refuses every other value, including `format=raw`.

### Changed

#### `runEval()` rejects when the model gateway refuses model access

`runEval()` from `veryfront/eval` now rejects with the
`eval-model-access-denied` error when a target or metric model request returns
HTTP 402 from the model gateway for an account-wide denial (insufficient AI
credits or the AI provider spend limit). Request-scoped limits, such as a
resource limit or an agent run credit limit, still fail only the affected
record. Built-in LLM judges stop the eval the same way, and so does the agent service
adapter when the service returns the gateway's 402 problem body. A credit code
carried only by an AG-UI run error still fails just that record, because the
stream does not show whether the Veryfront gateway or another provider raised
it.

An AI provider spend limit rejects with `eval-model-spend-limit-exceeded`
instead, because buying credits does not clear it.

It also rejects with `eval-project-required` when the gateway returns HTTP 400
with code `gateway_project_required` because the model request named no
project. It previously recorded the refusal on every
record, ran checks against the empty output, and resolved with a report.
`veryfront eval` stops at the first refusal and prints one error. If you call
`runEval()` directly, handle the rejection where you previously inspected
failed records for credit errors.

## 0.1.1257 - 2026-09-05

### Breaking

#### eval exports omit the dataset content hash

`EvalReportExporterRegistry.export()` now strips `dataset.hash` from the report
copy every exporter receives, alongside `dataset.path`. The hash is an unsalted
digest over each example's id, input, reference, and metadata, so an exporter
denied inputs and references could still fingerprint a private dataset and
correlate it across projects and runs. Dataset kind and example count still
reach exporters, so grouping runs by dataset continues to work.

If a destination is trusted to correlate dataset content, set
`redaction: { includeDatasetHash: true }` on the export context to opt back in.

`EvalReportDatasetMetadata.hash` is now optional, because a redacted report can
lack it. Reports you create locally still always carry the hash: `runEval` and
`createEvalReport` return `LocalEvalReport`, whose `dataset.hash` stays
required. Code that types a report read back from an artifact or from storage as
`EvalReport` and reads `report.dataset.hash` no longer compiles. Either narrow
the read with `report.dataset?.hash` and handle the missing case, or type a
locally produced report as `LocalEvalReport`.

#### project API URLs no longer steer ambient credentials

Veryfront no longer sends a shell, `.env`, or stored CLI credential to the
`apiUrl` in a project's `veryfront.json` during login, `whoami`, or an
authentication preflight. Those credentials use the API URL selected by your
environment, or the default Veryfront API URL when you do not set one. A token
defined in the same `veryfront.json` still uses that file's `apiUrl`.

If you use a self-hosted control plane with an ambient credential, set
`VERYFRONT_API_URL` or `VERYFRONT_API_BASE_URL` in your trusted environment.

#### Redis workflow `runTtl` no longer expires runs

`RedisBackendConfig.runTtl` is now a deprecated no-op. It previously started a
fixed expiry when a run was created. That expiry could remove an active or
approval-waiting run while leaving its checkpoints, approvals, and shared Redis
index memberships behind.

If you set `runTtl`, drain and stop old workers, deploy the new framework, then
call `RedisBackend.clearLegacyRunTtlExpirations()` before removing the option
from deployment configuration. The migration scans run keys incrementally and
removes existing TTLs from run hashes, observation streams, and approval
journals. It does not change lock or stalled-claim lease TTLs. You can run it
again safely; it returns the number of TTLs removed.

No Veryfront runtime or CLI entrypoint sets `runTtl` automatically. To remove a
run intentionally, call `RedisBackend.deleteRun(runId)` only after your
application has made the run ineligible for retry or resume. The option remains
in the public type so your existing configuration continues to compile while
you migrate.

## 0.1.1255 - 2026-08-31

### Breaking

#### workflow HTTP reads return summaries

The built-in workflow handler now returns `WorkflowRunSummary` from
`GET /runs`, `GET /runs/{runId}`, and the initial SSE `snapshot`. The
`useWorkflow` and `useWorkflowList` result and callback types use the same
summary contract.

These responses no longer contain run input, output, context, checkpoints,
source integration policy, node input and output, approval payloads and
decision metadata, or framework runtime metadata. List requests without an
explicit limit now read at most 100 runs.

`WorkflowClient` still returns the durable full run state for trusted
server-side code. If browser code reads a removed field, move that read to a
separately authorized server endpoint backed by `WorkflowClient`, and return
only the fields the application needs. Use `useApproval` or the dedicated
approval-by-ID route for approval payloads.

Operational error strings and approval request messages remain visible. Do not
place secrets, tokens, customer payloads, or private model output in those
developer-authored fields.

See [Workflows: loops, blob storage, React hooks](./docs/guides/workflow-ui.md#understand-run-summaries)
for the exact summary shape and authorization guidance.

## 0.1.1253 - 2026-08-27

### Breaking

#### `veryfront dev` enforces CSRF

`security.csrf` now resolves the same way in every environment. Local
development runs the same double-submit check as a deployed build, so a
mutating request that does not send the CSRF cookie value back in the
`x-csrf-token` header receives `403` on your machine instead of passing
locally and failing on your first deploy.

HTTPS and loopback development use `__Host-vf_csrf`. Plain-HTTP LAN development
uses `vf_csrf`, because browsers discard `Secure` `__Host-` cookies there.

The `vf_csrf_names` cookie-name namespace is now reserved for origin-scoped
custom-name discovery. If your config already uses `vf_csrf_names` or a
`vf_csrf_names_*` name as `security.csrf.cookieName`, rename it before upgrading.

If you wrote a mutating `fetch` by hand, it starts failing locally. That is the
point of the change: the failure was already waiting for you in production.

Preview deployments change the same way. They resolved the default from the
environment too, so a preview URL used to accept a mutation that its production
URL rejected. All three now agree.

To fix a request, build its headers with `csrfMutationHeaders` from
`veryfront/index.client`:

```ts
import { csrfMutationHeaders } from "veryfront/index.client";

await fetch("/api/cases", {
  method: "POST",
  headers: csrfMutationHeaders("/api/cases", {
    headers: { "content-type": "application/json" },
  }),
  body: JSON.stringify({ title: "Example case" }),
});
```

Veryfront's own client hooks all send the header now. `useAgent`,
`useStreaming` and `useCompletion` did not before this release and were the
half of the hook family left behind when `csrfMutationHeaders` shipped; they
would have started answering `403` on your machine. Upgrade to pick that up.
The `agentic-workflow` template's approval button gained the same header.

A client that is not a browser satisfies the check by sending any matching
cookie/header pair alongside its real authentication, because the gate only
compares the two submitted values:

```bash
curl -X POST http://localhost:3000/api/cases \
  -H "Content-Type: application/json" \
  -H "Cookie: __Host-vf_csrf=local-check" \
  -H "x-csrf-token: local-check" \
  -d '{"title":"Example case"}'
```

That was already true of a deployed build and is unchanged here; local
development now matches it. Keep the route protected and send the pair, so
browser calls to the same endpoint stay covered.

To exempt individual routes, list them in `security.csrf.excludePaths`. To turn
the check off everywhere, set `security.csrf` to `false`. Both options work in
every environment.

`security.csrf` is also enforced when a request arrives before the project's
security configuration has finished loading. That window used to pass the
request through unchecked; it now rejects it, and the request succeeds on
retry once the configuration is in place.

The development warning this replaces is gone. A rejection answers with a body
naming the cookie and header your project has in effect only when the request
came from a loopback peer on your own machine, so a deployed runtime that
resolves a project directory on disk still serves the unchanged opaque body.

See [Security headers and CSP](./docs/guides/security-headers.md) for the full
contract.
