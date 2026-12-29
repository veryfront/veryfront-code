import type { CommandHelp } from "../../help/types.ts";

export const whoamiHelp: CommandHelp = {
  name: "whoami",
  category: "auth",
  description: "Show the current authenticated identity",
  usage: "veryfront whoami",
  options: [],
  examples: ["veryfront whoami", "veryfront whoami --json"],
  notes: [
    "Shows your signed-in user or the API key you are using",
    "For API keys, shows the name, prefix, key type, scopes and expiry when available",
    "Use --json to include the key ID, scope, project and account IDs, and status",
    "Checks both environment variable and stored token",
    "Exits 0 when a credential validates and 1 when none does, so scripts can gate on it",
  ],
};
