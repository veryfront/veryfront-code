import type { CommandHelp } from "../../help/types.ts";

export const apiKeysHelp: CommandHelp = {
  name: "api-keys",
  category: "project",
  description: "List API keys for the linked project",
  usage: "veryfront api-keys list [--json]",
  subcommands: ["list"],
  options: [{ flag: "--json, -j", description: "Output API key metadata as JSON" }],
  examples: ["veryfront api-keys list", "veryfront api-keys list --json"],
  notes: [
    "Lists active, expired and revoked keys. Shows key prefixes and never the secret values.",
    "You need project.api_keys.read on the linked project.",
  ],
};
