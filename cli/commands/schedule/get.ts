import type { ApiClient } from "#cli/shared/config";
import { cliLogger } from "#cli/utils";
import { API_CLIENT_ERROR, RESOURCE_NOT_FOUND } from "veryfront/internal/errors";
import { sanitizeLogText } from "veryfront/internal/utils/logger";
import { defineSchema } from "veryfront/schemas";
import type { operations } from "../../../src/api/contract/api.generated.ts";
import { createSuccessEnvelope, isJsonMode, outputJson } from "../../shared/json-output.ts";

type Schedule = operations["getSchedule"]["responses"][200]["content"]["application/json"];

// Validate the fields used for display without stripping other fields from JSON output.
const getScheduleDetail = defineSchema((v) =>
  v.object({
    id: v.string().uuid(),
    name: v.string(),
    status: v.string().min(1),
    next_run_at: v.string().min(1).nullable(),
    cron: v.string().min(1),
    timezone: v.string().min(1),
    runtime_target: v.object({
      kind: v.enum(["main_branch", "environment", "preview_branch"] as const),
      environment_id: v.string().nullable(),
      branch_id: v.string().nullable(),
    }),
    concurrency: v.object({ policy: v.string().min(1) }),
    health_status: v.object({ state: v.string().min(1) }),
  })
);

export function scheduleNotFound(id: string, byUuid = false) {
  return RESOURCE_NOT_FOUND.create({
    detail: byUuid
      ? `Schedule "${id}" not found in this project. Check the schedule ID.`
      : `Schedule "${id}" not found on the main branch. Run \`veryfront schedule list\` to check the ID and status.`,
  });
}

export async function showStoredSchedule(
  client: ApiClient,
  path: string,
  scheduleId: string,
  sourceId?: string,
): Promise<void> {
  const id = sourceId ?? scheduleId;
  const unreadable = () => API_CLIENT_ERROR.create({ detail: `Could not read schedule "${id}".` });
  const schedule = await client.get<Schedule>(`${path}/${scheduleId}`).catch((error: unknown) => {
    if (error instanceof Error && "status" in error && error.status === 404) {
      throw scheduleNotFound(id, sourceId === undefined);
    }
    if (error instanceof SyntaxError) throw unreadable();
    throw error;
  });
  await outputStoredSchedule(schedule, scheduleId, id);
}

/** Validate and print a schedule returned by a read or update. */
export async function outputStoredSchedule(
  schedule: Schedule,
  scheduleId: string,
  id = scheduleId,
  unreadable = () => API_CLIENT_ERROR.create({ detail: `Could not read schedule "${id}".` }),
): Promise<void> {
  if (
    !getScheduleDetail().safeParse(schedule).success ||
    schedule.id.toLowerCase() !== scheduleId.toLowerCase()
  ) {
    throw unreadable();
  }
  if (isJsonMode()) {
    await outputJson(createSuccessEnvelope("schedule", schedule));
    return;
  }
  const target = schedule.runtime_target;
  const destination = target.environment_id ?? target.branch_id;
  const runtime = destination ? `${target.kind} ${destination}` : target.kind;
  const lines = [
    `${schedule.name} (${schedule.id})`,
    `Cron: ${schedule.cron}`,
    `Timezone: ${schedule.timezone}`,
    ...("timezone_warning" in schedule && typeof schedule.timezone_warning === "string"
      ? [`Timezone warning: ${schedule.timezone_warning}`]
      : []),
    `Runtime target: ${runtime}`,
    `Concurrency: ${schedule.concurrency.policy}`,
    `Health: ${schedule.health_status.state}`,
    `Status: ${schedule.status}`,
    `Next run: ${schedule.next_run_at ?? "none"}`,
  ];
  const pausedReason = text(schedule.paused_reason);
  if (pausedReason?.trim()) lines.push(`Paused: ${pausedReason}`);
  const failureAt = text(schedule.last_failure_at);
  const failedAt = Date.parse(failureAt ?? "");
  const succeededAt = Date.parse(text(schedule.last_successful_at) ?? "");
  if (
    failureAt && Number.isFinite(failedAt) &&
    (!Number.isFinite(succeededAt) || failedAt > succeededAt)
  ) {
    const code = text(schedule.last_failure_code);
    const suffix = code ? ` (${code})` : "";
    lines.push(`Last failure: ${failureAt}${suffix}`);
  }
  for (const line of lines) cliLogger.info(sanitizeLogText(line));
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
