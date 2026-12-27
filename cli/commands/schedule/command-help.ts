import type { CommandHelp } from "../../help/types.ts";

export const scheduleHelp: CommandHelp = {
  name: "schedule",
  category: "ai",
  description: "List, run, or activate source-defined schedules",
  usage: "veryfront schedule <list|run|activate> [options]",
  options: [
    {
      flag: "--input <file>",
      description: "JSON object file to override the schedule input (run only)",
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
      flag: "--json",
      description: 'Output as JSON. Activation includes a "created" flag when known.',
    },
    {
      flag: "--debug",
      description: "Enable debug logging (run only)",
    },
  ],
  notes: [
    "Listings show the stored schedule status on the main branch when Cloud is available.",
    "In JSON, storedSchedule contains id and status, is null if no match exists, and is omitted if the lookup is unavailable.",
  ],
  examples: [
    "veryfront schedule list",
    "veryfront schedule list --json",
    "veryfront schedule run daily-triage",
    "veryfront schedule run daily-triage --input fixtures/priority-queue.json --json",
    "veryfront schedule run daily-triage --remote --json",
    "veryfront schedule activate daily-triage",
    "veryfront schedule activate --all --json",
  ],
};
