/**
 * `knowledge ingest` reports a failed source through its exit code: scripts and
 * CI must be able to tell a failed ingest from a successful one without parsing
 * the output.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertMatch, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { _resetEnvironmentConfig } from "#veryfront/config/environment-config.ts";
import { join } from "veryfront/internal/platform/path";
import { knowledgeCommand } from "../../../../cli/commands/knowledge/command.ts";

const ENVIRONMENT_NAMES = [
  "VERYFRONT_API_URL",
  "VERYFRONT_API_BASE_URL",
  "VERYFRONT_API_KEY",
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_API_TOKEN_FILE",
  "VERYFRONT_PROJECT_SLUG",
  "TENANT_PROJECT_SLUG",
  "VERYFRONT_PROJECT_ID",
  "TENANT_PROJECT_ID",
  "VERYFRONT_RUN_RESULT_PATH",
  "VERYFRONT_RUN_ID",
  "XDG_CONFIG_HOME",
] as const;

interface IngestRun {
  /** Codes passed to the process exit, in order. Empty when the command returned normally. */
  exitCodes: number[];
  /** Exits requested through the replaced `exitAfterOutput`, with the output printed before each. */
  deferredExits: Array<{ code: number; outputBefore: string }>;
  stdout: string;
  stderr: string;
  runResult: {
    summary: {
      requested_count: number;
      ingested_count: number;
      skipped_count: number;
      failed_count: number;
    };
    failed: Array<{ reason: string; published?: { path: string } }>;
  };
  /** Upload paths the original was stored under, in order. */
  uploadedOriginals: string[];
}

type Outcome = "succeeds" | "write-fails" | "fails-after-write";

class ExitCalled extends Error {}

/**
 * Runs `knowledge ingest` on one local Markdown file against a stubbed API.
 * `outcome` decides how far the source gets: `fails-after-write` publishes the
 * document and then fails the index step that follows it.
 */
async function runIngest(
  options: { json: boolean; outcome: Outcome; deferExit?: boolean },
): Promise<IngestRun> {
  const root = await makeTempDir({ prefix: "vf-knowledge-ingest-exit-" });
  const source = join(root, "notes.md");
  const resultPath = join(root, "run-result.json");
  await Deno.writeTextFile(source, "# Notes\n\nA short document.\n");

  const originalEnvironment = Object.fromEntries(
    ENVIRONMENT_NAMES.map((name) => [name, Deno.env.get(name)]),
  );
  const originalExit = Deno.exit;
  const originalLog = console.log;
  const originalError = console.error;
  const exitCodes: number[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const deferredExits: IngestRun["deferredExits"] = [];
  const uploadedOriginals: string[] = [];
  const storageUrl = "https://storage.test/original";
  const deps = options.deferExit
    ? {
      exitAfterOutput: (code: number) => {
        deferredExits.push({ code, outputBefore: [...stdout, ...stderr].join("\n") });
        return Promise.resolve();
      },
    }
    : undefined;

  try {
    for (const name of ENVIRONMENT_NAMES) Deno.env.delete(name);
    Deno.env.set("VERYFRONT_API_KEY", "test-token");
    Deno.env.set("VERYFRONT_RUN_RESULT_PATH", resultPath);
    Deno.env.set("XDG_CONFIG_HOME", root);
    _resetEnvironmentConfig();
    Deno.exit = ((code?: number) => {
      exitCodes.push(code ?? 0);
      throw new ExitCalled();
    }) as typeof Deno.exit;
    console.log = (...args: unknown[]) => void stdout.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) => void stderr.push(args.map(String).join(" "));

    await withMockFetch((input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = (input instanceof Request ? input.method : init?.method) ?? "GET";
      if (method === "GET") {
        // The project has no files yet: listings are empty and exact reads miss.
        return Promise.resolve(
          url.pathname.endsWith("/files")
            ? Response.json({ data: [], page_info: { next: null } })
            : Response.json({ error: "not found" }, { status: 404 }),
        );
      }
      // A local `--project` ingest first stores the original in project uploads.
      if (method === "POST" && url.pathname.endsWith("/uploads")) {
        return (input instanceof Request
          ? input.json()
          : Promise.resolve(JSON.parse(String(init?.body))))
          .then((body: { path: string }) => {
            uploadedOriginals.push(body.path);
            return Response.json({ upload_url: storageUrl, required_headers: {} });
          });
      }
      if (url.href === storageUrl) return Promise.resolve(new Response(null, { status: 200 }));
      if (url.pathname.endsWith("/knowledge/ingest-source")) {
        return Promise.resolve(Response.json({ status: "absent" }));
      }
      if (options.outcome === "write-fails") {
        return Promise.resolve(Response.json({ error: "unavailable" }, { status: 503 }));
      }
      // A receipt without a version cannot be indexed, so the step after the write fails.
      const path = decodeURIComponent(url.pathname.split("/files/")[1] ?? "");
      return Promise.resolve(Response.json({ path }));
    }, async () => {
      try {
        await knowledgeCommand({
          _: ["knowledge", "ingest", source],
          project: "test-project",
          "project-dir": root,
          // Only documents under `knowledge/` have an index step after the write.
          "knowledge-path": options.outcome === "fails-after-write" ? "knowledge" : "docs",
          "output-dir": join(root, "out"),
          ...(options.json ? { json: true } : {}),
        }, deps);
      } catch (error) {
        if (!(error instanceof ExitCalled)) throw error;
      }
    });

    return {
      exitCodes,
      deferredExits,
      stdout: stdout.join("\n"),
      stderr: stderr.join("\n"),
      runResult: JSON.parse(await Deno.readTextFile(resultPath)),
      uploadedOriginals,
    };
  } finally {
    Deno.exit = originalExit;
    console.log = originalLog;
    console.error = originalError;
    for (const name of ENVIRONMENT_NAMES) {
      const value = originalEnvironment[name];
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
    _resetEnvironmentConfig();
    await Deno.remove(root, { recursive: true });
  }
}

describe("knowledge ingest exit code", () => {
  it("exits 1 after reporting a failed source", async () => {
    const run = await runIngest({ json: false, outcome: "write-fails" });

    assertEquals(run.runResult.summary.failed_count, 1);
    assertStringIncludes(`${run.stdout}\n${run.stderr}`, "Failed ");
    assertEquals(run.exitCodes, [1]);
  });

  it("exits 1 after printing the JSON result of a failed source", async () => {
    const run = await runIngest({ json: true, outcome: "write-fails" });

    assertEquals(run.runResult.summary.failed_count, 1);
    // The run result stays the only document on stdout.
    assertEquals(JSON.parse(run.stdout).summary.failed_count, 1);
    assertEquals(run.exitCodes, [1]);
  });

  it("says which document was written when a later step fails", async () => {
    const run = await runIngest({ json: false, outcome: "fails-after-write" });

    const [failure] = run.runResult.failed;
    assertEquals(failure?.reason, "index_error");
    const writtenPath = failure?.published?.path ?? "";
    assertEquals(writtenPath.startsWith("knowledge/"), true);
    assertStringIncludes(run.stderr, `${writtenPath} was written before this step failed.`);
    assertEquals(run.exitCodes, [1]);
  });

  it("waits for the printed result before it exits", async () => {
    for (const json of [false, true]) {
      // The exit that waits for output is the only exit: an immediate exit can
      // drop the part of the result that a pipe has not taken yet.
      const run = await runIngest({ json, outcome: "write-fails", deferExit: true });

      assertEquals(run.runResult.summary.failed_count, 1);
      assertEquals(run.exitCodes, []);
      assertEquals(run.deferredExits.map((exit) => exit.code), [1]);
      const [deferred] = run.deferredExits;
      assertStringIncludes(deferred?.outputBefore ?? "", json ? '"failed_count": 1' : "Failed ");
    }
  });

  it("returns normally when every source is ingested", async () => {
    for (const json of [false, true]) {
      const run = await runIngest({ json, outcome: "succeeds" });

      assertEquals(run.runResult.summary, {
        requested_count: 1,
        ingested_count: 1,
        skipped_count: 0,
        failed_count: 0,
      });
      assertEquals(run.uploadedOriginals.length, 1);
      assertMatch(
        run.uploadedOriginals[0] ?? "",
        /^uploads\/knowledge-originals\/[0-9a-f]{16}\/notes\.md$/,
      );
      assertEquals(run.exitCodes, []);
    }
  });
});
