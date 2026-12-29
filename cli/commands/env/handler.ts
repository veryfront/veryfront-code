import { isInteractive as isStdinTerminal } from "#cli/process-lifecycle";
import { confirmPrompt } from "#cli/utils";
import type { ParsedArgs } from "#cli/shared/types";
import { parseArgsOrThrow } from "#cli/shared/args";
import { INVALID_ARGUMENT } from "veryfront/errors";
import { createSuccessEnvelope, isJsonMode, outputJson } from "../../shared/json-output.ts";
import { suggestCommand } from "../../shared/suggest.ts";
import {
  deleteEnvironmentVariable,
  type EnvironmentListDependencies,
  type EnvironmentRenameDependencies,
  type EnvironmentTokenDependencies,
  type EnvironmentVariableDeleteDependencies,
  type EnvironmentWriteDependencies,
  listEnvironments,
  listEnvironmentVariables,
  mintEnvironmentAccessToken,
  parseEnvironmentListArgs,
  parseEnvironmentRenameArgs,
  parseEnvironmentTokenArgs,
  parseEnvironmentVariableDeleteArgs,
  parseEnvironmentVariablesArgs,
  parseRenameVariableArgs,
  parseSetVariableArgs,
  renameEnvironment,
  renameEnvironmentVariable,
  setEnvironmentVariable,
} from "./command.ts";
import { ENV_SUBCOMMANDS } from "./subcommands.ts";

export async function handleEnvCommand(
  args: ParsedArgs,
  dependencies:
    & EnvironmentTokenDependencies
    & EnvironmentListDependencies
    & EnvironmentVariableDeleteDependencies
    & EnvironmentWriteDependencies
    & EnvironmentRenameDependencies = {},
): Promise<void> {
  const subcommand = args._[1];
  if (typeof subcommand !== "string" || subcommand.length === 0) {
    throw INVALID_ARGUMENT.create({
      detail:
        "Environment subcommand is required. Usage: veryfront env list | veryfront env token --env <name> | veryfront env vars --env <name> | veryfront env vars set|rename|delete ... | veryfront env rename <name> <new-name>",
    });
  }
  if (!ENV_SUBCOMMANDS.some((command) => command === subcommand)) {
    const suggestion = suggestCommand(subcommand, [...ENV_SUBCOMMANDS])[0];
    throw INVALID_ARGUMENT.create({
      detail: `Unknown env subcommand: ${subcommand}. ` +
        (suggestion ? `Did you mean ${suggestion}? ` : "") +
        "Usage: veryfront env list | veryfront env token --env <name> | veryfront env vars --env <name> | veryfront env vars set|rename|delete ... | veryfront env rename <name> <new-name>",
    });
  }

  if (subcommand === "rename") {
    if (args._.length !== 4) {
      throw INVALID_ARGUMENT.create({ detail: "Usage: veryfront env rename <name> <new-name>" });
    }
    const options = parseArgsOrThrow(parseEnvironmentRenameArgs, "env rename", args);
    const environment = await renameEnvironment(options, dependencies);
    if (isJsonMode()) {
      await outputJson(createSuccessEnvelope("env", { environment }));
      return;
    }
    console.log(
      `Renamed environment ${JSON.stringify(options.environment)} to ${
        JSON.stringify(environment.name)
      } (${environment.id}).`,
    );
    return;
  }

  if (subcommand === "list") {
    const options = parseArgsOrThrow(parseEnvironmentListArgs, "env list", args);
    const environments = await listEnvironments(options, dependencies);
    if (isJsonMode()) {
      await outputJson(createSuccessEnvelope("env", { environments }));
      return;
    }
    if (environments.length === 0) {
      console.log("No environments.");
      return;
    }
    for (const environment of environments) {
      const release = environment.active_deployment
        ? `release ${environment.active_deployment.release_id}`
        : "no active deployment";
      console.log(
        [
          environment.name,
          environment.id,
          environment.hostname,
          release,
          environment.domains?.join(", "),
          environment.protected ? "private" : "",
          environment.updated_at ? `updated ${environment.updated_at}` : undefined,
        ].filter(Boolean).join(
          "  ",
        ),
      );
    }
    return;
  }

  if (subcommand === "vars") {
    if (args._[2] === "delete") {
      if (args._.length !== 4) {
        throw INVALID_ARGUMENT.create({
          detail: "Usage: veryfront env vars delete <KEY> --env <name> [--yes]",
        });
      }
      const options = parseArgsOrThrow(parseEnvironmentVariableDeleteArgs, "env vars delete", args);
      if (!options.yes) {
        if (isJsonMode() || !(dependencies.isInteractive ?? isStdinTerminal)()) {
          throw INVALID_ARGUMENT.create({ detail: "Pass --yes to confirm variable deletion." });
        }
        const confirmed = await (dependencies.confirm ?? ((message) =>
          confirmPrompt(message, false)))(
            `Delete variable ${JSON.stringify(options.key)} from environment ${
              JSON.stringify(options.environment)
            }?`,
          );
        if (!confirmed) {
          console.log("Delete cancelled.");
          return;
        }
      }
      await deleteEnvironmentVariable(options, dependencies);
      if (isJsonMode()) {
        await outputJson(createSuccessEnvelope("env", {
          action: "delete",
          key: options.key,
          environment: options.environment,
          ok: true,
        }));
        return;
      }
      console.log(
        `Deleted variable ${JSON.stringify(options.key)} from environment ${
          JSON.stringify(options.environment)
        }.`,
      );
      return;
    }
    if (args._[2] === "rename") {
      if (args._.length !== 5) {
        throw INVALID_ARGUMENT.create({
          detail: "Usage: veryfront env vars rename <KEY> <NEW_KEY> --env <name>",
        });
      }
      const options = parseArgsOrThrow(parseRenameVariableArgs, "env vars rename", args);
      const result = await renameEnvironmentVariable(options, dependencies);
      if (isJsonMode()) {
        await outputJson(createSuccessEnvelope("env", result));
        return;
      }
      console.log(
        `Renamed ${result.key} to ${result.new_key} in ${JSON.stringify(options.environment)}.`,
      );
      return;
    }
    if (args._[2] !== undefined) {
      if (args._[2] !== "set" || args._.length !== 4) {
        throw INVALID_ARGUMENT.create({
          detail: "Usage: veryfront env vars set <KEY> --env <name> [--value <value>]",
        });
      }
      const options = parseArgsOrThrow(parseSetVariableArgs, "env vars set", args);
      const result = await setEnvironmentVariable(options, dependencies);
      if (isJsonMode()) {
        await outputJson(createSuccessEnvelope("env", result));
        return;
      }
      console.log(`Set ${result.key} in ${options.environment}.`);
      return;
    }
    const options = parseArgsOrThrow(parseEnvironmentVariablesArgs, "env vars", args);
    const result = await listEnvironmentVariables(options, dependencies);
    const { variables, missing = [] } = result;
    if (isJsonMode()) {
      await outputJson(createSuccessEnvelope("env", result));
      return;
    }
    if (variables.length === 0 && missing.length === 0) {
      console.log("No variables.");
      return;
    }
    for (const variable of variables) {
      console.log(
        [variable.key, variable.has_value ? "" : "no value", variable.updated_at]
          .filter(Boolean).join("  "),
      );
    }
    for (const key of missing) {
      console.log(`${key}  missing`);
    }
    return;
  }

  const options = parseArgsOrThrow(parseEnvironmentTokenArgs, "env token", args);
  const credential = await mintEnvironmentAccessToken(options, dependencies);
  if (isJsonMode()) {
    await outputJson(createSuccessEnvelope("env", {
      access_token: credential.accessToken,
      expires_in: credential.expiresIn,
    }));
    return;
  }
  console.log(credential.accessToken);
}
