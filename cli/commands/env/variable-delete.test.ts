import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parseCliArgs } from "#cli/shared/args";
import { resetInteractiveMode, setNonInteractive } from "../../shared/interactive.ts";
import { setJsonMode } from "../../shared/json-output.ts";
import { handleEnvCommand } from "./handler.ts";

function fixture(environments = [{ id: "env-9", name: "preview" }], failure?: Error) {
  const calls: unknown[] = [];
  const prompts: string[] = [];
  return {
    calls,
    prompts,
    deps: {
      resolveConfig: () =>
        Promise.resolve({
          apiUrl: "https://control.example.test/api",
          apiToken: "test-key",
          projectSlug: "linked",
        }),
      isTerminal: () => false,
      confirm: (message: string) => {
        prompts.push(message);
        return Promise.resolve(true);
      },
      createDeleteClient: () => ({
        get<T>(path: string, params?: Record<string, string>): Promise<T> {
          calls.push({ path, params });
          const page = params?.cursor
            ? { data: environments.slice(1), page_info: { next: null } }
            : {
              data: environments.slice(0, 1),
              page_info: { next: environments.length > 1 ? "next" : null },
            };
          return Promise.resolve(page as T);
        },
        delete<T>(path: string): Promise<T> {
          calls.push({ method: "DELETE", path });
          return failure ? Promise.reject(failure) : Promise.resolve({ ok: true } as T);
        },
      }),
    },
  };
}
const args = ["env", "vars", "delete", "LOG_LEVEL", "--env", "preview"];
async function output(fn: () => Promise<void>) {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...values: unknown[]) => lines.push(values.map(String).join(" "));
  try {
    await fn();
  } finally {
    console.log = log;
  }
  return lines;
}

describe("veryfront env vars delete", () => {
  it("sends one DELETE and names the exact environment across pages", async () => {
    const { deps, calls } = fixture([{ id: "wrong", name: "Preview" }, {
      id: "env-9",
      name: "preview",
    }]);
    const lines = await output(() =>
      handleEnvCommand(parseCliArgs([...args, "--yes", "--project", "chosen"]), deps)
    );
    assertEquals(calls, [
      { path: "/projects/chosen/environments", params: { limit: "100", name: "preview" } },
      {
        path: "/projects/chosen/environments",
        params: { limit: "100", name: "preview", cursor: "next" },
      },
      { method: "DELETE", path: "/projects/chosen/environments/env-9/variables/LOG_LEVEL" },
    ]);
    assertEquals(lines, ['Deleted variable "LOG_LEVEL" from environment "preview".']);
  });
  it("refuses non-interactive deletion before any request", async () => {
    const { deps, calls } = fixture();
    const error = await assertRejects(() => handleEnvCommand(parseCliArgs(args), deps));
    assertStringIncludes(String(error), "--yes");
    assertEquals(calls, []);
  });
  it("refuses explicitly non-interactive mode even with a terminal", async () => {
    const { deps, calls, prompts } = fixture();
    deps.isTerminal = () => true;
    setNonInteractive(true);
    try {
      await assertRejects(() => handleEnvCommand(parseCliArgs(args), deps), Error, "Pass --yes");
      assertEquals(prompts, []);
      assertEquals(calls, []);
    } finally {
      resetInteractiveMode();
    }
  });
  it("keeps the project and environment ID in their own path segments", async () => {
    const { deps, calls } = fixture([{ id: "env/a#b", name: "preview" }]);
    await output(() =>
      handleEnvCommand(parseCliArgs([...args, "--yes", "--project", "org/app?x"]), deps)
    );
    assertEquals(calls, [
      { path: "/projects/org%2Fapp%3Fx/environments", params: { limit: "100", name: "preview" } },
      {
        method: "DELETE",
        path: "/projects/org%2Fapp%3Fx/environments/env%2Fa%23b/variables/LOG_LEVEL",
      },
    ]);
  });
  it("prompts interactively and cancellation sends no requests", async () => {
    const { deps, calls, prompts } = fixture();
    deps.isTerminal = () => true;
    deps.confirm = (message) => {
      prompts.push(message);
      return Promise.resolve(false);
    };
    await output(() => handleEnvCommand(parseCliArgs(args), deps));
    assertStringIncludes(prompts[0]!, "LOG_LEVEL");
    assertStringIncludes(prompts[0]!, "preview");
    assertEquals(calls, []);
  });
  it("deletes after interactive confirmation", async () => {
    const { deps, calls, prompts } = fixture();
    deps.isTerminal = () => true;
    await output(() => handleEnvCommand(parseCliArgs(args), deps));
    assertEquals(prompts.length, 1);
    assertEquals(calls.length, 2);
  });
  it("prints the existing success envelope", async () => {
    const { deps } = fixture();
    setJsonMode(true);
    try {
      const lines = await output(() =>
        handleEnvCommand(parseCliArgs([...args, "--yes", "--json"]), deps)
      );
      assertEquals(JSON.parse(lines.join("\n")), {
        success: true,
        command: "env",
        data: { action: "delete", key: "LOG_LEVEL", environment: "preview", ok: true },
      });
    } finally {
      setJsonMode(false);
    }
  });
  it("requires --yes in JSON mode even in an interactive terminal", async () => {
    const { deps, calls } = fixture();
    deps.isTerminal = () => true;
    setJsonMode(true);
    try {
      await assertRejects(() => handleEnvCommand(parseCliArgs([...args, "--json"]), deps));
    } finally {
      setJsonMode(false);
    }
    assertEquals(calls, []);
  });
  it("names a key not set on DELETE 404 without hiding other errors", async () => {
    for (const status of [404, 403, 500]) {
      const { deps } = fixture(undefined, Object.assign(new Error("request denied"), { status }));
      const error = await assertRejects(() =>
        handleEnvCommand(parseCliArgs([...args, "--yes"]), deps)
      );
      assertStringIncludes(
        String(error),
        status === 404
          ? 'Variable "LOG_LEVEL" is not set in environment "preview"'
          : "request denied",
      );
    }
  });
  it("refuses unknown or ambiguous environments without DELETE", async () => {
    for (const environments of [[], [{ id: "a", name: "preview" }, { id: "b", name: "preview" }]]) {
      const { deps, calls } = fixture(environments);
      await assertRejects(() => handleEnvCommand(parseCliArgs([...args, "--yes"]), deps));
      assertEquals(calls.some((call) => (call as { method?: string }).method === "DELETE"), false);
    }
  });
  it("rejects URL dot segments before HTTP", async () => {
    for (const key of [".", ".."]) {
      const { deps, calls } = fixture();
      await assertRejects(() =>
        handleEnvCommand(
          parseCliArgs(["env", "vars", "delete", key, "--env", "preview", "--yes"]),
          deps,
        )
      );
      assertEquals(calls, []);
    }
  });
  it("encodes a key as one path segment", async () => {
    const { deps, calls } = fixture();
    await output(() =>
      handleEnvCommand(
        parseCliArgs(["env", "vars", "delete", "A/B?#", "--env", "preview", "--yes"]),
        deps,
      )
    );
    assertEquals(calls.at(-1), {
      method: "DELETE",
      path: "/projects/linked/environments/env-9/variables/A%2FB%3F%23",
    });
  });
  it("rejects malformed arguments before HTTP", async () => {
    for (
      const argv of [
        ["env", "vars", "delete", "--env", "preview", "--yes"],
        ["env", "vars", "delete", "LOG_LEVEL", "--yes"],
        [...args, "extra", "--yes"],
        ["env", "vars", "typo", "LOG_LEVEL", "--env", "preview", "--yes"],
      ]
    ) {
      const { deps, calls } = fixture();
      await assertRejects(() => handleEnvCommand(parseCliArgs(argv), deps));
      assertEquals(calls, []);
    }
  });
});
