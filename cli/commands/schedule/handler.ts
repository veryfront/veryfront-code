import { CommonArgs, createArgParser, parseArgsOrThrow } from "#cli/shared/args";
import { createApiClient, resolveConfigWithAuthNoModule } from "#cli/shared/config";
import { withProjectSourceContext } from "#cli/shared/project-source-context";
import { sanitizeLogText } from "veryfront/internal/utils/logger";
import type { ParsedArgs } from "#cli/shared/types";
import { cliLogger, exitProcessAfterOutput, isQuiet } from "#cli/utils";
import {
  createVeryfrontApiOriginBoundOutboundFetch,
  trustOperatorConfiguredVeryfrontApiOrigins,
} from "#cli/outbound-fetch";
import { createSuccessEnvelope, isJsonMode, outputJson } from "../../shared/json-output.ts";
import { defineSchema, lazySchema } from "veryfront/schemas";
import {
  API_CLIENT_ERROR,
  DEPLOYMENT_ERROR,
  DEPLOYMENT_VERIFICATION_TIMEOUT,
  INVALID_ARGUMENT,
  RESOURCE_NOT_FOUND,
} from "veryfront/internal/errors";
import type { InferSchema } from "veryfront/extensions/schema";
import {
  type ActivatedSourceSchedule,
  createRunsClient,
  type CreateScheduleRunFromSourceResult,
  type VeryfrontRunsClient,
} from "veryfront/runs";
import type { RunsOutput } from "veryfront/runs/target";
import type { ScheduleDefinition } from "veryfront/schedule";
import { discoverSchedules } from "../../../src/schedule/discovery.ts";
import { legacyScheduleTargetDiagnostic } from "../../../src/schedule/validation.ts";
import {
  conversationConflictDiagnostic,
  declarationConflictDiagnostic,
  isTriggerId,
  isTriggerTarget,
  type ResolvedTriggerTarget,
  runTriggerTarget,
  type TriggerTarget,
} from "veryfront/trigger";
import { handleSchedulesCommand, listStoredSchedules } from "../schedules/handler.ts";
import { outputTriggerRun, readJsonFile } from "../trigger-utils.ts";
import { deleteStoredSchedule } from "./delete.ts";
import { outputStoredSchedule, scheduleNotFound, showStoredSchedule } from "./get.ts";
import { SCHEDULE_RUN_STATUSES, SCHEDULE_SUBCOMMANDS } from "./subcommands.ts";

const REMOTE_SCHEDULE_POLL_INTERVAL_MS = 1_000;
const REMOTE_SCHEDULE_TIMEOUT_GRACE_MS = 30_000;
// Bound how long the CLI waits for dispatch without consuming the cloud run's
// execution budget. The run remains durable in Veryfront if this wait expires.
const REMOTE_SCHEDULE_QUEUE_WAIT_TIMEOUT_MS = 5 * 60_000;
// Deno and Node both clamp longer setTimeout delays. Chaining bounded chunks
// preserves the authored timeout instead of firing early after host coercion.
const MAX_HOST_TIMER_DELAY_MS = 2 ** 31 - 1;
const MAX_TIMER_DELAY_SECONDS = Math.floor(MAX_HOST_TIMER_DELAY_MS / 1_000);

const getScheduleArgsSchema = defineSchema((v) =>
  v.object({
    action: v.enum(SCHEDULE_SUBCOMMANDS).optional(),
    id: v.string().optional(),
    input: v.string().optional(),
    cursor: v.string().optional(),
    name: v.string().optional(),
    cron: v.string().optional(),
    timezone: v.string().optional(),
    projectDir: v.string().optional(),
    remote: v.boolean().default(false),
    all: v.boolean().default(false),
    debug: v.boolean().default(false),
  })
);

const ScheduleArgsSchema = lazySchema(getScheduleArgsSchema);

type ScheduleArgs = InferSchema<ReturnType<typeof getScheduleArgsSchema>>;

const parseScheduleArgs = createArgParser(ScheduleArgsSchema, {
  action: { keys: ["action"], type: "string", positional: 0 },
  id: { keys: ["id"], type: "string", positional: 1 },
  input: { keys: ["input"], type: "string" },
  cursor: { keys: ["cursor"], type: "string" },
  name: { keys: ["name"], type: "string" },
  cron: { keys: ["cron"], type: "string" },
  timezone: { keys: ["timezone"], type: "string" },
  projectDir: CommonArgs.projectDir,
  remote: { keys: ["remote"], type: "boolean" },
  all: { keys: ["all"], type: "boolean" },
  debug: { keys: ["debug"], type: "boolean" },
});

interface RemoteSchedulePollOptions {
  now?: () => number;
  sleep?: (delayMs: number) => Promise<void>;
}

interface LocalScheduleTimeoutOptions {
  maxDelaySeconds?: number;
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timerId: ReturnType<typeof setTimeout>) => void;
}

export interface LocalScheduleTimeout {
  readonly signal: AbortSignal | undefined;
  dispose(): void;
}

/**
 * Create a disposable cooperative timeout for one local schedule execution.
 *
 * Long durations are armed in bounded chunks so timer coercion cannot shorten
 * the configured deadline.
 */
export function createLocalScheduleTimeout(
  timeoutSeconds: number | undefined,
  options: LocalScheduleTimeoutOptions = {},
): LocalScheduleTimeout {
  if (timeoutSeconds === undefined) {
    return { signal: undefined, dispose() {} };
  }
  if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds <= 0) {
    throw new TypeError("Local schedule timeout must be a positive safe integer.");
  }

  const maxDelaySeconds = options.maxDelaySeconds ?? MAX_TIMER_DELAY_SECONDS;
  if (!Number.isSafeInteger(maxDelaySeconds) || maxDelaySeconds <= 0) {
    throw new TypeError("Local schedule timer chunk must be a positive safe integer.");
  }

  const defaultSetTimer = globalThis.setTimeout;
  const setTimer = options.setTimer ??
    ((callback: () => void, delayMs: number) => defaultSetTimer(callback, delayMs));
  const clearTimer = options.clearTimer ?? globalThis.clearTimeout;
  const controller = new AbortController();
  let remainingSeconds = timeoutSeconds;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const armNextChunk = (): void => {
    if (disposed || controller.signal.aborted) return;
    const delaySeconds = Math.min(remainingSeconds, maxDelaySeconds);
    remainingSeconds -= delaySeconds;
    timerId = setTimer(() => {
      timerId = undefined;
      if (disposed) return;
      if (remainingSeconds > 0) {
        armNextChunk();
        return;
      }
      controller.abort(
        new DOMException(
          "Local schedule execution exceeded its configured timeout.",
          "TimeoutError",
        ),
      );
    }, delaySeconds * 1_000);
  };

  armNextChunk();
  return {
    signal: controller.signal,
    dispose(): void {
      disposed = true;
      if (timerId !== undefined) {
        clearTimer(timerId);
        timerId = undefined;
      }
    },
  };
}

export function normalizeLocalScheduleInput(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw INVALID_ARGUMENT.create({
      detail: "--input JSON file must contain a JSON object.",
    });
  }
  return value as Record<string, unknown>;
}

/** Read the conversation pair from the legacy `input._schedule_target` channel. */
function readLegacyScheduleConversation(
  input: Record<string, unknown>,
): { conversationMode: unknown; conversationId: unknown } {
  const legacyTarget = input._schedule_target;
  if (!legacyTarget || typeof legacyTarget !== "object" || Array.isArray(legacyTarget)) {
    return { conversationMode: undefined, conversationId: undefined };
  }
  const record = legacyTarget as Record<string, unknown>;
  return {
    conversationMode: record.conversationMode,
    conversationId: record.conversationId,
  };
}

/**
 * Build the local agent run options for one scheduled occurrence.
 *
 * Addressing comes from the canonical target, falling back to the legacy
 * `input._schedule_target` channel written by older SDKs. Prompt content comes
 * from `agentMessage.prompt`, falling back to the legacy `input.prompt`.
 *
 * Neither fallback may drop authored content, and this function is what
 * supplies that invariant here: `--input` replaces the authored input without
 * passing through `schedule()`, so an operator file can disagree with the
 * definition no matter what the definition itself was validated against. Two
 * declarations of one value that disagree are rejected rather than resolved,
 * leaving only the equal-or-absent case for the fallbacks to read.
 */
export function toScheduleAgentOptions(
  schedule: ScheduleDefinition,
  input: Record<string, unknown>,
): { agentInput?: string; agentContext?: Record<string, unknown> } {
  const target = schedule.target;
  if (target.kind !== "agent") return {};

  const legacyConversation = readLegacyScheduleConversation(input);
  // `--input <file>` never passes through `schedule()`, so the operator file's
  // own shape is unvalidated until here. Without this, a misspelled key or a
  // bogus mode in that file is read as absent and the run silently proceeds
  // standalone -- the same silent drop this contract exists to remove.
  const legacyTargetDetail = legacyScheduleTargetDiagnostic(input, legacyConversation);
  if (legacyTargetDetail !== null) {
    throw INVALID_ARGUMENT.create({ detail: legacyTargetDetail });
  }

  const conflictDetail = conversationConflictDiagnostic(
    "Schedule",
    "input._schedule_target",
    target,
    legacyConversation.conversationMode,
    legacyConversation.conversationId,
  ) ??
    declarationConflictDiagnostic(
      "Schedule",
      "agentMessage.prompt",
      "input.prompt",
      schedule.agentMessage?.prompt,
      input.prompt,
    );
  if (conflictDetail !== null) {
    throw INVALID_ARGUMENT.create({ detail: conflictDetail });
  }

  const conversationMode = target.conversationMode ??
    legacyConversation.conversationMode;
  if (conversationMode === "existing") {
    throw INVALID_ARGUMENT.create({
      detail: "Local scheduled agent runs cannot attach to an existing cloud conversation.",
    });
  }

  const scheduleName = schedule.name ?? schedule.id;
  const prompt = schedule.agentMessage?.prompt ?? input.prompt;
  return {
    agentInput: typeof prompt === "string" && prompt.trim().length > 0
      ? prompt
      : `Run scheduled agent ${target.id} for ${scheduleName}`,
    agentContext: {
      trigger: "schedule",
      schedule: { id: schedule.id, name: scheduleName },
      forwardedProps: input,
    },
  };
}

/** The grouped run resource `VeryfrontRunsClient.getRun()` returns. */
export type RemoteScheduleRun = RunsOutput<"getRun">;

const REMOTE_SCHEDULE_RUN_STATUSES: ReadonlySet<string> = new Set(
  SCHEDULE_RUN_STATUSES satisfies readonly RemoteScheduleRun["status"][],
);

/**
 * Reject a run body whose polled fields are malformed or whose `id` is not the polled run. `getRun()` only decodes JSON, so an
 * unknown status would otherwise be polled until the execution deadline.
 */
function requireRemoteScheduleRun(run: unknown, runId: string): RemoteScheduleRun {
  const candidate = run as Partial<Record<keyof RemoteScheduleRun, unknown>> | null;
  const execution = candidate?.execution as Record<string, unknown> | null | undefined;
  const control = candidate?.control as { waiting?: unknown } | null | undefined;
  const waiting = control?.waiting as { reason?: unknown } | null | undefined;
  const error = candidate?.error as { message?: unknown } | null | undefined;
  const isOptionalNumber = (value: unknown) =>
    value === undefined || value === null || typeof value === "number";
  // The CLI reports duration_ms as the command duration, so it must be a real duration. An
  // unusable timeout_seconds falls back to the accepted timeout instead (see the poll loop).
  const isOptionalDuration = (value: unknown) =>
    value === undefined || value === null || (Number.isSafeInteger(value) && Number(value) >= 0);
  if (
    typeof candidate !== "object" || candidate === null ||
    candidate.id !== runId ||
    typeof candidate.status !== "string" || !REMOTE_SCHEDULE_RUN_STATUSES.has(candidate.status) ||
    !(candidate.started_at === undefined || candidate.started_at === null ||
      typeof candidate.started_at === "string") ||
    !(execution === undefined || (typeof execution === "object" && execution !== null)) ||
    !isOptionalNumber(execution?.timeout_seconds) ||
    !isOptionalDuration(execution?.duration_ms) ||
    !(control === undefined || control === null || typeof control === "object") ||
    !(waiting === undefined || waiting === null || typeof waiting === "object") ||
    !(waiting?.reason === undefined || waiting.reason === null ||
      typeof waiting.reason === "string") ||
    !(error === undefined || error === null || typeof error === "object") ||
    !(error?.message === undefined || error.message === null ||
      typeof error.message === "string") ||
    // The CLI returns completed and waiting runs; their contract-required output (any JSON
    // value, including null) becomes the command result.
    ((candidate.status === "completed" || candidate.status === "waiting") &&
      !Object.hasOwn(candidate, "output"))
  ) {
    throw DEPLOYMENT_ERROR.create({
      detail: `Remote schedule returned an invalid run: ${runId}`,
    });
  }
  return candidate as RemoteScheduleRun;
}

export async function waitForRemoteScheduleRun(
  client: Pick<VeryfrontRunsClient, "getRun">,
  accepted: CreateScheduleRunFromSourceResult,
  options: RemoteSchedulePollOptions = {},
): Promise<RemoteScheduleRun> {
  if (
    !Number.isSafeInteger(accepted.timeoutSeconds) ||
    accepted.timeoutSeconds <= 0
  ) {
    throw new Error("Remote schedule returned an invalid execution timeout.");
  }
  const now = options.now ?? Date.now;
  const sleep = options.sleep ??
    ((delayMs: number) => new Promise((resolve) => setTimeout(resolve, delayMs)));
  const runId = accepted.scheduleRun.run_id;
  const acceptedAt = now();
  const queueDeadline = acceptedAt + REMOTE_SCHEDULE_QUEUE_WAIT_TIMEOUT_MS;
  let executionStartedAtMs: number | undefined;
  while (true) {
    const run = requireRemoteScheduleRun(await client.getRun(runId), runId);
    const observedAt = now();
    const parsedStartedAt = run.started_at ? Date.parse(run.started_at) : Number.NaN;
    if (executionStartedAtMs === undefined && Number.isFinite(parsedStartedAt)) {
      executionStartedAtMs = Math.min(parsedStartedAt, observedAt);
    } else if (run.status !== "pending" && executionStartedAtMs === undefined) {
      executionStartedAtMs = observedAt;
    }
    if (run.status === "completed" || run.status === "waiting") {
      return run;
    }
    if (run.status === "failed") {
      throw DEPLOYMENT_ERROR.create({
        detail: run.error?.message ?? `Scheduled run failed: ${runId}`,
      });
    }
    if (run.status === "cancelled") {
      throw DEPLOYMENT_ERROR.create({ detail: `Scheduled run was cancelled: ${runId}` });
    }
    const recordedTimeoutSeconds = run.execution?.timeout_seconds;
    const executionTimeoutSeconds = Number.isSafeInteger(recordedTimeoutSeconds) &&
        recordedTimeoutSeconds !== undefined &&
        recordedTimeoutSeconds > 0
      ? recordedTimeoutSeconds
      : accepted.timeoutSeconds;
    const executionDeadline = executionStartedAtMs === undefined
      ? undefined
      : executionStartedAtMs + executionTimeoutSeconds * 1_000 +
        REMOTE_SCHEDULE_TIMEOUT_GRACE_MS;
    if (executionDeadline !== undefined && observedAt >= executionDeadline) {
      throw DEPLOYMENT_VERIFICATION_TIMEOUT.create({
        detail: `Timed out waiting for scheduled run: ${runId}`,
      });
    }
    if (executionStartedAtMs === undefined && observedAt >= queueDeadline) {
      throw DEPLOYMENT_VERIFICATION_TIMEOUT.create({
        detail: `Timed out waiting for scheduled run to start: ${runId}`,
      });
    }
    await sleep(REMOTE_SCHEDULE_POLL_INTERVAL_MS);
  }
}

export function formatRemoteScheduleRunOutput(run: RemoteScheduleRun): Record<string, unknown> {
  const waitingReason = run.control?.waiting?.reason;
  return {
    runId: run.id,
    status: run.status,
    ...(waitingReason ? { waitingReason } : {}),
    result: run.output,
  };
}

export function resolveRemoteScheduleTarget(
  run: RemoteScheduleRun,
  fallback: TriggerTarget,
): ResolvedTriggerTarget {
  const fallbackTarget = isTriggerTarget(fallback) ? { ...fallback } : null;
  const kind = run.target?.type;
  const recordedId = run.target?.id;
  if (typeof kind !== "string" || kind.length === 0 || typeof recordedId !== "string") {
    if (fallbackTarget !== null) return fallbackTarget;
    throw new Error("Remote schedule returned an invalid target.");
  }
  const id = recordedId.trim();
  const candidate = { kind, id };
  if (isTriggerTarget(candidate)) {
    if (
      fallbackTarget !== null &&
      fallbackTarget.kind === candidate.kind &&
      fallbackTarget.id === candidate.id
    ) {
      return fallbackTarget;
    }
    return candidate;
  }
  if (fallbackTarget !== null) return fallbackTarget;
  throw new Error("Remote schedule returned an invalid target.");
}

async function runRemoteSchedule(
  projectDir: string,
  opts: ScheduleArgs & { id: string },
): Promise<void> {
  const startedAt = Date.now();
  // Remote runs execute source already pushed to Veryfront; resolving
  // credentials for them must never import veryfront.config.ts/.js, which
  // would execute local (possibly untrusted) repository code.
  const cliConfig = await resolveConfigWithAuthNoModule(projectDir);
  const client = createRunsClient({
    apiUrl: cliConfig.apiUrl,
    authToken: cliConfig.apiToken,
    projectReference: cliConfig.projectSlug,
  });
  const accepted = await client.createScheduleRunFromSource({
    sourceTriggerId: opts.id,
    idempotencyKey: `schedule-cli:${crypto.randomUUID()}`,
  });
  if (!isTriggerTarget(accepted.target)) {
    throw new Error("Remote schedule returned an invalid target.");
  }
  const remoteRun = await waitForRemoteScheduleRun(
    client,
    accepted,
  );
  await outputTriggerRun({
    command: "schedule",
    triggerId: opts.id,
    target: resolveRemoteScheduleTarget(remoteRun, accepted.target),
    output: formatRemoteScheduleRunOutput(remoteRun),
    durationMs: remoteRun.execution?.duration_ms ?? Date.now() - startedAt,
  });
}

async function activateRemoteSchedules(
  projectDir: string,
  opts: ScheduleArgs,
): Promise<void> {
  if (opts.all === (opts.id !== undefined)) {
    throw INVALID_ARGUMENT.create({
      detail: "Usage: veryfront schedule activate <id>, or veryfront schedule activate --all",
    });
  }
  if (opts.id !== undefined && !isTriggerId(opts.id)) {
    throw INVALID_ARGUMENT.create({ detail: `Invalid schedule id: "${opts.id}".` });
  }
  // Activation reads the pushed source; like remote runs it never imports
  // veryfront.config.ts/.js from the checkout.
  const cliConfig = await resolveConfigWithAuthNoModule(projectDir);
  const client = createRunsClient({
    apiUrl: cliConfig.apiUrl,
    authToken: cliConfig.apiToken,
    projectReference: cliConfig.projectSlug,
  });
  const schedules = await client.activateSourceSchedules(
    opts.id === undefined ? {} : { sourceTriggerId: opts.id },
  );

  if (isJsonMode()) {
    await outputJson(createSuccessEnvelope("schedule", { action: "activate", schedules }));
    return;
  }
  if (schedules.length === 0) {
    cliLogger.info(
      "No schedules found in the pushed source. Add one under schedules/, then run `veryfront push`.",
    );
    return;
  }
  for (const schedule of schedules) cliLogger.info(describeActivatedSchedule(schedule));
}

/** The line `veryfront schedule activate` prints for one schedule. */
export function describeActivatedSchedule(schedule: ActivatedSourceSchedule): string {
  const id = schedule.sourceTriggerId;
  switch (schedule.status) {
    case "active":
      if (schedule.created === true) return `Schedule "${id}" is now active.`;
      if (schedule.created === false) return `Schedule "${id}" was already active.`;
      return `Schedule "${id}" is active.`;
    case "paused":
      return `Schedule "${id}" was activated before and is paused. Run \`veryfront schedule resume ${id}\` to resume it.`;
    case "deleting":
      return `Schedule "${id}" is being deleted. Run \`veryfront schedule activate ${id}\` after the deletion finishes.`;
  }
}

const getScheduleId = defineSchema((v) => v.string().uuid());

// Validate fields used for display while preserving the original REST page in JSON mode.
const getRunPage = defineSchema((v) =>
  v.object({
    data: v.array(v.object({
      run_id: v.string().min(1),
      status: v.string().min(1),
      started_at: v.string().nullable().optional(),
    })),
    page_info: v.object({ next: v.string().nullable() }),
  })
);

function parseRunStatuses(value: unknown): string[] {
  if (value === undefined) return [];
  const values = Array.isArray(value) ? value : [value];
  const statuses = values.flatMap((entry) => String(entry).split(",").map((s) => s.trim()));
  const invalidStatus = statuses.find((status) => !REMOTE_SCHEDULE_RUN_STATUSES.has(status));
  if (invalidStatus !== undefined) {
    throw INVALID_ARGUMENT.create({
      detail: `Invalid --status ${JSON.stringify(invalidStatus)}. Choose from ${
        SCHEDULE_RUN_STATUSES.join(", ")
      }.`,
    });
  }
  return [...new Set(statuses)];
}

function parseRunLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const limit = typeof value === "string" || typeof value === "number" ? Number(value) : NaN;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw INVALID_ARGUMENT.create({
      detail: `Invalid --limit ${JSON.stringify(String(value))}. Use a whole number from 1 to 100.`,
    });
  }
  return limit;
}

interface RunOptions {
  projectDir?: string;
  cursor?: string;
  limit?: number;
  statuses: string[];
}

// Keep each value in one shell argument, even when it looks like another flag.
function shellOption(flag: string, raw: string): string {
  const value = sanitizeLogText(raw);
  const quoted = /^[A-Za-z0-9._+/-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
  return value.startsWith("-") ? `${flag}=${quoted}` : `${flag} ${quoted}`;
}

function nextRunsCommand(id: string, next: string, options: RunOptions): string {
  const args = ["veryfront", "schedule", "runs", id, shellOption("--cursor", next)];
  if (options.statuses.length) args.push("--status", options.statuses.join(","));
  if (options.limit !== undefined) args.push("--limit", String(options.limit));
  if (options.projectDir !== undefined) args.push(shellOption("--dir", options.projectDir));
  return args.join(" ");
}

async function showStoredScheduleRuns(
  client: ReturnType<typeof createApiClient>,
  projectPath: string,
  scheduleId: string,
  id: string,
  options: RunOptions,
): Promise<void> {
  // The current project runs API filters by trigger identity and ignores schedule_id alone.
  const query = new URLSearchParams({
    schedule_id: scheduleId,
    trigger_type: "schedule",
    trigger_id: scheduleId,
  });
  if (options.cursor !== undefined) query.set("cursor", options.cursor);
  for (const status of options.statuses) query.append("status", status);
  if (options.limit !== undefined) query.set("limit", String(options.limit));
  const page = await client.get<RunsOutput<"listProjectRuns">>(`${projectPath}/runs?${query}`);
  if (!getRunPage().safeParse(page).success) {
    throw API_CLIENT_ERROR.create({ detail: `Could not read the run history for "${id}".` });
  }
  if (isJsonMode()) {
    await outputJson(createSuccessEnvelope("schedule", page));
    return;
  }
  if (page.data.length === 0) {
    const filter = options.statuses.length ? ` with --status ${options.statuses.join(",")}` : "";
    cliLogger.info(`No recent runs found for schedule "${id}"${filter}.`);
  }
  for (const run of page.data) {
    cliLogger.info(
      [run.started_at ?? "not started", run.status, run.run_id].map(sanitizeLogText).join("  "),
    );
  }
  if (page.page_info.next && !isQuiet()) {
    // Keep the command copyable without the CLI logger prefix.
    console.log(nextRunsCommand(id, page.page_info.next, options));
  }
}

async function resolveStoredSchedule(
  client: ReturnType<typeof createApiClient>,
  path: string,
  id: string,
) {
  const unreadable = () =>
    API_CLIENT_ERROR.create({ detail: `Could not read the stored schedules for "${id}".` });
  const schedules = await listStoredSchedules(client, path, id).catch((error: unknown) => {
    if (error instanceof SyntaxError || (error instanceof Error && error.name === "TimeoutError")) {
      throw unreadable();
    }
    throw error;
  });
  if (!schedules) throw unreadable();
  const stored = schedules.get(id);
  if (!stored) throw scheduleNotFound(id);
  const parsedId = getScheduleId().safeParse(stored.id);
  if (!parsedId.success) throw unreadable();
  return { scheduleId: parsedId.data, status: stored.status };
}

async function manageStoredSchedule(
  action: "get" | "pause" | "resume" | "runs" | "delete",
  target: { sourceId: string } | { scheduleId: string },
  yes: boolean,
  options: RunOptions,
): Promise<void> {
  const config = await resolveConfigWithAuthNoModule(options.projectDir ?? Deno.cwd());
  const client = createApiClient(config, createVeryfrontApiOriginBoundOutboundFetch(config.apiUrl));
  const projectPath = `/projects/${encodeURIComponent(config.projectSlug)}`;
  const path = `${projectPath}/schedules`;
  if ("scheduleId" in target) {
    return await showStoredSchedule(client, path, target.scheduleId);
  }
  const id = target.sourceId;
  const { scheduleId, status: storedStatus } = await resolveStoredSchedule(client, path, id);
  if (action === "get") {
    return await showStoredSchedule(client, path, scheduleId, id);
  }
  if (action === "runs") {
    return await showStoredScheduleRuns(client, projectPath, scheduleId, id, options);
  }
  if (storedStatus === "deleting") {
    throw INVALID_ARGUMENT.create({
      detail: `Schedule "${id}" is being deleted. You cannot ${action} it.`,
    });
  }
  const schedulePath = `${path}/${scheduleId}`;
  if (action === "delete") {
    return await deleteStoredSchedule(client, schedulePath, {
      projectSlug: config.projectSlug,
      scheduleId,
      sourceTriggerId: id,
      yes,
    });
  }
  const status = action === "pause" ? "paused" : "active";
  const updated = await client.patch<{ id: string; status: string }>(
    schedulePath,
    { status },
    { retryPolicy: "none" },
  );
  if (updated?.id !== scheduleId || updated.status !== status) {
    throw API_CLIENT_ERROR.create({
      detail:
        `Could not confirm the new status of schedule "${id}". Run \`veryfront schedule list\` to check it.`,
    });
  }
  if (isJsonMode()) {
    await outputJson(
      createSuccessEnvelope("schedule", {
        action,
        scheduleId,
        sourceTriggerId: id,
        status: updated.status,
      }),
    );
    return;
  }
  cliLogger.info(`Schedule "${id}" is now ${updated.status}.`);
}

export async function handleScheduleCommand(args: ParsedArgs): Promise<void> {
  // A local command: trust the shell-exported Veryfront API origin, such as a
  // staging API that resolves to a private address, before project code loads.
  trustOperatorConfiguredVeryfrontApiOrigins();
  const opts: ScheduleArgs = parseArgsOrThrow(parseScheduleArgs, "schedule", args);
  const projectDir = opts.projectDir ?? Deno.cwd();
  if (opts.cursor !== undefined && opts.action !== "runs") {
    throw INVALID_ARGUMENT.create({ detail: "--cursor is only supported by schedule runs." });
  }

  if (args.status !== undefined && opts.action !== "runs") {
    throw INVALID_ARGUMENT.create({ detail: "--status is only supported by schedule runs." });
  }

  if (args.limit !== undefined && opts.action !== "runs") {
    throw INVALID_ARGUMENT.create({ detail: "--limit is only supported by schedule runs." });
  }

  const update = {
    ...(opts.name === undefined ? {} : { name: opts.name }),
    ...(opts.cron === undefined ? {} : { schedule: opts.cron }),
    ...(opts.timezone === undefined ? {} : { timezone: opts.timezone }),
  };
  if (opts.action === "update" && Object.keys(update).length === 0) {
    throw INVALID_ARGUMENT.create({
      detail: "Provide at least one of --name, --cron, or --timezone.",
    });
  }
  if (opts.action !== "update" && Object.keys(update).length > 0) {
    throw INVALID_ARGUMENT.create({
      detail: "--name, --cron, and --timezone are only supported by schedule update.",
    });
  }

  // Dispatch "list" (also the default when no action is given)
  if (!opts.action || opts.action === "list") {
    await handleSchedulesCommand(args, projectDir);
    return;
  }

  if (opts.action === "activate") {
    await activateRemoteSchedules(projectDir, opts);
    return;
  }

  // A named option must never redirect a status change to a different schedule.
  const positionalTarget = args._.length === 3 && args._[1] === opts.action &&
    String(args._[2]) === opts.id;
  const incompatibleOptions = opts.all || opts.remote || opts.input !== undefined;
  if (!opts.id || (opts.action !== "run" && (!positionalTarget || incompatibleOptions))) {
    throw INVALID_ARGUMENT.create({ detail: `Usage: veryfront schedule ${opts.action} <id>` });
  }

  const storedUuid = (opts.action === "get" || opts.action === "update") &&
    getScheduleId().safeParse(opts.id).success;
  if (!storedUuid && !isTriggerId(opts.id)) {
    throw INVALID_ARGUMENT.create({ detail: `Invalid schedule id: "${opts.id}".` });
  }
  if (opts.action === "update") {
    const config = await resolveConfigWithAuthNoModule(projectDir);
    const client = createApiClient(
      config,
      createVeryfrontApiOriginBoundOutboundFetch(config.apiUrl),
    );
    const path = `/projects/${encodeURIComponent(config.projectSlug)}/schedules`;
    const stored = storedUuid
      ? { scheduleId: opts.id.toLowerCase(), status: undefined }
      : await resolveStoredSchedule(client, path, opts.id);
    if (stored.status === "deleting") {
      throw INVALID_ARGUMENT.create({
        detail: `Schedule "${opts.id}" is being deleted. You cannot update it.`,
      });
    }
    const { scheduleId } = stored;
    const unconfirmed = () =>
      API_CLIENT_ERROR.create({
        detail:
          `Could not confirm the update of schedule "${opts.id}". Run \`veryfront schedule get ${opts.id}\` to check it.`,
      });
    const updated = await client.patch<Parameters<typeof outputStoredSchedule>[0]>(
      `${path}/${scheduleId}`,
      update,
      { retryPolicy: "none" },
    ).catch((error: unknown) => {
      if (error instanceof Error && "status" in error && error.status === 404) {
        throw scheduleNotFound(opts.id!, storedUuid);
      }
      if (error instanceof SyntaxError) throw unconfirmed();
      throw error;
    });
    return await outputStoredSchedule(updated, scheduleId, opts.id, unconfirmed);
  }
  if (opts.action !== "run") {
    return await manageStoredSchedule(
      opts.action,
      storedUuid ? { scheduleId: opts.id.toLowerCase() } : { sourceId: opts.id },
      args.yes === true || args.y === true,
      {
        projectDir: opts.projectDir,
        cursor: opts.cursor,
        statuses: parseRunStatuses(args.status),
        limit: parseRunLimit(args.limit),
      },
    );
  }

  if (opts.remote && opts.input !== undefined) {
    throw INVALID_ARGUMENT.create({
      detail:
        "Remote schedule runs use the source already pushed to Veryfront and do not accept --input.",
    });
  }
  if (opts.remote) {
    await runRemoteSchedule(projectDir, opts as ScheduleArgs & { id: string });
    return exitProcessAfterOutput(0);
  }

  await withProjectSourceContext(projectDir, async (context) => {
    const { adapter, config, configCacheKey, projectId } = context;
    const input = opts.input !== undefined
      ? await readJsonFile(opts.input, "--input JSON file")
      : undefined;
    const result = await discoverSchedules({
      projectDir,
      adapter,
      config,
      allowHostProjectCodeExecution: true,
    });
    if (result.errors.length > 0) {
      throw DEPLOYMENT_ERROR.create({
        detail: `Schedule discovery failed: ${result.errors[0]?.message}`,
      });
    }

    const schedule = result.items.find((candidate) => candidate.id === opts.id);
    if (!schedule) {
      throw RESOURCE_NOT_FOUND.create({ detail: `Schedule "${opts.id}" not found.` });
    }

    const triggerInput = normalizeLocalScheduleInput(
      opts.input === undefined ? schedule.input ?? {} : input,
    );
    const agentRunOptions = toScheduleAgentOptions(schedule, triggerInput);

    const timeout = createLocalScheduleTimeout(schedule.timeoutSeconds);
    const run = await (async () => {
      try {
        return await runTriggerTarget({
          projectDir,
          adapter,
          config,
          cacheKey: configCacheKey,
          projectId,
          target: schedule.target,
          input: triggerInput,
          ...agentRunOptions,
          signal: timeout.signal,
          debug: opts.debug,
        });
      } finally {
        timeout.dispose();
      }
    })();

    await outputTriggerRun({
      command: "schedule",
      triggerId: schedule.id,
      target: schedule.target,
      output: run.output,
      durationMs: run.durationMs,
    });
  });

  return exitProcessAfterOutput(0);
}
