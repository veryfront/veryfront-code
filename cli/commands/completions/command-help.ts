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
    "After veryfront integration call github__get_current_user --args-file, add a space and press Tab to complete a file path.",
    "After veryfront schedule run daily-triage --input, add a space and press Tab to complete a file path.",
  ],
  examples: [
    "veryfront completions bash",
    "veryfront completions zsh",
    "veryfront completions fish",
    'eval "$(veryfront completions bash)"',
  ],
};
