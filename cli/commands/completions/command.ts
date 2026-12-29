/**
 * Shell completion generators
 *
 * Generates completion scripts from the COMMANDS registry.
 *
 * @module cli/commands/completions
 */

import { COMMANDS } from "../../help/command-definitions.ts";
import type { CommandOption } from "../../help/types.ts";

/** Escape a string for Fish single quotes or Zsh ANSI-C quotes. */
export function shellEscape(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

/**
 * Extract long flags (--name) from a CommandOption flag string.
 * Handles formats like: "--port", "-p, --port", "-p, --port <number>"
 */
export function extractLongFlags(options: CommandOption[]): string[] {
  return options.flatMap((o) =>
    o.flag
      .split(",")
      .map((f) => f.trim().split(" ")[0]!)
      .filter((f) => f.startsWith("--"))
  );
}

/**
 * Extract short and long flags for fish completions.
 * Returns { short: "p", long: "port" } pairs.
 */
export function extractFishFlags(
  options: CommandOption[],
): Array<{ short?: string; long?: string; description: string }> {
  return options.map((o) => {
    const parts = o.flag.split(",").map((f) => f.trim().split(" ")[0]!);
    const short = parts.find((p) => p.match(/^-[a-zA-Z]$/))?.slice(1);
    const long = parts.find((p) => p.startsWith("--"))?.slice(2);
    return { short, long, description: o.description };
  });
}

type FlagValue = "file" | { choices: string };

/** Commands whose flag declarations describe file paths or literal choices. */
const VALUE_COMPLETION_COMMANDS = new Set(["integration", "env", "schedule"]);

/** Read long flag arguments from the same declarations used by command help. */
function declaredFlagValues(
  cmd: { name: string; options?: CommandOption[] },
  subcommand?: string,
): Map<string, FlagValue> {
  const values = new Map<string, FlagValue>();
  // Other commands use the same syntax for placeholders (`--account <slug|id>`).
  if (!VALUE_COMPLETION_COMMANDS.has(cmd.name)) return values;
  for (const option of cmd.options ?? []) {
    if (option.subcommands && !option.subcommands.includes(subcommand ?? "")) continue;
    const longFlag = option.flag.split(",").at(-1)!.trim();
    const match = /^--([\w-]+) <(path|file|[\w-]+(?:\|[\w-]+)+)>$/.exec(longFlag);
    if (!match) continue;
    const flag = match[1]!;
    const argument = match[2]!;
    if (argument === "path" || argument === "file") {
      values.set(flag, "file");
      continue;
    }
    // Combine declarations only within the selected subcommand.
    const previous = values.get(flag);
    const choices = new Set([
      ...(typeof previous === "object" ? previous.choices.split(" ") : []),
      ...argument.split("|"),
    ]);
    values.set(flag, { choices: [...choices].join(" ") });
  }
  return values;
}

const GLOBAL_FLAGS = [
  "--json",
  "--yes",
  "--quiet",
  "--verbose",
  "--help",
  "--version",
  "--no-color",
  "--output",
];

export function generateBashCompletions(): string {
  const commands = Object.values(COMMANDS).filter((c) => !c.hidden);
  const cmdNames = commands.map((c) => c.name).join(" ");

  let script = `# Veryfront CLI bash completions\n_veryfront_completions() {\n`;
  script += `  local cur commands subcommands=""\n`;
  script += `  cur="\${COMP_WORDS[COMP_CWORD]}"\n`;
  script += `  commands="${cmdNames}"\n\n`;
  script += `  if [[ \${COMP_CWORD} -eq 1 ]]; then\n`;
  script += `    COMPREPLY=( $(compgen -W "\${commands}" -- "\${cur}") )\n`;
  script += `    return\n`;
  script += `  fi\n\n`;
  script += `  case "\${COMP_WORDS[1]}" in\n`;

  for (const cmd of commands) {
    const flags = extractLongFlags(cmd.options ?? [])
      .concat(GLOBAL_FLAGS)
      .join(" ");
    if (cmd.subcommands?.length) {
      script += `    ${cmd.name})\n`;
      script += `      if [[ $COMP_CWORD -eq 2 ]]; then\n`;
      script += `        subcommands="${cmd.subcommands.join(" ")}"\n`;
      script += `      fi\n`;
      for (const subcommand of cmd.subcommands) {
        const actions = cmd.nestedSubcommands?.[subcommand];
        if (actions?.length) {
          script +=
            `      if [[ $COMP_CWORD -eq 3 && "\${COMP_WORDS[2]}" == ${subcommand} ]]; then\n`;
          script += `        subcommands="${actions.join(" ")}"\n`;
          script += `      fi\n`;
        }
        const scopedOptions = (cmd.options ?? []).filter((o) =>
          o.subcommands?.includes(subcommand)
        );
        for (
          const [flag, value] of declaredFlagValues({ ...cmd, options: scopedOptions }, subcommand)
        ) {
          if (value === "file") continue;
          script +=
            `      if [[ "\${COMP_WORDS[2]}" == ${subcommand} && "\${COMP_WORDS[COMP_CWORD-1]}" == --${flag} ]]; then\n`;
          script += `        COMPREPLY=( $(compgen -W "${value.choices}" -- "\${cur}") )\n`;
          script += `        return\n`;
          script += `      fi\n`;
        }
      }
      for (const [flag, value] of declaredFlagValues(cmd)) {
        script += `      if [[ "\${COMP_WORDS[COMP_CWORD-1]}" == --${flag} ]]; then\n`;
        if (value === "file") {
          // Keep filenames with spaces intact, including on Bash 3 without mapfile or compopt.
          script += `        local file\n`;
          script += `        COMPREPLY=()\n`;
          script += `        while IFS= read -r file; do\n`;
          script += `          COMPREPLY+=("$file")\n`;
          script += `        done < <(compgen -f -- "\${cur}")\n`;
          script += `        compopt -o filenames 2>/dev/null || true\n`;
        } else {
          script += `        COMPREPLY=( $(compgen -W "${value.choices}" -- "\${cur}") )\n`;
        }
        script += `        return\n`;
        script += `      fi\n`;
      }
      script += `      COMPREPLY=( $(compgen -W "$subcommands ${flags}" -- "\${cur}") ) ;;\n`;
    } else {
      script += `    ${cmd.name}) COMPREPLY=( $(compgen -W "${flags}" -- "\${cur}") ) ;;\n`;
    }
  }

  script += `    *) COMPREPLY=( $(compgen -W "${GLOBAL_FLAGS.join(" ")}" -- "\${cur}") ) ;;\n`;
  script += `  esac\n`;
  script += `}\n`;
  script += `complete -F _veryfront_completions veryfront\n`;
  return script;
}

export function generateZshCompletions(): string {
  const commands = Object.values(COMMANDS).filter((c) => !c.hidden);
  let script = `#compdef veryfront\n# Veryfront CLI zsh completions\n\n`;
  script += `_veryfront() {\n`;
  script += `  local -a commands\n`;
  script += `  commands=(\n`;

  for (const cmd of commands) {
    const desc = shellEscape(cmd.description);
    script += `    $'${cmd.name}:${desc}'\n`;
  }

  script += `  )\n\n`;
  script += `  _arguments -C \\\n`;
  script += `    '1:command:->command' \\\n`;
  script += `    '*::arg:->args'\n\n`;
  script += `  case $state in\n`;
  script += `    command)\n`;
  script += `      _describe 'command' commands\n`;
  script += `      ;;\n`;
  script += `    args)\n`;
  script += `      case \${words[1]} in\n`;

  for (const cmd of commands) {
    const flags = [...new Set(extractLongFlags(cmd.options ?? []).concat(GLOBAL_FLAGS))];
    const flagValues = declaredFlagValues(cmd);
    if (flags.length > 0) {
      const scopedFlags = new Set(
        (cmd.options ?? []).filter((o) => o.subcommands).flatMap((o) => extractLongFlags([o])),
      );
      const zshFlags = flags.map((f) => {
        const name = f.slice(2);
        const value = flagValues.get(name);
        let valueAction = "";
        if (value === "file") valueAction = `:${name}:_files`;
        else if (value) valueAction = `:${name}:(${value.choices})`;
        const description = shellEscape(
          (cmd.options ?? []).find((o) => o.flag.includes(f))?.description ?? "",
        );
        if (scopedFlags.has(f)) return `$'${f}[${description}]'":${name}:($scoped_${name})"`;
        return `$'${f}[${description}]${valueAction}'`;
      }).join(" ");
      if (cmd.subcommands?.length) {
        // The outer _arguments shifts words so the command itself is word 1.
        script += `        ${cmd.name})\n`;
        script += `          local subcommands=""\n`;
        script += `          if (( CURRENT == 2 )); then\n`;
        script += `            subcommands="${cmd.subcommands.join(" ")}"\n`;
        script += `          fi\n`;
        const nested = Object.entries(cmd.nestedSubcommands ?? {});
        // Offer actions as the second positional so _arguments still completes flags.
        if (nested.length) script += `          local actions=""\n`;
        for (const [subcommand, actions] of nested) {
          script += `          if [[ $CURRENT -eq 3 && "\${words[2]}" == ${subcommand} ]]; then\n`;
          script += `            actions="${actions.join(" ")}"\n`;
          script += `          fi\n`;
        }
        for (const flag of scopedFlags) {
          const name = flag.slice(2);
          script += `          local scoped_${name}=""\n`;
          for (const subcommand of cmd.subcommands) {
            const value = declaredFlagValues(cmd, subcommand).get(name);
            if (value && value !== "file") {
              script += `          if [[ "\${words[2]}" == ${subcommand} ]]; then\n`;
              script += `            scoped_${name}="${value.choices}"\n`;
              script += `          fi\n`;
            }
          }
        }
        const actionSpec = nested.length ? ` "2:action:($actions)"` : "";
        script +=
          `          _arguments "1:subcommand:($subcommands)"${actionSpec} '*:arg:()' ${zshFlags} ;;\n`;
      } else {
        script += `        ${cmd.name}) _arguments ${zshFlags} ;;\n`;
      }
    }
  }

  script += `      esac\n`;
  script += `      ;;\n`;
  script += `  esac\n`;
  script += `}\n\n`;
  script += `_veryfront\n`;
  return script;
}

export function generateFishCompletions(): string {
  const commands = Object.values(COMMANDS).filter((c) => !c.hidden);
  let script = `# Veryfront CLI fish completions\n`;

  for (const cmd of commands) {
    const desc = shellEscape(cmd.description);
    script += `complete -c veryfront -n '__fish_use_subcommand' -a '${cmd.name}' -d '${desc}'\n`;
  }

  script += `\n`;

  for (const cmd of commands) {
    if (cmd.subcommands?.length) {
      const condition =
        `__fish_seen_subcommand_from ${cmd.name}; and test (count (commandline -opc)) -eq 2`;
      script += `complete -c veryfront -n '${condition}' -f -a '${cmd.subcommands.join(" ")}'\n`;
    }
    for (const [subcommand, actions] of Object.entries(cmd.nestedSubcommands ?? {})) {
      const condition =
        `test (count (commandline -opc)) -eq 3; and test (commandline -opc)[2] = ${cmd.name}; and test (commandline -opc)[3] = ${subcommand}`;
      script += `complete -c veryfront -n '${condition}' -f -a '${actions.join(" ")}'\n`;
    }
    const flags = extractFishFlags(cmd.options ?? []);
    const flagValues = declaredFlagValues(cmd);
    for (const [index, flag] of flags.entries()) {
      const option = cmd.options![index]!;
      if (flag.long) {
        const desc = shellEscape(flag.description);
        const condition = option.subcommands
          ? `__fish_seen_subcommand_from ${cmd.name}; and contains -- (commandline -opc)[3] ${
            option.subcommands.join(" ")
          }`
          : `__fish_seen_subcommand_from ${cmd.name}`;
        let line = `complete -c veryfront -n '${condition}' -l '${flag.long}'`;
        if (flag.short) {
          line += ` -s '${flag.short}'`;
        }
        const value = option.subcommands
          ? declaredFlagValues({ ...cmd, options: [option] }, option.subcommands[0]).get(flag.long)
          : flagValues.get(flag.long);
        if (value === "file") line += ` -r -F`;
        else if (value) line += ` -r -f -a '${value.choices}'`;
        line += ` -d '${desc}'\n`;
        script += line;
      } else if (flag.short) {
        const desc = shellEscape(flag.description);
        script +=
          `complete -c veryfront -n '__fish_seen_subcommand_from ${cmd.name}' -s '${flag.short}' -d '${desc}'\n`;
      }
    }
  }

  return script;
}
