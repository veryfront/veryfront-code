import type { CommandHelp } from "../../help/types.ts";

export const sandboxHelp: CommandHelp = {
  name: "sandbox",
  category: "development",
  description: "Run a command with your local Git changes in a running sandbox",
  usage: "veryfront sandbox run [--sandbox <id>] [--timeout <seconds>] -- <command...>",
  subcommands: ["run"],
  options: [
    {
      flag: "--sandbox <id>",
      description:
        "Select a running sandbox by ID. Defaults to the only running sandbox in your linked project.",
    },
    {
      flag: "--timeout <seconds>",
      description: "Request a timeout in whole seconds (currently 1 to 55, default 30).",
    },
  ],
  examples: [
    "veryfront sandbox run --timeout 45 -- pnpm test",
    "veryfront sandbox run --sandbox <id> -- sh -c 'pwd && ls'",
  ],
  notes: [
    "Run from a Git checkout. The CLI sends changed tracked and untracked files from the repository root, excluding ignored files. Each checkout has its own sandbox folder.",
    "Root and nested .gitignore rules apply even to tracked files. Ignore .env before running a command to keep it local.",
    "The command runs in the same relative folder as in your local checkout. Run from a subfolder that contains a synced file or from the repository root.",
    "Arguments after -- go to the remote command. Output streams to your terminal and the CLI returns the remote exit code.",
  ],
};
