import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertMatch, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { envHelp } from "../env/command-help.ts";
import { integrationHelp } from "../integration/command-help.ts";
import { INTEGRATION_SUBCOMMANDS } from "../integration/command.ts";
import {
  extractFishFlags,
  extractLongFlags,
  generateBashCompletions,
  generateFishCompletions,
  generateZshCompletions,
  shellEscape,
} from "./command.ts";

describe("Completions Command", () => {
  describe("integration file arguments", () => {
    it("completes files before falling back to flags in bash", () => {
      const branch = /integration\)(.*?) ;;/s.exec(generateBashCompletions())?.[1] ?? "";
      const afterFlag =
        branch.split('if [[ "${COMP_WORDS[COMP_CWORD-1]}" == --args-file ]]; then')[1] ?? "";
      const action = afterFlag.split("fi\n")[0]!;
      assertStringIncludes(action, 'compgen -f -- "${cur}"');
      assertStringIncludes(action, 'COMPREPLY+=("$file")');
      assertStringIncludes(action, "return");
      assertStringIncludes(afterFlag, 'compgen -W "$subcommands');
    });

    it("declares a file action for --args-file in zsh", () => {
      const branch = /integration\)(.*?) ;;/s.exec(generateZshCompletions())?.[1] ?? "";
      assertMatch(branch, /--args-file\[[^\]\n]*\]:args-file:_files/);
    });

    it("requires a file argument for --args-file in fish", () => {
      assertStringIncludes(
        generateFishCompletions(),
        "-n '__fish_seen_subcommand_from integration' -l 'args-file' -r -F",
      );
    });

    it("completes --dir paths declared with a short alias in bash", () => {
      const branch = /integration\)(.*?) ;;/s.exec(generateBashCompletions())?.[1] ?? "";
      const action = branch.split('if [[ "${COMP_WORDS[COMP_CWORD-1]}" == --dir ]]; then')[1]
        ?.split("fi\n")[0] ?? "";
      assertStringIncludes(action, 'compgen -f -- "${cur}"');
      assertStringIncludes(action, 'COMPREPLY+=("$file")');
      assertStringIncludes(action, "return");
    });

    it("declares a file action for --dir in zsh", () => {
      const branch = /integration\)(.*?) ;;/s.exec(generateZshCompletions())?.[1] ?? "";
      assertMatch(branch, /--dir\[[^\]\n]*\]:dir:_files/);
    });

    it("requires a file argument for --dir and preserves its fish alias", () => {
      assertStringIncludes(
        generateFishCompletions(),
        "-n '__fish_seen_subcommand_from integration' -l 'dir' -s 'd' -r -F",
      );
    });

    it("derives file completion from the path placeholder", () => {
      const option = integrationHelp.options!.find((option) =>
        option.flag === "--args-file <path>"
      )!;
      const original = option.flag;
      try {
        option.flag = "--input-file <path>";
        assertStringIncludes(generateBashCompletions(), "== --input-file ]]");
        assertMatch(generateZshCompletions(), /--input-file\[[^\]\n]*\]:input-file:_files/);
        assertStringIncludes(generateFishCompletions(), "-l 'input-file' -r -F");
      } finally {
        option.flag = original;
      }
    });
  });

  describe("integration scope values", () => {
    it("offers only the declared values after --scope in bash", () => {
      const script = generateBashCompletions();
      assertStringIncludes(script, 'if [[ "${COMP_WORDS[COMP_CWORD-1]}" == --scope ]]; then');
      assertStringIncludes(script, 'COMPREPLY=( $(compgen -W "user project" -- "${cur}") )');
      assertEquals(script.split("== --scope ]]; then").length, 2);
    });

    it("declares a scope value action in zsh", () => {
      assertMatch(generateZshCompletions(), /--scope\[[^\]\n]*\]:scope:\(user project\)/);
    });

    it("requires a scope argument and disables file candidates in fish", () => {
      const line =
        generateFishCompletions().split("\n").find((line) =>
          line.includes("__fish_seen_subcommand_from integration") && line.includes("-l 'scope'")
        ) ?? "";
      assertStringIncludes(line, " -r -f -a 'user project'");
    });

    it("offers only read and write after --kind in bash", () => {
      const script = generateBashCompletions();
      assertStringIncludes(
        script,
        'if [[ "${COMP_WORDS[COMP_CWORD-1]}" == --kind ]]; then\n' +
          '        COMPREPLY=( $(compgen -W "read write" -- "${cur}") )\n',
      );
      assertEquals(script.split("== --kind ]]; then").length, 2);
    });

    it("declares a kind value action in zsh", () => {
      assertMatch(generateZshCompletions(), /--kind\[[^\]\n]*\]:kind:\(read write\)/);
    });

    it("requires a kind argument and disables file candidates in fish", () => {
      const line =
        generateFishCompletions().split("\n").find((line) =>
          line.includes("__fish_seen_subcommand_from integration") && line.includes("-l 'kind'")
        ) ?? "";
      assertStringIncludes(line, " -r -f -a 'read write'");
    });

    it("offers only connected, expired and disconnected after --status in bash", () => {
      const script = generateBashCompletions();
      assertStringIncludes(
        script,
        'if [[ "${COMP_WORDS[COMP_CWORD-1]}" == --status ]]; then\n' +
          '        COMPREPLY=( $(compgen -W "connected expired disconnected" -- "${cur}") )\n',
      );
      const branch = /integration\)(.*?) ;;/s.exec(script)?.[1] ?? "";
      assertEquals(branch.split("== --status ]]; then").length, 2);
      assertEquals(script.split("== --status ]]; then").length, 3);
    });

    it("declares a status value action in zsh", () => {
      assertMatch(
        generateZshCompletions(),
        /--status\[[^\]\n]*\]:status:\(connected expired disconnected\)/,
      );
    });

    it("requires a status argument and disables file candidates in fish", () => {
      const line =
        generateFishCompletions().split("\n").find((line) =>
          line.includes("__fish_seen_subcommand_from integration") && line.includes("-l 'status'")
        ) ?? "";
      assertStringIncludes(line, " -r -f -a 'connected expired disconnected'");
    });

    it("offers no declared values after free-form integration flags", () => {
      assertEquals(generateBashCompletions().includes("== --search ]]"), false);
      assertMatch(generateZshCompletions(), /\$'--search\[[^\]\n]*\]'/);
      const line =
        generateFishCompletions().split("\n").find((line) =>
          line.includes("__fish_seen_subcommand_from integration") && line.includes("-l 'search'")
        ) ?? "";
      assertEquals(line.includes(" -a '"), false);
    });

    it("reads kind candidates from the help declaration in every shell", () => {
      const option = integrationHelp.options!.find((option) => option.flag.startsWith("--kind "))!;
      const original = option.flag;
      try {
        option.flag = "--kind <mutating|safe>";
        for (
          const generate of [
            generateBashCompletions,
            generateZshCompletions,
            generateFishCompletions,
          ]
        ) {
          const script = generate();
          assertStringIncludes(script, "mutating safe");
          assertEquals(script.includes("read write"), false);
        }
      } finally {
        option.flag = original;
      }
    });

    it("reads candidates from the help declaration in every shell", () => {
      const option = integrationHelp.options!.find((option) => option.flag.startsWith("--scope "))!;
      const original = option.flag;
      try {
        option.flag = "--scope <workspace|account>";
        for (
          const generate of [
            generateBashCompletions,
            generateZshCompletions,
            generateFishCompletions,
          ]
        ) {
          const script = generate();
          assertStringIncludes(script, "workspace account");
          assertEquals(script.includes("user project"), false);
        }
      } finally {
        option.flag = original;
      }
    });
  });

  describe("env sort values", () => {
    const envFishLine = (flag: string) =>
      generateFishCompletions().split("\n").find((line) =>
        line.includes("__fish_seen_subcommand_from env") && line.includes(`-l '${flag}'`)
      ) ?? "";

    it("offers sort candidates for the selected subcommand in bash", () => {
      const script = generateBashCompletions();
      for (const [subcommand, choices] of [["vars", "key updated"], ["list", "name updated"]]) {
        assertStringIncludes(
          script,
          `if [[ "\${COMP_WORDS[2]}" == ${subcommand} && "\${COMP_WORDS[COMP_CWORD-1]}" == --sort ]]; then\n` +
            `        COMPREPLY=( $(compgen -W "${choices}" -- "\${cur}") )\n` +
            "        return\n",
        );
      }
      assertEquals(script.includes('compgen -W "key updated name"'), false);
    });

    it("selects a sort value action by subcommand in zsh", () => {
      const script = generateZshCompletions();
      assertStringIncludes(script, 'local scoped_sort=""');
      assertStringIncludes(script, 'if [[ "${words[2]}" == vars ]]; then');
      assertStringIncludes(script, 'if [[ "${words[2]}" == list ]]; then');
      assertStringIncludes(script, 'scoped_sort="key updated"');
      assertStringIncludes(script, 'scoped_sort="name updated"');
      assertMatch(script, /\$\x27--sort\[[^\]\n]*\]\x27":sort:\(\$scoped_sort\)"/);
    });

    it("requires a sort argument with subcommand candidates in fish", () => {
      const script = generateFishCompletions();
      for (const [subcommand, choices] of [["vars", "key updated"], ["list", "name updated"]]) {
        assertStringIncludes(
          script,
          `-n '__fish_seen_subcommand_from env; and contains -- (commandline -opc)[3] ${subcommand}' -l 'sort' -r -f -a '${choices}'`,
        );
      }
      assertEquals(script.includes("-n '__fish_seen_subcommand_from env' -l 'sort'"), false);
    });

    it("offers no declared values after free-form env flags", () => {
      const bash = /\n {4}env\)(.*?) ;;/s.exec(generateBashCompletions())?.[1] ?? "";
      const zsh = /\n {8}env\)(.*?) ;;/s.exec(generateZshCompletions())?.[1] ?? "";
      for (const flag of ["env", "environment", "keys", "search", "name", "project"]) {
        assertEquals(bash.includes(`== --${flag} ]]`), false, flag);
        assertMatch(zsh, new RegExp(`\\$'--${flag}\\[[^\\]\\n]*\\]'`));
        assertEquals(envFishLine(flag).includes(" -r"), false, flag);
        assertEquals(envFishLine(flag).includes(" -a '"), false, flag);
      }
    });

    it("keeps placeholder flags of other commands without values", () => {
      assertEquals(generateBashCompletions().includes("== --account ]]"), false);
      assertMatch(generateZshCompletions(), /\$'--account\[[^\]\n]*\]'/);
      assertEquals(generateZshCompletions().includes(":account:("), false);
      assertEquals(generateFishCompletions().includes("-l 'account' -r"), false);
    });

    it("reads scoped sort candidates with a short alias in every shell", () => {
      const option = envHelp.options!.find((option) => option.flag.startsWith("--sort "))!;
      const original = option.flag;
      try {
        option.flag = "-s, --sort <oldest|newest>";
        for (
          const generate of [
            generateBashCompletions,
            generateZshCompletions,
            generateFishCompletions,
          ]
        ) {
          const script = generate();
          assertStringIncludes(script, "oldest newest");
          assertEquals(script.includes("key updated"), false);
          assertStringIncludes(script, "name updated");
        }
      } finally {
        option.flag = original;
      }
    });
  });

  describe("shellEscape", () => {
    it("escapes backslashes", () => {
      assertEquals(shellEscape("a\\b"), "a\\\\b");
    });

    it("escapes single quotes", () => {
      assertEquals(shellEscape("it's"), "it\\'s");
    });

    it("escapes both backslashes and quotes", () => {
      assertEquals(shellEscape("a\\'b"), "a\\\\\\'b");
    });

    it("returns empty string unchanged", () => {
      assertEquals(shellEscape(""), "");
    });

    it("leaves normal text unchanged", () => {
      assertEquals(shellEscape("hello world"), "hello world");
    });
  });

  describe("extractLongFlags", () => {
    it("extracts --flag from simple flag", () => {
      const flags = extractLongFlags([
        { flag: "--port", description: "Port" },
      ]);
      assertEquals(flags, ["--port"]);
    });

    it("extracts --flag from short,long combo", () => {
      const flags = extractLongFlags([
        { flag: "-p, --port <number>", description: "Port" },
      ]);
      assertEquals(flags, ["--port"]);
    });

    it("handles multiple options", () => {
      const flags = extractLongFlags([
        { flag: "-p, --port <number>", description: "Port" },
        { flag: "--env <name>", description: "Environment" },
        { flag: "-f, --force", description: "Force" },
      ]);
      assertEquals(flags.includes("--port"), true);
      assertEquals(flags.includes("--env"), true);
      assertEquals(flags.includes("--force"), true);
      assertEquals(flags.length, 3);
    });

    it("excludes short-only flags", () => {
      const flags = extractLongFlags([
        { flag: "-v", description: "Verbose" },
      ]);
      assertEquals(flags.length, 0);
    });

    it("handles empty options", () => {
      assertEquals(extractLongFlags([]).length, 0);
    });
  });

  describe("extractFishFlags", () => {
    it("extracts short and long from combo", () => {
      const flags = extractFishFlags([
        { flag: "-p, --port <number>", description: "Port" },
      ]);
      assertEquals(flags[0]?.short, "p");
      assertEquals(flags[0]?.long, "port");
      assertEquals(flags[0]?.description, "Port");
    });

    it("extracts long-only flag", () => {
      const flags = extractFishFlags([
        { flag: "--env <name>", description: "Environment" },
      ]);
      assertEquals(flags[0]?.short, undefined);
      assertEquals(flags[0]?.long, "env");
    });

    it("extracts short-only flag", () => {
      const flags = extractFishFlags([
        { flag: "-v", description: "Verbose" },
      ]);
      assertEquals(flags[0]?.short, "v");
      assertEquals(flags[0]?.long, undefined);
    });
  });

  it("offers get, set, rename and delete after env vars and includes --value in each shell", () => {
    const bash = /env\)(.*?) ;;/s.exec(generateBashCompletions())?.[1] ?? "";
    assertStringIncludes(
      bash,
      'if [[ $COMP_CWORD -eq 3 && "${COMP_WORDS[2]}" == vars ]]; then\n        subcommands="get set rename delete"',
    );
    assertStringIncludes(bash, "--value");
    const zsh = /env\)(.*?) ;;/s.exec(generateZshCompletions())?.[1] ?? "";
    assertStringIncludes(
      zsh,
      'if [[ $CURRENT -eq 3 && "${words[2]}" == vars ]]; then\n            actions="get set rename delete"',
    );
    // Actions are a second positional, so flags still complete after env vars.
    assertStringIncludes(zsh, '_arguments "1:subcommand:($subcommands)" "2:action:($actions)"');
    assertStringIncludes(zsh, "--keys[");
    assertStringIncludes(zsh, "--value[");
    const fish = generateFishCompletions();
    assertStringIncludes(
      fish,
      "test (count (commandline -opc)) -eq 3; and test (commandline -opc)[2] = env; and test (commandline -opc)[3] = vars' -f -a 'get set rename delete'",
    );
    assertStringIncludes(fish, "__fish_seen_subcommand_from env' -l 'value'");
  });

  describe("generateBashCompletions", () => {
    it("offers create, list, delete, token, vars and rename only immediately after env alongside its flags", () => {
      const branch = /env\)(.*?) ;;/s.exec(generateBashCompletions())?.[1] ?? "";
      assertStringIncludes(branch, "if [[ $COMP_CWORD -eq 2 ]]");
      assertStringIncludes(branch, 'subcommands="create list delete token vars rename"');
      assertStringIncludes(branch, 'compgen -W "$subcommands --env');
      assertStringIncludes(branch, "--search");
      assertStringIncludes(branch, "--private");
      assertStringIncludes(branch, "--public");
      assertStringIncludes(branch, "--sort");
    });

    it("offers schedule actions only at the second argument and completes --input files", () => {
      const branch = /schedule\)(.*?) ;;/s.exec(generateBashCompletions())?.[1] ?? "";
      assertStringIncludes(branch, "if [[ $COMP_CWORD -eq 2 ]]");
      assertStringIncludes(
        branch,
        'subcommands="list get update run runs activate pause resume delete"',
      );
      const afterFlag =
        branch.split('if [[ "${COMP_WORDS[COMP_CWORD-1]}" == --input ]]; then')[1] ?? "";
      const action = afterFlag.split("fi\n")[0]!;
      assertStringIncludes(action, 'compgen -f -- "${cur}"');
      assertStringIncludes(action, "return");
      assertStringIncludes(afterFlag, 'compgen -W "$subcommands --input');
      for (const flag of ["--name", "--cron", "--timezone"]) {
        assertStringIncludes(branch, flag);
      }
      assertStringIncludes(branch, "--cursor");
      assertStringIncludes(branch, '== runs && "${COMP_WORDS[COMP_CWORD-1]}" == --status ]]');
      assertStringIncludes(
        branch,
        'compgen -W "pending running waiting completed failed cancelled"',
      );
    });

    it("adds integration subcommands only at the second argument", () => {
      const branch = /integration\)(.*?) ;;/s.exec(generateBashCompletions())?.[1] ?? "";
      assertStringIncludes(branch, "if [[ $COMP_CWORD -eq 2 ]]");
      assertStringIncludes(branch, `subcommands="${INTEGRATION_SUBCOMMANDS.join(" ")}"`);
      assertStringIncludes(branch, 'compgen -W "$subcommands --project');
    });

    it("includes command names", () => {
      const script = generateBashCompletions();
      assertEquals(script.includes("deploy"), true);
      assertEquals(script.includes("build"), true);
      assertEquals(script.includes("dev"), true);
    });

    it("includes complete function", () => {
      const script = generateBashCompletions();
      assertEquals(script.includes("complete -F"), true);
      assertEquals(script.includes("_veryfront_completions"), true);
    });

    it("includes global flags", () => {
      const script = generateBashCompletions();
      assertEquals(script.includes("--json"), true);
      assertEquals(script.includes("--yes"), true);
      assertEquals(script.includes("--quiet"), true);
      assertEquals(script.includes("--verbose"), true);
      assertEquals(script.includes("--help"), true);
      assertEquals(script.includes("--version"), true);
    });

    it("includes per-command long flags", () => {
      const script = generateBashCompletions();
      assertEquals(script.includes("--branch"), true);
      assertEquals(script.includes("--force"), true);
    });

    it("includes case statement for commands", () => {
      const script = generateBashCompletions();
      assertEquals(script.includes("case"), true);
      assertEquals(script.includes("deploy)"), true);
      assertEquals(script.includes("build)"), true);
    });
  });

  describe("generateZshCompletions", () => {
    it("offers create, list, delete, token, vars and rename only immediately after env alongside its flags", () => {
      const branch = /env\)(.*?) ;;/s.exec(generateZshCompletions())?.[1] ?? "";
      assertStringIncludes(branch, "if (( CURRENT == 2 ))");
      assertStringIncludes(branch, 'subcommands="create list delete token vars rename"');
      assertStringIncludes(
        branch,
        `_arguments "1:subcommand:($subcommands)" "2:action:($actions)" '*:arg:()'`,
      );
      assertStringIncludes(branch, "--env[");
      assertStringIncludes(branch, "--search[");
      assertStringIncludes(branch, "--private[");
      assertStringIncludes(branch, "--public[");
      assertStringIncludes(branch, "--sort[");
    });

    it("offers schedule actions only at the second argument and completes --input files", () => {
      const branch = /schedule\)(.*?) ;;/s.exec(generateZshCompletions())?.[1] ?? "";
      assertStringIncludes(branch, "if (( CURRENT == 2 ))");
      assertStringIncludes(
        branch,
        'subcommands="list get update run runs activate pause resume delete"',
      );
      assertStringIncludes(branch, `_arguments "1:subcommand:($subcommands)" '*:arg:()'`);
      assertMatch(branch, /--input\[[^\]\n]*\]:input:_files/);
      for (const flag of ["--name[", "--cron[", "--timezone["]) {
        assertStringIncludes(branch, flag);
      }
      assertStringIncludes(branch, "--cursor[");
      assertStringIncludes(branch, "--status[");
      assertStringIncludes(
        branch,
        'scoped_status="pending running waiting completed failed cancelled"',
      );
    });

    it("completes the first integration argument alongside its flags", () => {
      const branch = /integration\)(.*?) ;;/s.exec(generateZshCompletions())?.[1] ?? "";
      assertStringIncludes(branch, "if (( CURRENT == 2 ))");
      assertStringIncludes(branch, `subcommands="${INTEGRATION_SUBCOMMANDS.join(" ")}"`);
      assertStringIncludes(branch, `_arguments "1:subcommand:($subcommands)" '*:arg:()'`);
      assertStringIncludes(branch, "--project[");
    });

    it("quotes apostrophes so Zsh can parse the script", () => {
      const script = generateZshCompletions();
      assertMatch(script, /\$'\w+:[^'\n]*\\'/);
      assertMatch(script, /\$'--[\w-]+\[[^'\n]*\\'/);
    });

    it("includes compdef", () => {
      const script = generateZshCompletions();
      assertEquals(script.includes("#compdef veryfront"), true);
    });

    it("includes command descriptions", () => {
      const script = generateZshCompletions();
      assertEquals(script.includes("deploy:"), true);
      assertEquals(script.includes("build:"), true);
    });

    it("includes _describe for command completion", () => {
      const script = generateZshCompletions();
      assertEquals(script.includes("_describe"), true);
    });

    it("includes args state for per-command flags", () => {
      const script = generateZshCompletions();
      assertEquals(script.includes("args)"), true);
      assertEquals(script.includes("_arguments"), true);
    });

    it("includes _veryfront function", () => {
      const script = generateZshCompletions();
      assertEquals(script.includes("_veryfront()"), true);
    });
  });

  describe("generateFishCompletions", () => {
    it("offers create, list, delete, token, vars and rename only immediately after env alongside its flags", () => {
      const script = generateFishCompletions();
      assertStringIncludes(
        script,
        "-n '__fish_seen_subcommand_from env; and test (count (commandline -opc)) -eq 2' -f -a 'create list delete token vars rename'",
      );
      assertStringIncludes(script, "-n '__fish_seen_subcommand_from env' -l 'env'");
      assertStringIncludes(script, "(commandline -opc)[3] list' -l 'search'");
      assertStringIncludes(script, "(commandline -opc)[3] vars' -l 'search'");
      assertStringIncludes(script, "-n '__fish_seen_subcommand_from env' -l 'private'");
      assertStringIncludes(script, "-n '__fish_seen_subcommand_from env' -l 'public'");
      assertStringIncludes(script, "(commandline -opc)[3] list' -l 'sort'");
    });

    it("offers schedule actions only at the second argument and completes --input files", () => {
      const script = generateFishCompletions();
      assertStringIncludes(
        script,
        "-n '__fish_seen_subcommand_from schedule; and test (count (commandline -opc)) -eq 2' -f -a 'list get update run runs activate pause resume delete'",
      );
      assertStringIncludes(script, "-n '__fish_seen_subcommand_from schedule' -l 'input' -r -F");
      for (const flag of ["name", "cron", "timezone"]) {
        assertStringIncludes(script, `-l '${flag}'`);
      }
      assertStringIncludes(script, "-n '__fish_seen_subcommand_from schedule' -l 'cursor'");
      assertStringIncludes(
        script,
        "-n '__fish_seen_subcommand_from schedule; and contains -- (commandline -opc)[3] runs' -l 'status' -r -f -a 'pending running waiting completed failed cancelled'",
      );
    });

    it("offers integration subcommands only immediately after integration", () => {
      const script = generateFishCompletions();
      assertStringIncludes(
        script,
        `-n '__fish_seen_subcommand_from integration; and test (count (commandline -opc)) -eq 2' -f -a '${
          INTEGRATION_SUBCOMMANDS.join(" ")
        }'`,
      );
      assertStringIncludes(script, "-n '__fish_seen_subcommand_from integration' -l 'project'");
    });

    it("includes complete commands", () => {
      const script = generateFishCompletions();
      assertEquals(script.includes("complete -c veryfront"), true);
    });

    it("includes subcommand condition", () => {
      const script = generateFishCompletions();
      assertEquals(script.includes("__fish_use_subcommand"), true);
      assertEquals(script.includes("__fish_seen_subcommand_from"), true);
    });

    it("uses -l for long flags (not raw --flag)", () => {
      const script = generateFishCompletions();
      assertEquals(script.includes("-l 'branch'"), true);
      assertEquals(script.includes("-l '--branch'"), false);
    });

    it("includes -s for short flags", () => {
      const script = generateFishCompletions();
      assertEquals(script.includes("-s 'b'"), true);
    });

    it("includes command descriptions with -d", () => {
      const script = generateFishCompletions();
      assertEquals(script.includes("-d '"), true);
    });
  });
});
