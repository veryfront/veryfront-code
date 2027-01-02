import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createApiClient } from "#cli/shared/config";

import { runRemoteCommand, selectSandbox } from "./command.ts";

function api(response: unknown) {
  return createApiClient(
    { apiUrl: "https://api.example.test", apiToken: "test", projectSlug: "app" },
    () => Promise.resolve(Response.json(response)),
  );
}

describe("sandbox command", () => {
  it("streams both channels in order and returns the command's exit code", async () => {
    const output: string[] = [];
    const code = await runRemoteCommand(
      {
        async *streamCommand(command: string) {
          assertStringIncludes(
            command,
            "cd 'checkout' && exec -- 'sh' '-c' 'cat changed.txt; exit 3'",
          );
          yield { type: "stdout", data: "uncommitted" };
          assertEquals(output, ["stdout:uncommitted"]);
          yield { type: "stderr", data: "error\n" };
          yield { type: "exit", exitCode: 3, workspaceWarning: "Low disk space" };
        },
      },
      "checkout",
      ["sh", "-c", "cat changed.txt; exit 3"],
      (channel, data) => output.push(channel + ":" + data),
    );
    assertEquals(output, ["stdout:uncommitted", "stderr:error\n", "stderr:Low disk space\n"]);
    assertEquals(code, 3);
  });

  it("reports a startup error or lost stream instead of returning success", async () => {
    const run = (message?: string) =>
      runRemoteCommand(
        {
          async *streamCommand() {
            if (message) yield { type: "error", data: message };
          },
        },
        "checkout",
        ["tool"],
        () => {},
      );
    await assertRejects(() => run("Cannot start tool"), Error, "Cannot start tool");
    await assertRejects(() => run(), Error, "without an exit code");
  });

  it("fails closed on a stopped or ambiguous sandbox", async () => {
    const stopped = { id: "s", endpoint: "", status: "running", stopped_at: "stopped" };
    await assertRejects(() => selectSandbox(api(stopped), "app", "s"), Error, "stopped");
    const running = { ...stopped, stopped_at: null };
    await assertRejects(
      () => selectSandbox(api({ data: [running, running] }), "app"),
      Error,
      "--sandbox",
    );
  });
});
