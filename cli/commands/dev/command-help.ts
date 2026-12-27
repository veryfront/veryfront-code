import type { CommandHelp } from "../../help/types.ts";

export const devHelp: CommandHelp = {
  name: "dev",
  category: "development",
  description: "Start local development with HMR; sync source when connected to Cloud",
  usage: "veryfront dev [options]",
  options: [
    {
      flag: "--cloud",
      description: "Use a linked Cloud project or create one. Sync source to preview.",
    },
    {
      flag: "--no-cloud",
      description: "Use your own provider key without Cloud inference or source sync.",
    },
    {
      flag: "--port <number>",
      description: "TCP port from 1 to 65535; 0 selects a free port (also reads PORT env var)",
      default: "3000",
    },
    {
      flag: "--project <directory>",
      description: "Run a local project directory (defaults to the current directory)",
    },
    {
      flag: "--env <name>",
      description:
        "Exact name of one shared Cloud environment for local execution (default: preview)",
    },
    {
      flag: "--no-hmr",
      description: "Disable hot module replacement",
    },
    {
      flag: "--no-sync",
      description:
        "Start a linked project local-only, without source sync (also VERYFRONT_DEV_NO_SYNC=1)",
    },
    {
      flag: "--open",
      description: "Open browser automatically",
    },
  ],
  examples: [
    "veryfront dev",
    "veryfront dev --port 8080",
    "veryfront dev --project ./my-app",
    "PORT=3001 veryfront dev",
    "veryfront dev --open",
    "veryfront dev --env preview",
    "veryfront dev --no-hmr",
    "veryfront dev --no-sync",
  ],
  notes: [
    "Port selection priority (highest to lowest):",
    "  1. --port / -p flag",
    "  2. PORT env var",
    "  3. VERYFRONT_PORT env var",
    "  4. Default: 3000",
    "",
    "When the requested port is taken, the server falls forward to the next",
    "free port. Open the URL the CLI prints to reach the running server.",
    "",
    "A project linked to Veryfront Cloud pushes its local source at startup and",
    "stops when the push conflicts with remote changes. Use --no-sync to start",
    "local-only instead: nothing is pushed or pulled, the project, pull and push",
    "shortcuts are off, and connected agent runs and the Studio link are",
    "unavailable for that session. A stored login still serves model calls.",
  ],
};
