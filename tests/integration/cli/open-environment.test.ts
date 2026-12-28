import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { saveToken } from "#cli/auth/token-store";
import { join } from "veryfront/internal/platform/path";
import { _resetEnvironmentConfig } from "#veryfront/config/environment-config.ts";
import { parseCliArgs } from "#cli/shared/args";
import { buildUrl } from "../../../cli/commands/open/command.ts";
import { setJsonMode } from "#cli/shared/json-output";
import {
  handleOpenCommand,
  resolveOpenProjectSlug,
  resolveOpenUrl,
} from "../../../cli/commands/open/handler.ts";

const PROJECT_REFERENCE_ENV_KEYS = [
  "VERYFRONT_PROJECT_SLUG",
  "TENANT_PROJECT_SLUG",
  "VERYFRONT_PROJECT_ID",
  "TENANT_PROJECT_ID",
  "VERYFRONT_API_URL",
  "VERYFRONT_API_BASE_URL",
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_API_KEY",
  "XDG_CONFIG_HOME",
] as const;

async function withSavedEnv(fn: () => Promise<void> | void): Promise<void> {
  const saved = new Map(
    PROJECT_REFERENCE_ENV_KEYS.map((key) => [key, Deno.env.get(key)]),
  );
  try {
    for (const key of PROJECT_REFERENCE_ENV_KEYS) Deno.env.delete(key);
    _resetEnvironmentConfig();
    await fn();
  } finally {
    for (const key of PROJECT_REFERENCE_ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
    _resetEnvironmentConfig();
  }
}

async function withTempProject(
  fn: (projectDir: string) => Promise<void>,
): Promise<void> {
  const projectDir = await makeTempDir();
  try {
    await fn(projectDir);
  } finally {
    await Deno.remove(projectDir, { recursive: true });
  }
}

async function captureStdout(fn: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((value) => String(value)).join(" "));
  };
  try {
    await fn();
  } finally {
    console.log = originalLog;
  }
  return lines.join("\n");
}

async function withOpenProject(fn: (dir: string) => Promise<void>): Promise<void> {
  await withSavedEnv(() =>
    withTempProject(async (dir) => {
      Deno.env.set("XDG_CONFIG_HOME", dir);
      Deno.env.set("VERYFRONT_API_URL", "https://api.veryfront.org");
      _resetEnvironmentConfig();
      await fn(dir);
    })
  );
}

describe("open environment lookup", () => {
  const options = { env: "staging", studio: false };
  const listUrl = "https://veryfront.org/projects/my-app/environments";

  it("resolves a saved login's exact match across pages to its id", async () => {
    await withOpenProject(async (dir) => {
      await saveToken("test-login");
      const requests: URL[] = [];
      await withMockFetch((input) => {
        const url = new URL(String(input));
        requests.push(url);
        assertEquals(url.pathname, "/projects/my-app/environments");
        assertEquals(url.searchParams.get("name"), "staging");
        return Promise.resolve(
          Response.json(
            url.searchParams.has("cursor")
              ? { data: [{ id: "env-123", name: "staging", protected: false }] }
              : {
                data: [{ id: "other", name: "Staging", protected: false }],
                page_info: { next: "page-2" },
              },
          ),
        );
      }, async () => {
        assertEquals(await resolveOpenUrl(dir, "my-app", options), {
          url: listUrl + "/env-123",
        });
      });
      assertEquals(requests.length, 2);
    });
  });

  it("uses the resolved slug when only module config names the project", async () => {
    await withOpenProject(async (dir) => {
      await saveToken("test-login");
      await Deno.writeTextFile(
        join(dir, "veryfront.config.ts"),
        "throw new Error('lookup must not execute module config');\nexport default {};\n",
      );
      await withMockFetch((input) => {
        assertEquals(new URL(String(input)).pathname, "/projects/flag-project/environments");
        return Promise.resolve(Response.json({
          data: [
            { id: "env-123", name: "staging", protected: false },
          ],
        }));
      }, async () => {
        const slug = await resolveOpenProjectSlug(dir, "flag-project");
        assertEquals(await resolveOpenUrl(dir, slug!, options), {
          url: "https://veryfront.org/projects/flag-project/environments/env-123",
        });
      });
    });
  });

  it("makes no API request without a saved login or API key", async () => {
    await withOpenProject(async (dir) => {
      await withMockFetch(() => {
        throw new Error("unexpected API request");
      }, async () => {
        const result = await resolveOpenUrl(dir, "my-app", options);
        assertEquals(result.url, listUrl);
        assertEquals(result.note?.includes("No saved login"), true);
      });
    });
  });

  for (const scenario of ["no match", "duplicate names", "request fails"]) {
    it(`falls back with a one-line reason when ${scenario}`, async () => {
      await withOpenProject(async (dir) => {
        Deno.env.set("VERYFRONT_API_KEY", "test-key");
        _resetEnvironmentConfig();
        await withMockFetch(
          () =>
            Promise.resolve(
              scenario === "request fails"
                ? new Response("secret detail", { status: 403 })
                : Response.json({
                  data: scenario === "no match" ? [] : [
                    { id: "env-1", name: "staging", protected: false },
                    { id: "env-2", name: "staging", protected: false },
                  ],
                }),
            ),
          async () => {
            const result = await resolveOpenUrl(dir, "my-app", options);
            assertEquals(result.url, listUrl);
            assertEquals(Boolean(result.note), true);
            assertEquals(result.note?.includes("\n"), false);
            assertEquals(result.note?.includes("secret detail"), false);
          },
        );
      });
    });
  }

  it("aborts an unresponsive lookup and opens the list", async () => {
    await withOpenProject(async (dir) => {
      await saveToken("test-login");
      let aborted = false;
      await withMockFetch((_input, init) => {
        const signal = init?.signal;
        assertEquals(Boolean(signal), true, "lookup must have an abort signal");
        return new Promise<Response>((_resolve, reject) => {
          signal!.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("Environment lookup aborted", { cause: signal!.reason }));
          }, { once: true });
        });
      }, async () => {
        const result = await resolveOpenUrl(dir, "my-app", options);
        assertEquals(aborted, true);
        assertEquals(result.url, listUrl);
        assertEquals(result.note?.includes("timed out"), true);
      });
    });
  });

  it("explains an untrusted endpoint without suggesting a missing login", async () => {
    await withOpenProject(async (dir) => {
      await saveToken("test-login");
      Deno.env.delete("VERYFRONT_API_URL");
      _resetEnvironmentConfig();
      await Deno.writeTextFile(
        join(dir, "veryfront.json"),
        JSON.stringify({
          apiUrl: "https://untrusted.example",
        }),
      );
      await withMockFetch(() => {
        throw new Error("must not send a credential");
      }, async () => {
        const result = await resolveOpenUrl(dir, "my-app", options);
        assertEquals(result.note?.includes("VERYFRONT_API_URL"), true);
        assertEquals(result.note?.includes("No saved login"), false);
      });
    });
  });

  it("keeps JSON output to the existing URL envelope", async () => {
    await withOpenProject(async () => {
      Deno.env.set("VERYFRONT_API_KEY", "test-key");
      _resetEnvironmentConfig();
      setJsonMode(true);
      try {
        await withMockFetch(() =>
          Promise.resolve(Response.json({
            data: [
              { id: "env-123", name: "staging", protected: false },
            ],
          })), async () => {
          const output = await captureStdout(() =>
            handleOpenCommand(
              parseCliArgs(["open", "--project", "my-app", "--env", "staging", "--json"]),
            )
          );
          const envelope = JSON.parse(output);
          assertEquals(envelope.success, true);
          assertEquals(envelope.command, "open");
          assertEquals(envelope.data, { url: listUrl + "/env-123" });
        });
      } finally {
        setJsonMode(false);
      }
    });
  });

  it("keeps dashboard, Studio and site URLs without API requests", async () => {
    await withOpenProject(async (dir) => {
      Deno.env.set("VERYFRONT_API_KEY", "test-key");
      _resetEnvironmentConfig();
      await withMockFetch(() => {
        throw new Error("unexpected API request");
      }, async () => {
        for (
          const opts of [{ studio: false }, { ...options, studio: true }, {
            ...options,
            site: true,
          }]
        ) {
          assertEquals(await resolveOpenUrl(dir, "my-app", opts), {
            url: buildUrl("my-app", opts, "veryfront.org"),
          });
        }
      });
    });
  });
});
