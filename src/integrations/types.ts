/**
 * Integration types for connector definitions fetched from the API.
 *
 * These mirror the API's REST response format (snake_case).
 */

export interface IntegrationEndpointParam {
  type: "string" | "number" | "boolean" | "string[]" | "object" | "array";
  in: "path" | "query" | "header" | "body";
  description: string;
  required?: boolean;
  default?: unknown;
  /** Expose this safe execution default in the model-facing tool input schema. */
  exposeDefault?: boolean;
  pattern?: string;
  queryName?: string;
  queryValueFormat?:
    | "microsoft-graph-search"
    | "microsoft-graph-conversation-id"
    | "microsoft-graph-skiptoken";
  headerName?: string;
}

interface IntegrationEndpointBodyField {
  type: "string" | "number" | "boolean" | "object" | "array";
  description: string;
  inputSchema?: Record<string, unknown>;
  required?: boolean;
  /** Accept an explicit JSON `null`, which providers read as "clear this value". */
  nullable?: boolean;
}

export type IntegrationHistoricalSummaryFieldKind =
  | "scalar"
  | "string-array"
  | "contact"
  | "contact-array";

export interface IntegrationHistoricalSummaryField {
  name: string;
  kind?: IntegrationHistoricalSummaryFieldKind;
  maxLength?: number;
}

export interface IntegrationHistoricalSummary {
  collection_keys: string[];
  collection_name: string;
  item_fields: IntegrationHistoricalSummaryField[];
  output_fields?: IntegrationHistoricalSummaryField[];
  omitted: string;
}

export interface IntegrationEndpoint {
  type?: "rest" | "graphql";
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  url: string;
  query?: string;
  params?: Record<string, IntegrationEndpointParam>;
  body?: Record<string, IntegrationEndpointBodyField>;
  contentType?: string;
  response?: {
    /** Return recoverable bytes or readable UTF-8 text instead of JSON. */
    encoding?: "base64" | "text";
    transform?: string;
    enrich?: {
      type: "gmail-message-metadata";
      url: string;
      idField?: string;
      metadataHeaders?: string[];
      maxItems?: number;
    };
    historical_summary?: IntegrationHistoricalSummary;
  };
}

/** Public API contract for integration tool. */
export interface IntegrationTool {
  id: string;
  name: string;
  description: string;
  requires_write: boolean;
  endpoint?: IntegrationEndpoint;
}

/** Public API contract for integration connector. */
export interface IntegrationConnector {
  name: string;
  display_name: string;
  description: string;
  auth: {
    type: "oauth2" | "api_key" | "none";
    provider?: string;
  };
  tools: IntegrationTool[];
}
