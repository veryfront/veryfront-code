import type { CommandHelp } from "../../help/types.ts";

export const upHelp: CommandHelp = {
  name: "up",
  category: "deploy",
  description: "Create and publish the initial cloud preview",
  usage: "veryfront up [options]",
  options: [
    {
      flag: "--name <name>",
      description: "Name of the project to create; its slug comes from this name",
    },
    {
      flag: "-f, --force",
      description: "Accept the inferred project name. Never confirms a project in another account",
    },
    {
      flag: "--account <slug|id>",
      description: "Account of an existing project outside your own account that up may push to",
    },
    {
      flag: "--dry-run",
      description: "Preview without executing",
    },
    {
      flag: "--adopt-new-deps",
      description:
        "When up pushes again, accept resolved dependencies package.json does not declare, or that the resolver moved between dependencies and devDependencies. Without it, up refuses them",
    },
  ],
  examples: [
    "veryfront up",
    'veryfront up --name "Support Desk"',
    "veryfront up --dry-run",
    "veryfront up --force",
  ],
  notes: [
    "Links or creates the project, pushes the local source to main, and publishes its preview",
    "--name applies only when up creates the project. Without it, up uses the package.json name, or the folder name when there is none. A linked project keeps its name",
    "up names the account of an existing project before it pushes. A project from VERYFRONT_PROJECT_SLUG or a config file that belongs to an account other than your own needs --account, or a yes in an interactive terminal",
    "Use veryfront push for subsequent preview updates",
    "Run veryfront deploy when the preview is ready for production",
  ],
};
