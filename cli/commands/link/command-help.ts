import type { CommandHelp } from "../../help/types.ts";

export const linkHelp: CommandHelp = {
  name: "link",
  category: "project",
  description: "Link this directory to an existing cloud project",
  usage: "veryfront link <slug> [options]",
  options: [
    {
      flag: "-p, --project <slug>",
      description: "Project slug to link (same as the positional argument)",
    },
    {
      flag: "-d, --project-dir <dir>",
      description: "Directory to link (default: current directory)",
    },
    { flag: "--json", description: "Output the linked project as JSON" },
  ],
  examples: [
    "veryfront link my-app",
    "veryfront link my-app --project-dir ./apps/web",
    "veryfront link my-app --json",
  ],
};
