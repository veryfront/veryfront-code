import type { CommandHelp } from "../../help/types.ts";
import { SCHEDULE_RUN_STATUSES, SCHEDULE_SUBCOMMANDS } from "./subcommands.ts";

export const scheduleHelp: CommandHelp = {
  name: "schedule",
  category: "ai",
  description:
    "List and inspect schedules, view runs, run, activate, update, pause, resume, or delete schedules",
  usage: `veryfront schedule <${SCHEDULE_SUBCOMMANDS.join("|")}> [options]`,
  subcommands: SCHEDULE_SUBCOMMANDS,
  options: [
    {
      flag: "--input <file>",
      description: "JSON object file to override the schedule input (run only)",
    },
    {
      flag: "--name <name>",
      description: "Updated schedule name (update only)",
      subcommands: ["update"],
    },
    {
      flag: "--cron <expr>",
      description: "Updated cron expression (update only)",
      subcommands: ["update"],
    },
    {
      flag: "--timezone <zone>",
      description: "Updated IANA timezone (update only)",
      subcommands: ["update"],
    },
    {
      flag: "--cursor <value>",
      description: "Read the next page of runs using the previous page cursor (runs only)",
    },
    {
      flag: "--limit <n>",
      description: "Maximum runs per page, 1 to 100 (runs only; default: 20)",
      subcommands: ["runs"],
    },
    {
      flag: `--status <${SCHEDULE_RUN_STATUSES.join("|")}>`,
      subcommands: ["runs"],
      description:
        "Filter runs by status. Repeat the flag or separate values with commas (runs only).",
    },
    {
      flag: "--remote",
      description:
        "Run the pushed schedule in Veryfront Cloud; uses explicit project references or package/directory inference when no module config exists, and cannot be combined with --input (run only)",
    },
    {
      flag: "--all",
      description: "Activate every schedule in the pushed source (activate only)",
    },
    {
      flag: "-d, --dir <path>",
      description: "Project directory (default: current directory)",
    },
    {
      flag: "-y, --yes",
      description: "Confirm schedule deletion without a prompt",
    },
    {
      flag: "--json",
      description: 'Output as JSON. Activation includes a "created" flag when known.',
    },
    {
      flag: "--debug",
      description: "Enable debug logging (run only)",
    },
  ],
  notes: [
    "Use update <id> with a stored schedule UUID or main-branch source ID and at least one of --name, --cron, or --timezone. Only supplied fields change. The updated schedule uses the same output as get.",
    "Listings show the schedule timezone after the cron expression when the definition sets one.",
    "Use get <id> with a stored schedule UUID or a main-branch source ID. Details show status and the next run time in UTC, or none when unavailable. JSON data contains the original schedule returned by the API.",
    'For get and update, "Timezone warning:" appears below the timezone when Veryfront reports a warning.',
    'For get and update, "Paused:" shows the reason when available. "Last failure:" shows the time and optional code if the failure is newer than the last success or no success is recorded.',
    "Use runs <source-id> to read one page of recent agent, task, and workflow runs (start time, status, run ID). When another page is available, the last line shows the command to read it with the same --status, --limit and --dir values. JSON data contains the original REST page and its next cursor.",
    "After runs, pause, resume, or delete, pass the source ID of a stored main-branch schedule as a positional argument.",
    "Deletion runs in the background. Pass --yes with --json or when no prompt is available.",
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
    "veryfront schedule list",
    "veryfront schedule list --json",
    "veryfront schedule get daily-triage",
    'veryfront schedule update daily-triage --cron "0 8 * * *" --timezone UTC',
    "veryfront schedule get <SCHEDULE_ID> --json",
    "veryfront schedule runs daily-triage",
    "veryfront schedule runs daily-triage --status failed",
    "veryfront schedule runs daily-triage --limit 5",
    "veryfront schedule runs daily-triage --json",
    "veryfront schedule runs daily-triage --cursor <CURSOR> --json",
    "veryfront schedule run daily-triage",
    "veryfront schedule run daily-triage --input fixtures/priority-queue.json --json",
    "veryfront schedule run daily-triage --remote --json",
    "veryfront schedule activate daily-triage",
    "veryfront schedule activate --all --json",
    "veryfront schedule pause daily-triage",
    "veryfront schedule resume daily-triage --json",
    "veryfront schedule delete daily-triage",
    "veryfront schedule delete daily-triage --yes --json",
  ],
};
