import type { CommandHelp } from "../../help/types.ts";

export const unlinkHelp: CommandHelp = {
  name: "unlink",
  category: "project",
  description: "Remove this directory's link to a cloud project",
  usage: "veryfront unlink [options]",
  options: [
    {
      flag: "-d, --project-dir <dir>",
      description: "Directory to unlink (default: current directory)",
    },
    { flag: "--json", description: "Output the result as JSON" },
  ],
  examples: [
    "veryfront unlink",
    "veryfront unlink --project-dir ./apps/web",
    "veryfront unlink --json",
  ],
};
