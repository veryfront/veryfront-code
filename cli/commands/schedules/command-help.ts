import type { CommandHelp } from "../../help/types.ts";

export const schedulesHelp: CommandHelp = {
  name: "schedules",
  hidden: true,
  category: "ai",
  description: "List source-defined schedules",
  usage: "veryfront schedules [options]",
  options: [
    {
      flag: "--json",
      description: "Output discovered schedules and errors as JSON",
    },
  ],
  notes: [
    "Listings show the schedule timezone after the cron expression when the definition sets one.",
    "Listings show status and health on main and by environment ID. JSON keeps main in storedSchedule and lists environmentSchedules separately.",
    'Each line shows the last run start time when available, or "never" if no start was recorded.',
    "In JSON, storedSchedule contains id, status, and optional health_status with state and last_run_at.",
    "The last_run_at field is null if no run start was recorded.",
    'Each line also shows the next fire time in UTC when available, or "none" if Cloud reports none.',
    "In JSON, storedSchedule includes next_run_at when available; it is null for a paused, deleting or completed schedule, when the run limit is reached, or when no next fire can be calculated.",
    "Listings show the system pause reason when Veryfront reports one. In JSON, storedSchedule.paused_reason is null or omitted when no reason is available.",
    "Listings show the timezone warning when Veryfront reports one. In JSON, storedSchedule.timezone_warning is null for a supported timezone and omitted when unavailable.",
    "Listings show the last failure time and code when the failure is newer than the last successful run, or no success is recorded. The code is omitted when unavailable.",
    "In JSON, storedSchedule includes last_failure_at, last_failure_code, and last_successful_at when available; these fields can be null and are omitted when the API does not provide them.",
    "The CLI returns null for storedSchedule if no match exists and omits it if the lookup is unavailable.",
  ],
  examples: [
    "veryfront schedules",
    "veryfront schedules --json",
  ],
};
