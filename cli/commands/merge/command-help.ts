import type { CommandHelp } from "../../help/types.ts";

export const mergeHelp: CommandHelp = {
  name: "merge",
  category: "deploy",
  description: "Merge a branch into main (or another branch)",
  usage: "veryfront merge <branch> [options]",
  options: [
    {
      flag: "--into <branch>",
      description: "Target branch to merge into (default: main)",
    },
    {
      flag: "--project, -p <slug>",
      description: "Project slug or ID (default: the project linked to this folder)",
    },
    {
      flag: "-f, --force",
      description: "Merge without confirmation",
    },
    {
      flag: "--dry-run",
      description: "Preview merge without executing",
    },
  ],
  examples: [
    "veryfront merge feature-login",
    "veryfront merge hotfix --into staging",
    "veryfront merge feature-header --dry-run",
  ],
  notes: [
    "Requires `veryfront login` or VERYFRONT_API_KEY",
    "A self-hosted apiUrl in veryfront.json or a project .env file needs VERYFRONT_API_URL set in your shell or CI environment to confirm the host",
    "Use --dry-run to preview which files would be merged",
    "Moves the push receipt to the target if it matches the push, even if Preview added veryfront.dependencies.lock. The receipt keeps its original digest",
    "--dry-run reports conflicting file paths; resolve those conflicts in Studio",
  ],
};
