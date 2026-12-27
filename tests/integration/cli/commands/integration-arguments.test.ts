import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { handleIntegrationCommand } from "../../../../cli/commands/integration/handler.ts";
import { parseCliArgs } from "#cli/shared/args";
import { type IntegrationClient, MAX_INTEGRATION_CALL_REQUEST_BYTES } from "veryfront/integrations";

describe("integration call file arguments", () => {
  const call = ["integration", "call", "github__read"];
  async function expectUsageError(argv: string[], message: string) {
    let resolutions = 0;
    await assertRejects(
      () =>
        handleIntegrationCommand(parseCliArgs(argv), {
          resolveConfig: () => {
            resolutions++;
            throw new Error("unexpected configuration lookup");
          },
        }),
      Error,
      message,
    );
    assertEquals(resolutions, 0);
  }

  it("passes the JSON object from --args-file to runTool once", async () => {
    const path = await Deno.makeTempFile();
    try {
      const input = { query: "open", filters: [1, 2] };
      await Deno.writeTextFile(path, JSON.stringify(input) + "\n");
      const calls: unknown[] = [];
      const log = console.log;
      try {
        console.log = () => {};
        await handleIntegrationCommand(parseCliArgs([...call, "--args-file", path]), {
          resolveConfig: () =>
            Promise.resolve({
              apiUrl: "https://api.example.test",
              apiToken: "synthetic-token",
              projectSlug: "fixture",
            }),
          createClient: () =>
            Promise.resolve({
              runTool: (...args: unknown[]) => {
                calls.push(args);
                return Promise.resolve({});
              },
            } as unknown as IntegrationClient),
          registerSignals: () => () => {},
        });
      } finally {
        console.log = log;
      }
      assertEquals(calls, [["github__read", input, { connectionId: undefined }]]);
    } finally {
      await Deno.remove(path);
    }
  });

  it("rejects malformed, non-object and unreadable files before client setup", async () => {
    const path = await Deno.makeTempFile();
    const argv = [...call, "--args-file", path];
    try {
      await Deno.writeTextFile(path, "[]");
      await expectUsageError(argv, "must contain a JSON object");
      await Deno.writeTextFile(path, "{");
      await expectUsageError(argv, "must contain a valid JSON object");
      await Deno.writeFile(path, new Uint8Array([0xff]));
      await expectUsageError(argv, "Cannot read --args-file");
    } finally {
      await Deno.remove(path);
    }
    await expectUsageError(argv, "Cannot read --args-file");
  });

  it("applies the same byte limit to a file and inline UTF-8 input", async () => {
    const input = JSON.stringify({ q: "é".repeat(MAX_INTEGRATION_CALL_REQUEST_BYTES / 2) });
    const path = await Deno.makeTempFile();
    try {
      await Deno.writeTextFile(path, input);
      await expectUsageError([...call, "--args-file", path], "byte limit");
      await expectUsageError([...call, "--args", input], "byte limit");
    } finally {
      await Deno.remove(path);
    }
  });
});
