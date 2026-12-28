import type { CommandHelp } from "../../help/types.ts";

export const completionsHelp: CommandHelp = {
  name: "completions",
  hidden: true,
  category: "development",
  description: "Generate shell completion scripts",
  usage: "veryfront completions <shell>",
  options: [],
  notes: [
    "Type veryfront integration followed by a space and press Tab to list subcommands.",
    "After veryfront integration connect github --scope, add a space and press Tab to list user and project.",
  ],
  examples: [
    "veryfront completions bash",
    "veryfront completions zsh",
    "veryfront completions fish",
    'eval "$(veryfront completions bash)"',
  ],
};
