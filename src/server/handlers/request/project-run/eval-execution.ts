/**
 * Executes the eval of one project run and prepares its report.
 *
 * @module server/handlers/request/project-run/eval-execution
 */

import {
  type AgUiRuntimeRestrictions,
  createLocalEvalHandler,
} from "#veryfront/agent/ag-ui/handler.ts";
import { agentRegistry } from "#veryfront/agent/composition/index.ts";
import { resolveConversationRunTargets } from "#veryfront/agent/conversation/durable-contracts.ts";
import { getHostedChatRuntimeOverridesSchema } from "#veryfront/agent/hosted/chat-request.ts";
import {
  describeWorkerToolRefusal,
  toolTestContext,
} from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";
import { getAgUiRuntimeContextItemSchema } from "#veryfront/agent/runtime/ag-ui-contract.ts";
import { runWithEvalEnvironmentContext } from "#veryfront/agent/runtime/eval-environment-context-scope.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import type { DiscoveryResult } from "#veryfront/discovery";
import {
  API_CLIENT_ERROR,
  getErrorMessage,
  INPUT_VALIDATION_FAILED,
  INVALID_ARGUMENT,
  VeryfrontError,
} from "#veryfront/errors";
import { EVAL_LOAD_FAILED, EVAL_NOT_FOUND } from "#veryfront/errors/error-registry/agent.ts";
import type {
  AgentServiceEvalAdapterConfig,
  AgentServiceEvalForwardedProps,
  AgentServiceEvalRequestBody,
} from "#veryfront/eval/agent-service.ts";
import { bindTrustedLocalEvalFetch } from "#veryfront/eval/agent-service/trusted-fetch.ts";
import { type DiscoveredEval, resolveEvalById } from "#veryfront/eval/discovery.ts";
import { createToolAdapter, resolveToolTargetId } from "#veryfront/eval/tool-adapter.ts";
import type {
  EvalAgentAdapter,
  EvalDefinition,
  EvalMetricResult,
  EvalRecord,
  EvalReport,
  RunEvalOptions,
} from "#veryfront/eval/types.ts";
import type { RuntimeAdapter } from "#veryfront/platform";
import {
  isExtendedFSAdapter,
  isVirtualFilesystem,
} from "#veryfront/platform/adapters/fs/wrapper.ts";
import {
  createNativeRequestInit,
  readOwnInitField,
} from "#veryfront/platform/compat/http/native-request-init.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import {
  formatSchemaValidationErrors,
  INPUT_VALIDATION_FAILED_CODE,
  type SchemaValidationError,
} from "#veryfront/schemas/validation-errors.ts";
import { INGRESS_API_TOKEN_HEADER } from "#veryfront/security/http/ingress-credentials.ts";
import {
  createVeryfrontApiOriginBoundOutboundFetch,
  trustedHostFetch,
} from "#veryfront/security/http/outbound-fetch.ts";
import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";
import { isAgentIsolationEnabled } from "#veryfront/security/sandbox/worker-pool.ts";
import { DIRECT_TOOL_TIMEOUT_MS } from "#veryfront/server/runtime-handler/timeout-manager.ts";
import { type ParsedDomain, parseProjectDomain } from "#veryfront/server/utils/domain-parser.ts";
import { checkDeclaredSchema } from "#veryfront/task/io-contract.ts";
import type { CapturedRunSchemas } from "#veryfront/task/run-definition.ts";
import {
  checkRunOutputBytes,
  measureSerializedRunOutputBytes,
  parseSerializedRunOutput,
  serializeRunOutput,
} from "#veryfront/task/run-output-limit.ts";
import type { RunTaskOptions, TaskRunResult } from "#veryfront/task/runner.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { utf8ByteLength } from "#veryfront/utils/utf8-byte-length.ts";
import type { HandlerContext } from "../../types.ts";
import { adaptManagedEvalRunStream } from "../managed-eval-run-stream.ts";
import { toolTestAdmissionError, toolTestDeclarationError } from "../tool-test-operations.ts";
import { missingToolEnvironmentVariable } from "../tool-environment.ts";
import type { ProjectRunExecuteRequest, ProjectRunExecuteResponse } from "./contract.ts";
import { createKnowledgeEventLogger } from "./event-logger.ts";
import {
  getOwnDataProperty,
  getPositiveIntConfig,
  getStringConfig,
  readOwnRecordProperty,
} from "./own-config.ts";
import { assertProjectRunHasProcess } from "./project-process.ts";
import { getRuntimeApiToken, resolveRunApiBaseUrl } from "./run-credentials.ts";
import type { TaskDeadlineControl } from "./task-execution.ts";

// Captured before project code runs, which shares these globals.
const TaskAbortSignalAny = AbortSignal.any;
const ReflectApply = Reflect.apply;
const ArrayIsArray = Array.isArray;
const StringPrototypeTrim = String.prototype.trim;
const NativeRequest = Request;
const capturedArtifactJsonStringify = JSON.stringify.bind(JSON);

/** What eval execution needs from the run handler. */
export interface EvalExecutionDeps {
  runTask(options: RunTaskOptions, preparedSchemas?: CapturedRunSchemas): Promise<TaskRunResult>;
  findEvalById(
    evalId: string,
    options: {
      projectDir: string;
      adapter: RuntimeAdapter;
      config?: VeryfrontConfig;
      debug?: boolean;
      allowHostProjectCodeExecution?: boolean;
    },
  ): Promise<DiscoveredEval | null>;
  /**
   * Resolve an eval after a `findEvalById` miss, throwing `eval-not-found` or
   * `eval-load-failed` with the cause. Defaults to `resolveEvalById`.
   */
  resolveEvalById?(
    evalId: string,
    options: {
      projectDir: string;
      adapter: RuntimeAdapter;
      config?: VeryfrontConfig;
      debug?: boolean;
      allowHostProjectCodeExecution?: boolean;
    },
  ): Promise<DiscoveredEval>;
  runEval(definition: EvalDefinition, options: RunEvalOptions): Promise<EvalReport>;
  createEvalAgentAdapter(config: AgentServiceEvalAdapterConfig): EvalAgentAdapter;
  uploadEvalReport(input: EvalReportUploadInput): Promise<string | null>;
  ensureProjectDiscovery(ctx: HandlerContext): Promise<DiscoveryResult>;
  now(): number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !ArrayIsArray(value);
}

const DEFAULT_LOCAL_AG_UI_PORT = 3001;

const RequestPrototypeClone = Request.prototype.clone;

const RequestPrototypeJson = Request.prototype.json;

/**
 * The eval environment context in a request's forwarded props. Own data
 * properties only, at each step: project code runs in this realm and can put
 * `forwardedProps`, `veryfront` or `environmentContext` on Object.prototype.
 */
function readOwnEvalEnvironmentContext(body: unknown): string | undefined {
  const value = readOwnRecordProperty(readOwnEvalForwardedVeryfront(body), "environmentContext");
  return typeof value === "string" && ReflectApply(StringPrototypeTrim, value, []) !== ""
    ? value
    : undefined;
}

/** The own `forwardedProps.veryfront` envelope of an eval request, if any. */
function readOwnEvalForwardedVeryfront(body: unknown): unknown {
  return readOwnRecordProperty(readOwnRecordProperty(body, "forwardedProps"), "veryfront");
}

/** Loaded only when evals run in the project worker. */
type WorkerEvalExecution = typeof import("./worker-eval-execution.ts");

export interface EvalReportUploadInput {
  request: ProjectRunExecuteRequest;
  ctx: HandlerContext;
  req: Request;
  report: EvalReport;
  projectReference: string;
  reportPath: string;
  eventToken?: string;
  content?: string;
  signal?: AbortSignal;
}

function sanitizePathSegment(value: string, fallback: string): string {
  const normalized = value
    .replace(/^eval:/, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/(?:^-+)|(?:(?<!-)-+$)/g, "")
    .slice(0, 120);
  return normalized || fallback;
}

function buildEvalReportPath(report: EvalReport, request: ProjectRunExecuteRequest): string {
  const evalId = sanitizePathSegment(report.definitionId || request.target, "eval");
  const runId = sanitizePathSegment(request.runId, "run");
  return `evals/reports/${evalId}/${runId}.json`;
}

export function serializeEvalReportFile(report: EvalReport, reportPath: string): string {
  return `${capturedArtifactJsonStringify({ __proto__: null, ...report, reportPath }, null, 2)}\n`;
}

async function createEvalReportArtifact(
  path: string,
  content: string,
): Promise<Record<string, unknown>> {
  return {
    __proto__: null,
    kind: "eval-report",
    path,
    contentType: "application/json",
    size_bytes: utf8ByteLength(content),
    sha256: await computeHash(content),
  };
}

function getHeaderFirstValue(value: string | null): string | undefined {
  const first = value?.split(",")[0]?.trim();
  return first === "" ? undefined : first;
}

function getForwardedProtocol(req: Request): "http:" | "https:" | undefined {
  const value = getHeaderFirstValue(req.headers.get("x-forwarded-proto"))?.replace(/:$/, "");
  return value === "http" || value === "https" ? `${value}:` : undefined;
}

function getRequestOriginCandidates(req: Request): Set<string> {
  const url = new URL(req.url);
  const protocols = new Set([url.protocol]);
  const forwardedProtocol = getForwardedProtocol(req);
  if (forwardedProtocol) protocols.add(forwardedProtocol);

  const hosts = new Set([url.host]);
  const hostHeader = getHeaderFirstValue(req.headers.get("host"));
  const forwardedHost = getHeaderFirstValue(req.headers.get("x-forwarded-host"));
  if (hostHeader) hosts.add(hostHeader);
  if (forwardedHost) hosts.add(forwardedHost);

  const origins = new Set<string>();
  for (const protocol of protocols) {
    for (const host of hosts) {
      origins.add(`${protocol}//${host}`);
    }
  }
  return origins;
}

function isRequestSiblingAgUiEndpoint(endpoint: string, req: Request): boolean {
  try {
    const endpointUrl = new URL(endpoint);
    if (endpointUrl.pathname !== "/api/ag-ui") return false;
    return getRequestOriginCandidates(req).has(endpointUrl.origin);
  } catch {
    return false;
  }
}

function isLocalHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

function isLocalAgUiEndpoint(endpoint: string): boolean {
  try {
    return isLocalHostname(new URL(endpoint).hostname);
  } catch {
    return false;
  }
}

interface ManagedProjectAgUiEndpointContext {
  forwardedHost: string;
  forwardedProto: string;
  environment: "preview" | "production";
}

/** The project and environment a run is signed for. */
interface RunOwner {
  projectSlug?: string;
  projectId: string;
  environmentId?: string;
}

/**
 * Whether a Veryfront host serves the run's own project. A slug host must name
 * the run's project. An environment address names IDs that anyone can write,
 * so both must equal the run's own project and environment.
 */
function isRunOwnVeryfrontHost(parsed: ParsedDomain, owner: RunOwner): boolean {
  if (!parsed.isVeryfrontDomain) return false;
  if (parsed.environmentAddress !== undefined) {
    const address = parsed.environmentAddress;
    return address !== null && owner.environmentId !== undefined &&
      address.projectId === owner.projectId.toLowerCase() &&
      address.environmentId === owner.environmentId.toLowerCase();
  }
  return !!owner.projectSlug && parsed.slug === owner.projectSlug;
}

function getManagedProjectAgUiEndpointContext(
  endpoint: string | undefined,
  owner: RunOwner,
): ManagedProjectAgUiEndpointContext | null {
  if (!endpoint) return null;
  try {
    const endpointUrl = new URL(endpoint);
    if (endpointUrl.pathname !== "/api/ag-ui") return null;
    const parsed = parseProjectDomain(endpointUrl.host);
    if (!isRunOwnVeryfrontHost(parsed, owner)) return null;
    return {
      forwardedHost: endpointUrl.host,
      forwardedProto: endpointUrl.protocol.replace(/:$/, ""),
      environment: parsed.environment === "preview" ? "preview" : "production",
    };
  } catch {
    return null;
  }
}

function getRuntimeLocalPort(req: Request): number {
  const url = new URL(req.url);
  const requestPort = isLocalHostname(url.hostname) ? url.port : "";
  for (const value of [getHostEnv("PORT"), getHostEnv("VERYFRONT_PORT"), requestPort]) {
    if (!value) continue;
    const port = Number.parseInt(value, 10);
    if (Number.isInteger(port) && port > 0 && port <= 65_535) return port;
  }
  return DEFAULT_LOCAL_AG_UI_PORT;
}

function getLocalAgUiEndpoint(req: Request): string {
  return `http://127.0.0.1:${getRuntimeLocalPort(req)}/api/ag-ui`;
}

function resolveEvalAgUiEndpoint(
  req: Request,
  endpoint: string | undefined,
  owner: RunOwner,
): string {
  if (!endpoint) {
    return getLocalAgUiEndpoint(req);
  }
  const shouldUseLocalEndpoint = isRequestSiblingAgUiEndpoint(endpoint, req) ||
    !!getManagedProjectAgUiEndpointContext(endpoint, owner) ||
    isLocalAgUiEndpoint(endpoint);
  if (!shouldUseLocalEndpoint) {
    return endpoint;
  }
  return getLocalAgUiEndpoint(req);
}

/**
 * Read the tool allowlist and step budget the eval adapter forwarded for a run.
 *
 * The hosted AG-UI path derives the same values from `runtimeOverrides` and
 * applies them to runtime creation, so the localized path must apply them too:
 * an eval that requests a constrained tool surface must not reach the source
 * agent's full configured tools and MCP servers.
 */
async function readLocalEvalRuntimeRestrictions(
  request: Request,
): Promise<AgUiRuntimeRestrictions | undefined> {
  let body: unknown;
  try {
    const cloned = ReflectApply(RequestPrototypeClone, request, []) as Request;
    body = await (ReflectApply(RequestPrototypeJson, cloned, []) as Promise<unknown>);
  } catch {
    // The AG-UI handler rejects a body it cannot parse, so there is nothing to
    // restrict here.
    return undefined;
  }

  if (!isRecord(body) || !isRecord(body.forwardedProps)) return undefined;
  const veryfront = body.forwardedProps.veryfront;
  if (!isRecord(veryfront)) return undefined;
  const runtimeOverrides = veryfront.runtimeOverrides;
  if (runtimeOverrides === undefined) return undefined;

  const parsed = getHostedChatRuntimeOverridesSchema().safeParse(runtimeOverrides);
  if (!parsed.success) {
    // Fail closed: forwarded restrictions that cannot be read must not degrade
    // into an unrestricted eval run.
    throw INVALID_ARGUMENT.create({ detail: "Eval runtime overrides are invalid" });
  }

  const { allowedTools, maxSteps } = parsed.data;
  if (allowedTools === undefined && maxSteps === undefined) return undefined;
  return {
    ...(allowedTools === undefined ? {} : { allowedTools }),
    ...(maxSteps === undefined ? {} : { maxSteps }),
  };
}

/**
 * The eval adapter's init without its `Authorization` and `x-token`. The local
 * AG-UI handler runs the project's agent in this isolate and reads no
 * credential from its request, so the request it gets carries none. The
 * headers become a null-prototype record first (the adapter sends one), so
 * removing the two is a plain own-property delete.
 */
function withoutLocalEvalCredentials(init: RequestInit | undefined): RequestInit {
  const local = createNativeRequestInit(init);
  const headers = readOwnInitField(local, "headers") as Record<string, string> | undefined;
  if (headers !== undefined) {
    delete headers["authorization"];
    delete headers[INGRESS_API_TOKEN_HEADER];
  }
  return local;
}

/**
 * The restrictions a local eval run applies, resolved per field.
 *
 * A field the eval config sets wins: it comes from the control-plane request
 * and project code cannot rewrite it on its way here. A field the config
 * leaves unset falls back to the value the eval adapter forwarded in the
 * request body (for example an eval case's own `allowedTools` or `maxSteps`),
 * the same `config ?? case` resolution the hosted path's forwarded runtime
 * overrides get. Taking the configured set whole would drop a forwarded field
 * the config never set and run the source agent with its full tool set or
 * step budget. The forwarded body only fills fields the config left open, so
 * it can add a restriction but never loosen a configured one.
 */
async function resolveLocalEvalRuntimeRestrictions(
  configured: AgUiRuntimeRestrictions | undefined,
  request: Request,
): Promise<AgUiRuntimeRestrictions | undefined> {
  if (configured?.allowedTools !== undefined && configured.maxSteps !== undefined) {
    return configured;
  }
  const forwarded = await readLocalEvalRuntimeRestrictions(request);
  const allowedTools = configured?.allowedTools ?? forwarded?.allowedTools;
  const maxSteps = configured?.maxSteps ?? forwarded?.maxSteps;
  if (allowedTools === undefined && maxSteps === undefined) return undefined;
  return {
    ...(allowedTools === undefined ? {} : { allowedTools }),
    ...(maxSteps === undefined ? {} : { maxSteps }),
  };
}

function createLocalEvalAgentFetch(input: {
  endpoint: string;
  agentId?: string;
  runtimeRestrictions?: AgUiRuntimeRestrictions;
}): AgentServiceEvalAdapterConfig["fetch"] | undefined {
  if (!input.agentId || !isLocalAgUiEndpoint(input.endpoint)) return undefined;

  const agent = agentRegistry.get(input.agentId);
  if (!agent) return undefined;

  return async (requestInput, init) => {
    const request = new NativeRequest(requestInput, withoutLocalEvalCredentials(init));
    // Not local: the adapter's credentials are minted for the local endpoint
    // only, so the request goes without them, through the host transport
    // captured at load rather than a global fetch project code may replace.
    if (!isLocalAgUiEndpoint(request.url)) {
      return trustedHostFetch(requestInput, withoutLocalEvalCredentials(init));
    }
    const runtimeRestrictions = await resolveLocalEvalRuntimeRestrictions(
      input.runtimeRestrictions,
      request,
    );
    const handler = createLocalEvalHandler({
      agent,
      context: { runIdBindsToolAuthorization: false },
      ...(runtimeRestrictions ? { runtimeRestrictions } : {}),
    });
    // The generic AG-UI handler does not read the eval's environment context,
    // so render it for this agent the way a local CLI eval does.
    const environmentContext = readEvalAgentEnvironmentContext(init);
    return environmentContext === undefined
      ? await handler(request)
      : await runWithEvalEnvironmentContext(agent.id, environmentContext, () => handler(request));
  };
}

/** The eval or example environment context an agent-service eval request forwards. */
function readEvalAgentEnvironmentContext(init: RequestInit | undefined): string | undefined {
  if (typeof init?.body !== "string") return undefined;
  try {
    // Parsed with the parser captured at load: the project eval module has
    // loaded by now and may have replaced the global JSON.parse.
    return readOwnEvalEnvironmentContext(privateJsonParse(init.body));
  } catch {
    return undefined;
  }
}

interface DurableEvalAgentFetchInput extends
  Pick<
    ProjectRunExecuteRequest,
    "runtimeTargetKind" | "runtimeTargetEnvironmentId" | "runtimeTargetBranchId"
  > {
  apiBaseUrl: string;
  authToken: string;
  projectId: string;
  parentRunId: string;
  agentId: string;
}

function parseEvalAgentRequestBody(init: RequestInit | undefined): AgentServiceEvalRequestBody {
  if (typeof init?.body !== "string") {
    throw INVALID_ARGUMENT.create({ detail: "Managed eval agent request body must be JSON" });
  }

  const body: unknown = JSON.parse(init.body);
  if (
    typeof body !== "object" || body === null ||
    typeof (body as { runId?: unknown }).runId !== "string" ||
    !Array.isArray((body as { messages?: unknown }).messages)
  ) {
    throw INVALID_ARGUMENT.create({ detail: "Managed eval agent request body is invalid" });
  }

  return body as AgentServiceEvalRequestBody;
}

function getEvalAgentPrompt(request: AgentServiceEvalRequestBody): string {
  const prompt = request.messages
    .flatMap((message) => message.parts)
    .map((part) => part.text)
    .join("\n");
  if (prompt.trim().length === 0) {
    throw INVALID_ARGUMENT.create({ detail: "Managed eval agent prompt is required" });
  }
  return prompt;
}

function createApiUrl(apiBaseUrl: string, path: string): URL {
  const baseHref = apiBaseUrl.endsWith("/") ? apiBaseUrl : `${apiBaseUrl}/`;
  const relativePath = path.startsWith("/") ? path.slice(1) : path;
  return new URL(relativePath, baseHref);
}

function createDurableEvalAgentForwardedProps(
  input: DurableEvalAgentFetchInput,
  request: AgentServiceEvalRequestBody,
): Record<string, unknown> {
  // The durable hosted runtime reads `model` and `runtimeOverrides` from the
  // top level of the forwarded props, so promote the eval overrides out of the
  // `veryfront` envelope while keeping the remaining metadata nested.
  // Read as an own property: an inherited `veryfront` is not the eval's.
  const veryfront = readOwnEvalForwardedVeryfront(request) as
    | AgentServiceEvalForwardedProps
    | undefined;
  return {
    ...request.forwardedProps,
    // The adapter body never carries agent selection (public AG-UI must not
    // honor it), so stamp the server-resolved agent here instead.
    veryfront: { ...veryfront, agentId: input.agentId },
    ...(veryfront?.model !== undefined ? { model: veryfront.model } : {}),
    ...(veryfront?.runtimeOverrides !== undefined
      ? { runtimeOverrides: veryfront.runtimeOverrides }
      : {}),
    prompt: getEvalAgentPrompt(request),
  };
}

function createDurableEvalAgentRunBody(
  input: DurableEvalAgentFetchInput,
  request: AgentServiceEvalRequestBody,
) {
  const targets = resolveConversationRunTargets({
    projectId: input.projectId,
    runtimeTargetKind: input.runtimeTargetKind ?? null,
    environmentId: input.runtimeTargetEnvironmentId ?? null,
    branchId: input.runtimeTargetBranchId ?? null,
  });
  function createRuntimeTarget() {
    if (targets.runtimeTargetKind === "environment") {
      return { type: "environment", id: targets.targetEnvironmentId };
    }
    if (targets.runtimeTargetKind === "preview_branch") {
      return { type: "preview_branch", id: targets.targetBranchId };
    }
    return { type: "main_branch" };
  }
  const environmentContext = readOwnEvalEnvironmentContext(request);
  // Durable runs also read the environment context from the `studio_context`
  // item, the same item a Studio message carries. Run admission caps each item
  // at 16 KB, so a larger context travels only in the forwarded props, which
  // the runtime reads in place of the agent's configured context.
  const studioContextItem = environmentContext === undefined
    ? undefined
    : { type: "json" as const, title: "studio_context", data: { environmentContext } };
  const context = studioContextItem !== undefined &&
      getAgUiRuntimeContextItemSchema().safeParse(studioContextItem).success
    ? [...request.context, studioContextItem]
    : request.context;
  return {
    project_id: input.projectId,
    target: { type: "agent", id: input.agentId },
    parent_run_id: input.parentRunId,
    input: getEvalAgentPrompt(request),
    execution: {
      runtime: createRuntimeTarget(),
    },
    config: {
      // Eval examples are isolated headless executions. A runtime service
      // account's owner is attribution, not authority to own a conversation.
      conversation_mode: "none",
      tools: request.tools,
      context,
      forwarded_props: createDurableEvalAgentForwardedProps(input, request),
    },
  };
}

function resolveCanonicalEvalParentRunId(request: ProjectRunExecuteRequest): string {
  const id = request.canonicalRunId;
  if (
    id === undefined || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  ) {
    throw INPUT_VALIDATION_FAILED.create({
      detail: "Managed eval requires the authenticated canonical parent run UUID",
    });
  }
  return id;
}

function createDurableEvalAgentFetch(
  input: DurableEvalAgentFetchInput,
): NonNullable<AgentServiceEvalAdapterConfig["fetch"]> {
  // The bearer goes out through the Veryfront API transport, captured before
  // project code loaded, in null-prototype inits: the eval module that runs
  // around this fetch can replace the global fetch or Object.prototype getters.
  const send = createVeryfrontApiOriginBoundOutboundFetch(input.apiBaseUrl);

  return async (_requestInput, init) => {
    const requestBody = parseEvalAgentRequestBody(init);
    const createRunUrl = createApiUrl(input.apiBaseUrl, "/runs");
    const createResponse = await send(
      createRunUrl,
      createNativeRequestInit(undefined, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${input.authToken}`,
          Accept: "application/json",
          "Content-Type": "application/json",
          "Idempotency-Key": `eval:${input.parentRunId}:${requestBody.runId}`,
        },
        body: privateJsonStringify(createDurableEvalAgentRunBody(input, requestBody)),
        signal: init?.signal,
      }),
    );
    if (!createResponse.ok) {
      throw API_CLIENT_ERROR.create({
        detail:
          `Veryfront API request failed: ${createResponse.status} ${createResponse.statusText}`,
      });
    }

    const created: unknown = await createResponse.json();
    const runId = (created as { id?: unknown }).id;
    if (
      typeof runId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(runId)
    ) {
      throw API_CLIENT_ERROR.create({
        detail: "Veryfront API returned an invalid durable agent run",
      });
    }

    const streamUrl = createApiUrl(
      input.apiBaseUrl,
      `/runs/${encodeURIComponent(runId)}/stream`,
    );
    const streamResponse = await send(
      streamUrl,
      createNativeRequestInit(undefined, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${input.authToken}`,
          Accept: "text/event-stream",
        },
        signal: init?.signal,
      }),
    );
    if (!streamResponse.ok) {
      throw API_CLIENT_ERROR.create({
        detail:
          `Veryfront API request failed: ${streamResponse.status} ${streamResponse.statusText}`,
      });
    }

    return adaptManagedEvalRunStream(streamResponse);
  };
}

function getEndpointHost(endpoint?: string): string | undefined {
  if (!endpoint) return undefined;
  try {
    return new URL(endpoint).host;
  } catch {
    return undefined;
  }
}

function getEndpointProtocol(endpoint?: string): string | undefined {
  if (!endpoint) return undefined;
  try {
    return new URL(endpoint).protocol.replace(/:$/, "");
  } catch {
    return undefined;
  }
}

/**
 * Read the eval tool allowlist from the run config, failing closed.
 *
 * Only an absent key (or one holding `undefined`, which JSON cannot carry)
 * leaves the allowlist unset. Any other value must be an array of non-empty
 * strings. A malformed value, including `null`, is rejected rather than read
 * as unset: unset hands the run the eval case's allowlist or the agent's full
 * tool set, so a typo such as `allowed_tools: "lookup"` would widen the run.
 * Every present key is checked, so a valid alias cannot hide a malformed one.
 */
function getEvalAllowedToolsConfig(config: Record<string, unknown>): string[] | undefined {
  const keys = ["allowed_tools", "allowedTools"] as const;
  let allowedTools: string[] | undefined;
  for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
    const key = keys[keyIndex]!;
    const value = getOwnDataProperty(config, key);
    if (value === undefined) continue;
    if (!ArrayIsArray(value)) {
      throw INVALID_ARGUMENT.create({
        detail: "Eval allowed_tools must be an array of tool names",
      });
    }
    const names: string[] = [];
    for (let valueIndex = 0; valueIndex < value.length; valueIndex++) {
      const item = value[valueIndex];
      if (typeof item !== "string" || item.length === 0) {
        throw INVALID_ARGUMENT.create({
          detail: "Eval allowed_tools must contain only non-empty tool names",
        });
      }
      names[names.length] = item;
    }
    allowedTools ??= names;
  }
  return allowedTools;
}

function isBlockingEvalResult(result: EvalMetricResult): boolean {
  return !result.skipped && result.pass === false &&
    (result.severity === "gate" || result.severity === "budget");
}

function evalRecordFailed(record: EvalRecord): boolean {
  if (!record.completed || record.error) return true;
  return [...(record.metrics ?? []), ...(record.checks ?? [])].some(isBlockingEvalResult);
}

function countFailedEvalRecords(report: EvalReport): number {
  return report.records.filter(evalRecordFailed).length;
}

function withEvalRunConfig(
  definition: EvalDefinition,
  config: Record<string, unknown>,
): EvalDefinition {
  const repetitions = getPositiveIntConfig(config, ["repetitions", "repeat", "repetitionCount"]);
  if (repetitions === undefined || repetitions === definition.repetitions) {
    return definition;
  }

  return {
    ...definition,
    repetitions,
  };
}

function getEvalTargetAgentId(definition: EvalDefinition): string | undefined {
  if (definition.targetKind !== "agent") return undefined;
  const target = definition.target.startsWith("agent:")
    ? definition.target.slice("agent:".length)
    : definition.target;
  return target.length > 0 ? target : undefined;
}

function createEvalAdapterConfig(input: {
  request: ProjectRunExecuteRequest;
  definition: EvalDefinition;
  req: Request;
  ctx: HandlerContext;
}): AgentServiceEvalAdapterConfig {
  const config = input.request.config ?? {};
  // Eval input is an optional bag of target hints (branch_id); other JSON shapes carry no hints.
  const runInput = isRecord(input.request.input) ? input.request.input : {};
  const authToken = getRuntimeApiToken(input.req, input.ctx);
  if (!authToken) {
    throw INVALID_ARGUMENT.create({ detail: "Missing project runtime API token" });
  }
  const owner: RunOwner = {
    projectSlug: input.ctx.projectSlug,
    projectId: input.request.projectId,
    // Only a signed environment target: the durable run then executes that
    // same environment, which a fallback to the serving context would not.
    environmentId: input.request.runtimeTargetKind === "environment"
      ? input.request.runtimeTargetEnvironmentId ?? undefined
      : undefined,
  };
  const managedEndpointContext = getManagedProjectAgUiEndpointContext(
    input.request.runtimeAgUiEndpoint,
    owner,
  );
  const endpoint = resolveEvalAgUiEndpoint(input.req, input.request.runtimeAgUiEndpoint, owner);
  const agentId = getEvalTargetAgentId(input.definition);
  // An eval that names no allowed tools sends no allowlist, so its agent run
  // keeps the tools a direct run gets. An explicit empty list still allows
  // none, and a malformed one is rejected rather than read as unset.
  const allowedTools = getEvalAllowedToolsConfig(config);
  const maxSteps = getPositiveIntConfig(config, ["max_steps", "maxSteps"]);
  const hasMaxSteps = maxSteps != null;
  const configuredRestrictions: AgUiRuntimeRestrictions = {
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    ...(hasMaxSteps ? { maxSteps } : {}),
  };
  // The local fetch fills each field this leaves unset from the restrictions
  // the adapter forwards (for example an eval case's own allowedTools), so a
  // partial config never widens the run past the case's own ceiling.
  const localFetch = createLocalEvalAgentFetch({
    endpoint,
    agentId,
    runtimeRestrictions: configuredRestrictions,
  });

  function resolveAdapterFetch() {
    if (managedEndpointContext && agentId) {
      return bindTrustedLocalEvalFetch(
        createDurableEvalAgentFetch({
          apiBaseUrl: resolveRunApiBaseUrl(),
          authToken,
          projectId: input.request.projectId,
          parentRunId: resolveCanonicalEvalParentRunId(input.request),
          agentId,
          runtimeTargetKind: input.request.runtimeTargetKind,
          runtimeTargetEnvironmentId: input.request.runtimeTargetEnvironmentId,
          runtimeTargetBranchId: input.request.runtimeTargetBranchId,
        }),
        agentId,
      );
    }
    if (localFetch && agentId) return bindTrustedLocalEvalFetch(localFetch, agentId);
    return undefined;
  }

  return {
    endpoint,
    authToken,
    agentId,
    projectId: input.request.projectId,
    projectSlug: input.ctx.projectSlug,
    releaseId: input.req.headers.get("x-release-id") ?? input.ctx.releaseId,
    contentSourceId: input.req.headers.get("x-content-source-id"),
    branchId: getStringConfig(config, ["branch_id", "branchId"]) ??
      getStringConfig(runInput, ["branch_id", "branchId"]) ??
      input.req.headers.get("x-branch-id"),
    branchName: input.req.headers.get("x-branch-name"),
    environment: managedEndpointContext?.environment ?? input.req.headers.get("x-environment") ??
      input.ctx.resolvedEnvironment,
    environmentId: input.req.headers.get("x-environment-id") ?? input.ctx.environmentId,
    forwardedHost: managedEndpointContext?.forwardedHost ??
      getHeaderFirstValue(input.req.headers.get("x-forwarded-host")) ??
      getEndpointHost(input.request.runtimeAgUiEndpoint),
    forwardedProto: managedEndpointContext?.forwardedProto ??
      getHeaderFirstValue(input.req.headers.get("x-forwarded-proto")) ??
      getEndpointProtocol(input.request.runtimeAgUiEndpoint),
    model: getStringConfig(config, ["model"]),
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    maxSteps,
    fetch: resolveAdapterFetch(),
  };
}

/** Run an eval. A run its project worker had no room for asks for another attempt. */
async function executeEvalRun(
  ...args: Parameters<typeof runEvalRequest>
): Promise<ProjectRunExecuteResponse> {
  const deps = args[3];
  const startedAt = deps.now();
  try {
    return await runEvalRequest(...args);
  } catch (error) {
    if (!isAgentIsolationEnabled()) throw error;
    const { WorkerEvalUnavailableError } = await import(
      "./worker-eval-execution.ts"
    );
    if (!(error instanceof WorkerEvalUnavailableError)) throw error;
    return {
      success: false,
      error: error.message,
      logs: null,
      duration_ms: Math.max(0, deps.now() - startedAt),
      retryable: true,
    };
  }
}

interface EvalRunOptions {
  evalId?: string;
  signal?: AbortSignal;
  summaryOnly?: boolean;
  progressLogs?: string[];
  eventToken?: string;
  onExecutionOwned?: () => void;
}

/** One eval run, as its steps share it. */
interface EvalRun {
  request: ProjectRunExecuteRequest;
  ctx: HandlerContext;
  req: Request;
  deps: EvalExecutionDeps;
  options: EvalRunOptions;
  startedAt: number;
}

interface GradedEval {
  report: EvalReport;
  failedRecords: number;
  /** Adds the records a project worker sent apart from its report. */
  completeReportText(text: string): string;
}

interface StoredEvalReport {
  artifact: Record<string, unknown> | null;
  reportPath: string | null;
  uploadError: string | null;
}

/** A step either yields a value or ends the run with a response. */
type EvalStep<T> = { value: T } | { response: ProjectRunExecuteResponse };

function failedEvalResponse(run: EvalRun, error: string): ProjectRunExecuteResponse {
  return {
    success: false,
    error,
    logs: null,
    duration_ms: Math.max(0, run.deps.now() - run.startedAt),
  };
}

function invalidEvalInputResponse(
  run: EvalRun,
  evalId: string,
  errors: SchemaValidationError[],
): ProjectRunExecuteResponse {
  return {
    success: false,
    error: `Eval "${evalId}" input failed inputSchema validation: ${
      formatSchemaValidationErrors(errors)
    }`,
    error_code: INPUT_VALIDATION_FAILED_CODE,
    error_detail: { errors },
    logs: null,
    duration_ms: Math.max(0, run.deps.now() - run.startedAt),
  };
}

function uncompilableEvalSchemaError(evalId: string): Error {
  return INVALID_ARGUMENT.create({
    detail: `Eval "${evalId}" inputSchema could not be compiled`,
  });
}

/** The eval to run, found in the project worker when evals run there. */
async function findRunEval(
  run: EvalRun,
  workerEvals: WorkerEvalExecution | undefined,
): Promise<EvalStep<DiscoveredEval>> {
  const { ctx, deps } = run;
  const evalId = run.options.evalId ?? run.request.target;
  const workerLoader = workerEvals?.createWorkerEvalLoader(ctx);
  const evalLookup = {
    projectDir: ctx.projectDir,
    adapter: ctx.adapter,
    config: ctx.config,
    debug: ctx.debug,
    allowHostProjectCodeExecution: ctx.allowHostProjectCodeExecution,
    ...(workerLoader ? { moduleLoader: workerLoader.moduleLoader } : {}),
  };
  const evalItem = await deps.findEvalById(evalId, evalLookup);
  workerLoader?.assertDescribed();
  if (evalItem) return { value: evalItem };

  // Discovery skips files that fail to load. Resolve again to name the cause.
  try {
    return { value: await (deps.resolveEvalById ?? resolveEvalById)(evalId, evalLookup) };
  } catch (error) {
    if (
      !(error instanceof VeryfrontError) ||
      (error.slug !== EVAL_NOT_FOUND.slug && error.slug !== EVAL_LOAD_FAILED.slug)
    ) {
      throw error;
    }
    return {
      response: { success: false, error: error.message, logs: null, duration_ms: 0 },
    };
  }
}

/** The response to an input the eval's schema refuses. A worker checks its own schema. */
async function checkEvalRunInput(
  run: EvalRun,
  evalItem: DiscoveredEval,
): Promise<ProjectRunExecuteResponse | undefined> {
  if (evalItem.definition.inputSchema === undefined) return undefined;
  const check = await checkDeclaredSchema(evalItem.definition.inputSchema, run.request.input);
  if (check.outcome === "invalid") return invalidEvalInputResponse(run, evalItem.id, check.errors);
  if (check.outcome === "schema_uncompilable") throw uncompilableEvalSchemaError(evalItem.id);
  return undefined;
}

/** What calls the eval's agent or tool. */
function createEvalRunAdapters(
  run: EvalRun,
  definition: EvalDefinition,
  discovery: DiscoveryResult,
): EvalStep<RunEvalOptions["adapters"]> {
  const { request, ctx, req, deps } = run;
  if (definition.targetKind === "agent") {
    const agent = deps.createEvalAgentAdapter(
      createEvalAdapterConfig({ request, definition, req, ctx }),
    );
    return { value: { agent } };
  }
  if (definition.targetKind !== "tool") return { value: {} };

  // Only the current project's discovery snapshot owns this target. A global
  // registry can also contain tools from other projects or earlier revisions.
  const toolId = resolveToolTargetId(definition.target);
  const tool = discovery.tools.get(toolId);
  if (!tool) {
    return { response: failedEvalResponse(run, `Tool "${toolId}" not found for eval target.`) };
  }
  const changed = toolTestDeclarationError(tool, request.evalTarget?.delegatedIntegrationTools);
  if (changed) return { response: failedEvalResponse(run, changed) };
  const refusal = describeWorkerToolRefusal(tool);
  if (refusal) return { response: failedEvalResponse(run, refusal) };
  const missing = missingToolEnvironmentVariable(tool, ctx.environmentName);
  if (missing) return { response: failedEvalResponse(run, missing) };
  const execute = createToolAdapter(tool, {
    ...toolTestContext,
    projectId: request.projectId,
    userId: request.runCreatedByUserId,
    projectSlug: ctx.projectSlug,
    productionMode: (ctx.resolvedEnvironment ?? ctx.requestContext?.mode) === "production",
    releaseId: ctx.releaseId,
    branch: ctx.branchName ?? ctx.requestContext?.branch,
    environmentName: ctx.environmentName,
  });
  return {
    value: {
      tool: async (context) => {
        const result = await execute(context);
        // The task returns only a summary, so its terminal output check never
        // sees the tool result. Grade and store the same bounded JSON snapshot.
        const serialized = serializeRunOutput(result.output);
        const tooLarge = checkRunOutputBytes(measureSerializedRunOutputBytes(serialized));
        if (tooLarge) throw new Error(tooLarge.message);
        return {
          ...result,
          output: serialized === undefined ? undefined : parseSerializedRunOutput(serialized),
        };
      },
    },
  };
}

/**
 * Reads dataset files that live behind the adapter, not on this host's disk.
 * A disk adapter has none: dataset paths resolve against `baseDir`.
 * `readOptionalTextFile` reads the exact path (no module extension resolution or
 * framework-module guard) and forwards cancellation to the remote fetch.
 */
function createVirtualDatasetReader(
  projectFs: RuntimeAdapter["fs"],
  signal: AbortSignal | undefined,
): RunEvalOptions["readTextFile"] {
  if (!isExtendedFSAdapter(projectFs) || !isVirtualFilesystem(projectFs)) return undefined;
  return (path) => projectFs.readOptionalTextFile(path, signal ? { signal } : {});
}

/** Run the eval's cases in the project worker, or on this host without one. */
async function gradeEvalRun(
  run: EvalRun,
  evalItem: DiscoveredEval,
  discovery: DiscoveryResult,
  workerEvals: WorkerEvalExecution | undefined,
): Promise<EvalStep<GradedEval>> {
  const { request, ctx, req, deps, options } = run;
  const definition = withEvalRunConfig(evalItem.definition, request.config ?? {});
  const prepared = createEvalRunAdapters(run, definition, discovery);
  if ("response" in prepared) return prepared;
  const progressLogger = options.summaryOnly
    ? createKnowledgeEventLogger(options.progressLogs ?? [], "Eval progress logs were truncated")
    : undefined;
  const logFinishedCase = (event: { index: number; total: number; repetition: number }): void =>
    progressLogger?.info("Eval case completed", {
      case_index: event.index + 1,
      total_cases: event.total,
      repetition: event.repetition,
    });
  const readTextFile = createVirtualDatasetReader(ctx.adapter.fs, options.signal);
  const shared = {
    adapters: prepared.value,
    // The task deadline covers the entire dataset. Bound each tool case separately.
    ...(definition.targetKind === "tool" ? { recordTimeoutMs: DIRECT_TOOL_TIMEOUT_MS } : {}),
    baseDir: ctx.projectDir,
    runId: request.runId,
    ...(options.signal ? { signal: options.signal } : {}),
  };
  options.signal?.throwIfAborted();
  if (!workerEvals) {
    options.onExecutionOwned?.();
    const report = await deps.runEval(definition, {
      ...shared,
      ...(readTextFile ? { readTextFile } : {}),
      ...(options.summaryOnly
        ? {
          onProgress: (event) => {
            if (event.type === "record-finished") logFinishedCase(event);
          },
        }
        : {}),
    });
    const failedRecords = countFailedEvalRecords(report);
    return { value: { report, failedRecords, completeReportText: (text) => text } };
  }

  const outcome = await workerEvals.runWorkerEval(definition, {
    ...shared,
    input: request.input,
    readTextFile: readTextFile ??
      workerEvals.createDatasetFileReader(ctx.adapter.fs, ctx.projectDir),
    isFailedRecord: evalRecordFailed,
    ...(options.summaryOnly ? { onProgress: logFinishedCase } : {}),
    context: {
      authToken: getRuntimeApiToken(req, ctx),
      projectId: request.projectId,
      projectSlug: ctx.projectSlug,
    },
    onExecutionOwned: options.onExecutionOwned,
  });
  if (outcome.outcome === "invalid-input") {
    return { response: invalidEvalInputResponse(run, evalItem.id, outcome.errors) };
  }
  if (outcome.outcome === "schema-uncompilable") throw uncompilableEvalSchemaError(evalItem.id);
  return {
    value: {
      report: outcome.report,
      failedRecords: outcome.failedRecords,
      completeReportText: (text) => workerEvals.insertRecords(text, outcome.records),
    },
  };
}

/** Store the report. A failed upload is reported, not thrown. */
async function storeEvalRunReport(run: EvalRun, graded: GradedEval): Promise<StoredEvalReport> {
  const { request, ctx, req, deps, options } = run;
  const { report } = graded;
  const requestedReportPath = buildEvalReportPath(report, request);
  let artifact: Record<string, unknown> | null = null;
  try {
    const content = graded.completeReportText(
      serializeEvalReportFile(report, requestedReportPath),
    );
    artifact = await createEvalReportArtifact(requestedReportPath, content);
    options.signal?.throwIfAborted();
    const reportPath = await deps.uploadEvalReport({
      request,
      ctx,
      req,
      report,
      projectReference: ctx.projectSlug ?? request.projectId,
      reportPath: requestedReportPath,
      eventToken: options.eventToken,
      content,
      signal: options.signal,
    });
    return { artifact, reportPath, uploadError: null };
  } catch (error) {
    return {
      artifact,
      reportPath: null,
      uploadError: `Eval report upload failed: ${getErrorMessage(error)}`,
    };
  }
}

function createEvalRunResponse(
  run: EvalRun,
  { report, failedRecords }: GradedEval,
  { artifact, reportPath, uploadError }: StoredEvalReport,
): ProjectRunExecuteResponse {
  const { summaryOnly, progressLogs = [] } = run.options;
  const failed = Math.max(report.summary.failed, failedRecords);
  const failureMessages: string[] = [];
  if (failed > 0) failureMessages.push(`${failed} eval record${failed === 1 ? "" : "s"} failed`);
  // A summary points at the stored report, so the run fails without one.
  if (summaryOnly && !reportPath) {
    failureMessages.push(uploadError ?? "Eval report upload failed: report was not stored");
  }
  const fullReport = reportPath ? { ...report, reportPath } : report;
  return {
    success: failureMessages.length === 0,
    result: summaryOnly ? report.summary : fullReport,
    ...(reportPath ? { artifacts: [{ __proto__: null, ...artifact, path: reportPath }] } : {}),
    ...(failureMessages.length > 0 ? { error: failureMessages.join("; ") } : {}),
    logs: [...progressLogs, ...(uploadError ? [uploadError] : [])].join("\n") || null,
    duration_ms: Math.max(0, run.deps.now() - run.startedAt),
  };
}

async function runEvalRequest(
  request: ProjectRunExecuteRequest,
  ctx: HandlerContext,
  req: Request,
  deps: EvalExecutionDeps,
  options: EvalRunOptions = {},
): Promise<ProjectRunExecuteResponse> {
  const run: EvalRun = { request, ctx, req, deps, options, startedAt: deps.now() };
  const refusalReason = toolTestAdmissionError(
    ctx,
    request.evalTarget?.delegatedIntegrationTools,
    request.runCreatedByUserId,
  );
  if (refusalReason) return failedEvalResponse(run, refusalReason);
  let workerEvals: WorkerEvalExecution | undefined;
  if (isAgentIsolationEnabled()) {
    assertProjectRunHasProcess(ctx);
    workerEvals = await import("./worker-eval-execution.ts");
  }
  const discovery = await deps.ensureProjectDiscovery(ctx);
  const found = await findRunEval(run, workerEvals);
  if ("response" in found) return found.response;
  const admitted = request.evalTarget;
  let item = found.value;
  if (admitted) {
    // Use the same target for the check and the adapter across asynchronous input validation.
    const definition = { ...item.definition };
    item = { ...item, definition };
    const id = definition.targetKind === "tool"
      ? resolveToolTargetId(definition.target)
      : getEvalTargetAgentId(definition);
    if (admitted.kind !== definition.targetKind || admitted.id !== id) {
      return failedEvalResponse(
        run,
        "Eval target changed. Start a new run for the current target.",
      );
    }
  }
  const refusal = await checkEvalRunInput(run, item);
  if (refusal) return refusal;
  const graded = await gradeEvalRun(run, item, discovery, workerEvals);
  if ("response" in graded) return graded.response;
  options.signal?.throwIfAborted();
  const stored = await storeEvalRunReport(run, graded.value);
  options.signal?.throwIfAborted();
  return createEvalRunResponse(run, graded.value, stored);
}

export async function executeEvalTaskRun(
  request: ProjectRunExecuteRequest,
  ctx: HandlerContext,
  req: Request,
  signal: AbortSignal,
  deps: EvalExecutionDeps,
  { control, eventToken, onExecutionOwned }: {
    control?: TaskDeadlineControl;
    eventToken?: string;
    onExecutionOwned?: () => void;
  } = {},
): Promise<ProjectRunExecuteResponse> {
  const evalId = getStringConfig(request.config ?? {}, ["eval_id"]);
  if (!evalId) {
    return {
      success: false,
      error: "task:eval requires config.eval_id",
      logs: null,
      duration_ms: 0,
    };
  }
  const taskSignal = control
    ? ReflectApply(TaskAbortSignalAny, AbortSignal, [[signal, control.signal]])
    : signal;
  const progressLogs: string[] = [];
  const taskResult = await deps.runTask({
    task: {
      id: "eval",
      name: "Run eval",
      definition: {
        name: "Run eval",
        run: (taskContext) =>
          executeEvalRun(request, ctx, req, deps, {
            evalId,
            signal: taskContext.signal ?? taskSignal,
            summaryOnly: true,
            progressLogs,
            eventToken,
            onExecutionOwned,
          }),
      },
    },
    ...(request.attempt === undefined ? {} : { attempt: request.attempt }),
    config: request.config ?? {},
    input: request.input,
    runId: request.runId,
    projectId: request.projectId,
    environmentId: request.runtimeTargetEnvironmentId === undefined
      ? ctx.environmentId
      : request.runtimeTargetEnvironmentId ?? undefined,
    signal: taskSignal,
    debug: ctx.debug,
  });
  if (!taskResult.success) {
    return {
      success: false,
      error: taskResult.error,
      logs: progressLogs.join("\n") || null,
      duration_ms: taskResult.durationMs,
      ...(taskResult.errorCode === undefined ? {} : { error_code: taskResult.errorCode }),
      ...(taskResult.retryable ? { retryable: true as const } : {}),
    };
  }
  return taskResult.result as ProjectRunExecuteResponse;
}
