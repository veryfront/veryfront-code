import "#veryfront/schemas/_test-setup.ts";
/**
 * Tests for command help display
 */

import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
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

    it("renders grouped uploads help", () => {
      const output = captureConsoleLog(() => showCommandHelp("uploads"));
      assertStringIncludes(output, "veryfront uploads <command>");
      assertStringIncludes(output, "list");
      assertStringIncludes(output, "pull");
    });

    it("renders knowledge help", () => {
      const output = captureConsoleLog(() => showCommandHelp("knowledge"));
      assertStringIncludes(output, "veryfront knowledge ingest <source...> [options]");
      assertStringIncludes(output, "--branch, -b <name-or-id>");
      assertStringIncludes(output, "Primary subcommand: ingest");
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
