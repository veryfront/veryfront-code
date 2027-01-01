import { createServer } from "node:http";
import {
  allocatePort,
  assertCondition,
  ensureCommand,
  fetchCsrfToken,
  installDependencies,
  type PackedWorkspace,
  packNpmPackage,
  parseCommaSeparatedFlag,
  runChecked,
  type RuntimeName,
  scaffoldProject,
  startDevServer,
  stopDevServer,
  waitForRoute,
  withCsrfDoubleSubmit,
} from "./runtime-e2e-helpers.ts";
import { loadNpmCompatibilityArtifact } from "../ci/npm-compatibility-artifact.ts";
import { runCommand as runManagedCommand } from "../../src/platform/compat/process/command.ts";
import { withInstalledProbeCleanup } from "./installed-credential-probes.ts";
import {
  installedCredentialProcessFailure,
  installedRuntimeCredentialProbeProfile,
  runInstalledRuntimeCredentialProbes,
} from "./installed-runtime-credential-probes.ts";

export type { RuntimeName } from "./runtime-e2e-helpers.ts";

export interface WorkflowRunDetail {
  id?: string;
  status?: string;
  input?: Record<string, unknown>;
  nodeStates?: Record<string, { status?: string; error?: unknown }>;
  error?: unknown;
}

type ProviderMode = "black-hole" | "respond";

const VALID_RUNTIMES = new Set<RuntimeName>(["node", "bun", "deno"]);
const AGENT_MODEL = "anthropic/claude-haiku-4-5-20251001";
const ANTHROPIC_WIRE_MODEL = "claude-haiku-4-5-20251001";
const ANTHROPIC_API_KEY = "vf-runtime-critical-flow-key";
const WORKFLOW_ID = "content-pipeline";
const NODE_ID = "call-provider";
const APPLICATION_ROUTE_PAYLOAD = {
  ok: true,
  surface: "runtime-critical-flow",
};
const POLL_REQUEST_TIMEOUT_MS = 1_000;
const TERMINAL_STATUSES = new Set(["failed", "completed", "cancelled"]);

class UnexpectedTerminalRunError extends Error {}
class RunTerminatedBeforeProviderReceiptError extends Error {}

const REDACTED_LOCAL_PATH = "<REDACTED>";
const LOCAL_PATH_PATTERN =
  /(?:file:\/\/)?\/(?:private\/)?(?:tmp|var\/folders|Users|home|root)\/[^\s"'`<>)]*/g;
const FILE_URL_PATTERN = /file:\/\/\/[^\s"'`<>)]*/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

function fileUrlForPath(path: string): string {
  return new URL(`file://${path.startsWith("/") ? "" : "/"}${path}`).href;
}

export function sanitizeRuntimeCriticalFlowFailureText(
  text: string,
  roots: readonly string[] = [],
): string {
  let sanitized = text;
  const knownPaths = [...new Set(roots.filter((root) => root.length > 0))]
    .sort((left, right) => right.length - left.length);
  for (const path of knownPaths) {
    sanitized = sanitized
      .replace(new RegExp(escapeRegExp(path), "g"), REDACTED_LOCAL_PATH)
      .replace(
        new RegExp(escapeRegExp(fileUrlForPath(path)), "g"),
        REDACTED_LOCAL_PATH,
      );
  }
  return sanitized
    .replace(FILE_URL_PATTERN, REDACTED_LOCAL_PATH)
    .replace(LOCAL_PATH_PATTERN, REDACTED_LOCAL_PATH);
}

function sanitizeRuntimeCriticalFlowError(
  error: unknown,
  roots: readonly string[],
): Error {
  if (!(error instanceof Error)) {
    return new Error(
      sanitizeRuntimeCriticalFlowFailureText(String(error), roots),
    );
  }
  const sanitized = new Error(
    sanitizeRuntimeCriticalFlowFailureText(error.message, roots),
  );
  sanitized.name = error.name;
  if (typeof error.stack === "string") {
    sanitized.stack = sanitizeRuntimeCriticalFlowFailureText(
      error.stack,
      roots,
    );
  }
  return sanitized;
}

export function parseRuntimeSelection(args: string[]): RuntimeName[] {
  const requested = parseCommaSeparatedFlag(args, ["runtime", "runtimes"]);
  if (!requested) {
    return [...VALID_RUNTIMES];
  }

  const seen = new Set<string>();
  const runtimes: RuntimeName[] = [];
  for (const runtime of requested) {
    if (!VALID_RUNTIMES.has(runtime as RuntimeName)) {
      throw new Error(`Unknown runtime: ${runtime}`);
    }
    if (seen.has(runtime)) {
      throw new Error(`Duplicate runtime: ${runtime}`);
    }
    seen.add(runtime);
    runtimes.push(runtime as RuntimeName);
  }

  return runtimes;
}

export function parsePackedArtifactDirectory(
  args: string[],
): string | undefined {
  const inline = args.find((arg) => arg.startsWith("--packed-dir="));
  if (inline) {
    const directory = inline.slice("--packed-dir=".length);
    if (!directory) throw new Error("--packed-dir requires a directory");
    return directory;
  }
  const index = args.indexOf("--packed-dir");
  if (index < 0) return undefined;
  const directory = args[index + 1];
  if (!directory || directory.startsWith("--")) {
    throw new Error("--packed-dir requires a directory");
  }
  return directory;
}

export function artifactClaim(runtime: RuntimeName): string {
  switch (runtime) {
    case "node":
      return "packed npm consumer";
    case "bun":
      return "packed package consumer";
    case "deno":
      return "packed CLI";
  }
}

export async function loadPackedArtifactDirectory(
  directory: string,
): Promise<PackedWorkspace & { readonly manifestSha256: string }> {
  const packed = await loadNpmCompatibilityArtifact(directory);
  return {
    ...packed,
    root: await Deno.realPath(packed.root),
    extensions: await Promise.all(packed.extensions.map(async (extension) => ({
      ...extension,
      tarball: await Deno.realPath(extension.tarball),
    }))),
  };
}

function bodyContainsMarker(value: unknown, marker: string): boolean {
  if (typeof value === "string") {
    return value.includes(marker);
  }
  if (Array.isArray(value)) {
    return value.some((entry) => bodyContainsMarker(entry, marker));
  }
  if (value && typeof value === "object") {
    return Object.values(value).some((entry) =>
      bodyContainsMarker(entry, marker)
    );
  }
  return false;
}

export async function validateAnthropicRequest(
  request: Request,
  expectedMarker: string,
): Promise<void> {
  await validateAnthropicRequestMarkers(request, [expectedMarker]);
}

async function validateAnthropicRequestMarkers(
  request: Request,
  expectedMarkers: string[],
): Promise<{ marker: string; stream: boolean }> {
  const url = new URL(request.url);
  if (request.method !== "POST" || url.pathname !== "/v1/messages") {
    throw new Error(
      `Expected Anthropic request to be POST /v1/messages, got ${request.method} ${url.pathname}`,
    );
  }

  if (request.headers.get("x-api-key") !== ANTHROPIC_API_KEY) {
    throw new Error(
      "Anthropic request did not include the expected x-api-key header",
    );
  }

  if (request.headers.get("anthropic-version") !== "2023-06-01") {
    throw new Error(
      "Anthropic request did not include anthropic-version 2023-06-01",
    );
  }

  const contentType = request.headers.get("content-type")?.split(";", 1)[0]
    ?.trim().toLowerCase();
  if (contentType !== "application/json") {
    throw new Error(
      `Anthropic request content-type must be application/json, got ${
        contentType ?? "missing"
      }`,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new Error("Anthropic request body was not valid JSON");
  }

  const model = body && typeof body === "object"
    ? (body as { model?: unknown }).model
    : undefined;
  if (model !== ANTHROPIC_WIRE_MODEL) {
    throw new Error(
      `Expected Anthropic model ${ANTHROPIC_WIRE_MODEL}, got ${String(model)}`,
    );
  }

  const matchedMarker = expectedMarkers.find((marker) =>
    bodyContainsMarker(body, marker)
  );
  if (matchedMarker === undefined) {
    throw new Error(
      `Anthropic request body did not include marker ${
        expectedMarkers.join(" or ")
      }`,
    );
  }

  const stream = body && typeof body === "object"
    ? (body as { stream?: unknown }).stream === true
    : false;
  return { marker: matchedMarker, stream };
}

function isProviderValidationFailure(
  error: Error,
  state: ProviderState,
): boolean {
  return state.validationFailure() === error;
}

async function fetchWithTimeout(url: URL): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), POLL_REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

export async function waitForTerminalRun(
  url: URL,
  deadlineMs: number,
): Promise<WorkflowRunDetail> {
  const deadline = Date.now() + deadlineMs;
  let lastObservation = "none";

  async function observeRun(): Promise<WorkflowRunDetail | undefined> {
    const response = await fetchWithTimeout(url);
    const body = await response.text();
    if (!response.ok) {
      lastObservation = `HTTP ${response.status}: ${body.slice(0, 500)}`;
    } else {
      const detail = JSON.parse(body) as WorkflowRunDetail;
      lastObservation = JSON.stringify(detail).slice(0, 1_000);
      if (detail.status && TERMINAL_STATUSES.has(detail.status)) {
        if (detail.status !== "failed") {
          throw new UnexpectedTerminalRunError(
            `Run reached unexpected terminal status ${detail.status}: ${lastObservation}`,
          );
        }
        return detail;
      }
    }
    return undefined;
  }
  while (Date.now() < deadline) {
    try {
      const detail = await observeRun();
      if (detail) return detail;
    } catch (error) {
      if (
        error instanceof UnexpectedTerminalRunError
      ) {
        throw error;
      }
      lastObservation = error instanceof Error ? error.message : String(error);
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(
    `Run timed out before reaching terminal failure within ${deadlineMs}ms deadline; last observation: ${lastObservation}`,
  );
}

export function parseScopedResponseJson<T>(
  label: string,
  scope: "route/start" | "route/application-api" | "persistence/list",
  body: string,
): T {
  try {
    return JSON.parse(body) as T;
  } catch {
    throw new Error(
      `${label} ${scope}: response was not JSON: ${body.slice(0, 500)}`,
    );
  }
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

function parseProviderMode(args: string[]): ProviderMode {
  const value = parseCommaSeparatedFlag(args, ["provider-mode"])?.[0] ??
    "black-hole";
  if (value !== "black-hole" && value !== "respond") {
    throw new Error(`Unknown provider mode: ${value}`);
  }
  return value;
}

async function writeFixture(projectDir: string): Promise<void> {
  await Deno.remove(`${projectDir}/app/api/workflows`, { recursive: true })
    .catch(
      () => {},
    );
  await Deno.mkdir(`${projectDir}/app/api/workflows/[...path]`, {
    recursive: true,
  });
  await Deno.mkdir(`${projectDir}/app/api/ag-ui`, { recursive: true });
  await Deno.mkdir(`${projectDir}/app/api/critical-path`, { recursive: true });
  await Deno.mkdir(`${projectDir}/agents`, { recursive: true });
  await Deno.mkdir(`${projectDir}/lib`, { recursive: true });
  await Deno.mkdir(`${projectDir}/workflows`, { recursive: true });

  await Deno.writeTextFile(
    `${projectDir}/agents/content-agent.ts`,
    `import { agent } from "veryfront/agent";

export default agent({
  id: "content-agent",
  model: "${AGENT_MODEL}",
  system: "Return the marker you receive.",
  maxSteps: 1,
});
`,
  );
  await Deno.writeTextFile(
    `${projectDir}/workflows/content-pipeline.ts`,
    `import { agentStep, workflow } from "veryfront/workflow";
import { defineSchema } from "veryfront/schemas";

export default workflow({
  id: "${WORKFLOW_ID}",
  inputSchema: defineSchema((v) => v.object({ marker: v.string() }))(),
  steps: [
    agentStep("${NODE_ID}", "content-agent", {
      input: (context) => \`marker: \${(context.input as { marker: string }).marker}\`,
      timeout: "2s",
    }),
  ],
});
`,
  );
  await Deno.writeTextFile(
    `${projectDir}/lib/workflows.ts`,
    `import { getAgent, getAllAgentIds } from "veryfront/agent";
import { getTool } from "veryfront/tool";
import { createWorkflowClient, MemoryBackend, type Workflow } from "veryfront/workflow";
import "../agents/content-agent.ts";
import contentPipeline from "../workflows/content-pipeline.ts";

const globalScope = globalThis as typeof globalThis & {
  runtimeCriticalFlowWorkflowClient?: ReturnType<typeof createWorkflowClient>;
};

export const workflows = globalScope.runtimeCriticalFlowWorkflowClient ??= createWorkflowClient({
  backend: new MemoryBackend(),
  executor: {
    stepExecutor: {
      agentRegistry: { get: getAgent, list: getAllAgentIds },
      toolRegistry: { get: getTool },
    },
  },
});

workflows.register(contentPipeline as Workflow<unknown, unknown>);
`,
  );
  await Deno.writeTextFile(
    `${projectDir}/app/api/ag-ui/route.ts`,
    `import { createAgUiHandler } from "veryfront/agent";
import "../../../agents/content-agent.ts";

export const POST = createAgUiHandler("content-agent");
`,
  );
  await Deno.writeTextFile(
    `${projectDir}/app/api/critical-path/route.ts`,
    `export function GET(): Response {
  return Response.json(${JSON.stringify(APPLICATION_ROUTE_PAYLOAD)});
}
`,
  );
  await Deno.writeTextFile(
    `${projectDir}/app/api/workflows/[...path]/route.ts`,
    `import { createWorkflowHandler } from "veryfront/workflow";
import { workflows } from "../../../../lib/workflows.ts";

export const { GET, POST } = createWorkflowHandler(workflows, {
  authorize: () => "critical-flow-test",
});
`,
  );
}

interface ProviderState {
  received: string[];
  server: { shutdown(): Promise<void> };
  abort(): void;
  closed: Promise<void>;
  validationFailure(): Error | undefined;
  cancellationEvidence(): string | undefined;
  cancellation: Promise<string>;
  url: URL;
}

function stringifyError(value: unknown): string {
  return typeof value === "string" ? value : String(JSON.stringify(value));
}

export function parseAgUiTextDeltas(body: string): string[] {
  const deltas: string[] = [];
  for (const frame of body.split(/\r?\n\r?\n/)) {
    const lines = frame.split(/\r?\n/);
    const event = lines.find((line) => line.startsWith("event:"))
      ?.slice("event:".length).trim();
    if (event !== "TextMessageContent") continue;

    const data = lines.filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trimStart()).join("\n");
    let payload: unknown;
    try {
      payload = JSON.parse(data);
    } catch {
      throw new Error("AG-UI TextMessageContent event contained invalid JSON");
    }
    const delta = payload && typeof payload === "object"
      ? (payload as { delta?: unknown }).delta
      : undefined;
    if (typeof delta !== "string") {
      throw new Error("AG-UI TextMessageContent event omitted a string delta");
    }
    deltas.push(delta);
  }
  return deltas;
}

function anthropicStreamResponse(marker: string): Response {
  const messageId = `msg_${crypto.randomUUID().replaceAll("-", "")}`;
  const events = [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: messageId,
          type: "message",
          role: "assistant",
          model: ANTHROPIC_WIRE_MODEL,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
    ],
    [
      "content_block_start",
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
    ],
    [
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: marker },
      },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "message_delta",
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  ] as const;
  const body = events.map(([event, data]) =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  )
    .join("");

  return new Response(body, {
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function anthropicJsonResponse(marker: string): Response {
  return Response.json({
    id: `msg_${crypto.randomUUID().replaceAll("-", "")}`,
    type: "message",
    role: "assistant",
    model: ANTHROPIC_WIRE_MODEL,
    content: [{ type: "text", text: marker }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

export function assertListedRunFailure(
  label: string,
  list: { runs?: WorkflowRunDetail[] },
  runId: string,
): WorkflowRunDetail {
  const listed = list.runs?.find((run) => run.id === runId);
  if (listed === undefined) {
    throw new Error(
      `${label} persistence/list: failed run was not listed: ${
        JSON.stringify(list)
      }`,
    );
  }
  if (listed.status !== "failed") {
    throw new Error(
      `${label} persistence/list: listed run was not failed: ${
        JSON.stringify(listed)
      }`,
    );
  }

  const node = listed.nodeStates?.[NODE_ID];
  if (node?.status !== "failed") {
    throw new Error(
      `${label} persistence/list: ${NODE_ID} was not failed: ${
        JSON.stringify(listed)
      }`,
    );
  }

  const nodeError = stringifyError(node.error);
  assertCondition(
    nodeError.includes("timed out after 2000ms"),
    `${label} persistence/list: expected 2000ms timeout evidence for ${NODE_ID}, got ${nodeError}`,
  );

  return listed;
}

export async function waitForProviderCancellation(
  state: ProviderState,
  runtime: RuntimeName,
  timeoutMs = 1_500,
): Promise<void> {
  if (state.cancellationEvidence()) return;

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(
      () =>
        reject(
          new Error(
            `${runtime}/${
              artifactClaim(runtime)
            } provider/cancellation: provider request was not aborted by the client before cleanup within ${timeoutMs}ms`,
          ),
        ),
      timeoutMs,
    );
  });

  try {
    await Promise.race([state.cancellation, timeoutPromise]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

export async function startProvider(
  agentMarker: string,
  workflowMarker: string,
  mode: ProviderMode,
): Promise<ProviderState> {
  const received: string[] = [];
  let cleaning = false;
  let validationFailure: Error | undefined;
  let cancellationEvidence: string | undefined;
  let resolveCancellation!: (evidence: string) => void;
  const cancellation = new Promise<string>((resolve) => {
    resolveCancellation = resolve;
  });
  const pendingResponses = new Set<() => void>();
  const recordCancellation = () => {
    cancellationEvidence ??=
      "client connection closed pending provider response";
    resolveCancellation(cancellationEvidence);
  };
  const rememberFailure = (error: unknown) => {
    validationFailure = error instanceof Error
      ? error
      : new Error(String(error));
  };
  const nativeServer = createServer((incoming, outgoing) => {
    let blackHole = false;
    const release = () => {
      if (!outgoing.destroyed && !outgoing.writableEnded) {
        outgoing.writeHead(499);
        outgoing.end();
      }
    };
    outgoing.once("close", () => {
      pendingResponses.delete(release);
      // A completed response, server cleanup, and request-body completion
      // cannot supply physical client cancellation evidence.
      if (blackHole && !cleaning && !outgoing.writableEnded) {
        recordCancellation();
      }
    });
    const handle = async () => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of incoming) chunks.push(new Uint8Array(chunk));
      const length = chunks.reduce(
        (total, chunk) => total + chunk.byteLength,
        0,
      );
      const body = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const headers = new Headers();
      for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
        headers.append(
          incoming.rawHeaders[index]!,
          incoming.rawHeaders[index + 1]!,
        );
      }
      const request = new Request(
        new URL(incoming.url ?? "/", "http://127.0.0.1"),
        {
          method: incoming.method,
          headers,
          ...(incoming.method === "GET" || incoming.method === "HEAD"
            ? {}
            : { body }),
        },
      );
      let result: Response;
      try {
        const { marker, stream } = await validateAnthropicRequestMarkers(
          request,
          [
            agentMarker,
            workflowMarker,
          ],
        );
        received.push(marker);
        if (marker !== agentMarker && mode === "black-hole") {
          blackHole = true;
          pendingResponses.add(release);
          return; // Preserve the black hole before response headers are written.
        }
        result = stream
          ? anthropicStreamResponse(marker)
          : anthropicJsonResponse(marker);
      } catch (error) {
        rememberFailure(error);
        result = Response.json({ error: validationFailure!.message }, {
          status: 400,
        });
      }
      const bytes = new Uint8Array(await result.arrayBuffer());
      if (outgoing.destroyed) return;
      const responseHeaders = Object.fromEntries(result.headers);
      outgoing.writeHead(result.status, responseHeaders);
      outgoing.end(bytes);
    };
    void handle().catch((error) => {
      rememberFailure(error);
      outgoing.destroy();
    });
  });
  const closed = new Promise<void>((resolve) =>
    nativeServer.once("close", resolve)
  );
  nativeServer.on("error", rememberFailure);
  await new Promise<void>((resolve, reject) => {
    nativeServer.once("error", reject);
    nativeServer.listen(0, "127.0.0.1", () => {
      nativeServer.off("error", reject);
      resolve();
    });
  });
  const address = nativeServer.address();
  if (address === null || typeof address === "string") {
    nativeServer.close();
    throw new Error("Provider did not expose its native loopback address");
  }
  const abort = () => {
    cleaning = true;
    for (const release of pendingResponses) release();
    pendingResponses.clear();
  };
  let shutdown: Promise<void> | undefined;
  return {
    received,
    server: {
      shutdown() {
        abort();
        shutdown ??= new Promise<void>((resolve, reject) => {
          nativeServer.close((error) => error ? reject(error) : resolve());
        });
        return shutdown;
      },
    },
    abort,
    closed,
    validationFailure: () => validationFailure,
    cancellationEvidence: () => cancellationEvidence,
    cancellation,
    url: new URL(`http://127.0.0.1:${address.port}/v1`),
  };
}

export async function waitForProviderReceipt(
  state: ProviderState,
  runtime: RuntimeName,
  detailUrl: URL,
  expectedMarker?: string,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  let lastRun = "none";
  function receiptObserved(): boolean {
    return expectedMarker === undefined
      ? state.received.length > 0
      : state.received.includes(expectedMarker);
  }
  async function inspectRun(): Promise<boolean> {
    const response = await fetch(detailUrl, {
      signal: AbortSignal.timeout(1_000),
    });
    const body = await response.text();
    lastRun = `HTTP ${response.status}: ${body.slice(0, 1_000)}`;
    if (response.ok) {
      const detail = JSON.parse(body) as WorkflowRunDetail;
      const validationFailure = state.validationFailure();
      if (validationFailure) throw validationFailure;
      if (detail.status && TERMINAL_STATUSES.has(detail.status)) {
        if (receiptObserved()) return true;
        throw new RunTerminatedBeforeProviderReceiptError(
          `${runtime}/${
            artifactClaim(runtime)
          } provider/request: run terminated before provider receipt: ${
            JSON.stringify(detail)
          }`,
        );
      }
    }
    return false;
  }
  function rememberRunFailure(error: unknown): void {
    if (
      error instanceof Error &&
      isProviderValidationFailure(error, state)
    ) {
      throw error;
    }
    if (
      error instanceof RunTerminatedBeforeProviderReceiptError
    ) {
      throw error;
    }
    lastRun = error instanceof Error ? error.message : String(error);
  }
  while (Date.now() < deadline) {
    const validationFailure = state.validationFailure();
    if (validationFailure) throw validationFailure;
    if (receiptObserved()) return;
    try {
      if (await inspectRun()) return;
    } catch (error) {
      rememberRunFailure(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(
    `${runtime}/${
      artifactClaim(runtime)
    } provider/request: provider was not reached; last run: ${lastRun}`,
  );
}

function scopedLogs(server: { stdout: string[]; stderr: string[] }): string {
  const stdout = server.stdout.join("").slice(-4_000).trim();
  const stderr = server.stderr.join("").slice(-4_000).trim();
  return [
    stdout ? `stdout:\n${stdout}` : "",
    stderr ? `stderr:\n${stderr}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * POST as the browser these routes are written for does.
 *
 * `createAgUiHandler` and `createWorkflowHandler` are mounted at project API
 * paths, so the project's `security.csrf` gate covers them in every
 * environment, deployed and local alike. The framework's own React clients
 * satisfy it by echoing the issued cookie back in the header; this harness has
 * to do the same or it is testing a shape no real caller has.
 */
async function postJson(
  url: URL,
  body: unknown,
  csrfToken: string,
): Promise<Response> {
  return await fetch(url, {
    method: "POST",
    headers: withCsrfDoubleSubmit(csrfToken, {
      "content-type": "application/json",
    }),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
}

async function assertApplicationPage(
  rootUrl: URL,
  label: string,
  scope: "route/page" | "server/post-timeout",
): Promise<void> {
  const response = await fetch(rootUrl, { signal: AbortSignal.timeout(5_000) });
  const body = await response.text();
  assertCondition(
    response.ok,
    `${label} ${scope}: root returned HTTP ${response.status}`,
  );
  assertCondition(
    body.includes("Content Pipeline"),
    `${label} ${scope}: root omitted expected application content`,
  );
}

async function assertApplicationApi(
  rootUrl: URL,
  label: string,
): Promise<void> {
  const response = await fetch(new URL("/api/critical-path", rootUrl), {
    signal: AbortSignal.timeout(5_000),
  });
  const body = await response.text();
  assertCondition(
    response.ok,
    `${label} route/application-api: HTTP ${response.status} ${
      body.slice(0, 500)
    }`,
  );
  const parsed = parseScopedResponseJson<Record<string, unknown>>(
    label,
    "route/application-api",
    body,
  );
  assertCondition(
    JSON.stringify(parsed) === JSON.stringify(APPLICATION_ROUTE_PAYLOAD),
    `${label} route/application-api: unexpected payload ${body.slice(0, 500)}`,
  );
}

async function assertAgentRoute(
  rootUrl: URL,
  label: string,
  marker: string,
  csrfToken: string,
): Promise<void> {
  const response = await postJson(new URL("/api/ag-ui", rootUrl), {
    messages: [{
      id: `message-${crypto.randomUUID()}`,
      role: "user",
      parts: [{ type: "text", text: marker }],
    }],
  }, csrfToken);
  const body = await response.text();
  assertCondition(
    response.ok,
    `${label} route/agent: HTTP ${response.status} ${body.slice(0, 500)}`,
  );
  assertCondition(
    response.headers.get("content-type")?.includes("text/event-stream") ===
      true,
    `${label} route/agent: expected text/event-stream response`,
  );
  assertCondition(
    parseAgUiTextDeltas(body).join("").includes(marker),
    `${label} route/agent: assistant text omitted provider marker`,
  );
  assertCondition(
    body.includes("event: RunFinished"),
    `${label} route/agent: response omitted terminal RunFinished event`,
  );
}

async function checkInstalledRuntimeCredentialBoundary(
  projectDir: string,
  runtime: RuntimeName,
): Promise<void> {
  // Deno's existing consumer extracts and installs this same canonical npm
  // package. Its self-reference symlink resolves the public package exports.
  const consumer = runtime === "deno"
    ? `${projectDir}/.veryfront-packed-cli/package`
    : projectDir;
  const report = await runInstalledRuntimeCredentialProbes({
    runtime,
    githubActions: Deno.env.get("GITHUB_ACTIONS"),
    runnerOs: Deno.env.get("RUNNER_OS"),
    execute: async (fixture) => {
      const directory = await Deno.makeTempDir({
        dir: consumer,
        prefix: "credential-probe-",
      });
      return await withInstalledProbeCleanup(async () => {
        const wrapper = "native-credential-runtime-probe.mjs";
        for (const file of [wrapper, fixture]) {
          await Deno.copyFile(
            new URL(
              `../../tests/integration/agent/fixtures/${file}`,
              import.meta.url,
            ),
            `${directory}/${file}`,
          );
        }
        const program = `${directory}/${wrapper}`;
        if (runtime === "bun") {
          // An explicit owned config prevents project preload settings. Bun
          // 1.3.6 rejects an empty preload array, so leave that setting absent.
          await Deno.writeTextFile(
            `${directory}/bunfig.toml`,
            "env = false\n",
          );
        }
        function probeArguments(): string[] {
          if (runtime === "deno") {
            return [
              "run",
              "--no-config",
              "--node-modules-dir=manual",
              "--cached-only",
              `--allow-read=${consumer}`,
              "--allow-env",
              "--deny-net",
              program,
              fixture,
            ];
          }
          if (runtime === "bun") {
            return [
              "run",
              `--config=${directory}/bunfig.toml`,
              "--no-env-file",
              "--no-install",
              program,
              fixture,
            ];
          }
          return [program, fixture];
        }
        const args = probeArguments();
        const output = await runManagedCommand(runtime, {
          args,
          cwd: consumer,
          clearEnv: true,
          env: {
            PATH: Deno.env.get("PATH") ?? "",
            HOME: directory,
            TMPDIR: directory,
            DENO_DIR: `${directory}/deno-cache`,
            NODE_ENV: "production",
            VF_DISABLE_LRU_INTERVAL: "1",
          },
          capture: true,
          timeoutMs: 45_000,
          maxOutputBytes: 8192,
          terminateProcessTreeOnExit: true,
        });
        if (
          !output.success || output.outputTruncated === true ||
          typeof output.stdout !== "string" || typeof output.stderr !== "string"
        ) {
          throw installedCredentialProcessFailure(runtime, fixture, output);
        }
        return {
          code: output.code,
          stdout: output.stdout,
          stderr: output.stderr,
        };
      }, () => Deno.remove(directory, { recursive: true }));
    },
  });
  console.log(JSON.stringify(report));
}

async function assertRuntimeJourney(
  workDir: string,
  packed: PackedWorkspace,
  runtime: RuntimeName,
  providerMode: ProviderMode,
  credentialProbes: boolean,
): Promise<void> {
  const label = `${runtime}/${artifactClaim(runtime)}`;
  const scenarioId = `${runtime}-${crypto.randomUUID()}`;
  const agentMarker = `runtime-critical-agent-${scenarioId}`;
  const workflowMarker = `runtime-critical-workflow-${scenarioId}`;
  const provider = await startProvider(
    agentMarker,
    workflowMarker,
    providerMode,
  );
  let server:
    | ReturnType<typeof startDevServer>
    | undefined;
  try {
    console.log(`${label}: scaffold`);
    const projectDir = await scaffoldProject(
      workDir,
      packed,
      "agentic-workflow",
      runtime,
    );
    await writeFixture(projectDir);

    console.log(`${label}: install`);
    await installDependencies(projectDir, runtime, workDir);

    if (credentialProbes) {
      await checkInstalledRuntimeCredentialBoundary(projectDir, runtime);
    }

    const port = allocatePort();
    server = startDevServer(projectDir, runtime, port, {
      ANTHROPIC_API_KEY,
      ANTHROPIC_BASE_URL: provider.url.toString(),
      VERYFRONT_HOST_ALLOW_INTERNAL_EGRESS: "true",
    });

    const rootUrl = new URL(`http://127.0.0.1:${port}/`);
    console.log(`${label}: readiness ${rootUrl}`);
    await waitForRoute(rootUrl.toString(), 60_000);
    await assertApplicationPage(rootUrl, label, "route/page");
    await assertApplicationApi(rootUrl, label);

    // Every mutation below is a project API route behind the project's own
    // CSRF gate, which local development enforces exactly as a deployed build
    // does. Reading the token here proves the dev server issues it, and the
    // mutations then prove the double-submit round trip works in a packed CLI.
    const csrfToken = await fetchCsrfToken(rootUrl);
    assertCondition(
      csrfToken.length > 0,
      `${label} route/csrf: the dev server served no __Host-vf_csrf cookie on its HTML document`,
    );

    await assertAgentRoute(rootUrl, label, agentMarker, csrfToken);
    assertCondition(
      provider.received.filter((marker) => marker === agentMarker).length === 1,
      `${label} provider/request: expected exactly one direct-agent request`,
    );

    const startUrl = new URL(`/api/workflows/${WORKFLOW_ID}/start`, rootUrl);
    const startedAt = Date.now();
    const startResponse = await postJson(startUrl, {
      input: { marker: workflowMarker },
    }, csrfToken);
    const startBody = await startResponse.text();
    assertCondition(
      startResponse.ok,
      `${label} route/start: HTTP ${startResponse.status} ${
        startBody.slice(0, 500)
      }`,
    );
    const started = parseScopedResponseJson<{
      runId?: unknown;
      id?: unknown;
    }>(label, "route/start", startBody);
    const runId = started.runId ?? started.id;
    if (typeof runId !== "string" || runId.length === 0) {
      throw new Error(`${label} route/start: response omitted runId`);
    }
    const runIdString = runId;

    const detailUrl = new URL(`/api/workflows/runs/${runIdString}`, rootUrl);
    await waitForProviderReceipt(
      provider,
      runtime,
      detailUrl,
      workflowMarker,
    );
    assertCondition(
      provider.received.filter((marker) => marker === workflowMarker).length ===
        1,
      `${label} provider/request: expected exactly one workflow request`,
    );

    const detail = await waitForTerminalRun(
      detailUrl,
      10_000,
    );
    const elapsedMs = Date.now() - startedAt;

    if (providerMode === "respond") {
      throw new Error(
        `${label} negative control expected timeout failure, but provider-mode=respond should complete: ${
          JSON.stringify(detail)
        }`,
      );
    }

    assertCondition(
      detail.status === "failed",
      `${label} persistence/detail: run was not failed`,
    );
    const node = detail.nodeStates?.[NODE_ID];
    if (node?.status !== "failed") {
      throw new Error(
        `${label} persistence/detail: ${NODE_ID} was not failed: ${
          JSON.stringify(detail)
        }`,
      );
    }
    const nodeError = stringifyError(node.error);
    assertCondition(
      nodeError.includes("timed out after 2000ms"),
      `${label} timeout/cancellation: expected 2000ms timeout evidence, got ${nodeError}`,
    );
    assertCondition(
      elapsedMs >= 1_750 && elapsedMs < 10_000,
      `${label} timeout/cancellation: elapsed ${elapsedMs}ms outside expected bounds`,
    );
    await waitForProviderCancellation(provider, runtime);

    const listResponse = await fetch(
      new URL(`/api/workflows/runs?workflowId=${WORKFLOW_ID}`, rootUrl),
      { signal: AbortSignal.timeout(5_000) },
    );
    const listBody = await listResponse.text();
    assertCondition(
      listResponse.ok,
      `${label} persistence/list: HTTP ${listResponse.status} ${
        listBody.slice(0, 500)
      }`,
    );
    const list = parseScopedResponseJson<{ runs?: WorkflowRunDetail[] }>(
      label,
      "persistence/list",
      listBody,
    );
    assertListedRunFailure(label, list, runIdString);

    await assertApplicationPage(rootUrl, label, "server/post-timeout");
  } catch (error) {
    if (server) await stopDevServer(server);
    const logs = server ? scopedLogs(server) : "";
    throw new Error(
      [
        `${label} failed`,
        error instanceof Error ? error.message : String(error),
        logs,
      ].filter(Boolean).join("\n\n"),
    );
  } finally {
    if (server) await stopDevServer(server);
    provider.abort();
    await provider.server.shutdown().catch(() => {});
    await provider.closed.catch(() => {});
  }
}

export async function runRuntimeInferenceCriticalFlow(
  args = Deno.args,
): Promise<void> {
  const rootDir = new URL("../../", import.meta.url).pathname.replace(
    /\/$/,
    "",
  );
  const runtimes = parseRuntimeSelection(args);
  const providerMode = parseProviderMode(args);
  const keepWorkDir = hasFlag(args, "keep");
  const skipBuild = hasFlag(args, "skip-build");
  const packedDirectory = parsePackedArtifactDirectory(args);
  const workDir = await Deno.makeTempDir({
    prefix: "veryfront-runtime-critical-flow-",
  });

  console.log(`runtimes: ${runtimes.join(", ")}`);
  console.log(`provider mode: ${providerMode}`);

  async function prepareRuntimeArtifact() {
    await ensureCommand("npm");
    await ensureCommand("node");
    if (runtimes.includes("bun")) await ensureCommand("bun");
    if (runtimes.includes("deno")) await ensureCommand("deno");

    if (!packedDirectory && !skipBuild) {
      console.log("build npm package");
      await runChecked("deno", ["task", "build:npm"], {
        cwd: rootDir,
        timeoutMs: 300_000,
      });
    }

    const packed = packedDirectory
      ? await loadPackedArtifactDirectory(packedDirectory)
      : await packNpmPackage(rootDir, workDir);
    // Invalid explicit artifacts fail before optional CI environment access.
    const credentialProbes = installedRuntimeCredentialProbeProfile({
      githubActions: Deno.env.get("GITHUB_ACTIONS"),
      githubJob: Deno.env.get("GITHUB_JOB"),
    });
    if (credentialProbes && !packedDirectory) {
      throw new Error(
        "Installed credential runtime checks require the canonical package artifact",
      );
    }
    const displayRoots = [rootDir, workDir, packed.root];
    for (const extension of packed.extensions) {
      displayRoots.push(extension.tarball);
    }
    if ("manifestSha256" in packed) {
      console.log(
        `npm compatibility manifest SHA-256: ${packed.manifestSha256}`,
      );
    } else {
      console.log("pack npm package");
    }

    return { packed, credentialProbes, displayRoots };
  }
  try {
    try {
      const { packed, credentialProbes, displayRoots } =
        await prepareRuntimeArtifact();
      try {
        for (const runtime of runtimes) {
          await assertRuntimeJourney(
            workDir,
            packed,
            runtime,
            providerMode,
            credentialProbes,
          );
          console.log(`${runtime}/${artifactClaim(runtime)}: passed`);
        }
      } catch (error) {
        throw sanitizeRuntimeCriticalFlowError(error, displayRoots);
      }
    } catch (error) {
      throw sanitizeRuntimeCriticalFlowError(error, [
        rootDir,
        workDir,
        ...(packedDirectory ? [packedDirectory] : []),
      ]);
    }
  } finally {
    if (keepWorkDir) {
      console.log(`kept work dir: ${workDir}`);
    } else {
      await Deno.remove(workDir, { recursive: true }).catch(() => {});
    }
  }
}

if (import.meta.main) {
  await runRuntimeInferenceCriticalFlow();
}
