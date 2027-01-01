import {
  createVeryfrontApiOriginBoundOutboundFetch,
  trustOperatorConfiguredVeryfrontApiOrigins,
} from "#cli/outbound-fetch";
import { type ApiClient, createApiClient } from "#cli/shared/config";
import { withProjectSourceContext } from "#cli/shared/project-source-context";
import type { ParsedArgs } from "#cli/shared/types";
import type { ScheduleDefinition } from "veryfront/schedule";
import { discoverSchedules } from "../../../src/schedule/discovery.ts";
import { sanitizeLogText } from "veryfront/internal/utils/logger";
import type { InferSchema } from "veryfront/extensions/schema";
import { defineSchema } from "veryfront/schemas";
import { getVeryfrontCloudHostBootstrap } from "../../../src/platform/cloud/resolver.ts";
import { outputTriggerList } from "../trigger-utils.ts";

const getStoredPage = defineSchema((v) =>
  v.object({
    data: v.array(v.object({
      id: v.string().min(1),
      status: v.enum(["active", "paused", "deleting"] as const),
      health_status: v.unknown().optional(),
      next_run_at: v.unknown().optional(),
      paused_reason: v.unknown().optional(),
      timezone_warning: v.unknown().optional(),
      last_failure_at: v.unknown().optional(),
      last_failure_code: v.unknown().optional(),
      last_successful_at: v.unknown().optional(),
      definition_source: v.enum(["manual", "source"] as const),
      source_trigger_id: v.string().nullable(),
      runtime_target_environment_id: v.string().min(1).nullable().optional(),
      runtime_target_kind: v.enum(["main_branch", "environment", "preview_branch"] as const),
    })),
    page_info: v.object({ next: v.string().min(1).nullable() }),
  })
);

const getStoredHealth = defineSchema((v) =>
  v.object({
    state: v.enum(["healthy", "stale", "failed", "ignored", "unknown"] as const).optional(),
    last_run_at: v.string().nullable().optional(),
  })
);

const getNullableString = defineSchema((v) => v.string().nullable());

type StoredPage = InferSchema<ReturnType<typeof getStoredPage>>;
type StoredSchedule = Pick<StoredPage["data"][number], "id" | "status"> & {
  health_status?: InferSchema<ReturnType<typeof getStoredHealth>>;
  next_run_at?: string | null;
  paused_reason?: string | null;
  timezone_warning?: string | null;
  last_failure_at?: string | null;
  last_failure_code?: string | null;
  last_successful_at?: string | null;
};
type EnvironmentSchedule = StoredSchedule & { runtime_target_environment_id: string | null };
type ListedSchedule = ScheduleDefinition & {
  storedSchedule?: StoredSchedule | null;
  environmentSchedules?: EnvironmentSchedule[];
};
type EnvironmentIndex = Map<string, Map<string, EnvironmentSchedule>>;

// Bind the host credential and endpoint before importing schedule modules.
function scheduleReader() {
  try {
    const { apiBaseUrl, apiToken, projectSlug, serviceLayer } = getVeryfrontCloudHostBootstrap();
    if (!projectSlug || !apiToken || serviceLayer === "local") return;
    const client = createApiClient(
      { apiUrl: apiBaseUrl, apiToken, projectSlug },
      createVeryfrontApiOriginBoundOutboundFetch(apiBaseUrl),
    );
    const path = `/projects/${encodeURIComponent(projectSlug)}/schedules`;
    return async () => {
      const environments: EnvironmentIndex = new Map();
      const main = await readSchedules(client, path, undefined, environments);
      return main && { main, environments };
    };
  } catch {
    // Unavailable credentials (including an unreadable token file) leave discovery usable.
    return;
  }
}

function scheduleStatus(row: StoredPage["data"][number]): StoredSchedule {
  // Optional fields must not invalidate stored status or other rows in the page.
  const health = getStoredHealth().safeParse(row.health_status);
  const nextRunAt = getNullableString().safeParse(row.next_run_at);
  const pausedReason = getNullableString().safeParse(row.paused_reason);
  const timezoneWarning = getNullableString().safeParse(row.timezone_warning);
  const lastFailureAt = getNullableString().safeParse(row.last_failure_at);
  const lastFailureCode = getNullableString().safeParse(row.last_failure_code);
  const lastSuccessfulAt = getNullableString().safeParse(row.last_successful_at);
  return {
    id: row.id,
    status: row.status,
    ...(health.success ? { health_status: health.data } : {}),
    ...(nextRunAt.success ? { next_run_at: nextRunAt.data } : {}),
    ...(pausedReason.success ? { paused_reason: pausedReason.data } : {}),
    ...(timezoneWarning.success ? { timezone_warning: timezoneWarning.data } : {}),
    ...(lastFailureAt.success ? { last_failure_at: lastFailureAt.data } : {}),
    ...(lastFailureCode.success ? { last_failure_code: lastFailureCode.data } : {}),
    ...(lastSuccessfulAt.success ? { last_successful_at: lastSuccessfulAt.data } : {}),
  };
}

function indexSourceSchedules(
  rows: StoredPage["data"],
  stored: Map<string, StoredSchedule>,
  environments?: EnvironmentIndex,
): boolean {
  for (const row of rows) {
    if (row.definition_source !== "source" || row.runtime_target_kind === "preview_branch") {
      continue;
    }
    const id = row.source_trigger_id;
    // A replacement can coexist with a deleting row on the same target.
    if (row.runtime_target_kind === "environment") {
      if (!environments) continue;
      if (!id) return false;
      const targets = environments.get(id) ?? new Map<string, EnvironmentSchedule>();
      const environmentId = row.runtime_target_environment_id ?? null;
      const key = environmentId ?? `deleted:${row.id}`;
      if (row.status !== "deleting" || !targets.has(key)) {
        targets.set(key, { ...scheduleStatus(row), runtime_target_environment_id: environmentId });
      }
      environments.set(id, targets);
    } else {
      if (!id) return false;
      if (row.status !== "deleting" || !stored.has(id)) stored.set(id, scheduleStatus(row));
    }
  }
  return true;
}

export async function listStoredSchedules(
  client: ApiClient,
  path: string,
  sourceTriggerId?: string,
): Promise<Map<string, StoredSchedule> | undefined> {
  // Management by source ID is deliberately scoped to main.
  return await readSchedules(client, path, sourceTriggerId);
}

async function readSchedules(
  client: ApiClient,
  path: string,
  sourceTriggerId?: string,
  environments?: EnvironmentIndex,
) {
  const stored = new Map<string, StoredSchedule>();
  const seen = new Set<string>();
  const signal = AbortSignal.timeout(5_000);
  let cursor: string | null = null;
  do {
    const params: Record<string, string> = {
      ...(environments ? {} : { runtime_target_kind: "main_branch" }),
      limit: "200",
    };
    if (sourceTriggerId) params.source_trigger_id = sourceTriggerId;
    if (cursor) params.cursor = cursor;
    const page = getStoredPage().safeParse(
      await client.get(path, params, { signal, retryPolicy: "none" }),
    );
    if (!page.success || !indexSourceSchedules(page.data.data, stored, environments)) return;
    cursor = page.data.page_info.next;
    if (cursor && seen.has(cursor)) return;
    if (cursor) seen.add(cursor);
  } while (cursor);
  return stored;
}

function formatSchedule(schedule: ListedSchedule): string {
  const timezone = schedule.timezone ? ` ${sanitizeLogText(schedule.timezone)}` : "";
  const local =
    `${schedule.id} -> ${schedule.target.kind}:${schedule.target.id} (${schedule.schedule}${timezone})`;
  const stored = schedule.storedSchedule;
  if (stored === undefined) return local;
  const statuses = stored ? [formatStatus(stored, "stored")] : [];
  for (const row of schedule.environmentSchedules ?? []) {
    const id = sanitizeLogText(row.runtime_target_environment_id ?? "unavailable");
    statuses.push(formatStatus(row, `environment ${id}`));
  }
  return `${local} ${statuses.join(" ") || "[not stored]"}`;
}

function formatStatus(stored: StoredSchedule, label: string): string {
  const state = stored.health_status?.state;
  const health = state ? `, health: ${state}` : "";
  const lastRunAt = stored.health_status?.last_run_at;
  const lastRun = lastRunAt === undefined
    ? ""
    : `, last run: ${sanitizeLogText(lastRunAt ?? "never")}`;
  const nextRun = stored.next_run_at === undefined
    ? ""
    : `, next run: ${sanitizeLogText(stored.next_run_at ?? "none")}`;
  const paused = typeof stored.paused_reason === "string"
    ? `, paused: ${sanitizeLogText(stored.paused_reason)}`
    : "";
  const timezoneWarning = typeof stored.timezone_warning === "string"
    ? `, timezone warning: ${sanitizeLogText(stored.timezone_warning)}`
    : "";
  const failedAt = Date.parse(stored.last_failure_at ?? "");
  const succeededAt = Date.parse(stored.last_successful_at ?? "");
  const failureCode = stored.last_failure_code
    ? ` (${sanitizeLogText(stored.last_failure_code)})`
    : "";
  const lastFailure = Number.isFinite(failedAt) &&
      (!Number.isFinite(succeededAt) || failedAt > succeededAt)
    ? `, last failure: ${sanitizeLogText(stored.last_failure_at!)}${failureCode}`
    : "";
  return `[${label}: ${stored.status}${health}${lastRun}${nextRun}${paused}${timezoneWarning}${lastFailure}]`;
}

export async function handleSchedulesCommand(
  _args: ParsedArgs,
  projectDir: string = Deno.cwd(),
): Promise<void> {
  trustOperatorConfiguredVeryfrontApiOrigins();
  await withProjectSourceContext(projectDir, async ({ adapter, config }) => {
    const readStored = scheduleReader();
    const result = await discoverSchedules({
      projectDir,
      adapter,
      config,
      allowHostProjectCodeExecution: true,
    });
    // Only a complete read can establish absence. Keep the local output on any Cloud failure.
    const stored = result.items.length && readStored
      ? await readStored().catch(() => undefined)
      : undefined;
    await outputTriggerList<ListedSchedule>({
      command: "schedules",
      items: stored
        ? result.items.map((item) => ({
          ...item,
          storedSchedule: stored.main.get(item.id) ?? null,
          environmentSchedules: Array.from(stored.environments.get(item.id)?.values() ?? []),
        }))
        : result.items,
      errors: result.errors,
      formatItem: formatSchedule,
    });
  }, { checkLinkedLogin: false });
}
