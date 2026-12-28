import type { CommandHelp } from "../../help/types.ts";
import { ENV_SUBCOMMANDS } from "./subcommands.ts";

export const envHelp: CommandHelp = {
  name: "env",
  category: "deploy",
  description: "List project environments or mint a short-lived environment token",
  usage: "veryfront env <list|token> [options]",
  subcommands: ENV_SUBCOMMANDS,
  options: [
    {
      flag: "-e, --env, --environment <name>",
      description: "Environment the token can access (required for token)",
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
    "veryfront env token --env production",
    "veryfront env token --env staging --project my-app",
    "veryfront env token --env production --json",
  ],
  notes: [
    "Requires VERYFRONT_API_KEY or an authenticated Veryfront login",
    "List shows the name, environment ID, hostname if assigned, and active release ID",
    "The token is bound to one project and environment and expires after the API-provided lifetime",
    "Human output for token contains only the credential. Capture it with command substitution instead of pasting it into another command",
  ],
};
