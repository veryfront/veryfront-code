import type { CommandHelp } from "../../help/types.ts";
import { ENV_SUBCOMMANDS } from "./subcommands.ts";

export const envHelp: CommandHelp = {
  name: "env",
  category: "deploy",
  description:
    "Create, list, rename or delete environments, manage variables, or mint a short-lived token",
  usage:
    "veryfront env <create|list|token|vars> [options] | veryfront env delete <name> [options] | veryfront env rename <name> <new-name> [options] | veryfront env vars get <KEY> --env <name> [options] | veryfront env vars delete <KEY> --env <name> [options] | veryfront env vars rename <KEY> <NEW_KEY> --env <name> [options]",
  subcommands: ENV_SUBCOMMANDS,
  nestedSubcommands: { vars: ["get", "set", "rename", "delete"] },
  options: [
    {
      flag: "-e, --env, --environment <name>",
      description: "Exact environment name (required for token and vars)",
    },
    {
      flag: "--value <value>",
      description: "Value to set (vars set only). Omit to read piped standard input",
    },
    {
      flag: "--keys <A,B>",
      description: "Check up to 100 variable keys and report missing keys (vars only)",
    },
    {
      flag: "--sort <key|updated>",
      subcommands: ["vars"],
      description:
        "Sort variables by key (default) or newest update first (vars only, incompatible with --keys)",
    },
    {
      flag: "--search <text>",
      subcommands: ["list"],
      description: "Filter the list by a name or domain substring (case-insensitive)",
    },
    {
      flag: "--search <text>",
      subcommands: ["vars"],
      description:
        "Filter variable keys by a case-insensitive substring (vars only, incompatible with --keys)",
    },
    {
      flag: "--sort <name|updated>",
      subcommands: ["list"],
      description:
        "Sort by name or update time. Defaults to A to Z for name and newest first for updated",
    },
    {
      flag: "--order <asc|desc>",
      subcommands: ["list"],
      description: "Set the sort direction. Without --sort, order by name",
    },
    {
      flag: "--name <name>",
      description: "Filter the list by exact environment name",
    },
    {
      flag: "--private",
      description: "List only private (protected) environments",
    },
    {
      flag: "--public",
      description: "List only public (unprotected) environments",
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
      flag: "-y, --yes",
      subcommands: ["delete", "vars"],
      description: "Confirm deletion without a prompt (delete and vars delete only)",
    },
    {
      flag: "-j, --json",
      description: "Output a machine-readable JSON envelope",
    },
  ],
  examples: [
    "veryfront env create preview",
    "veryfront env vars delete LOG_LEVEL --env preview --yes",
    "veryfront env vars delete LOG_LEVEL --env preview --project my-app --yes --json",
    "veryfront env rename qa qa-2",
    "veryfront env delete preview-2 --yes",
    "veryfront env delete preview-2 --project my-app --yes --json",
    "veryfront env list",
    "veryfront env list --name preview",
    "veryfront env list --search prev",
    "veryfront env list --public",
    "veryfront env list --sort updated",
    "veryfront env list --sort updated --order asc",
    "veryfront env list --project my-app --json",
    "veryfront env vars --env preview",
    "veryfront env vars --env preview --json",
    "veryfront env vars --env preview --sort updated",
    "veryfront env vars --env preview --search url --sort updated",
    "veryfront env vars --env preview --keys LOG_LEVEL,API_URL",
    "veryfront env vars --env preview --keys LOG_LEVEL,API_URL --json",
    "veryfront env vars get LOG_LEVEL --env preview",
    "veryfront env vars get LOG_LEVEL --env preview --json",
    "veryfront env vars set LOG_LEVEL --env preview --value debug",
    "printf '%s' debug | veryfront env vars set LOG_LEVEL --env preview --json",
    "veryfront env vars rename LOG_LEVEL APP_LOG_LEVEL --env preview",
    "veryfront env vars rename LOG_LEVEL APP_LOG_LEVEL --env preview --json",
    "veryfront env token --env production",
    "veryfront env token --env staging --project my-app",
    "veryfront env token --env production --json",
  ],
  notes: [
    "Create takes one nonempty name and prints the new environment name and ID. JSON includes the API environment object",
    "Create sends an Idempotency-Key for the request; separate command invocations create separate requests",
    "Vars delete removes one key and asks for confirmation. Use --yes in a non-interactive terminal or with --json",
    "Deleting a key that is not set in the environment exits with an error",
    "Rename requires an exact, unique environment name",
    "Renaming preview, staging or production stops the matching hosted URLs from resolving",
    "Update --env <name> references in scripts after a rename",
    "Requires VERYFRONT_API_KEY or an authenticated Veryfront login",
    "Delete takes an exact environment name: veryfront env delete <name> [--project <ref>] [--yes] [--json]",
    "Delete removes the environment and its deployments, domains and variables. Confirm the prompt or pass --yes; non-interactive and JSON use require --yes",
    "The API refuses deletion of the last environment or an environment whose assignment changed or dedicated server retirement is pending",
    "List search requires a server that supports the environment search parameter; matching domains can be omitted from the response",
    "Sorting requires a server that supports environment sort parameters",
    "List search is a nonempty literal substring of the name or an attached domain; --search and --name intersect",
    "--private and --public are mutually exclusive and intersect with --name and --search",
    'List shows the name, environment ID, hostname if assigned, active release ID, any attached domains, "private" for protected environments, and last update time in UTC when available',
    'Vars shows each variable key, "no value" when it has none, and its last update time. Values are never printed',
    'With --keys, vars reads only the named keys and prints each absent key as "missing". JSON includes variables and missing arrays. More than 100 keys are refused before any request',
    "Use vars get <KEY> to see whether a value is stored, the masked value and the recorded creation and update times. A missing key exits with an error",
    "Use vars set <KEY> to create or replace a variable. Pipe sensitive values through standard input to keep them out of shell history. The CLI removes one final line ending from standard input",
    "Use vars rename <KEY> <NEW_KEY> to rename one variable. Its value is kept and is never read, sent or printed",
    "Use --value= for an empty value, or --value=-text for a value starting with a hyphen",
    "The token is bound to one project and environment and expires after the API-provided lifetime",
    "Human output for token contains only the credential. Capture it with command substitution instead of pasting it into another command",
  ],
};
