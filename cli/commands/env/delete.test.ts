import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parseCliArgs } from "#cli/shared/args";
import { resetInteractiveMode, setNonInteractive } from "../../shared/interactive.ts";
import { setJsonMode } from "../../shared/json-output.ts";
import { handleEnvCommand } from "./handler.ts";

function fixture(options: {
  environments?: { id: string; name: string }[];
  status?: number;
  detail?: string;
  interactive?: boolean;
  confirmed?: boolean;
  deletedServers?: { id: string | null; short_id: string | null }[];
} = {}) {
  const requests: { method: string; path: string; search: string }[] = [];
  const prompts: string[] = [];
  const dependencies = {
    resolveConfig: () =>
      Promise.resolve({
        apiUrl: "https://control.example.test/api",
        apiToken: "test-api-key",
        projectId: "linked-id",
        projectSlug: "linked-project",
      }),
    isTerminal: () => options.interactive ?? false,
    confirm: (message: string) => {
      prompts.push(message);
      return Promise.resolve(options.confirmed ?? true);
    },
    createDeleteClient: () => ({
      get<T>(path: string, params?: Record<string, string>): Promise<T> {
        requests.push({
          method: "GET",
          path: `/api${path}`,
          search: new URLSearchParams(params).toString(),
        });
        return Promise.resolve(
          { data: options.environments ?? [{ id: "env-2", name: "preview-2" }] } as T,
        );
      },
      delete<T>(path: string): Promise<T> {
        requests.push({ method: "DELETE", path: `/api${path}`, search: "" });
        if (options.detail) {
          return Promise.reject(
            Object.assign(new Error(options.detail), { status: options.status }),
          );
        }
        return Promise.resolve({ id: "env-2", deleted_servers: options.deletedServers } as T);
      },
    }),
  };
  async function run(flags: string[] = ["--yes"]) {
    const output: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => output.push(args.map(String).join(" "));
    try {
      await handleEnvCommand(
        parseCliArgs(["env", "delete", "preview-2", ...flags]),
        dependencies,
      );
    } finally {
      console.log = original;
    }
    return output;
  }
  return { requests, prompts, run };
}

describe("veryfront env delete", () => {
  it("resolves the exact name and sends one DELETE to the explicit project", async () => {
    const test = fixture({
      environments: [{ id: "wrong", name: "preview-20" }, { id: "env-2", name: "preview-2" }],
    });
    const output = await test.run(["--project", "chosen", "--yes"]);
    assertEquals(test.requests.length, 2);
    assertStringIncludes(test.requests[0]!.search, "name=preview-2");
    assertEquals(test.requests[1], {
      method: "DELETE",
      path: "/api/projects/chosen/environments/env-2",
      search: "",
    });
    assertStringIncludes(output.join(""), "preview-2");
    assertStringIncludes(output.join(""), "env-2");
    assertEquals(test.prompts, []);
  });
  it("refuses noninteractive deletion before any request without --yes", async () => {
    const test = fixture();
    await assertRejects(() => test.run([]), Error, "Pass --yes to confirm environment deletion.");
    assertEquals(test.requests, []);
  });
  it("refuses explicitly noninteractive deletion in a terminal before lookup", async () => {
    const test = fixture({ interactive: true });
    setNonInteractive(true);
    try {
      await assertRejects(() => test.run([]), Error, "Pass --yes");
      assertEquals(test.requests, []);
      assertEquals(test.prompts, []);
    } finally {
      resetInteractiveMode();
    }
  });
  it("encodes project and environment path segments", async () => {
    const test = fixture({ environments: [{ id: "env/a#b", name: "preview-2" }] });
    await test.run(["--project", "chosen/a#b", "--yes"]);
    assertEquals(test.requests[0]!.path, "/api/projects/chosen%2Fa%23b/environments");
    assertEquals(test.requests[1]!.path, "/api/projects/chosen%2Fa%23b/environments/env%2Fa%23b");
  });
  it("asks about dependent resources and cancels without sending DELETE", async () => {
    const test = fixture({ interactive: true, confirmed: false });
    await test.run([]);
    assertEquals(test.requests.filter((r) => r.method === "DELETE"), []);
    assertStringIncludes(test.prompts.join(""), "preview-2");
    assertStringIncludes(test.prompts.join(""), "deployments, domains and variables");
    assertStringIncludes(test.prompts.join(""), "server");
  });
  it("reports visible and redacted deleted servers", async () => {
    const test = fixture({
      deletedServers: [
        { id: "server-1", short_id: "1234567890" },
        { id: "server-2", short_id: null },
        { id: null, short_id: null },
      ],
    });
    const output = (await test.run()).join(" ");
    assertStringIncludes(output, "1234567890");
    assertStringIncludes(output, "server-2");
    assertStringIncludes(output, "a server");
  });
  it("preserves deleted server identifiers in JSON", async () => {
    setJsonMode(true);
    try {
      const deletedServers = [{ id: "server-1", short_id: null }, { id: null, short_id: null }];
      const test = fixture({ deletedServers });
      const output = await test.run(["--yes", "--json"]);
      assertEquals(JSON.parse(output.join("")).data.deleted_servers, deletedServers);
    } finally {
      setJsonMode(false);
    }
  });
  it("deletes after interactive confirmation", async () => {
    const test = fixture({ interactive: true });
    await test.run([]);
    assertEquals(test.prompts.length, 1);
    assertEquals(test.requests.at(-1)?.method, "DELETE");
  });
  it("uses the existing JSON success envelope and linked project", async () => {
    setJsonMode(true);
    try {
      const test = fixture();
      const output = await test.run(["-y", "--json"]);
      assertEquals(JSON.parse(output.join("")), {
        success: true,
        command: "env",
        data: { action: "delete", environment: { id: "env-2", name: "preview-2" } },
      });
      assertEquals(test.requests.at(-1)?.path, "/api/projects/linked-id/environments/env-2");
    } finally {
      setJsonMode(false);
    }
  });
  it("rejects missing names, extra operands and unknown flags before config", async () => {
    for (
      const argv of [
        ["env", "delete", "--yes"],
        ["env", "delete", "preview-2", "extra", "--yes"],
        ["env", "delete", "preview-2", "--force"],
        ["env", "delete", "preview-2", "--project", "--yes"],
      ]
    ) {
      let resolved = false;
      await assertRejects(() =>
        handleEnvCommand(parseCliArgs(argv), {
          resolveConfig: () => {
            resolved = true;
            throw new Error("Unexpected config resolution");
          },
        }), Error);
      assertEquals(resolved, false);
    }
  });
  it("requires --yes in JSON mode even in an interactive terminal", async () => {
    setJsonMode(true);
    try {
      const test = fixture({ interactive: true });
      await assertRejects(() => test.run(["--json"]), Error, "Pass --yes");
      assertEquals(test.requests, []);
    } finally {
      setJsonMode(false);
    }
  });
  for (
    const [status, detail] of [[400, "Cannot delete the last environment"], [
      409,
      "Environment assignment changed",
    ], [409, "Dedicated server retirement pending"]] as const
  ) {
    it(`preserves the API detail for ${status}: ${detail}`, async () => {
      const test = fixture({ status, detail });
      await assertRejects(() => test.run(), Error, detail);
      assertEquals(test.requests.filter((r) => r.method === "DELETE").length, 1);
    });
  }
  for (
    const environments of [[], [{ id: "other", name: "preview-20" }], [{
      id: "a",
      name: "preview-2",
    }, { id: "b", name: "preview-2" }]]
  ) {
    it(`refuses missing or ambiguous exact matches (${environments.length})`, async () => {
      const test = fixture({ environments });
      await assertRejects(
        () => test.run(),
        Error,
        environments.length === 2
          ? 'Found 2 environments named "preview-2"'
          : 'Environment "preview-2" not found',
      );
      assertEquals(test.requests.filter((r) => r.method === "DELETE"), []);
    });
  }
});
