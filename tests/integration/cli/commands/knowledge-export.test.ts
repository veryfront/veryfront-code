import "#veryfront/schemas/_test-setup.ts";
import { _resetEnvironmentConfig } from "#veryfront/config/environment-config.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withEnv, withTempDir } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { join } from "veryfront/internal/platform/path";
import { knowledgeCommand } from "../../../../cli/commands/knowledge/command.ts";
import { routeCommand } from "../../../../cli/router.ts";
import { parseCliArgs } from "../../../../cli/shared/args.ts";
import { resetInteractiveMode } from "../../../../cli/shared/interactive.ts";
import { setJsonMode, setOutputPath } from "../../../../cli/shared/json-output.ts";

const tarHeaders = { "content-type": "application/x-tar" };

async function withProject(run: (dir: string, output: string) => Promise<void>) {
  await withTempDir(async (dir) => {
    try {
      await withEnv({
        VERYFRONT_API_KEY: "test-token",
        VERYFRONT_API_URL: "https://api.example.test",
        XDG_CONFIG_HOME: dir,
      }, async () => {
        _resetEnvironmentConfig();
        await run(dir, join(dir, "bundle.tar"));
      });
    } finally {
      _resetEnvironmentConfig();
    }
  });
}

function exportArgs(dir: string, ...flags: string[]) {
  return parseCliArgs(["knowledge", "export", "--project-dir", dir, "-p", "demo", ...flags]);
}

describe("knowledge export", () => {
  it("streams exact bytes with project credentials and keeps JSON off the archive", async () => {
    await withProject(async (dir, output) => {
      const stdout: string[] = [];
      const log = console.log;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([0, 255, 13]));
          controller.enqueue(new Uint8Array([10, 128]));
          controller.close();
        },
      });
      try {
        console.log = (line) => stdout.push(String(line));
        await withMockFetch((input, init) => {
          const request = new Request(input, init);
          assertEquals(request.method, "GET");
          assertEquals(new URL(request.url).pathname, "/projects/demo/knowledge/export");
          assertEquals(request.headers.get("authorization") === "Bearer test-token", true);
          assertEquals(request.headers.get("accept"), "application/x-tar");
          assertEquals(request.redirect, "error");
          return Promise.resolve(new Response(body, { headers: tarHeaders }));
        }, () => routeCommand(exportArgs(dir, "-o", output, "--json")));
      } finally {
        console.log = log;
        setJsonMode(false);
        setOutputPath(null);
        resetInteractiveMode();
      }
      assertEquals(await Deno.readFile(output), new Uint8Array([0, 255, 13, 10, 128]));
      assertEquals(JSON.parse(stdout.join("\n")).data.bytes, 5);
    });
  });

  it("uses the linked project ID unless you specify a project", async () => {
    await withProject(async (dir) => {
      await Deno.mkdir(join(dir, ".veryfront"));
      await Deno.writeTextFile(
        join(dir, ".veryfront", "project.json"),
        JSON.stringify({
          version: 1,
          controlPlane: "https://api.example.test",
          projectId: "linked-id",
          projectSlug: "linked-slug",
        }),
      );
      const output = join(dir, "nested", "knowledge.tar");
      const paths: string[] = [];
      await withMockFetch((input) => {
        paths.push(new URL(input instanceof Request ? input.url : input).pathname);
        return Promise.resolve(new Response("archive", { headers: tarHeaders }));
      }, async () => {
        const args = ["knowledge", "export", "--project-dir", dir, "--output", output, "--quiet"];
        await knowledgeCommand(parseCliArgs(args));
        await knowledgeCommand(parseCliArgs([...args, "--project", "other"]));
      });
      assertEquals(paths, [
        "/projects/linked-id/knowledge/export",
        "/projects/other/knowledge/export",
      ]);
      assertEquals(await Deno.readTextFile(output), "archive");
    });
  });

  it("discards interrupted output and leaves the previous archive intact", async () => {
    await withProject(async (dir, output) => {
      await Deno.writeTextFile(output, "previous");
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) throw new Error("stream interrupted");
          sent = true;
          controller.enqueue(new Uint8Array([42]));
        },
      }, { highWaterMark: 0 });
      await withMockFetch(
        () => Promise.resolve(new Response(body, { headers: tarHeaders })),
        () =>
          assertRejects(
            () => knowledgeCommand(exportArgs(dir, "--output", output)),
            Error,
            "stream interrupted",
          ),
      );
      assertEquals(await Deno.readTextFile(output), "previous");
      assertEquals(Array.from(Deno.readDirSync(dir), (entry) => entry.name), ["bundle.tar"]);
    });
  });

  for (
    const [status, detail, expected] of [
      [413, "Payload too large", "8 MiB"],
      [403, "Project access denied", "Project access denied"],
      [200, "Unexpected metadata", "OKF archive"],
      [206, "Partial content", "OKF archive"],
    ] as const
  ) {
    it(`rejects HTTP ${status} ${detail} without creating a file`, async () => {
      await withProject(async (dir, output) => {
        const response = status === 206
          ? new Response("partial", { status, headers: tarHeaders })
          : Response.json({ detail }, { status });
        await withMockFetch(
          () => Promise.resolve(response),
          () =>
            assertRejects(
              () => knowledgeCommand(exportArgs(dir, "--output", output)),
              Error,
              expected,
            ),
        );
        assertEquals(Array.from(Deno.readDirSync(dir)), []);
      });
    });
  }

  it("requires a destination and rejects ingest-only flags", async () => {
    for (
      const flags of [[], ["--output"], ["--output", " "], [
        "--output",
        "archive.tar",
        "--branch",
        "other",
      ]]
    ) {
      await assertRejects(
        () => knowledgeCommand(exportArgs(".", ...flags)),
        Error,
        "knowledge export",
      );
    }
  });
});
