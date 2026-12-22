import type { CommandHelp } from "../../help/types.ts";

export const initHelp: CommandHelp = {
  name: "init",
  category: "project",
  description: "Initialize a new Veryfront project",
  usage: "veryfront init [project-name] [options]",
  options: [
    {
      flag: "--cloud",
      description:
        "Link a new Cloud project without prompting. Connected dev syncs source to preview.",
    },
    { flag: "--no-cloud", description: "Skip Cloud setup and use your own provider key." },
    {
      flag: "-t, --template <name>",
      description:
        "Project template (minimal | ai-agent | docs-agent, also chat-with-your-docs | agentic-workflow | multi-agent-system | coding-agent | saas-starter), a Veryfront template slug, or a public GitHub repository as <owner>/<repo>",
    },
    {
      flag: "--runtime <name>",
      description: "Target JavaScript runtime (node | bun | deno)",
      default: "node",
    },
    {
      flag: "--integrations <list>",
      description: "Service integrations for chat template (gmail,slack,github,calendar)",
    },
    {
      flag: "--deploy",
      description: "Deploy to cloud after scaffolding (requires auth)",
    },
    {
      flag: "-f, --force",
      description: "Overwrite existing files and directories",
    },
    {
      flag: "-c, --config <file>",
      description: "JSON config file for programmatic scaffolding",
    },
    {
      flag: "--skip-install",
      description: "Skip automatic dependency installation",
    },
    {
      flag: "--skip-env-prompt",
      description: "Skip environment variable prompts",
    },
  ],
  examples: [
    "veryfront init                              # Interactive wizard",
    "veryfront init my-app",
    "veryfront init my-app --template ai-agent",
    "veryfront init my-rag --template docs-agent",
    "veryfront init my-pipeline --template agentic-workflow",
    "veryfront init my-triage --template agentic-case-processing-salesforce",
    "veryfront init my-app --template <owner>/<repo>    # Public GitHub repository",
    "veryfront init my-app --deploy              # Create and deploy",
    "veryfront init --config project.json        # From config file",
  ],
  notes: [
    "Run without arguments for interactive wizard",
    "Interactive mode prompts for: location, template, runtime, and git initialization",
    "After scaffolding, optionally create or choose a Cloud project without publishing source",
    "Project identity is saved in veryfront.json; remove any credentials before committing it",
    "Use --deploy to create, push, and deploy in one step",
    "Config file supports: name, template, runtime, integrations, skipInstall, skipEnvPrompt, env",
    "A template that is not a bundled starter is looked up in the Veryfront template catalog, then downloaded from its public GitHub repository without credentials",
  ],
};
