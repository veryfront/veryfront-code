import type { CommandHelp } from "../../help/types.ts";

export const deployHelp: CommandHelp = {
  name: "deploy",
  category: "deploy",
  description: "Promote a branch to an environment",
  usage: "veryfront deploy [options]",
  options: [
    {
      flag: "-p, --project <slug>",
      description: "Project to deploy (default: the project this directory is linked to)",
    },
    {
      flag: "-d, --dir <path>",
      description: "Project directory (default: current directory)",
    },
    {
      flag: "-b, --branch <name>",
      description: "Branch to release from (default: main)",
    },
    {
      flag: "-e, --env, --environment <name>",
      description: "Environment to deploy to (default: production)",
    },
    {
      flag: "--release-name <name>",
      description: "Custom release name (auto-generated if omitted)",
    },
    {
      flag: "--dry-run",
      description: "Preview without executing",
    },
    {
      flag: "-q, --quiet",
      description: "Suppress progress and summary output",
    },
    {
      flag: "--adopt-new-deps",
      description:
        "Passed to the source push, like veryfront up --adopt-new-deps. No effect today: deploy only pushes a project's first upload, which never reconciles dependencies",
    },
  ],
  examples: [
    "veryfront deploy",
    "veryfront deploy --environment staging",
    "veryfront deploy --branch feature-x --environment staging",
    "veryfront deploy --release-name v1.2.0",
    "veryfront deploy --dry-run",
    "veryfront deploy --project my-app --environment production",
  ],
  notes: [
    "Requires VERYFRONT_API_KEY or an authenticated Veryfront login",
    "In a folder with no linked project, asks before it creates or uses the project named after the folder, and stops when it cannot ask (--yes, --quiet, JSON, no terminal). Run veryfront up to create one",
    "Promotes main when --branch is omitted",
    "Pushes main before the first deploy when no verified push exists",
    "With --project, promotes only: the working directory is never pushed, so the selected project directory's push receipt must already name that project",
    "Creates a new release from the resolved branch",
    "If Preview adds veryfront.dependencies.lock after your push, review the pins and run veryfront push again on the same branch before deploying",
    "Verifies the target environment points to the created deployment before succeeding",
    "Probes a protected environment with a short-lived environment access token obtained by exchanging the API key, and warns when only the access gate answered, so the app itself was never observed serving",
  ],
};
