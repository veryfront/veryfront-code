import "#veryfront/schemas/_test-setup.ts";
/**
 * Tests for command help display
 */

import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parseIntegrationArgs } from "../commands/integration/command.ts";
import { parseCliArgs } from "../shared/args.ts";
import { showCommandHelp } from "./command-help.ts";

function captureConsoleLog(run: () => void): string {
  const output: string[] = [];
  const originalLog = console.log;

  try {
    console.log = (msg?: unknown, ...rest: unknown[]) => {
      output.push(String(msg), ...rest.map(String));
    };
    run();
  } finally {
    console.log = originalLog;
  }

  return output.join("\n");
}

describe("command-help", () => {
  describe("showCommandHelp", () => {
    it("is a function", () => {
      assertEquals(typeof showCommandHelp, "function");
    });

    it("renders notes when available", () => {
      const output = captureConsoleLog(() => showCommandHelp("start"));
      assertStringIncludes(output, "Notes:");
      assertStringIncludes(output, "Single project");
      assertStringIncludes(output, "Workspace");
    });

    it("renders environment variable sorting and its example", () => {
      const output = captureConsoleLog(() => showCommandHelp("env"));
      assertStringIncludes(output, "--sort <key|updated>");
      assertStringIncludes(output, "veryfront env vars --env preview --sort updated");
    });

    it("renders variable deletion syntax, confirmation and examples", () => {
      const output = captureConsoleLog(() => showCommandHelp("env"));
      assertStringIncludes(output, "veryfront env vars delete <KEY> --env <name>");
      assertStringIncludes(output, "veryfront env vars delete LOG_LEVEL --env preview --yes");
      assertStringIncludes(output, "--yes --json");
      assertStringIncludes(output, "non-interactive terminal");
    });

    it("renders environment deletion examples and confirmation requirements", () => {
      const output = captureConsoleLog(() => showCommandHelp("env"));
      assertStringIncludes(output, "veryfront env delete preview-2 --yes");
      assertStringIncludes(output, "veryfront env delete preview-2 --project my-app --yes --json");
      assertStringIncludes(output, "deployments, domains and variables");
      assertStringIncludes(output, "non-interactive and JSON use require --yes");
    });

    it("shows how to set a variable from a flag or standard input", () => {
      const output = captureConsoleLog(() => showCommandHelp("env"));
      assertStringIncludes(output, "--value <value>");
      assertStringIncludes(output, "veryfront env vars set LOG_LEVEL --env preview --value debug");
      assertStringIncludes(output, "standard input");
    });

    it("renders grouped uploads help", () => {
      const output = captureConsoleLog(() => showCommandHelp("uploads"));
      assertStringIncludes(output, "veryfront uploads <command>");
      assertStringIncludes(output, "list");
      assertStringIncludes(output, "pull");
    });

    it("renders parseable integration discovery and selected-tool readiness examples", () => {
      const output = captureConsoleLog(() => showCommandHelp("integration"));
      const examples = [
        ["veryfront integration get github --project my-app --json", "get", undefined],
        [
          "veryfront integration status github --project my-app --tool github__get_current_user --json",
          "status",
          "github__get_current_user",
        ],
      ] as const;

      for (const [example, subcommand, toolName] of examples) {
        assertStringIncludes(output, example);
        const args = parseCliArgs(example.split(" ").slice(1));
        const parsed = parseIntegrationArgs(args);
        assert(parsed.success);
        assertEquals(parsed.data.subcommand, subcommand);
        assertEquals(parsed.data.target, "github");
        assertEquals(parsed.data.projectReference, "my-app");
        assertEquals(parsed.data.toolName, toolName);
        assertEquals(args.json, true);
      }
    });

    it("renders a parseable integration call example with arguments from a file", () => {
      const output = captureConsoleLog(() => showCommandHelp("integration"));
      const example =
        "veryfront integration call github__get_current_user --args-file args.json --json";
      assertStringIncludes(output, example);
      const args = parseCliArgs(example.split(" ").slice(1));
      const parsed = parseIntegrationArgs(args);
      assert(parsed.success);
      assertEquals(parsed.data.subcommand, "call");
      assertEquals(parsed.data.target, "github__get_current_user");
      assertEquals(parsed.data.argumentsFile, "args.json");
      assertEquals(parsed.data.argumentsJson, undefined);
      assertEquals(args.json, true);
    });

    it("renders a parseable integration tools example with a search filter", () => {
      const output = captureConsoleLog(() => showCommandHelp("integration"));
      const example = "veryfront integration tools github --search issue";
      assertStringIncludes(output, example);
      const parsed = parseIntegrationArgs(parseCliArgs(example.split(" ").slice(1)));
      assert(parsed.success);
      assertEquals(parsed.data.subcommand, "tools");
      assertEquals(parsed.data.target, "github");
      assertEquals(parsed.data.search, "issue");
    });

    it("renders a parseable disconnect example and lists disconnect in usage", () => {
      const output = captureConsoleLog(() => showCommandHelp("integration"));
      const connection = "11111111-1111-4111-8111-111111111111";
      const example = `veryfront integration disconnect github --connection ${connection}`;
      assertStringIncludes(output, "|disconnect");
      assertStringIncludes(output, example);
      const parsed = parseIntegrationArgs(parseCliArgs(example.split(" ").slice(1)));
      assert(parsed.success);
      assertEquals(parsed.data.subcommand, "disconnect");
      assertEquals(parsed.data.connectionId, connection);
    });

    it("renders knowledge help", () => {
      const output = captureConsoleLog(() => showCommandHelp("knowledge"));
      assertStringIncludes(output, "veryfront knowledge ingest <source...> [options]");
      assertStringIncludes(output, "--branch, -b <name-or-id>");
      assertStringIncludes(output, "Primary subcommand: ingest");
      assertStringIncludes(output, "veryfront knowledge export --output");
      assertStringIncludes(output, "Replace the file only after the download completes");
      assertStringIncludes(
        output,
        "with the veryfront npm package, also install @veryfront/ext-document-kreuzberg",
      );
    });

    it("documents push divergence and the explicit force escape hatch", () => {
      const output = captureConsoleLog(() => showCommandHelp("push"));
      assertStringIncludes(output, "-f, --force");
      assertStringIncludes(output, "changed remotely since the last pull or push");
      assertStringIncludes(output, "intend to overwrite remote changes");
    });
  });
});
