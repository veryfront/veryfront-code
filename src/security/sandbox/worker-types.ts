import type { CapturedDependencyConfiguration } from "#veryfront/transforms/esm/dependency-snapshot.ts";
/**
 * Worker Isolation Types
 *
 * Shared type definitions for the worker isolation system.
 * Used by both the main process and worker script.
 *
 * @module security/sandbox/worker-types
 */

import type { SourceIntegrationPolicyManifest } from "#veryfront/integrations/source-policy.ts";
import type { ErrorCategory } from "#veryfront/errors";
import type { ApplicationIdentity } from "#veryfront/security/application-auth/types.ts";
import type { WorkerSkillCatalog } from "#veryfront/skill/worker-catalog.ts";

export type { NameToolCall } from "./worker-egress-types.ts";

/**
 * Serialized request data that can cross the Worker boundary via postMessage.
 * We cannot send a full Request object (it's not structured-cloneable),
 * so we extract the essential fields.
 */
export interface SerializedRequest {
  url: string;
  method: string;
  headers: [string, string][];
  body: Uint8Array | null;
}

/**
 * Serialized API context for Pages Router routes.
 */
export interface SerializedPagesContext {
  url: string;
  method: string;
  headers: [string, string][];
  body: Uint8Array | null;
  params: Record<string, string | string[]>;
  cookies: Record<string, string>;
}

/**
 * Serialized response data that can cross the Worker boundary.
 */
export interface SerializedResponse {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: Uint8Array | null;
}

/**
 * Serialized error for cross-boundary transport.
 */
export interface SerializedError {
  message: string;
  name: string;
  stack?: string;
  /** Detached, sanitized registered-error identity for the host boundary. */
  problem?: {
    slug: string;
    category: ErrorCategory;
    status: number;
    title: string;
    suggestion?: string;
    detail?: string;
    cause?: string;
    instance?: string;
  };
}

/**
 * Serialized DataContext for data fetcher isolation.
 * Request and URL are not structured-cloneable, so we serialize them.
 */
export interface SerializedDataContext {
  params: Record<string, string | string[]>;
  /** URLSearchParams.toString() */
  query: string;
  request: SerializedRequest;
  /** URL.toString() */
  url: string;
  /** Application identity snapshot admitted by the host boundary. */
  applicationIdentity?: ApplicationIdentity | null;
}

/**
 * Serialized DataResult — plain JSON, fully structured-cloneable.
 */
export interface SerializedDataResult {
  props?: unknown;
  redirect?: { destination: string; permanent?: boolean };
  notFound?: boolean;
  revalidate?: number | false;
  headers?: Record<string, string>;
  cookies?: Array<{
    name: string;
    value: string;
    domain?: string;
    path?: string;
    expires?: string;
    maxAge?: number;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: "lax" | "strict" | "none";
  }>;
}

// ---------------------------------------------------------------------------
// Worker Request / Response Protocol
// ---------------------------------------------------------------------------

/** The longest address of a prepared React. The host and the worker both check it. */
export const MAX_REACT_MODULE_URL_CHARS = 4 * 1024 * 1024;

/** A version of React that a worker renders with instead of the built-in one. */
export interface PreparedReactRenderer {
  readonly version: string;
  /** Of the module's source. Tells workers with different renderers apart. */
  readonly sha256: string;
  /** A `data:` address that holds the whole module, so a worker reads no file for it. */
  readonly moduleUrl: string;
}

/**
 * Immutable, host-prepared JavaScript sent across the worker boundary.
 *
 * `sha256` is the exact lowercase hexadecimal SHA-256 digest of the UTF-8
 * encoded `source`. Workers rehash before importing and key their module cache
 * by this content identity.
 */
export interface PreparedWorkerModule {
  source: string;
  sha256: string;
  /**
   * Set by the build when the module may run only in a process of its project.
   * The pool removes it once it has such a process; a worker refuses it.
   */
  runsIn?: "project-process";
}

export type WorkerRequest =
  | ExecuteAppRouteRequest
  | ExecutePagesRouteRequest
  | InspectApiRouteMethodsRequest
  | FetchDataRequest
  | RunWorkRequest
  | RenderSSRRequest;

export interface ExecuteAppRouteRequest {
  /** Host-owned enabled log levels; zero preserves plain console output without a request logger. */
  consoleLevelMask?: number;
  traceparent?: string;
  type: "execute-app-route";
  /** The route can request its project's discovered MCP definitions. */
  mcpDiscovery?: boolean;
  id: string;
  module: PreparedWorkerModule;
  /** Required logical route identity and bounded diagnostic; never imported by the worker. */
  modulePath: string;
  method: string;
  request: SerializedRequest;
  /** App Router's public handler contract uses slash-flattened catch-all values. */
  params: Record<string, string>;
  projectDir: string;
  /** Exact source-owned integration policy for this project execution. */
  sourceIntegrationPolicy: SourceIntegrationPolicyManifest;
  /** Immutable per-request project env snapshot exposed through the handler context. */
  projectEnv?: Record<string, string>;
  /** Project skill metadata registered before the worker loads a project module. */
  skills?: WorkerSkillCatalog;
  /** Required per-request application identity snapshot admitted by the host boundary. */
  applicationIdentity: ApplicationIdentity | null;
}

export const PAGES_FILE_SERVICE = "pages-files";

/** Process frames carry timestamps as milliseconds, not Date objects. */
export interface SerializedPagesFileInfo {
  isFile: boolean;
  isDirectory: boolean;
  isSymlink: boolean;
  size: number;
  mtime: number | null;
}

export interface ExecutePagesRouteRequest {
  /** Host-owned enabled log levels; zero preserves plain console output without a request logger. */
  consoleLevelMask?: number;
  traceparent?: string;
  type: "execute-pages-route";
  /** The route can request its project's discovered MCP definitions. */
  mcpDiscovery?: boolean;
  /** The request has a read-only service for its virtual project files. */
  hostedFiles?: boolean;
  id: string;
  module: PreparedWorkerModule;
  /** Required logical route identity and bounded diagnostic; never imported by the worker. */
  modulePath: string;
  method: string;
  context: SerializedPagesContext;
  projectDir: string;
  /** Exact source-owned integration policy for this project execution. */
  sourceIntegrationPolicy: SourceIntegrationPolicyManifest;
  /** Immutable per-request project env snapshot exposed through the handler context. */
  projectEnv?: Record<string, string>;
  /** Project skill metadata registered before the worker loads a project module. */
  skills?: WorkerSkillCatalog;
  /** Required per-request application identity snapshot admitted by the host boundary. */
  applicationIdentity: ApplicationIdentity | null;
}

export interface InspectApiRouteMethodsRequest {
  /** Host-owned enabled log levels; zero preserves plain console output without a request logger. */
  consoleLevelMask?: number;
  type: "inspect-api-route-methods";
  id: string;
  module: PreparedWorkerModule;
  /** Required logical route identity and bounded diagnostic; never imported by the worker. */
  modulePath: string;
  /** Optional custom-method probe used for default-export capability parity. */
  requestedMethod?: string;
  /** Whether method discovery includes the framework-provided OPTIONS fallback. */
  includeFrameworkOptions?: boolean;
  projectDir: string;
  /** Exact source-owned integration policy for this project execution. */
  sourceIntegrationPolicy: SourceIntegrationPolicyManifest;
  /** Immutable per-request project env snapshot used in module semantics. */
  projectEnv?: Record<string, string>;
  /** Project skill metadata registered before the worker loads a project module. */
  skills?: WorkerSkillCatalog;
}

/**
 * Which data function a worker-side data fetch may call.
 *
 * Mirrors the host's selection in `data/data-fetcher.ts`, which needs the
 * module's exports and so cannot run on the host when the module itself must
 * stay out of the host realm.
 */
export type DataFunctionSelection =
  | "server-preferred"
  | "static-preferred"
  | "static-only";

/** The data function a worker-side data fetch actually called. */
export type DataFunctionKind = "server" | "static" | "none";

export interface FetchDataRequest {
  /** Host-owned enabled log levels; zero preserves plain console output without a request logger. */
  consoleLevelMask?: number;
  type: "fetch-data";
  id: string;
  /**
   * Logical module identity. Imported from disk only when `module` is absent
   * (the legacy wire shape); never imported when `module` is supplied.
   */
  modulePath: string;
  /**
   * Host-prepared module source. When present the worker evaluates this
   * content-addressed source instead of importing `modulePath`, so the module
   * graph is built without being evaluated in the host realm.
   */
  module?: PreparedWorkerModule;
  /** Omitted is the legacy shape: call `getServerData` only. */
  select?: DataFunctionSelection;
  context: SerializedDataContext;
  /** Exact source-owned integration policy for this project execution. */
  sourceIntegrationPolicy: SourceIntegrationPolicyManifest;
  /** Immutable project env snapshot included in worker generation semantics. */
  projectEnv?: Record<string, string>;
  /** Project skill metadata registered before the worker loads a project module. */
  skills?: WorkerSkillCatalog;
}

/** Handlers a {@link RunWorkRequest} can name. */
export const PROJECT_WORK_KINDS = ["agent", "task", "eval", "middleware", "workflow"] as const;

/** What a {@link RunWorkRequest} runs. The worker has one handler per kind. */
export type ProjectWorkKind = (typeof PROJECT_WORK_KINDS)[number];

/** The project environment a work request runs in, beside its variables. */
export interface ProjectWorkEnvironment {
  projectId?: string;
  projectSlug?: string;
  environmentId?: string;
}

/**
 * Runs one piece of project code that is not an HTTP request, such as an
 * agent's tool call. The host names the handler and passes JSON; the handler
 * finds the project's code in `module`.
 *
 * Every request carries its own project environment, integration policy and
 * deadline. A cancelled or late request is stopped on its own; other requests
 * of the worker keep running.
 */
export interface RunWorkRequest {
  /** Host-owned enabled log levels; zero preserves plain console output without a request logger. */
  consoleLevelMask?: number;
  type: "run-work";
  id: string;
  kind: ProjectWorkKind;
  module: PreparedWorkerModule;
  /** JSON text the handler of `kind` reads. */
  input: string;
  /** How long the request may run once the worker has it. */
  timeoutMs: number;
  /** Exact source-owned integration policy for this project execution. */
  sourceIntegrationPolicy: SourceIntegrationPolicyManifest;
  projectEnv?: Record<string, string>;
  environment?: ProjectWorkEnvironment;
  /** Project skill metadata registered before the worker loads a project module. */
  skills?: WorkerSkillCatalog;
}

/** Maximum UTF-8 size of a work request's input, and of its output (10 MiB). */
export const MAX_PROJECT_WORK_JSON_BYTES = 10 * 1024 * 1024;

export interface RenderSSRRequest {
  type: "render-ssr";
  id: string;
  /** Temp file path for the page component module */
  pageModulePath: string;
  /** Ordered layout module temp paths (innermost → outermost) */
  layoutModulePaths: string[];
  /** Page component props (JSON-serializable) */
  pageProps: Record<string, unknown>;
  /** Layout props keyed by layout index (matching layoutModulePaths order) */
  layoutProps: Record<string, unknown>[];
  /** Rendering delivery mode */
  delivery: "string" | "stream";
  /**
   * Exact dependency snapshot selected by the host renderer.
   *
   * Omitted is the legacy flag-off wire shape. "off" is accepted explicitly;
   * enabled snapshots require the paired immutable dependency map.
   */
  dependencyPinningCacheKey?: string;
  dependencyPinningDependencies?: Readonly<Record<string, string>>;
  dependencyPinningConfiguredVersions?: CapturedDependencyConfiguration;
  /** Exact source-owned integration policy for this project execution. */
  sourceIntegrationPolicy: SourceIntegrationPolicyManifest;
  /**
   * Host-prepared page module. When present, the page and every layout are
   * evaluated from `pageModule` and `layoutModules` (never imported from
   * `pageModulePath` or `layoutModulePaths`, which stay logical identities),
   * linked to the renderer's own React, and rendered under `pageRender`.
   * The three fields are supplied together.
   */
  pageModule?: PreparedWorkerModule;
  /** Prepared layouts, in `layoutModulePaths` order. */
  layoutModules?: PreparedWorkerModule[];
  pageRender?: IsolatedPageRenderContext;
  /** What the page reads as its environment. Without it, reading one is an error. */
  projectEnv?: Record<string, string>;
  /** Host-owned enabled log levels; zero preserves plain console output without a request logger. */
  consoleLevelMask?: number;
  /** Project skill metadata registered before the worker loads a project module. */
  skills?: WorkerSkillCatalog;
  /** Names a provisional render to the gateway. The pool sets it. */
  renderMark?: string;
}

/** Request values the framework providers expose to a worker-rendered page. */
export interface IsolatedPageRenderContext {
  /** Router seed; the worker adds inert navigation functions. */
  router: {
    domain: string;
    path: string;
    pathname: string;
    params: Record<string, string>;
    query: Record<string, string>;
    isPreview: boolean;
  };
  /** Value of the framework's page context, as the host would provide it. */
  pageContext: Record<string, unknown>;
  /** Response CSP nonce for React-owned inline scripts. */
  nonce?: string;
  clientBoundaries?: boolean;
}

/**
 * One `<Head>` payload a worker-rendered page registered, with the commit
 * token the worker wrote into the page HTML. The host validates both before
 * any entry reaches the document head.
 */
export interface IsolatedHeadRegistration {
  token: string;
  payload: string;
}

/** Maximum `<Head>` registrations one worker-rendered page may return. */
export const MAX_ISOLATED_HEAD_REGISTRATIONS = 128;

/** Maximum UTF-16 code units across one page's returned head payloads (4 MiB). */
export const MAX_ISOLATED_HEAD_PAYLOAD_CHARS = 4 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Internal SSR Wire Protocol
// ---------------------------------------------------------------------------

/** @internal Opens one host-owned SSR execution on this worker generation. */
export interface WorkerSSRExecutionOpen {
  type: "ssr-execution-open";
  id: string;
  generation: string;
  token: string;
  delivery: "string" | "stream";
}

/** @internal Grants exactly one additional framework-owned SSR frame. */
export interface WorkerStreamCredit {
  type: "stream-credit";
  id: string;
  generation: string;
  token: string;
  sequence: number;
}

/** @internal One fixed, tightly owned framework SSR frame. */
export interface WorkerStreamFrame {
  type: "stream-frame";
  id: string;
  generation: string;
  token: string;
  sequence: number;
  chunk: Uint8Array;
}

/** @internal Successful terminal message for streaming delivery. */
export interface WorkerStreamEnd {
  type: "stream-end";
  id: string;
  generation: string;
  token: string;
  sequence: number;
}

/** @internal Successful terminal message for string delivery. */
export interface WorkerSSRWireResult {
  type: "ssr-wire-result";
  id: string;
  generation: string;
  token: string;
  sequence: number;
  html: string;
  /** Head registrations of a page rendered from prepared modules. */
  head?: IsolatedHeadRegistration[];
  /** No component of the page took the query. Absent when that is not known. */
  ignoresQuery?: true;
}

/** @internal Bounded worker-side SSR output failure. */
export interface WorkerSSROutputLimit {
  type: "ssr-output-limit";
  id: string;
  generation: string;
  token: string;
  sequence: number;
  limit: "bytes" | "chunks";
}

/** @internal Token-bound SSR failure serialized by the worker. */
export interface WorkerSSRWireError {
  type: "ssr-wire-error";
  id: string;
  generation: string;
  token: string;
  sequence: number;
  error: SerializedError;
  /** A prepared page or layout failed to load. */
  moduleFailed?: boolean;
  /** Branded render control, reduced to data before structured cloning. */
  controlResult?: SerializedDataResult;
}

export type WorkerResponse =
  | WorkerResultResponse
  | WorkerRouteStreamResponse
  | WorkerAgentHandoffResponse
  | WorkerRouteMethodsResponse
  | WorkerDataResultResponse
  | WorkerWorkResultResponse
  | WorkerSSRResultResponse
  | WorkerPreparedModuleCapacityResponse
  | WorkerErrorResponse;

export interface WorkerWorkResultResponse {
  type: "work-result";
  id: string;
  /** JSON text the handler returned. */
  output: string;
}

export interface WorkerSSRResultResponse {
  type: "ssr-result";
  id: string;
  html: string;
  /** Validated head registrations of a page rendered from prepared modules. */
  head?: IsolatedHeadRegistration[];
  /** No component of the page took the query. Absent when that is not known. */
  ignoresQuery?: true;
}

export interface WorkerResultResponse {
  traceRecords?: string;
  type: "result";
  id: string;
  response: SerializedResponse;
}

// ---------------------------------------------------------------------------
// Streamed Route Responses
// ---------------------------------------------------------------------------

/** Status line and headers of a route response whose body is streamed. */
export interface SerializedResponseHead {
  status: number;
  statusText: string;
  headers: [string, string][];
}

/**
 * Host-side result of a route whose response body is streamed. The worker
 * pool hands it to its caller once the head has arrived; it is built on the
 * host and never crosses the worker boundary.
 */
export interface WorkerRouteStreamResponse {
  type: "route-stream";
  id: string;
  response: SerializedResponseHead & { body: ReadableStream<Uint8Array> };
  /** Settles once the body has ended, failed or been cancelled. Never rejects. */
  completion: Promise<WorkerRouteStreamCompletion>;
}

/** What the worker reported when a streamed response finished. */
export interface WorkerRouteStreamCompletion {
  traceRecords?: string;
}

/** @internal Worker starts a streamed response. Body frames follow under credit. */
export interface WorkerRouteStreamHead {
  type: "route-stream-head";
  id: string;
  response: SerializedResponseHead;
}

/** @internal Host allows the worker to send the frame or end with `sequence`. */
export interface WorkerRouteStreamCredit {
  type: "route-stream-credit";
  id: string;
  sequence: number;
}

/** @internal One body frame of at most `MAX_WORKER_ROUTE_STREAM_FRAME_BYTES`. */
export interface WorkerRouteStreamFrame {
  type: "route-stream-frame";
  id: string;
  sequence: number;
  chunk: Uint8Array;
}

/** @internal The body ended. Sent under the credit of `sequence`. */
export interface WorkerRouteStreamEnd {
  traceRecords?: string;
  type: "route-stream-end";
  id: string;
  sequence: number;
}

/** @internal The body failed after the head was sent. */
export interface WorkerRouteStreamError {
  traceRecords?: string;
  type: "route-stream-error";
  id: string;
  error: SerializedError;
}

/** @internal Host asks the worker to stop one route request. */
export interface WorkerRouteCancel {
  type: "route-cancel";
  id: string;
}

/** @internal Worker stopped a route request the host cancelled. */
export interface WorkerRouteCancelled {
  traceRecords?: string;
  type: "route-cancelled";
  id: string;
  /** Project code of a work request still runs; `work-settled` follows once it ends. */
  running?: boolean;
}

/** The worker is about to load a page for a provisional render. */
export interface WorkerPageCode {
  type: "page-code";
}

/** @internal Project code of a cancelled work request has ended. */
export interface WorkerWorkSettled {
  type: "work-settled";
  id: string;
}

/** Maximum bytes in one frame of a streamed route response (64 KiB). */
export const MAX_WORKER_ROUTE_STREAM_FRAME_BYTES = 64 * 1024;

/** Limits of one streamed route response, enforced on the host. */
export interface RouteStreamLimits {
  /** Longest wait for a frame the host has asked for (default: 60_000). */
  streamIdleTimeoutMs: number;
  /** Longest a response body may take from its head to its end (default: 900_000). */
  streamTotalTimeoutMs: number;
  /** Most body bytes one streamed response may carry (default: 64 MiB). */
  maxStreamedResponseBytes: number;
  /** Longest a cancelled request may take to stop before its worker is replaced (default: 5_000). */
  streamCancelGraceMs: number;
}

export const DEFAULT_ROUTE_STREAM_LIMITS: Readonly<RouteStreamLimits> = Object.freeze({
  streamIdleTimeoutMs: 60_000,
  streamTotalTimeoutMs: 15 * 60 * 1000,
  maxStreamedResponseBytes: 64 * 1024 * 1024,
  streamCancelGraceMs: 5_000,
});

/** Which limit of a streamed response, or of its cancellation, was passed. */
export type RouteStreamBreach = "idle" | "total" | "bytes" | "cancel";

/**
 * A route returned the AG-UI handler's response for an agent id the worker
 * cannot resolve. Agents live in the host realm, so the host runs the agent
 * for this request and answers it. See `agent/ag-ui/host-agent-handoff.ts`.
 */
export interface WorkerAgentHandoffResponse {
  traceRecords?: string;
  type: "agent-handoff";
  id: string;
  /**
   * The agent the route named. Absent when the route named none: the host
   * resolves the app's agent for this request and refuses an id the app does
   * not offer.
   */
  agentId?: string;
  /** The request the route passed to the AG-UI handler. */
  request: SerializedRequest;
  /** Handler context the worker resolved; structured data only. */
  context?: Record<string, unknown>;
  /** What the route's `beforeStream` returned in the worker. The host checks it. */
  beforeStream?: unknown;
  /** The route saves its chats, which the host does. */
  durable?: true;
}

/** Maximum UTF-16 code units in a handed-off agent id. */
export const MAX_WORKER_AGENT_ID_CHARS = 256;

export interface WorkerRouteMethodsResponse {
  type: "api-route-methods";
  id: string;
  methods: string[];
}

export interface WorkerDataResultResponse {
  type: "data-result";
  id: string;
  result: SerializedDataResult;
  /** Which data function ran; present when the request carried `select`. */
  fetcher?: DataFunctionKind;
}

export interface WorkerErrorResponse {
  traceRecords?: string;
  type: "error";
  id: string;
  error: SerializedError;
  /** A prepared module failed to load. Retire this worker once its other calls finish. */
  moduleFailed?: boolean;
}

/**
 * Internal pre-execution rollover signal.
 *
 * The worker emits this only when a prepared API module cannot be reserved
 * within the current worker generation's retained-module limits. No project
 * module has been imported or executed for this request. The pool retires the
 * generation and may retry the request once in a fresh generation.
 */
export interface WorkerPreparedModuleCapacityResponse {
  type: "prepared-module-capacity";
  id: string;
}

// ---------------------------------------------------------------------------
// Host Service Calls
// ---------------------------------------------------------------------------

/**
 * Host-owned services the project code of one request may call while it runs.
 *
 * The host builds this per request and closes each service over its own record
 * of the request (its project directory, for example). A worker names a
 * service and sends structured data; it never chooses what the service acts on.
 */
export type WorkerHostServices = Readonly<
  Record<string, (payload: unknown, context: WorkerHostServiceContext) => Promise<unknown>>
>;

/** What the host tells a service about the call it is running. */
export interface WorkerHostServiceContext {
  /**
   * Aborts when the request that made the call ends, whether it answered,
   * failed, timed out or lost its worker. A service must stop its work then.
   */
  signal: AbortSignal;
}

/** @internal Worker asks the host to run a service for a running request. */
export interface WorkerHostCall {
  type: "host-call";
  /** Id of the running request the call belongs to. */
  id: string;
  callId: string;
  service: string;
  payload: unknown;
}

/** @internal Host answer to one `host-call`. Failures carry no detail. */
export interface WorkerHostCallResult {
  type: "host-call-result";
  id: string;
  callId: string;
  ok: boolean;
  value?: unknown;
}

/** Maximum host service calls one request may have in flight. */
export const MAX_WORKER_HOST_CALLS_PER_REQUEST = 16;

/** Maximum UTF-16 code units in a host call id or service name. */
export const MAX_WORKER_HOST_CALL_NAME_CHARS = 64;

// ---------------------------------------------------------------------------
// Worker Pool Configuration
// ---------------------------------------------------------------------------

export interface WorkerPoolConfig {
  /** Maximum number of concurrent workers (default: 20) */
  maxPoolSize: number;
  /** Idle timeout before evicting a worker (default: 300_000 = 5 minutes) */
  idleTimeoutMs: number;
  /**
   * Absolute wall-clock request deadline, including page stream backpressure
   * (default: 30_000). A route whose response body is streamed must send its
   * response head within it; the body is then bounded by
   * {@link RouteStreamLimits}.
   */
  requestTimeoutMs: number;
  /** Health check interval (default: 30_000) */
  healthCheckIntervalMs: number;
  /**
   * Maximum requests before recycling a worker (default: 1000). While its
   * successor starts, a worker may take a tenth more.
   */
  maxRequestsPerWorker: number;
  /**
   * Maximum age of a worker in ms before recycling (default: 600_000 = 10
   * minutes). While its successor starts, a worker may get a tenth older.
   */
  maxWorkerAgeMs: number;
  /** Host-owned snapshot allowing internal network egress (default: false). */
  allowInternalEgress?: boolean;
}

/** Maximum request body size for worker isolation (10 MB) */
export const MAX_WORKER_BODY_BYTES = 10 * 1024 * 1024;

/** Compatibility boundary: isolated SSR rejects HTML above 16 MiB. */
export const MAX_WORKER_SSR_OUTPUT_BYTES = 16 * 1024 * 1024;

/** Maximum chunks one isolated streaming SSR request may emit. */
export const MAX_WORKER_SSR_OUTPUT_CHUNKS = 16_384;

/** Maximum bytes accepted in one isolated streaming SSR chunk (1 MiB). */
export const MAX_WORKER_SSR_CHUNK_BYTES = 1024 * 1024;

/** Maximum number of UTF-16 code units in one worker protocol request ID. */
export const MAX_WORKER_REQUEST_ID_CHARS = 256;

/** Maximum UTF-8 size of one prepared API route module (4 MiB). */
export const MAX_WORKER_MODULE_SOURCE_BYTES = 4 * 1024 * 1024;

/** Maximum aggregate source retained by content-addressed API modules (16 MiB). */
export const MAX_WORKER_RETAINED_MODULE_SOURCE_BYTES = 16 * 1024 * 1024;

/** Maximum number of distinct logical-route/source module identities per worker. */
export const MAX_WORKER_RETAINED_MODULES = 128;

export const DEFAULT_WORKER_POOL_CONFIG: Readonly<Required<WorkerPoolConfig>> = Object.freeze({
  maxPoolSize: 20,
  idleTimeoutMs: 300_000,
  requestTimeoutMs: 30_000,
  healthCheckIntervalMs: 30_000,
  maxRequestsPerWorker: 1_000,
  maxWorkerAgeMs: 600_000,
  allowInternalEgress: false,
});
