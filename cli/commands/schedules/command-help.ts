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
    "Listings show the stored schedule status and health on the main branch when available.",
    'Each line shows the last run start time when available, or "never" if no start was recorded.',
    "In JSON, storedSchedule contains id, status, and optional health_status with state and last_run_at.",
    "The last_run_at field is null if no run start was recorded.",
    "The CLI returns null for storedSchedule if no match exists and omits it if the lookup is unavailable.",
  ],
  examples: [
    "veryfront schedules",
    "veryfront schedules --json",
  ],
};
