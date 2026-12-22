import type { CommandHelp } from "../../help/types.ts";

export const loginHelp: CommandHelp = {
  name: "login",
  category: "auth",
  description: "Authenticate with Veryfront",
  usage: "veryfront login [options]",
  options: [
    {
      flag: "--no-browser",
      description: "Print a URL and code and wait for approval in another browser",
    },
    {
      flag: "--google",
      description: "Login with Google OAuth",
    },
    {
      flag: "--github",
      description: "Login with GitHub OAuth",
    },
    {
      flag: "--microsoft",
      description: "Login with Microsoft OAuth",
    },
    {
      flag: "--token",
      description: "Enter API token manually",
    },
  ],
  examples: [
    "veryfront login",
    "veryfront login --no-browser",
    "veryfront login --google",
    "veryfront login --github",
    "veryfront login --microsoft",
    "veryfront login --token",
  ],
  notes: [
    "Without options, a valid session returns immediately. Use an explicit method to sign in again.",
    "If VERYFRONT_API_KEY or VERYFRONT_API_TOKEN is set in your shell, unset or replace it before using another method to switch accounts.",
    "Explicit methods (--google, --github, --microsoft, --token, --no-browser) are not supported with --json. Combining them with --json returns a usage error.",
    "OAuth methods open browser for authentication",
    "Token is stored in ~/.config/veryfront/token",
    "Exits 1 when no credential was obtained, so scripts can gate on it",
  ],
};
