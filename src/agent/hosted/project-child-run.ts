import { createVeryfrontApiRequestUrlResolver } from "#veryfront/platform/adapters/veryfront-api-url.ts";
import { filenameToId } from "#veryfront/discovery/discovery-utils.ts";
import {
  buildInvokeAgentChildRunProgressEvents,
  type InvokeAgentChildRunProgressEvent,
} from "../child-run/invoke-agent-child-runs.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import type { HostedChildForkToolInput } from "./child-tool-input.ts";

export type ProjectChildSelection = {
  signal?: AbortSignal;
  publishParentRunEvents?: (events: InvokeAgentChildRunProgressEvent[]) => Promise<void> | void;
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
  if (!selection || selection.names?.length === 0) return undefined;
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
    !selection.excluded.includes(name) && (!selection.names || selection.names.includes(name));
  for (const { id, source_path } of catalog.data.data) {
    if (selected(id)) return selection;
    // Files without an explicit ID register under their camelCase file name.
    if (source_path?.endsWith("/" + id + ".ts") && selected(filenameToId(source_path))) {
      return selection;
    }
  }
  return undefined;
}

function projectConfig(
  { overrides }: ProjectChildSelection,
  { names, defaultMaxSteps }: ResolvedProjectTools,
) {
  const { tools, model, thinking, max_steps, temperature } = overrides;
  if (temperature !== undefined) {
    throw new Error("Project agent runs do not support a temperature override.");
  }
  return {
    conversation_mode: "create_new",
    forwarded_props: {
      model,
      runtimeOverrides: {
        allowedTools: tools === undefined ? undefined : names,
        thinking: thinking === 0 ? false : thinking,
        maxSteps: max_steps === undefined ? undefined : Math.max(max_steps, defaultMaxSteps ?? 0),
      },
    },
  };
}

async function readChild(
  response: Response,
  input: ProjectChildRequest,
  expected?: { id: string; run_id: string; conversation_id: string; output_message_id: string },
) {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Project agent run request failed (" + response.status + ").");
  }
  const parsed = getRun().safeParse(await response.json());
  if (
    !parsed.success || parsed.data.parent_run_id !== input.parentId ||
    parsed.data.project_id !== input.projectId || parsed.data.target.id !== input.agentId ||
    (expected && (parsed.data.id !== expected.id || parsed.data.run_id !== expected.run_id ||
      parsed.data.conversation_id !== expected.conversation_id ||
      parsed.data.output_message_id !== expected.output_message_id))
  ) throw new Error("Project child run binding mismatch");
  return parsed.data;
}

/** The project runtime owns execution, event writing and finalization. Only its terminal result returns. */
export async function runProjectChild(input: ProjectChildRequest) {
  const selection = await resolveProjectSelection(input);
  if (!selection) return undefined;
  const runtime = input.branchId
    ? { type: "preview_branch", id: input.branchId }
    : { type: "main_branch" };
  const response = await request(input, "/runs", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": input.idempotencyKey },
    body: JSON.stringify({
      project_id: input.projectId,
      target: { type: "agent", id: input.agentId },
      parent_run_id: input.parentId,
      tool_call_id: input.toolCallId,
      input: input.prompt,
      config: projectConfig(input.selection, selection),
      execution: { runtime },
    }),
  });
  let run = await readChild(response, input);
  const publish = (status: "pending" | "completed" | "failed" | "cancelled") =>
    input.selection.publishParentRunEvents?.([...buildInvokeAgentChildRunProgressEvents({
      toolCallId: input.toolCallId,
      childConversationId: run.conversation_id,
      childMessageId: run.output_message_id,
      childAgentId: input.agentId,
      childCanonicalRunId: run.id,
      childRunId: run.run_id,
      description: input.selection.overrides.description,
      runtimeTargetKind: runtime.type,
      targetBranchId: input.branchId,
      status,
    })]);
  await publish("pending");
  if (run.status === "pending" || run.status === "running" || run.status === "waiting") {
    // Admission replays its original snapshot. Wait for stream completion, then read the
    // canonical result once. Never reconstruct the answer from intermediate text deltas.
    const path = "/runs/" + run.id;
    const timeout = AbortSignal.timeout(600_000);
    const signal = input.selection.signal
      ? AbortSignal.any([input.selection.signal, timeout])
      : timeout;
    const stream = await request(input, path + "/stream", {
      headers: { Accept: "text/event-stream" },
      signal,
    });
    if (!stream.ok || !stream.body) {
      await stream.body?.cancel();
      throw new Error("Cannot observe project agent run (" + stream.status + ").");
    }
    await stream.body.pipeTo(new WritableStream(), { signal });
    run = await readChild(await request(input, path), input, run);
  }
  if (
    (run.status === "completed" && run.output === undefined) ||
    (run.status !== "completed" && run.status !== "failed" && run.status !== "cancelled")
  ) {
    throw new Error("Project agent run did not return a terminal outcome.");
  }
  await publish(run.status);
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
