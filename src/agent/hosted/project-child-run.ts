import { isReservedPlatformToolName } from "#veryfront/tool/platform-tool-policy.ts";
import { waitForHostedChildStatusPoll } from "./child-status-poll.ts";
import { agentLogger } from "#veryfront/utils";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { getRuntimeAgentRuntimeOverridesSchema } from "../runtime/agent-invocation-contract.ts";
import { createVeryfrontApiRequestUrlResolver } from "#veryfront/platform/adapters/veryfront-api-url.ts";
import { filenameToId } from "#veryfront/discovery/discovery-utils.ts";
import {
  buildInvokeAgentChildRunProgressEvents,
  type InvokeAgentChildRunProgressEvent,
} from "../child-run/invoke-agent-child-runs.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import type { HostedChildForkToolInput } from "./child-tool-input.ts";

export type ProjectChildSelection = {
  filterStreamedPII?: boolean;
  signal?: AbortSignal;
  observationDeadline?: AbortSignal;
  publishParentRunEvents?: (events: InvokeAgentChildRunProgressEvent[]) => Promise<void> | void;
  /** Called when the child runs as its own project run. */
  onAdmitted?: () => void;
  overrides: Partial<
    Pick<
      HostedChildForkToolInput,
      "model" | "temperature" | "max_steps" | "thinking" | "tools" | "description"
    >
  >;
  resolveTools: () => Promise<ResolvedProjectTools | undefined>;
};

type ResolvedProjectTools = {
  names?: readonly string[];
  excluded: readonly string[];
  defaultMaxSteps?: number;
};

const getToolCatalog = defineSchema((v) =>
  v.object({ data: v.array(v.object({ id: v.string(), source_path: v.string().optional() })) })
);
const getRun = defineSchema((v) =>
  v.object({
    id: v.string().uuid(),
    run_id: v.string().min(1),
    project_id: v.string(),
    parent_run_id: v.string(),
    target: v.object({ type: v.literal("agent"), id: v.string() }),
    status: v.enum(["pending", "running", "waiting", "completed", "failed", "cancelled"]),
    conversation_id: v.string().uuid(),
    output_message_id: v.string().uuid(),
    output: v.unknown().optional(),
    error: v.object({ code: v.string(), message: v.string() }).optional(),
  })
);

type ProjectChildRequest = {
  apiUrl: string;
  authToken: string;
  fetch: typeof fetch;
  projectId: string;
  parentId: string;
  agentId: string;
  toolCallId: string;
  prompt: string;
  branchId?: string | null;
  idempotencyKey: string;
  selection: ProjectChildSelection;
};

function request(input: ProjectChildRequest, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("Authorization", "Bearer " + input.authToken);
  const timeout = AbortSignal.timeout(15000);
  const signal = input.selection.signal;
  return input.fetch(createVeryfrontApiRequestUrlResolver(input.apiUrl)(path), {
    ...init,
    headers,
    redirect: "error",
    signal: init.signal ?? (signal ? AbortSignal.any([signal, timeout]) : timeout),
  });
}

async function resolveProjectSelection(input: ProjectChildRequest) {
  const selection = await input.selection.resolveTools();
  if (!selection) return undefined;
  const candidate = (name: string) =>
    !isReservedPlatformToolName(name) && !selection.excluded.includes(name);
  if (selection.names && !selection.names.some(candidate)) return undefined;
  // A bare name can shadow a platform tool. If the catalog is unavailable,
  // guessing inherited execution could select a different implementation.
  const query = input.branchId
    ? "?" +
      new URLSearchParams({
        source_target_kind: "preview_branch",
        target_branch_id: input.branchId,
      })
    : "";
  const response = await request(
    input,
    "/projects/" + encodeURIComponent(input.projectId) + "/tools" + query,
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Cannot read project tools for the saved agent.");
  }
  const catalog = getToolCatalog().safeParse(await response.json());
  if (!catalog.success) throw new Error("Invalid project tool catalog.");
  const selected = (name: string) =>
    candidate(name) && (!selection.names || selection.names.includes(name));
  for (const { id, source_path } of catalog.data.data) {
    if (selected(id)) return selection;
    // Files without an explicit ID register under their camelCase file name.
    const implicit = [".ts", ".tsx"].some((ext) => source_path?.endsWith("/" + id + ext));
    if (implicit && source_path && selected(filenameToId(source_path))) {
      return selection;
    }
  }
  return undefined;
}

function projectConfig(
  { overrides, filterStreamedPII }: ProjectChildSelection,
  { names, defaultMaxSteps }: ResolvedProjectTools,
) {
  const { tools, model, thinking, max_steps, temperature } = overrides;
  if (temperature !== undefined) {
    throw new Error("Project agent runs do not support a temperature override.");
  }
  const parsed = getRuntimeAgentRuntimeOverridesSchema().safeParse({
    ...(filterStreamedPII === true ? { filterStreamedPII: true } : {}),
    allowedTools: tools === undefined ? undefined : names,
    thinking: thinking === 0 ? false : thinking,
    maxSteps: max_steps === undefined ? undefined : Math.max(max_steps, defaultMaxSteps ?? 0),
  });
  if (!parsed.success) throw new Error("Invalid project agent runtime overrides.");
  return {
    conversation_mode: "create_new",
    forwarded_props: { model, runtimeOverrides: parsed.data },
  };
}

const getChildren = defineSchema((v) =>
  v.object({
    data: v.array(
      v.object({
        trigger: v.object({ type: v.string(), tool_call_id: v.string().optional() }).optional(),
        metadata: v.object({ invoke_agent_request: v.unknown().optional() }).optional(),
      }).passthrough(),
    ),
    page_info: v.object({ next: v.string().min(1).nullable() }),
  })
);

async function findInvocation(input: ProjectChildRequest) {
  const params = new URLSearchParams({ limit: "100" });
  const path = "/runs/" + encodeURIComponent(input.parentId) + "/child-runs?";
  const seen = new Set<string>();
  while (true) {
    const response = await request(input, path + params);
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Cannot recover child admission (" + response.status + ").");
    }
    const page = getChildren().safeParse(await response.json());
    if (!page.success) throw new Error("Invalid child run page.");
    const child = page.data.data.find(({ trigger }) =>
      trigger?.type === "agent" && trigger.tool_call_id === input.toolCallId
    );
    if (child) return child;
    const cursor = page.data.page_info.next;
    if (!cursor) return undefined;
    if (seen.has(cursor)) throw new Error("Invalid child run cursor.");
    seen.add(cursor);
    params.set("cursor", cursor);
  }
}

// A fresh worker has no local receipt. The parent and tool call identify the
// admission. Only a project dispatch carries the original caller input digest.
// Unmarked children must replay through the inherited credential exchange.
async function findAdmission(input: ProjectChildRequest, digest: string) {
  const child = await findInvocation(input);
  if (!child) return undefined;
  const original = child.metadata?.invoke_agent_request;
  if (original === undefined) return "inherited";
  if (original !== digest) throw new Error("Project child invocation mismatch.");
  return boundChild(child, input);
}

type RunIdentity = {
  id: string;
  run_id: string;
  conversation_id: string;
  output_message_id: string;
};
class ProjectChildBindingError extends Error {}

async function readChild(
  response: Response,
  input: ProjectChildRequest,
  expected?: RunIdentity,
) {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Project agent run request failed (" + response.status + ").");
  }
  return boundChild(await response.json(), input, expected);
}

function boundChild(
  value: unknown,
  input: ProjectChildRequest,
  expected?: RunIdentity,
) {
  const parsed = getRun().safeParse(value);
  if (
    !parsed.success || parsed.data.parent_run_id !== input.parentId ||
    parsed.data.project_id !== input.projectId || parsed.data.target.id !== input.agentId ||
    (expected && (parsed.data.id !== expected.id || parsed.data.run_id !== expected.run_id ||
      parsed.data.conversation_id !== expected.conversation_id ||
      parsed.data.output_message_id !== expected.output_message_id))
  ) throw new ProjectChildBindingError("Project child run binding mismatch");
  return parsed.data;
}

type Child = ReturnType<typeof boundChild>;
type TerminalChild = Child & { status: "completed" | "failed" | "cancelled" };

function terminal(run: Child): run is TerminalChild {
  return run.status === "completed" || run.status === "failed" || run.status === "cancelled";
}

/** Losing observation does not establish a remote terminal outcome. */
export class ProjectChildObservationError extends Error {
  readonly identifiers;
  constructor(run: Child, message: string) {
    super(message);
    this.identifiers = {
      childCanonicalRunId: run.id,
      childRunId: run.run_id,
      childConversationId: run.conversation_id,
      childMessageId: run.output_message_id,
    };
  }
}

async function observe(input: ProjectChildRequest, admitted: Child, signal: AbortSignal) {
  const path = "/runs/" + admitted.id;
  // The stream is a wakeup, never evidence of an outcome. A closed or
  // unavailable stream falls back to the same canonical resource.
  try {
    signal.throwIfAborted();
    const stream = await request(input, path + "/stream", {
      headers: { Accept: "text/event-stream" },
      signal,
    });
    if (stream.ok && stream.body) await stream.body.pipeTo(new WritableStream(), { signal });
    else await stream.body?.cancel();
  } catch {
    signal.throwIfAborted();
  }
  let failures = 0;
  while (true) {
    signal.throwIfAborted();
    const response = await request(input, path, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    }).catch(() => undefined);
    if (!response || response.status >= 500) {
      await response?.body?.cancel();
      if (++failures >= 3) throw new Error("Cannot observe project agent run.");
    } else {
      const current = await readChild(response, input, admitted);
      if (terminal(current)) return current;
      failures = 0;
    }
    await waitForHostedChildStatusPoll(2000, signal);
  }
}

async function cancelChild(input: ProjectChildRequest, admitted: Child) {
  // The parent signal may already be aborted. Never retry a cancellation
  // write. A concurrent completion wins and is read from the canonical run.
  const path = "/runs/" + admitted.id;
  const signal = AbortSignal.timeout(15000);
  try {
    const response = await request(input, path + "/cancel", {
      method: "POST",
      signal,
      headers: { "Idempotency-Key": "cancel:" + input.idempotencyKey },
    });
    const run = await readChild(response, input, admitted);
    if (terminal(run)) return run;
  } catch {
    // A conflict or lost response may follow a committed terminal transition.
  }
  const current = await readChild(await request(input, path, { signal }), input, admitted);
  return terminal(current) ? current : undefined;
}

function projectRuntime(input: ProjectChildRequest) {
  return input.branchId
    ? { type: "preview_branch" as const, id: input.branchId }
    : { type: "main_branch" as const };
}

async function admitProjectChild(input: ProjectChildRequest) {
  const { model, tools, max_steps, temperature, thinking } = input.selection.overrides;
  const digest = await computeHash(JSON.stringify([
    input.prompt,
    input.branchId,
    model,
    tools,
    max_steps,
    temperature,
    thinking,
    ...(input.selection.filterStreamedPII === true ? [true] : []),
  ]));
  const existing = await findAdmission(input, digest);
  if (existing === "inherited") return undefined;
  if (existing) return existing;
  const selection = await resolveProjectSelection(input);
  if (!selection) return undefined;
  input.selection.signal?.throwIfAborted();
  // Once sent, collect the receipt even on parent abort so cancellation can
  // name the admitted child. Never repeat a POST with an unknown outcome.
  const response = await request(input, "/runs", {
    method: "POST",
    signal: AbortSignal.timeout(15000),
    headers: { "Content-Type": "application/json", "Idempotency-Key": input.idempotencyKey },
    body: JSON.stringify({
      project_id: input.projectId,
      target: { type: "agent", id: input.agentId },
      parent_run_id: input.parentId,
      tool_call_id: input.toolCallId,
      input: input.prompt,
      metadata: { invoke_agent_request: digest },
      config: projectConfig(input.selection, selection),
      execution: { runtime: projectRuntime(input) },
    }),
  });
  return readChild(response, input);
}

async function publishProgress(
  input: ProjectChildRequest,
  admitted: Child,
  status: "pending" | TerminalChild["status"],
) {
  try {
    await input.selection.publishParentRunEvents?.([...buildInvokeAgentChildRunProgressEvents({
      toolCallId: input.toolCallId,
      childConversationId: admitted.conversation_id,
      childMessageId: admitted.output_message_id,
      childAgentId: input.agentId,
      childCanonicalRunId: admitted.id,
      childRunId: admitted.run_id,
      description: input.selection.overrides.description,
      runtimeTargetKind: projectRuntime(input).type,
      targetBranchId: input.branchId,
      status,
    })]);
  } catch {
    agentLogger.warn("Could not publish project child progress", { runId: admitted.id, status });
  }
}

async function waitForOutcome(input: ProjectChildRequest, admitted: Child): Promise<TerminalChild> {
  if (terminal(admitted)) return admitted;
  const timeout = input.selection.observationDeadline ?? AbortSignal.timeout(600_000);
  const signal = input.selection.signal
    ? AbortSignal.any([input.selection.signal, timeout])
    : timeout;
  try {
    return await observe(input, admitted, signal);
  } catch (error) {
    const outcome = await cancelChild(input, admitted).catch(() => undefined);
    if (!outcome) {
      await publishProgress(input, admitted, "failed");
      const reason = error instanceof ProjectChildBindingError
        ? error.message
        : "Project agent observation interrupted";
      throw new ProjectChildObservationError(
        admitted,
        reason + ". Cancellation unconfirmed. Check the existing run before retrying.",
      );
    }
    return outcome;
  }
}

/** The project runtime owns execution, event writing and finalization. Only its terminal result returns. */
export async function runProjectChild(input: ProjectChildRequest) {
  const admitted = await admitProjectChild(input);
  if (!admitted) return undefined;
  input.selection.onAdmitted?.();
  await publishProgress(input, admitted, "pending");
  const run = await waitForOutcome(input, admitted);
  if (run.status === "completed" && run.output === undefined) {
    await publishProgress(input, admitted, "failed");
    throw new ProjectChildObservationError(admitted, "Project agent run did not return an output.");
  }
  await publishProgress(input, admitted, run.status);
  return {
    runId: run.run_id,
    canonicalRunId: run.id,
    conversationId: run.conversation_id,
    messageId: run.output_message_id,
    status: run.status,
    output: run.output,
    error: run.error,
  };
}
