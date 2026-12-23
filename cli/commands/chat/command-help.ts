import type { CommandHelp } from "../../help/types.ts";

export const chatHelp: CommandHelp = {
  name: "chat",
  category: "ai",
  description: "Ask a project agent one question and print its reply, without a browser",
  usage: 'veryfront chat <agent-id> "<message>" [options]',
  options: [
    {
      flag: "--model <provider/model>",
      description: "Override the agent's model for this message",
    },
    {
      flag: "--max-output-tokens <count>",
      description: "Limit the agent's output tokens for this message",
    },
    {
      flag: "--timeout <seconds>",
      description:
        "Fail the message when the agent runs longer than this (default: 300, 0 disables the limit)",
    },
    {
      flag: "--project-dir <path>",
      description: "Project directory to load agents from (default: the working directory)",
    },
    {
      flag: "--debug",
      description: "Print agent discovery warnings and the tool calls the reply used",
    },
  ],
  examples: [
    'veryfront chat assistant "What is 128 divided by 8?"',
    'veryfront chat assistant "What is 128 divided by 8?" --json',
    'veryfront chat support-agent "Summarise ticket 42" --model anthropic/claude-sonnet-4-6',
    'veryfront chat assistant "Run the long report" --timeout 0',
  ],
};
