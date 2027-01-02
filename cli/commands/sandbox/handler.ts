import { realpath } from "node:fs/promises";
import { stderr, stdout } from "node:process";
import { getEnvironmentConfig } from "veryfront/config";
import { INVALID_ARGUMENT } from "veryfront/errors";
import { cwd, join } from "veryfront/fs";
import { Sandbox } from "veryfront/sandbox";
import { parseArgsOrThrow } from "#cli/shared/args";
import {
  createApiClient,
  resolveManagementConfigDetailsNoModule,
  resolveManagementSessionNoModule,
} from "#cli/shared/config";
import { isJsonMode } from "#cli/shared/json-output";
import { projectApiReference } from "#cli/shared/project-resolution";
import type { ParsedArgs } from "#cli/shared/types";
import { exitProcessAfterOutput } from "#cli/utils";
import { sandboxHelp } from "./command-help.ts";
import { parseSandboxArgs, runRemoteCommand, sandboxError, selectSandbox } from "./command.ts";
import { repositoryRoot, syncCheckout } from "./sync.ts";

export async function handleSandboxCommand(args: ParsedArgs): Promise<void> {
  const { sandbox: id, timeout } = parseArgsOrThrow(parseSandboxArgs, "sandbox", args);
  if (args._[1] !== "run" || args._[2] !== "--" || !args._[3]) {
    throw INVALID_ARGUMENT.create({ detail: "Usage: " + sandboxHelp.usage });
  }
  if (isJsonMode() || args.output || args.o) {
    throw INVALID_ARGUMENT.create({
      detail: "Sandbox run streams directly to your terminal. Remove --json and --output.",
    });
  }
  const current = await realpath(cwd());
  const root = await repositoryRoot(current);
  const project = id ? undefined : await resolveManagementConfigDetailsNoModule(root);
  if (project?.projectReferenceSource.kind === "inferred") {
    throw INVALID_ARGUMENT.create({
      detail: "No project is linked. Specify --sandbox <id> or link a project with veryfront link.",
    });
  }
  const config = project?.config ?? await resolveManagementSessionNoModule(root);
  const target = await selectSandbox(
    createApiClient(config),
    project && projectApiReference(project.config),
    id,
  );
  const sandbox = Sandbox.attach({
    id: target.id,
    endpoint: target.endpoint,
    apiUrl: config.apiUrl,
    authToken: config.apiToken,
  });
  const home = getEnvironmentConfig().homeDir;
  if (!home) throw sandboxError("Set HOME to use the sandbox sync cache.");
  const directory = await syncCheckout(
    sandbox,
    root,
    join(home, ".cache", "veryfront", "sandbox"),
    config.apiUrl + "/" + target.id,
  );
  const code = await runRemoteCommand(
    sandbox,
    { root, cwd: current, remote: directory },
    args._.slice(3).map(String),
    (channel, data) => {
      (channel === "stdout" ? stdout : stderr).write(data);
    },
    timeout,
  );
  await exitProcessAfterOutput(code);
}
