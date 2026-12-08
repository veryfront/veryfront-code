import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { handleKnowledgeCommand } from "./handler.ts";
import { parseKnowledgeIngestArgs } from "./command.ts";
import type { ParsedArgs } from "#cli/shared/types";

function assertSuccess<T extends { success: boolean; data?: unknown }>(
  result: T,
): asserts result is T & { success: true; data: NonNullable<T["data"]> } {
  assertEquals(result.success, true);
}

describe("Knowledge Handler", () => {
  describe("handleKnowledgeCommand", () => {
    it("is an async function", () => {
      assertEquals(typeof handleKnowledgeCommand, "function");
      assertEquals(handleKnowledgeCommand.constructor.name, "AsyncFunction");
    });

    it("accepts a single ParsedArgs parameter", () => {
      assertEquals(handleKnowledgeCommand.length, 1);
    });

    it("trusts the operator-configured API origin before running the command", async () => {
      const calls: string[] = [];
      const args = { _: ["knowledge", "ingest"] } as ParsedArgs;
      let received: ParsedArgs | undefined;

      await handleKnowledgeCommand(args, {
        trustOperatorOrigins: () => {
          calls.push("trust");
        },
        runKnowledgeCommand: (commandArgs) => {
          calls.push("run");
          received = commandArgs;
          return Promise.resolve();
        },
      });

      assertEquals(calls, ["trust", "run"]);
      assertEquals(received, args);
    });
  });

  describe("parseKnowledgeIngestArgs", () => {
    it("parses a single local source path", () => {
      const result = parseKnowledgeIngestArgs({
        _: ["knowledge", "ingest", "/workspace/uploads/q1.pdf"],
        json: true,
      } as ParsedArgs);

      assertSuccess(result);
      assertEquals(result.data.sources, ["/workspace/uploads/q1.pdf"]);
      assertEquals(result.data.json, true);
      assertEquals(result.data.all, false);
    });

    it("parses an explicit branch target", () => {
      const result = parseKnowledgeIngestArgs({
        _: ["knowledge", "ingest"],
        path: "/workspace/okf-bundle",
        all: true,
        branch: "chore/context-knowledge-proof-20261007",
      } as ParsedArgs);

      assertSuccess(result);
      assertEquals(result.data.branch, "chore/context-knowledge-proof-20261007");
    });

    it("rejects an explicitly empty branch target", () => {
      const result = parseKnowledgeIngestArgs({
        _: ["knowledge", "ingest"],
        path: "/workspace/okf-bundle",
        all: true,
        branch: "",
        __explicit: { branch: true },
      } as ParsedArgs);

      assertEquals(result.success, false);
    });

    it("parses multiple explicit source paths", () => {
      const result = parseKnowledgeIngestArgs({
        _: [
          "knowledge",
          "ingest",
          "uploads/contracts/a.pdf",
          "uploads/contracts/b.pdf",
          "./notes/c.txt",
        ],
        json: true,
      } as ParsedArgs);

      assertSuccess(result);
      assertEquals(result.data.sources, [
        "uploads/contracts/a.pdf",
        "uploads/contracts/b.pdf",
        "./notes/c.txt",
      ]);
      assertEquals(result.data.path, undefined);
      assertEquals(result.data.all, false);
    });

    it("parses prefix-based bulk upload ingestion flags", () => {
      const result = parseKnowledgeIngestArgs({
        _: ["knowledge", "ingest"],
        path: "uploads/",
        all: true,
        recursive: true,
        json: true,
      } as ParsedArgs);

      assertSuccess(result);
      assertEquals(result.data.path, "uploads/");
      assertEquals(result.data.all, true);
      assertEquals(result.data.recursive, true);
      assertEquals(result.data.json, true);
    });

    it("rejects mixing explicit sources with --path --all batch mode", () => {
      const result = parseKnowledgeIngestArgs({
        _: ["knowledge", "ingest", "uploads/contracts/a.pdf"],
        path: "uploads/contracts",
        all: true,
      } as ParsedArgs);

      assertEquals(result.success, false);
    });

    it("rejects --slug when multiple explicit sources are provided", () => {
      const result = parseKnowledgeIngestArgs({
        _: ["knowledge", "ingest", "uploads/contracts/a.pdf", "uploads/contracts/b.pdf"],
        slug: "contracts-batch",
      } as ParsedArgs);

      assertEquals(result.success, false);
    });

    it("rejects --slug when using --path --all batch mode", () => {
      const result = parseKnowledgeIngestArgs({
        _: ["knowledge", "ingest"],
        path: "uploads/contracts",
        all: true,
        slug: "contracts-batch",
      } as ParsedArgs);

      assertEquals(result.success, false);
    });
  });
});
