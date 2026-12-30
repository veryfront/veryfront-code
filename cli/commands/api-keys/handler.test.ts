import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertInstanceOf, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { NO_LINKED_PROJECT_MESSAGE } from "#cli/shared/config";
import { parseCliArgs } from "#cli/shared/args";
import { isJsonMode, setJsonMode } from "../../shared/json-output.ts";
import { INVALID_ARGUMENT, VeryfrontError } from "veryfront/errors";
import { handleApiKeysCommand } from "./handler.ts";

const key = {
  id: "key-id",
  name: "Release reader",
  key_prefix: "vf_00000000",
  scopes: ["read", "files:write"],
  status: "active",
  expires_at: null,
  last_used_at: "2026-01-02T00:00:00Z",
  requests_30d: 12,
};
const expired = {
  ...key,
  id: "expired-id",
  name: "Old",
  key_prefix: "vf_11111111",
  scopes: [],
  status: "expired",
  expires_at: "2026-01-01T00:00:00Z",
  last_used_at: null,
};

async function runList(json: boolean, pages: unknown[]) {
  const calls: unknown[] = [];
  const output: string[] = [];
  const log = console.log;
  const previous = isJsonMode();
  try {
    console.log = (line: string) => output.push(line);
    setJsonMode(json);
    const args = parseCliArgs(["api-keys", "list", ...(json ? ["--json"] : [])]);
    await handleApiKeysCommand(args, {
      resolveConfig: () =>
        Promise.resolve({
          apiUrl: "https://api.example.test",
          apiToken: "test-token",
          projectSlug: "old-slug",
          projectId: "linked-id",
        }),
      createClient: () => ({
        get<T>(path: string, params?: Record<string, string>) {
          calls.push([path, params]);
          return Promise.resolve(pages.shift() as T);
        },
      }),
    });
  } finally {
    setJsonMode(previous);
    console.log = log;
  }
  return { calls, output };
}

describe("api-keys list", () => {
  it("requests every status for the linked project on every page and displays metadata", async () => {
    const { calls, output } = await runList(false, [
      { data: [{ ...key, key: "unexpected-value" }], page_info: { next: "page+2" } },
      { data: [expired], page_info: { next: null } },
    ]);
    const query = { project_reference: "linked-id", status: "all", limit: "100" };
    assertEquals(calls, [
      ["/api-keys", query],
      ["/api-keys", { ...query, cursor: "page+2" }],
    ]);
    assertEquals(output.map((line) => line.split(/ {2,}/)), [
      ["NAME", "KEY PREFIX", "SCOPES", "STATUS", "EXPIRES AT", "LAST USED AT"],
      ["Release reader", "vf_00000000", "read, files:write", "active", "-", "2026-01-02T00:00:00Z"],
      ["Old", "vf_11111111", "-", "expired", "2026-01-01T00:00:00Z", "-"],
    ]);
  });

  it("prints only the served metadata in one JSON envelope", async () => {
    const { output } = await runList(true, [
      { data: [{ ...key, key: "unexpected-value" }], page_info: { next: null } },
    ]);
    assertEquals(output.length, 1);
    assertEquals(JSON.parse(output[0]!), {
      success: true,
      command: "api-keys",
      data: { keys: [key] },
    });
  });

  it("stops if pagination repeats a cursor", async () => {
    const page = { data: [key], page_info: { next: "same" } };
    await assertRejects(() => runList(false, [page, page]), Error, "repeated API key cursor");
  });

  it("refuses metadata that echoes the calling credential", async () => {
    for (const json of [true, false]) {
      const page = { data: [{ ...key, name: "echo test-token" }], page_info: { next: null } };
      await assertRejects(() => runList(json, [page]), Error, "unsafe API key metadata");
    }
  });

  it("reports an empty project", async () => {
    const { output } = await runList(false, [{ data: [], page_info: { next: null } }]);
    assertEquals(output, ["No API keys."]);
  });

  it("tells unlinked projects to link before listing", async () => {
    const error = await assertRejects(
      () =>
        handleApiKeysCommand(parseCliArgs(["api-keys", "list"]), {
          resolveConfig: () =>
            Promise.reject(INVALID_ARGUMENT.create({ detail: NO_LINKED_PROJECT_MESSAGE })),
        }),
    );
    assertInstanceOf(error, Error);
    assertEquals(error.message.includes("--project"), false);
    assertEquals(error.message.includes("veryfront pull <slug>"), true);
  });

  it("rejects write commands before resolving credentials", async () => {
    const error = await assertRejects(
      () => handleApiKeysCommand({ _: ["api-keys", "revoke"] }),
      VeryfrontError,
    );
    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "invalid-argument");
  });
});
