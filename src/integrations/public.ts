/**
 * @module integrations
 * Integration metadata and SVG icons for all connectors.
 *
 * @example
 * ```ts
 * import {
 *   getConnector,
 *   getIcon,
 *   createSalesforceServiceAccountToolSource,
 *   listConnectors,
 * } from "veryfront/integrations";
 *
 * const connectors = listConnectors();
 * const slack = getConnector("slack");
 * const slackIcon = getIcon("slack"); // raw SVG string
 * ```
 */
export {
  createIntegrationClient,
  createLocalIntegrationToolSource,
  createOutlookServiceAccountToolSource,
  createSalesforceServiceAccountToolSource,
  getConnector,
  getConnectorNames,
  getIcon,
  IntegrationApiError,
  listConnectors,
  MAX_INTEGRATION_CALL_REQUEST_BYTES,
  OUTLOOK_SERVICE_ACCOUNT_ENV_VARS,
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
  SalesforceServiceAccountToolSourceOptions,
} from "./index.ts";
