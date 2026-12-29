import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { VeryfrontError } from "veryfront/errors";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { register, tryResolve } from "veryfront/extensions/contracts";
import type { SchemaValidator } from "veryfront/extensions/schema";
import { createZodAdapter } from "../../extensions/ext-schema-zod/src/adapter.ts";
import { defineSchema } from "veryfront/schemas";
import {
  type ArgSpec,
  BOOLEAN_FLAGS,
  CommonArgs,
  createArgParser,
  extractArg,
  extractArgs,
  GLOBAL_BOOLEAN_FLAGS,
  parseArgsOrThrow,
  parseCliArgs,
  type SafeParseResult,
} from "./args.ts";
import { COMMANDS } from "../help/command-definitions.ts";
import type { ParsedArgs } from "./types.ts";
import { parseDeployArgs } from "../commands/deploy/command.ts";
import { parsePushArgs } from "../commands/push/command.ts";
import { parseEnvironmentListArgs, parseEnvironmentTokenArgs } from "../commands/env/command.ts";

if (!tryResolve<SchemaValidator>("SchemaValidator")) {
  register<SchemaValidator>("SchemaValidator", createZodAdapter());
}

function makeParsedArgs(overrides: Record<string, unknown> = {}): ParsedArgs {
  return { _: [], ...overrides } as ParsedArgs;
}

describe("cli/shared/args", () => {
  describe("extractArg", () => {
    it("should extract a string arg by key", () => {
      const args = makeParsedArgs({ "project-slug": "my-app" });
      const spec: ArgSpec = { keys: ["project-slug", "p"], type: "string" };
      assertEquals(extractArg(args, spec), "my-app");
    });

    it("should try multiple keys and return the first match", () => {
      const args = makeParsedArgs({ p: "short-val" });
      const spec: ArgSpec = { keys: ["project-slug", "p"], type: "string" };
      assertEquals(extractArg(args, spec), "short-val");
    });

    it("should return undefined when no key matches and no positional", () => {
      const args = makeParsedArgs({});
      const spec: ArgSpec = { keys: ["missing"], type: "string" };
      assertEquals(extractArg(args, spec), undefined);
    });

    it("should extract positional argument", () => {
      const args = makeParsedArgs({ _: ["pull", "my-project"] });
      const spec: ArgSpec = { keys: ["project-slug"], type: "string", positional: 0 };
      assertEquals(extractArg(args, spec), "my-project");
    });

    it("should prefer named arg over positional", () => {
      const args = makeParsedArgs({ _: ["pull", "positional-val"], "project-slug": "named-val" });
      const spec: ArgSpec = { keys: ["project-slug"], type: "string", positional: 0 };
      assertEquals(extractArg(args, spec), "named-val");
    });

    it("should coerce boolean arg", () => {
      const args = makeParsedArgs({ force: true });
      const spec: ArgSpec = { keys: ["force"], type: "boolean" };
      assertEquals(extractArg(args, spec), true);
    });

    it("should coerce falsy value to boolean false", () => {
      const args = makeParsedArgs({ force: "" });
      const spec: ArgSpec = { keys: ["force"], type: "boolean" };
      assertEquals(extractArg(args, spec), false);
    });

    it("should parse explicit boolean string values", () => {
      const spec: ArgSpec = { keys: ["force"], type: "boolean" };
      assertEquals(extractArg(makeParsedArgs({ force: "true" }), spec), true);
      assertEquals(extractArg(makeParsedArgs({ force: "false" }), spec), false);
      assertEquals(extractArg(makeParsedArgs({ force: "1" }), spec), true);
      assertEquals(extractArg(makeParsedArgs({ force: "0" }), spec), false);
    });

    it("should coerce number arg from numeric value", () => {
      const args = makeParsedArgs({ port: 8080 });
      const spec: ArgSpec = { keys: ["port"], type: "number" };
      assertEquals(extractArg(args, spec), 8080);
    });

    it("should coerce number arg from string value", () => {
      const args = makeParsedArgs({ port: "3000" });
      const spec: ArgSpec = { keys: ["port"], type: "number" };
      assertEquals(extractArg(args, spec), 3000);
    });

    it("should not accept a numeric prefix followed by invalid characters", () => {
      const args = makeParsedArgs({ port: "3000ms" });
      const spec: ArgSpec = { keys: ["port"], type: "number" };
      assertEquals(Number.isNaN(extractArg(args, spec)), true);
    });

    it("should return undefined for positional out of range", () => {
      const args = makeParsedArgs({ _: ["pull"] });
      const spec: ArgSpec = { keys: ["slug"], type: "string", positional: 0 };
      assertEquals(extractArg(args, spec), undefined);
    });
  });

  describe("extractArgs", () => {
    it("should extract multiple args at once", () => {
      const args = makeParsedArgs({ force: true, branch: "main" });
      const argMap = {
        force: { keys: ["force", "f"], type: "boolean" as const },
        branch: { keys: ["branch", "b"], type: "string" as const },
      };

      const result = extractArgs(args, argMap);

      assertEquals(result.force, true);
      assertEquals(result.branch, "main");
    });

    it("should skip undefined fields", () => {
      const args = makeParsedArgs({});
      const argMap = {
        force: { keys: ["force"], type: "boolean" as const },
      };

      const result = extractArgs(args, argMap);

      assertEquals(Object.keys(result).length, 0);
    });
  });

  describe("createArgParser", () => {
    it("should create a parser that validates with schema", () => {
      const schema = defineSchema((v) =>
        v.object({
          force: v.boolean().default(false),
          branch: v.string().optional(),
        })
      )();
      const argMap = {
        force: { keys: ["force", "f"], type: "boolean" as const },
        branch: { keys: ["branch", "b"], type: "string" as const },
      };

      const parse = createArgParser(schema, argMap);
      const args = makeParsedArgs({ force: true, branch: "main" });
      const result = parse(args);

      assertEquals(result.success, true);
      if (!result.success) return;

      assertEquals(result.data.force, true);
      assertEquals(result.data.branch, "main");
    });

    it("should apply default values from schema", () => {
      const schema = defineSchema((v) =>
        v.object({
          force: v.boolean().default(false),
        })
      )();
      const argMap = {
        force: { keys: ["force"], type: "boolean" as const },
      };

      const parse = createArgParser(schema, argMap);
      const args = makeParsedArgs({});
      const result = parse(args);

      assertEquals(result.success, true);
      if (!result.success) return;

      assertEquals(result.data.force, false);
    });

    it("should return error for invalid data", () => {
      const schema = defineSchema((v) =>
        v.object({
          name: v.string().min(1),
        })
      )();
      const argMap = {
        name: { keys: ["name"], type: "string" as const },
      };

      const parse = createArgParser(schema, argMap);
      const args = makeParsedArgs({});
      const result = parse(args);

      assertEquals(result.success, false);
    });
  });

  describe("string options without a value", () => {
    const commands: {
      name: string;
      argv: string[];
      parser: (args: ParsedArgs) => SafeParseResult<unknown>;
    }[] = [
      { name: "deploy", argv: ["deploy"], parser: parseDeployArgs },
      { name: "push", argv: ["push"], parser: parsePushArgs },
      { name: "env list", argv: ["env", "list"], parser: parseEnvironmentListArgs },
      { name: "env token", argv: ["env", "token"], parser: parseEnvironmentTokenArgs },
    ];
    // A blank value may instead fail the command's own schema rule first;
    // either way it is a usage error, so only the valueless cases pin the text.
    const cases: { label: string; flags: string[]; message?: string }[] = [
      {
        label: "--project at the end",
        flags: ["--project"],
        message: "--project requires a value",
      },
      {
        label: "--project before another flag",
        flags: ["--project", "--quiet"],
        message: "--project requires a value",
      },
      {
        label: "-p before another flag",
        flags: ["-p", "--quiet"],
        message: "-p requires a value",
      },
      { label: "an empty --project value", flags: ["--project="] },
      { label: "a blank --project value", flags: ["--project", " "] },
    ];

    for (const command of commands) {
      for (const testCase of cases) {
        it(`rejects ${testCase.label} on ${command.name} as a usage error`, () => {
          const args = parseCliArgs([...command.argv, ...testCase.flags]);
          const error = assertThrows(
            () => parseArgsOrThrow(command.parser, command.name, args),
            VeryfrontError,
          ) as VeryfrontError;
          assertEquals(error.slug, "invalid-argument");
          assertEquals(error.exitCode, 2);
          if (testCase.message) {
            assertEquals(error.message.includes(testCase.message), true, error.message);
          }
        });
      }
    }

    it("keeps string option values, including numeric ones", () => {
      const schema = defineSchema((v) => v.object({ name: v.string().optional() }))();
      const parse = createArgParser(schema, { name: { keys: ["name"], type: "string" } });

      const named = parse(makeParsedArgs({ name: "my-app" }));
      assertEquals(named.success && named.data.name, "my-app");
      const numeric = parse(makeParsedArgs({ name: 42 }));
      assertEquals(numeric.success && numeric.data.name, "42");
    });
  });

  describe("CommonArgs", () => {
    it("should have force spec with correct keys", () => {
      assertEquals(CommonArgs.force.keys, ["force", "f"]);
      assertEquals(CommonArgs.force.type, "boolean");
    });

    it("should have dryRun spec", () => {
      assertEquals(CommonArgs.dryRun.keys, ["dry-run"]);
      assertEquals(CommonArgs.dryRun.type, "boolean");
    });

    it("should have projectSlug spec with multiple keys", () => {
      assertEquals(CommonArgs.projectSlug.keys.includes("project"), true);
      assertEquals(CommonArgs.projectSlug.keys.includes("p"), true);
    });
  });

  describe("parseCliArgs", () => {
    it("collects repeated status flags only for schedules, even before the command", () => {
      const flags = ["--status", "failed", "--status=cancelled"];
      const args = parseCliArgs([...flags, "schedule", "runs", "weekday-digest"]);
      assertEquals(args.status, ["failed", "cancelled"]);
      assertEquals(args._, ["schedule", "runs", "weekday-digest"]);
      assertEquals(
        parseCliArgs(["integration", "connections", "--status", "expired", "--status", "connected"])
          .status,
        "connected",
      );
    });

    it("keeps schedule run cursors as string values before or after the schedule id", () => {
      for (
        const argv of [
          ["schedule", "runs", "weekday-digest", "--cursor", "00123"],
          ["schedule", "runs", "--cursor", "00123", "weekday-digest"],
        ]
      ) {
        const args = parseCliArgs(argv);
        assertEquals(args.cursor, "00123");
        assertEquals(args._, ["schedule", "runs", "weekday-digest"]);
      }
    });

    it("should keep the positional argument after --binary", () => {
      const args = parseCliArgs(["serve", "--binary", "project"]);

      assertEquals(args.binary, true);
      assertEquals(args._, ["serve", "project"]);
    });

    it("should keep positionals after undocumented command boolean flags", () => {
      const args = parseCliArgs(["serve", "--split", "project"]);

      assertEquals(args.split, true);
      assertEquals(args._, ["serve", "project"]);
    });

    it("should preserve values for documented value-taking options", () => {
      const args = parseCliArgs(["init", "--integrations", "github", "project"]);

      assertEquals(args.integrations, "github");
      assertEquals(args._, ["init", "project"]);
      assertEquals(parseCliArgs(["init", "--integrations=true"]).integrations, "true");
    });

    it("should parse positional arguments", () => {
      assertEquals(parseCliArgs(["dev"])._[0], "dev");
    });

    it("should parse long flags with values", () => {
      assertEquals(parseCliArgs(["--port", "8080"]).port, "8080");
    });

    it("should parse long flags with equals", () => {
      assertEquals(parseCliArgs(["--port=3000"]).port, "3000");
    });

    it("should parse boolean flags", () => {
      assertEquals(parseCliArgs(["--help"]).help, true);
    });

    it("should parse --no-input without consuming the command", () => {
      const args = parseCliArgs(["--no-input", "init", "my-project"]);

      assertEquals(args["no-input"], true);
      assertEquals(args._, ["init", "my-project"]);
    });

    it("should not consume commands or positionals after documented boolean flags", () => {
      const globalFlag = parseCliArgs(["--json", "config"]);
      assertEquals(globalFlag.json, true);
      assertEquals(globalFlag._, ["config"]);

      const commandFlag = parseCliArgs(["init", "--force", "my-project"]);
      assertEquals(commandFlag.force, true);
      assertEquals(commandFlag._, ["init", "my-project"]);
    });

    it("should not map -p to port (global alias removed)", () => {
      assertEquals(parseCliArgs(["-p", "9000"]).port, undefined);
      assertEquals(parseCliArgs(["-p", "9000"]).p, "9000");
    });

    it("should preserve the raw short key for command-specific parsers", () => {
      assertEquals(parseCliArgs(["pull", "-p", "my-project"]).p, "my-project");
    });

    it("should resolve -h to help", () => {
      assertEquals(parseCliArgs(["-h"]).help, true);
    });

    it("should handle repeated --candidate-model values as an array flag", () => {
      assertEquals(
        parseCliArgs([
          "--candidate-model",
          "moonshotai/kimi-k2.6",
          "--candidate-model",
          "openai/gpt-5.5",
        ])["candidate-model"],
        ["moonshotai/kimi-k2.6", "openai/gpt-5.5"],
      );
    });

    it("should not set default port", () => {
      assertEquals(parseCliArgs([]).port, undefined);
    });

    it("should preserve numeric-looking values until typed extraction", () => {
      assertEquals(parseCliArgs(["--port", "4000"]).port, "4000");
      assertEquals(parseCliArgs(["pull", "--project", "00123"]).project, "00123");
    });

    it("should not consume a command or positional after a boolean flag", () => {
      assertEquals(parseCliArgs(["--json", "schema"])._, ["schema"]);
      assertEquals(parseCliArgs(["clean", "--force", "target"])._, ["clean", "target"]);
    });

    it("should preserve a command after an unknown pre-command option", () => {
      const args = parseCliArgs(["--definitely-bad", "schema", "--json"]);

      assertEquals(args["definitely-bad"], true);
      assertEquals(args._, ["schema"]);

      const help = parseCliArgs(["--definitely-bad", "help", "--json"]);
      assertEquals(help["definitely-bad"], true);
      assertEquals(help._, ["help"]);
    });

    it("should preserve a command alias after an unknown pre-command option", () => {
      const args = parseCliArgs(["--definitely-bad", "projects", "--json"]);

      assertEquals(args["definitely-bad"], true);
      assertEquals(args._, ["projects"]);
    });

    it("should preserve a command after an unknown pre-command short option", () => {
      const args = parseCliArgs(["-x", "schema", "--json"]);

      assertEquals(args.x, true);
      assertEquals(args._, ["schema"]);
    });

    it("should preserve known pre-command value-taking options", () => {
      const output = parseCliArgs(["--output", "schema", "--help", "--json"]);
      assertEquals(output.output, "schema");
      assertEquals(output._, []);

      const shortOutput = parseCliArgs(["-o", "schema", "--help", "--json"]);
      assertEquals(shortOutput.output, "schema");
      assertEquals(shortOutput.o, "schema");
      assertEquals(shortOutput._, []);
    });

    it("should preserve implicit start command option values", () => {
      const projectDir = parseCliArgs(["--project-dir", "dev", "--json"]);
      assertEquals(projectDir["project-dir"], "dev");
      assertEquals(projectDir._, []);

      const project = parseCliArgs(["--project", "dev", "--json"]);
      assertEquals(project.project, "dev");
      assertEquals(project._, []);
    });

    it("should preserve pre-command option values when a later command accepts them", () => {
      const project = parseCliArgs(["--project", "dev", "pull", "--json"]);
      assertEquals(project.project, "dev");
      assertEquals(project._, ["pull"]);

      const projectSlug = parseCliArgs(["--project-slug", "dev", "pull", "--json"]);
      assertEquals(projectSlug["project-slug"], "dev");
      assertEquals(projectSlug._, ["pull"]);

      const branch = parseCliArgs(["--branch", "dev", "pull", "--json"]);
      assertEquals(branch.branch, "dev");
      assertEquals(branch._, ["pull"]);

      const shortBranch = parseCliArgs(["-b", "dev", "pull", "--json"]);
      assertEquals(shortBranch.b, "dev");
      assertEquals(shortBranch._, ["pull"]);

      const dir = parseCliArgs(["--dir", "schema", "pull", "--json"]);
      assertEquals(dir.dir, "schema");
      assertEquals(dir._, ["pull"]);

      const projectDir = parseCliArgs(["--project-dir", "schema", "pull", "--json"]);
      assertEquals(projectDir["project-dir"], "schema");
      assertEquals(projectDir._, ["pull"]);

      const combined = parseCliArgs(["--branch", "dev", "--dir", "schema", "pull", "--json"]);
      assertEquals(combined.branch, "dev");
      assertEquals(combined.dir, "schema");
      assertEquals(combined._, ["pull"]);

      const withShortQuiet = parseCliArgs(["--branch", "dev", "-q", "pull", "--json"]);
      assertEquals(withShortQuiet.branch, "dev");
      assertEquals(withShortQuiet.q, true);
      assertEquals(withShortQuiet._, ["pull"]);

      const withShortJson = parseCliArgs(["--branch", "dev", "-j", "pull"]);
      assertEquals(withShortJson.branch, "dev");
      assertEquals(withShortJson.j, true);
      assertEquals(withShortJson._, ["pull"]);

      const afterTerminator = parseCliArgs(["--branch", "dev", "--", "pull"]);
      assertEquals(afterTerminator.branch, "dev");
      assertEquals(afterTerminator._, ["pull"]);

      const undocumentedProjectDir = parseCliArgs(["--dir", "dev", "clean"]);
      assertEquals(undocumentedProjectDir.dir, "dev");
      assertEquals(undocumentedProjectDir._, ["clean"]);

      const routesProjectDir = parseCliArgs(["--dir", "schema", "routes"]);
      assertEquals(routesProjectDir.dir, "schema");
      assertEquals(routesProjectDir._, ["routes"]);

      const filesProjectDir = parseCliArgs(["--dir", "dev", "files", "list"]);
      assertEquals(filesProjectDir.dir, "dev");
      assertEquals(filesProjectDir._, ["files", "list"]);

      const uploadsProjectDir = parseCliArgs(["--dir", "dev", "uploads", "list"]);
      assertEquals(uploadsProjectDir.dir, "dev");
      assertEquals(uploadsProjectDir._, ["uploads", "list"]);

      const knowledgeProjectDir = parseCliArgs(["--dir", "dev", "knowledge", "ingest"]);
      assertEquals(knowledgeProjectDir.dir, "dev");
      assertEquals(knowledgeProjectDir._, ["knowledge", "ingest"]);

      const projectProjectDir = parseCliArgs(["--dir", "dev", "project", "runs"]);
      assertEquals(projectProjectDir.dir, "dev");
      assertEquals(projectProjectDir._, ["project", "runs"]);

      const serveHost = parseCliArgs(["--host", "dev", "serve"]);
      assertEquals(serveHost.host, "dev");
      assertEquals(serveHost._, ["serve"]);

      const workerRedis = parseCliArgs(["--redis", "dev", "worker"]);
      assertEquals(workerRedis.redis, "dev");
      assertEquals(workerRedis._, ["worker"]);

      const startPort = parseCliArgs(["-p", "dev", "start"]);
      assertEquals(startPort.p, "dev");
      assertEquals(startPort._, ["start"]);

      const knowledgeDescription = parseCliArgs([
        "--description",
        "dev",
        "knowledge",
        "ingest",
        "doc.md",
      ]);
      assertEquals(knowledgeDescription.description, "dev");
      assertEquals(knowledgeDescription._, ["knowledge", "ingest", "doc.md"]);

      const knowledgeBranch = parseCliArgs([
        "--branch",
        "chore/context-knowledge-proof-20261007",
        "knowledge",
        "ingest",
        "--path",
        "/workspace/okf-bundle",
        "--all",
      ]);
      assertEquals(knowledgeBranch.branch, "chore/context-knowledge-proof-20261007");
      assertEquals(knowledgeBranch._, ["knowledge", "ingest"]);

      const uploadsOutputDir = parseCliArgs(["--output-dir", "dev", "uploads", "pull"]);
      assertEquals(uploadsOutputDir["output-dir"], "dev");
      assertEquals(uploadsOutputDir._, ["uploads", "pull"]);

      const projectCredentialFile = parseCliArgs([
        "--credential-file",
        "dev",
        "project",
        "runs",
        "list",
      ]);
      assertEquals(projectCredentialFile["credential-file"], "dev");
      assertEquals(projectCredentialFile._, ["project", "runs", "list"]);
    });

    it("should preserve command tokens after command-specific pre-command value options", () => {
      const config = parseCliArgs(["--config", "schema", "--json"]);
      assertEquals(config.config, true);
      assertEquals(config._, ["schema"]);

      const branch = parseCliArgs(["--branch", "schema", "--json"]);
      assertEquals(branch.branch, true);
      assertEquals(branch._, ["schema"]);

      const environment = parseCliArgs(["--environment", "schema", "--json"]);
      assertEquals(environment.environment, true);
      assertEquals(environment._, ["schema"]);

      const release = parseCliArgs(["--release", "schema", "--json"]);
      assertEquals(release.release, true);
      assertEquals(release._, ["schema"]);
    });

    it("should parse explicit false values for boolean flags", () => {
      const args = parseCliArgs(["pull", "--force=false"]);
      assertEquals(args.force, false);
      assertEquals(extractArg(args, CommonArgs.force), false);
    });

    it("should stop parsing flags after the option terminator", () => {
      const args = parseCliArgs(["test", "--", "--filter", "literal"]);
      assertEquals(args._, ["test", "--filter", "literal"]);
      assertEquals(args.filter, undefined);
    });
  });

  describe("BOOLEAN_FLAGS coverage", () => {
    // A documented boolean absent from BOOLEAN_FLAGS is parsed as value-taking
    // whenever the command word cannot resolve its arity — an unknown command,
    // or a flag written before the command word. It then swallows the following
    // positional out of `args._`, silently. These two tests are the guard.
    function collectDocumentedOptionNames(): {
      booleans: Map<string, string[]>;
      valueTaking: Map<string, string[]>;
    } {
      const booleans = new Map<string, string[]>();
      const valueTaking = new Map<string, string[]>();
      for (const [command, definition] of Object.entries(COMMANDS)) {
        for (const option of definition.options ?? []) {
          const target = option.flag.includes("<") ? valueTaking : booleans;
          for (const flag of option.flag.match(/--[a-z0-9-]+/gi) ?? []) {
            const name = flag.replace(/^-+/, "");
            target.set(name, [...(target.get(name) ?? []), command]);
          }
        }
      }
      return { booleans, valueTaking };
    }

    it("should list every documented boolean option", () => {
      const { booleans } = collectDocumentedOptionNames();
      const missing = [...booleans]
        .filter(([name]) => !BOOLEAN_FLAGS.has(name) && !GLOBAL_BOOLEAN_FLAGS.has(name))
        .map(([name, commands]) => `--${name} (${commands.join(", ")})`)
        .sort();
      assertEquals(missing, []);
    });

    it("should have no option documented as both boolean and value-taking", () => {
      const { booleans, valueTaking } = collectDocumentedOptionNames();
      const ambiguous = [...booleans.keys()].filter((name) => valueTaking.has(name)).sort();
      assertEquals(ambiguous, []);
    });

    it("should not swallow a positional after a documented boolean of an unknown command", () => {
      // `positionalArgs[0]` is not a known command, so arity falls back to BOOLEAN_FLAGS.
      assertEquals(parseCliArgs(["veryfront", "pull", "--prune", "my-app"])._, [
        "veryfront",
        "pull",
        "my-app",
      ]);
      assertEquals(parseCliArgs(["veryfront", "open", "--site", "my-app"])._, [
        "veryfront",
        "open",
        "my-app",
      ]);
      assertEquals(parseCliArgs(["veryfront", "login", "--token"])._, ["veryfront", "login"]);
    });
  });
});

describe("parseArgsOrThrow", () => {
  it("throws a registered usage error naming the command and the problem", () => {
    const failing = () => ({
      success: false as const,
      error: Object.assign(new Error("expected number, received NaN"), { issues: [] }),
    });

    const error = assertThrows(() => parseArgsOrThrow(failing, "dev", { _: [] }));

    assertEquals(error instanceof VeryfrontError, true);
    const vfError = error as VeryfrontError;
    assertEquals(vfError.slug, "invalid-argument");
    assertEquals(vfError.exitCode, 2);
    assertEquals(vfError.detail, "Invalid dev arguments: expected number, received NaN");
  });
});
