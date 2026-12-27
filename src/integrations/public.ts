/**
 * @module integrations
 * Integration metadata and SVG icons for all connectors.
 *
 * @example
 * ```ts
 * import {
 *   getConnector,
 *   getIcon,
 *   getRemoteIntegrationToolDiscovery,
 *   getRemoteIntegrationToolDefinitions,
 *   createSalesforceServiceAccountToolSource,
 *   listConnectors,
 * } from "veryfront/integrations";
 *
 * const connectors = listConnectors();
 * const slack = getConnector("slack");
 * const slackIcon = getIcon("slack"); // raw SVG string
 * const discovery = await getRemoteIntegrationToolDiscovery();
 * const runtimeTools = await getRemoteIntegrationToolDefinitions();
 * ```
 */
export {
  createIntegrationClient,
  createIntegrationErrorContext,
  createLocalIntegrationToolSource,
  createOutlookServiceAccountToolSource,
  createSalesforceServiceAccountToolSource,
  EnvVarSchema,
  getConnector,
  getConnectorNames,
  getIcon,
  getRemoteIntegrationToolDefinitions,
  getRemoteIntegrationToolDiscovery,
  IntegrationApiError,
  IntegrationConfigSchema,
  IntegrationEndpointHistoricalSummarySchema,
  IntegrationNameSchema,
  IntegrationPromptSchema,
  IntegrationToolSchema,
  isIntegrationErrorContext,
  isRemoteIntegrationTool,
  listConnectors,
  MAX_INTEGRATION_CALL_REQUEST_BYTES,
  MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH,
  OAuthConfigSchema,
  OAuthFieldSchema,
  OUTLOOK_SERVICE_ACCOUNT_ENV_VARS,
  parseIntegrationToolIdentity,
  readIntegrationErrorContext,
  readIntegrationThrowableContext,
  runRemoteIntegrationTool,
  SALESFORCE_SERVICE_ACCOUNT_ENV_VARS,
} from "./index.ts";
export type {
  ConnectionDeletion,
  ConnectionRequestOptions,
  ConnectionStatus,
  ConnectSession,
  CreateConnectSessionOptions,
  EnvVarConfig,
  IntegrationCallOptions,
  IntegrationCallOutcome,
  IntegrationCatalogEntry,
  IntegrationClient,
  IntegrationClientConnection,
  IntegrationClientContext,
  IntegrationClientTool,
  IntegrationConfig,
  IntegrationConnectionStatus,
  IntegrationConnectionWaitOptions,
  IntegrationConnectionWaitOutcome,
  IntegrationConnectOptions,
  IntegrationConnector,
  IntegrationConnectOutcome,
  IntegrationDetails,
  IntegrationEndpointHistoricalSummary,
  IntegrationFailureCondition,
  IntegrationHttpProblem,
  IntegrationJsonObject,
  IntegrationName,
  IntegrationOAuthHandoff,
  IntegrationPrompt,
  IntegrationSelectedReadiness,
  IntegrationSelectionOptions,
  IntegrationTool,
  IntegrationToolMeta,
  IntegrationToolResult,
  LocalIntegrationCredentialProvider,
  LocalIntegrationToolSourceOptions,
  OAuthConfig,
  OAuthField,
  OutlookAttachmentContent,
  OutlookAttachmentContentArgs,
  OutlookServiceAccountToolSource,
  OutlookServiceAccountToolSourceOptions,
  RemoteIntegrationToolDiscoveryResult,
  SalesforceServiceAccountToolSourceOptions,
} from "./index.ts";
