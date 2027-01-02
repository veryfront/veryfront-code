import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VeryfrontError } from "veryfront/errors";
import { createApiClient } from "#cli/shared/config";

import { runRemoteCommand, selectSandbox } from "./command.ts";

function api(response: unknown) {
  return createApiClient(
    { apiUrl: "https://api.example.test", apiToken: "test", projectSlug: "app" },
    () => Promise.resolve(Response.json(response)),
  );
}

const suspended = {
  id: "s",
  name: "dev",
  status: "suspended",
  workspace_storage: "persistent",
  endpoint: "old",
};
const resuming = { ...suspended, status: "resuming" };
const ready = { ...suspended, status: "running", endpoint: "ready" };

function sequence(...responses: unknown[]) {
  const events: string[] = [];
  const client = createApiClient(
    { apiUrl: "https://api.example.test", apiToken: "test", projectSlug: "app" },
    (input, init) => {
      const url = new URL(String(input));
      events.push(init?.method + " " + decodeURIComponent(url.pathname + url.search));
      const response = responses.shift();
      if (!response) throw new Error("Unexpected request");
      return Promise.resolve(response instanceof Response ? response : Response.json(response));
    },
  );
  return { client, events, options: { write: (line: string) => events.push(line), intervalMs: 0 } };
}

const checkout = { root: "/project", cwd: "/project", remote: "checkout/repo" };

describe("sandbox command", () => {
  it("runs in the matching package directory and quotes the whole path", async () => {
    for (
      const [cwd, expected] of [
        ["/project/packages/foo", "cd 'checkout/repo/packages/foo'"],
        ["/project/a b/it's", "cd 'checkout/repo/a b/it'\\''s'"],
      ] as const
    ) {
      await runRemoteCommand(
        {
          async *streamCommand(command: string) {
            assertStringIncludes(command, expected);
            assertStringIncludes(command, "exec -- 'pwd'");
            yield { type: "exit", exitCode: 0 };
          },
        },
        { ...checkout, cwd },
        ["pwd"],
        () => {},
      );
    }
  });

  it("rejects a working directory outside the checkout before streaming", async () => {
    await assertRejects(
      () =>
        runRemoteCommand(
          {
            async *streamCommand() {
              yield { type: "exit", exitCode: 0 };
            },
          },
          { ...checkout, cwd: "/project-other" },
          ["pwd"],
          () => {},
        ),
      Error,
      "inside the Git checkout",
    );
  });

  it("streams both channels in order and returns the command's exit code", async () => {
    const output: string[] = [];
    const code = await runRemoteCommand(
      {
        async *streamCommand(command: string) {
          assertEquals(
            command,
            "cd 'checkout/repo' && exec -- 'sh' '-c' 'cat changed.txt; exit 3'",
          );
          yield { type: "stdout", data: "uncommitted" };
          assertEquals(output, ["stdout:uncommitted"]);
          yield { type: "stderr", data: "error\n" };
          yield { type: "exit", exitCode: 3, workspaceWarning: "Low disk space" };
        },
      },
      checkout,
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
        checkout,
        ["tool"],
        () => {},
      );
    await assertRejects(() => run("Cannot start tool"), Error, "Cannot start tool");
    await assertRejects(() => run(), Error, "without an exit code");
  });

  it("starts the selected sandbox once and returns its ready endpoint for sync", async () => {
    const { client, events, options } = sequence(suspended, resuming, {
      ...resuming,
      status: "provisioning",
    }, ready);
    assertEquals(await selectSandbox(client, undefined, "s", options), ready);
    assertEquals(events, [
      "GET /sandboxes/s",
      "Starting sandbox dev (s)...\n",
      "POST /sandboxes/s/resume",
      "GET /sandboxes/s",
      "GET /sandboxes/s",
    ]);
  });

  it("waits for suspension and keeps progress on a single line", async () => {
    const { client, events, options } = sequence(
      {
        ...suspended,
        status: "suspending",
        name: "dev\n\x1b[31mbox",
      },
      suspended,
      ready,
    );
    assertEquals(await selectSandbox(client, undefined, "s", options), ready);
    assertEquals(events, [
      "GET /sandboxes/s",
      "Starting sandbox dev box (s)...\n",
      "GET /sandboxes/s",
      "POST /sandboxes/s/resume",
    ]);
  });

  it("falls back to the only idle sandbox when none is running", async () => {
    const { client, events, options } = sequence({ data: [] }, {
      data: [{ ...suspended, name: null }],
    }, ready);
    assertEquals(await selectSandbox(client, "app", undefined, options), ready);
    assertEquals(events, [
      "GET /sandboxes?project_reference=app&displayed_status=running&limit=2",
      "GET /sandboxes?project_reference=app&displayed_status=suspended,resuming,suspending&limit=2",
      "Starting sandbox s...\n",
      "POST /sandboxes/s/resume",
    ]);
  });

  it("does not start a running sandbox or replay a resume in progress", async () => {
    const running = sequence({ data: [ready] });
    assertEquals(await selectSandbox(running.client, "app", undefined, running.options), ready);
    assertEquals(running.events.length, 1);
    const pending = sequence(resuming, ready);
    assertEquals(await selectSandbox(pending.client, undefined, "s", pending.options), ready);
    assertEquals(pending.events, [
      "GET /sandboxes/s",
      "Starting sandbox dev (s)...\n",
      "GET /sandboxes/s",
    ]);
  });

  it("reports a refused start or a terminal failure without another request", async () => {
    for (
      const [responses, reason] of [
        [[Response.json({ detail: "Resume disabled" }, { status: 403 })], "Resume disabled"],
        [
          [resuming, { ...suspended, status: "error", failure_reason: "workspace_unavailable" }],
          "workspace unavailable",
        ],
        [[{ ...ready, id: "other" }], "different sandbox"],
        [[{ ...ready, stopped_at: "stopped" }], "stopped"],
      ] as const
    ) {
      const { client, events, options } = sequence(suspended, ...responses);
      const error = await assertRejects(
        () => selectSandbox(client, undefined, "s", options),
        VeryfrontError,
        reason,
      );
      assertEquals(error instanceof VeryfrontError && error.slug, "sandbox-run-failed");
      assertEquals(events.length, responses.length + 2);
    }
  });

  it("bounds a start that never becomes ready", async () => {
    const { client, options } = sequence(suspended, resuming);
    await assertRejects(
      () => selectSandbox(client, undefined, "s", { ...options, intervalMs: 1000, timeoutMs: 30 }),
      Error,
      "Timed out",
    );
  });

  it("rejects ambiguous idle sandboxes and discarded workspaces before resume", async () => {
    const ambiguous = sequence({ data: [] }, { data: [suspended, resuming] });
    await assertRejects(
      () => selectSandbox(ambiguous.client, "app", undefined, ambiguous.options),
      Error,
      "--sandbox",
    );
    assertEquals(ambiguous.events.length, 2);
    for (
      const target of [{ ...suspended, stopped_at: "stopped" }, {
        ...suspended,
        workspace_storage: "ephemeral",
      }]
    ) {
      const { client, events, options } = sequence(target);
      await assertRejects(() => selectSandbox(client, undefined, "s", options), Error, "stopped");
      assertEquals(events, ["GET /sandboxes/s"]);
    }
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
