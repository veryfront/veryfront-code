import type { CommandHelp } from "../../help/types.ts";
import { ENV_SUBCOMMANDS } from "./subcommands.ts";

export const envHelp: CommandHelp = {
  name: "env",
  category: "deploy",
  description: "List environments or variable keys, or mint a short-lived token",
  usage: "veryfront env <list|token|vars> [options]",
  subcommands: ENV_SUBCOMMANDS,
  options: [
    {
      flag: "-e, --env, --environment <name>",
      description: "Environment to read or mint a token for (required for token and vars)",
    },
    {
      flag: "--name <name>",
      description: "Filter the list by exact environment name",
    },
    {
      flag: "-p, --project <ref>",
      description: "Project slug or ID (default: the configured project)",
    },
    {
      flag: "-d, --dir <path>",
      description: "Project directory (default: current directory)",
    },
    {
      flag: "-j, --json",
      description: "Output a machine-readable JSON envelope",
    },
  ],
  examples: [
    "veryfront env list",
    "veryfront env list --name preview",
    "veryfront env list --project my-app --json",
    "veryfront env vars --env preview",
    "veryfront env vars --env preview --json",
    "veryfront env token --env production",
    "veryfront env token --env staging --project my-app",
    "veryfront env token --env production --json",
  ],
  notes: [
    "Requires VERYFRONT_API_KEY or an authenticated Veryfront login",
    "List shows the name, environment ID, hostname if assigned, and active release ID",
    'Vars shows each variable key, "no value" when it has none, and its last update time. Values are never printed',
    "The token is bound to one project and environment and expires after the API-provided lifetime",
    "Human output for token contains only the credential. Capture it with command substitution instead of pasting it into another command",
  ],
};
