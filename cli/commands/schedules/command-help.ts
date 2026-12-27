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
    "Listings show the stored schedule status on the main branch when Cloud is available.",
    "In JSON, storedSchedule contains id and status, is null if no match exists, and is omitted if the lookup is unavailable.",
  ],
  examples: [
    "veryfront schedules",
    "veryfront schedules --json",
  ],
};
