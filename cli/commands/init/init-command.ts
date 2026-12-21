import { trustOperatorConfiguredVeryfrontApiOrigins } from "#cli/outbound-fetch";
/*******************************
 * Main init command implementation
 * @module
 *******************************/

import { cliLogger as logger, isVerbose } from "#cli/utils";
import { brand, dim } from "#cli/ui";
import { createTransientSpinner } from "../../ui/progress.ts";
import { INVALID_ARGUMENT } from "veryfront/errors";
import type { InitOptions, InitRuntime, InitTemplate } from "./types.ts";
import { cwd } from "veryfront/platform";
import { getDlxCommand, getInstallCommand, getRunCommand } from "../../utils/package-manager.ts";
import {
  createProject,
  type CreateProjectResult,
  listScaffoldTemplates,
  type ProjectCreationObserver,
  resolveScaffoldTemplate,
} from "../../shared/project-creation.ts";
import { loadRemoteTemplate, type RemoteTemplate } from "../../shared/remote-template.ts";
import { validateProjectName } from "../../shared/project-name.ts";
import { promptForEnvVars } from "../../utils/env-prompt.ts";
import { runInteractiveWizard, shouldRunWizard } from "./interactive-wizard.ts";
import { isTTY } from "#cli/utils";
import { isInteractive } from "../../shared/interactive.ts";
import { chooseCloudProject, type CloudProjectChoice } from "../../shared/cloud-project.ts";
import { inferenceSetupOptionLines } from "../../shared/inference-setup.ts";
import { processEnvValue } from "../dev/display-options.ts";
import { DEFAULT_TEMPLATE } from "./catalog.ts";

type StructureNode = {
  file: boolean;
  children: Map<string, StructureNode>;
};

interface InitCommandDependencies {
  deployProject?: (projectDir: string) => Promise<string>;
  runWizard?: typeof runInteractiveWizard;
  shouldRunWizard?: typeof shouldRunWizard;
  chooseCloudProject?: typeof chooseCloudProject;
  loadRemoteTemplate?: typeof loadRemoteTemplate;
}

const AUTH_REQUIRED_DEPLOY_MESSAGE = "Authentication required for --deploy.";
const DEPLOYMENT_FAILED_MESSAGE =
  "Deployment failed. Your project was created locally; run veryfront deploy from the project directory after reviewing your credentials and deployment settings.";

function safeDeploymentFailureMessage(error: unknown): string {
  if (error instanceof Error && error.message === AUTH_REQUIRED_DEPLOY_MESSAGE) {
    return AUTH_REQUIRED_DEPLOY_MESSAGE;
  }

  return DEPLOYMENT_FAILED_MESSAGE;
}

export type InitDeploymentStatus =
  | { status: "skipped" }
  | { status: "deployed"; url: string }
  | { status: "failed"; message: string };

export type InitCommandResult =
  | { cancelled: true }
  | ({
    cancelled: false;
    /** The starter name, or the `--template` value a remote template came from. */
    template: string;
    /** `<owner>/<repo>` a remote template was downloaded from. */
    templateRepository?: string;
    /** Integrations a remote template's agents call. */
    templateIntegrations: string[];
    runtime: InitRuntime;
    deployedUrl?: string;
    deployment: InitDeploymentStatus;
  } & CreateProjectResult);

/** Installs the Veryfront skill into the user's coding agents (veryfront/skills). */
export const CODING_AGENT_SKILL_COMMAND = "npx skills add veryfront/skills";

const STRUCTURE_ORDER = [
  "app",
  "pages",
  "agents",
  "tools",
  "workflows",
  "tasks",
  "prompts",
  "resources",
  "skills",
  "components",
  "lib",
  "content",
  "AGENTS.md",
  "README.md",
  "package.json",
  "deno.json",
  "tsconfig.json",
  ".env",
  ".env.example",
  ".gitignore",
];

function structureRank(name: string): number {
  const index = STRUCTURE_ORDER.indexOf(name);
  return index === -1 ? STRUCTURE_ORDER.length : index;
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function sortStructureEntries([nameA, nodeA]: [string, StructureNode], [nameB, nodeB]: [
  string,
  StructureNode,
]): number {
  const rankDiff = structureRank(nameA) - structureRank(nameB);
  if (rankDiff !== 0) return rankDiff;

  if (nodeA.file !== nodeB.file) return nodeA.file ? 1 : -1;
  return compareCodeUnits(nameA, nameB);
}

function renderProjectStructure(rootName: string, paths: string[], maxLines = 22): string[] {
  const root: StructureNode = { file: false, children: new Map() };
  const normalizedPaths = [...new Set(paths)]
    .filter((path) => path && !path.endsWith("/"))
    .sort(compareCodeUnits);

  for (const path of normalizedPaths) {
    const parts = path.split("/").filter(Boolean);
    let current = root;

    for (const [index, part] of parts.entries()) {
      const isFile = index === parts.length - 1;
      let child = current.children.get(part);
      if (!child) {
        child = { file: isFile, children: new Map() };
        current.children.set(part, child);
      }
      if (isFile) child.file = true;
      current = child;
    }
  }

  const lines = [`${rootName}/`];
  let omitted = 0;

  function walk(node: StructureNode, depth: number): void {
    const entries = [...node.children.entries()].sort(sortStructureEntries);

    for (const [name, child] of entries) {
      if (lines.length >= maxLines) {
        omitted++;
        continue;
      }

      lines.push(`${"  ".repeat(depth)}${name}${child.file ? "" : "/"}`);
      if (!child.file) walk(child, depth + 1);
    }
  }

  walk(root, 1);

  if (omitted > 0) {
    lines.push(`${"  ".repeat(1)}... ${omitted} more ${omitted === 1 ? "entry" : "entries"}`);
  }

  return lines;
}

function validateInitProjectName(name: string): string | null {
  const pathError = validateProjectName(name);
  if (pathError) return pathError;

  if (!/^[a-z0-9.-]+$/.test(name)) {
    return "Project name must use lowercase letters, numbers, dots, and hyphens";
  }

  return null;
}

/**
 * The provider settings `veryfront dev` in the new folder will see, as far as
 * `init` knows them: the shell's own values, then the values `init` wrote to
 * the new `.env` for the variables the template and integrations declare. A
 * value the invoking folder's `.env` loaded into this process does not count,
 * since `dev` in the new folder never loads that file. A written value with a
 * `$` reference is not counted: `dev` expands it against an environment `init`
 * cannot see. A key `init` cannot see only leaves the advice in.
 */
export function newProjectEnv(
  writtenValues: Readonly<Record<string, string>>,
  hostValue: (name: string) => string | undefined = processEnvValue,
): (name: string) => string | undefined {
  return (name) => {
    const host = hostValue(name);
    if (host !== undefined) return host;
    const written = writtenValues[name]?.trim();
    return written && !written.includes("$") ? written : undefined;
  };
}

/**
 * Whether the new project can already reach a model without Cloud. The
 * scaffolded agents set no model, so they run the default OpenAI model, and
 * only an OpenAI key serves it: another provider's key alone fails with
 * `default-model-credential-mismatch`, which is what the advice's model line
 * is for.
 */
function newProjectHasInference(env: (name: string) => string | undefined): boolean {
  return Boolean(env("OPENAI_API_KEY")?.trim());
}

/**
 * Offer to link the new project to Veryfront Cloud. When the folder stays
 * unlinked (No, a dismissed prompt, or a failed setup) and no provider key can
 * serve the scaffolded agents, name both ways to get inference.
 */
export async function offerCloudProjectAfterInit(
  projectDir: string,
  log: (message: string) => void,
  choose: (projectDir: string) => Promise<CloudProjectChoice> = chooseCloudProject,
  env: (name: string) => string | undefined = newProjectEnv({}),
): Promise<void> {
  let linked = false;
  try {
    const choice = await choose(projectDir);
    linked = choice === "linked" || choice === "key";
  } catch (error) {
    log(
      `  Cloud setup could not finish: ${error instanceof Error ? error.message : "Unknown error"}`,
    );
  }
  if (linked) return;
  if (newProjectHasInference(env)) return;
  // One log entry, so the logger marks the block once, not every line.
  log(
    [
      "  Your local project is ready. To use agents, set up inference in one of these ways:",
      ...inferenceSetupOptionLines().map((line) => `    ${line}`),
    ].join("\n"),
  );
}

/**
 * Initializes a new Veryfront project with the specified template
 */
export async function initCommand(
  options: InitOptions,
  dependencies: InitCommandDependencies = {},
): Promise<InitCommandResult> {
  trustOperatorConfiguredVeryfrontApiOrigins();
  const { name, quiet = false } = options;
  const { integrations = [] } = options;
  const parentDir = options.parentDir ?? cwd();

  function log(msg: string): void {
    if (!quiet) logger.info(msg);
  }

  let template: string;
  let projectName = name;
  let initGit = options.initGit ?? false;

  // Validate project name before doing anything else
  if (name) {
    const nameError = validateInitProjectName(name);
    if (nameError) {
      throw INVALID_ARGUMENT.create({ detail: nameError });
    }
  }

  let wizardRuntime: InitRuntime = "node";
  const shouldStartWizard = dependencies.shouldRunWizard ?? shouldRunWizard;
  const runWizard = dependencies.runWizard ?? runInteractiveWizard;
  if (shouldStartWizard(options)) {
    const wizardResult = await runWizard(name, options.runtime);
    if (wizardResult.cancelled) {
      return { cancelled: true };
    }
    template = wizardResult.template;
    if (wizardResult.projectName) {
      projectName = wizardResult.projectName;
    }
    initGit = wizardResult.initGit;
    wizardRuntime = wizardResult.runtime;
  } else {
    template = options.template ?? DEFAULT_TEMPLATE;
  }

  if (projectName) {
    const nameError = validateInitProjectName(projectName);
    if (nameError) {
      throw INVALID_ARGUMENT.create({ detail: nameError });
    }
  }

  const runtime: InitRuntime = options.runtime ?? wizardRuntime;

  // Bundled starters resolve first and offline. Anything else is a curated
  // template slug or a public GitHub repository.
  const starter = resolveScaffoldTemplate(template);
  let remoteTemplate: RemoteTemplate | undefined;
  let projectTemplate: InitTemplate | RemoteTemplate;
  if (starter) {
    template = starter;
    projectTemplate = starter;
  } else {
    const spinner = quiet ? null : createTransientSpinner(`Downloading template ${template}...`);
    try {
      remoteTemplate = await (dependencies.loadRemoteTemplate ?? loadRemoteTemplate)(template, {
        starterNames: listScaffoldTemplates(),
      });
      spinner?.success(`Downloaded ${remoteTemplate.repository}`);
      projectTemplate = remoteTemplate;
    } catch (error) {
      spinner?.error("Template download failed");
      throw error;
    }
  }
  // Whether the target can be written to is `createProject`'s call: it knows
  // which files the template ships, so it refuses exactly the files it would
  // overwrite rather than any directory that happens to exist.

  let installSpinner: ReturnType<typeof createTransientSpinner> | null = null;
  const installObserver: ProjectCreationObserver = {
    onEvent(event) {
      if (event.kind === "dependency-installation-started") {
        installSpinner = quiet
          ? null
          : createTransientSpinner(`Installing dependencies with ${event.packageManager}...`);
        return;
      }

      if (event.status === "installed") {
        installSpinner?.success("Dependencies installed");
        return;
      }

      installSpinner?.error("Dependency installation failed");
      if (!quiet) {
        logger.warn(
          `Run '${getInstallCommand(event.packageManager)}' manually to install dependencies.`,
        );
      }
    },
  };

  // The values written to the new `.env`, for the inference check after it.
  let writtenEnvValues: Record<string, string> = {};
  const result = await createProject(
    {
      name: projectName,
      parentDir,
      template: projectTemplate,
      runtime,
      integrations,
      environmentValues: options.env ?? {},
      conflictPolicy: options.force ? "overwrite" : "fail",
      installDependencies: !options.skipInstall,
      initializeGit: initGit,
      includePackageMetadata: options.includePackageMetadata ?? !quiet,
    },
    {
      observer: installObserver,
      beforeGitInitialization: async (projectDir) => {
        if (options.cloud && !options.deploy) {
          const choose = dependencies.chooseCloudProject ?? chooseCloudProject;
          await choose(projectDir, undefined, { create: true, quiet });
        } else if (
          options.cloud === undefined && !quiet && !options.deploy && isTTY() && isInteractive()
        ) {
          await offerCloudProjectAfterInit(
            projectDir,
            log,
            dependencies.chooseCloudProject ?? chooseCloudProject,
            newProjectEnv(writtenEnvValues),
          );
        }
      },
      resolveEnvironmentFiles: async (variables, values) => {
        const resolved = await promptForEnvVars(variables, {
          skipPrompt: options.skipEnvPrompt,
          prefilledValues: values,
        });
        writtenEnvValues = resolved.values;
        return resolved;
      },
    },
  );

  if (result.gitInitialization === "failed" && !quiet) {
    logger.warn("Git initialization failed");
  }

  const createdProjectDir = result.projectDir;

  // Deploy to cloud if --deploy flag is set
  let deployedUrl: string | undefined;
  let deployment: InitDeploymentStatus = { status: "skipped" };
  const manualDeployCommand = quiet
    ? `${getDlxCommand(result.packageManager)} veryfront deploy`
    : getRunCommand(result.packageManager, "deploy");
  if (options.deploy) {
    const manualDeployHint = `Run ${brand(manualDeployCommand)} to deploy later.`;

    if (dependencies.deployProject) {
      try {
        deployedUrl = await dependencies.deployProject(createdProjectDir);
        if (!deployedUrl) {
          throw new Error("Deploy completed without a verified result.");
        }
        deployment = { status: "deployed", url: deployedUrl };
      } catch (error) {
        const message = safeDeploymentFailureMessage(error);
        deployment = { status: "failed", message };
        if (!quiet) console.log();
        log(`  Deploy failed: ${message}`);
        log(`  Your project was created locally. ${manualDeployHint}`);
      }
    } else {
      const { chdir } = await import("#cli/process-lifecycle");
      const { ensureAuthenticated } = await import("../../auth/index.ts");
      const { deployCommand } = await import("../deploy/index.ts");
      const authResult = await ensureAuthenticated(undefined, createdProjectDir);

      if (!authResult) {
        deployment = { status: "failed", message: AUTH_REQUIRED_DEPLOY_MESSAGE };
        if (!quiet) console.log();
        log(`  Authentication required for --deploy. ${manualDeployHint}`);
      } else {
        if (!quiet) console.log();
        log(`  Deploying project...`);

        const previousDir = cwd();
        try {
          chdir(createdProjectDir);

          const deployResult = await deployCommand({
            projectDir: createdProjectDir,
            branch: "main",
            env: "production",
            force: true,
            dryRun: false,
            quiet: true,
            suppressJsonOutput: true,
            // init --deploy creates the project for the folder it scaffolded.
            inferredProject: "create",
          });

          if (!deployResult) {
            throw new Error("Deploy completed without a verified result.");
          }
          deployedUrl = deployResult.url;
          deployment = { status: "deployed", url: deployedUrl };
        } catch (error) {
          const message = safeDeploymentFailureMessage(error);
          deployment = { status: "failed", message };
          if (!quiet) console.log();
          log(`  Deploy failed: ${message}`);
          log(`  Your project was created locally. ${manualDeployHint}`);
        } finally {
          chdir(previousDir);
        }
      }
    }
  }

  // Build success box with next steps
  const pm = result.packageManager;
  const devCommand = getRunCommand(pm, "dev");

  const localSteps: string[] = [];
  if (projectName) {
    localSteps.push(`cd ${projectName}`);
  }
  if (options.skipInstall) {
    localSteps.push(getInstallCommand(pm));
  }
  localSteps.push(devCommand);

  const displayName = projectName ?? "Project";
  const structureRoot = projectName ?? ".";
  const structureLines = renderProjectStructure(structureRoot, result.createdPaths);
  const deployCommandHint = getRunCommand(pm, "deploy");

  if (!quiet) {
    console.log();
    console.log(`  ✓ ${displayName} ready`);

    if (isVerbose()) {
      console.log();
      console.log("  Project structure");
      for (const line of structureLines) {
        console.log(`  ${line}`);
      }
    }

    console.log();
    for (const [index, step] of localSteps.entries()) {
      console.log(`  ${index === 0 ? brand(step) : step}`);
    }

    if (deployedUrl) {
      console.log();
      console.log(`  Live: ${brand(deployedUrl)}`);
    } else {
      console.log();
      console.log(`  Deploy: ${brand(deployCommandHint)}`);
    }

    console.log(`  Coding agent: ${brand(CODING_AGENT_SKILL_COMMAND)}`);

    const integrationNames = remoteTemplate?.integrations ?? [];
    if (integrationNames.length) {
      console.log();
      console.log(`  Integrations: ${integrationNames.join(", ")}`);
      console.log(`  Connect them after ${brand("veryfront login")}:`);
      for (const integration of integrationNames) {
        console.log(`    veryfront integration connect ${integration}`);
      }
    }

    const tips: string[] = [];
    if (result.setupTips.length) {
      for (const tip of result.setupTips) {
        tips.push(dim(tip));
      }
    }

    if (tips.length) {
      console.log();
      for (const tip of tips) {
        console.log(`  ${tip}`);
      }
    }

    console.log();
  }

  return {
    cancelled: false,
    ...result,
    template,
    templateRepository: remoteTemplate?.repository,
    templateIntegrations: remoteTemplate?.integrations ?? [],
    runtime,
    deployedUrl,
    deployment,
  };
}
